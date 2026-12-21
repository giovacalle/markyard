import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { PluginTheme, SandboxToHostMessage } from "./pluginProtocol";
import { createBlobModuleLoader, startSandboxRuntime } from "./pluginSandboxRuntime";
import { PLUGIN_THEME_TOKEN_NAMES } from "./pluginThemeTokens";

interface FakeResizeObserverController {
  ResizeObserver: typeof ResizeObserver;
  observed: Element[];
  disconnected: boolean;
  trigger: (height: number, opts?: { borderBox?: boolean }) => void;
}

function createFakeResizeObserver(): FakeResizeObserverController {
  let callback: ResizeObserverCallback | null = null;
  const controller: FakeResizeObserverController = {
    observed: [],
    disconnected: false,
    ResizeObserver: class FakeResizeObserver implements ResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        callback = cb;
      }
      observe(target: Element) {
        controller.observed.push(target);
      }
      unobserve(target: Element) {
        controller.observed = controller.observed.filter((el) => el !== target);
      }
      disconnect() {
        controller.disconnected = true;
        controller.observed = [];
      }
    },
    trigger(height: number, opts = { borderBox: true }) {
      if (!callback || controller.observed.length === 0) return;
      const target = controller.observed[0];
      const entry = (opts.borderBox
        ? {
            target,
            borderBoxSize: [{ blockSize: height, inlineSize: 400 }],
            contentBoxSize: [{ blockSize: height, inlineSize: 400 }],
            contentRect: { height, width: 400 } as DOMRectReadOnly,
            devicePixelContentBoxSize: [],
          }
        : {
            target,
            borderBoxSize: [],
            contentBoxSize: [],
            contentRect: { height, width: 400 } as DOMRectReadOnly,
            devicePixelContentBoxSize: [],
          }) as unknown as ResizeObserverEntry;
      callback([entry], {} as ResizeObserver);
    },
  };
  return controller;
}

function createFakeParent() {
  const iframe = document.createElement("iframe");
  document.body.appendChild(iframe);
  const parentWin = iframe.contentWindow!;
  const posted: Array<{ message: unknown; targetOrigin: string }> = [];
  const postMessageSpy = vi.fn((message: unknown, targetOrigin: string) => {
    posted.push({ message, targetOrigin });
  });
  Object.defineProperty(parentWin, "postMessage", {
    configurable: true,
    value: postMessageSpy,
  });
  return {
    parentWin,
    posted,
    postMessageSpy,
    messages: () => posted.map((entry) => entry.message as SandboxToHostMessage),
    cleanup: () => iframe.remove(),
  };
}

