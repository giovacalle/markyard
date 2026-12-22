import { undo } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { yamlFrontmatter } from "@codemirror/lang-yaml";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { Editor } from "./components/Editor";
import { EditorFenceHost } from "./components/EditorFenceHost";
import { toUserFencePlugin } from "./components/UserPluginBlock";
import { matchCodeLanguage } from "./editorCodeLanguages";
import { fencePreviews, FenceWidgetRegistry } from "./fencePreviews";
import type { ValidPluginEntry } from "./pluginCatalog";
import {
  type HostToSandboxMessage,
  parseHostMessage,
  PLUGIN_PROTOCOL_VERSION,
} from "./pluginProtocol";
import { updateSettings } from "./settings";
import {
  resetUserPluginsForTests,
  setUserPluginCatalogForTests,
  subscribeOpenPluginSettings,
} from "./userPlugins";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);

let activeViews: EditorView[] = [];

afterEach(() => {
  for (const view of activeViews) {
    view.destroy();
  }
  activeViews = [];
  vi.restoreAllMocks();
  history.replaceState(null, "", "/");
  updateSettings({ userPlugins: true });
  resetUserPluginsForTests();
});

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
      aliases: ["tally"],
      surfaces: ["preview"],
      capabilities: ["source", "rewrite-own-fence"],
    },
    ...overrides,
  });
}

function attachFakeSandbox(iframe: HTMLIFrameElement) {
  const frameWin = iframe.contentWindow!;
  const posted: HostToSandboxMessage[] = [];
  Object.defineProperty(frameWin, "postMessage", {
    configurable: true,
    value: vi.fn((data: unknown) => {
      const parsed = parseHostMessage(data);
      if (parsed !== null) {
        posted.push(parsed);
      }
    }),
  });
  return {
    frameWin,
    posted,
    send: (data: unknown) => {
      act(() => {
        window.dispatchEvent(new MessageEvent("message", { data, source: frameWin }));
      });
    },
  };
}

function getShadowView(host: HTMLElement): { shadow: ShadowRoot; view: EditorView } {
  const shadow = host.shadowRoot;
  if (!shadow) throw new Error("Missing shadow root");
  const textbox = shadow.querySelector<HTMLElement>('[role="textbox"]');
  const view = textbox ? EditorView.findFromDOM(textbox) : null;
  if (!view) throw new Error("Missing EditorView");
  return { shadow, view };
}

