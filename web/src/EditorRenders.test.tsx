import { forceParsing } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { act, render, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { AttachmentHelpers } from "./useAttachmentRefs";
import { Editor } from "./components/Editor";
import { resetViewPrefs, setViewPref } from "./viewPrefs";

const toolbarRenders = vi.hoisted(() => vi.fn());
vi.mock("./components/OverflowToolbar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./components/OverflowToolbar")>();
  return {
    ...actual,
    OverflowToolbar: (props: Parameters<typeof actual.OverflowToolbar>[0]) => {
      toolbarRenders();
      return <actual.OverflowToolbar {...props} />;
    },
  };
});

const TEXT = "Intro\n\nMiddle\n\n![Map](map.png)\n";

afterEach(() => {
  resetViewPrefs();
});

/** An editor whose image lookups are counted: one per image each time the previews are built. */
function mount() {
  const row = document.createElement("div");
  document.body.append(row);
  const resolve = vi.fn<AttachmentHelpers["resolve"]>(() => ({
    status: "resolved",
    id: "img-1",
    src: "/api/files/img-1/media",
  }));
  const attachments: AttachmentHelpers = {
    resolve,
    referenceFor: () => "map.png",
    recordUpload: vi.fn(),
  };
  const onChange = () => {};
  const element = (text: string) => (
    <Editor
      initialText={TEXT}
      text={text}
      onChange={onChange}
      attachments={attachments}
      toolbarContainer={row}
      aboveEditor={<p>Properties</p>}
    />
  );
  const { rerender, getByTestId } = render(element(TEXT));
  const root = getByTestId("editor-host").shadowRoot!;
  const view = EditorView.findFromDOM(root.querySelector<HTMLElement>('[role="textbox"]')!)!;
  return { resolve, view, root, row, rerender: (text: string) => rerender(element(text)) };
}

it("does not render the toolbar again as the text changes, only with its preferences", () => {
  const { rerender, row } = mount();
  toolbarRenders.mockClear();
  rerender(`${TEXT}a`);
  rerender(`${TEXT}ab`);
  expect(toolbarRenders).not.toHaveBeenCalled();

  act(() => setViewPref("focusMode", true));
  expect(toolbarRenders).toHaveBeenCalled();
  expect(
    within(row).getByRole("button", { name: /Focus mode/, pressed: true }),
  ).toBeInTheDocument();
});

it("builds the image previews once when it opens", () => {
  const { resolve, view } = mount();
  act(() => {
    forceParsing(view, view.state.doc.length, 5_000);
  });
  expect(resolve).toHaveBeenCalledTimes(1);
});

it("rebuilds the image previews only when the caret enters or leaves an image", () => {
  const { resolve, view, root } = mount();
  act(() => {
    forceParsing(view, view.state.doc.length, 5_000);
  });
  const imageLine = () => root.querySelectorAll(".cm-line")[4].textContent;
  const caretTo = (anchor: number) => act(() => view.dispatch({ selection: { anchor } }));
  resolve.mockClear();

  caretTo(2);
  caretTo(TEXT.indexOf("Middle"));
  expect(resolve).not.toHaveBeenCalled();
  expect(imageLine()).toBe("![Map]");

  // At the image's very edge, then inside it.
  caretTo(TEXT.indexOf("!["));
  expect(imageLine()).toBe("![Map](map.png)");
  caretTo(TEXT.indexOf("Map"));
  expect(resolve).toHaveBeenCalledTimes(1);

  caretTo(0);
  expect(imageLine()).toBe("![Map]");
});