function sendFrom(source: Window | null, data: unknown) {
  window.dispatchEvent(new MessageEvent("message", { data, source }));
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

const LIGHT_THEME: PluginTheme = {
  mode: "light",
  tokens: {
    "--markyard-bg": "#ffffff",
    "--markyard-text": "#111111",
    "--ui-accent": "#2563eb",
  },
};

const DARK_THEME: PluginTheme = {
  mode: "dark",
  tokens: {
    "--markyard-bg": "#111111",
    "--ui-accent": "#60a5fa",
  },
};

describe("pluginSandboxRuntime", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    document.documentElement.removeAttribute("style");
    document.documentElement.classList.remove("dark");
    document.body.removeAttribute("style");
  });

  function setup(loadModule: (code: string) => Promise<unknown>) {
    const parent = createFakeParent();
    const root = document.createElement("div");
    document.body.appendChild(root);
    const resize = createFakeResizeObserver();
    const stop = startSandboxRuntime({
      win: window,
      parent: parent.parentWin,
      root,
      loadModule,
      ResizeObserver: resize.ResizeObserver,
    });
    cleanups.push(() => {
      stop();
      root.remove();
      parent.cleanup();
    });
    return { parent, root, resize, stop };
  }

  it("styles document.body using host-provided --ui-foreground and --markyard-font-ui tokens", () => {
    setup(async () => ({ default: () => {} }));

    const color = document.body.style.getPropertyValue("color");
    const fontFamily = document.body.style.getPropertyValue("font-family");

    expect(color).toBe("var(--ui-foreground, inherit)");
    expect(fontFamily).toBe("var(--markyard-font-ui, system-ui, sans-serif)");
    expect(PLUGIN_THEME_TOKEN_NAMES).toContain("--ui-foreground");
    expect(PLUGIN_THEME_TOKEN_NAMES).toContain("--markyard-font-ui");
  });

  it("makes the plugin root a block formatting context so child margins count toward the reported height", () => {
    // Without it, a top-level <pre> or <p>'s vertical margins collapse out of the root: the
    // ResizeObserver border box misses them and the host iframe clips the last lines.
    const { root } = setup(async () => ({ default: () => {} }));

    expect(root.style.getPropertyValue("display")).toBe("flow-root");
  });

  it("init loads the plugin and calls render with source, theme and propose, then posts ready with the init rev", async () => {
    const renderCalls: Array<{
      root: HTMLElement;
      source: string;
      theme: PluginTheme;
      hasPropose: boolean;
    }> = [];
    const loadModule = vi.fn(async () => ({
      default: (
        root: HTMLElement,
        ctx: { source: string; theme: PluginTheme; propose: (body: string) => void },
      ) => {
        renderCalls.push({
          root,
          source: ctx.source,
          theme: ctx.theme,
          hasPropose: typeof ctx.propose === "function",
        });
        root.textContent = `rendered:${ctx.source}`;
      },
    }));

    const { parent, root } = setup(loadModule);

    sendFrom(parent.parentWin, {
      v: 1,
      type: "init",
      rev: 0,
      code: "export default () => {}",
      source: "hello world",
      theme: LIGHT_THEME,
    });
    await flushMicrotasks();

    expect(loadModule).toHaveBeenCalledWith("export default () => {}");
    expect(renderCalls).toEqual([
      {
        root,
        source: "hello world",
        theme: LIGHT_THEME,
        hasPropose: true,
      },
    ]);
    expect(root.textContent).toBe("rendered:hello world");
    expect(parent.posted).toEqual([
      { message: { v: 1, type: "ready", rev: 0 }, targetOrigin: "*" },
    ]);
  });

  it("runs returned cleanup before re-render on update in the same document", async () => {
    const events: string[] = [];
    const { parent, root } = setup(async () => ({
      default: (el: HTMLElement, ctx: { source: string }) => {
        events.push(`render:${ctx.source}`);
        el.textContent = ctx.source;
        return () => {
          events.push(`cleanup:${ctx.source}`);
        };
      },
    }));

    sendFrom(parent.parentWin, {
      v: 1,
      type: "init",
      rev: 0,
      code: "code",
      source: "first",
      theme: LIGHT_THEME,
    });
    await flushMicrotasks();

    sendFrom(parent.parentWin, {
      v: 1,
      type: "update",
      rev: 1,
      source: "second",
    });
    await flushMicrotasks();

    expect(events).toEqual(["render:first", "cleanup:first", "render:second"]);
    expect(root.textContent).toBe("second");
    expect(parent.messages()).toEqual([
      { v: 1, type: "ready", rev: 0 },
      { v: 1, type: "ready", rev: 1 },
    ]);
  });

  it("applies theme tokens with setProperty, toggles .dark and color-scheme, and removes stale tokens", async () => {
    const { parent } = setup(async () => ({ default: () => {} }));

    sendFrom(parent.parentWin, {
      v: 1,
      type: "init",
      rev: 0,
      code: "code",
      source: "s",
      theme: LIGHT_THEME,
    });
    await flushMicrotasks();

    expect(document.documentElement.style.getPropertyValue("--markyard-bg")).toBe("#ffffff");
    expect(document.documentElement.style.getPropertyValue("--markyard-text")).toBe("#111111");
    expect(document.documentElement.style.getPropertyValue("--ui-accent")).toBe("#2563eb");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(document.documentElement.style.getPropertyValue("color-scheme")).toBe("light");

    sendFrom(parent.parentWin, {
      v: 1,
      type: "theme",
      theme: DARK_THEME,
    });
    await flushMicrotasks();

    expect(document.documentElement.style.getPropertyValue("--markyard-bg")).toBe("#111111");
    expect(document.documentElement.style.getPropertyValue("--markyard-text")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--ui-accent")).toBe("#60a5fa");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.style.getPropertyValue("color-scheme")).toBe("dark");
  });

  it("posts resize messages from ResizeObserver", async () => {
    const { parent, resize, root } = setup(async () => ({ default: () => {} }));

    sendFrom(parent.parentWin, {
      v: 1,
      type: "init",
      rev: 0,
      code: "code",
      source: "s",
      theme: LIGHT_THEME,
    });
    await flushMicrotasks();

    expect(resize.observed).toContain(root);
    resize.trigger(184.2);
    resize.trigger(185, { borderBox: false });

    expect(parent.messages()).toEqual([
      { v: 1, type: "ready", rev: 0 },
      { v: 1, type: "resize", height: 185 },
    ]);

    resize.trigger(320);
    expect(parent.messages()).toEqual([
      { v: 1, type: "ready", rev: 0 },
      { v: 1, type: "resize", height: 185 },
      { v: 1, type: "resize", height: 320 },
    ]);
  });

  it("forwards propose(body) with the rev the plugin rendered from", async () => {
    const proposes: Array<(body: string) => void> = [];
    const { parent } = setup(async () => ({
      default: (_root: HTMLElement, ctx: { propose: (body: string) => void }) => {
        proposes.push(ctx.propose);
      },
    }));

    sendFrom(parent.parentWin, {
      v: 1,
      type: "init",
      rev: 0,
      code: "code",
      source: "v0",
      theme: LIGHT_THEME,
    });
    await flushMicrotasks();

    proposes[0]("edited v0\n");

    sendFrom(parent.parentWin, {
      v: 1,
      type: "update",
      rev: 1,
      source: "v1",
    });
    await flushMicrotasks();

    proposes[1]("edited v1\n");
    // A stale propose callback from rev 0 still tags its original rev so the host can drop it.
    proposes[0]("late v0\n");

    expect(parent.messages()).toEqual([
      { v: 1, type: "ready", rev: 0 },
      { v: 1, type: "propose", rev: 0, body: "edited v0\n" },
      { v: 1, type: "ready", rev: 1 },
      { v: 1, type: "propose", rev: 1, body: "edited v1\n" },
      { v: 1, type: "propose", rev: 0, body: "late v0\n" },
    ]);
  });

  it("posts error on module load failure", async () => {
    const { parent } = setup(async () => {
      throw new SyntaxError("Unexpected token");
    });

    sendFrom(parent.parentWin, {
      v: 1,
      type: "init",
      rev: 0,
      code: "export default (",
      source: "s",
      theme: LIGHT_THEME,
    });
    await flushMicrotasks();

    expect(parent.messages()).toEqual([{ v: 1, type: "error", message: "Unexpected token" }]);
  });

  it("posts error when default export is missing or not a function", async () => {
    for (const mod of [{}, { default: 42 }, null]) {
      const { parent } = setup(async () => mod);
      sendFrom(parent.parentWin, {
        v: 1,
        type: "init",
        rev: 0,
        code: "export const x = 1;",
        source: "s",
        theme: LIGHT_THEME,
      });
      await flushMicrotasks();

      expect(parent.messages()).toHaveLength(1);
      expect(parent.messages()[0]).toEqual({
        v: 1,
        type: "error",
        message: expect.stringMatching(/default export/i),
      });
    }
  });

  it("posts error on synchronous render throw and rejected async render", async () => {
    const syncCase = setup(async () => ({
      default: () => {
        throw new Error("sync boom");
      },
    }));
    sendFrom(syncCase.parent.parentWin, {
      v: 1,
      type: "init",
      rev: 0,
      code: "code",
      source: "s",
      theme: LIGHT_THEME,
    });
    await flushMicrotasks();
    expect(syncCase.parent.messages()).toEqual([{ v: 1, type: "error", message: "sync boom" }]);

    const asyncCase = setup(async () => ({
      default: async () => {
        throw new Error("async boom");
      },
    }));
    sendFrom(asyncCase.parent.parentWin, {
      v: 1,
      type: "init",
      rev: 0,
      code: "code",
      source: "s",
      theme: LIGHT_THEME,
    });
    await flushMicrotasks();
    expect(asyncCase.parent.messages()).toEqual([{ v: 1, type: "error", message: "async boom" }]);
  });

  it("posts error on window error and unhandledrejection events", async () => {
    const { parent } = setup(async () => ({ default: () => {} }));

    sendFrom(parent.parentWin, {
      v: 1,
      type: "init",
      rev: 0,
      code: "code",
      source: "s",
      theme: LIGHT_THEME,
    });
    await flushMicrotasks();

    window.dispatchEvent(
      new ErrorEvent("error", {
        message: "uncaught boom",
        error: new Error("uncaught boom"),
      }),
    );

    const rejectionEvent = new Event("unhandledrejection") as Event & { reason?: unknown };
    rejectionEvent.reason = new Error("unhandled promise boom");
    window.dispatchEvent(rejectionEvent);

    expect(parent.messages()).toEqual([
      { v: 1, type: "ready", rev: 0 },
      { v: 1, type: "error", message: "uncaught boom" },
      { v: 1, type: "error", message: "unhandled promise boom" },
    ]);
  });

  it("ignores errors and rejections thrown by browser extension scripts injected into the sandbox", async () => {
    // Wallet extensions such as MetaMask inject a page-world script into every frame; in the
    // opaque-origin sandbox it rejects with "Failed to connect to MetaMask". That is not the plugin.
    const { parent } = setup(async () => ({ default: () => {} }));

    sendFrom(parent.parentWin, {
      v: 1,
      type: "init",
      rev: 0,
      code: "code",
      source: "s",
      theme: LIGHT_THEME,
    });
    await flushMicrotasks();

    const extensionError = (message: string, frame: string): Error => {
      const err = new Error(message);
      err.stack = `Error: ${message}\n    at Object.connect (${frame}:1:1234)`;
      return err;
    };

    const metaMask = new Event("unhandledrejection") as Event & { reason?: unknown };
    metaMask.reason = extensionError(
      "Failed to connect to MetaMask",
      "chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn/scripts/inpage.js",
    );
    window.dispatchEvent(metaMask);

    const firefox = new Event("unhandledrejection") as Event & { reason?: unknown };
    firefox.reason = extensionError("wallet gone", "moz-extension://1234-abcd/inpage.js");
    window.dispatchEvent(firefox);

    window.dispatchEvent(
      new ErrorEvent("error", {
        message: "Uncaught Error: safari wallet",
        filename: "safari-web-extension://ABCD/content.js",
        error: extensionError("safari wallet", "safari-web-extension://ABCD/content.js"),
      }),
    );

    // An error whose stack runs through the plugin module is still the plugin's.
    window.dispatchEvent(
      new ErrorEvent("error", {
        message: "plugin boom",
        filename: "blob:null/5f0c",
        error: extensionError("plugin boom", "blob:null/5f0c"),
      }),
    );

    expect(parent.messages()).toEqual([
      { v: 1, type: "ready", rev: 0 },
      { v: 1, type: "error", message: "plugin boom" },
    ]);
  });

  it("ignores invalid messages, wrong source, second init, and update or theme before init", async () => {
    const loadModule = vi.fn(async () => ({
      default: (root: HTMLElement, ctx: { source: string }) => {
        root.textContent = ctx.source;
      },
    }));
    const { parent, root } = setup(loadModule);
    const otherParent = createFakeParent();
    cleanups.push(otherParent.cleanup);

    // Invalid protocol payload from real parent
    sendFrom(parent.parentWin, { v: 99, type: "init" });
    sendFrom(parent.parentWin, "not-an-object");
    // Valid init from wrong source
    sendFrom(otherParent.parentWin, {
      v: 1,
      type: "init",
      rev: 0,
      code: "evil",
      source: "evil",
      theme: DARK_THEME,
    });
    // update and theme before init
    sendFrom(parent.parentWin, { v: 1, type: "update", rev: 1, source: "early" });
    sendFrom(parent.parentWin, { v: 1, type: "theme", theme: DARK_THEME });
    await flushMicrotasks();

    expect(loadModule).not.toHaveBeenCalled();
    expect(parent.messages()).toEqual([]);
    expect(document.documentElement.classList.contains("dark")).toBe(false);

    // First real init succeeds
    sendFrom(parent.parentWin, {
      v: 1,
      type: "init",
      rev: 0,
      code: "first-code",
      source: "first-source",
      theme: LIGHT_THEME,
    });
    await flushMicrotasks();

    // Second init is ignored
    sendFrom(parent.parentWin, {
      v: 1,
      type: "init",
      rev: 2,
      code: "second-code",
      source: "second-source",
      theme: DARK_THEME,
    });
    await flushMicrotasks();

    expect(loadModule).toHaveBeenCalledTimes(1);
    expect(root.textContent).toBe("first-source");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(parent.messages()).toEqual([{ v: 1, type: "ready", rev: 0 }]);
  });

  it("createBlobModuleLoader builds a text/javascript Blob, imports its URL, and revokes it on success and failure", async () => {
    const blobs: Blob[] = [];
    const revoked: string[] = [];
    const imported: string[] = [];
    const loader = createBlobModuleLoader({
      createObjectURL: (blob) => {
        blobs.push(blob);
        return `blob:null/mod-${blobs.length}`;
      },
      revokeObjectURL: (url) => {
        revoked.push(url);
      },
      importUrl: async (url) => {
        imported.push(url);
        if (url.endsWith("2")) {
          throw new Error("import failed");
        }
        return { default: () => {} };
      },
    });

    const mod = await loader("export default () => {}");
    expect(typeof (mod as { default: unknown }).default).toBe("function");
    expect(blobs[0].type).toBe("text/javascript");
    expect(await blobs[0].text()).toBe("export default () => {}");
    expect(imported).toEqual(["blob:null/mod-1"]);
    expect(revoked).toEqual(["blob:null/mod-1"]);

    await expect(loader("broken")).rejects.toThrow("import failed");
    expect(revoked).toEqual(["blob:null/mod-1", "blob:null/mod-2"]);
  });
});
