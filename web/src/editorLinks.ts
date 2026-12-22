// Live links, wikilinks, and bare-URL bookmark cards inside the CodeMirror editor:
// - Inline Markdown links (`[label](url)`, `<https://...>`, and inline bare URLs) conceal via
//   `concealRules` and portal `<MarkdownLink>` (click to open, hover preview on external URLs).
// - Wikilinks (`[[Target#Heading|Alias]]`) conceal over visible lines via a ViewPlugin and portal
//   `<Wikilink>` (open existing note or create missing note).
// - A bare external URL alone on a top-level paragraph line renders a block `<BareUrlBookmark>`
//   widget via a StateField walking only direct `Document` children.
// - In revealed source, Cmd/Ctrl+click opens the link under the pointer; plain click places the
//   cursor. Links stay clickable under `EditorState.readOnly`.
import { syntaxTree } from "@codemirror/language";
import {
  type EditorState,
  type Extension,
  Facet,
  Prec,
  type Range,
  StateField,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { unwrapAngleBrackets } from "./attachmentResolver";
import {
  type ConcealRule,
  concealRules,
  linesTouched,
  type SyntaxNode,
  selectionTouches,
} from "./concealMarkup";
import { resolveNoteLink } from "./noteLinks";
import type { PkmApi } from "./pkm";
import { isExternalHref } from "./safeUrl";
import type { WidgetSlotRegistry } from "./editorWidgetSlots";
import { parseWikilinks, resolveWikilink, type Wikilink } from "./wikilinks";

export type EditorLinkSlot =
  | {
      readonly kind: "link";
      readonly href: string;
      readonly label: string;
      readonly title?: string;
    }
  | {
      readonly kind: "wikilink";
      readonly target: string;
      readonly heading?: string;
      readonly label: string;
    }
  | {
      readonly kind: "bookmark";
      readonly url: string;
    };

export function editorLinkSlotEquals(a: EditorLinkSlot, b: EditorLinkSlot): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  switch (a.kind) {
    case "link":
      return b.kind === "link" && a.href === b.href && a.label === b.label && a.title === b.title;
    case "wikilink":
      return (
        b.kind === "wikilink" &&
        a.target === b.target &&
        a.heading === b.heading &&
        a.label === b.label
      );
    case "bookmark":
      return b.kind === "bookmark" && a.url === b.url;
  }
}

export const editorLinkRegistry = Facet.define<
  WidgetSlotRegistry<EditorLinkSlot> | null,
  WidgetSlotRegistry<EditorLinkSlot> | null
>({
  combine: (values) => values.at(-1) ?? null,
});

/** Vault PKM actions read by revealed-source Cmd/Ctrl+click navigation. */
export const editorPkm = Facet.define<PkmApi | null, PkmApi | null>({
  combine: (values) => values.at(-1) ?? null,
});

const MAX_BARE_URL_LENGTH = 2048;

const SKIP_WIKILINK_ANCESTORS = new Set([
  "FencedCode",
  "CodeBlock",
  "InlineCode",
  "CodeText",
  "CodeInfo",
  "CodeMark",
  "Frontmatter",
  "HTMLBlock",
  "HTMLTag",
  "Image",
  "URL",
  "Autolink",
]);