describe("Editor user-plugin live previews", () => {
  it("renders an approved user plugin in the editor widget, showing the fallback until ready, and injects shadow-root styles", async () => {
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const doc = "intro\n\n```hello\nhi\n```\n\nafter\n";
    const { getByTestId } = render(<Editor initialText={doc} onChange={vi.fn()} />);
    const { shadow, view } = getShadowView(getByTestId("editor-host"));
    act(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({ selection: EditorSelection.cursor(0) });
    });

    const iframe = await waitFor(() => {
      const found = view.dom.querySelector<HTMLIFrameElement>('iframe[title="Hello plugin"]');
      expect(found).not.toBeNull();
      return found!;
    });

    // Fallback code block stays visible while the sandbox has not reported ready.
    expect(iframe.hidden).toBe(true);
    const fallback = view.dom.querySelector<HTMLElement>(".cm-hello-widget pre.cm-fence-fallback");
    expect(fallback).not.toBeNull();
    expect(fallback?.textContent).toBe("hi");

    // User plugin shadow-root CSS rules are loaded into the editor shadow root.
    const shadowCss = [
      ...shadow.adoptedStyleSheets,
      ...Array.from(shadow.querySelectorAll("style"), (style) => style.sheet),
    ]
      .flatMap((sheet) => Array.from(sheet?.cssRules ?? [], (rule) => rule.cssText))
      .join("\n");
    expect(shadowCss).toMatch(/\.cm-fence-widget \.user-plugin-frame \{/);
    expect(shadowCss).toMatch(/\.cm-fence-widget \.user-plugin-frame\[hidden\] \{/);
    expect(shadowCss).toMatch(/\.cm-fence-widget \.user-plugin-approval-notice \{/);
    expect(shadowCss).toMatch(/\.cm-fence-widget \.user-plugin-offline-notice \{/);

    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    expect(sandbox.posted).toHaveLength(1);
    expect(sandbox.posted[0]).toMatchObject({
      type: "init",
      rev: 0,
      code: entry.code,
      source: "hi",
    });

    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    expect(iframe.hidden).toBe(false);
    expect(view.dom.querySelector(".cm-hello-widget pre.cm-fence-fallback")).toBeNull();

    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "resize", height: 140 });
    expect(iframe.style.getPropertyValue("height")).toBe("140px");
  });

  it("keeps the same iframe DOM node without re-handshaking across cursor moves, unrelated edits, and identical catalog emissions", async () => {
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const doc = "intro\n\n```hello\nhi\n```\n\nafter\n";
    const { getByTestId } = render(<Editor initialText={doc} onChange={vi.fn()} />);
    const { view } = getShadowView(getByTestId("editor-host"));
    act(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({ selection: EditorSelection.cursor(0) });
    });

    const iframeBefore = await waitFor(() => {
      const found = view.dom.querySelector<HTMLIFrameElement>('iframe[title="Hello plugin"]');
      expect(found).not.toBeNull();
      return found!;
    });

    const sandbox = attachFakeSandbox(iframeBefore);
    fireEvent.load(iframeBefore);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    expect(sandbox.posted.filter((msg) => msg.type === "init")).toHaveLength(1);

    // Move cursor to "after", insert text at doc start, and emit a catalog snapshot with the same plugin.
    act(() => {
      view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("after")) });
      view.dispatch({ changes: { from: 0, to: 0, insert: "prefix\n" } });
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      setUserPluginCatalogForTests({ entries: [makePluginEntry()], loaded: true });
    });

    const iframeAfter = view.dom.querySelector<HTMLIFrameElement>('iframe[title="Hello plugin"]');
    expect(iframeAfter).toBe(iframeBefore);
    expect(sandbox.posted.filter((msg) => msg.type === "init")).toHaveLength(1);
  });

  it("shows UserPluginApprovalNotice for needs-approval and changed plugins, and leaves conflict, shadowed, off, and ?noplugins=1 fences as plain source", async () => {
    const needsApproval = makePluginEntry({
      status: "needs-approval",
      approved: false,
    });
    const changed = makePluginEntry({
      id: "plugin-chart",
      fileName: "chart.md",
      name: "Chart",
      status: "changed",
      approved: false,
      hash: HASH_B,
      manifest: {
        name: "Chart",
        kind: "fence",
        language: "chart",
        aliases: [],
        surfaces: ["preview"],
        capabilities: ["source"],
      },
    });
    const conflicted = makePluginEntry({
      id: "plugin-dup",
      fileName: "dup.md",
      name: "Dup",
      status: "conflict",
      approved: true,
      hash: HASH_C,
      manifest: {
        name: "Dup",
        kind: "fence",
        language: "dup",
        aliases: [],
        surfaces: ["preview"],
        capabilities: ["source"],
      },
    });
    const offPlugin = makePluginEntry({
      id: "plugin-off",
      fileName: "off.md",
      name: "Off",
      status: "off",
      approved: true,
      hash: "d".repeat(64),
      manifest: {
        name: "Off",
        kind: "fence",
        language: "offlang",
        aliases: [],
        surfaces: ["preview"],
        capabilities: ["source"],
      },
    });
    setUserPluginCatalogForTests({
      entries: [needsApproval, changed, conflicted, offPlugin],
      loaded: true,
    });

    const onOpenSettings = vi.fn();
    const unsub = subscribeOpenPluginSettings(onOpenSettings);
    try {
      const doc = [
        "intro",
        "",
        "```hello",
        "hi",
        "```",
        "",
        "```chart",
        "1,2,3",
        "```",
        "",
        "```dup",
        "conflict body",
        "```",
        "",
        "```offlang",
        "off body",
        "```",
        "",
        "after",
        "",
      ].join("\n");

      const { getByTestId } = render(<Editor initialText={doc} onChange={vi.fn()} />);
      const { view } = getShadowView(getByTestId("editor-host"));
      act(() => {
        ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
        view.dispatch({ selection: EditorSelection.cursor(0) });
      });

      const helloWidget = await waitFor(() => {
        const el = view.dom.querySelector<HTMLElement>(".cm-hello-widget");
        expect(el).not.toBeNull();
        return el!;
      });
      expect(helloWidget.textContent).toContain("Plugin Hello needs approval.");
      expect(helloWidget.querySelector("pre.cm-fence-fallback")?.textContent).toBe("hi");
      expect(helloWidget.querySelector("iframe")).toBeNull();

      const chartWidget = view.dom.querySelector<HTMLElement>(".cm-chart-widget");
      expect(chartWidget).not.toBeNull();
      expect(chartWidget?.textContent).toContain("Plugin Chart needs approval (updated).");
      expect(chartWidget?.querySelector("pre.cm-fence-fallback")?.textContent).toBe("1,2,3");

      // Conflict and off plugins stay plain editable source (no widgets).
      expect(view.dom.querySelector(".cm-dup-widget")).toBeNull();
      expect(view.dom.querySelector(".cm-offlang-widget")).toBeNull();

      // Clicking "Open Plugins settings" notifies subscribers without unfolding.
      fireEvent.click(within(helloWidget).getByRole("button", { name: "Open Plugins settings" }));
      expect(onOpenSettings).toHaveBeenCalledTimes(1);

      // Approving Hello swaps the notice cleanly for the sandbox iframe.
      act(() => {
        setUserPluginCatalogForTests({
          entries: [makePluginEntry({ status: "enabled", approved: true }), changed],
          loaded: true,
        });
      });
      await waitFor(() => {
        expect(view.dom.querySelector('iframe[title="Hello plugin"]')).not.toBeNull();
      });
      expect(view.dom.querySelector(".cm-hello-widget .user-plugin-approval")).toBeNull();

      // Turning off userPlugins removes all user plugin widgets.
      act(() => {
        updateSettings({ userPlugins: false });
      });
      await waitFor(() => {
        expect(view.dom.querySelector(".cm-hello-widget")).toBeNull();
        expect(view.dom.querySelector(".cm-chart-widget")).toBeNull();
      });
    } finally {
      unsub();
    }
  });

  it("leaves user plugin fences as plain source when ?noplugins=1 is set", async () => {
    resetUserPluginsForTests();
    history.replaceState(null, "", "/?noplugins=1");
    setUserPluginCatalogForTests({ entries: [makePluginEntry()], loaded: true });

    const doc = "intro\n\n```hello\nhi\n```\n\nafter\n";
    const { getByTestId } = render(<Editor initialText={doc} onChange={vi.fn()} />);
    const { view } = getShadowView(getByTestId("editor-host"));
    act(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({ selection: EditorSelection.cursor(0) });
    });

    expect(view.dom.querySelector(".cm-hello-widget")).toBeNull();
    expect(view.dom.querySelector("iframe")).toBeNull();
  });

  it("applies rewrite-own-fence proposals in one undoable transaction in both collapsed and live modes, and drops stale or read-only proposals", async () => {
    const entry = makeRewritePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const doc = "intro\n\n```counter\nEspresso: 2\n```\n\nafter\n";
    const onChange = vi.fn();
    const { getByTestId } = render(<Editor initialText={doc} onChange={onChange} />);
    const { view } = getShadowView(getByTestId("editor-host"));
    act(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({ selection: EditorSelection.cursor(0) });
    });

    const iframe = await waitFor(() => {
      const found = view.dom.querySelector<HTMLIFrameElement>('iframe[title="Counter plugin"]');
      expect(found).not.toBeNull();
      return found!;
    });

    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    expect(sandbox.posted[0]).toMatchObject({
      type: "init",
      rev: 0,
      source: "Espresso: 2\n",
    });
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });

    // Stale rev proposal is ignored.
    sandbox.send({
      v: PLUGIN_PROTOCOL_VERSION,
      type: "propose",
      rev: 99,
      body: "Espresso: 99\n",
    });
    expect(view.state.doc.toString()).toBe(doc);

    // Valid proposal in collapsed mode applies as one undoable transaction.
    sandbox.send({
      v: PLUGIN_PROTOCOL_VERSION,
      type: "propose",
      rev: 0,
      body: "Espresso: 3",
    });
    const expectedAfterFirst = "intro\n\n```counter\nEspresso: 3\n```\n\nafter\n";
    expect(view.state.doc.toString()).toBe(expectedAfterFirst);
    expect(onChange).toHaveBeenLastCalledWith(expectedAfterFirst);

    act(() => {
      expect(undo(view)).toBe(true);
    });
    expect(view.state.doc.toString()).toBe(doc);
    expect(onChange).toHaveBeenLastCalledWith(doc);

    // Move cursor inside the fence (live mode) and verify propose works there too.
    act(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("Espresso")) });
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    });

    const liveIframe = await waitFor(() => {
      const widget = view.dom.querySelector<HTMLElement>(".cm-counter-widget-live");
      expect(widget).not.toBeNull();
      const found = widget!.querySelector<HTMLIFrameElement>('iframe[title="Counter plugin"]');
      expect(found).not.toBeNull();
      return found!;
    });

    const liveSandbox = attachFakeSandbox(liveIframe);
    fireEvent.load(liveIframe);
    liveSandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    liveSandbox.send({
      v: PLUGIN_PROTOCOL_VERSION,
      type: "propose",
      rev: 0,
      body: "Espresso: 4\n",
    });
    const expectedLive = "intro\n\n```counter\nEspresso: 4\n```\n\nafter\n";
    expect(view.state.doc.toString()).toBe(expectedLive);
    expect(onChange).toHaveBeenLastCalledWith(expectedLive);

    act(() => {
      expect(undo(view)).toBe(true);
    });
    expect(view.state.doc.toString()).toBe(doc);
  });

  it("drops rewrite-own-fence proposals when EditorState.readOnly is true", async () => {
    const entry = makeRewritePluginEntry();
    const plugin = toUserFencePlugin(entry);
    const doc = "intro\n\n```counter\nEspresso: 2\n```\n\nafter\n";

    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const registry = new FenceWidgetRegistry();
    const state = EditorState.create({
      doc,
      selection: EditorSelection.cursor(0),
      extensions: [
        EditorState.readOnly.of(true),
        yamlFrontmatter({
          content: markdown({ base: markdownLanguage, codeLanguages: matchCodeLanguage }),
        }),
        fencePreviews(registry, [plugin]),
      ],
    });
    const view = new EditorView({ state, parent });
    activeViews.push(view);
    ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    view.dispatch({});

    const slot = registry.getSnapshot()[0];
    expect(slot?.language).toBe("counter");

    const { container } = render(<EditorFenceHost slot={slot!} plugin={plugin} view={view} />);
    const iframe = container.querySelector<HTMLIFrameElement>('iframe[title="Counter plugin"]');
    expect(iframe).not.toBeNull();

    const sandbox = attachFakeSandbox(iframe!);
    fireEvent.load(iframe!);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    sandbox.send({
      v: PLUGIN_PROTOCOL_VERSION,
      type: "propose",
      rev: 0,
      body: "Espresso: 9\n",
    });
    expect(view.state.doc.toString()).toBe(doc);
  });

  it("remounts the iframe when an approved plugin's hash changes and settles reserved height on ready, resize, and error", async () => {
    const v1 = makePluginEntry({ hash: HASH_A });
    setUserPluginCatalogForTests({ entries: [v1], loaded: true });

    const doc = "intro\n\n```hello\nhi\n```\n\nafter\n";
    const { getByTestId } = render(<Editor initialText={doc} onChange={vi.fn()} />);
    const { view } = getShadowView(getByTestId("editor-host"));
    act(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({ selection: EditorSelection.cursor(doc.indexOf("hi")) });
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    });

    const iframeV1 = await waitFor(() => {
      const found = view.dom.querySelector<HTMLIFrameElement>(
        '.cm-hello-widget-live iframe[title="Hello plugin"]',
      );
      expect(found).not.toBeNull();
      return found!;
    });
    const body = view.dom.querySelector<HTMLElement>(".cm-hello-widget-live .cm-fence-body")!;
    const sandboxV1 = attachFakeSandbox(iframeV1);
    fireEvent.load(iframeV1);
    sandboxV1.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });

    // Edit inside the fence with a mocked bounding height -> min-height is reserved, then settled on ready.
    vi.spyOn(body, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      width: 400,
      height: 150,
      top: 0,
      left: 0,
      right: 400,
      bottom: 150,
      toJSON: () => ({}),
    });
    const hiPos = view.state.doc.toString().indexOf("hi");
    act(() => {
      view.dispatch({ changes: { from: hiPos, to: hiPos + 2, insert: "hello world" } });
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    });
    expect(body.style.getPropertyValue("min-height")).toBe("150px");

    sandboxV1.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 1 });
    expect(body.style.getPropertyValue("min-height")).toBe("");
    expect(body.hasAttribute("style")).toBe(false);

    // Updating the plugin to a new hash remounts the iframe with the new code.
    const v2 = makePluginEntry({
      hash: HASH_B,
      code: 'export default (root, ctx) => { root.textContent = "v2:" + ctx.source; };',
    });
    act(() => {
      setUserPluginCatalogForTests({ entries: [v2], loaded: true });
    });

    const iframeV2 = await waitFor(() => {
      const found = view.dom.querySelector<HTMLIFrameElement>(
        '.cm-hello-widget-live iframe[title="Hello plugin"]',
      );
      expect(found).not.toBeNull();
      expect(found).not.toBe(iframeV1);
      return found!;
    });

    const sandboxV2 = attachFakeSandbox(iframeV2);
    fireEvent.load(iframeV2);
    expect(sandboxV2.posted[0]).toMatchObject({
      type: "init",
      rev: 0,
      code: v2.code,
    });

    // Reporting an error settles reserved height and shows the error alert + fallback.
    body.style.setProperty("min-height", "150px");
    sandboxV2.send({ v: PLUGIN_PROTOCOL_VERSION, type: "error", message: "boom" });
    await waitFor(() => {
      expect(within(view.dom).getByRole("alert")).toHaveTextContent(/boom/);
      expect(body.style.getPropertyValue("min-height")).toBe("");
      expect(body.hasAttribute("style")).toBe(false);
    });
  });

  it("keeps height reserved across initial ready until first resize, avoiding a 150px iframe flash", async () => {
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const doc = "intro\n\n```hello\nhi\n```\n\nafter\n";
    const { getByTestId } = render(<Editor initialText={doc} onChange={vi.fn()} />);
    const { shadow, view } = getShadowView(getByTestId("editor-host"));
    act(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({ selection: EditorSelection.cursor(0) });
    });

    const iframe = await waitFor(() => {
      const found = view.dom.querySelector<HTMLIFrameElement>('iframe[title="Hello plugin"]');
      expect(found).not.toBeNull();
      return found!;
    });
    const body = view.dom.querySelector<HTMLElement>(".cm-hello-widget .cm-fence-body")!;
    const block = view.dom.querySelector<HTMLElement>(".cm-hello-widget .user-plugin-block")!;

    // Shadow-root CSS gives unmeasured iframes a 0px default height instead of the 150px browser default.
    const shadowCss = [
      ...shadow.adoptedStyleSheets,
      ...Array.from(shadow.querySelectorAll("style"), (style) => style.sheet),
    ]
      .flatMap((sheet) => Array.from(sheet?.cssRules ?? [], (rule) => rule.cssText))
      .join("\n");
    expect(shadowCss).toMatch(/\.cm-fence-widget \.user-plugin-frame \{[^}]*height:\s*0(?:px)?;/);

    // Simulate a reserved height on body and a 46px fallback block before ready arrives.
    body.style.setProperty("min-height", "46px");
    vi.spyOn(block, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      width: 400,
      height: 46,
      top: 0,
      left: 0,
      right: 400,
      bottom: 46,
      toJSON: () => ({}),
    });

    const sandbox = attachFakeSandbox(iframe);
    fireEvent.load(iframe);
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });

    // Initial ready unhides the iframe without settling body min-height before the first resize.
    expect(iframe.hidden).toBe(false);
    expect(body.style.getPropertyValue("min-height")).toBe("46px");
    expect(block.style.getPropertyValue("min-height")).toBe("46px");

    // Once the first resize arrives, the iframe takes its measured height and reservations clear.
    sandbox.send({ v: PLUGIN_PROTOCOL_VERSION, type: "resize", height: 21 });
    expect(iframe.style.getPropertyValue("height")).toBe("21px");
    expect(block.style.getPropertyValue("min-height")).toBe("");
    expect(block.hasAttribute("style")).toBe(false);
    expect(body.style.getPropertyValue("min-height")).toBe("");
    expect(body.hasAttribute("style")).toBe(false);
  });

  it("pre-sizes remounted user-plugin widgets from cached height until resize or error settles", async () => {
    const entry = makePluginEntry();
    setUserPluginCatalogForTests({ entries: [entry], loaded: true });

    const doc = "intro\n\n```hello\nhi\n```\n\nafter\n";
    const { getByTestId } = render(<Editor initialText={doc} onChange={vi.fn()} />);
    const { view } = getShadowView(getByTestId("editor-host"));
    act(() => {
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({ selection: EditorSelection.cursor(0) });
    });

    const iframe1 = await waitFor(() => {
      const found = view.dom.querySelector<HTMLIFrameElement>('iframe[title="Hello plugin"]');
      expect(found).not.toBeNull();
      return found!;
    });
    const body1 = view.dom.querySelector<HTMLElement>(".cm-hello-widget .cm-fence-body")!;
    vi.spyOn(body1, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      width: 400,
      height: 21,
      top: 0,
      left: 0,
      right: 400,
      bottom: 21,
      toJSON: () => ({}),
    });

    const sandbox1 = attachFakeSandbox(iframe1);
    fireEvent.load(iframe1);
    sandbox1.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    sandbox1.send({ v: PLUGIN_PROTOCOL_VERSION, type: "resize", height: 21 });

    // Unclosing and re-closing the fence forces a fresh widget mount (as CodeMirror does on scroll).
    const closePos = view.state.doc.toString().lastIndexOf("```");
    act(() => {
      view.dispatch({ changes: { from: closePos, to: closePos + 3, insert: "" } });
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    });
    expect(view.dom.querySelector('iframe[title="Hello plugin"]')).toBeNull();

    act(() => {
      view.dispatch({ changes: { from: closePos, to: closePos, insert: "```" } });
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    });

    const iframe2 = await waitFor(() => {
      const found = view.dom.querySelector<HTMLIFrameElement>('iframe[title="Hello plugin"]');
      expect(found).not.toBeNull();
      return found!;
    });
    const body2 = view.dom.querySelector<HTMLElement>(".cm-hello-widget .cm-fence-body")!;
    const block2 = view.dom.querySelector<HTMLElement>(".cm-hello-widget .user-plugin-block")!;

    // While loading, the container locks to the cached 21px height and the iframe is pre-sized to 21px.
    expect(body2.style.getPropertyValue("min-height")).toBe("21px");
    expect(block2.style.getPropertyValue("height")).toBe("21px");
    expect(block2.style.getPropertyValue("overflow")).toBe("hidden");
    expect(iframe2.style.getPropertyValue("height")).toBe("21px");

    const sandbox2 = attachFakeSandbox(iframe2);
    fireEvent.load(iframe2);
    sandbox2.send({ v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: 0 });
    expect(iframe2.hidden).toBe(false);
    expect(iframe2.style.getPropertyValue("height")).toBe("21px");
    expect(body2.style.getPropertyValue("min-height")).toBe("21px");

    // First resize after ready releases both the container lock and the body reservation.
    sandbox2.send({ v: PLUGIN_PROTOCOL_VERSION, type: "resize", height: 21 });
    expect(iframe2.style.getPropertyValue("height")).toBe("21px");
    expect(block2.style.getPropertyValue("height")).toBe("");
    expect(block2.style.getPropertyValue("overflow")).toBe("");
    expect(block2.hasAttribute("style")).toBe(false);
    expect(body2.style.getPropertyValue("min-height")).toBe("");
    expect(body2.hasAttribute("style")).toBe(false);

    // On a subsequent remount that errors, the cached height lock is released so the alert + fallback aren't clipped.
    const closePos2 = view.state.doc.toString().lastIndexOf("```");
    act(() => {
      view.dispatch({ changes: { from: closePos2, to: closePos2 + 3, insert: "" } });
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
      view.dispatch({ changes: { from: closePos2, to: closePos2, insert: "```" } });
      ensureSyntaxTree(view.state, view.state.doc.length, 5_000);
    });
    const iframe3 = await waitFor(() => {
      const found = view.dom.querySelector<HTMLIFrameElement>('iframe[title="Hello plugin"]');
      expect(found).not.toBeNull();
      return found!;
    });
    const body3 = view.dom.querySelector<HTMLElement>(".cm-hello-widget .cm-fence-body")!;
    const block3 = view.dom.querySelector<HTMLElement>(".cm-hello-widget .user-plugin-block")!;
    expect(block3.style.getPropertyValue("height")).toBe("21px");

    const sandbox3 = attachFakeSandbox(iframe3);
    fireEvent.load(iframe3);
    sandbox3.send({ v: PLUGIN_PROTOCOL_VERSION, type: "error", message: "boom" });
    await waitFor(() => {
      expect(within(view.dom).getByRole("alert")).toHaveTextContent(/boom/);
      expect(block3.style.getPropertyValue("height")).toBe("");
      expect(block3.style.getPropertyValue("overflow")).toBe("");
      expect(block3.hasAttribute("style")).toBe(false);
      expect(body3.style.getPropertyValue("min-height")).toBe("");
      expect(body3.hasAttribute("style")).toBe(false);
    });
  });
});
