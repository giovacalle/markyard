// Loaded through import() only when the user copies a note as rich text.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * Renders Markdown to static HTML with raw HTML skipped. It uses the React DOM renderer the app
 * already has, which spares a download of `react-dom/server`. The separate document has no
 * window, so the note's images are not fetched.
 */
export function markdownToHtml(markdown: string): string {
  const container = document.implementation.createHTMLDocument().createElement("div");
  const root = createRoot(container);
  flushSync(() => {
    root.render(createElement(Markdown, { remarkPlugins: [remarkGfm], skipHtml: true }, markdown));
  });
  const html = container.innerHTML;
  root.unmount();
  return html;
}
