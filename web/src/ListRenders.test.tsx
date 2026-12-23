import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { useLayoutEffect } from "react";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";
import type { DriveNode } from "./api";
import { attachmentPreviewUrl } from "./attachmentRefs";
import { App } from "./App";
import { findContentSnippet } from "./commandSearch";
import { AttachmentsPanel } from "./components/AttachmentsView";
import { FileActionsPopover } from "./components/FileActionsPopover";
import { FileTree } from "./components/FileTree";
import { clearLocalCache, writeCachedFile } from "./localCache";
import { usePluginTheme } from "./pluginThemeTokens";
import { resetSettings, updateSettings } from "./settings";
import { childrenKey, knownFolders } from "./treeCache";

// Each spy runs the real code; it counts the renders or reads of one row, card or note.
vi.mock("./components/FileActionsPopover", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./components/FileActionsPopover")>();
  return { ...actual, FileActionsPopover: vi.fn(actual.FileActionsPopover) };
});
vi.mock("./attachmentRefs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./attachmentRefs")>();
  return { ...actual, attachmentPreviewUrl: vi.fn(actual.attachmentPreviewUrl) };
});
vi.mock("./commandSearch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./commandSearch")>();
  return { ...actual, findContentSnippet: vi.fn(actual.findContentSnippet) };
});
vi.mock("./treeCache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./treeCache")>();
  return { ...actual, knownFolders: vi.fn(actual.knownFolders) };
});

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
beforeEach(() => vi.clearAllMocks());
afterEach(async () => {
  vi.restoreAllMocks();
  act(() => void window.dispatchEvent(new Event("online")));
  server.resetHandlers();
  resetSettings();
  localStorage.clear();
  history.replaceState(null, "", "/");
  await clearLocalCache();
});
afterAll(() => server.close());

const node = (id: string, name: string, kind: DriveNode["kind"]): DriveNode => ({
  id,
  name,
  kind,
  modifiedTime: "2026-11-01T10:00:00.000Z",
});

function vault(nodes: DriveNode[]) {
  server.use(
    http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
    http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
    http.get("/api/folders/root-id/children", () => HttpResponse.json({ nodes })),
    http.get("/api/attachments", () => HttpResponse.json({ folderId: null, attachments: [] })),
    http.get("/api/search", () => HttpResponse.json({ results: [] })),
  );
}

