// Generic live inline previews for fenced code blocks in the CodeMirror editor (ADR 0010):
// - Driven by `FencePluginMeta` entries that declare the `live-preview` surface.
// - When the cursor is outside a closed top-level fence, the source folds into a widget shell
//   whose body hosts the plugin's React component via a portal from `Editor` (with a native
//   "Edit" button to unfold it, Obsidian Live Preview style).
// - When the cursor is inside the fence (or for blockquoted / list-nested fences), the source
//   stays editable and a live preview renders right underneath the closing fence.
import { isolateHistory } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import {
  EditorSelection,
  type EditorState,
  type Extension,
  Facet,
  Prec,
  type Range,
  StateField,
} from "@codemirror/state";
import {
  type Command,
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  WidgetType,
} from "@codemirror/view";
import { selectionTouches } from "./concealMarkup";
import { BUILT_IN_FENCE_META, type FencePluginMeta } from "./fencePluginMeta";
import { fenceBodyRange } from "./fenceRewrite";

type SyntaxNode = ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]>;

export type FenceWidgetMode = "collapsed" | "live";

export interface FenceWidgetSlot {
  readonly key: number;
  readonly dom: HTMLElement;
  /** Primary plugin language, lower-cased (matches `FencePluginMeta.language`). */
  readonly language: string;
  readonly source: string;
  /**
   * Exact raw bytes between the opening and closing fence lines for a closed top-level unindented
   * fence (matching `fenceBodyRange`), or `null` when the fence cannot be spliced byte-exactly.
   */
  readonly body: string | null;
  readonly mode: FenceWidgetMode;
  /** 1-based position among this plugin's fences, in document order. */
  readonly ordinal: number;
}

const DEFAULT_ESTIMATED_HEIGHT = 96;

const BUILT_IN_PLUGINS: readonly FencePluginMeta[] = Object.values(BUILT_IN_FENCE_META);
const DEFAULT_LIVE_PLUGINS: readonly FencePluginMeta[] = BUILT_IN_PLUGINS.filter((meta) =>
  meta.surfaces.includes("live-preview"),
);

function heightKey(language: string, ordinal: number): string {
  return `${language}#${ordinal}`;
}

/**
 * Tracks active CodeMirror fence widget containers so `Editor` can render each plugin's React
 * component into its slot via React portals (`useSyncExternalStore`) without per-widget roots.
 */
export class FenceWidgetRegistry {
  private nextKey = 1;
  private readonly slots = new Map<HTMLElement, FenceWidgetSlot>();
  private readonly heights = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private snapshot: readonly FenceWidgetSlot[] = [];

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): readonly FenceWidgetSlot[] => this.snapshot;

  heightFor(language: string, ordinal: number): number | undefined {
    return this.heights.get(heightKey(language, ordinal));
  }

  recordHeight(language: string, ordinal: number, height: number): void {
    if (height > 0) {
      this.heights.set(heightKey(language, ordinal), height);
    }
  }

  /** Releases any CSSOM `min-height` reservation once the slot's rendered content has settled. */
  settle(dom: HTMLElement): void {
    dom.style.removeProperty("min-height");
    // Chrome writes CSSOM changes back to the attribute lazily; reading it first makes the
    // removal stick instead of leaving an empty style attribute behind.
    if (dom.getAttribute("style") === "") {
      dom.removeAttribute("style");
    }
    const slot = this.slots.get(dom);
    if (slot !== undefined) {
      const height = dom.getBoundingClientRect().height;
      if (height > 0) {
        this.recordHeight(slot.language, slot.ordinal, height);
      }
    }
  }

  mount(
    dom: HTMLElement,
    language: string,
    source: string,
    body: string | null,
    mode: FenceWidgetMode,
    ordinal: number,
  ): void {
    const existing = this.slots.get(dom);
    if (
      existing !== undefined &&
      existing.language === language &&
      existing.source === source &&
      existing.body === body &&
      existing.mode === mode &&
      existing.ordinal === ordinal
    ) {
      return;
    }
    const key = existing?.key ?? this.nextKey++;
    this.slots.set(dom, { key, dom, language, source, body, mode, ordinal });
    this.emit();
  }

  unmount(dom: HTMLElement): void {
    if (!this.slots.delete(dom)) {
      return;
    }
    this.emit();
  }

  private emit(): void {
    this.snapshot = Array.from(this.slots.values());
    for (const listener of this.listeners) {
      listener();
    }
  }
}

