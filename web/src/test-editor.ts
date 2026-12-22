import { ensureSyntaxTree } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { act } from "@testing-library/react";
import { vi } from "vite-plus/test";

/**
 * Test helpers for the note editor, the only note view. CodeMirror mounts in a shadow root, so
 * Testing Library queries on the note region cannot see the note text; these read it from the
 * `EditorView` instead.
 */

/** The note editor's `EditorView` inside `region`, or `null` while it is not mounted. */
export function findNoteView(region: ParentNode): EditorView | null {
  const textbox = region
    .querySelector('[data-testid="editor-host"]')
    ?.shadowRoot?.querySelector<HTMLElement>('[role="textbox"][aria-label="Note text"]');
  return textbox ? EditorView.findFromDOM(textbox) : null;
}

/** Waits for the note editor inside `region` to mount. */
export function waitForNoteView(region: ParentNode): Promise<EditorView> {
  return vi.waitFor(() => {
    const view = findNoteView(region);
    if (!view) throw new Error("note editor not mounted");
    return view;
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Waits until the note editor inside `region` holds an ATX heading line named `name`. */
export function findNoteHeading(region: ParentNode, name: string): Promise<EditorView> {
  const line = new RegExp(`^#{1,6}[ \\t]+${escapeRegExp(name)}[ \\t]*#*[ \\t]*$`, "m");
  return vi.waitFor(() => {
    const view = findNoteView(region);
    if (!view) throw new Error("note editor not mounted");
    const text = view.state.doc.toString();
    if (!line.test(text)) throw new Error(`no heading "${name}" in the note:\n${text}`);
    return view;
  });
}

/** Waits until the note editor inside `region` holds `text` (or matches it). */
export function findNoteText(region: ParentNode, text: string | RegExp): Promise<EditorView> {
  return vi.waitFor(() => {
    const view = findNoteView(region);
    if (!view) throw new Error("note editor not mounted");
    const doc = view.state.doc.toString();
    const found = typeof text === "string" ? doc.includes(text) : text.test(doc);
    if (!found) throw new Error(`"${String(text)}" not in the note:\n${doc}`);
    return view;
  });
}

/**
 * Parses the whole note now (jsdom never runs CodeMirror's idle parser), so live-preview widgets
 * such as task checkboxes and fence boards render.
 */
export function parseNote(view: EditorView): void {
  act(() => {
    ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    view.dispatch({});
  });
}

/**
 * Scrolls the note so the line holding `needle` is in CodeMirror's viewport: block image previews
 * reserve height, so lines further down a long note are not drawn until scrolled to.
 */
function revealInViewport(view: EditorView, needle: string): void {
  const pos = view.state.doc.toString().indexOf(needle);
  if (pos < 0) return;
  act(() => {
    view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: "center" }) });
  });
}

/** Waits for the editor's image preview with alt text `alt` inside `region`. */
export function findNoteImage(region: ParentNode, alt: string): Promise<HTMLImageElement> {
  return vi.waitFor(() => {
    const view = findNoteView(region);
    if (!view) throw new Error("note editor not mounted");
    const img = Array.from(
      view.dom.querySelectorAll<HTMLImageElement>(".cm-image-preview img"),
    ).find((candidate) => candidate.alt === alt);
    if (!img) {
      parseNote(view);
      revealInViewport(view, `[${alt}]`);
      throw new Error(`no image preview "${alt}" in the note`);
    }
    return img;
  });
}

/** Waits for the editor's broken-image fallback whose text is `text` inside `region`. */
export function findNoteImageFallback(region: ParentNode, text: string): Promise<HTMLElement> {
  return vi.waitFor(() => {
    const view = findNoteView(region);
    if (!view) throw new Error("note editor not mounted");
    const box = Array.from(
      view.dom.querySelectorAll<HTMLElement>(".cm-image-preview-missing"),
    ).find((candidate) => candidate.textContent === text);
    if (!box) {
      parseNote(view);
      revealInViewport(view, `[${text.slice(text.lastIndexOf(": ") + 2)}]`);
      throw new Error(`no image fallback "${text}" in the note`);
    }
    return box;
  });
}
