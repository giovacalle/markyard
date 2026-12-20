import {
  type ComponentType,
  type ReactNode,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { loadedModule } from "../lazyModule";
import type { ValidPluginEntry } from "../pluginCatalog";
import {
  PLUGIN_PROTOCOL_VERSION,
  parseSandboxMessage,
  type HostToSandboxMessage,
  type PluginTheme,
} from "../pluginProtocol";
import { pluginThemesEqual, usePluginTheme } from "../pluginThemeTokens";
import { requestOpenPluginSettings } from "../userPlugins";
import { FencePluginError, type FencePlugin, type FencePluginProps } from "./fencePlugins";

export const PLUGIN_SANDBOX_PATH = "/plugin-sandbox/";
export const PLUGIN_READY_TIMEOUT_MS = 5_000;
const MAX_PLUGIN_VIEWPORT_RATIO = 0.8;
const LAZY_MOUNT_ROOT_MARGIN = "200px 0px";

type SandboxStatus = "loading" | "ready" | "error";

function subscribeOnline(onChange: () => void): () => void {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

function readOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

/**
 * The sandbox page is an opaque-origin navigation the service worker never serves, so it
 * cannot load offline (ADR 0007). Offline, a plugin that is not already running shows
 * its code block with a note instead of waiting for the ready timeout.
 */
function useOnline(): boolean {
  return useSyncExternalStore(subscribeOnline, readOnline, () => true);
}

function clampPluginHeight(height: number): number {
  const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 0;
  const maxHeight =
    Number.isFinite(viewportHeight) && viewportHeight > 0
      ? Math.floor(viewportHeight * MAX_PLUGIN_VIEWPORT_RATIO)
      : Number.POSITIVE_INFINITY;
  const normalized = Number.isFinite(height) && height >= 0 ? Math.ceil(height) : 0;
  return Math.min(normalized, maxHeight);
}

function postToSandbox(iframe: HTMLIFrameElement | null, message: HostToSandboxMessage): void {
  const target = iframe?.contentWindow;
  if (target === null || target === undefined) {
    return;
  }
  // An `<iframe sandbox="allow-scripts">` has an opaque origin (`null`), so `"*"` is required.
  target.postMessage(message, "*");
}

function normalizeProposedBody(body: string, currentSource: string): string {
  if (body === "" || body.endsWith("\n")) {
    return body;
  }
  if (body.endsWith("\r")) {
    return `${body}\n`;
  }
  const eol = currentSource.includes("\r\n") ? "\r\n" : "\n";
  return `${body}${eol}`;
}

export function UserPluginBlock({
  entry,
  source,
  fallback,
  rewrite,
}: {
  entry: ValidPluginEntry;
  source: string;
  fallback?: ReactNode;
  rewrite?: (nextSource: string) => boolean;
}) {
  const theme = usePluginTheme();
  const containerRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const canRewrite = entry.manifest.capabilities.includes("rewrite-own-fence");

  const [mounted, setMounted] = useState(() => typeof IntersectionObserver !== "function");
  const [status, setStatus] = useState<SandboxStatus>("loading");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const online = useOnline();
  const offlinePending = !online && status !== "ready";

  const initializedRef = useRef(false);
  const revRef = useRef(0);
  const latestSourceRef = useRef(source);
  const latestThemeRef = useRef(theme);
  const latestRewriteRef = useRef(rewrite);
  const lastSentSourceRef = useRef<string | null>(null);
  const lastSentThemeRef = useRef<PluginTheme | null>(null);
  const lastReportedHeightRef = useRef<number | null>(null);

  latestSourceRef.current = source;
  latestThemeRef.current = theme;
  latestRewriteRef.current = rewrite;

  // Mount the sandbox iframe lazily once the block nears the viewport.
  useEffect(() => {
    if (mounted) {
      return;
    }
    if (typeof IntersectionObserver !== "function") {
      setMounted(true);
      return;
    }
    const target = containerRef.current;
    if (target === null) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((item) => item.isIntersecting)) {
          observer.disconnect();
          setMounted(true);
        }
      },
      { rootMargin: LAZY_MOUNT_ROOT_MARGIN },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [mounted]);

  // Fall back to the code block if the sandbox does not report `ready` within 5 s of mounting.
  useEffect(() => {
    if (!mounted || status !== "loading" || offlinePending) {
      return;
    }
    const timer = window.setTimeout(() => {
      setErrorMessage(`Plugin “${entry.name}” timed out while loading.`);
      setStatus("error");
    }, PLUGIN_READY_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [mounted, status, offlinePending, entry.name]);

  // Listen for validated messages from this fence's iframe only.
  useEffect(() => {
    if (!mounted || status === "error") {
      return;
    }
    const applyHeight = (rawHeight: number) => {
      const iframe = iframeRef.current;
      if (iframe === null) {
        return;
      }
      const clamped = clampPluginHeight(rawHeight);
      iframe.style.setProperty("height", `${clamped}px`);
    };

    const onMessage = (event: MessageEvent) => {
      const frameWin = iframeRef.current?.contentWindow;
      if (frameWin === null || frameWin === undefined || event.source !== frameWin) {
        return;
      }
      const message = parseSandboxMessage(event.data);
      if (message === null) {
        return;
      }
      if (message.type === "ready") {
        setStatus("ready");
        return;
      }
      if (message.type === "resize") {
        lastReportedHeightRef.current = message.height;
        applyHeight(message.height);
        return;
      }
      if (message.type === "propose") {
        if (
          !canRewrite ||
          !initializedRef.current ||
          message.rev !== revRef.current ||
          lastSentSourceRef.current !== latestSourceRef.current
        ) {
          return;
        }
        const currentRewrite = latestRewriteRef.current;
        if (currentRewrite === undefined) {
          return;
        }
        const nextBody = normalizeProposedBody(message.body, latestSourceRef.current);
        if (nextBody === latestSourceRef.current) {
          return;
        }
        currentRewrite(nextBody);
        return;
      }
      if (message.type === "error") {
        setErrorMessage(`Plugin “${entry.name}” failed: ${message.message}`);
        setStatus("error");
      }
    };

    const onWindowResize = () => {
      if (lastReportedHeightRef.current !== null) {
        applyHeight(lastReportedHeightRef.current);
      }
    };

    const onFrameError = () => {
      setErrorMessage(`Unable to load this ${entry.manifest.language} block.`);
      setStatus("error");
    };

    const iframe = iframeRef.current;
    iframe?.addEventListener("error", onFrameError);
    window.addEventListener("message", onMessage);
    window.addEventListener("resize", onWindowResize);
    return () => {
      iframe?.removeEventListener("error", onFrameError);
      window.removeEventListener("message", onMessage);
      window.removeEventListener("resize", onWindowResize);
    };
  }, [mounted, status, canRewrite, entry.name, entry.manifest.language]);

  // Forward fence source updates to an already-initialized sandbox.
  useEffect(() => {
    if (!mounted || status === "error" || !initializedRef.current) {
      return;
    }
    if (lastSentSourceRef.current === source) {
      return;
    }
    lastSentSourceRef.current = source;
    revRef.current += 1;
    postToSandbox(iframeRef.current, {
      v: PLUGIN_PROTOCOL_VERSION,
      type: "update",
      rev: revRef.current,
      source,
    });
  }, [mounted, status, source]);

  // Forward theme updates to an already-initialized sandbox.
  useEffect(() => {
    if (!mounted || status === "error" || !initializedRef.current) {
      return;
    }
    if (lastSentThemeRef.current !== null && pluginThemesEqual(lastSentThemeRef.current, theme)) {
      return;
    }
    lastSentThemeRef.current = theme;
    postToSandbox(iframeRef.current, {
      v: PLUGIN_PROTOCOL_VERSION,
      type: "theme",
      theme,
    });
  }, [mounted, status, theme]);

  const handleLoad = () => {
    if (status === "error") {
      return;
    }
    initializedRef.current = true;
    revRef.current = 0;
    lastSentSourceRef.current = latestSourceRef.current;
    lastSentThemeRef.current = latestThemeRef.current;
    postToSandbox(iframeRef.current, {
      v: PLUGIN_PROTOCOL_VERSION,
      type: "init",
      rev: 0,
      code: entry.code,
      source: latestSourceRef.current,
      theme: latestThemeRef.current,
    });
  };

  const handleError = () => {
    setErrorMessage(`Unable to load this ${entry.manifest.language} block.`);
    setStatus("error");
  };

  if (status === "error") {
    return (
      <div ref={containerRef} className="user-plugin-block">
        <FencePluginError
          message={errorMessage ?? `Unable to load this ${entry.manifest.language} block.`}
        />
        {fallback}
      </div>
    );
  }

  if (offlinePending) {
    return (
      <div ref={containerRef} className="user-plugin-block">
        <div role="note" className="user-plugin-offline-notice">
          {`Plugin ${entry.name} isn’t available offline.`}
        </div>
        {fallback}
      </div>
    );
  }

  return (
    <div ref={containerRef} className="user-plugin-block">
      {(!mounted || status !== "ready") && fallback}
      {mounted && (
        <iframe
          ref={iframeRef}
          src={PLUGIN_SANDBOX_PATH}
          sandbox="allow-scripts"
          title={`${entry.name} plugin`}
          hidden={status !== "ready"}
          className="user-plugin-frame"
          onLoad={handleLoad}
          onError={handleError}
        />
      )}
    </div>
  );
}

/** Notice shown above a code block whose matching user plugin has not been approved yet. */
export function UserPluginApprovalNotice({
  entry,
  codeBlock,
}: {
  entry: ValidPluginEntry;
  codeBlock: ReactNode;
}) {
  return (
    <div className="user-plugin-approval">
      <div role="note" className="user-plugin-approval-notice">
        <span>
          {entry.status === "changed"
            ? `Plugin ${entry.name} needs approval (updated).`
            : `Plugin ${entry.name} needs approval.`}
        </span>
        <button
          type="button"
          className="user-plugin-approval-button"
          onClick={(event) => {
            event.stopPropagation();
            requestOpenPluginSettings();
          }}
        >
          Open Plugins settings
        </button>
      </div>
      {codeBlock}
    </div>
  );
}

const MAX_CACHED_USER_FENCE_PLUGINS = 128;
const userFencePluginCache = new Map<
  string,
  { readonly entry: ValidPluginEntry; readonly plugin: FencePlugin }
>();

/**
 * Wraps an enabled catalog entry as a `FencePlugin` memoized by its content hash so catalog
 * emissions that keep the same plugin do not remount active iframes. Always restricts `surfaces`
 * to `["preview"]`.
 */
export function toUserFencePlugin(entry: ValidPluginEntry): FencePlugin {
  const cacheKey = `${entry.manifest.language}:${entry.hash}`;
  const cached = userFencePluginCache.get(cacheKey);
  if (
    cached !== undefined &&
    cached.entry.code === entry.code &&
    cached.entry.name === entry.name &&
    cached.entry.manifest.aliases.join("\0") === entry.manifest.aliases.join("\0") &&
    cached.entry.manifest.capabilities.join("\0") === entry.manifest.capabilities.join("\0")
  ) {
    return cached.plugin;
  }
  const BoundUserPluginBlock: ComponentType<FencePluginProps> = ({ source, fallback, rewrite }) => (
    <UserPluginBlock entry={entry} source={source} fallback={fallback} rewrite={rewrite} />
  );
  BoundUserPluginBlock.displayName = `UserPlugin(${entry.name})`;

  const plugin: FencePlugin = {
    key: cacheKey,
    language: entry.manifest.language,
    aliases: entry.manifest.aliases,
    surfaces: ["preview"],
    capabilities: entry.manifest.capabilities,
    renderer: loadedModule(BoundUserPluginBlock),
  };

  if (userFencePluginCache.size >= MAX_CACHED_USER_FENCE_PLUGINS) {
    const oldest = userFencePluginCache.keys().next().value;
    if (oldest !== undefined) {
      userFencePluginCache.delete(oldest);
    }
  }
  userFencePluginCache.set(cacheKey, { entry, plugin });
  return plugin;
}