interface ResolvedLivePlugin {
  readonly language: string;
  readonly rewritesOwnFence: boolean;
}

function buildPluginMap(
  plugins: readonly FencePluginMeta[],
): ReadonlyMap<string, ResolvedLivePlugin> {
  const map = new Map<string, ResolvedLivePlugin>();
  for (const plugin of plugins) {
    if (!plugin.surfaces.includes("live-preview")) {
      continue;
    }
    const entry: ResolvedLivePlugin = {
      language: plugin.language.toLowerCase(),
      rewritesOwnFence: plugin.capabilities.includes("rewrite-own-fence"),
    };
    if (!map.has(entry.language)) {
      map.set(entry.language, entry);
    }
    if (plugin.aliases !== undefined) {
      for (const alias of plugin.aliases) {
        const lower = alias.toLowerCase();
        if (!map.has(lower)) {
          map.set(lower, entry);
        }
      }
    }
  }
  return map;
}

const fenceWidgetRegistry = Facet.define<FenceWidgetRegistry, FenceWidgetRegistry | null>({
  combine: (values) => values.at(-1) ?? null,
});

export const fencePreviewPlugins = Facet.define<
  readonly FencePluginMeta[],
  ReadonlyMap<string, ResolvedLivePlugin>
>({
  combine: (values) => buildPluginMap(values.at(-1) ?? DEFAULT_LIVE_PLUGINS),
});

/** Lower-cased first word of a fence info string (the fence language), or `undefined` when empty. */
export function fenceLanguageToken(info: string): string | undefined {
  return /^\S+/.exec(info.trim())?.[0]?.toLowerCase();
}

/**
 * True when a fence with this info string belongs to a `live-preview` fence plugin in the editor's
 * plugin facet (built-in, enabled user, or unapproved user plugin), so `fencePreviews` renders it.
 */
export function isLivePreviewFence(state: EditorState, info: string): boolean {
  const token = fenceLanguageToken(info);
  return token !== undefined && state.facet(fencePreviewPlugins).has(token);
}

interface WidgetMount {
  header: HTMLElement;
  body: HTMLElement;
  language: string;
  source: string;
  rawBody: string | null;
  mode: FenceWidgetMode;
  ordinal: number;
  rewritesOwnFence: boolean;
  readOnly: boolean;
  registry: FenceWidgetRegistry | null;
}

const widgetMounts = new WeakMap<HTMLElement, WidgetMount>();

function widgetClassName(language: string, mode: FenceWidgetMode): string {
  return mode === "live"
    ? `cm-fence-widget cm-${language}-widget cm-fence-widget-live cm-${language}-widget-live`
    : `cm-fence-widget cm-${language}-widget`;
}

function badgeLabel(language: string, mode: FenceWidgetMode): string {
  if (mode === "live") {
    return "Live preview";
  }
  return language.length > 0 ? language[0].toUpperCase() + language.slice(1) : "";
}

function populateHeader(
  container: HTMLElement,
  header: HTMLElement,
  language: string,
  mode: FenceWidgetMode,
  readOnly: boolean,
  view: EditorView,
): void {
  const badge = document.createElement("span");
  badge.className = "cm-fence-badge";
  badge.textContent = badgeLabel(language, mode);

  if (mode === "collapsed" && !readOnly) {
    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "cm-fence-edit-btn";
    editBtn.textContent = "Edit";
    editBtn.setAttribute("aria-label", `Edit ${language}`);
    editBtn.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    editBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      // Compute the live fence position at click time so typing above the block never invalidates `eq()`.
      const blockStart = view.posAtDOM(container);
      const openLine = view.state.doc.lineAt(blockStart);
      const target = Math.min(openLine.to + 1, view.state.doc.length);
      view.dispatch({ selection: EditorSelection.cursor(target) });
      view.focus();
    });
    header.replaceChildren(badge, editBtn);
  } else {
    header.replaceChildren(badge);
  }
}

class FencePreviewWidget extends WidgetType {
  constructor(
    readonly language: string,
    readonly source: string,
    readonly body: string | null,
    readonly mode: FenceWidgetMode,
    readonly ordinal: number,
    readonly rewritesOwnFence: boolean,
    readonly readOnly: boolean,
    private readonly registry: FenceWidgetRegistry | null,
  ) {
    super();
  }

