// Live image previews in the editor: a resolved vault image (relative path or legacy
// `/api/files/<id>/blob`) shows its Drive thumbnail under its line, and its URL folds into a small
// image chip until the cursor or selection touches the image. Unresolved refs stay unfolded with a
// reason below their line, and external images show a CSP-safe blocked fallback; code blocks and
// pending refs are left alone.
import { syntaxTree } from "@codemirror/language";
import { type EditorState, type Extension, type Range, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { attachmentPreviewUrl } from "./attachmentRefs";
import {
  type AttachmentUnresolvedReason,
  type ImageResolver,
  parseImageEmbed,
  resolveAttachmentRef,
  unresolvedReasonLabel,
} from "./attachmentResolver";
import { selectionTouches } from "./concealMarkup";
import { parseFrontmatter } from "./frontmatter";
import { parseWikilinks } from "./wikilinks";

/** Longest edge of the preview, px: the info sidebar's size, so the browser cache is shared. */
const PREVIEW_PX = 800;

/** `/api/files/<id>/blob` (optionally in `<…>`) → the file id. */
export function attachmentIdOfUrl(url: string): string | undefined {
  const match = /^<?\/api\/files\/([^\s/?#)>"'\\]+)\/blob>?$/.exec(url.trim());
  if (match === null) {
    return undefined;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

const SVG_NS = "http://www.w3.org/2000/svg";

/** The folded `(/api/files/…/blob)`: a click puts the cursor there, which unfolds it. */
class LinkChip extends WidgetType {
  eq(): boolean {
    return true;
  }

  toDOM(): HTMLElement {
    const chip = document.createElement("span");
    chip.className = "cm-image-link";
    chip.title = "Image link (click to edit)";
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    for (const [tag, attrs] of [
      ["rect", { x: "3", y: "3", width: "18", height: "18", rx: "2" }],
      ["circle", { cx: "9", cy: "9", r: "2" }],
      ["path", { d: "m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21" }],
    ] as const) {
      const shape = document.createElementNS(SVG_NS, tag);
      for (const [name, value] of Object.entries(attrs)) shape.setAttribute(name, value);
      svg.appendChild(shape);
    }
    chip.appendChild(svg);
    return chip;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

/** The thumbnail (or full blob when thumbnails are unavailable) shown under the image's line. */
class ImagePreview extends WidgetType {
  constructor(
    readonly id: string,
    readonly alt: string,
    readonly thumbnails: boolean,
    readonly width?: number,
  ) {
    super();
  }

  eq(other: ImagePreview): boolean {
    return (
      other.id === this.id &&
      other.alt === this.alt &&
      other.thumbnails === this.thumbnails &&
      other.width === this.width
    );
  }

  get estimatedHeight(): number {
    return 200;
  }

  toDOM(view: EditorView): HTMLElement {
    const box = document.createElement("div");
    box.className = "cm-image-preview";
    const img = document.createElement("img");
    img.src = attachmentPreviewUrl(this.id, PREVIEW_PX, this.thumbnails);
    img.alt = this.alt;
    if (this.width !== undefined) {
      img.width = this.width;
    }
    img.loading = "lazy";
    img.decoding = "async";
    img.draggable = false;
    img.addEventListener("load", () => view.requestMeasure());
    img.addEventListener("error", () => {
      box.classList.add("cm-image-preview-missing");
      box.replaceChildren(
        document.createTextNode(
          this.alt === "" ? "Image unavailable" : `${this.alt} (unavailable)`,
        ),
      );
      view.requestMeasure();
    });
    box.appendChild(img);
    return box;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

class BrokenImagePreview extends WidgetType {
  constructor(
    readonly reason: AttachmentUnresolvedReason,
    readonly alt: string,
  ) {
    super();
  }

  eq(other: BrokenImagePreview): boolean {
    return other.reason === this.reason && other.alt === this.alt;
  }

  toDOM(): HTMLElement {
    const box = document.createElement("div");
    box.className = "cm-image-preview cm-image-preview-missing";
    const label = unresolvedReasonLabel(this.reason);
    box.textContent = this.alt === "" ? label : `${label}: ${this.alt}`;
    return box;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

class BlockedImagePreview extends WidgetType {
  constructor(readonly alt: string) {
    super();
  }

  eq(other: BlockedImagePreview): boolean {
    return other.alt === this.alt;
  }

  toDOM(): HTMLElement {
    const box = document.createElement("div");
    box.className = "cm-image-preview cm-image-preview-missing";
    const text = `Image blocked: ${this.alt || "image"}`;
    box.setAttribute("role", "img");
    box.setAttribute("aria-label", text);
    box.textContent = text;
    return box;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

const CHIP = Decoration.replace({ widget: new LinkChip() });

const DEFAULT_RESOLVER: ImageResolver = (ref) =>
  resolveAttachmentRef({ ref, noteDir: null, index: undefined, attachmentsFolder: "" });

function previewDecorations(
  state: EditorState,
  thumbnails: boolean,
  resolve: ImageResolver,
): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  syntaxTree(state).iterate({
    enter(ref) {
      if (ref.name !== "Image") {
        return;
      }
      const node = ref.node;
      const url = node.getChild("URL");
      if (url === null) {
        return false;
      }
      const resolution = resolve(state.sliceDoc(url.from, url.to));
      if (resolution.status === "pending") {
        return false;
      }
      const marks = node.getChildren("LinkMark");
      // Marks: `![`, `]`, `(`, …, `)`.
      const alt = marks.length >= 2 ? state.sliceDoc(marks[0].to, marks[1].from) : "";
      const line = state.doc.lineAt(node.to);
      if (resolution.status === "external") {
        ranges.push(
          Decoration.widget({
            widget: new BlockedImagePreview(alt),
            block: true,
            side: 1,
          }).range(line.to),
        );
        return false;
      }
      if (resolution.status === "unresolved") {
        ranges.push(
          Decoration.widget({
            widget: new BrokenImagePreview(resolution.reason, alt),
            block: true,
            side: 1,
          }).range(line.to),
        );
        return false;
      }
      const open = marks.find(
        (mark) => mark.to <= url.from && state.sliceDoc(mark.from, mark.to) === "(",
      );
      const editing = selectionTouches(state, node.from, node.to);
      if (!editing) {
        ranges.push(CHIP.range(open?.from ?? url.from, node.to));
      }
      ranges.push(
        Decoration.widget({
          widget: new ImagePreview(resolution.id, alt, thumbnails),
          block: true,
          side: 1,
        }).range(line.to),
      );
      return false;
    },
  });

  const doc = state.doc.toString();
  if (doc.includes("![[")) {
    const fmEnd = parseFrontmatter(doc)?.end ?? 0;
    for (const link of parseWikilinks(doc)) {
      if (link.from === 0 || link.from - 1 < fmEnd || doc[link.from - 1] !== "!") {
        continue;
      }
      const embed = parseImageEmbed(link.target, link.alias);
      if (embed === null) {
        continue;
      }
      const resolution = resolve(embed.ref);
      if (resolution.status === "pending") {
        continue;
      }
      const line = state.doc.lineAt(link.to);
      if (resolution.status === "external") {
        ranges.push(
          Decoration.widget({
            widget: new BlockedImagePreview(embed.alt),
            block: true,
            side: 1,
          }).range(line.to),
        );
        continue;
      }
      if (resolution.status === "unresolved") {
        ranges.push(
          Decoration.widget({
            widget: new BrokenImagePreview(resolution.reason, embed.alt),
            block: true,
            side: 1,
          }).range(line.to),
        );
        continue;
      }
      ranges.push(
        Decoration.widget({
          widget: new ImagePreview(resolution.id, embed.alt, thumbnails, embed.width),
          block: true,
          side: 1,
        }).range(line.to),
      );
    }
  }

  return Decoration.set(ranges, true);
}

const IMAGE_PREVIEW_THEME = EditorView.theme({
  ".cm-image-link": {
    display: "inline-flex",
    alignItems: "center",
    verticalAlign: "-0.15em",
    margin: "0 0.125rem",
    padding: "0.0625rem 0.3125rem",
    borderRadius: "0.3125rem",
    color: "var(--cm-muted, #737373)",
    backgroundColor: "var(--cm-code-bg, #f5f5f5)",
    cursor: "pointer",
  },
  ".cm-image-link svg": {
    width: "0.875rem",
    height: "0.875rem",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: "1.75",
    strokeLinecap: "round",
    strokeLinejoin: "round",
  },
  ".cm-image-preview": {
    padding: "0.375rem 0 0.625rem",
  },
  ".cm-image-preview img": {
    display: "block",
    maxWidth: "100%",
    maxHeight: "20rem",
    borderRadius: "0.5rem",
    border: "1px solid var(--cm-popup-border, #e5e5e5)",
    backgroundColor: "var(--cm-code-bg, #f5f5f5)",
  },
  ".cm-image-preview-missing": {
    color: "var(--cm-muted, #737373)",
    fontSize: "0.8125rem",
    fontStyle: "italic",
  },
});

/** The images the selection touches, whose URLs are unfolded: all that a selection can change. */
function touchedImages(state: EditorState): string {
  const starts: number[] = [];
  for (const { from, to } of state.selection.ranges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter: (node) => {
        if (node.name === "Image") {
          starts.push(node.from);
        }
      },
    });
  }
  return starts.join();
}

/** Attachment image previews under their lines, with their URLs folded while not edited. */
export function imagePreviews({
  thumbnails = true,
  resolve = DEFAULT_RESOLVER,
}: { thumbnails?: boolean; resolve?: ImageResolver } = {}): Extension {
  const previews = StateField.define<DecorationSet>({
    create: (state) => previewDecorations(state, thumbnails, resolve),
    update(value, tr) {
      return tr.docChanged ||
        tr.startState.readOnly !== tr.state.readOnly ||
        syntaxTree(tr.state) !== syntaxTree(tr.startState) ||
        (tr.selection !== undefined && touchedImages(tr.startState) !== touchedImages(tr.state))
        ? previewDecorations(tr.state, thumbnails, resolve)
        : value;
    },
    provide: (field) => EditorView.decorations.from(field),
  });
  return [previews, IMAGE_PREVIEW_THEME];
}