function stripTitleDelimiters(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length < 2) {
    return trimmed.length === 0 ? undefined : trimmed;
  }
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if (
    (first === '"' && last === '"') ||
    (first === "'" && last === "'") ||
    (first === "(" && last === ")")
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function extractMarkdownLink(
  state: EditorState,
  node: SyntaxNode,
): { href: string; label: string; title?: string } | null {
  const urlNode = node.getChild("URL");
  if (urlNode === null || node.getChild("Image") !== null) {
    return null;
  }
  const href = unwrapAngleBrackets(state.sliceDoc(urlNode.from, urlNode.to).trim());
  if (href.length === 0) {
    return null;
  }
  const marks = node.getChildren("LinkMark");
  const openBracket = marks[0];
  const openParen = marks.find(
    (mark) => mark.to <= urlNode.from && state.sliceDoc(mark.from, mark.to) === "(",
  );
  let closeBracket: SyntaxNode | undefined;
  if (openParen !== undefined) {
    for (let i = marks.length - 1; i >= 0; i -= 1) {
      const mark = marks[i];
      if (mark.to <= openParen.from && state.sliceDoc(mark.from, mark.to) === "]") {
        closeBracket = mark;
        break;
      }
    }
  }
  const rawLabel =
    openBracket !== undefined && closeBracket !== undefined && closeBracket.from >= openBracket.to
      ? state.sliceDoc(openBracket.to, closeBracket.from)
      : href;
  const label = rawLabel.length > 0 ? rawLabel : href;
  const titleNode = node.getChild("LinkTitle");
  const title =
    titleNode === null
      ? undefined
      : stripTitleDelimiters(state.sliceDoc(titleNode.from, titleNode.to));
  return { href, label, title };
}

function bareUrlParagraph(
  state: EditorState,
  node: SyntaxNode,
): { from: number; to: number; url: string } | null {
  if (node.name !== "Paragraph" || node.parent?.name !== "Document") {
    return null;
  }
  if (node.to - node.from > MAX_BARE_URL_LENGTH) {
    return null;
  }
  const line = state.doc.lineAt(node.from);
  if (node.to > line.to) {
    return null;
  }
  const child = node.firstChild;
  if (child === null || child.nextSibling !== null) {
    return null;
  }
  let url: string;
  if (child.name === "URL") {
    url = state.sliceDoc(child.from, child.to).trim();
    if (state.sliceDoc(line.from, line.to).trim() !== url) {
      return null;
    }
  } else if (child.name === "Autolink") {
    const urlChild = child.getChild("URL");
    if (urlChild === null) {
      return null;
    }
    url = state.sliceDoc(urlChild.from, urlChild.to).trim();
    if (state.sliceDoc(line.from, line.to).trim() !== state.sliceDoc(child.from, child.to).trim()) {
      return null;
    }
  } else {
    return null;
  }
  if (!isExternalHref(url)) {
    return null;
  }
  return { from: line.from, to: line.to, url };
}

function wikilinkLabel(link: Pick<Wikilink, "target" | "heading" | "alias">): string {
  if (link.alias) {
    return link.alias;
  }
  if (link.target) {
    return link.heading ? `${link.target} › ${link.heading}` : link.target;
  }
  return link.heading ?? "";
}

function insideSkippedWikilinkSyntax(state: EditorState, pos: number): boolean {
  for (
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1);
    node !== null;
    node = node.parent
  ) {
    if (SKIP_WIKILINK_ANCESTORS.has(node.name)) {
      return true;
    }
    if (node.name === "Link" && node.getChild("URL") !== null) {
      return true;
    }
  }
  return false;
}

interface SlotMount {
  registry: WidgetSlotRegistry<EditorLinkSlot> | null;
  observer?: ResizeObserver;
}

const slotMounts = new WeakMap<HTMLElement, SlotMount>();

function populateFallbackLink(
  container: HTMLElement,
  href: string,
  label: string,
  title: string | undefined,
): void {
  const anchor = document.createElement("a");
  anchor.className = "cm-md-link";
  anchor.href = href;
  anchor.textContent = label;
  if (title !== undefined) {
    anchor.title = title;
  }
  if (isExternalHref(href)) {
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
  }
  container.replaceChildren(anchor);
}

class InlineLinkWidget extends WidgetType {
  constructor(
    readonly href: string,
    readonly label: string,
    readonly title: string | undefined,
  ) {
    super();
  }

  eq(other: InlineLinkWidget): boolean {
    return other.href === this.href && other.label === this.label && other.title === this.title;
  }