  eq(other: FencePreviewWidget): boolean {
    return (
      other.language === this.language &&
      other.source === this.source &&
      other.body === this.body &&
      other.mode === this.mode &&
      other.ordinal === this.ordinal &&
      other.rewritesOwnFence === this.rewritesOwnFence &&
      other.readOnly === this.readOnly
    );
  }

  get estimatedHeight(): number {
    return this.registry?.heightFor(this.language, this.ordinal) ?? DEFAULT_ESTIMATED_HEIGHT;
  }

  toDOM(view: EditorView): HTMLElement {
    const container = document.createElement("div");
    container.className = widgetClassName(this.language, this.mode);

    const header = document.createElement("div");
    header.className = "cm-fence-header";
    populateHeader(container, header, this.language, this.mode, this.readOnly, view);

    const body = document.createElement("div");
    body.className = "cm-fence-body";
    body.addEventListener("mousedown", (event) => {
      const mount = widgetMounts.get(container);
      if (mount === undefined || !mount.rewritesOwnFence) {
        return;
      }
      const target = event.target;
      const el =
        target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
      // Keep native focus/selection for form controls (e.g. Add card input) and links, while
      // preventing contenteditable from moving the editor caret onto the fence on a card press.
      if (el?.closest("input, textarea, select, a") !== null) {
        return;
      }
      event.preventDefault();
    });

    const registry = view.state.facet(fenceWidgetRegistry);
    const cachedHeight = registry?.heightFor(this.language, this.ordinal);
    if (cachedHeight !== undefined && cachedHeight > 0) {
      body.style.setProperty("min-height", `${cachedHeight}px`);
    }

    container.append(header, body);

    widgetMounts.set(container, {
      header,
      body,
      language: this.language,
      source: this.source,
      rawBody: this.body,
      mode: this.mode,
      ordinal: this.ordinal,
      rewritesOwnFence: this.rewritesOwnFence,
      readOnly: this.readOnly,
      registry,
    });
    registry?.mount(body, this.language, this.source, this.body, this.mode, this.ordinal);
    return container;
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const mount = widgetMounts.get(dom);
    if (mount === undefined) {
      return false;
    }
    if (
      mount.language !== this.language ||
      mount.mode !== this.mode ||
      mount.readOnly !== this.readOnly
    ) {
      dom.className = widgetClassName(this.language, this.mode);
      populateHeader(dom, mount.header, this.language, this.mode, this.readOnly, view);
      mount.language = this.language;
      mount.mode = this.mode;
      mount.readOnly = this.readOnly;
    }
    if (mount.source !== this.source) {
      const height = mount.body.getBoundingClientRect().height;
      if (height > 0) {
        mount.registry?.recordHeight(this.language, this.ordinal, height);
        mount.body.style.setProperty("min-height", `${height}px`);
      }
      mount.source = this.source;
    }
    mount.rawBody = this.body;
    mount.ordinal = this.ordinal;
    mount.rewritesOwnFence = this.rewritesOwnFence;
    mount.registry?.mount(
      mount.body,
      this.language,
      this.source,
      this.body,
      this.mode,
      this.ordinal,
    );
    view.requestMeasure();
    return true;
  }

  destroy(dom: HTMLElement): void {
    const mount = widgetMounts.get(dom);
    if (mount === undefined) {
      return;
    }
    const height = mount.body.getBoundingClientRect().height;
    if (height > 0) {
      mount.registry?.recordHeight(mount.language, mount.ordinal, height);
    }
    widgetMounts.delete(dom);
    mount.registry?.unmount(mount.body);
  }

  ignoreEvent(event: Event): boolean {
    const target = event.target;
    const el =
      target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
    if (el === null) {
      return false;
    }
    // Let clicks and keyboard events on links, checkboxes, labels, and the Edit button run natively.
    if (el.closest("a, input, button, label") !== null) {
      return true;
    }
    // Interactive `rewrite-own-fence` plugins handle their own pointer/click events inside the body
    // without CodeMirror unfolding the collapsed widget on a card press.
    if (this.rewritesOwnFence && el.closest(".cm-fence-body") !== null) {
      return true;
    }
    return this.mode === "live";
  }
}

