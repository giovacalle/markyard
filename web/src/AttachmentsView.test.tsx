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
import { delay, HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { AttachmentItem, AttachmentsResponse } from "./api";
import {
  BackendContext,
  CapabilitiesContext,
  DEFAULT_CAPABILITIES,
  type VaultBackend,
  type VaultCapabilities,
} from "./capabilities";
import { startOfMonth, todayDate } from "@ui-sdk/core/date";
import { formatBytes } from "./attachmentFormat";
import { AttachmentsPanel } from "./components/AttachmentsView";
import { dayRangeLabel } from "./components/UploadDateFilter";
import { portableImageMarkdown } from "./attachmentResolver";
import { VAULT_INDEX_KEY } from "./treeCache";
import { useCopyImageMarkdown } from "./useAttachmentRefs";
import { resetSettings, updateSettings } from "./settings";
import type { VaultDocument } from "./vaultDocuments";

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  server.resetHandlers();
  resetSettings();
  vi.restoreAllMocks();
});

afterAll(() => {
  server.close();
});

const item = (
  id: string,
  name: string,
  modifiedTime: string,
  size?: number,
  tags?: string[],
): AttachmentItem => ({
  id,
  name,
  mimeType: "image/png",
  size,
  modifiedTime,
  createdTime: modifiedTime,
  url: `/api/files/${id}/blob`,
  ...(tags === undefined ? {} : { tags }),
});

const ATTACHMENTS = [
  item("img-a", "diagram.png", "2026-11-03T10:00:00.000Z", 2048, ["architecture", "Design"]),
  item("img-b", "orphan.png", "2026-11-02T10:00:00.000Z", 512),
  item("img-c", "shared.png", "2026-11-01T10:00:00.000Z", undefined, ["Y2K aesthetic"]),
];

const doc = (id: string, name: string, text: string): VaultDocument => ({
  id,
  name,
  path: ["Work"],
  folderId: "folder",
  text,
  revision: `rev-${id}`,
});

const DOCS = [
  doc("n1", "Plan.md", "![diagram](/api/files/img-a/blob)\n![](/api/files/img-c/blob)\n"),
  doc("n2", "Notes.md", "See ![shared](/api/files/img-c/blob)"),
];

function renderPanel({
  offline = false,
  docs = DOCS,
  focusAttachment,
  capabilities = DEFAULT_CAPABILITIES,
  backend,
}: {
  offline?: boolean;
  docs?: VaultDocument[] | null;
  focusAttachment?: { id: string; key: number } | null;
  capabilities?: VaultCapabilities;
  backend?: VaultBackend;
} = {}) {
  const deleted: string[] = [];
  const patchedTags: { id: string; tags: string[] }[] = [];
  const listUrls: URL[] = [];
  let listed = [...ATTACHMENTS];
  server.use(
    http.get("/api/attachments", ({ request }) => {
      const url = new URL(request.url);
      listUrls.push(url);
      const from = url.searchParams.get("uploadedFrom");
      const before = url.searchParams.get("uploadedBefore");
      return HttpResponse.json({
        folderId: "att-folder",
        attachments: listed.filter(
          (entry) =>
            (from === null || (entry.createdTime ?? "") >= from) &&
            (before === null || (entry.createdTime ?? "") < before),
        ),
      });
    }),
    http.patch("/api/attachments/:id/tags", async ({ params, request }) => {
      const id = String(params.id);
      const body = (await request.json()) as { tags: string[] };
      patchedTags.push({ id, tags: body.tags });
      const existing = listed.find((entry) => entry.id === id);
      if (!existing) {
        return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
      }
      const updated: AttachmentItem =
        body.tags.length === 0
          ? {
              id: existing.id,
              name: existing.name,
              mimeType: existing.mimeType,
              size: existing.size,
              modifiedTime: existing.modifiedTime,
              createdTime: existing.createdTime,
              url: existing.url,
            }
          : { ...existing, tags: body.tags };
      listed = listed.map((entry) => (entry.id === id ? updated : entry));
      return HttpResponse.json(updated);
    }),
    http.delete("/api/files/:id", ({ params }) => {
      deleted.push(String(params.id));
      listed = listed.filter((entry) => entry.id !== params.id);
      return new HttpResponse(null, { status: 204 });
    }),
  );
  const onOpenNote = vi.fn<(id: string) => void>();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { unmount } = render(
    <QueryClientProvider client={queryClient}>
      <BackendContext.Provider value={backend}>
        <CapabilitiesContext.Provider value={capabilities}>
          <AttachmentsPanel
            docs={docs}
            vaultPinned={false}
            offline={offline}
            focusAttachment={focusAttachment}
            onOpenNote={onOpenNote}
          />
        </CapabilitiesContext.Provider>
      </BackendContext.Provider>
    </QueryClientProvider>,
  );
  return { deleted, patchedTags, listUrls, onOpenNote, unmount, queryClient };
}

