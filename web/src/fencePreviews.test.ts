import { defaultKeymap } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { yamlFrontmatter } from "@codemirror/lang-yaml";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { matchCodeLanguage } from "./editorCodeLanguages";
import type { FencePluginMeta } from "./fencePluginMeta";
import { fencePreviews, FenceWidgetRegistry } from "./fencePreviews";

const boardMeta: FencePluginMeta = {
  language: "board",
  aliases: ["Kanbn"],
  surfaces: ["live-preview"],
  capabilities: ["source"],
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
      yamlFrontmatter({
        content: markdown({ base: markdownLanguage, codeLanguages: matchCodeLanguage }),
      }),
      fencePreviews(registry, plugins),
      keymap.of(defaultKeymap),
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
});