function spliceableFenceBodyRange(
  state: EditorState,
  node: SyntaxNode,
): { from: number; to: number } | null {
  if (node.parent?.name !== "Document") {
    return null;
  }
  const marks = node.getChildren("CodeMark");
  if (marks.length < 2) {
    return null;
  }
  const openLine = state.doc.lineAt(node.from);
  const hasLeadingBom = openLine.from === 0 && state.sliceDoc(0, 1) === "\uFEFF";
  const fenceStart = openLine.from + (hasLeadingBom ? 1 : 0);
  if (node.from !== fenceStart && !(hasLeadingBom && node.from === 0)) {
    return null;
  }
  const closeLine = state.doc.lineAt(marks[marks.length - 1].from);
  const fenceText = state.sliceDoc(fenceStart, closeLine.to);
  const body = fenceBodyRange(fenceText, 0, fenceText.length);
  if (body === null) {
    return null;
  }
  return { from: fenceStart + body.start, to: fenceStart + body.end };
}

function enclosingFencedCode(node: SyntaxNode | null): SyntaxNode | null {
  let current = node;
  while (current !== null) {
    if (current.name === "FencedCode") {
      return current;
    }
    current = current.parent;
  }
  return null;
}

/**
 * Replaces the raw body of the fence hosted at `dom` in one isolated undoable CodeMirror
 * transaction. Returns `false` if the editor is read-only, the widget is unmounted, the fence is
 * not spliceable byte-exactly, or the current body no longer equals `expectedBody` (stale).
 */
export function rewriteFenceBody(
  view: EditorView,
  dom: HTMLElement,
  expectedBody: string,
  nextBody: string,
): boolean {
  if (view.state.readOnly) {
    return false;
  }
  const container = dom.closest<HTMLElement>(".cm-fence-widget") ?? dom;
  const mount = widgetMounts.get(container);
  if (mount === undefined) {
    return false;
  }
  let pos: number;
  try {
    pos = view.posAtDOM(container);
  } catch {
    return false;
  }
  const tree = syntaxTree(view.state);
  let node: SyntaxNode | null = null;
  if (mount.mode === "collapsed") {
    const openLine = view.state.doc.lineAt(pos);
    const searchPos =
      openLine.from === 0 && view.state.sliceDoc(0, 1) === "\uFEFF" ? 1 : openLine.from;
    const candidate = enclosingFencedCode(tree.resolveInner(searchPos, 1));
    if (candidate !== null && view.state.doc.lineAt(candidate.from).from === pos) {
      node = candidate;
    }
  } else {
    const closeLine = view.state.doc.lineAt(pos);
    const candidate = enclosingFencedCode(tree.resolveInner(closeLine.from, 1));
    if (candidate !== null) {
      const marks = candidate.getChildren("CodeMark");
      if (marks.length >= 2 && view.state.doc.lineAt(marks[marks.length - 1].from).to === pos) {
        node = candidate;
      }
    }
  }
  if (node === null) {
    return false;
  }
  const bodyRange = spliceableFenceBodyRange(view.state, node);
  if (bodyRange === null) {
    return false;
  }
  if (view.state.sliceDoc(bodyRange.from, bodyRange.to) !== expectedBody) {
    return false;
  }
  const insert = nextBody === "" || nextBody.endsWith("\n") ? nextBody : `${nextBody}\n`;
  view.dispatch({
    changes: { from: bodyRange.from, to: bodyRange.to, insert },
    annotations: isolateHistory.of("full"),
  });
  return true;
}

const SKIP_NODES = new Set([
  "Paragraph",
  "ATXHeading1",
  "ATXHeading2",
  "ATXHeading3",
  "ATXHeading4",
  "ATXHeading5",
  "ATXHeading6",
  "SetextHeading1",
  "SetextHeading2",
  "Table",
  "HorizontalRule",
  "HTMLBlock",
  "Frontmatter",
]);

