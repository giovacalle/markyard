const SANDBOX_RUNTIME_URL_PATTERN = /^\/assets\/plugin-sandbox-[0-9a-f]+\.js$/;

/**
 * Builds the static HTML document served at `/plugin-sandbox/`.
 * Uses a classic `<script src="...">` without `type="module"` or `crossorigin`, so an opaque-origin
 * `<iframe sandbox="allow-scripts">` can load the runtime without CORS headers.
 */
export function sandboxPageHtml(runtimeUrl: string): string {
  if (!SANDBOX_RUNTIME_URL_PATTERN.test(runtimeUrl)) {
    throw new Error(`Invalid plugin sandbox runtime URL: ${runtimeUrl}`);
  }
  return [
    "<!doctype html>",
    '<html lang="en">',
    "  <head>",
    '    <meta charset="UTF-8" />',
    '    <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    "    <title>Markyard Plugin Sandbox</title>",
    "  </head>",
    "  <body>",
    '    <div id="plugin-root"></div>',
    `    <script src="${runtimeUrl}"></script>`,
    "  </body>",
    "</html>",
    "",
  ].join("\n");
}
