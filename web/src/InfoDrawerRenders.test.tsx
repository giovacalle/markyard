import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ComponentProps, createRef } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import type { DriveNode } from "./api";
import { CloseIcon } from "./components/icons";
import { InfoDrawer } from "./components/InfoDrawer";
import type { ImageResolver } from "./attachmentResolver";
import { parseFrontmatter } from "./frontmatter";
import { findBacklinks } from "./linkIndex";
import { type PkmApi, PkmContext } from "./pkm";
import { childrenKey } from "./treeCache";
import { vaultNotes } from "./vaultDocuments";

vi.mock("./linkIndex", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./linkIndex")>();
  return { ...actual, findBacklinks: vi.fn(actual.findBacklinks) };
});

// Not memoized: one call per render of the drawer's content.
vi.mock("./components/icons", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./components/icons")>()),
  CloseIcon: vi.fn(() => null),
}));

const SAME = "# One\n\n## Same\n\n## Same\n";

const drawerRef = createRef<HTMLElement>();
const noop = () => {};

const resolveImage: ImageResolver = (ref) => ({ status: "resolved", id: ref, src: `/${ref}` });

/** The drawer as the app renders it: with handlers that are new each time. */
function drawer(text: string, handlers: Partial<ComponentProps<typeof InfoDrawer>> = {}) {
  return (
    <InfoDrawer
      id="info"
      fileId="target"
      text={text}
      resolveImage={resolveImage}
      frontmatter={parseFrontmatter(text)}
      drawerRef={drawerRef}
      onJump={() => {}}
      onClose={() => {}}
      onEditText={() => {}}
      onOpenVersionHistory={() => {}}
      {...handlers}
    />
  );
}

/**
 * Runs `use` without `act`, which would also finish the drawer's deferred render: after `type`
 * only the urgent one is done, as right after a keystroke.
 */
async function betweenRenders(
  handlers: Partial<ComponentProps<typeof InfoDrawer>>,
  use: (type: (text: string) => void, host: HTMLElement) => Promise<void>,
) {
  const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const before = environment.IS_REACT_ACT_ENVIRONMENT;
  environment.IS_REACT_ACT_ENVIRONMENT = false;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
  try {
    await use(
      (text) =>
        flushSync(() =>
          root.render(
            <QueryClientProvider client={client}>{drawer(text, handlers)}</QueryClientProvider>,
          ),
        ),
      host,
    );
  } finally {
    flushSync(() => root.unmount());
    host.remove();
    environment.IS_REACT_ACT_ENVIRONMENT = before;
  }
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

it("does not render again when only the app's handlers change", () => {
  const client = new QueryClient();
  const text = "# Plan";
  const frontmatter = null;
  const app = () => (
    <QueryClientProvider client={client}>{drawer(text, { frontmatter })}</QueryClientProvider>
  );
  const { rerender } = render(app());
  expect(CloseIcon).toHaveBeenCalled();
  vi.mocked(CloseIcon).mockClear();
  rerender(app());
  expect(CloseIcon).not.toHaveBeenCalled();
});

it("lets a keystroke through before it reads the note again, then settles on the final text", () =>
  betweenRenders({}, async (type, host) => {
    const outline = () =>
      within(within(host).getByRole("navigation", { name: "Outline" }))
        .getAllByRole("listitem")
        .map((item) => item.textContent);
    type("---\nstatus: draft\n---\n# One");
    expect(outline()).toEqual(["One"]);
    vi.mocked(CloseIcon).mockClear();
    type("---\nstatus: do\n---\n# One t");
    type("---\nstatus: done\n---\n# One two");
    expect(CloseIcon).not.toHaveBeenCalled();
    expect(outline()).toEqual(["One"]);
    await waitFor(() => expect(outline()).toEqual(["One two"]));
    expect(within(host).getByRole("group", { name: "Properties" })).toHaveTextContent("statusdone");
  }));

it("removes an attachment from the text as it is at that moment", () => {
  const onEditText = vi.fn();
  return betweenRenders({ onEditText }, async (type, host) => {
    type("![Map](img-1)\n");
    fireEvent.click(within(host).getByRole("button", { name: "Remove Map" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove image" });
    const confirm = within(dialog).getByRole("button", { name: "Remove from note only" });
    type("![Map](img-1)\nTyped meanwhile\n");
    fireEvent.click(confirm);
    await waitFor(() => expect(onEditText).toHaveBeenCalledTimes(1));
    expect(onEditText.mock.calls[0][0]).toContain("Typed meanwhile");
    expect(onEditText.mock.calls[0][0]).not.toContain("img-1");
  });
});

it.each([
  ["lines typed above", 1, "Typed\nabove\n# One\n\n## Same\n\n## Same\n", "Same", 7],
  ["a heading added above the first of two equal ones", 0, `# New\n\n${SAME}`, "Same", 5],
  ["the heading renamed", 1, "# One\n\n## Same\n\n### Same x\n", "Same x", 5],
  ["lines typed below", 0, "# One\n\n## Same\n\nTyped\nbelow\n", "Same", 3],
  ["the heading removed", 1, "# One\n\n## Same\n\nTyped\n", "Same", 5],
])("jumps to where a heading is at that moment: %s", (_name, which, now, text, line) => {
  const onJump = vi.fn();
  return betweenRenders({ onJump }, async (type, host) => {
    type(SAME);
    const button = within(host).getAllByRole("button", { name: "Same" })[which];
    type(now);
    fireEvent.click(button);
    expect(onJump).toHaveBeenCalledWith(expect.objectContaining({ text, line }));
  });
});