function buildDecorations(state: EditorState): DecorationSet {
  const pluginMap = state.facet(fencePreviewPlugins);
  if (pluginMap.size === 0) {
    return Decoration.none;
  }
  const registry = state.facet(fenceWidgetRegistry);
  const ranges: Range<Decoration>[] = [];
  // Each plugin's fences are visited in document order.
  const ordinals = new Map<string, number>();

  syntaxTree(state).iterate({
    enter(ref) {
      if (SKIP_NODES.has(ref.name)) {
        return false;
      }
      if (ref.name !== "FencedCode") {
        return;
      }
      const node = ref.node;
      const info = node.getChild("CodeInfo");
      if (info === null) {
        return false;
      }
      const token = fenceLanguageToken(state.sliceDoc(info.from, info.to));
      if (token === undefined) {
        return false;
      }
      const resolved = pluginMap.get(token);
      if (resolved === undefined) {
        return false;
      }
      const { language, rewritesOwnFence } = resolved;
      // Also number a fence that its blockquote or list closes, so count before skipping.
      const ordinal = (ordinals.get(language) ?? 0) + 1;
      ordinals.set(language, ordinal);
      const marks = node.getChildren("CodeMark");
      // Wait until the fence is closed so typing a new block never swallows the rest of the doc.
      if (marks.length < 2) {
        return false;
      }

      // Join Lezer `CodeText` children so blockquote prefixes (`> `) are cleanly excluded.
      const source = node
        .getChildren("CodeText")
        .map((chunk) => state.sliceDoc(chunk.from, chunk.to))
        .join("")
        .replace(/\r?\n$/, "");

      const bodyRange = spliceableFenceBodyRange(state, node);
      const body = bodyRange === null ? null : state.sliceDoc(bodyRange.from, bodyRange.to);

      const openLine = state.doc.lineAt(node.from);
      const closeLine = state.doc.lineAt(marks[marks.length - 1].from);
      const isTopLevel =
        node.parent?.name === "Document" &&
        state.sliceDoc(openLine.from, node.from).trim().length === 0;
      const replaceFrom = isTopLevel ? openLine.from : node.from;
      const replaceTo = isTopLevel ? closeLine.to : node.to;

      const editing = selectionTouches(state, replaceFrom, replaceTo);
      if (editing || !isTopLevel) {
        ranges.push(
          Decoration.widget({
            widget: new FencePreviewWidget(
              language,
              source,
              body,
              "live",
              ordinal,
              rewritesOwnFence,
              state.readOnly,
              registry,
            ),
            block: true,
            side: 1,
          }).range(closeLine.to),
        );
      } else {
        ranges.push(
          Decoration.replace({
            widget: new FencePreviewWidget(
              language,
              source,
              body,
              "collapsed",
              ordinal,
              rewritesOwnFence,
              state.readOnly,
              registry,
            ),
            block: true,
          }).range(replaceFrom, replaceTo),
        );
      }
      return false;
    },
  });

  return Decoration.set(ranges, true);
}

const fencePreviewField = StateField.define<DecorationSet>({
  create(state) {
    return buildDecorations(state);
  },
  update(value, tr) {
    const treeChanged = syntaxTree(tr.state) !== syntaxTree(tr.startState);
    const pluginsChanged =
      tr.state.facet(fencePreviewPlugins) !== tr.startState.facet(fencePreviewPlugins);
    const readOnlyChanged = tr.startState.readOnly !== tr.state.readOnly;
    if (!tr.docChanged && !treeChanged && !pluginsChanged && !readOnlyChanged) {
      // O(1) fast path for cursor movement in notes with no live-preview fence blocks.
      if (value.size === 0 || tr.selection === undefined) {
        return value;
      }
    }
    return buildDecorations(tr.state);
  },
  provide: (field) => EditorView.decorations.from(field),
});

interface FoldedRange {
  readonly from: number;
  readonly to: number;
}

function foldedRanges(state: EditorState): FoldedRange[] {
  const decos = state.field(fencePreviewField, false);
  if (decos === undefined || decos.size === 0) {
    return [];
  }
  const ranges: FoldedRange[] = [];
  decos.between(0, state.doc.length, (from, to, value) => {
    if (
      from < to &&
      value.spec.widget instanceof FencePreviewWidget &&
      value.spec.widget.mode === "collapsed"
    ) {
      ranges.push({ from, to });
    }
  });
  return ranges;
}

function moveIntoFolded(view: EditorView, pos: number): true {
  view.dispatch({
    selection: EditorSelection.cursor(pos),
    scrollIntoView: true,
    userEvent: "select",
  });
  return true;
}

function moveVerticallyAcrossFolded(view: EditorView, forward: boolean): boolean {
  const { selection } = view.state;
  if (selection.ranges.length !== 1 || !selection.main.empty) {
    return false;
  }
  const folded = foldedRanges(view.state);
  if (folded.length === 0) {
    return false;
  }
  const range = selection.main;
  const target = view.moveVertically(range, forward);
  if (forward) {
    if (target.head <= range.head) {
      return false;
    }
    for (const block of folded) {
      if (range.head < block.from && target.head >= block.from) {
        return moveIntoFolded(view, block.from);
      }
    }
    return false;
  }
  if (target.head >= range.head) {
    return false;
  }
  for (let i = folded.length - 1; i >= 0; i--) {
    const block = folded[i];
    if (range.head > block.to && target.head <= block.to) {
      return moveIntoFolded(view, block.to);
    }
  }
  return false;
}

