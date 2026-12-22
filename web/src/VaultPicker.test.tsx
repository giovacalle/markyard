import { fireEvent, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { App } from "./App";
import { isNoteLocked, setNoteLocked } from "./lockedNotes";
import { findNoteHeading } from "./test-editor";

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  server.resetHandlers();
  history.replaceState(null, "", "/");
});

afterAll(() => {
  server.close();
});

const MODIFIED = "2026-11-20T12:00:00.000Z";

function node(id: string, name: string, kind: "folder" | "markdown") {
  return { id, name, kind, modifiedTime: MODIFIED };
}

function markdown(text: string, etag: string) {
  return new HttpResponse(text, {
    headers: { "Content-Type": "application/octet-stream", ETag: `"${etag}"` },
  });
}

/** Drive's folder tree as `GET /api/drive/folders` serves it. */
function driveFolders() {
  server.use(
    http.get("/api/drive/folders", ({ request }) => {
      const parentId = new URL(request.url).searchParams.get("parentId");
      if (parentId === null) {
        return HttpResponse.json({
          parent: { id: "root", name: "My Drive" },
          folders: [node("work-id", "Work", "folder"), node("old-id", "Old vault", "folder")],
        });
      }
      if (parentId === "work-id") {
        return HttpResponse.json({
          parent: { id: "work-id", name: "Work" },
          folders: [node("projects-id", "Projects", "folder")],
        });
      }
      return HttpResponse.json({ parent: { id: parentId, name: "?" }, folders: [] });
    }),
  );
}

