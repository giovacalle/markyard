import {
  type ComponentType,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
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
import { useSettings } from "../settings";
import {
  pluginsDisabledByQuery,
  requestOpenPluginSettings,
  useUserPluginCatalog,
} from "../userPlugins";
import { FencePluginError, type FencePlugin, type FencePluginProps } from "./fencePlugins";
import { PLUGIN_SANDBOX_PATH, PLUGIN_SANDBOX_SRC } from "./PluginSandboxWarmup";

export { PLUGIN_SANDBOX_PATH, PLUGIN_SANDBOX_SRC };
export const PLUGIN_READY_TIMEOUT_MS = 5_000;
const MAX_PLUGIN_VIEWPORT_RATIO = 0.8;
const LAZY_MOUNT_ROOT_MARGIN = "200px 0px";

type SandboxStatus = "loading" | "ready" | "offline" | "error";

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

function clearContainerHeight(el: HTMLElement | null): void {
  if (el === null) {
    return;
  }
  el.style.removeProperty("height");
  el.style.removeProperty("min-height");
  el.style.removeProperty("overflow");
  if (el.getAttribute("style") === "") {
    el.removeAttribute("style");
  }
}

export function UserPluginBlock({
  entry,
  source,
  fallback,
  rewrite,
  initialHeight,
  onContentChange,
}: {
  entry: ValidPluginEntry;
  source: string;
  fallback?: ReactNode;
  rewrite?: (nextSource: string) => boolean;
  initialHeight?: number;
  onContentChange?: () => void;
}) {
  const theme = usePluginTheme();
  const containerRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const canRewrite = entry.manifest.capabilities.includes("rewrite-own-fence");

  const [mounted, setMounted] = useState(() => typeof IntersectionObserver !== "function");
  const [status, setStatus] = useState<SandboxStatus>("loading");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const initializedRef = useRef(false);
  const revRef = useRef(0);
  const initialHeightRef = useRef(initialHeight);
  const latestSourceRef = useRef(source);
  const latestThemeRef = useRef(theme);
  const latestRewriteRef = useRef(rewrite);
  const latestOnContentChangeRef = useRef(onContentChange);
  const lastSentSourceRef = useRef<string | null>(null);
  const lastSentThemeRef = useRef<PluginTheme | null>(null);
  const lastReportedHeightRef = useRef<number | null>(null);

  latestSourceRef.current = source;
  latestThemeRef.current = theme;
  latestRewriteRef.current = rewrite;
  latestOnContentChangeRef.current = onContentChange;

  useLayoutEffect(() => {
    if (status === "error" || status === "offline") {
      clearContainerHeight(containerRef.current);
      latestOnContentChangeRef.current?.();
      return;
    }
    if (status === "ready" && lastReportedHeightRef.current !== null) {
      clearContainerHeight(containerRef.current);
      latestOnContentChangeRef.current?.();
      return;
    }
    if (
      status === "loading" &&
      lastReportedHeightRef.current === null &&
      initialHeightRef.current !== undefined &&
      initialHeightRef.current > 0
    ) {
      const clamped = clampPluginHeight(initialHeightRef.current);
      const container = containerRef.current;
      if (container !== null) {
        container.style.setProperty("height", `${clamped}px`);
        container.style.setProperty("overflow", "hidden");
      }
      const iframe = iframeRef.current;
      if (iframe !== null) {
        iframe.style.setProperty("height", `${clamped}px`);
      }
    }
  }, [mounted, status, attempt]);

  const failOrOffline = useCallback((message: string) => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setStatus("offline");
      return;
    }
    setErrorMessage(message);
    setStatus("error");
  }, []);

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
  // Offline, show the offline notice instead of an alert so a cached sandbox gets a chance to load
  // while a cache miss stays quiet.
  useEffect(() => {
    if (!mounted || status !== "loading") {
      return;
    }
    const timer = window.setTimeout(() => {
      failOrOffline(`Plugin “${entry.name}” timed out while loading.`);
    }, PLUGIN_READY_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [mounted, status, attempt, entry.name, failOrOffline]);

  // After an offline miss, retry mounting the iframe once when the browser comes back online.
  // Triggered strictly by the `online` event (never state conjunction) so a stale online flag
  // cannot cause a retry loop.
  useEffect(() => {
    if (status !== "offline") {
      return;
    }
    const onOnline = () => {
      initializedRef.current = false;
      revRef.current = 0;
      lastSentSourceRef.current = null;
      lastSentThemeRef.current = null;
      lastReportedHeightRef.current = null;
      setAttempt((prev) => prev + 1);
      setStatus("loading");
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [status]);

  // Listen for validated messages from this fence's iframe only.
  useEffect(() => {
    if (!mounted || status === "error" || status === "offline") {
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
        if (status === "ready") {
          clearContainerHeight(containerRef.current);
          latestOnContentChangeRef.current?.();
        } else {
          if (lastReportedHeightRef.current === null) {
            const cached = initialHeightRef.current;
            if (cached !== undefined && cached > 0) {
              applyHeight(cached);
            } else {
              const fallbackHeight = containerRef.current?.getBoundingClientRect().height ?? 0;
              if (fallbackHeight > 0) {
                containerRef.current?.style.setProperty("min-height", `${fallbackHeight}px`);
              }
            }
          }
          setStatus("ready");
        }
        return;
      }
      if (message.type === "resize") {
        lastReportedHeightRef.current = message.height;
        applyHeight(message.height);
        if (status === "ready") {
          clearContainerHeight(containerRef.current);
          latestOnContentChangeRef.current?.();
        }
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
      failOrOffline(`Unable to load this ${entry.manifest.language} block.`);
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
  }, [mounted, status, attempt, canRewrite, entry.name, entry.manifest.language, failOrOffline]);

  // Forward fence source updates to an already-initialized sandbox.
  useEffect(() => {
    if (!mounted || status === "error" || status === "offline" || !initializedRef.current) {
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
    if (!mounted || status === "error" || status === "offline" || !initializedRef.current) {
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
    if (status === "error" || status === "offline") {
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
    failOrOffline(`Unable to load this ${entry.manifest.language} block.`);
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

  if (status === "offline") {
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
          key={attempt}
          ref={iframeRef}
          src={PLUGIN_SANDBOX_SRC}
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
  source,
  onContentChange,
}: {
  entry: ValidPluginEntry;
  codeBlock: ReactNode;
  source?: string;
  onContentChange?: () => void;
}) {
  useLayoutEffect(() => {
    onContentChange?.();
  }, [entry.id, entry.status, source, onContentChange]);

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
 * emissions that keep the same plugin do not remount active iframes. Approved user plugins render
 * on both `preview` and `live-preview` surfaces regardless of their manifest `surfaces` field.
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
  const BoundUserPluginBlock: ComponentType<FencePluginProps> = ({
    source,
    fallback,
    rewrite,
    initialHeight,
    onContentChange,
  }) => (
    <UserPluginBlock
      entry={entry}
      source={source}
      fallback={fallback}
      rewrite={rewrite}
      initialHeight={initialHeight}
      onContentChange={onContentChange}
    />
  );
  BoundUserPluginBlock.displayName = `UserPlugin(${entry.name})`;

  const plugin: FencePlugin = {
    key: cacheKey,
    language: entry.manifest.language,
    aliases: entry.manifest.aliases,
    surfaces: ["preview", "live-preview"],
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

export interface UserFencePluginsValue {
  readonly enabledPlugins: readonly FencePlugin[];
  readonly unapprovedByLanguage: ReadonlyMap<string, ValidPluginEntry>;
}

const EMPTY_USER_FENCE_PLUGINS: UserFencePluginsValue = {
  enabledPlugins: [],
  unapprovedByLanguage: new Map(),
};

/**
 * Resolves the active user fence plugins and unapproved-language notices from the synced catalog
 * and user-plugin recovery switches (`settings.userPlugins` and `?noplugins=1`).
 */
export function useUserFencePlugins(): UserFencePluginsValue {
  const settings = useSettings();
  const pluginCatalog = useUserPluginCatalog();
  const userPluginsActive = settings.userPlugins && !pluginsDisabledByQuery();
  return useMemo<UserFencePluginsValue>(() => {
    if (!userPluginsActive || pluginCatalog.entries.length === 0) {
      return EMPTY_USER_FENCE_PLUGINS;
    }
    const enabledPlugins: FencePlugin[] = [];
    const conflictedLanguages = new Set<string>();
    for (const entry of pluginCatalog.entries) {
      if (entry.status === "enabled") {
        enabledPlugins.push(toUserFencePlugin(entry));
      } else if (entry.status === "conflict") {
        conflictedLanguages.add(entry.manifest.language);
        for (const alias of entry.manifest.aliases) {
          conflictedLanguages.add(alias);
        }
      }
    }
    const unapprovedByLanguage = new Map<string, ValidPluginEntry>();
    for (const entry of pluginCatalog.entries) {
      if (entry.status !== "needs-approval" && entry.status !== "changed") {
        continue;
      }
      for (const name of [entry.manifest.language, ...entry.manifest.aliases]) {
        if (!conflictedLanguages.has(name) && !unapprovedByLanguage.has(name)) {
          unapprovedByLanguage.set(name, entry);
        }
      }
    }
    return { enabledPlugins, unapprovedByLanguage };
  }, [userPluginsActive, pluginCatalog.entries]);
}
