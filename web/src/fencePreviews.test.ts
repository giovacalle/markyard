import { defaultKeymap, history, undo } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { yamlFrontmatter } from "@codemirror/lang-yaml";
import { ensureSyntaxTree } from "@codemirror/language";
import { Compartment, EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { matchCodeLanguage } from "./editorCodeLanguages";
import type { FencePluginMeta } from "./fencePluginMeta";
import {
  fencePreviewPlugins,
  fencePreviews,
  FenceWidgetRegistry,
  rewriteFenceBody,
} from "./fencePreviews";

const boardMeta: FencePluginMeta = {
  language: "board",
  aliases: ["Kanbn"],
  surfaces: ["live-preview"],
  capabilities: ["source", "rewrite-own-fence"],
};

const diagramMeta: FencePluginMeta = {
  language: "diagram",
  surfaces: ["live-preview"],
  capabilities: ["source"],
};

const chartMeta: FencePluginMeta = {
  language: "chart",
  surfaces: ["preview"],
  capabilities: ["source"],
};

let activeViews: EditorView[] = [];

afterEach(() => {
  for (const view of activeViews) {
    view.destroy();
  }
  activeViews = [];
});

function mountView(
  doc: string,
  cursor: number,
  plugins: readonly FencePluginMeta[] = [boardMeta, chartMeta],
  extraExtensions: readonly import("@codemirror/state").Extension[] = [],
): {
  view: EditorView;
  registry: FenceWidgetRegistry;
} {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const registry = new FenceWidgetRegistry();
  const state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(cursor),
    extensions: [
      history(),
      yamlFrontmatter({
        content: markdown({ base: markdownLanguage, codeLanguages: matchCodeLanguage }),
      }),
      fencePreviews(registry, plugins),
      keymap.of(defaultKeymap),
      ...extraExtensions,
    ],
  });
  const view = new EditorView({ state, parent });
  activeViews.push(view);
  ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
  view.dispatch({});
  return { view, registry };
}

