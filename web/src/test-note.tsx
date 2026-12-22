import type { EditorView } from "@codemirror/view";
import { act, type BoundFunctions, type queries, render, within } from "@testing-library/react";
import { type JSXElementConstructor, type ReactNode, useEffect, useRef } from "react";
import { Editor, type EditorHandle } from "./components/Editor";
import { findNoteView, parseNote, waitForNoteView } from "./test-editor";
import { setViewPref } from "./viewPrefs";

/**
 * Mounts the note editor (the only note view) on `text` for tests of what it renders: fence
 * widgets, links, images. The editor lives in a shadow root, so `note` runs Testing Library
 * queries inside it, where `screen` cannot reach.
 */
export interface RenderedNote {
  view: EditorView;
  shadow: ShadowRoot;
  /** Testing Library queries scoped to the editor (widgets, their menus and notices). */
  note: BoundFunctions<typeof queries>;
  /** Applies a change made outside the editor (e.g. a remote edit), as the app's sync does. */
  setText: (text: string) => void;
  unmount: () => void;
}

export interface RenderNoteOptions {
  /**
   * Receives the whole note after each edit the editor makes (a board move, a task toggle); omit
   * to lock the note read-only.
   */
  onRewriteNote?: (nextText: string) => void;
  /** Wraps the editor, e.g. in providers or a Profiler. */
  wrapper?: JSXElementConstructor<{ children: ReactNode }>;
}

export async function renderNote(
  text: string,
  { onRewriteNote, wrapper }: RenderNoteOptions = {},
): Promise<RenderedNote> {
  setViewPref("readOnly", onRewriteNote === undefined);
  const handle: { current: EditorHandle | null } = { current: null };
  // The note's latest text, as the app's draft hands it to live queries.
  let latest = text;
  const rewrite = (next: string) => {
    latest = next;
    onRewriteNote?.(next);
  };
  const rendered = render(
    <Editor
      initialText={text}
      onChange={rewrite}
      onToggleTask={onRewriteNote === undefined ? undefined : rewrite}
      getFullText={() => latest}
      editorRef={handle}
    />,
    { wrapper },
  );
  // Waiting would advance fake timers, which a test may start before mounting the note.
  const view = findNoteView(rendered.container) ?? (await waitForNoteView(rendered.container));
  parseNote(view);
  const shadow = view.root as ShadowRoot;
  return {
    view,
    shadow,
    note: within(view.dom),
    setText: (next) => {
      latest = next;
      act(() => handle.current?.syncText(next));
      parseNote(view);
    },
    unmount: rendered.unmount,
  };
}

/**
 * A wrapper standing in for a surrounding click handler, to prove widget clicks stay inside. It
 * listens natively: a widget renders through a portal into the editor's shadow root, where a
 * React `onClick` on an ancestor can see one native click twice.
 */
export function clickWrapper(onClick: () => void) {
  return function Clicks({ children }: { children: ReactNode }) {
    const ref = useRef<HTMLDivElement>(null);
    useEffect(() => {
      const element = ref.current;
      element?.addEventListener("click", onClick);
      return () => element?.removeEventListener("click", onClick);
    }, []);
    return <div ref={ref}>{children}</div>;
  };
}