  toDOM(view: EditorView): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-md-link-slot";
    const registry = view.state.facet(editorLinkRegistry);
    slotMounts.set(span, { registry });
    if (registry !== null) {
      registry.mount(
        span,
        { kind: "link", href: this.href, label: this.label, title: this.title },
        editorLinkSlotEquals,
      );
    } else {
      populateFallbackLink(span, this.href, this.label, this.title);
    }
    return span;
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const mount = slotMounts.get(dom);
    if (mount === undefined) {
      return false;
    }
    const registry = view.state.facet(editorLinkRegistry);
    mount.registry = registry;
    if (registry !== null) {
      registry.mount(
        dom,
        { kind: "link", href: this.href, label: this.label, title: this.title },
        editorLinkSlotEquals,
      );
    } else {
      populateFallbackLink(dom, this.href, this.label, this.title);
    }
    return true;
  }

  destroy(dom: HTMLElement): void {
    const mount = slotMounts.get(dom);
    if (mount !== undefined) {
      mount.registry?.unmount(dom);
      slotMounts.delete(dom);
    }
  }

  ignoreEvent(): boolean {
    return true;
  }
}

class WikilinkWidget extends WidgetType {
  constructor(
    readonly target: string,
    readonly heading: string | undefined,
    readonly label: string,
  ) {
    super();
  }

  eq(other: WikilinkWidget): boolean {
    return (
      other.target === this.target && other.heading === this.heading && other.label === this.label
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-md-wikilink-slot";
    const registry = view.state.facet(editorLinkRegistry);
    slotMounts.set(span, { registry });
    if (registry !== null) {
      registry.mount(
        span,
        { kind: "wikilink", target: this.target, heading: this.heading, label: this.label },
        editorLinkSlotEquals,
      );
    } else {
      const text = document.createElement("span");
      text.className = "cm-md-wikilink";
      text.textContent = this.label;
      span.replaceChildren(text);
    }
    return span;
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const mount = slotMounts.get(dom);
    if (mount === undefined) {
      return false;
    }
    const registry = view.state.facet(editorLinkRegistry);
    mount.registry = registry;
    if (registry !== null) {
      registry.mount(
        dom,
        { kind: "wikilink", target: this.target, heading: this.heading, label: this.label },
        editorLinkSlotEquals,
      );
    } else {
      const text = document.createElement("span");
      text.className = "cm-md-wikilink";
      text.textContent = this.label;
      dom.replaceChildren(text);
    }
    return true;
  }

  destroy(dom: HTMLElement): void {
    const mount = slotMounts.get(dom);
    if (mount !== undefined) {
      mount.registry?.unmount(dom);
      slotMounts.delete(dom);
    }
  }

  ignoreEvent(): boolean {
    return true;
  }
}

class BookmarkWidget extends WidgetType {
  constructor(readonly url: string) {
    super();
  }

  eq(other: BookmarkWidget): boolean {
    return other.url === this.url;
  }

  toDOM(view: EditorView): HTMLElement {
    const box = document.createElement("div");
    box.className = "cm-md-bookmark-slot";
    const registry = view.state.facet(editorLinkRegistry);
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => view.requestMeasure());
      observer.observe(box);
    }
    slotMounts.set(box, { registry, observer });
    if (registry !== null) {
      registry.mount(box, { kind: "bookmark", url: this.url }, editorLinkSlotEquals);
    } else {
      populateFallbackLink(box, this.url, this.url, undefined);
    }
    return box;
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const mount = slotMounts.get(dom);
    if (mount === undefined) {
      return false;
    }
    const registry = view.state.facet(editorLinkRegistry);
    mount.registry = registry;
    if (registry !== null) {
      registry.mount(dom, { kind: "bookmark", url: this.url }, editorLinkSlotEquals);
    } else {
      populateFallbackLink(dom, this.url, this.url, undefined);
    }
    view.requestMeasure();
    return true;
  }

  destroy(dom: HTMLElement): void {
    const mount = slotMounts.get(dom);
    if (mount !== undefined) {
      mount.observer?.disconnect();
      mount.registry?.unmount(dom);
      slotMounts.delete(dom);
    }
  }

  ignoreEvent(event: Event): boolean {
    const target = event.target;
    const el =
      target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
    return el !== null && el.closest("a, button") !== null;
  }
}

