import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { App } from "./App";
import { isNoteLocked, resetLockedNotes, setNoteLocked } from "./lockedNotes";
import { resetViewPrefs } from "./viewPrefs";
import { findNoteHeading } from "./test-editor";

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledFrame: "error" });
});

afterEach(() => {
  server.resetHandlers();
  resetViewPrefs();
  history.replaceState(null, "", "/");
});

afterAll(() => {
  server.close();
});

const MODIFIED = "2026-11-20T12:00:00.000Z";

function node(id: string, name: string, kind: "folder" | "markdown" | "other") {
  return { id, name, kind, modifiedTime: MODIFIED };
}

function signedInWith(text: string, secondText = "# Second\n") {
  const puts: string[] = [];
  server.use(
    http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
    http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
    http.get("/api/folders/root-id/children", () =>
      HttpResponse.json({
        nodes: [node("doc-1", "a.md", "markdown"), node("doc-2", "b.md", "markdown")],
      }),
    ),
    http.get(
      "/api/files/doc-1/content",
      () =>
        new HttpResponse(text, {
          status: 200,
          headers: { "Content-Type": "application/octet-stream", ETag: '"etag-1"' },
        }),
    ),
    http.get(
      "/api/files/doc-2/content",
      () =>
        new HttpResponse(secondText, {
          status: 200,
          headers: { "Content-Type": "application/octet-stream", ETag: '"etag-b1"' },
        }),
    ),
    http.put("/api/files/:id/content", ({ params }) => {
      puts.push(String(params.id));
      return new HttpResponse(null, { status: 204, headers: { ETag: '"etag-2"' } });
    }),
  );
  return puts;
}

function findView(region: HTMLElement): EditorView | null {
  const textbox = region
    .querySelector('[data-testid="editor-host"]')
    ?.shadowRoot?.querySelector<HTMLElement>('[role="textbox"][aria-label="Note text"]');
  return textbox ? EditorView.findFromDOM(textbox) : null;
}

describe("editor-only note view", () => {
  it("opens a note straight into one CodeMirror editor, with no Preview region", async () => {
    history.replaceState(null, "", "/?file=doc-1");
    signedInWith("# Hello");
    render(<App />);

    const editor = await screen.findByRole("region", { name: "Editor" });
    const view = await findNoteHeading(editor, "Hello");
    expect(within(editor).queryByText("Loading editor…")).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Preview" })).toBeNull();
    expect(findView(editor)).toBe(view);
    expect(view.state.doc.toString()).toBe("# Hello");
  });

  it("locking keeps the same CodeMirror view, scopes to one note, and never triggers a save", async () => {
    const doc = "---\ntags: [alpha]\n---\n# Hello\n";
    history.replaceState(null, "", "/?file=doc-1");
    const puts = signedInWith(doc, "# Second\n");
    render(<App />);

    const editor = await screen.findByRole("region", { name: "Editor" });
    const view = await vi.waitFor(() => {
      const found = findView(editor);
      if (!found) throw new Error("editor not mounted");
      return found;
    });
    expect(within(editor).getByRole("button", { name: "Edit raw YAML" })).toBeInTheDocument();
    expect(
      await within(editor).findByRole("toolbar", { name: "Markdown formatting" }),
    ).toBeInTheDocument();
    expect(within(editor).queryByRole("button", { name: "Read-only mode" })).toBeNull();

    // Lock note A via its file tree menu: same EditorView instance, now read-only.
    fireEvent.click(await screen.findByRole("button", { name: "Actions for a.md" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Lock note" }));
    expect(isNoteLocked("doc-1")).toBe(true);
    expect(isNoteLocked("doc-2")).toBe(false);
    const locked = screen.getByRole("region", { name: "Editor" });
    expect(locked).toBe(editor);
    expect(findView(locked)).toBe(view);
    expect(view.state.readOnly).toBe(true);
    expect(view.state.doc.toString()).toBe("# Hello\n");
    const pill = within(locked).getByRole("button", { name: "Read-only: Unlock note" });
    expect(pill).toHaveTextContent("Read-only");
    expect(within(locked).queryByRole("toolbar", { name: "Markdown formatting" })).toBeNull();
    // Properties render read-only: no YAML toggle, no add or delete controls.
    const properties = within(locked).getByRole("group", { name: "Properties" });
    expect(within(properties).getByRole("button", { name: "#alpha" })).toBeInTheDocument();
    expect(within(locked).queryByRole("button", { name: "Edit raw YAML" })).toBeNull();
    expect(within(locked).queryByRole("button", { name: "Add property" })).toBeNull();

    // Switching to note B opens it editable; returning to A (even after reloading locks from storage) shows A locked.
    fireEvent.click(screen.getByRole("treeitem", { name: /b\.md/ }));
    const editorB = await screen.findByRole("region", { name: "Editor" });
    const viewB = await findNoteHeading(editorB, "Second");
    expect(viewB.state.readOnly).toBe(false);
    expect(within(editorB).queryByRole("button", { name: "Read-only: Unlock note" })).toBeNull();

    act(() => resetLockedNotes());
    fireEvent.click(screen.getByRole("treeitem", { name: /a\.md/ }));
    const editorA = await screen.findByRole("region", { name: "Editor" });
    const viewA = await findNoteHeading(editorA, "Hello");
    expect(viewA.state.readOnly).toBe(true);

    // Unlocking via the pill keeps the same EditorView and restores editability without saving.
    fireEvent.click(within(editorA).getByRole("button", { name: "Read-only: Unlock note" }), {
      detail: 1,
    });
    expect(findView(screen.getByRole("region", { name: "Editor" }))).toBe(viewA);
    expect(viewA.state.readOnly).toBe(false);
    expect(within(editorA).getByRole("button", { name: "Edit raw YAML" })).toBeInTheDocument();
    expect(viewA.state.doc.toString()).toBe("# Hello\n");
    expect(puts).toEqual([]);
  });

  it("opens a locked note straight into a read-only editor", async () => {
    setNoteLocked("doc-1", true);
    history.replaceState(null, "", "/?file=doc-1");
    signedInWith("# Hello");
    render(<App />);

    const editor = await screen.findByRole("region", { name: "Editor" });
    const view = await findNoteHeading(editor, "Hello");
    expect(view.state.readOnly).toBe(true);
    expect(view.contentDOM.getAttribute("contenteditable")).toBe("false");
  });
});