/** The file tree alone, over folders that are already loaded. */
function renderTree(
  folders: Record<string, DriveNode[]>,
  props: Partial<Parameters<typeof FileTree>[0]> = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  for (const [id, nodes] of Object.entries(folders)) {
    queryClient.setQueryData(childrenKey(id), nodes);
  }
  const tree = () => (
    <QueryClientProvider client={queryClient}>
      <FileTree
        folderId="root-id"
        label="Notes"
        onOpen={() => {}}
        onDeleteFile={() => {}}
        onDropMove={() => {}}
        {...props}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(tree());
  return { queryClient, renderAgain: () => rerender(tree()) };
}

const label = (name: string) => screen.getByText(name).parentElement!;
const renderedRows = () => [
  ...new Set(vi.mocked(FileActionsPopover).mock.calls.map(([props]) => props.file.name)),
];

it("renders only the file tree row whose menu opens", async () => {
  renderTree({
    "root-id": [node("a", "a.md", "markdown"), node("b", "b.md", "markdown")],
  });
  vi.mocked(FileActionsPopover).mockClear();

  fireEvent.click(screen.getByRole("button", { name: "Actions for a.md" }));
  await screen.findByRole("menuitem", { name: "Delete" });
  expect(renderedRows()).toEqual(["a.md"]);
});

it("does not render the file tree rows when only the app's handlers change", () => {
  const { renderAgain } = renderTree({ "root-id": [node("a", "a.md", "markdown")] });
  vi.mocked(FileActionsPopover).mockClear();
  renderAgain();
  expect(FileActionsPopover).not.toHaveBeenCalled();
});

it("reads the folders once for a drag, and renders only the rows it marks", () => {
  renderTree({
    "root-id": [
      node("one", "One", "folder"),
      node("two", "Two", "folder"),
      node("a", "a.md", "markdown"),
      node("b", "b.md", "markdown"),
    ],
  });
  vi.mocked(FileActionsPopover).mockClear();
  vi.mocked(knownFolders).mockClear();

  const dataTransfer = { setData: vi.fn(), effectAllowed: "", dropEffect: "" };
  fireEvent.dragStart(label("a.md"), { dataTransfer });
  for (const name of ["One", "Two", "b.md", "One"]) {
    fireEvent.dragOver(label(name), { dataTransfer });
  }
  expect(label("One")).toHaveAttribute("data-drop-target", "true");
  expect(label("Two")).not.toHaveAttribute("data-drop-target");
  expect(knownFolders).toHaveBeenCalledTimes(1);
  expect(renderedRows()).toEqual(["a.md"]);
});

it("checks a drop against the folders as they are when it lands", () => {
  const onDropMove = vi.fn();
  const { queryClient } = renderTree(
    {
      "root-id": [node("one", "One", "folder"), node("two", "Two", "folder")],
      one: [],
    },
    { onDropMove },
  );
  const dataTransfer = { setData: vi.fn(), effectAllowed: "", dropEffect: "" };
  fireEvent.dragStart(label("One"), { dataTransfer });
  expect(fireEvent.dragOver(label("Two"), { dataTransfer })).toBe(false);

  // Another device moved Two into One, so One can no longer go into Two.
  queryClient.setQueryData(childrenKey("root-id"), [node("one", "One", "folder")]);
  queryClient.setQueryData(childrenKey("one"), [node("two", "Two", "folder")]);
  fireEvent.drop(label("Two"), { dataTransfer });
  expect(onDropMove).not.toHaveBeenCalled();
});

it("accepts a drop on a folder listed since the drag started", async () => {
  const onDropMove = vi.fn();
  const a = node("a", "a.md", "markdown");
  const { queryClient } = renderTree({ "root-id": [a] }, { onDropMove });
  const dataTransfer = { setData: vi.fn(), effectAllowed: "", dropEffect: "" };
  fireEvent.dragStart(label("a.md"), { dataTransfer });
  act(() => {
    queryClient.setQueryData(childrenKey("root-id"), [a, node("new", "New", "folder")]);
  });
  await screen.findByText("New");
  // A dragover that is not cancelled refuses the drop.
  expect(fireEvent.dragOver(label("New"), { dataTransfer })).toBe(false);
  fireEvent.drop(label("New"), { dataTransfer });
  expect(onDropMove).toHaveBeenCalledWith(a, "new");
});

it.each(["a.md", "Folder"])("closes %s's ⋯ menu when a long press opens a row's", async (name) => {
  renderTree({
    "root-id": [
      node("f", "Folder", "folder"),
      node("a", "a.md", "markdown"),
      node("b", "b.md", "markdown"),
    ],
  });
  fireEvent.click(screen.getByRole("button", { name: `Actions for ${name}` }));
  await screen.findByRole("menu", { name: `Actions for ${name}` });

  fireEvent.contextMenu(label("b.md"));
  await screen.findByRole("menu", { name: "Actions for b.md" });
  await waitFor(() => expect(screen.getAllByRole("menu")).toHaveLength(1));
});

it("hides a nested attachments folder once a rename above it completes its path", async () => {
  updateSettings({ attachmentsFolder: "assets/shared/images", showAttachmentsFolder: false });
  const { queryClient } = renderTree({
    "root-id": [node("top", "old", "folder")],
    top: [node("mid", "shared", "folder")],
    mid: [node("img", "images", "folder"), node("n", "n.md", "markdown")],
  });
  fireEvent.click(screen.getByText("old"));
  fireEvent.click(await screen.findByText("shared"));
  await screen.findByText("images");

  act(() => {
    queryClient.setQueryData(childrenKey("root-id"), [node("top", "assets", "folder")]);
  });
  await screen.findByText("assets");
  expect(screen.getByText("n.md")).toBeInTheDocument();
  expect(screen.queryByText("images")).not.toBeInTheDocument();

  // The folder between them is renamed: no root-level row changes.
  act(() => {
    queryClient.setQueryData(childrenKey("top"), [node("mid", "other", "folder")]);
  });
  expect(await screen.findByText("images")).toBeInTheDocument();
});

async function openPalette() {
  render(<App />);
  await screen.findByRole("tree");
  fireEvent.keyDown(window, { key: "k", metaKey: true });
  const palette = await screen.findByRole("dialog", { name: "Command palette" });
  return { palette, input: within(palette).getByRole("combobox") };
}

it("scans the cached notes once per palette keystroke without storage search", async () => {
  await writeCachedFile("a", "An orchid in the text.\n", "r1");
  vault([node("a", "a.md", "markdown")]);
  const { palette, input } = await openPalette();
  fireEvent.change(input, { target: { value: "orchid" } });
  await within(palette).findByRole("option", { name: /a\.md/ });

  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  act(() => void window.dispatchEvent(new Event("offline")));
  fireEvent.change(input, { target: { value: "orchi" } });
  const scans = () =>
    vi.mocked(findContentSnippet).mock.calls.filter(([text]) => text.includes("orchid")).length;
  vi.mocked(findContentSnippet).mockClear();
  fireEvent.change(input, { target: { value: "orch" } });
  expect(scans()).toBe(1);
});

it("lists 50 notes of a tag and says how many more there are", async () => {
  const names = Array.from({ length: 60 }, (_, i) => `note-${String(i).padStart(2, "0")}`);
  await Promise.all(
    names.map((name, i) =>
      writeCachedFile(name, `---\ntags: [work${i === 59 ? ", workshop" : ""}]\n---\n`, "r1"),
    ),
  );
  vault(names.map((name) => node(name, `${name}.md`, "markdown")));
  const { palette, input } = await openPalette();

  fireEvent.change(input, { target: { value: "tag:work" } });
  await within(palette).findByText(/10 more, keep typing/);
  expect(within(palette).getByText("10 more results not shown.")).toHaveRole("status");
  expect(within(palette).getAllByRole("option", { name: /note-\d+\.md/ })).toHaveLength(50);

  fireEvent.change(input, { target: { value: "tag:workshop" } });
  expect(within(palette).getByRole("option", { name: /note-59\.md/ })).toBeInTheDocument();
  expect(within(palette).queryByText(/more, keep typing/)).not.toBeInTheDocument();
});

it("renders only the attachment cards whose selection changes", async () => {
  const image = (id: string) => ({
    id,
    name: `${id}.png`,
    mimeType: "image/png",
    modifiedTime: "2026-11-01T10:00:00.000Z",
    createdTime: "2026-11-01T10:00:00.000Z",
    url: `/api/files/${id}/blob`,
  });
  server.use(
    http.get("/api/attachments", () =>
      HttpResponse.json({ folderId: "f", attachments: ["a", "b", "c", "d"].map(image) }),
    ),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AttachmentsPanel
        docs={[]}
        vaultPinned={false}
        offline={false}
        focusAttachment={null}
        onOpenNote={() => {}}
      />
    </QueryClientProvider>,
  );
  const card = async (name: string) =>
    within(await screen.findByRole("listitem", { name })).getAllByRole("button")[0]!;
  fireEvent.click(await card("a.png"));
  const drawn = () => [...new Set(vi.mocked(attachmentPreviewUrl).mock.calls.map(([id]) => id))];

  vi.mocked(attachmentPreviewUrl).mockClear();
  fireEvent.click(await card("c.png"));
  await waitFor(() => expect(drawn().sort()).toEqual(["a", "c"]));

  // A search that keeps every card renders none of them.
  vi.mocked(attachmentPreviewUrl).mockClear();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "png" } });
  expect(drawn().filter((id) => id !== "c")).toEqual([]);
});