/** Move down onto the opening edge of a folded fence block instead of skipping over it. */
export const fenceCursorLineDown: Command = (view) => moveVerticallyAcrossFolded(view, true);

/** Move up onto the closing edge of a folded fence block instead of skipping over it. */
export const fenceCursorLineUp: Command = (view) => moveVerticallyAcrossFolded(view, false);

/** Unfold a folded fence block when pressing Backspace at the start of the line after it. */
export const fenceDeleteBackward: Command = (view) => {
  const { selection } = view.state;
  if (selection.ranges.length !== 1 || !selection.main.empty) {
    return false;
  }
  const head = selection.main.head;
  for (const block of foldedRanges(view.state)) {
    if (head === block.to + 1) {
      return moveIntoFolded(view, block.to);
    }
  }
  return false;
};

/** Unfold a folded fence block when pressing Delete at the end of the line before it. */
export const fenceDeleteForward: Command = (view) => {
  const { selection } = view.state;
  if (selection.ranges.length !== 1 || !selection.main.empty) {
    return false;
  }
  const head = selection.main.head;
  for (const block of foldedRanges(view.state)) {
    if (head === block.from - 1) {
      return moveIntoFolded(view, block.from);
    }
  }
  return false;
};

const fenceNavigationKeymap = Prec.high(
  keymap.of([
    { key: "ArrowDown", run: fenceCursorLineDown },
    { key: "ArrowUp", run: fenceCursorLineUp },
    { mac: "Ctrl-n", run: fenceCursorLineDown },
    { mac: "Ctrl-p", run: fenceCursorLineUp },
  ]),
);

const fenceDeleteKeymap = Prec.highest(
  keymap.of([
    { key: "Backspace", run: fenceDeleteBackward, shift: fenceDeleteBackward },
    { key: "Delete", run: fenceDeleteForward },
  ]),
);

const FENCE_PREVIEW_THEME = EditorView.theme({
  ".cm-fence-widget": {
    margin: "0",
    padding: "0.5rem 0 0.75rem",
    border: "0 solid transparent",
    backgroundColor: "transparent",
    whiteSpace: "normal",
  },
  ".cm-fence-widget-live": {
    paddingTop: "0.375rem",
  },
  ".cm-fence-header": {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "0.5rem",
    marginBottom: "0.375rem",
    fontFamily:
      'var(--markyard-font-ui, var(--default-font-family, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif))',
    lineHeight: "1.25",
  },
  ".cm-fence-badge": {
    fontSize: "0.6875rem",
    fontWeight: "600",
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    color: "var(--cm-quote, #525252)",
  },
  ".cm-fence-edit-btn": {
    // A 24px target (WCAG 2.5.8).
    minHeight: "1.5rem",
    padding: "0.125rem 0.5rem",
    borderRadius: "0.375rem",
    border: "1px solid var(--cm-widget-border, #d4d4d4)",
    backgroundColor: "var(--cm-popup-bg, #ffffff)",
    color: "var(--cm-fg, #171717)",
    fontFamily: "inherit",
    fontSize: "0.75rem",
    fontWeight: "500",
    lineHeight: "1.25",
    cursor: "pointer",
  },
  ".cm-fence-edit-btn:hover": {
    opacity: "0.85",
  },
  ".cm-fence-edit-btn:focus-visible": {
    outline: "2px solid var(--markyard-accent, var(--cm-link, #2563eb))",
    outlineOffset: "2px",
  },
});

/** Live inline previews for `live-preview` fence plugins inside CodeMirror. */
export function fencePreviews(
  registry: FenceWidgetRegistry,
  plugins?: readonly FencePluginMeta[],
): Extension {
  return [
    fenceWidgetRegistry.of(registry),
    ...(plugins !== undefined ? [fencePreviewPlugins.of(plugins)] : []),
    fencePreviewField,
    fenceNavigationKeymap,
    fenceDeleteKeymap,
    FENCE_PREVIEW_THEME,
  ];
}
