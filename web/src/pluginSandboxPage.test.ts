import { describe, expect, it } from "vite-plus/test";
import { sandboxPageHtml } from "./pluginSandboxPage";

describe("sandboxPageHtml", () => {
  it("emits a classic-script HTML document with no module script, crossorigin, or inline style/script", () => {
    const html = sandboxPageHtml("/assets/plugin-sandbox-a1b2c3d4.js");

    expect(html).toContain("<!doctype html>");
    expect(html).toContain('<div id="plugin-root"></div>');
    expect(html).toContain('<script src="/assets/plugin-sandbox-a1b2c3d4.js"></script>');
    expect(html).not.toMatch(/type="module"/i);
    expect(html).not.toMatch(/\bcrossorigin\b/i);
    expect(html).not.toMatch(/<style\b/i);
    // Only the single external runtime script tag exists (no inline script body).
    expect(html.match(/<script\b/gi)).toHaveLength(1);
    expect(html.indexOf('id="plugin-root"')).toBeLessThan(
      html.indexOf('<script src="/assets/plugin-sandbox-a1b2c3d4.js"></script>'),
    );
  });

  it("rejects non-asset runtime URLs", () => {
    expect(() => sandboxPageHtml("https://evil.example/x.js")).toThrow();
    expect(() => sandboxPageHtml('/assets/x.js"><script>alert(1)</script>')).toThrow();
  });
});
