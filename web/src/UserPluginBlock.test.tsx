import type { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { resolveFencePlugin } from "./components/fencePlugins";
import { PLUGIN_SANDBOX_SRC, PluginSandboxWarmup } from "./components/PluginSandboxWarmup";
import { SettingsDialog } from "./components/SettingsDialog";
import { PLUGIN_READY_TIMEOUT_MS, toUserFencePlugin } from "./components/UserPluginBlock";
import type { InvalidPluginEntry, ValidPluginEntry } from "./pluginCatalog";
import {
  MAX_PLUGIN_TEXT_LENGTH,
  PLUGIN_PROTOCOL_VERSION,
  parseHostMessage,
  type HostToSandboxMessage,
} from "./pluginProtocol";
import { MARKYARD_THEME_TOKENS, UI_SDK_THEME_TOKENS } from "./pluginThemeTokens";
import { updateSettings } from "./settings";
import { clickWrapper, type RenderNoteOptions, renderNote } from "./test-note";
import {
  resetUserPluginsForTests,
  setUserPluginCatalogForTests,
  subscribeOpenPluginSettings,
} from "./userPlugins";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);

function makePluginEntry(overrides: Partial<ValidPluginEntry> = {}): ValidPluginEntry {
  return {
    id: "plugin-hello",
    fileName: "hello.md",
    name: "Hello",
    status: "enabled",
    manifest: {
      name: "Hello",
      kind: "fence",
      language: "hello",
      aliases: ["hi"],
      surfaces: ["preview"],
      capabilities: ["source"],
    },
    code: "export default (root, ctx) => { root.textContent = ctx.source; };",
    hash: HASH_A,
    approved: true,
    warnings: [],
    ...overrides,
  };
}

function attachFakeSandbox(iframe: HTMLIFrameElement) {
  const frameWin = iframe.contentWindow!;
  const posted: HostToSandboxMessage[] = [];
  const rawPosted: Array<{ data: unknown; targetOrigin: string }> = [];
  Object.defineProperty(frameWin, "postMessage", {
    configurable: true,
    value: vi.fn((data: unknown, targetOrigin: string) => {
      rawPosted.push({ data, targetOrigin });
      const parsed = parseHostMessage(data);
      if (parsed !== null) {
        posted.push(parsed);
      }
    }),
  });
  return {
    frameWin,
    posted,
    rawPosted,
    send: (data: unknown) => {
      act(() => {
        window.dispatchEvent(new MessageEvent("message", { data, source: frameWin }));
      });
    },
  };
}

function installFakeIntersectionObserver() {
  const observed = new Map<Element, IntersectionObserverCallback>();
  const original = globalThis.IntersectionObserver;

  class FakeIntersectionObserver implements IntersectionObserver {
    readonly root = null;
    readonly rootMargin = "200px 0px";
    readonly scrollMargin = "0px";
    readonly thresholds = [0];
    private readonly callback: IntersectionObserverCallback;
    private readonly targets = new Set<Element>();

    constructor(callback: IntersectionObserverCallback) {
      this.callback = callback;
    }

    observe(target: Element) {
      this.targets.add(target);
      observed.set(target, this.callback);
    }

    unobserve(target: Element) {
      this.targets.delete(target);
      observed.delete(target);
    }

    disconnect() {
      for (const target of this.targets) {
        observed.delete(target);
      }
      this.targets.clear();
    }

    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  }

  Object.defineProperty(globalThis, "IntersectionObserver", {
    configurable: true,
    writable: true,
    value: FakeIntersectionObserver,
  });

  return {
    observed,
    intersect(target: Element) {
      const cb = observed.get(target);
      if (!cb) {
        throw new Error("Target is not currently observed");
      }
      act(() => {
        cb(
          [{ target, isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });
    },
    restore() {
      Object.defineProperty(globalThis, "IntersectionObserver", {
        configurable: true,
        writable: true,
        value: original,
      });
    },
  };
}

/**
 * Mounts the note editor on `text` with the cursor at its end, so each plugin fence shows its
 * widget. `container` is the editor's shadow root, where the widgets and their iframes live.
 */
async function renderPlugins(
  text: string,
  onRewriteNote?: (nextText: string) => void,
  wrapper?: RenderNoteOptions["wrapper"],
) {
  const rendered = await renderNote(text, { onRewriteNote, wrapper });
  act(() => rendered.view.dispatch({ selection: { anchor: rendered.view.state.doc.length } }));
  return { ...rendered, container: rendered.shadow };
}

/**
 * The plain code block a `language` fence shows: its source lines in the editor, with no plugin
 * widget in their place.
 */
function plainCode(view: EditorView, language: string): string[] | null {
  if (view.dom.querySelector(`.cm-${language}-widget`) !== null) return null;
  return [...view.dom.querySelectorAll(".cm-line")].map((line) => line.textContent ?? "");
}

/** The plain code block a `language` plugin fence shows while its plugin is not rendering. */
function codeBlock(container: ParentNode, language: string): Element | null {
  return container.querySelector(`.cm-${language}-widget pre.cm-fence-fallback`);
}

const originalInnerHeight = window.innerHeight;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  history.replaceState(null, "", "/");
  document.documentElement.style.removeProperty("--markyard-accent");
  document.documentElement.style.removeProperty("--ui-primary");
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    writable: true,
    value: originalInnerHeight,
  });
});