describe("fencePreviews generic CodeMirror extension", () => {
  it("keeps container DOM, body DOM, and registry snapshot identical across cursor moves and edits outside the fence", () => {
    const doc = ["# Notes", "", "```board", "## Todo", "- One", "```", "", "Footer text"].join(
      "\n",
    );
    const { view, registry } = mountView(doc, 0);

    const snapshotBefore = registry.getSnapshot();
    expect(snapshotBefore).toHaveLength(1);
    const bodyBefore = snapshotBefore[0].dom;
    const containerBefore = view.dom.querySelector<HTMLElement>(".cm-fence-widget");
    expect(containerBefore).not.toBeNull();
    expect(containerBefore?.contains(bodyBefore)).toBe(true);

    const onChange = vi.fn();
    const unsubscribe = registry.subscribe(onChange);

    // Move cursor to another outside position.
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Footer")) });
    // Insert text above the fence.
    view.dispatch({ changes: { from: 0, to: 0, insert: "Prefix " } });
    ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    // Insert text below the fence.
    const end = view.state.doc.length;
    view.dispatch({ changes: { from: end, to: end, insert: "\nTail line" } });
    ensureSyntaxTree(view.state, view.state.doc.length, 5_000);

    unsubscribe();

    const containerAfter = view.dom.querySelector<HTMLElement>(".cm-fence-widget");
    expect(containerAfter).toBe(containerBefore);
    expect(registry.getSnapshot()).toBe(snapshotBefore);
    expect(registry.getSnapshot()[0].dom).toBe(bodyBefore);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("matches live-preview aliases case-insensitively and ignores preview-only plugins", () => {
    const doc = [
      "Intro",
      "",
      "```Kanbn",
      "item: one",
      "```",
      "",
      "```chart",
      "series: 1,2,3",
      "```",
      "",
      "Outro",
    ].join("\n");
    const { view, registry } = mountView(doc, 0, [boardMeta, chartMeta]);

    const slots = registry.getSnapshot();
    expect(slots).toHaveLength(1);
    expect(slots[0]).toMatchObject({
      language: "board",
      source: "item: one",
      mode: "collapsed",
      ordinal: 1,
    });
    expect(view.dom.querySelector(".cm-board-widget")).not.toBeNull();
    expect(view.dom.querySelector(".cm-chart-widget")).toBeNull();
  });

  it("counts ordinals independently per primary language, counting unclosed fences before skipping them", () => {
    const doc = [
      "Intro",
      "",
      "> ```board",
      "> unclosed board inside blockquote",
      "",
      "```diagram",
      "first diagram",
      "```",
      "",
      "> ```Kanbn",
      "> quoted board",
      "> ```",
      "",
      "```diagram",
      "second diagram",
      "```",
      "",
      "```board",
      "third board",
      "```",
    ].join("\n");
    const { registry } = mountView(doc, 0, [boardMeta, diagramMeta]);

    const slots = registry.getSnapshot();
    expect(
      slots.map(({ language, ordinal, mode, source }) => ({ language, ordinal, mode, source })),
    ).toEqual([
      { language: "diagram", ordinal: 1, mode: "collapsed", source: "first diagram" },
      { language: "board", ordinal: 2, mode: "live", source: "quoted board" },
      { language: "diagram", ordinal: 2, mode: "collapsed", source: "second diagram" },
      { language: "board", ordinal: 3, mode: "collapsed", source: "third board" },
    ]);
  });

  it("reserves the last measured height via CSSOM min-height across edits and remounts, and clears it cleanly on settle", () => {
    const doc = ["Intro", "", "```board", "alpha", "```", "", "Outro"].join("\n");
    const { view, registry } = mountView(doc, doc.indexOf("alpha"));

    const slot = registry.getSnapshot()[0];
    expect(slot?.mode).toBe("live");
    const body = slot.dom;

    // Default jsdom height is 0: editing sets neither min-height nor a style attribute.
    const alphaPos = view.state.doc.toString().indexOf("alpha");
    view.dispatch({ changes: { from: alphaPos, to: alphaPos + 5, insert: "beta" } });
    ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    expect(body.style.getPropertyValue("min-height")).toBe("");
    expect(body.hasAttribute("style")).toBe(false);

    // Scope the bounding-rect spy to the widget body element so CodeMirror's layout isn't altered.
    vi.spyOn(body, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      width: 400,
      height: 120,
      top: 0,
      left: 0,
      right: 400,
      bottom: 120,
      toJSON: () => ({}),
    });

    const betaPos = view.state.doc.toString().indexOf("beta");
    view.dispatch({ changes: { from: betaPos, to: betaPos + 4, insert: "gamma" } });
    ensureSyntaxTree(view.state, view.state.doc.length, 5_000);

    expect(body.style.getPropertyValue("min-height")).toBe("120px");
    expect(registry.getSnapshot()[0]?.source).toBe("gamma");

    registry.settle(body);
    expect(body.style.getPropertyValue("min-height")).toBe("");
    expect(body.hasAttribute("style")).toBe(false);

    // Unclosing and re-closing the fence forces a fresh toDOM mount, which applies the cached height.
    const closePos = view.state.doc.toString().lastIndexOf("```");
    view.dispatch({ changes: { from: closePos, to: closePos + 3, insert: "" } });
    ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    expect(registry.getSnapshot()).toHaveLength(0);

    view.dispatch({ changes: { from: closePos, to: closePos, insert: "```" } });
    ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    const remountedBody = registry.getSnapshot()[0]?.dom;
    expect(remountedBody).toBeDefined();
    expect(remountedBody).not.toBe(body);
    expect(remountedBody?.style.getPropertyValue("min-height")).toBe("120px");

    registry.settle(remountedBody!);
    expect(remountedBody?.style.getPropertyValue("min-height")).toBe("");
    expect(remountedBody?.hasAttribute("style")).toBe(false);
  });

  it("applies generic and per-language widget classes, badge text, and Edit button aria-label", () => {
    const doc = ["Intro", "", "```board", "cards", "```", "", "Outro"].join("\n");
    const { view } = mountView(doc, 0);

    const container = view.dom.querySelector<HTMLElement>(".cm-fence-widget");
    expect(container).not.toBeNull();
    expect(container?.classList.contains("cm-fence-widget")).toBe(true);
    expect(container?.classList.contains("cm-board-widget")).toBe(true);
    expect(container?.classList.contains("cm-fence-widget-live")).toBe(false);
    expect(container?.classList.contains("cm-board-widget-live")).toBe(false);

    const badge = container?.querySelector(".cm-fence-badge");
    expect(badge?.textContent).toBe("Board");

    const editBtn = container?.querySelector<HTMLButtonElement>('button[aria-label="Edit board"]');
    expect(editBtn).not.toBeNull();
    expect(editBtn?.classList.contains("cm-fence-edit-btn")).toBe(true);

    editBtn?.click();

    const liveContainer = view.dom.querySelector<HTMLElement>(".cm-fence-widget-live");
    expect(liveContainer).not.toBeNull();
    expect(liveContainer?.classList.contains("cm-board-widget-live")).toBe(true);
    expect(liveContainer?.querySelector(".cm-fence-badge")?.textContent).toBe("Live preview");
    expect(liveContainer?.querySelector('button[aria-label="Edit board"]')).toBeNull();
  });

  it("exposes raw body on spliceable fences, rewrites in both collapsed and live modes in one undoable step, and rejects read-only, stale, or nested fences", () => {
    const doc = ["Intro", "", "```board", "## Todo", "- One", "```", "", "Outro"].join("\n");
    const { view, registry } = mountView(doc, 0, [boardMeta]);

    const slot = registry.getSnapshot()[0];
    expect(slot?.mode).toBe("collapsed");
    expect(slot?.body).toBe("## Todo\n- One\n");

    // Stale expectedBody is rejected without touching the doc.
    expect(rewriteFenceBody(view, slot!.dom, "## Todo\n- Stale\n", "## Todo\n- Two\n")).toBe(false);
    expect(view.state.doc.toString()).toBe(doc);

    // Collapsed rewrite replaces only the body, normalizes missing trailing newline, and isolates history.
    view.dispatch({ changes: { from: 0, to: 0, insert: "A " } });
    ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    const beforeRewrite = view.state.doc.toString();
    expect(rewriteFenceBody(view, slot!.dom, "## Todo\n- One\n", "## Todo\n- Two")).toBe(true);
    expect(view.state.doc.toString()).toBe(
      ["A Intro", "", "```board", "## Todo", "- Two", "```", "", "Outro"].join("\n"),
    );
    // One undo reverts only the rewrite, keeping the earlier unrelated edit intact.
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(beforeRewrite);

    // Live mode rewrite (cursor inside the fence).
    ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    view.dispatch({
      selection: EditorSelection.cursor(view.state.doc.toString().indexOf("- One")),
    });
    ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    const liveSlot = registry.getSnapshot()[0];
    expect(liveSlot?.mode).toBe("live");
    expect(liveSlot?.body).toBe("## Todo\n- One\n");
    expect(rewriteFenceBody(view, liveSlot!.dom, "## Todo\n- One\n", "## Todo\n- Three\n")).toBe(
      true,
    );
    expect(view.state.doc.toString()).toBe(
      ["A Intro", "", "```board", "## Todo", "- Three", "```", "", "Outro"].join("\n"),
    );
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(beforeRewrite);
  });

  it("keeps back-to-back rewrites as separate undo steps", () => {
    const doc = ["Intro", "", "```board", "- One", "```"].join("\n");
    const { view, registry } = mountView(doc, 0, [boardMeta]);
    const dom = registry.getSnapshot()[0]!.dom;

    expect(rewriteFenceBody(view, dom, "- One\n", "- Two\n")).toBe(true);
    ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    const afterFirst = view.state.doc.toString();
    expect(rewriteFenceBody(view, dom, "- Two\n", "- Three\n")).toBe(true);

    // Without isolated history the two adjacent rewrites would merge into one undo step.
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(afterFirst);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);
  });

  it("rejects rewrites when EditorState.readOnly is true and omits body for blockquoted or indented fences", () => {
    const doc = [
      "Intro",
      "",
      "```board",
      "- One",
      "```",
      "",
      "> ```board",
      "> - Quoted",
      "> ```",
      "",
      "  ```board",
      "  - Indented",
      "  ```",
    ].join("\n");
    const { view, registry } = mountView(doc, 0, [boardMeta], [EditorState.readOnly.of(true)]);

    const slots = registry.getSnapshot();
    expect(slots).toHaveLength(3);
    expect(slots[0]?.body).toBe("- One\n");
    expect(slots[1]?.body).toBeNull();
    expect(slots[2]?.body).toBeNull();

    expect(rewriteFenceBody(view, slots[0]!.dom, "- One\n", "- Two\n")).toBe(false);
    expect(view.state.doc.toString()).toBe(doc);
  });

  it("prevents default mousedown on interactive fence body controls without blocking inputs or read-only plugins", () => {
    const doc = ["Intro", "", "```board", "- One", "```", "", "```diagram", "A-->B", "```"].join(
      "\n",
    );
    const { registry } = mountView(doc, 0, [boardMeta, diagramMeta]);
    const [boardSlot, diagramSlot] = registry.getSnapshot();
    expect(boardSlot?.language).toBe("board");
    expect(diagramSlot?.language).toBe("diagram");

    const card = document.createElement("div");
    const input = document.createElement("input");
    boardSlot!.dom.append(card, input);

    const cardDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    card.dispatchEvent(cardDown);
    expect(cardDown.defaultPrevented).toBe(true);
    expect(registry.getSnapshot()[0]?.mode).toBe("collapsed");

    const inputDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    input.dispatchEvent(inputDown);
    expect(inputDown.defaultPrevented).toBe(false);
    expect(registry.getSnapshot()[0]?.mode).toBe("collapsed");

    // Stop propagation after the widget body listener so CodeMirror's own mousedown handler doesn't run:
    // a non-rewrite plugin's body listener must not prevent default.
    const diagramChild = document.createElement("div");
    diagramSlot!.dom.append(diagramChild);
    diagramSlot!.dom.addEventListener("mousedown", (event) => event.stopPropagation(), {
      once: true,
    });
    const diagramDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    diagramChild.dispatchEvent(diagramDown);
    expect(diagramDown.defaultPrevented).toBe(false);
  });

  it("reconfigures active plugins via the fencePreviewPlugins facet in a Compartment without remounting unchanged widgets", () => {
    const doc = ["Intro", "", "```board", "- One", "```", "", "```diagram", "A-->B", "```"].join(
      "\n",
    );
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const registry = new FenceWidgetRegistry();
    const compartment = new Compartment();
    const state = EditorState.create({
      doc,
      selection: EditorSelection.cursor(0),
      extensions: [
        yamlFrontmatter({
          content: markdown({ base: markdownLanguage, codeLanguages: matchCodeLanguage }),
        }),
        fencePreviews(registry),
        compartment.of(fencePreviewPlugins.of([boardMeta])),
      ],
    });
    const view = new EditorView({ state, parent });
    activeViews.push(view);
    ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    view.dispatch({});

    expect(registry.getSnapshot().map((s) => s.language)).toEqual(["board"]);
    const boardDomBefore = registry.getSnapshot()[0]?.dom;

    // Adding diagramMeta builds the new widget while keeping the unchanged board widget DOM intact.
    view.dispatch({
      effects: compartment.reconfigure(fencePreviewPlugins.of([boardMeta, diagramMeta])),
    });
    ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    expect(registry.getSnapshot().map((s) => s.language)).toEqual(["board", "diagram"]);
    expect(registry.getSnapshot()[0]?.dom).toBe(boardDomBefore);

    // Removing boardMeta removes its slot while keeping diagramMeta mounted.
    const diagramDomBefore = registry.getSnapshot()[1]?.dom;
    view.dispatch({ effects: compartment.reconfigure(fencePreviewPlugins.of([diagramMeta])) });
    ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    expect(registry.getSnapshot().map((s) => s.language)).toEqual(["diagram"]);
    expect(registry.getSnapshot()[0]?.dom).toBe(diagramDomBefore);
  });

  it("records settled widget body height on settle() and uses padding instead of vertical margin on .cm-fence-widget", () => {
    const doc = ["Intro", "", "```board", "- One", "```", "", "Outro"].join("\n");
    const { view, registry } = mountView(doc, 0, [boardMeta]);

    const body = registry.getSnapshot()[0]!.dom;
    body.style.setProperty("min-height", "96px");
    vi.spyOn(body, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      width: 400,
      height: 28,
      top: 0,
      left: 0,
      right: 400,
      bottom: 28,
      toJSON: () => ({}),
    });

    registry.settle(body);
    expect(body.style.getPropertyValue("min-height")).toBe("");
    expect(body.hasAttribute("style")).toBe(false);
    expect(registry.heightFor("board", 1)).toBe(28);

    const css = Array.from(document.querySelectorAll("style"), (el) => el.textContent ?? "").join(
      "\n",
    );
    expect(css).toMatch(/\.cm-fence-widget\s*\{[^}]*margin:\s*0(?:px)?;/);
    expect(css).toMatch(/\.cm-fence-widget\s*\{[^}]*padding:\s*0\.5rem 0 0\.75rem;/);
    expect(css).toMatch(/\.cm-fence-widget-live\s*\{[^}]*padding-top:\s*0\.375rem;/);
    expect(view.dom.querySelector(".cm-fence-widget")).not.toBeNull();
  });

  it("keeps a fence collapsed at the cursor in read-only and toggles immediately via Compartment", () => {
    const readOnlyCompartment = new Compartment();
    const doc = ["Intro", "", "```board", "- One", "```", "", "Outro"].join("\n");
    const { view, registry } = mountView(
      doc,
      doc.indexOf("- One"),
      [boardMeta],
      [readOnlyCompartment.of(EditorState.readOnly.of(false))],
    );

    // Editable with cursor inside the fence: live mode with raw fence lines visible.
    expect(registry.getSnapshot()[0]?.mode).toBe("live");

    // Locking via Compartment collapses the fence immediately with no selection or doc change.
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(true)),
    });
    expect(registry.getSnapshot()[0]?.mode).toBe("collapsed");

    // Unlocking via Compartment returns to live mode immediately with no selection or doc change.
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(false)),
    });
    expect(registry.getSnapshot()[0]?.mode).toBe("live");
  });
});
