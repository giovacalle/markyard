import { EditorView } from "@codemirror/view";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { App } from "./App";
import { getViewPrefs, resetViewPrefs, setViewPref } from "./viewPrefs";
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

function signedInWith(text: string) {
  server.use(
    http.get("/api/session", () => HttpResponse.json({ email: "owner@example.com" })),
    http.get("/api/root", () => HttpResponse.json(node("root-id", "Notes", "folder"))),
    http.get("/api/folders/root-id/children", () =>
      HttpResponse.json({ nodes: [node("doc-1", "a.md", "markdown")] }),
    ),
    http.get(
      "/api/files/doc-1/content",
      () =>
        new HttpResponse(text, {
          status: 200,
          headers: { "Content-Type": "application/octet-stream", ETag: '"etag-1"' },
        }),
    ),
    http.put(
      "/api/files/doc-1/content",
      () => new HttpResponse(null, { status: 204, headers: { ETag: '"etag-2"' } }),
    ),
  );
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

  it("locking keeps the same CodeMirror view, read-only, with read-only properties", async () => {
    history.replaceState(null, "", "/?file=doc-1");
    signedInWith("---\ntags: [alpha]\n---\n# Hello\n");
    render(<App />);

    const editor = await screen.findByRole("region", { name: "Editor" });
    const view = await vi.waitFor(() => {
      const found = findView(editor);
      if (!found) throw new Error("editor not mounted");
      return found;
    });
    expect(within(editor).getByRole("button", { name: "Edit raw YAML" })).toBeInTheDocument();
    expect(within(editor).getByRole("button", { name: "Show formatting toolbar" })).toBeVisible();

    const lockToggle = within(editor).getByRole("button", { name: "Read-only mode" });
    fireEvent.mouseDown(lockToggle);
    fireEvent.click(lockToggle);
    expect(getViewPrefs().readOnly).toBe(true);
    const locked = screen.getByRole("region", { name: "Editor" });
    expect(locked).toBe(editor);
    expect(findView(locked)).toBe(view);
    expect(view.state.readOnly).toBe(true);
    expect(within(locked).getByText("Read-only")).toBeInTheDocument();
    expect(within(locked).queryByRole("button", { name: "Show formatting toolbar" })).toBeNull();
    expect(within(locked).queryByRole("toolbar", { name: "Markdown formatting" })).toBeNull();
    // Properties render read-only: no YAML toggle, no add or delete controls.
    const properties = within(locked).getByRole("group", { name: "Properties" });
    expect(within(properties).getByRole("button", { name: "#alpha" })).toBeInTheDocument();
    expect(within(locked).queryByRole("button", { name: "Edit raw YAML" })).toBeNull();
    expect(within(locked).queryByRole("button", { name: "Add property" })).toBeNull();

    fireEvent.mouseDown(lockToggle);
    fireEvent.click(lockToggle);
    expect(findView(screen.getByRole("region", { name: "Editor" }))).toBe(view);
    expect(view.state.readOnly).toBe(false);
    expect(within(editor).getByRole("button", { name: "Edit raw YAML" })).toBeInTheDocument();
  });

  it("opens a locked note straight into a read-only editor", async () => {
    setViewPref("readOnly", true);
    history.replaceState(null, "", "/?file=doc-1");
    signedInWith("# Hello");
    render(<App />);

    const editor = await screen.findByRole("region", { name: "Editor" });
    const view = await findNoteHeading(editor, "Hello");
    expect(view.state.readOnly).toBe(true);
    expect(view.contentDOM.getAttribute("contenteditable")).toBe("false");
  });
});