describe("vault onboarding", () => {
  it("lets a vault-less account browse, create and pick its folder, then opens the vault", async () => {
    let needsVaultSetup = true;
    let rootRequests = 0;
    const creates: unknown[] = [];
    const picks: unknown[] = [];
    driveFolders();
    server.use(
      http.get("/api/session", () =>
        HttpResponse.json({ email: "new@example.com", name: "New User", needsVaultSetup }),
      ),
      http.get("/api/root", () => {
        rootRequests += 1;
        return HttpResponse.json(node("notes-id", "My notes", "folder"));
      }),
      http.post("/api/drive/folders", async ({ request }) => {
        const body = (await request.json()) as { parentId?: string; name: string };
        creates.push(body);
        return HttpResponse.json(node("notes-id", body.name, "folder"), { status: 201 });
      }),
      http.put("/api/vault/root", async ({ request }) => {
        const body = (await request.json()) as { folderId: string };
        picks.push(body);
        needsVaultSetup = false;
        return HttpResponse.json({ root: node(body.folderId, "My notes", "folder") });
      }),
      http.get("/api/folders/notes-id/children", () =>
        HttpResponse.json({ nodes: [node("n1", "hello.md", "markdown")] }),
      ),
    );
    render(<App />);

    const onboarding = await screen.findByRole("region", { name: "Choose your vault folder" });
    expect(screen.getByText("New User (new@example.com)")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeInTheDocument();
    expect(
      within(onboarding).getByText(
        "Your notes live in a Google Drive folder. Pick an existing folder, use My Drive itself, or create a new one.",
      ),
    ).toBeInTheDocument();
    // My Drive itself can be the vault.
    expect(within(onboarding).getByRole("button", { name: "Use “My Drive”" })).toBeEnabled();

    // Drill into Work, then back via the breadcrumbs.
    fireEvent.click(await within(onboarding).findByRole("button", { name: "Open Work" }));
    const path = within(onboarding).getByRole("navigation", { name: "Folder path" });
    expect(within(path).getByText("Work")).toHaveAttribute("aria-current", "location");
    expect(await within(onboarding).findByRole("option", { name: "Projects" })).toBeInTheDocument();
    expect(within(onboarding).getByRole("button", { name: "Use “Work”" })).toBeEnabled();
    fireEvent.click(within(path).getByRole("button", { name: "My Drive" }));
    await within(onboarding).findByRole("button", { name: "Open Old vault" });

    // The folders are a ui-sdk Listbox: arrows select, pressing the selection clears it, and a
    // double-click opens the folder.
    const folderList = within(onboarding).getByRole("listbox", { name: "Folders in My Drive" });
    expect(folderList).toHaveAttribute("data-slot", "listbox");
    const work = within(folderList).getByRole("option", { name: "Work" });
    const oldVault = within(folderList).getByRole("option", { name: "Old vault" });
    expect(work).not.toHaveAttribute("aria-selected", "true");
    fireEvent.click(work);
    expect(work).toHaveAttribute("aria-selected", "true");
    expect(within(onboarding).getByRole("button", { name: "Use “Work”" })).toBeEnabled();
    fireEvent.keyDown(work, { key: "ArrowDown" });
    expect(oldVault).toHaveAttribute("aria-selected", "true");
    expect(oldVault).toHaveFocus();
    fireEvent.click(oldVault);
    expect(oldVault).not.toHaveAttribute("aria-selected", "true");
    expect(within(onboarding).getByRole("button", { name: "Use “My Drive”" })).toBeEnabled();
    fireEvent.doubleClick(work);
    await within(onboarding).findByRole("listbox", { name: "Folders in Work" });
    fireEvent.click(within(path).getByRole("button", { name: "My Drive" }));
    await within(onboarding).findByRole("button", { name: "Open Old vault" });

    // Invalid names are refused before any request.
    fireEvent.click(within(onboarding).getByRole("button", { name: "New folder" }));
    const input = within(onboarding).getByLabelText("New folder in My Drive");
    fireEvent.change(input, { target: { value: "a/b" } });
    fireEvent.click(within(onboarding).getByRole("button", { name: "Create" }));
    expect(within(onboarding).getByRole("alert")).toBeInTheDocument();
    expect(creates).toEqual([]);

    fireEvent.change(input, { target: { value: "My notes" } });
    fireEvent.click(within(onboarding).getByRole("button", { name: "Create" }));
    const created = await within(onboarding).findByRole("option", { name: /^My notes/ });
    expect(created).toHaveAttribute("aria-selected", "true");
    expect(creates).toEqual([{ name: "My notes" }]);
    expect(rootRequests).toBe(0);

    fireEvent.click(within(onboarding).getByRole("button", { name: "Use “My notes”" }));
    expect(await screen.findByRole("treeitem", { name: /hello\.md/ })).toBeInTheDocument();
    expect(picks).toEqual([{ folderId: "notes-id" }]);
    expect(screen.queryByRole("region", { name: "Choose your vault folder" })).toBeNull();
  });

  it("lets a vault-less account take all of My Drive as its vault", async () => {
    const picks: unknown[] = [];
    driveFolders();
    server.use(
      http.get("/api/session", () =>
        HttpResponse.json({ email: "new@example.com", name: "New User", needsVaultSetup: true }),
      ),
      http.put("/api/vault/root", async ({ request }) => {
        const body = (await request.json()) as { folderId: string };
        picks.push(body);
        return HttpResponse.json({ root: node("my-drive-id", "My Drive", "folder") });
      }),
      http.get("/api/root", () => HttpResponse.json(node("my-drive-id", "My Drive", "folder"))),
      http.get("/api/folders/my-drive-id/children", () =>
        HttpResponse.json({ nodes: [node("n1", "hello.md", "markdown")] }),
      ),
    );
    render(<App />);

    const onboarding = await screen.findByRole("region", { name: "Choose your vault folder" });
    await within(onboarding).findByRole("button", { name: "Open Work" });

    fireEvent.click(within(onboarding).getByRole("button", { name: "Use “My Drive”" }));

    expect(await screen.findByRole("treeitem", { name: /hello\.md/ })).toBeInTheDocument();
    expect(picks).toEqual([{ folderId: "root" }]);
    expect(screen.queryByRole("region", { name: "Choose your vault folder" })).toBeNull();
  });

  it("uses Drive fallback wording when loading folders fails on Drive", async () => {
    server.use(
      http.get("/api/session", () =>
        HttpResponse.json({
          email: "new@example.com",
          name: "New User",
          needsVaultSetup: true,
          backend: "drive",
        }),
      ),
      http.get("/api/drive/folders", () =>
        HttpResponse.json({ code: "upstream_error", message: "" }, { status: 500 }),
      ),
    );
    render(<App />);

    const onboarding = await screen.findByRole("region", { name: "Choose your vault folder" });
    expect(await within(onboarding).findByRole("alert")).toHaveTextContent(
      "Unable to load your Drive folders.",
    );
  });

  it("uses neutral wording for an S3 vault-less account", async () => {
    let attempts = 0;
    server.use(
      http.get("/api/session", () =>
        HttpResponse.json({
          email: "new@example.com",
          name: "New User",
          needsVaultSetup: true,
          backend: "s3",
        }),
      ),
      http.get("/api/drive/folders", () => {
        attempts += 1;
        if (attempts === 1) {
          return HttpResponse.json({ code: "upstream_error", message: "" }, { status: 500 });
        }
        return HttpResponse.json({
          parent: { id: "root", name: "My files" },
          folders: [node("work-id", "Work", "folder")],
        });
      }),
    );
    render(<App />);

    const onboarding = await screen.findByRole("region", { name: "Choose your vault folder" });
    expect(
      within(onboarding).getByText(
        "Your notes live in a folder in your storage. Pick an existing folder, use My files itself, or create a new one.",
      ),
    ).toBeInTheDocument();
    const path = within(onboarding).getByRole("navigation", { name: "Folder path" });
    expect(within(path).getByText("My files")).toHaveAttribute("aria-current", "location");
    expect(within(onboarding).getByRole("button", { name: "Use “My files”" })).toBeEnabled();
    expect(await within(onboarding).findByRole("alert")).toHaveTextContent(
      "Unable to load your folders.",
    );
    expect(onboarding.textContent).not.toMatch(/Google Drive|My Drive/i);

    fireEvent.click(within(onboarding).getByRole("button", { name: "Retry" }));
    expect(
      await within(onboarding).findByRole("listbox", { name: "Folders in My files" }),
    ).toBeInTheDocument();
    expect(onboarding.textContent).not.toMatch(/Google Drive|My Drive/i);
  });
});

describe("changing vault from Settings", () => {
  it("switches the root, drops the old vault's tree and open note", async () => {
    let rootId = "old-id";
    const picks: unknown[] = [];
    history.replaceState(null, "", "/?file=old-note");
    driveFolders();
    server.use(
      http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
      http.get("/api/root", () =>
        HttpResponse.json(node(rootId, rootId === "old-id" ? "Old vault" : "Projects", "folder")),
      ),
      http.get("/api/folders/old-id/children", () =>
        HttpResponse.json({ nodes: [node("old-note", "old.md", "markdown")] }),
      ),
      http.get("/api/files/old-note/content", () => markdown("# Old", "e-old")),
      http.get("/api/folders/projects-id/children", () =>
        HttpResponse.json({ nodes: [node("new-note", "new.md", "markdown")] }),
      ),
      http.put("/api/vault/root", async ({ request }) => {
        const body = (await request.json()) as { folderId: string };
        picks.push(body);
        rootId = body.folderId;
        return HttpResponse.json({ root: node(body.folderId, "Projects", "folder") });
      }),
    );
    render(<App />);
    setNoteLocked("old-note", true);

    const preview = await screen.findByRole("region", { name: "Editor" });
    await findNoteHeading(preview, "Old");

    fireEvent.click(screen.getByRole("button", { name: /Account:/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    const settings = await screen.findByRole("dialog", { name: "Settings" });
    fireEvent.click(within(settings).getByRole("tab", { name: "Vault" }));
    expect(within(settings).getByTestId("settings-vault-name")).toHaveTextContent("Old vault");
    fireEvent.click(within(settings).getByRole("button", { name: "Change vault…" }));

    const picker = await screen.findByRole("dialog", { name: "Choose vault folder" });
    expect(
      within(picker).getByText(
        "Pick the Google Drive folder that holds your notes, or use My Drive itself.",
      ),
    ).toBeInTheDocument();
    const oldRow = await within(picker).findByRole("option", { name: /^Old vault/ });
    expect(within(oldRow).getByText("Current vault")).toBeInTheDocument();
    fireEvent.click(within(picker).getByRole("button", { name: "Open Work" }));
    fireEvent.click(await within(picker).findByRole("option", { name: "Projects" }));
    fireEvent.click(within(picker).getByRole("button", { name: "Use “Projects”" }));

    expect(await screen.findByRole("treeitem", { name: /new\.md/ })).toBeInTheDocument();
    expect(picks).toEqual([{ folderId: "projects-id" }]);
    expect(screen.queryByRole("treeitem", { name: /old\.md/ })).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Choose vault folder" })).toBeNull();
    await vi.waitFor(() => expect(new URLSearchParams(location.search).get("file")).toBeNull());
    expect(screen.queryByRole("heading", { level: 2, name: "old.md" })).toBeNull();
    expect(isNoteLocked("old-note")).toBe(false);
  });

  it("uses neutral wording in the S3 change-vault dialog", async () => {
    server.use(
      http.get("/api/session", () =>
        HttpResponse.json({ email: "owner@example.com", backend: "s3" }),
      ),
      http.get("/api/root", () => HttpResponse.json(node("old-id", "Old vault", "folder"))),
      http.get("/api/folders/old-id/children", () =>
        HttpResponse.json({ nodes: [node("old-note", "old.md", "markdown")] }),
      ),
      http.get("/api/drive/folders", () =>
        HttpResponse.json({
          parent: { id: "root", name: "My files" },
          folders: [node("old-id", "Old vault", "folder")],
        }),
      ),
    );
    render(<App />);

    await screen.findByRole("treeitem", { name: /old\.md/ });
    fireEvent.click(screen.getByRole("button", { name: /Account:/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    const settings = await screen.findByRole("dialog", { name: "Settings" });
    fireEvent.click(within(settings).getByRole("tab", { name: "Vault" }));
    fireEvent.click(within(settings).getByRole("button", { name: "Change vault…" }));

    const picker = await screen.findByRole("dialog", { name: "Choose vault folder" });
    expect(
      within(picker).getByText("Pick the folder that holds your notes, or use My files itself."),
    ).toBeInTheDocument();
    const path = within(picker).getByRole("navigation", { name: "Folder path" });
    expect(within(path).getByText("My files")).toHaveAttribute("aria-current", "location");
    expect(within(picker).getByRole("button", { name: "Use “My files”" })).toBeEnabled();
    expect(
      await within(picker).findByRole("listbox", { name: "Folders in My files" }),
    ).toBeInTheDocument();
    expect(picker.textContent).not.toMatch(/Google Drive|My Drive/i);
  });
});