const cardNames = () =>
  within(screen.getByRole("list", { name: "Attachment list" }))
    .getAllByRole("listitem")
    .map((card) => card.getAttribute("aria-label"));

describe("AttachmentsPanel", () => {
  it("lists attachments newest first as a lazy Drive thumbnail, the name and two actions", async () => {
    renderPanel();
    await screen.findByRole("list", { name: "Attachment list" });
    expect(cardNames()).toEqual(["diagram.png", "orphan.png", "shared.png"]);

    const diagram = screen.getByRole("listitem", { name: "diagram.png" });
    const thumb = diagram.querySelector("img");
    expect(thumb).toHaveAttribute("src", "/api/files/img-a/thumb?size=640");
    expect(thumb).toHaveAttribute("loading", "lazy");
    expect(within(diagram).getByText("diagram.png")).toBeInTheDocument();
    expect(within(diagram).getAllByRole("button")).toEqual(
      ["Details for diagram.png", "Copy diagram.png", "Delete diagram.png"].map((name) =>
        within(diagram).getByRole("button", { name }),
      ),
    );
    expect(within(diagram).queryByText(/KB|Used in|Unused/)).toBeNull();
  });

  it("shows details and the notes using an attachment in the info sidebar", async () => {
    const { onOpenNote } = renderPanel();
    await screen.findByRole("list", { name: "Attachment list" });

    // Open from the start on the newest card; pressing that card keeps it open.
    const details = screen.getByRole("button", { name: "Details for diagram.png" });
    expect(details).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(details);
    expect(details).toHaveAttribute("aria-expanded", "true");
    let info = screen.getByRole("complementary", { name: "Attachment info" });
    expect(within(info).getByRole("heading", { name: "diagram.png" })).toBeInTheDocument();
    expect(within(info).getByRole("img", { name: "diagram.png" })).toHaveAttribute(
      "src",
      "/api/files/img-a/thumb?size=640",
    );
    expect(within(info).getByRole("link")).toHaveAttribute("href", "/api/files/img-a/blob");
    expect(within(info).getByText("2.0 KB")).toBeInTheDocument();
    expect(within(info).getByText("Uploaded")).toBeInTheDocument();
    expect(within(info).getByText("PNG")).toBeInTheDocument();
    const usage = within(info).getByRole("region", { name: "Used in" });
    expect(usage).toHaveTextContent("· 1");
    expect(within(usage).getByText(/Usage counts only notes cached on this device/)).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Details for shared.png" }));
    info = screen.getByRole("complementary", { name: "Attachment info" });
    expect(within(info).getByRole("heading", { name: "shared.png" })).toBeInTheDocument();
    fireEvent.click(within(info).getByRole("button", { name: /Notes/ }));
    expect(onOpenNote).toHaveBeenCalledWith("n2");

    fireEvent.click(screen.getByRole("button", { name: "Details for orphan.png" }));
    info = screen.getByRole("complementary", { name: "Attachment info" });
    expect(within(info).getByText("Not used in any note cached on this device.")).toBeVisible();

    fireEvent.click(within(info).getByRole("button", { name: "Close attachment info" }));
    expect(screen.queryByRole("complementary", { name: "Attachment info" })).toBeNull();
    expect(details).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(screen.getByRole("button", { name: "Details for shared.png" }));
    info = screen.getByRole("complementary", { name: "Attachment info" });
    expect(within(info).getByRole("heading", { name: "shared.png" })).toBeInTheDocument();
  });

  it("starts with the info sidebar closed on narrow screens", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query === "(max-width: 47.99rem)",
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      })),
    );
    try {
      renderPanel();
      await screen.findByRole("list", { name: "Attachment list" });
      expect(screen.queryByRole("complementary", { name: "Attachment info" })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("filters by upload days picked in one calendar field, as local calendar days", async () => {
    const { listUrls } = renderPanel();
    await screen.findByRole("list", { name: "Attachment list" });

    fireEvent.click(screen.getByRole("button", { name: "Upload date: any" }));
    const first = startOfMonth(todayDate());
    const day = () => document.querySelector<HTMLElement>(`[data-value="${first}"]`)!;
    fireEvent.click(day());
    fireEvent.click(day());
    const [year, month] = first.split("-").map(Number);
    await waitFor(() =>
      expect(listUrls.at(-1)!.searchParams.get("uploadedFrom")).toBe(
        new Date(year, month - 1, 1).toISOString(),
      ),
    );
    expect(listUrls.at(-1)!.searchParams.get("uploadedBefore")).toBe(
      new Date(year, month - 1, 2).toISOString(),
    );
    expect(
      screen.getByRole("button", { name: `Upload date: ${dayRangeLabel([first, first])}` }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear dates" }));
    await waitFor(() => expect(listUrls.at(-1)!.searchParams.has("uploadedFrom")).toBe(false));
    expect(screen.getByRole("button", { name: "Upload date: any" })).toBeInTheDocument();
  });

  it("filters by an upload-date preset", async () => {
    const { listUrls } = renderPanel();
    await screen.findByRole("list", { name: "Attachment list" });

    fireEvent.click(screen.getByRole("button", { name: "Upload date: any" }));
    fireEvent.click(await screen.findByRole("button", { name: "Last 7 days" }));
    const today = todayDate();
    const [year, month, date] = today.split("-").map(Number);
    await waitFor(() =>
      expect(listUrls.at(-1)!.searchParams.get("uploadedFrom")).toBe(
        new Date(year, month - 1, date - 6).toISOString(),
      ),
    );
    expect(listUrls.at(-1)!.searchParams.get("uploadedBefore")).toBe(
      new Date(year, month - 1, date + 1).toISOString(),
    );
  });

  it("filters by filename and direct tags, including clicking a tag pill", async () => {
    renderPanel();
    await screen.findByRole("list", { name: "Attachment list" });

    const searchbox = screen.getByRole("searchbox", { name: "Search attachments" });
    fireEvent.change(searchbox, { target: { value: "SHA" } });
    expect(cardNames()).toEqual(["shared.png"]);

    fireEvent.change(searchbox, { target: { value: "#y2k" } });
    expect(cardNames()).toEqual(["shared.png"]);

    fireEvent.change(searchbox, { target: { value: "design" } });
    expect(cardNames()).toEqual(["diagram.png"]);

    fireEvent.change(searchbox, { target: { value: "" } });
    const info = screen.getByRole("complementary", { name: "Attachment info" });
    fireEvent.click(within(info).getByRole("button", { name: "#architecture" }));
    expect(searchbox).toHaveValue("#architecture");
    expect(cardNames()).toEqual(["diagram.png"]);

    fireEvent.change(searchbox, { target: { value: "nothing" } });
    expect(screen.getByText("No attachments match.")).toBeInTheDocument();
  });

  it("adds and removes direct image tags in the Attachment info sidebar", async () => {
    const { patchedTags } = renderPanel();
    await screen.findByRole("list", { name: "Attachment list" });

    const info = screen.getByRole("complementary", { name: "Attachment info" });
    const tagsSection = within(info).getByRole("region", { name: "Tags" });
    expect(within(tagsSection).getByText("#architecture")).toBeInTheDocument();
    expect(within(tagsSection).getByText("#Design")).toBeInTheDocument();

    const input = within(tagsSection).getByRole("textbox", { name: "Add image tag" });
    fireEvent.change(input, { target: { value: "Cybercore" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(patchedTags).toEqual([{ id: "img-a", tags: ["architecture", "Cybercore", "Design"] }]),
    );
    expect(within(tagsSection).getByText("#Cybercore")).toBeInTheDocument();

    fireEvent.click(within(tagsSection).getByRole("button", { name: "Remove tag Design" }));
    await waitFor(() =>
      expect(patchedTags.at(-1)).toEqual({ id: "img-a", tags: ["architecture", "Cybercore"] }),
    );
    expect(within(tagsSection).queryByText("#Design")).toBeNull();
    // Removing a pill returns keyboard focus to the tag input.
    expect(document.activeElement).toBe(input);
  });

  it("serializes rapid add-then-remove saves so Drive never keeps a removed tag", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const requests: string[][] = [];
    let inFlight = 0;
    let maxConcurrent = 0;

    renderPanel();
    await screen.findByRole("list", { name: "Attachment list" });

    server.use(
      http.patch("/api/attachments/img-a/tags", async ({ request }) => {
        const body = (await request.json()) as { tags: string[] };
        requests.push(body.tags);
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        if (requests.length === 1) {
          await firstGate;
        }
        inFlight -= 1;
        return HttpResponse.json({
          ...ATTACHMENTS[0],
          tags: body.tags,
        });
      }),
    );

    const info = screen.getByRole("complementary", { name: "Attachment info" });
    const tagsSection = within(info).getByRole("region", { name: "Tags" });
    const input = within(tagsSection).getByRole("textbox", { name: "Add image tag" });

    // Add "Temp", then immediately remove it before the first PATCH completes.
    fireEvent.change(input, { target: { value: "Temp" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(within(tagsSection).getByText("#Temp")).toBeInTheDocument();

    fireEvent.click(within(tagsSection).getByRole("button", { name: "Remove tag Temp" }));
    await waitFor(() => expect(within(tagsSection).queryByText("#Temp")).toBeNull());
    // Second request must wait for the first scoped mutation to finish.
    expect(requests).toHaveLength(1);

    releaseFirst();
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(maxConcurrent).toBe(1);
    expect(requests).toEqual([
      ["architecture", "Design", "Temp"],
      ["architecture", "Design"],
    ]);
    expect(within(tagsSection).queryByText("#Temp")).toBeNull();
  });

  it.each([
    ["both saves fail", [500, 500], []],
    ["the first save works and the second fails", [200, 500], ["First"]],
  ])("shows only the tags the server stored when %s", async (_name, statuses, stored) => {
    const released: (() => void)[] = [];
    const client = renderPanel().queryClient;
    await screen.findByRole("list", { name: "Attachment list" });
    let requests = 0;
    server.use(
      // Offline from the list's point of view: only the rollback can correct the shown tags.
      http.get("/api/attachments", () => HttpResponse.error()),
      http.patch("/api/attachments/img-b/tags", async ({ request }) => {
        const { tags } = (await request.json()) as { tags: string[] };
        const status = statuses[requests];
        requests += 1;
        await new Promise<void>((resolve) => released.push(resolve));
        return status === 200
          ? HttpResponse.json({ ...ATTACHMENTS[1], tags })
          : HttpResponse.json({ code: "internal", message: "Failed" }, { status });
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Details for orphan.png" }));
    const info = screen.getByRole("complementary", { name: "Attachment info" });
    const input = within(info).getByRole("textbox", { name: "Add image tag" });
    for (const tag of ["First", "Second"]) {
      fireEvent.change(input, { target: { value: tag } });
      fireEvent.keyDown(input, { key: "Enter" });
    }
    await waitFor(() => expect(released).toHaveLength(1));
    released[0]();
    await waitFor(() => expect(released).toHaveLength(2));
    released[1]();
    expect(await within(info).findByRole("alert")).toHaveTextContent("Failed");

    const lists = client.getQueriesData<AttachmentsResponse>({ queryKey: ["attachments"] });
    expect(lists).toHaveLength(1);
    const shown = lists[0][1]?.attachments.find((entry) => entry.id === "img-b");
    expect(shown?.tags ?? []).toEqual(stored);
  });

  /** Answers each tag save by hand, and each list request made from now on. */
  function holdRequests() {
    const saves: { id: string; tags: string[]; answer: (ok: boolean) => void }[] = [];
    const lists: (() => void)[] = [];
    server.use(
      http.get("/api/attachments", async () => {
        await new Promise<void>((resolve) => lists.push(resolve));
        return HttpResponse.json({ folderId: "att-folder", attachments: ATTACHMENTS });
      }),
      http.patch("/api/attachments/:id/tags", async ({ params, request }) => {
        const id = String(params.id);
        const { tags } = (await request.json()) as { tags: string[] };
        const ok = await new Promise<boolean>((answer) => saves.push({ id, tags, answer }));
        return ok
          ? HttpResponse.json({ ...ATTACHMENTS.find((entry) => entry.id === id), tags })
          : HttpResponse.json({ code: "internal", message: "Failed" }, { status: 500 });
      }),
    );
    return { saves, lists };
  }

  function addTag(name: string, tag: string) {
    const details = screen.getByRole("button", { name: `Details for ${name}` });
    if (details.getAttribute("aria-expanded") !== "true") {
      fireEvent.click(details);
    }
    const input = screen.getByRole("textbox", { name: "Add image tag" });
    fireEvent.change(input, { target: { value: tag } });
    fireEvent.keyDown(input, { key: "Enter" });
  }

  const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));

  it("keeps a tag added again after a failure when the list was being read", async () => {
    renderPanel();
    await screen.findByRole("list", { name: "Attachment list" });
    const { saves, lists } = holdRequests();
    addTag("orphan.png", "One");
    await waitFor(() => expect(saves).toHaveLength(1));
    saves[0].answer(false);
    await waitFor(() => expect(lists).toHaveLength(1));
    addTag("orphan.png", "One");
    await waitFor(() => expect(saves).toHaveLength(2));
    lists[0]();
    await settle();
    addTag("orphan.png", "Two");
    saves[1].answer(true);
    await waitFor(() => expect(saves).toHaveLength(3));
    expect(saves[2].tags).toEqual(["One", "Two"]);
    saves[2].answer(true);
    // The read that was given up is done again once every save is over.
    await waitFor(() => expect(lists).toHaveLength(2));
    lists[1]();
  });

  it("keeps the tags of an image being saved when another image's save fails", async () => {
    renderPanel();
    await screen.findByRole("list", { name: "Attachment list" });
    const { saves, lists } = holdRequests();
    addTag("orphan.png", "One");
    await waitFor(() => expect(saves).toHaveLength(1));
    addTag("diagram.png", "Other");
    await waitFor(() => expect(saves).toHaveLength(2));
    saves[1].answer(false);
    expect(await screen.findByRole("alert")).toHaveTextContent("Failed");
    // Time for a list read to start, if the failure asks for one too early.
    await settle();
    expect(lists).toHaveLength(0);
    addTag("orphan.png", "Two");
    saves[0].answer(true);
    await waitFor(() => expect(saves).toHaveLength(3));
    expect(saves[2]).toMatchObject({ id: "img-b", tags: ["One", "Two"] });
    expect(lists).toHaveLength(0);
    saves[2].answer(true);
    await waitFor(() => expect(lists).toHaveLength(1));
    lists[0]();
  });

  it("fetches the list again after a failed tag save", async () => {
    const { listUrls } = renderPanel();
    await screen.findByRole("list", { name: "Attachment list" });
    server.use(http.patch("/api/attachments/:id/tags", () => HttpResponse.error()));
    const before = listUrls.length;
    const info = screen.getByRole("complementary", { name: "Attachment info" });
    const input = within(info).getByRole("textbox", { name: "Add image tag" });
    fireEvent.change(input, { target: { value: "Lost" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(listUrls.length).toBe(before + 1));
  });

  it("pre-selects a focused attachment in the Attachment info sidebar", async () => {
    renderPanel({ focusAttachment: { id: "img-c", key: 1 } });
    await screen.findByRole("list", { name: "Attachment list" });
    const info = screen.getByRole("complementary", { name: "Attachment info" });
    expect(within(info).getByRole("heading", { name: "shared.png" })).toBeInTheDocument();
    expect(within(info).getByText("#Y2K aesthetic")).toBeInTheDocument();
  });

  it("copies the image Markdown from the copy menu", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const t = "2026-11-01T10:00:00.000Z";
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json({
          rootId: "root",
          folders: [{ id: "att-folder", name: "_attachments", parentId: "root", modifiedTime: t }],
          files: [],
          images: [{ id: "img-b", name: "orphan.png", parentId: "att-folder", modifiedTime: t }],
          truncated: false,
        }),
      ),
    );
    renderPanel();
    await screen.findByRole("list", { name: "Attachment list" });
    fireEvent.click(screen.getByRole("button", { name: "Copy orphan.png" }));
    // jsdom has no ClipboardItem, so copying the image is unavailable but still discoverable.
    const copyImageItem = await screen.findByRole("menuitem", { name: "Copy image" });
    expect(copyImageItem).toHaveAttribute("aria-disabled", "true");
    expect(copyImageItem).toHaveAttribute("title", "This browser cannot copy images");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy Markdown" }));
    expect(await screen.findByText("Copied Markdown.")).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith("![orphan.png](/_attachments/orphan.png)");
    expect(screen.queryByRole("menuitem", { name: "Copy Markdown" })).toBeNull();
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("copies the original image as a PNG clipboard item", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    server.use(
      http.get(
        "/api/files/img-b/blob",
        () => new HttpResponse(png, { headers: { "content-type": "image/png" } }),
      ),
    );
    const items: Record<string, Promise<Blob>>[] = [];
    class FakeClipboardItem {
      constructor(data: Record<string, Promise<Blob>>) {
        items.push(data);
      }
    }
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    const write = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write } });
    try {
      renderPanel();
      await screen.findByRole("list", { name: "Attachment list" });
      fireEvent.click(screen.getByRole("button", { name: "Copy orphan.png" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Copy image" }));
      expect(write).toHaveBeenCalledTimes(1);
      const blob = await items[0]["image/png"];
      expect(new Uint8Array(await blob.arrayBuffer())).toEqual(png);
      expect(await screen.findByText("Copied image.")).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("warns about referencing notes, trashes the file and drops it from the list", async () => {
    const { deleted } = renderPanel();
    await screen.findByRole("list", { name: "Attachment list" });

    fireEvent.click(screen.getByRole("button", { name: "Delete shared.png" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete image" });
    const warning = within(dialog).getByRole("note", { name: "Still referenced" });
    expect(warning).toHaveTextContent("2 notes still show this image");
    expect(
      within(warning)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(["Plan", "Notes"]);

    fireEvent.click(within(dialog).getByRole("button", { name: "Move to Trash" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(deleted).toEqual(["img-c"]);
    expect(cardNames()).toEqual(["diagram.png", "orphan.png"]);
    expect(screen.getByRole("status")).toHaveTextContent("Moved “shared.png” to Drive Trash.");
  });

  it("counts notes that embed an image by relative path in Used in and the delete warning", async () => {
    const indexRequests: URL[] = [];
    server.use(
      http.get("/api/vault/index", ({ request }) => {
        indexRequests.push(new URL(request.url));
        const t = "2026-11-01T10:00:00.000Z";
        return HttpResponse.json({
          rootId: "root",
          folders: [
            { id: "att-folder", name: "_attachments", parentId: "root", modifiedTime: t },
            { id: "folder", name: "Work", parentId: "root", modifiedTime: t },
          ],
          files: [{ id: "n3", name: "Relative.md", parentId: "folder", modifiedTime: t }],
          images: ATTACHMENTS.map((entry) => ({
            id: entry.id,
            name: entry.name,
            parentId: "att-folder",
            modifiedTime: t,
          })),
          truncated: false,
        });
      }),
    );
    renderPanel({ docs: [...DOCS, doc("n3", "Relative.md", "![o](../_attachments/orphan.png)")] });
    await screen.findByRole("list", { name: "Attachment list" });

    fireEvent.click(screen.getByRole("button", { name: "Details for orphan.png" }));
    const usage = await within(
      screen.getByRole("complementary", { name: "Attachment info" }),
    ).findByRole("region", { name: "Used in" });
    await waitFor(() => expect(usage).toHaveTextContent("· 1"));
    expect(within(usage).getByRole("button", { name: /Relative/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Delete orphan.png" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete image" });
    expect(within(dialog).getByRole("note", { name: "Still referenced" })).toHaveTextContent(
      "1 note still shows this image",
    );
    expect(indexRequests).toHaveLength(1);
  });

  it("waits for the vault index before confirming a delete when a note has relative references", async () => {
    server.use(
      http.get("/api/vault/index", async () => {
        await delay("infinite");
        return HttpResponse.json({});
      }),
    );
    renderPanel({ docs: [...DOCS, doc("n3", "Relative.md", "![o](../_attachments/orphan.png)")] });
    await screen.findByRole("list", { name: "Attachment list" });

    const info = screen.getByRole("complementary", { name: "Attachment info" });
    expect(within(info).getByText("Checking notes…")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Delete orphan.png" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete image" });
    expect(within(dialog).getByRole("status")).toHaveTextContent("Checking which notes show");
    expect(within(dialog).getByRole("button", { name: "Move to Trash" })).toBeDisabled();
  });

  it("says usage is incomplete when the vault index cannot be loaded", async () => {
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json({ code: "upstream", message: "Boom" }, { status: 500 }),
      ),
    );
    const { deleted } = renderPanel({
      docs: [...DOCS, doc("n3", "Relative.md", "![o](../_attachments/orphan.png)")],
    });
    await screen.findByRole("list", { name: "Attachment list" });

    fireEvent.click(screen.getByRole("button", { name: "Details for orphan.png" }));
    const usage = within(screen.getByRole("complementary", { name: "Attachment info" })).getByRole(
      "region",
      { name: "Used in" },
    );
    expect(
      await within(usage).findByText(
        /No note found, but some image references could not be checked/,
      ),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Delete orphan.png" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete image" });
    expect(within(dialog).getByRole("note", { name: "Usage not fully checked" })).toHaveTextContent(
      "other notes may still show this image",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Move to Trash" }));
    await waitFor(() => expect(deleted).toEqual(["img-b"]));
  });

  it("says usage is incomplete when the vault index is truncated", async () => {
    server.use(
      http.get("/api/vault/index", () =>
        HttpResponse.json({ rootId: "root", folders: [], files: [], images: [], truncated: true }),
      ),
    );
    renderPanel({ docs: [...DOCS, doc("n3", "Relative.md", "![o](../_attachments/orphan.png)")] });
    await screen.findByRole("list", { name: "Attachment list" });

    fireEvent.click(screen.getByRole("button", { name: "Delete orphan.png" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete image" });
    expect(
      await within(dialog).findByRole("note", { name: "Usage not fully checked" }),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Move to Trash" })).toBeEnabled();
  });

  it("deletes an unused image without a warning", async () => {
    const { deleted } = renderPanel();
    await screen.findByRole("list", { name: "Attachment list" });
    fireEvent.click(screen.getByRole("button", { name: "Delete orphan.png" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete image" });
    expect(within(dialog).queryByRole("note")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Move to Trash" }));
    await waitFor(() => expect(deleted).toEqual(["img-b"]));
  });

  it("disables delete when offline", async () => {
    renderPanel({ offline: true });
    await screen.findByRole("list", { name: "Attachment list" });
    const remove = screen.getByRole("button", { name: "Delete orphan.png" });
    expect(remove).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(remove);
    expect(screen.queryByRole("dialog", { name: "Delete image" })).not.toBeInTheDocument();
  });

  it("lists attachments from a configured nested Attachments folder path", async () => {
    updateSettings({ attachmentsFolder: "Assets/Images" });
    const { listUrls } = renderPanel();
    const list = await screen.findByRole("list", { name: "Attachment list" });
    expect(listUrls[0]?.searchParams.get("folder")).toBe("Assets/Images");
    expect(within(list).getByRole("listitem", { name: "diagram.png" })).toBeInTheDocument();
  });

  it("shows an empty state", async () => {
    server.use(
      http.get("/api/attachments", () => HttpResponse.json({ folderId: null, attachments: [] })),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <AttachmentsPanel docs={[]} vaultPinned offline={false} onOpenNote={() => undefined} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/No attachments yet/)).toBeInTheDocument();
  });

  it("hides tag UI, disables tag filtering, and falls back to full blob previews when tags and thumbnails are false", async () => {
    renderPanel({
      capabilities: { ...DEFAULT_CAPABILITIES, tags: false, thumbnails: false },
    });
    const list = await screen.findByRole("list", { name: "Attachment list" });

    const searchInput = screen.getByRole("searchbox", { name: "Search attachments" });
    expect(searchInput).toHaveAttribute("placeholder", "Search by filename…");

    // Card thumbnail falls back to the full blob URL, lazy, without inline styles.
    const diagramCard = within(list).getByRole("listitem", { name: "diagram.png" });
    const cardImg = diagramCard.querySelector<HTMLImageElement>("img")!;
    expect(cardImg.getAttribute("src")).toBe("/api/files/img-a/blob");
    expect(cardImg.getAttribute("style")).toBeNull();

    // Opening details hides the Tags section and uses the full blob preview.
    fireEvent.click(within(diagramCard).getByRole("button", { name: "Details for diagram.png" }));
    const info = screen.getByRole("complementary", { name: "Attachment info" });
    expect(within(info).queryByRole("region", { name: "Tags" })).toBeNull();
    expect(within(info).queryByRole("textbox", { name: "Add image tag" })).toBeNull();
    const detailImg = info.querySelector<HTMLImageElement>("img")!;
    expect(detailImg.getAttribute("src")).toBe("/api/files/img-a/blob");

    // Searching by tag matches nothing, while filename search still works.
    fireEvent.change(searchInput, { target: { value: "architecture" } });
    expect(screen.getByText("No attachments match.")).toBeInTheDocument();
    fireEvent.change(searchInput, { target: { value: "#architecture" } });
    expect(screen.getByText("No attachments match.")).toBeInTheDocument();
    fireEvent.change(searchInput, { target: { value: "diagram" } });
    expect(cardNames()).toEqual(["diagram.png"]);
  });

  it("uses permanent delete wording and feedback when trash capability is false", async () => {
    const { deleted } = renderPanel({
      capabilities: { ...DEFAULT_CAPABILITIES, trash: false },
    });
    await screen.findByRole("list", { name: "Attachment list" });

    fireEvent.click(screen.getByRole("button", { name: "Delete shared.png" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete image" });
    expect(dialog).toHaveTextContent("Delete shared.png permanently? This can't be undone.");
    expect(dialog.textContent?.match(/can't be undone/gi) ?? []).toHaveLength(1);
    expect(dialog).not.toHaveTextContent(/Drive Trash/i);
    expect(within(dialog).queryByRole("button", { name: "Move to Trash" })).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(deleted).toEqual(["img-c"]);
    expect(screen.getByRole("status")).toHaveTextContent("Deleted “shared.png”.");
  });

  it("names .trash instead of Drive Trash when deleting an attachment on S3", async () => {
    const { deleted } = renderPanel({
      backend: "s3",
      capabilities: { ...DEFAULT_CAPABILITIES, trash: true },
    });
    await screen.findByRole("list", { name: "Attachment list" });

    fireEvent.click(screen.getByRole("button", { name: "Delete shared.png" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete image" });
    expect(dialog).toHaveTextContent(
      "Move shared.png to .trash? You can recover it from storage later.",
    );
    expect(dialog).not.toHaveTextContent(/Drive/i);

    fireEvent.click(within(dialog).getByRole("button", { name: "Move to .trash" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(deleted).toEqual(["img-c"]);
    expect(screen.getByRole("status")).toHaveTextContent("Moved “shared.png” to .trash.");
  });

  it("uses neutral storage wording for tag 404 and 429 errors on S3, keeping Drive wording on Drive", async () => {
    const submitTag = async () => {
      const info = await screen.findByRole("complementary", { name: "Attachment info" });
      const tagsSection = within(info).getByRole("region", { name: "Tags" });
      const input = within(tagsSection).getByRole("textbox", { name: "Add image tag" });
      fireEvent.change(input, { target: { value: "fresh" } });
      fireEvent.keyDown(input, { key: "Enter" });
      return within(tagsSection).findByRole("alert");
    };

    const s3NotFound = renderPanel({ backend: "s3" });
    server.use(
      http.patch("/api/attachments/:id/tags", () =>
        HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 }),
      ),
    );
    expect(await submitTag()).toHaveTextContent("This image could not be found in storage.");
    s3NotFound.unmount();

    const s3RateLimited = renderPanel({ backend: "s3" });
    server.use(
      http.patch("/api/attachments/:id/tags", () =>
        HttpResponse.json({ code: "rate_limited", message: "Slow down" }, { status: 429 }),
      ),
    );
    expect(await submitTag()).toHaveTextContent("Storage is busy. Try again shortly.");
    s3RateLimited.unmount();

    const driveNotFound = renderPanel({ backend: "drive" });
    server.use(
      http.patch("/api/attachments/:id/tags", () =>
        HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 }),
      ),
    );
    expect(await submitTag()).toHaveTextContent("This image could not be found on Google Drive.");
    driveNotFound.unmount();

    const driveRateLimited = renderPanel({ backend: "drive" });
    server.use(
      http.patch("/api/attachments/:id/tags", () =>
        HttpResponse.json({ code: "rate_limited", message: "Slow down" }, { status: 429 }),
      ),
    );
    expect(await submitTag()).toHaveTextContent("Google Drive is busy. Try again shortly.");
    driveRateLimited.unmount();
  });
});

describe("attachment helpers", () => {
  it("formats sizes", () => {
    expect(formatBytes(undefined)).toBeNull();
    expect(formatBytes(900)).toBe("900 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(25 * 1024 * 1024)).toBe("25 MB");
  });

  describe("useCopyImageMarkdown", () => {
    const image = { id: "img-b", name: "orphan.png", url: "/api/files/img-b/blob" };
    const indexWith = (name: string) => ({
      rootId: "root",
      folders: [],
      files: [],
      images: [{ id: "img-b", name, parentId: "root", modifiedTime: "2026-11-01T10:00:00.000Z" }],
      truncated: false,
    });

    /** Copies with a cached index that predates a rename, and returns the copied text. */
    async function copyWithOldIndex(answer: () => Promise<Response>) {
      server.use(http.get("/api/vault/index", answer));
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      const client = new QueryClient();
      client.setQueryData(VAULT_INDEX_KEY, indexWith("before-rename.png"), { updatedAt: 1 });
      const { result } = renderHook(() => useCopyImageMarkdown(), {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      });
      try {
        await result.current.copyMarkdown(image);
        return writeText.mock.calls[0]?.[0] as string;
      } finally {
        Reflect.deleteProperty(navigator, "clipboard");
      }
    }

    it("reads the vault again when the cached index is old", async () => {
      expect(await copyWithOldIndex(async () => HttpResponse.json(indexWith("orphan.png")))).toBe(
        "![orphan.png](/orphan.png)",
      );
    });

    it("copies the file URL when the vault takes too long", async () => {
      let answer = () => {};
      const held = new Promise<void>((resolve) => (answer = resolve));
      const copied = await copyWithOldIndex(async () => {
        await held;
        return HttpResponse.json(indexWith("orphan.png"));
      });
      answer();
      expect(copied).toBe("![orphan.png](/api/files/img-b/blob)");
    });
  });

  describe("portableImageMarkdown", () => {
    const t = "2026-11-01T10:00:00.000Z";
    const image = (id: string, name: string) => ({ id, name, url: `/api/files/${id}/blob` });
    const index = {
      rootId: "root",
      folders: [{ id: "att", name: "_attachments", parentId: "root", modifiedTime: t }],
      files: [],
      images: [
        { id: "x", name: "a [b].png", parentId: "att", modifiedTime: t },
        { id: "y", name: "50% off #1?.png", parentId: "att", modifiedTime: t },
        { id: "old", name: "image.png", parentId: "att", modifiedTime: t, createdTime: "2026-01" },
        { id: "new", name: "image.png", parentId: "att", modifiedTime: t, createdTime: "2026-02" },
      ],
      truncated: false,
    };

    it("writes the path from the vault root, which resolves back to the image", () => {
      expect(portableImageMarkdown(image("x", "a [b].png"), index)).toBe(
        "![a \\[b\\].png](</_attachments/a [b].png>)",
      );
      expect(portableImageMarkdown(image("y", "50% off #1?.png"), index)).toBe(
        "![50% off #1?.png](</_attachments/50%25 off %231%3F.png>)",
      );
    });

    it("keeps the file URL when the name breaks the Markdown of the path", () => {
      for (const name of ["a`b.png", "a\nb.png"]) {
        const broken = { id: "z", name, parentId: "att", modifiedTime: t };
        expect(portableImageMarkdown(image("z", name), { ...index, images: [broken] })).toContain(
          "](/api/files/z/blob)",
        );
      }
    });

    it("keeps the file URL when the path is unknown or leads to another image", () => {
      const url = "![image.png](/api/files/new/blob)";
      expect(portableImageMarkdown(image("new", "image.png"), index)).toBe(url);
      expect(portableImageMarkdown(image("new", "image.png"), undefined)).toBe(url);
      expect(portableImageMarkdown(image("old", "image.png"), index)).toBe(
        "![image.png](/_attachments/image.png)",
      );
    });
  });
});
