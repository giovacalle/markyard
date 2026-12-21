import {
  MAX_ERROR_MESSAGE_LENGTH,
  MAX_PLUGIN_TEXT_LENGTH,
  PLUGIN_PROTOCOL_VERSION,
  parseHostMessage,
  type PluginTheme,
  type SandboxToHostMessage,
} from "./pluginProtocol";

export interface PluginRenderContext {
  readonly source: string;
  readonly theme: PluginTheme;
  readonly propose: (newBody: string) => void;
}

export type PluginCleanup = () => void;

export type PluginRenderFn = (
  root: HTMLElement,
  context: PluginRenderContext,
) => void | PluginCleanup | Promise<void | PluginCleanup>;

export type PluginModuleLoader = (code: string) => Promise<unknown>;

export interface BlobModuleLoaderDeps {
  readonly createObjectURL?: (blob: Blob) => string;
  readonly revokeObjectURL?: (url: string) => void;
  readonly importUrl?: (url: string) => Promise<unknown>;
}

export interface SandboxRuntimeOptions {
  readonly win: Window & typeof globalThis;
  readonly parent: Pick<Window, "postMessage">;
  readonly root: HTMLElement;
  readonly loadModule?: PluginModuleLoader;
  readonly ResizeObserver?: typeof ResizeObserver;
}

const nativeImportUrl = (url: string): Promise<unknown> => import(/* @vite-ignore */ url);

export function createBlobModuleLoader(deps: BlobModuleLoaderDeps = {}): PluginModuleLoader {
  const createObjectURL = deps.createObjectURL ?? ((blob: Blob) => URL.createObjectURL(blob));
  const revokeObjectURL = deps.revokeObjectURL ?? ((url: string) => URL.revokeObjectURL(url));
  const importUrl = deps.importUrl ?? nativeImportUrl;

  return async (code: string): Promise<unknown> => {
    const blob = new Blob([code], { type: "text/javascript" });
    const url = createObjectURL(blob);
    try {
      return await importUrl(url);
    } finally {
      revokeObjectURL(url);
    }
  };
}

function formatErrorMessage(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.message || err.name
      : typeof err === "string"
        ? err
        : err !== null &&
            typeof err === "object" &&
            "message" in err &&
            typeof err.message === "string"
          ? err.message
          : String(err);
  const text = raw.trim() || "Plugin error";
  return text.length > MAX_ERROR_MESSAGE_LENGTH ? text.slice(0, MAX_ERROR_MESSAGE_LENGTH) : text;
}

const EXTENSION_URL = /\b(?:chrome|moz|safari-web|safari)-extension:\/\//;

/**
 * Browser extensions (wallets such as MetaMask) inject page-world scripts into every frame,
 * including this opaque-origin sandbox, where they fail on their own. Their uncaught errors
 * reach our window handlers but are not the plugin's: an error counts as an extension's when
 * it was thrown from an extension script (its file, or the top frame of its stack).
 */
function isExtensionError(err: unknown, filename = ""): boolean {
  if (EXTENSION_URL.test(filename)) return true;
  if (!(err instanceof Error) || typeof err.stack !== "string") return false;
  let stack = err.stack;
  const head = `${err.name}: ${err.message}`;
  if (stack.startsWith(head)) stack = stack.slice(head.length);
  const topFrame = stack.split("\n").find((line) => line.trim() !== "") ?? "";
  return EXTENSION_URL.test(topFrame);
}

function applyTheme(doc: Document, theme: PluginTheme, appliedTokens: Set<string>): void {
  const docEl = doc.documentElement;
  for (const name of appliedTokens) {
    if (!Object.prototype.hasOwnProperty.call(theme.tokens, name)) {
      docEl.style.removeProperty(name);
      appliedTokens.delete(name);
    }
  }
  for (const [name, value] of Object.entries(theme.tokens)) {
    docEl.style.setProperty(name, value);
    appliedTokens.add(name);
  }
  docEl.classList.toggle("dark", theme.mode === "dark");
  docEl.style.setProperty("color-scheme", theme.mode);
}

function measureEntryHeight(entry: ResizeObserverEntry | undefined, root: HTMLElement): number {
  const borderBox = entry?.borderBoxSize;
  const borderHeight = Array.isArray(borderBox) ? borderBox[0]?.blockSize : undefined;
  const contentHeight = entry?.contentRect?.height;
  const raw =
    typeof borderHeight === "number" && Number.isFinite(borderHeight) && borderHeight >= 0
      ? borderHeight
      : typeof contentHeight === "number" && Number.isFinite(contentHeight) && contentHeight >= 0
        ? contentHeight
        : Math.max(root.scrollHeight, root.getBoundingClientRect().height);
  return Number.isFinite(raw) && raw >= 0 ? Math.ceil(raw) : 0;
}

