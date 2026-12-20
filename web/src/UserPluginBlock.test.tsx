import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { resolveFencePlugin } from "./components/fencePlugins";
import { Preview } from "./components/Preview";
import { SettingsDialog } from "./components/SettingsDialog";
import { PLUGIN_READY_TIMEOUT_MS, toUserFencePlugin } from "./components/UserPluginBlock";
import type { InvalidPluginEntry, ValidPluginEntry } from "./pluginCatalog";
import {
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
    expect(iframe).toHaveAttribute("src", "/plugin-sandbox/");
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

  it("ignores messages from other sources, malformed payloads, and propose in source-only mode", () => {
    const entry = makePluginEntry({
      manifest: {
        name: "Hello",
        kind: "fence",
        language: "hello",
        aliases: [],
        surfaces: ["preview"],
        capabilities: ["source", "rewrite-own-fence"],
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

    // Valid ready, followed by propose (ignored in #102 source-only mode).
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

  it("restricts built user FencePlugin surfaces to preview even if manifest declares live-preview", () => {
    const entry = makePluginEntry({
      manifest: {
        name: "MultiSurface",
        kind: "fence",
        language: "multi",
        aliases: [],
        surfaces: ["preview", "live-preview"],
        capabilities: ["source"],
      },
      hash: HASH_B,
    });
    const fencePlugin = toUserFencePlugin(entry);
    expect(fencePlugin.surfaces).toEqual(["preview"]);
    expect(resolveFencePlugin("multi", "preview", [fencePlugin])).toBe(fencePlugin);
    expect(resolveFencePlugin("multi", "live-preview", [fencePlugin])).toBeUndefined();
  });
});