it("follows a theme that changed between a plugin block's render and its subscription", () => {
  const Block = () => <output>{usePluginTheme().mode}</output>;
  const Darken = () => {
    useLayoutEffect(() => document.documentElement.classList.add("dark"), []);
    return null;
  };
  try {
    render(
      <>
        <Darken />
        <Block />
      </>,
    );
    expect(screen.getByRole("status")).toHaveTextContent("dark");
  } finally {
    document.documentElement.classList.remove("dark");
  }
});

it("watches the theme once for every plugin block, until the last one unmounts", async () => {
  const observe = vi.spyOn(MutationObserver.prototype, "observe");
  const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
  const blocks = [1, 2, 3].map(() => renderHook(() => usePluginTheme()));
  try {
    expect(observe).toHaveBeenCalledTimes(1);
    const before = blocks.map(({ result }) => result.current.mode);
    await act(async () => {
      document.documentElement.classList.toggle("dark");
      await Promise.resolve();
    });
    const after = blocks.map(({ result }) => result.current.mode);
    expect(new Set(after).size).toBe(1);
    expect(after[0]).not.toBe(before[0]);

    blocks[0]!.unmount();
    blocks[1]!.unmount();
    expect(disconnect).not.toHaveBeenCalled();
    blocks[2]!.unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);

    // A block mounted later reads the theme as it is now.
    document.documentElement.classList.toggle("dark");
    const seen: string[] = [];
    const late = renderHook(() => seen.push(usePluginTheme().mode));
    expect(new Set(seen)).toEqual(new Set([before[0]]));
    late.unmount();
  } finally {
    document.documentElement.classList.remove("dark");
  }
});
