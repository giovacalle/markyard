import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import type { DriveNode } from "./api";
import { InfoDrawer } from "./components/InfoDrawer";
import { findBacklinks } from "./linkIndex";
import { type PkmApi, PkmContext } from "./pkm";
import { childrenKey } from "./treeCache";
import { vaultNotes } from "./vaultDocuments";

vi.mock("./linkIndex", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./linkIndex")>();
  return { ...actual, findBacklinks: vi.fn(actual.findBacklinks) };
});

const drawerRef = createRef<HTMLElement>();
const noop = () => {};

function drawer(text: string, onEditText?: (text: string) => void) {
  return (
    <InfoDrawer
      id="info"
      fileId="target"
      text={text}
      resolveImage={(ref) => ({ status: "resolved", id: ref, src: `/${ref}` })}
      frontmatter={null}
      drawerRef={drawerRef}
      onEditText={onEditText}
      onJump={noop}
      onClose={noop}
    />
  );
}

function vault(): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const node = (id: string, name: string, kind: DriveNode["kind"]): DriveNode => ({
    id,
    name,
    kind,
    modifiedTime: "2026-11-01T10:00:00.000Z",
  });
  client.setQueryData(["root"], node("root", "Notes", "folder"));
  client.setQueryData(childrenKey("root"), [
    node("target", "Plan.md", "markdown"),
    node("a", "Alpha.md", "markdown"),
  ]);
  client.setQueryData(["files", "a", "content"], { text: "see [[Plan]]", revision: "r1" });
  return client;
}

it("scans for backlinks again when the notes change, not each time the app renders", async () => {
  const client = vault();
  const notes = vaultNotes(client);
  const app = (list: PkmApi["notes"]) => (
    <QueryClientProvider client={client}>
      <PkmContext.Provider
        value={{
          notes: list,
          currentFileId: "target",
          vaultPinned: true,
          openNote: noop,
          createNote: noop,
          loadTemplates: () => Promise.resolve([]),
        }}
      >
        {drawer("# Plan")}
      </PkmContext.Provider>
    </QueryClientProvider>
  );
  const { rerender } = render(app(notes));
  expect(await screen.findByRole("button", { name: /Alpha/ })).toBeInTheDocument();
  vi.mocked(findBacklinks).mockClear();

  rerender(app(notes));
  rerender(app(notes));
  expect(findBacklinks).not.toHaveBeenCalled();

  rerender(app([...notes]));
  expect(findBacklinks).toHaveBeenCalledTimes(1);
});

it("lets a keystroke through before it reads the note again, then settles on the final text", async () => {
  const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const before = environment.IS_REACT_ACT_ENVIRONMENT;
  environment.IS_REACT_ACT_ENVIRONMENT = false;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
  const type = (text: string) =>
    flushSync(() =>
      root.render(<QueryClientProvider client={client}>{drawer(text)}</QueryClientProvider>),
    );
  const outline = () =>
    within(host)
      .getAllByRole("listitem")
      .map((item) => item.textContent);
  try {
    type("# One");
    expect(outline()).toEqual(["One"]);
    type("# One t");
    type("# One two");
    expect(outline()).toEqual(["One"]);
    await waitFor(() => expect(outline()).toEqual(["One two"]));
    expect(within(host).getByRole("region", { name: "Stats" })).toHaveTextContent("Words2");
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    environment.IS_REACT_ACT_ENVIRONMENT = before;
  }
});

it("removes an attachment from the text as it is at that moment", async () => {
  const onEditText = vi.fn();
  const client = new QueryClient();
  const app = (text: string) => (
    <QueryClientProvider client={client}>{drawer(text, onEditText)}</QueryClientProvider>
  );
  const { rerender } = render(app("![Map](img-1)\n"));
  fireEvent.click(screen.getByRole("button", { name: "Remove Map" }));
  const dialog = await screen.findByRole("dialog", { name: "Remove image" });
  rerender(app("![Map](img-1)\nTyped meanwhile\n"));
  await act(async () => {
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove from note only" }));
  });
  expect(onEditText).toHaveBeenCalledTimes(1);
  expect(onEditText.mock.calls[0][0]).toContain("Typed meanwhile");
  expect(onEditText.mock.calls[0][0]).not.toContain("img-1");
});