describe("UserPluginBlock in the note", () => {
  it("an approved plugin fence shows the code block, then the iframe after the sandbox posts ready", async () => {
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container } = await renderPlugins("```hello\nworld\n```\n");

    expect(codeBlock(container, "hello")).toHaveTextContent("world");
    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe).toHaveAttribute("src", PLUGIN_SANDBOX_SRC);
    expect(PLUGIN_SANDBOX_SRC).toMatch(/^\/plugin-sandbox\/\?v=[^&]+$/);
    expect(iframe).toHaveAttribute("sandbox", "allow-scripts");
    expect(iframe).toHaveAttribute("hidden");

    const sandbox = attachFakeSandbox(iframe!);
    fireEvent.load(iframe!);

    expect(sandbox.posted).toHaveLength(1);
    const init = sandbox.posted[0];
    expect(init.type).toBe("init");
    if (init.type !== "init") throw new Error("expected init");
    expect(init).toMatchObject({
      v: PLUGIN_PROTOCOL_VERSION,
      type: "init",
      rev: 0,
      code: entry.code,
      source: "world",
      theme: { mode: "light" },
    });
    for (const token of MARKYARD_THEME_TOKENS) {
      expect(init.theme.tokens[token]).toBeTruthy();
    }
    for (const token of UI_SDK_THEME_TOKENS) {
      expect(init.theme.tokens[token]).toBeTruthy();
    }

    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });

    expect(codeBlock(container, "hello")).toBeNull();
    expect(iframe).not.toHaveAttribute("hidden");
  });

  it("matches user plugin aliases case-insensitively", async () => {
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container } = await renderPlugins("```HI\nfrom alias\n```\n");
    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    const sandbox = attachFakeSandbox(iframe!);
    fireEvent.load(iframe!);
    expect(sandbox.posted[0]).toMatchObject({ type: "init", source: "from alias" });
  });

  it("sends update with incremented rev on source change and theme on dark mode or token changes", async () => {
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container, setText } = await renderPlugins("```hello\nfirst\n```\n");
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });

    setText("```hello\nsecond\n```\n");
    expect(container.querySelector("iframe")).toBe(iframe);
    expect(sandbox.posted[1]).toEqual({
      v: PLUGIN_PROTOCOL_VERSION,
      type: "update",
      rev: 1,
      source: "second",
    });

    setText("```hello\nthird\n```\n");
    expect(sandbox.posted[2]).toEqual({
      v: PLUGIN_PROTOCOL_VERSION,
      type: "update",
      rev: 2,
      source: "third",
    });

    await act(async () => {
      document.documentElement.classList.add("dark");
      document.documentElement.style.setProperty("--markyard-accent", "#f59e0b");
      await Promise.resolve();
    });

    const themeMsg = sandbox.posted.find((msg) => msg.type === "theme");
    expect(themeMsg).toBeDefined();
    if (!themeMsg || themeMsg.type !== "theme") throw new Error("expected theme");
    expect(themeMsg.theme.mode).toBe("dark");
    expect(themeMsg.theme.tokens["--markyard-accent"]).toBe("#f59e0b");
    expect(themeMsg.theme.tokens["--ui-background"]).toBe("#0a0a0a");
  });

  it("resizes the iframe from sandbox resize messages and caps height at 80% of innerHeight", async () => {
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      writable: true,
      value: 1000,
    });
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container } = await renderPlugins("```hello\nbox\n```\n");
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });

    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "resize", height: 240 });
    expect(iframe.style.height).toBe("240px");

    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "resize", height: 1500 });
    expect(iframe.style.height).toBe("800px");

    act(() => {
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        writable: true,
        value: 500,
      });
      window.dispatchEvent(new Event("resize"));
    });
    expect(iframe.style.height).toBe("400px");
  });

  it("falls back to the code block with an alert if ready does not arrive within 5 seconds", async () => {
    vi.useFakeTimers();
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container, note } = await renderPlugins("```hello\nslow\n```\n");
    const iframe = container.querySelector("iframe")!;
    attachFakeSandbox(iframe);
    fireEvent.load(iframe);

    act(() => {
      vi.advanceTimersByTime(PLUGIN_READY_TIMEOUT_MS - 1);
    });
    expect(note.queryByRole("alert")).toBeNull();
    expect(container.querySelector("iframe")).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(note.getByRole("alert")).toHaveClass("fence-plugin-error");
    expect(note.getByRole("alert")).toHaveTextContent(/Hello/i);
    expect(codeBlock(container, "hello")).toHaveTextContent("slow");
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("offline: mounts the versioned sandbox iframe and renders when the cached sandbox posts ready", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container, note } = await renderPlugins("```hello\noffline\n```\n");
    expect(note.queryByRole("note")).toBeNull();
    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe).toHaveAttribute("src", PLUGIN_SANDBOX_SRC);

    const sandbox = attachFakeSandbox(iframe!);
    fireEvent.load(iframe!);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    expect(iframe).not.toHaveAttribute("hidden");
    expect(note.queryByRole("note")).toBeNull();
  });

  it("offline with no cached sandbox: times out to the offline note with no alert or loop, then retries once on online", async () => {
    vi.useFakeTimers();
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container, note } = await renderPlugins("```hello\nuncached\n```\n");
    expect(container.querySelector("iframe")).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(PLUGIN_READY_TIMEOUT_MS);
    });
    expect(container.querySelector("iframe")).toBeNull();
    expect(note.queryByRole("alert")).toBeNull();
    expect(note.getByRole("note")).toHaveClass("user-plugin-offline-notice");
    expect(note.getByRole("note")).toHaveTextContent("Plugin Hello isn’t available offline.");
    expect(codeBlock(container, "hello")).toHaveTextContent("uncached");

    // Staying offline well past the timeout must not mount another iframe or raise an alert.
    act(() => {
      vi.advanceTimersByTime(PLUGIN_READY_TIMEOUT_MS * 4);
    });
    expect(container.querySelector("iframe")).toBeNull();
    expect(note.queryByRole("alert")).toBeNull();
    expect(note.getByRole("note")).toHaveTextContent("Plugin Hello isn’t available offline.");

    // Coming back online triggers one remount attempt.
    onLine.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(note.queryByRole("note")).toBeNull();
    const retryFrame = container.querySelector("iframe");
    expect(retryFrame).not.toBeNull();
    expect(retryFrame).toHaveAttribute("src", PLUGIN_SANDBOX_SRC);

    const sandbox = attachFakeSandbox(retryFrame!);
    fireEvent.load(retryFrame!);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    expect(retryFrame).not.toHaveAttribute("hidden");
  });

  it("offline timeout does not loop even if navigator.onLine flipped false without an offline event", async () => {
    vi.useFakeTimers();
    // Mount while online, then flip navigator.onLine false without firing an `offline` event.
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container, note } = await renderPlugins("```hello\nstale-online\n```\n");
    expect(container.querySelector("iframe")).not.toBeNull();

    onLine.mockReturnValue(false);
    act(() => {
      vi.advanceTimersByTime(PLUGIN_READY_TIMEOUT_MS);
    });
    expect(container.querySelector("iframe")).toBeNull();
    expect(note.queryByRole("alert")).toBeNull();
    expect(note.getByRole("note")).toHaveTextContent("Plugin Hello isn’t available offline.");

    // Advance well past multiple timeout intervals: must remain in the offline state with no remount.
    act(() => {
      vi.advanceTimersByTime(PLUGIN_READY_TIMEOUT_MS * 4);
    });
    expect(container.querySelector("iframe")).toBeNull();
    expect(note.queryByRole("alert")).toBeNull();

    // Only an actual `online` event triggers the single retry.
    onLine.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(container.querySelector("iframe")).not.toBeNull();
  });

  it("keeps a ready plugin iframe when the device goes offline", async () => {
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container, note } = await renderPlugins("```hello\nloaded\n```\n");
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });

    onLine.mockReturnValue(false);
    act(() => {
      window.dispatchEvent(new Event("offline"));
    });
    expect(container.querySelector("iframe")).toBe(iframe);
    expect(note.queryByRole("note")).toBeNull();
  });

  it("does not time out after ready has been received", async () => {
    vi.useFakeTimers();
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container, note } = await renderPlugins("```hello\nfast\n```\n");
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });

    act(() => {
      vi.advanceTimersByTime(PLUGIN_READY_TIMEOUT_MS * 2);
    });
    expect(note.queryByRole("alert")).toBeNull();
    expect(container.querySelector("iframe")).toBe(iframe);
  });

  it("falls back to the code block with an alert on iframe load error", async () => {
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container, note } = await renderPlugins("```hello\nbroken frame\n```\n");
    const iframe = container.querySelector("iframe")!;
    fireEvent.error(iframe);

    expect(note.getByRole("alert")).toHaveClass("fence-plugin-error");
    expect(codeBlock(container, "hello")).toHaveTextContent("broken frame");
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("falls back to the code block with an alert when the sandbox reports an error", async () => {
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container, note } = await renderPlugins("```hello\ncrash\n```\n");
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "error", message: "ReferenceError: x" });

    expect(note.getByRole("alert")).toHaveClass("fence-plugin-error");
    expect(note.getByRole("alert")).toHaveTextContent("ReferenceError: x");
    expect(codeBlock(container, "hello")).toHaveTextContent("crash");
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("ignores messages from other sources, malformed payloads, and propose from a source-only plugin", async () => {
    const entry = makePluginEntry({
      manifest: {
        name: "Hello",
        kind: "fence",
        language: "hello",
        aliases: [],
        surfaces: ["preview"],
        capabilities: ["source"],
      },
    });
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });
    const onRewriteNote = vi.fn();

    const { container, note } = await renderPlugins("```hello\nsafe\n```\n", onRewriteNote);
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);

    const alienIframe = document.createElement("iframe");
    document.body.appendChild(alienIframe);
    try {
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 },
            source: alienIframe.contentWindow,
          }),
        );
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { v: PLUGIN_PROTOCOL_VERSION, type: "error", message: "spoofed" },
            source: alienIframe.contentWindow,
          }),
        );
      });
    } finally {
      alienIframe.remove();
    }

    // Still loading: alien ready/error were ignored.
    expect(note.queryByRole("alert")).toBeNull();
    expect(iframe).toHaveAttribute("hidden");

    // Malformed payloads from the real iframe are ignored.
    sandbox.send({ v: 99, type: "ready", rev: 0 });
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "resize", height: -10 });
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "error", message: 123 });
    expect(iframe).toHaveAttribute("hidden");
    expect(iframe.style.height).toBe("");
    expect(note.queryByRole("alert")).toBeNull();

    // Valid ready, followed by propose from a source-only plugin (dropped).
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "mutated\n" });
    expect(iframe).not.toHaveAttribute("hidden");
    expect(onRewriteNote).not.toHaveBeenCalled();
  });

  it("mounts iframes lazily via IntersectionObserver: only intersecting fences mount", async () => {
    vi.useFakeTimers();
    const io = installFakeIntersectionObserver();
    try {
      const entry = makePluginEntry();
      setUserPluginCatalogForTests({ entries: [entry], loaded: true });

      // Few enough fences for CodeMirror's viewport to draw them all.
      const text = Array.from(
        { length: 5 },
        (_, index) => `\`\`\`hello\nblock-${index + 1}\n\`\`\``,
      ).join("\n\n");
      const { container, note } = await renderPlugins(text);

      expect(container.querySelectorAll("iframe")).toHaveLength(0);
      expect(container.querySelectorAll(".cm-hello-widget pre.cm-fence-fallback")).toHaveLength(5);

      // Unmounted fences must not start the 5 s timeout before intersecting.
      act(() => {
        vi.advanceTimersByTime(PLUGIN_READY_TIMEOUT_MS * 2);
      });
      expect(note.queryByRole("alert")).toBeNull();

      const blocks = Array.from(container.querySelectorAll(".user-plugin-block"));
      expect(blocks).toHaveLength(5);

      io.intersect(blocks[0]);
      io.intersect(blocks[1]);
      expect(container.querySelectorAll("iframe")).toHaveLength(2);
    } finally {
      io.restore();
    }
  });

  it("shows a needs-approval notice and button for needs-approval and changed plugins", async () => {
    const needsApproval = makePluginEntry({
      id: "p1",
      name: "Chart",
      status: "needs-approval",
      approved: false,
      manifest: {
        name: "Chart",
        kind: "fence",
        language: "chart",
        aliases: [],
        surfaces: ["preview"],
        capabilities: ["source"],
      },
    });
    const changed = makePluginEntry({
      id: "p2",
      name: "Timeline",
      status: "changed",
      approved: false,
      hash: HASH_B,
      manifest: {
        name: "Timeline",
        kind: "fence",
        language: "timeline",
        aliases: [],
        surfaces: ["preview"],
        capabilities: ["source"],
      },
    });
    setUserPluginCatalogForTests({ entries: [needsApproval, changed], loaded: true });

    const onOpenPluginSettings = vi.fn();
    const unsubscribe = subscribeOpenPluginSettings(onOpenPluginSettings);
    const onContainerClick = vi.fn();
    try {
      const { container, note } = await renderPlugins(
        "```chart\n1,2,3\n```\n\n```timeline\n2026\n```\n",
        undefined,
        clickWrapper(onContainerClick),
      );

      expect(container.querySelector("iframe")).toBeNull();
      expect(codeBlock(container, "chart")).toHaveTextContent("1,2,3");
      expect(codeBlock(container, "timeline")).toHaveTextContent("2026");

      const notes = note.getAllByRole("note");
      expect(notes[0]).toHaveTextContent("Plugin Chart needs approval.");
      expect(notes[1]).toHaveTextContent("Plugin Timeline needs approval (updated).");

      const buttons = note.getAllByRole("button", { name: "Open Plugins settings" });
      expect(buttons).toHaveLength(2);
      fireEvent.click(buttons[0]);
      expect(onOpenPluginSettings).toHaveBeenCalledTimes(1);
      expect(onContainerClick).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it("opens SettingsDialog directly on the Plugins tab when initialSection is plugins and resets on normal reopen", () => {
    const props = {
      onClose: vi.fn(),
      onChangeVault: vi.fn(),
      theme: "light" as const,
      onThemeChange: vi.fn(),
      vaultPinned: false,
      pendingSyncCount: 0,
      onClearCache: async () => undefined,
    };
    const { rerender } = render(<SettingsDialog {...props} open initialSection="plugins" />);

    expect(screen.getByRole("tab", { name: "Plugins" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("settings-user-plugins-status")).toBeInTheDocument();

    rerender(<SettingsDialog {...props} open={false} initialSection={undefined} />);
    rerender(<SettingsDialog {...props} open initialSection={undefined} />);
    expect(screen.getByRole("tab", { name: "Appearance" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("renders shadowed, conflict, invalid, master-switch-off, and ?noplugins=1 fences as plain code blocks", async () => {
    const shadowed = makePluginEntry({
      id: "p-shadow",
      name: "Shadowed",
      status: "shadowed",
      shadowedLanguages: ["kanban"],
      manifest: {
        name: "Shadowed",
        kind: "fence",
        language: "kanban",
        aliases: [],
        surfaces: ["preview"],
        capabilities: ["source"],
      },
    });
    const conflictA = makePluginEntry({
      id: "p-conf-a",
      name: "ConfA",
      status: "conflict",
      hash: HASH_A,
      conflictLanguages: ["clash"],
      manifest: {
        name: "ConfA",
        kind: "fence",
        language: "clash",
        aliases: [],
        surfaces: ["preview"],
        capabilities: ["source"],
      },
    });
    const conflictB = makePluginEntry({
      id: "p-conf-b",
      name: "ConfB",
      status: "conflict",
      hash: HASH_B,
      conflictLanguages: ["clash"],
      manifest: {
        name: "ConfB",
        kind: "fence",
        language: "clash",
        aliases: [],
        surfaces: ["preview"],
        capabilities: ["source"],
      },
    });
    const invalid: InvalidPluginEntry = {
      id: "p-invalid",
      fileName: "broken.md",
      name: "Broken",
      status: "invalid",
      reason: "Missing a js code fence.",
      approved: false,
      warnings: [],
    };
    const enabled = makePluginEntry({ id: "p-ok", hash: HASH_C });
    const pending = makePluginEntry({
      id: "p-pending",
      name: "Pending",
      status: "needs-approval",
      approved: false,
      manifest: {
        name: "Pending",
        kind: "fence",
        language: "pending",
        aliases: [],
        surfaces: ["preview"],
        capabilities: ["source"],
      },
    });

    setUserPluginCatalogForTests({
      entries: [shadowed, conflictA, conflictB, invalid, enabled, pending],
      loaded: true,
    });

    // Conflict and invalid render as plain code blocks (no iframe, no approval notice).
    const { container, note, setText, view } = await renderPlugins(
      "```clash\nA\n```\n\n```broken\nB\n```\n",
    );
    expect(container.querySelector("iframe")).toBeNull();
    expect(note.queryByRole("note")).toBeNull();
    expect(plainCode(view, "clash")).toContain("A");
    expect(plainCode(view, "broken")).toContain("B");

    // Master switch off disables both approved and needs-approval user plugins.
    act(() => {
      updateSettings({ userPlugins: false });
    });
    setText("```hello\nA\n```\n\n```pending\nB\n```\n");
    expect(container.querySelector("iframe")).toBeNull();
    expect(note.queryByRole("note")).toBeNull();
    expect(plainCode(view, "hello")).toContain("A");
    expect(plainCode(view, "pending")).toContain("B");

    // Re-enable master switch, then disable via ?noplugins=1.
    act(() => {
      updateSettings({ userPlugins: true });
      history.replaceState(null, "", "/?noplugins=1");
      resetUserPluginsForTests();
      setUserPluginCatalogForTests({ entries: [enabled, pending], loaded: true });
    });
    setText("```hello\nA\n```\n\n```pending\nB\n```\n");
    expect(container.querySelector("iframe")).toBeNull();
    expect(note.queryByRole("note")).toBeNull();
  });

  it("built-in plugins always win over an enabled user plugin claiming the same language", async () => {
    const rogueMermaid = makePluginEntry({
      id: "rogue",
      name: "Rogue Mermaid",
      status: "enabled",
      manifest: {
        name: "Rogue Mermaid",
        kind: "fence",
        language: "mermaid",
        aliases: [],
        surfaces: ["preview"],
        capabilities: ["source"],
      },
    });
    setUserPluginCatalogForTests({ entries: [rogueMermaid], loaded: true });

    const { container, note } = await renderPlugins("```mermaid\ngraph TD\n  A-->B\n```\n");
    expect(container.querySelector("iframe")).toBeNull();
    expect(note.getByRole("img", { name: "Mermaid diagram" })).toBeInTheDocument();
  });

  it("updates open notes on approve-while-open, keeps iframe on unrelated catalog emissions, and remounts on code change", async () => {
    const unapproved = makePluginEntry({ status: "needs-approval", approved: false });
    setUserPluginCatalogForTests({ entries: [unapproved], loaded: true });

    const { container, note } = await renderPlugins("```hello\nlive\n```\n");
    expect(note.getByRole("note")).toHaveTextContent("Plugin Hello needs approval.");
    expect(container.querySelector("iframe")).toBeNull();

    // Approve while note is open -> mounts iframe immediately.
    const approvedV1 = makePluginEntry({ status: "enabled", approved: true, hash: HASH_A });
    act(() => {
      setUserPluginCatalogForTests({ entries: [approvedV1], loaded: true });
    });
    const iframeV1 = container.querySelector("iframe");
    expect(iframeV1).not.toBeNull();
    const sandboxV1 = attachFakeSandbox(iframeV1!);
    fireEvent.load(iframeV1!);
    sandboxV1.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    expect(sandboxV1.posted[0]).toMatchObject({ type: "init", code: approvedV1.code });

    // Unrelated catalog emission keeping the same hash -> does NOT remount the iframe.
    act(() => {
      setUserPluginCatalogForTests({
        entries: [makePluginEntry({ status: "enabled", approved: true, hash: HASH_A })],
        loaded: true,
      });
    });
    expect(container.querySelector("iframe")).toBe(iframeV1);
    expect(iframeV1).not.toHaveAttribute("hidden");

    // Re-approved with new code (new hash) while open -> remounts with the new code.
    const approvedV2 = makePluginEntry({
      status: "enabled",
      approved: true,
      hash: HASH_B,
      code: 'export default (root, ctx) => { root.textContent = "v2:" + ctx.source; };',
    });
    act(() => {
      setUserPluginCatalogForTests({ entries: [approvedV2], loaded: true });
    });
    const iframeV2 = container.querySelector("iframe");
    expect(iframeV2).not.toBeNull();
    expect(iframeV2).not.toBe(iframeV1);
    const sandboxV2 = attachFakeSandbox(iframeV2!);
    fireEvent.load(iframeV2!);
    expect(sandboxV2.posted[0]).toMatchObject({
      type: "init",
      rev: 0,
      code: approvedV2.code,
      source: "live",
    });
  });

  it("enables both preview and live-preview surfaces on built user FencePlugins regardless of manifest surfaces", async () => {
    const entry = makePluginEntry({
      manifest: {
        name: "MultiSurface",
        kind: "fence",
        language: "multi",
        aliases: [],
        surfaces: ["preview"],
        capabilities: ["source"],
      },
      hash: HASH_B,
    });
    const fencePlugin = toUserFencePlugin(entry);
    expect(fencePlugin.surfaces).toEqual(["preview", "live-preview"]);
    expect(resolveFencePlugin("multi", "preview", [fencePlugin])).toBe(fencePlugin);
    expect(resolveFencePlugin("multi", "live-preview", [fencePlugin])).toBe(fencePlugin);
  });
});

function makeRewritePluginEntry(overrides: Partial<ValidPluginEntry> = {}): ValidPluginEntry {
  return makePluginEntry({
    id: "plugin-counter",
    fileName: "counter.md",
    name: "Counter",
    hash: HASH_B,
    manifest: {
      name: "Counter",
      kind: "fence",
      language: "counter",
      aliases: [],
      surfaces: ["preview"],
      capabilities: ["source", "rewrite-own-fence"],
    },
    ...overrides,
  });
}

describe("UserPluginBlock rewrite-own-fence proposals", () => {
  it("a valid proposal from a rewrite-own-fence plugin saves the spliced note through onRewriteNote", async () => {
    const entry = makeRewritePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });
    const onRewriteNote = vi.fn();
    const text = "# Title\n\n```counter\n1\n```\n\nFooter  \n";

    const { container } = await renderPlugins(text, onRewriteNote);
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    expect(sandbox.posted[0]).toMatchObject({ type: "init", rev: 0, source: "1\n" });

    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "2\n" });

    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(onRewriteNote).toHaveBeenCalledWith("# Title\n\n```counter\n2\n```\n\nFooter  \n");
  });

  it("preserves leading BOM, CRLF line endings, and only edits its own fence when two fences exist", async () => {
    const entry = makeRewritePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });
    const onRewriteNote = vi.fn();
    const text =
      "\uFEFF---\r\ntitle: Dual\r\n---\r\n\r\n```counter\r\n1\r\n```\r\n\r\nBetween\r\n\r\n```counter\r\n1\r\n```\r\nAfter  \r\n";

    const { container } = await renderPlugins(text, onRewriteNote);
    const iframes = container.querySelectorAll("iframe");
    expect(iframes).toHaveLength(2);
    const first = attachFakeSandbox(iframes[0]);
    const second = attachFakeSandbox(iframes[1]);
    fireEvent.load(iframes[0]);
    fireEvent.load(iframes[1]);
    first.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    second.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });

    second.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "2\r\n" });

    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(onRewriteNote).toHaveBeenCalledWith(
      "\uFEFF---\r\ntitle: Dual\r\n---\r\n\r\n```counter\r\n1\r\n```\r\n\r\nBetween\r\n\r\n```counter\r\n2\r\n```\r\nAfter  \r\n",
    );
  });

  it("after a saved proposal, sends update with the new source and rev+1 to the same iframe", async () => {
    const entry = makeRewritePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });
    const onRewriteNote = vi.fn();

    const { container } = await renderPlugins("Intro\n\n```counter\n0\n```\n", onRewriteNote);
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });

    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "1\n" });

    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(onRewriteNote).toHaveBeenLastCalledWith("Intro\n\n```counter\n1\n```\n");
    expect(container.querySelector("iframe")).toBe(iframe);
    expect(sandbox.posted[1]).toEqual({
      v: PLUGIN_PROTOCOL_VERSION,
      type: "update",
      rev: 1,
      source: "1\n",
    });

    // A follow-up proposal with the updated rev saves and triggers rev 2.
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 1 });
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 1, body: "2\n" });
    expect(onRewriteNote).toHaveBeenCalledTimes(2);
    expect(onRewriteNote).toHaveBeenLastCalledWith("Intro\n\n```counter\n2\n```\n");
    expect(sandbox.posted[2]).toEqual({
      v: PLUGIN_PROTOCOL_VERSION,
      type: "update",
      rev: 2,
      source: "2\n",
    });
  });

  it("normalizes non-empty proposals without a trailing newline, supports empty body, and skips no-op proposals", async () => {
    const entry = makeRewritePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });
    const onRewriteNote = vi.fn();

    const { container } = await renderPlugins("```counter\n1\n```\n", onRewriteNote);
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });

    // No-op (identical after normalization) does not call onRewriteNote.
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "1" });
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "1\n" });
    expect(onRewriteNote).not.toHaveBeenCalled();

    // Missing trailing newline on LF note gets "\n".
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "2" });
    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(onRewriteNote).toHaveBeenLastCalledWith("```counter\n2\n```\n");

    // Empty body clears the fence without adding a blank line.
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 1, body: "" });
    expect(onRewriteNote).toHaveBeenCalledTimes(2);
    expect(onRewriteNote).toHaveBeenLastCalledWith("```counter\n```\n");
    expect(sandbox.posted[2]).toEqual({
      v: PLUGIN_PROTOCOL_VERSION,
      type: "update",
      rev: 2,
      source: "",
    });
  });

  it("preserves CRLF line endings when a proposal lacks a trailing newline", async () => {
    setUserPluginCatalogForTests({ entries: [makeRewritePluginEntry()], loaded: true });
    const onRewriteCrlf = vi.fn();
    const crlfView = await renderPlugins("```counter\r\n1\r\n```\r\n", onRewriteCrlf);
    const crlfFrame = crlfView.container.querySelector("iframe")!;
    const crlfSandbox = attachFakeSandbox(crlfFrame);
    fireEvent.load(crlfFrame);
    crlfSandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    crlfSandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "2" });
    expect(onRewriteCrlf).toHaveBeenCalledWith("```counter\r\n2\r\n```\r\n");
  });

  it("drops proposals with a stale or mismatched rev after the fence is edited", async () => {
    const entry = makeRewritePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });
    const onRewriteNote = vi.fn();

    const { container, setText } = await renderPlugins("```counter\n1\n```\n", onRewriteNote);
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });

    // External edit changes the fence content -> host posts update with rev 1.
    setText("```counter\n99\n```\n");
    expect(sandbox.posted[1]).toEqual({
      v: PLUGIN_PROTOCOL_VERSION,
      type: "update",
      rev: 1,
      source: "99\n",
    });

    // Late proposal rendered from rev 0 is dropped, as is a future rev 2.
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "2\n" });
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 2, body: "2\n" });
    expect(onRewriteNote).not.toHaveBeenCalled();

    // Proposal matching the current rev 1 is accepted.
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 1, body: "100\n" });
    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(onRewriteNote).toHaveBeenCalledWith("```counter\n100\n```\n");
  });

  it("drops a second proposal against a stale fence snapshot when spliceFence rejects it", async () => {
    const entry = makeRewritePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });
    const onRewriteNote = vi.fn();
    const initial = "```counter\n1\n```\n";

    // Parent does not update `text` yet (e.g. save still in flight).
    const { container, setText } = await renderPlugins(initial, onRewriteNote);
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });

    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "2\n" });
    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(onRewriteNote).toHaveBeenLastCalledWith("```counter\n2\n```\n");

    // Second proposal before the note updates is rejected by spliceFence against latest.text.
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "3\n" });
    expect(onRewriteNote).toHaveBeenCalledTimes(1);

    // Even after an unrelated re-render with the same text, the accepted rewrite is not forgotten.
    setText(initial);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "4\n" });
    expect(onRewriteNote).toHaveBeenCalledTimes(1);
  });

  it("applies a proposal after an edit outside the fence shifted its offsets without changing rev", async () => {
    const entry = makeRewritePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });
    const onRewriteNote = vi.fn();

    const { container, setText } = await renderPlugins(
      "Intro\n\n```counter\n1\n```\n",
      onRewriteNote,
    );
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });

    // Edit above the fence shifts byte offsets while leaving the fence body unchanged.
    setText("Intro edited remotely\n\n```counter\n1\n```\n");
    expect(sandbox.posted).toHaveLength(1);

    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "2\n" });
    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(onRewriteNote).toHaveBeenCalledWith("Intro edited remotely\n\n```counter\n2\n```\n");
  });

  it("drops malformed proposals and proposals from other iframes", async () => {
    const entry = makeRewritePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });
    const onRewriteNote = vi.fn();

    const { container } = await renderPlugins("```counter\n1\n```\n", onRewriteNote);
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });

    // Malformed protocol payloads.
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", body: "2\n" });
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: -1, body: "2\n" });
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0.5, body: "2\n" });
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: 2 });
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "2\n", extra: true });
    sandbox.send({ v: 2, type: "propose", rev: 0, body: "2\n" });
    sandbox.send({
      v: PLUGIN_PROTOCOL_VERSION,
      type: "propose",
      rev: 0,
      body: "x".repeat(MAX_PLUGIN_TEXT_LENGTH + 1),
    });

    // Proposal from a different iframe's window.
    const alienIframe = document.createElement("iframe");
    document.body.appendChild(alienIframe);
    try {
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "2\n" },
            source: alienIframe.contentWindow,
          }),
        );
      });
    } finally {
      alienIframe.remove();
    }
    expect(onRewriteNote).not.toHaveBeenCalled();
  });

  it("drops proposals from a read-only note", async () => {
    setUserPluginCatalogForTests({ entries: [makeRewritePluginEntry()], loaded: true });
    // Read-only note (no onRewriteNote).
    const readOnlyView = await renderPlugins("```counter\n1\n```\n");
    const roFrame = readOnlyView.container.querySelector("iframe")!;
    const roSandbox = attachFakeSandbox(roFrame);
    fireEvent.load(roFrame);
    expect(roSandbox.posted[0]).toMatchObject({ type: "init", rev: 0, source: "1" });
    roSandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    roSandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "2\n" });
    expect(roFrame).not.toHaveAttribute("hidden");
  });

  it("drops proposals from a plugin without the rewrite-own-fence capability", async () => {
    const sourceOnly = makeRewritePluginEntry({
      hash: HASH_C,
      manifest: {
        name: "Counter",
        kind: "fence",
        language: "counter",
        aliases: [],
        surfaces: ["preview"],
        capabilities: ["source"],
      },
    });
    setUserPluginCatalogForTests({ entries: [sourceOnly], loaded: true });
    const onRewriteSourceOnly = vi.fn();
    const soView = await renderPlugins("```counter\n1\n```\n", onRewriteSourceOnly);
    const soFrame = soView.container.querySelector("iframe")!;
    const soSandbox = attachFakeSandbox(soFrame);
    fireEvent.load(soFrame);
    soSandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    soSandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "2\n" });
    expect(onRewriteSourceOnly).not.toHaveBeenCalled();
  });

  it("drops proposals for fences that cannot be spliced (indented, blockquote, list, unclosed)", async () => {
    const entry = makeRewritePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const unspliceableNotes = [
      "  ```counter\n  1\n  ```\n",
      "> ```counter\n> 1\n> ```\n",
      "- ```counter\n  1\n  ```\n",
    ];

    for (const text of unspliceableNotes) {
      const onRewriteNote = vi.fn();
      const { container, unmount } = await renderPlugins(text, onRewriteNote);
      const iframe = container.querySelector("iframe")!;
      const sandbox = attachFakeSandbox(iframe);
      fireEvent.load(iframe);
      sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
      sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "2\n" });
      expect(onRewriteNote).not.toHaveBeenCalled();
      unmount();
    }

    // An unclosed fence stays source in the editor: no plugin runs, so nothing can propose.
    const unclosed = await renderPlugins("```counter\n1\n", vi.fn());
    expect(unclosed.container.querySelector("iframe")).toBeNull();
  });

  it("drops proposals sent before init or after a sandbox error", async () => {
    const entry = makeRewritePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });
    const onRewriteNote = vi.fn();

    const { container, note } = await renderPlugins("```counter\n1\n```\n", onRewriteNote);
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);

    // Before iframe load (init not sent yet).
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "2\n" });
    expect(onRewriteNote).not.toHaveBeenCalled();

    // After load and crash.
    fireEvent.load(iframe);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "error", message: "boom" });
    expect(note.getByRole("alert")).toHaveTextContent("boom");

    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "2\n" });
    expect(onRewriteNote).not.toHaveBeenCalled();
  });
});