export function startSandboxRuntime(options: SandboxRuntimeOptions): () => void {
  const { win, parent, root } = options;
  const loadModule = options.loadModule ?? createBlobModuleLoader();
  const ResizeObserverCtor = options.ResizeObserver ?? win.ResizeObserver;

  const body = win.document.body;
  if (body) {
    body.style.setProperty("margin", "0");
    body.style.setProperty("background", "transparent");
    body.style.setProperty("color", "var(--ui-foreground, inherit)");
    body.style.setProperty("font-family", "var(--markyard-font-ui, system-ui, sans-serif)");
  }
  // A block formatting context keeps child margins inside the root, so the observed border box
  // (the reported height) includes them instead of the host iframe clipping the last lines.
  root.style.setProperty("display", "flow-root");

  let stopped = false;
  let initialized = false;
  let renderFn: PluginRenderFn | null = null;
  let cleanup: PluginCleanup | null = null;
  let currentTheme: PluginTheme | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let lastReportedHeight: number | null = null;
  let pendingChain: Promise<void> = Promise.resolve();
  const appliedTokens = new Set<string>();

  const post = (message: SandboxToHostMessage): void => {
    if (stopped) return;
    // The parent origin is unknowable from an opaque-origin sandbox; `frame-ancestors 'self'`
    // restricts which origin may embed this document.
    parent.postMessage(message, "*");
  };

  const postError = (err: unknown): void => {
    post({
      v: PLUGIN_PROTOCOL_VERSION,
      type: "error",
      message: formatErrorMessage(err),
    });
  };

  const ensureResizeObserver = (): void => {
    if (resizeObserver !== null || typeof ResizeObserverCtor !== "function") {
      return;
    }
    const observer = new ResizeObserverCtor((entries: ResizeObserverEntry[]) => {
      if (stopped || !initialized) return;
      const height = measureEntryHeight(entries[entries.length - 1], root);
      if (height === lastReportedHeight) return;
      lastReportedHeight = height;
      post({
        v: PLUGIN_PROTOCOL_VERSION,
        type: "resize",
        height,
      });
    });
    resizeObserver = observer;
    observer.observe(root);
  };

  const runRender = async (rev: number, source: string): Promise<void> => {
    if (stopped || renderFn === null || currentTheme === null) {
      return;
    }
    const propose = (bodyText: string): void => {
      if (stopped || typeof bodyText !== "string" || bodyText.length > MAX_PLUGIN_TEXT_LENGTH) {
        return;
      }
      post({
        v: PLUGIN_PROTOCOL_VERSION,
        type: "propose",
        rev,
        body: bodyText,
      });
    };

    try {
      const result = await renderFn(root, {
        source,
        theme: currentTheme,
        propose,
      });
      if (stopped) {
        if (typeof result === "function") {
          try {
            result();
          } catch {
            // Ignore cleanup failure after stop.
          }
        }
        return;
      }
      cleanup = typeof result === "function" ? result : null;
      ensureResizeObserver();
      post({
        v: PLUGIN_PROTOCOL_VERSION,
        type: "ready",
        rev,
      });
    } catch (err) {
      postError(err);
    }
  };

  const onMessage = (event: MessageEvent): void => {
    if (stopped || event.source !== parent) {
      return;
    }
    const msg = parseHostMessage(event.data);
    if (msg === null) {
      return;
    }

    if (msg.type === "init") {
      if (initialized) {
        return;
      }
      initialized = true;
      currentTheme = msg.theme;
      applyTheme(win.document, msg.theme, appliedTokens);
      pendingChain = pendingChain.then(async () => {
        if (stopped) return;
        let mod: unknown;
        try {
          mod = await loadModule(msg.code);
        } catch (err) {
          postError(err);
          return;
        }
        if (stopped) return;
        const defaultExport =
          mod !== null && typeof mod === "object" && "default" in mod ? mod.default : undefined;
        if (typeof defaultExport !== "function") {
          postError("Plugin module must have a default export function");
          return;
        }
        renderFn = defaultExport as PluginRenderFn;
        await runRender(msg.rev, msg.source);
      });
      return;
    }

    if (!initialized) {
      return;
    }

    if (msg.type === "theme") {
      currentTheme = msg.theme;
      applyTheme(win.document, msg.theme, appliedTokens);
      return;
    }

    if (msg.type === "update") {
      pendingChain = pendingChain.then(async () => {
        if (stopped || renderFn === null) return;
        const previousCleanup = cleanup;
        cleanup = null;
        if (previousCleanup !== null) {
          try {
            previousCleanup();
          } catch (err) {
            postError(err);
            return;
          }
        }
        await runRender(msg.rev, msg.source);
      });
    }
  };

  const onWindowError = (event: ErrorEvent): void => {
    if (stopped || isExtensionError(event.error, event.filename)) return;
    postError(event.error ?? event.message);
  };

  const onUnhandledRejection = (event: PromiseRejectionEvent): void => {
    if (stopped || isExtensionError(event.reason)) return;
    postError(event.reason);
  };

  win.addEventListener("message", onMessage);
  win.addEventListener("error", onWindowError);
  win.addEventListener("unhandledrejection", onUnhandledRejection);

  return () => {
    if (stopped) return;
    stopped = true;
    win.removeEventListener("message", onMessage);
    win.removeEventListener("error", onWindowError);
    win.removeEventListener("unhandledrejection", onUnhandledRejection);
    resizeObserver?.disconnect();
    resizeObserver = null;
    const previousCleanup = cleanup;
    cleanup = null;
    if (previousCleanup !== null) {
      try {
        previousCleanup();
      } catch {
        // Ignore cleanup failure on teardown.
      }
    }
  };
}