const markdownLinkRule: ConcealRule = {
  nodes: ["Link"],
  decorate(node, ctx) {
    const parsed = extractMarkdownLink(ctx.state, node);
    if (parsed === null) {
      return;
    }
    if (ctx.state.doc.lineAt(node.from).number !== ctx.state.doc.lineAt(node.to).number) {
      return;
    }
    if (ctx.touched(node.from, node.to)) {
      return;
    }
    ctx.replace(node.from, node.to, new InlineLinkWidget(parsed.href, parsed.label, parsed.title));
    return false;
  },
};

const autolinkRule: ConcealRule = {
  nodes: ["Autolink"],
  decorate(node, ctx) {
    if (node.parent?.name === "Paragraph" && bareUrlParagraph(ctx.state, node.parent) !== null) {
      return false;
    }
    const urlNode = node.getChild("URL");
    if (urlNode === null) {
      return;
    }
    const href = ctx.state.sliceDoc(urlNode.from, urlNode.to).trim();
    if (!isExternalHref(href)) {
      return;
    }
    if (ctx.state.doc.lineAt(node.from).number !== ctx.state.doc.lineAt(node.to).number) {
      return;
    }
    if (ctx.touched(node.from, node.to)) {
      return;
    }
    ctx.replace(node.from, node.to, new InlineLinkWidget(href, href, undefined));
    return false;
  },
};

const inlineBareUrlRule: ConcealRule = {
  nodes: ["URL"],
  decorate(node, ctx) {
    const parentName = node.parent?.name;
    if (parentName === "Link" || parentName === "Image" || parentName === "Autolink") {
      return;
    }
    if (node.parent?.name === "Paragraph" && bareUrlParagraph(ctx.state, node.parent) !== null) {
      return;
    }
    const href = ctx.state.sliceDoc(node.from, node.to).trim();
    if (!isExternalHref(href)) {
      return;
    }
    if (ctx.state.doc.lineAt(node.from).number !== ctx.state.doc.lineAt(node.to).number) {
      return;
    }
    if (ctx.touched(node.from, node.to)) {
      return;
    }
    ctx.replace(node.from, node.to, new InlineLinkWidget(href, href, undefined));
  },
};

function buildWikilinkDecorations(
  state: EditorState,
  ranges: readonly { readonly from: number; readonly to: number }[],
): DecorationSet {
  if (ranges.length === 0) {
    return Decoration.none;
  }
  const decorations: Range<Decoration>[] = [];
  const seenLines = new Set<number>();

  for (const visible of ranges) {
    const startLine = state.doc.lineAt(visible.from).number;
    const endLine = state.doc.lineAt(visible.to).number;
    for (let lineNo = startLine; lineNo <= endLine; lineNo += 1) {
      if (seenLines.has(lineNo)) {
        continue;
      }
      seenLines.add(lineNo);
      const line = state.doc.line(lineNo);
      if (!line.text.includes("[[")) {
        continue;
      }
      for (const link of parseWikilinks(line.text)) {
        const from = line.from + link.from;
        const to = line.from + link.to;
        if (from < visible.from || to > visible.to) {
          continue;
        }
        if (from > 0 && state.sliceDoc(from - 1, from) === "!") {
          continue;
        }
        if (insideSkippedWikilinkSyntax(state, from)) {
          continue;
        }
        if (selectionTouches(state, from, to)) {
          continue;
        }
        decorations.push(
          Decoration.replace({
            widget: new WikilinkWidget(link.target, link.heading, wikilinkLabel(link)),
          }).range(from, to),
        );
      }
    }
  }

  return Decoration.set(decorations, true);
}

const wikilinkPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    private wasComposing = false;

    constructor(view: EditorView) {
      this.decorations = buildWikilinkDecorations(view.state, view.visibleRanges);
    }

    update(update: ViewUpdate) {
      if (update.view.composing) {
        this.wasComposing = true;
        this.decorations = this.decorations.map(update.changes);
        return;
      }
      const compositionEnded = this.wasComposing;
      this.wasComposing = false;
      if (
        compositionEnded ||
        update.docChanged ||
        update.selectionSet ||
        update.viewportChanged ||
        update.startState.readOnly !== update.state.readOnly ||
        syntaxTree(update.startState) !== syntaxTree(update.state)
      ) {
        this.decorations = buildWikilinkDecorations(update.state, update.view.visibleRanges);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

const BOOKMARK_SKIP_NODES = new Set([
  "FencedCode",
  "CodeBlock",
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
  "BulletList",
  "OrderedList",
  "Blockquote",
  "LinkReference",
]);

function buildBookmarkDecorations(state: EditorState): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  syntaxTree(state).iterate({
    enter(ref) {
      if (BOOKMARK_SKIP_NODES.has(ref.name)) {
        return false;
      }
      if (ref.name !== "Paragraph") {
        return;
      }
      const bare = bareUrlParagraph(state, ref.node);
      if (bare !== null && !linesTouched(state, bare.from, bare.to)) {
        ranges.push(
          Decoration.replace({
            widget: new BookmarkWidget(bare.url),
            block: true,
          }).range(bare.from, bare.to),
        );
      }
      return false;
    },
  });
  return Decoration.set(ranges, true);
}

const bookmarkField = StateField.define<DecorationSet>({
  create(state) {
    return buildBookmarkDecorations(state);
  },
  update(value, tr) {
    const treeChanged = syntaxTree(tr.state) !== syntaxTree(tr.startState);
    const readOnlyChanged = tr.startState.readOnly !== tr.state.readOnly;
    if (!tr.docChanged && !treeChanged && !readOnlyChanged) {
      if (value.size === 0 || tr.selection === undefined) {
        return value;
      }
    }
    return buildBookmarkDecorations(tr.state);
  },
  provide: (field) => EditorView.decorations.from(field),
});

function clickPos(view: EditorView, event: MouseEvent): number | null {
  if (event.clientX !== 0 || event.clientY !== 0) {
    const coords = view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (coords !== null) {
      return coords;
    }
  }
  if (event.target instanceof Node && view.contentDOM.contains(event.target)) {
    try {
      return view.posAtDOM(event.target);
    } catch {
      return null;
    }
  }
  return null;
}

function linkHrefAt(state: EditorState, pos: number): string | null {
  const tree = syntaxTree(state);
  const candidates =
    pos > 0 ? [tree.resolveInner(pos, 1), tree.resolveInner(pos, -1)] : [tree.resolveInner(pos, 1)];
  for (const leaf of candidates) {
    for (let node: SyntaxNode | null = leaf; node !== null; node = node.parent) {
      if (node.name === "Image") {
        return null;
      }
      if (node.name === "Link") {
        const parsed = extractMarkdownLink(state, node);
        if (parsed !== null) {
          return parsed.href;
        }
      }
      if (node.name === "Autolink") {
        const urlNode = node.getChild("URL");
        if (urlNode !== null) {
          return state.sliceDoc(urlNode.from, urlNode.to).trim();
        }
      }
      if (node.name === "URL" && node.parent?.name !== "Image") {
        return unwrapAngleBrackets(state.sliceDoc(node.from, node.to).trim());
      }
    }
  }
  return null;
}

function wikilinkAt(state: EditorState, pos: number): Wikilink | null {
  const line = state.doc.lineAt(pos);
  if (!line.text.includes("[[")) {
    return null;
  }
  for (const link of parseWikilinks(line.text)) {
    const from = line.from + link.from;
    const to = line.from + link.to;
    if (pos < from || pos > to) {
      continue;
    }
    if (from > 0 && state.sliceDoc(from - 1, from) === "!") {
      continue;
    }
    if (insideSkippedWikilinkSyntax(state, from)) {
      continue;
    }
    return { ...link, from, to };
  }
  return null;
}

function openHref(href: string, pkm: PkmApi | null): boolean {
  if (isExternalHref(href)) {
    window.open(href, "_blank", "noopener,noreferrer");
    return true;
  }
  if (pkm === null) {
    return false;
  }
  const current = pkm.notes.find((note) => note.id === pkm.currentFileId);
  const resolved = resolveNoteLink(href, pkm.notes, current?.path ?? null);
  if (resolved.status !== "resolved") {
    return false;
  }
  pkm.openNote(resolved.note.id, { heading: resolved.heading });
  return true;
}

function openWikilink(link: Wikilink, pkm: PkmApi | null): boolean {
  if (pkm === null) {
    return false;
  }
  const current = pkm.notes.find((note) => note.id === pkm.currentFileId);
  const resolved = link.target
    ? resolveWikilink(link.target, pkm.notes, current?.path)
    : (current ?? null);
  if (resolved !== null) {
    pkm.openNote(resolved.id, { heading: link.heading });
    return true;
  }
  const stem = link.target.split("/").at(-1)?.trim() ?? "";
  if (stem.length > 0) {
    pkm.createNote(stem);
    return true;
  }
  return false;
}

const revealedLinkClickHandlers = Prec.high(
  EditorView.domEventHandlers({
    mousedown(event, view) {
      if ((!event.metaKey && !event.ctrlKey) || event.button !== 0) {
        return false;
      }
      const target = event.target;
      const el =
        target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
      if (el?.closest(".cm-md-link-slot, .cm-md-wikilink-slot, .cm-md-bookmark-slot") !== null) {
        return false;
      }
      const pos = clickPos(view, event);
      if (pos === null) {
        return false;
      }
      const pkm = view.state.facet(editorPkm);
      const href = linkHrefAt(view.state, pos);
      if (href !== null && openHref(href, pkm)) {
        event.preventDefault();
        return true;
      }
      const wikilink = wikilinkAt(view.state, pos);
      if (wikilink !== null && openWikilink(wikilink, pkm)) {
        event.preventDefault();
        return true;
      }
      return false;
    },
  }),
);

const EDITOR_LINKS_THEME = EditorView.theme({
  ".cm-md-link-slot, .cm-md-wikilink-slot": {
    display: "inline",
  },
  ".cm-md-link": {
    color: "var(--markyard-accent, var(--cm-link, #2563eb))",
    textDecoration: "underline",
    textUnderlineOffset: "2px",
    cursor: "pointer",
    borderRadius: "0.125rem",
  },
  ".cm-md-link:focus-visible": {
    outline: "2px solid var(--markyard-accent, var(--cm-link, #2563eb))",
    outlineOffset: "2px",
  },
  ".cm-md-wikilink, :where(.cm-md-wikilink-slot, .cm-md-link-slot) .wikilink": {
    color: "var(--markyard-accent, var(--cm-link, #2563eb))",
    textDecoration: "underline",
    textUnderlineOffset: "2px",
    textDecorationColor:
      "color-mix(in srgb, var(--markyard-accent, var(--cm-link, #2563eb)) 45%, transparent)",
    cursor: "pointer",
    borderRadius: "0.125rem",
  },
  ".cm-md-wikilink:focus-visible, :where(.cm-md-wikilink-slot, .cm-md-link-slot) .wikilink:focus-visible":
    {
      outline: "2px solid var(--markyard-accent, var(--cm-link, #2563eb))",
      outlineOffset: "2px",
    },
  ".cm-md-wikilink-unresolved, :where(.cm-md-wikilink-slot, .cm-md-link-slot) .wikilink-unresolved":
    {
      appearance: "none",
      backgroundColor: "transparent",
      border: "none",
      borderBottom: "1px dashed var(--cm-muted, #737373)",
      borderRadius: "0",
      padding: "0",
      margin: "0",
      font: "inherit",
      lineHeight: "inherit",
      color: "var(--cm-muted, #737373)",
      textDecoration: "none",
    },
  ":where(.cm-md-wikilink-slot button).wikilink-unresolved": {
    cursor: "pointer",
  },
  ":where(.cm-md-wikilink-slot button).wikilink-unresolved:hover": {
    color: "var(--cm-fg, #171717)",
    borderBottomColor: "var(--cm-fg, #171717)",
  },
  ".cm-md-bookmark-slot": {
    margin: "0.25rem 0",
    whiteSpace: "normal",
  },
  ":where(.cm-md-bookmark-slot) .cm-md-bookmark": {
    display: "flex",
    minHeight: "6rem",
    overflow: "hidden",
    borderRadius: "0.75rem",
    border: "1px solid var(--cm-popup-border, #e5e5e5)",
    backgroundColor: "var(--cm-popup-bg, #ffffff)",
    color: "var(--cm-fg, #171717)",
    textDecoration: "none",
    fontFamily:
      'var(--markyard-font-ui, var(--default-font-family, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif))',
    transition: "border-color 150ms ease, background-color 150ms ease",
  },
  ":where(.cm-md-bookmark-slot) .cm-md-bookmark:hover": {
    borderColor: "var(--cm-widget-border, #d4d4d4)",
    backgroundColor:
      "color-mix(in srgb, var(--cm-code-bg, #f5f5f5) 55%, var(--cm-popup-bg, #ffffff))",
  },
  ":where(.cm-md-bookmark-slot) .cm-md-bookmark:focus-visible": {
    outline: "2px solid var(--markyard-accent, var(--cm-link, #2563eb))",
    outlineOffset: "2px",
  },
  ":where(.cm-md-bookmark-slot) .cm-md-bookmark-body": {
    display: "flex",
    minWidth: "0",
    flex: "1 1 0%",
    flexDirection: "column",
    gap: "0.25rem",
    padding: "0.75rem",
  },
  ":where(.cm-md-bookmark-slot) .cm-md-bookmark-title": {
    display: "-webkit-box",
    WebkitLineClamp: "2",
    WebkitBoxOrient: "vertical",
    overflow: "hidden",
    fontSize: "0.875rem",
    lineHeight: "1.375",
    fontWeight: "600",
    color: "var(--cm-fg, #171717)",
  },
  ":where(.cm-md-bookmark-slot) .cm-md-bookmark-desc": {
    display: "-webkit-box",
    WebkitLineClamp: "2",
    WebkitBoxOrient: "vertical",
    overflow: "hidden",
    fontSize: "0.75rem",
    lineHeight: "1.375",
    color: "var(--cm-quote, #525252)",
  },
  ":where(.cm-md-bookmark-slot) .cm-md-bookmark-meta": {
    marginTop: "auto",
    paddingTop: "0.25rem",
  },
  ":where(.cm-md-bookmark-slot) .cm-md-bookmark-site": {
    display: "flex",
    minWidth: "0",
    alignItems: "center",
    gap: "0.375rem",
    fontSize: "0.75rem",
    lineHeight: "1rem",
    color: "var(--cm-muted, #737373)",
  },
  ":where(.cm-md-bookmark-slot) .cm-md-bookmark-site svg, :where(.cm-md-bookmark-slot) .cm-md-bookmark-site img":
    {
      width: "0.875rem",
      height: "0.875rem",
      flexShrink: "0",
      borderRadius: "0.125rem",
    },
  ":where(.cm-md-bookmark-slot) .cm-md-bookmark-site-label": {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  ":where(.cm-md-bookmark-slot) .cm-md-bookmark-image": {
    width: "7rem",
    flexShrink: "0",
    borderLeft: "1px solid var(--cm-popup-border, #e5e5e5)",
    backgroundColor: "var(--cm-code-bg, #f5f5f5)",
    objectFit: "cover",
  },
  "@media (min-width: 640px)": {
    ":where(.cm-md-bookmark-slot) .cm-md-bookmark-image": {
      width: "10rem",
    },
  },
});

export interface EditorLinksOptions {
  readonly registry?: WidgetSlotRegistry<EditorLinkSlot> | null;
}

/** CodeMirror extension for live Markdown links, wikilinks, and bare-URL bookmark cards. */
export function editorLinks(options: EditorLinksOptions = {}): Extension {
  return [
    ...(options.registry !== undefined ? [editorLinkRegistry.of(options.registry)] : []),
    concealRules.of(markdownLinkRule),
    concealRules.of(autolinkRule),
    concealRules.of(inlineBareUrlRule),
    wikilinkPlugin,
    bookmarkField,
    revealedLinkClickHandlers,
    EDITOR_LINKS_THEME,
  ];
}