describe("PluginSandboxWarmup", () => {
  it("mounts one hidden sandboxed iframe at PLUGIN_SANDBOX_SRC when online with an enabled plugin and removes it on load", () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    setUserPluginCatalogForTests({
      entries: [makePluginEntry(), makePluginEntry({ id: "p2", name: "Second", hash: HASH_B })],
      loaded: true,
    });

    const { container } = render(<PluginSandboxWarmup />);
    const iframes = container.querySelectorAll("iframe");
    expect(iframes).toHaveLength(1);
    expect(iframes[0]).toHaveAttribute("src", PLUGIN_SANDBOX_SRC);
    expect(iframes[0]).toHaveAttribute("sandbox", "allow-scripts");
    expect(iframes[0]).toHaveAttribute("hidden");

    fireEvent.load(iframes[0]);
    expect(container.querySelectorAll("iframe")).toHaveLength(0);

    // Subsequent catalog updates in the same page load do not mount another warm-up iframe.
    act(() => {
      setUserPluginCatalogForTests({
        entries: [makePluginEntry({ id: "p3", name: "Third", hash: HASH_C })],
        loaded: true,
      });
    });
    expect(container.querySelectorAll("iframe")).toHaveLength(0);
  });

  it("does not mount while offline and mounts once the browser comes online", () => {
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    setUserPluginCatalogForTests({ entries: [makePluginEntry()], loaded: true });

    const { container } = render(<PluginSandboxWarmup />);
    expect(container.querySelector("iframe")).toBeNull();

    onLine.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe).toHaveAttribute("src", PLUGIN_SANDBOX_SRC);
    expect(iframe).toHaveAttribute("sandbox", "allow-scripts");
    expect(iframe).toHaveAttribute("hidden");

    fireEvent.load(iframe!);
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("does not mount when no plugin is enabled", () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    setUserPluginCatalogForTests({
      entries: [
        makePluginEntry({ status: "needs-approval", approved: false }),
        makePluginEntry({ id: "p-changed", status: "changed", approved: false, hash: HASH_B }),
      ],
      loaded: true,
    });

    const { container } = render(<PluginSandboxWarmup />);
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("does not mount when settings.userPlugins is false", () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    updateSettings({ userPlugins: false });
    setUserPluginCatalogForTests({ entries: [makePluginEntry()], loaded: true });

    const { container } = render(<PluginSandboxWarmup />);
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("does not mount when ?noplugins=1 is active", () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    history.replaceState(null, "", "/?noplugins=1");
    resetUserPluginsForTests();
    setUserPluginCatalogForTests({ entries: [makePluginEntry()], loaded: true });

    const { container } = render(<PluginSandboxWarmup />);
    expect(container.querySelector("iframe")).toBeNull();
  });
});
