import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { resolveFencePlugin } from "./components/fencePlugins";
import { PLUGIN_SANDBOX_SRC, PluginSandboxWarmup } from "./components/PluginSandboxWarmup";
import { Preview } from "./components/Preview";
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

describe("UserPluginBlock in Preview", () => {
  it("an approved plugin fence shows the code block, then the iframe after the sandbox posts ready", () => {
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container } = render(<Preview text={"```hello\nworld\n```\n"} />);

    expect(screen.getByRole("figure", { name: "hello code" })).toHaveTextContent("world");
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

    expect(screen.queryByRole("figure", { name: "hello code" })).toBeNull();
    expect(iframe).not.toHaveAttribute("hidden");
  });

  it("matches user plugin aliases case-insensitively", () => {
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container } = render(<Preview text={"```HI\nfrom alias\n```\n"} />);
    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    const sandbox = attachFakeSandbox(iframe!);
    fireEvent.load(iframe!);
    expect(sandbox.posted[0]).toMatchObject({ type: "init", source: "from alias" });
  });

  it("sends update with incremented rev on source change and theme on dark mode or token changes", async () => {
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container, rerender } = render(<Preview text={"```hello\nfirst\n```\n"} />);
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });

    rerender(<Preview text={"```hello\nsecond\n```\n"} />);
    expect(container.querySelector("iframe")).toBe(iframe);
    expect(sandbox.posted[1]).toEqual({
      v: PLUGIN_PROTOCOL_VERSION,
      type: "update",
      rev: 1,
      source: "second",
    });

    rerender(<Preview text={"```hello\nthird\n```\n"} />);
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

  it("resizes the iframe from sandbox resize messages and caps height at 80% of innerHeight", () => {
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      writable: true,
      value: 1000,
    });
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container } = render(<Preview text={"```hello\nbox\n```\n"} />);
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

  it("falls back to the code block with an alert if ready does not arrive within 5 seconds", () => {
    vi.useFakeTimers();
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container } = render(<Preview text={"```hello\nslow\n```\n"} />);
    const iframe = container.querySelector("iframe")!;
    attachFakeSandbox(iframe);
    fireEvent.load(iframe);

    act(() => {
      vi.advanceTimersByTime(PLUGIN_READY_TIMEOUT_MS - 1);
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(container.querySelector("iframe")).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByRole("alert")).toHaveClass("fence-plugin-error");
    expect(screen.getByRole("alert")).toHaveTextContent(/Hello/i);
    expect(screen.getByRole("figure", { name: "hello code" })).toHaveTextContent("slow");
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("offline: mounts the versioned sandbox iframe and renders when the cached sandbox posts ready", () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container } = render(<Preview text={"```hello\noffline\n```\n"} />);
    expect(screen.queryByRole("note")).toBeNull();
    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe).toHaveAttribute("src", PLUGIN_SANDBOX_SRC);

    const sandbox = attachFakeSandbox(iframe!);
    fireEvent.load(iframe!);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    expect(iframe).not.toHaveAttribute("hidden");
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("offline with no cached sandbox: times out to the offline note with no alert or loop, then retries once on online", () => {
    vi.useFakeTimers();
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container } = render(<Preview text={"```hello\nuncached\n```\n"} />);
    expect(container.querySelector("iframe")).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(PLUGIN_READY_TIMEOUT_MS);
    });
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("note")).toHaveClass("user-plugin-offline-notice");
    expect(screen.getByRole("note")).toHaveTextContent("Plugin Hello isn’t available offline.");
    expect(screen.getByRole("figure", { name: "hello code" })).toHaveTextContent("uncached");

    // Staying offline well past the timeout must not mount another iframe or raise an alert.
    act(() => {
      vi.advanceTimersByTime(PLUGIN_READY_TIMEOUT_MS * 4);
    });
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("note")).toHaveTextContent("Plugin Hello isn’t available offline.");

    // Coming back online triggers one remount attempt.
    onLine.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(screen.queryByRole("note")).toBeNull();
    const retryFrame = container.querySelector("iframe");
    expect(retryFrame).not.toBeNull();
    expect(retryFrame).toHaveAttribute("src", PLUGIN_SANDBOX_SRC);

    const sandbox = attachFakeSandbox(retryFrame!);
    fireEvent.load(retryFrame!);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    expect(retryFrame).not.toHaveAttribute("hidden");
  });

  it("offline timeout does not loop even if navigator.onLine flipped false without an offline event", () => {
    vi.useFakeTimers();
    // Mount while online, then flip navigator.onLine false without firing an `offline` event.
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container } = render(<Preview text={"```hello\nstale-online\n```\n"} />);
    expect(container.querySelector("iframe")).not.toBeNull();

    onLine.mockReturnValue(false);
    act(() => {
      vi.advanceTimersByTime(PLUGIN_READY_TIMEOUT_MS);
    });
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("note")).toHaveTextContent("Plugin Hello isn’t available offline.");

    // Advance well past multiple timeout intervals: must remain in the offline state with no remount.
    act(() => {
      vi.advanceTimersByTime(PLUGIN_READY_TIMEOUT_MS * 4);
    });
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    // Only an actual `online` event triggers the single retry.
    onLine.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(container.querySelector("iframe")).not.toBeNull();
  });

  it("keeps a ready plugin iframe when the device goes offline", () => {
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container } = render(<Preview text={"```hello\nloaded\n```\n"} />);
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });

    onLine.mockReturnValue(false);
    act(() => {
      window.dispatchEvent(new Event("offline"));
    });
    expect(container.querySelector("iframe")).toBe(iframe);
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("does not time out after ready has been received", () => {
    vi.useFakeTimers();
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container } = render(<Preview text={"```hello\nfast\n```\n"} />);
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });

    act(() => {
      vi.advanceTimersByTime(PLUGIN_READY_TIMEOUT_MS * 2);
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(container.querySelector("iframe")).toBe(iframe);
  });

  it("falls back to the code block with an alert on iframe load error", () => {
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container } = render(<Preview text={"```hello\nbroken frame\n```\n"} />);
    const iframe = container.querySelector("iframe")!;
    fireEvent.error(iframe);

    expect(screen.getByRole("alert")).toHaveClass("fence-plugin-error");
    expect(screen.getByRole("figure", { name: "hello code" })).toHaveTextContent("broken frame");
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("falls back to the code block with an alert when the sandbox reports an error", () => {
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const { container } = render(<Preview text={"```hello\ncrash\n```\n"} />);
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "error", message: "ReferenceError: x" });

    expect(screen.getByRole("alert")).toHaveClass("fence-plugin-error");
    expect(screen.getByRole("alert")).toHaveTextContent("ReferenceError: x");
    expect(screen.getByRole("figure", { name: "hello code" })).toHaveTextContent("crash");
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("ignores messages from other sources, malformed payloads, and propose from a source-only plugin", () => {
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

    const { container } = render(
      <Preview text={"```hello\nsafe\n```\n"} onRewriteNote={onRewriteNote} />,
    );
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
    expect(screen.queryByRole("alert")).toBeNull();
    expect(iframe).toHaveAttribute("hidden");

    // Malformed payloads from the real iframe are ignored.
    sandbox.send({ v: 99, type: "ready", rev: 0 });
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "resize", height: -10 });
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "error", message: 123 });
    expect(iframe).toHaveAttribute("hidden");
    expect(iframe.style.height).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();

    // Valid ready, followed by propose from a source-only plugin (dropped).
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "mutated\n" });
    expect(iframe).not.toHaveAttribute("hidden");
    expect(onRewriteNote).not.toHaveBeenCalled();
  });

  it("mounts iframes lazily via IntersectionObserver: only intersecting fences mount", () => {
    vi.useFakeTimers();
    const io = installFakeIntersectionObserver();
    try {
      const entry = makePluginEntry();
      setUserPluginCatalogForTests({ entries: [entry], loaded: true });

      const text = Array.from(
        { length: 20 },
        (_, index) => `\`\`\`hello\nblock-${index + 1}\n\`\`\``,
      ).join("\n\n");
      const { container } = render(<Preview text={text} />);

      expect(container.querySelectorAll("iframe")).toHaveLength(0);
      expect(screen.getAllByRole("figure", { name: "hello code" })).toHaveLength(20);

      // Unmounted fences must not start the 5 s timeout before intersecting.
      act(() => {
        vi.advanceTimersByTime(PLUGIN_READY_TIMEOUT_MS * 2);
      });
      expect(screen.queryByRole("alert")).toBeNull();

      const blocks = Array.from(container.querySelectorAll(".user-plugin-block"));
      expect(blocks).toHaveLength(20);

      io.intersect(blocks[0]);
      io.intersect(blocks[1]);
      expect(container.querySelectorAll("iframe")).toHaveLength(2);
    } finally {
      io.restore();
    }
  });

  it("shows a needs-approval notice and button for needs-approval and changed plugins", () => {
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
      const { container } = render(
        // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
        <div onClick={onContainerClick}>
          <Preview text={"```chart\n1,2,3\n```\n\n```timeline\n2026\n```\n"} />
        </div>,
      );

      expect(container.querySelector("iframe")).toBeNull();
      expect(screen.getByRole("figure", { name: "chart code" })).toHaveTextContent("1,2,3");
      expect(screen.getByRole("figure", { name: "timeline code" })).toHaveTextContent("2026");

      const notes = screen.getAllByRole("note");
      expect(notes[0]).toHaveTextContent("Plugin Chart needs approval.");
      expect(notes[1]).toHaveTextContent("Plugin Timeline needs approval (updated).");

      const buttons = screen.getAllByRole("button", { name: "Open Plugins settings" });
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

  it("renders shadowed, conflict, invalid, master-switch-off, and ?noplugins=1 fences as plain code blocks", () => {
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
    const { container, rerender } = render(
      <Preview text={"```clash\nA\n```\n\n```broken\nB\n```\n"} />,
    );
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.queryByRole("note")).toBeNull();
    expect(screen.getByRole("figure", { name: "clash code" })).toHaveTextContent("A");
    expect(screen.getByRole("figure", { name: "broken code" })).toHaveTextContent("B");

    // Master switch off disables both approved and needs-approval user plugins.
    act(() => {
      updateSettings({ userPlugins: false });
    });
    rerender(<Preview text={"```hello\nA\n```\n\n```pending\nB\n```\n"} />);
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.queryByRole("note")).toBeNull();
    expect(screen.getByRole("figure", { name: "hello code" })).toHaveTextContent("A");
    expect(screen.getByRole("figure", { name: "pending code" })).toHaveTextContent("B");

    // Re-enable master switch, then disable via ?noplugins=1.
    act(() => {
      updateSettings({ userPlugins: true });
      history.replaceState(null, "", "/?noplugins=1");
      resetUserPluginsForTests();
      setUserPluginCatalogForTests({ entries: [enabled, pending], loaded: true });
    });
    rerender(<Preview text={"```hello\nA\n```\n\n```pending\nB\n```\n"} />);
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("built-in plugins always win over an enabled user plugin claiming the same language", () => {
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

    const { container } = render(<Preview text={"```mermaid\ngraph TD\n  A-->B\n```\n"} />);
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.getByRole("img", { name: "Mermaid diagram" })).toBeInTheDocument();
  });

  it("updates open notes on approve-while-open, keeps iframe on unrelated catalog emissions, and remounts on code change", () => {
    const unapproved = makePluginEntry({ status: "needs-approval", approved: false });
    setUserPluginCatalogForTests({ entries: [unapproved], loaded: true });

    const { container } = render(<Preview text={"```hello\nlive\n```\n"} />);
    expect(screen.getByRole("note")).toHaveTextContent("Plugin Hello needs approval.");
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

  it("enables both preview and live-preview surfaces on built user FencePlugins regardless of manifest surfaces", () => {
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

function EditablePreview({
  initial,
  onRewriteNote,
}: {
  initial: string;
  onRewriteNote?: (next: string) => void;
}) {
  const [text, setText] = useState(initial);
  return (
    <Preview
      text={text}
      onRewriteNote={(next) => {
        onRewriteNote?.(next);
        setText(next);
      }}
    />
  );
}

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
  it("a valid proposal from a rewrite-own-fence plugin saves the spliced note through onRewriteNote", () => {
    const entry = makeRewritePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });
    const onRewriteNote = vi.fn();
    const note = "# Title\n\n```counter\n1\n```\n\nFooter  \n";

    const { container } = render(<Preview text={note} onRewriteNote={onRewriteNote} />);
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    expect(sandbox.posted[0]).toMatchObject({ type: "init", rev: 0, source: "1\n" });

    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "2\n" });

    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(onRewriteNote).toHaveBeenCalledWith("# Title\n\n```counter\n2\n```\n\nFooter  \n");
  });

  it("preserves leading BOM, CRLF line endings, and only edits its own fence when two fences exist", () => {
    const entry = makeRewritePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });
    const onRewriteNote = vi.fn();
    const note =
      "\uFEFF---\r\ntitle: Dual\r\n---\r\n\r\n```counter\r\n1\r\n```\r\n\r\nBetween\r\n\r\n```counter\r\n1\r\n```\r\nAfter  \r\n";

    const { container } = render(<Preview text={note} onRewriteNote={onRewriteNote} />);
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

  it("after a saved proposal, sends update with the new source and rev+1 to the same iframe", () => {
    const entry = makeRewritePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });
    const onRewriteNote = vi.fn();

    const { container } = render(
      <EditablePreview initial={"Intro\n\n```counter\n0\n```\n"} onRewriteNote={onRewriteNote} />,
    );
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

  it("normalizes non-empty proposals without a trailing newline, supports empty body, and skips no-op proposals", () => {
    const entry = makeRewritePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });
    const onRewriteNote = vi.fn();

    const { container } = render(
      <EditablePreview initial={"```counter\n1\n```\n"} onRewriteNote={onRewriteNote} />,
    );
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

  it("preserves CRLF line endings when a proposal lacks a trailing newline", () => {
    setUserPluginCatalogForTests({ entries: [makeRewritePluginEntry()], loaded: true });
    const onRewriteCrlf = vi.fn();
    const crlfView = render(
      <Preview text={"```counter\r\n1\r\n```\r\n"} onRewriteNote={onRewriteCrlf} />,
    );
    const crlfFrame = crlfView.container.querySelector("iframe")!;
    const crlfSandbox = attachFakeSandbox(crlfFrame);
    fireEvent.load(crlfFrame);
    crlfSandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    crlfSandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "2" });
    expect(onRewriteCrlf).toHaveBeenCalledWith("```counter\r\n2\r\n```\r\n");
  });

  it("drops proposals with a stale or mismatched rev after the fence is edited", () => {
    const entry = makeRewritePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });
    const onRewriteNote = vi.fn();

    const { container, rerender } = render(
      <Preview text={"```counter\n1\n```\n"} onRewriteNote={onRewriteNote} />,
    );
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });

    // External edit changes the fence content -> host posts update with rev 1.
    rerender(<Preview text={"```counter\n99\n```\n"} onRewriteNote={onRewriteNote} />);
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

  it("drops a second proposal against a stale fence snapshot when spliceFence rejects it", () => {
    const entry = makeRewritePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });
    const onRewriteNote = vi.fn();
    const initial = "```counter\n1\n```\n";

    // Parent does not update `text` yet (e.g. save still in flight).
    const { container, rerender } = render(
      <Preview text={initial} onRewriteNote={onRewriteNote} />,
    );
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
    rerender(<Preview text={initial} onRewriteNote={onRewriteNote} />);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "4\n" });
    expect(onRewriteNote).toHaveBeenCalledTimes(1);
  });

  it("applies a proposal after an edit outside the fence shifted its offsets without changing rev", () => {
    const entry = makeRewritePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });
    const onRewriteNote = vi.fn();

    const { container, rerender } = render(
      <Preview text={"Intro\n\n```counter\n1\n```\n"} onRewriteNote={onRewriteNote} />,
    );
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });

    // Edit above the fence shifts byte offsets while leaving the fence body unchanged.
    rerender(
      <Preview
        text={"Intro edited remotely\n\n```counter\n1\n```\n"}
        onRewriteNote={onRewriteNote}
      />,
    );
    expect(sandbox.posted).toHaveLength(1);

    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "2\n" });
    expect(onRewriteNote).toHaveBeenCalledTimes(1);
    expect(onRewriteNote).toHaveBeenCalledWith("Intro edited remotely\n\n```counter\n2\n```\n");
  });

  it("drops malformed proposals and proposals from other iframes", () => {
    const entry = makeRewritePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });
    const onRewriteNote = vi.fn();

    const { container } = render(
      <Preview text={"```counter\n1\n```\n"} onRewriteNote={onRewriteNote} />,
    );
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

  it("drops proposals from a read-only note", () => {
    setUserPluginCatalogForTests({ entries: [makeRewritePluginEntry()], loaded: true });
    // Read-only note (no onRewriteNote).
    const readOnlyView = render(<Preview text={"```counter\n1\n```\n"} />);
    const roFrame = readOnlyView.container.querySelector("iframe")!;
    const roSandbox = attachFakeSandbox(roFrame);
    fireEvent.load(roFrame);
    expect(roSandbox.posted[0]).toMatchObject({ type: "init", rev: 0, source: "1" });
    roSandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    roSandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "2\n" });
    expect(roFrame).not.toHaveAttribute("hidden");
  });

  it("drops proposals from a plugin without the rewrite-own-fence capability", () => {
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
    const soView = render(
      <Preview text={"```counter\n1\n```\n"} onRewriteNote={onRewriteSourceOnly} />,
    );
    const soFrame = soView.container.querySelector("iframe")!;
    const soSandbox = attachFakeSandbox(soFrame);
    fireEvent.load(soFrame);
    soSandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    soSandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "2\n" });
    expect(onRewriteSourceOnly).not.toHaveBeenCalled();
  });

  it("drops proposals for fences that cannot be spliced (indented, blockquote, list, unclosed)", () => {
    const entry = makeRewritePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const unspliceableNotes = [
      "  ```counter\n  1\n  ```\n",
      "> ```counter\n> 1\n> ```\n",
      "- ```counter\n  1\n  ```\n",
      "```counter\n1\n",
    ];

    for (const note of unspliceableNotes) {
      const onRewriteNote = vi.fn();
      const { container, unmount } = render(<Preview text={note} onRewriteNote={onRewriteNote} />);
      const iframe = container.querySelector("iframe")!;
      const sandbox = attachFakeSandbox(iframe);
      fireEvent.load(iframe);
      sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
      sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "2\n" });
      expect(onRewriteNote).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("drops proposals sent before init or after a sandbox error", () => {
    const entry = makeRewritePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });
    const onRewriteNote = vi.fn();

    const { container } = render(
      <Preview text={"```counter\n1\n```\n"} onRewriteNote={onRewriteNote} />,
    );
    const iframe = container.querySelector("iframe")!;
    const sandbox = attachFakeSandbox(iframe);

    // Before iframe load (init not sent yet).
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: 0, body: "2\n" });
    expect(onRewriteNote).not.toHaveBeenCalled();

    // After load and crash.
    fireEvent.load(iframe);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "error", message: "boom" });
    expect(screen.getByRole("alert")).toHaveTextContent("boom");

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
