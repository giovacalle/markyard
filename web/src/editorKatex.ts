// Lazy-loaded KaTeX renderer for live math in the CodeMirror editor.
// Document-level `katex.min.css` registers `@font-face` rules (which reach shadow roots);
// the shadow-root constructable sheet carries KaTeX layout rules without `@font-face`,
// re-adopting the user custom CSS sheet last so user overrides keep winning.
import katex from "katex";
import "katex/dist/katex.min.css";
import katexCss from "katex/dist/katex.min.css?inline";
import { adoptUserSheet } from "./customCss";

const FONT_FACE_RULE = /@font-face\s*\{[^}]*\}/g;

let katexSheet: CSSStyleSheet | null = null;

function getKatexSheet(): CSSStyleSheet | null {
  if (
    typeof CSSStyleSheet !== "function" ||
    typeof CSSStyleSheet.prototype.replaceSync !== "function"
  ) {
    return null;
  }
  if (katexSheet === null) {
    katexSheet = new CSSStyleSheet();
    katexSheet.replaceSync(katexCss.replace(FONT_FACE_RULE, ""));
  }
  return katexSheet;
}

/** Adopts KaTeX layout styles into an editor shadow root, keeping the user CSS sheet last. */
export function adoptStyles(root: DocumentOrShadowRoot): void {
  if (typeof ShadowRoot === "undefined" || !(root instanceof ShadowRoot)) {
    return;
  }
  if (!("adoptedStyleSheets" in root)) {
    return;
  }
  const sheet = getKatexSheet();
  if (sheet === null) {
    return;
  }
  const current = root.adoptedStyleSheets;
  if (!current.includes(sheet)) {
    root.adoptedStyleSheets = [...current, sheet];
  }
  adoptUserSheet(root);
}

/** Renders LaTeX `source` into `element` using KaTeX's DOM/CSSOM API (no `innerHTML`). */
export function render(
  source: string,
  element: HTMLElement,
  options: { readonly displayMode: boolean },
): void {
  katex.render(source, element, {
    displayMode: options.displayMode,
    throwOnError: true,
  });
}
