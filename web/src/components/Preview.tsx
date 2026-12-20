import {
  type ComponentPropsWithoutRef,
  type ComponentType,
  createContext,
  type ReactNode,
  type SVGProps,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Markdown, { type Components } from "react-markdown";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import type { VaultIndex } from "../api";
import {
  type ImageResolver,
  resolveAttachmentRef,
  unresolvedReasonLabel,
} from "../attachmentResolver";
import { normalizeFrontmatterFence } from "../frontmatter";
import { isExternalHref, safeImageSrc } from "../safeUrl";
import { CALLOUT_LABELS, type CalloutType, remarkCallouts } from "../remarkCallouts";
import { remarkWikilinks } from "../remarkWikilinks";
import { toggleTaskAt } from "../taskToggle";
import {
  AlertTriangleIcon,
  CheckIcon,
  CopyIcon,
  InfoIcon,
  LightbulbIcon,
  MessageAlertIcon,
  OctagonAlertIcon,
} from "./icons";
import { BareUrlBookmark } from "./LinkPreview";
import { MarkdownLink, WikilinkElement } from "./MarkdownLinks";
import { fenceBodyRange, type FenceSnapshot, spliceFence } from "../fenceRewrite";
import { lazyModule, useLazyModule } from "../lazyModule";
import type { ValidPluginEntry } from "../pluginCatalog";
import { useSettings } from "../settings";
import { pluginsDisabledByQuery, useUserPluginCatalog } from "../userPlugins";
import {
  type FencePlugin,
  FencePluginError,
  type FencePluginProps,
  fencePluginLanguages,
  hasFenceWithCapability,
  PreviewNoteContext,
  resolveFencePlugin,
} from "./fencePlugins";
import { QueryVaultDocumentsProvider } from "./QueryBlock";
import { toUserFencePlugin, UserPluginApprovalNotice } from "./UserPluginBlock";

type PluginList = NonNullable<ComponentPropsWithoutRef<typeof Markdown>["remarkPlugins"]>;

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  position?: { start: { offset?: number }; end?: { offset?: number } };
  children?: HastNode[];
  data?: { fenceOrdinal?: number };
}

const MATH = lazyModule(() => import("../mathPlugins"));
const HIGHLIGHT = lazyModule(() => import("../highlightPlugin"));

const FENCE = /^[ \t]{0,3}(`{3,}|~{3,})/;

function stripCode(text: string): string {
  const kept: string[] = [];
  let fence: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const marker = FENCE.exec(line)?.[1];
    if (fence === null && marker !== undefined) {
      fence = marker;
    } else if (fence !== null && marker?.[0] === fence[0] && marker.length >= fence.length) {
      fence = null;
    } else if (fence === null) {
      kept.push(line.replace(/`+[^`]*`+/g, ""));
    }
  }
  return kept.join("\n");
}

function hasFence(text: string): boolean {
  return /^[ \t]{0,3}(`{3,}|~{3,})/m.test(text);
}

// The info string of a fence, also indented, blockquoted or list-nested.
const FENCE_INFO = /^[ \t]*(?:>[ \t]*|(?:[-*+]|\d+[.)])[ \t]+)*(?:`{3,}|~{3,})[ \t]*([^\s`]+)/gm;

/**
 * Starts importing the lazy renderer of each plugin fence in `text`, so its chunk is on its way
 * while the note is parsed instead of after its code blocks are on screen. `load()` is cached.
 */
function prefetchFenceRenderers(text: string) {
  for (const [, language] of text.matchAll(FENCE_INFO)) {
    const renderer = resolveFencePlugin(language, "preview")?.renderer;
    if (renderer?.loaded === null) renderer.load().catch(() => undefined);
  }
}

function hasMath(text: string): boolean {
  return /\$\$[\s\S]*?\$\$|\$[^\s$](?:[^$\n]*[^\s$])?\$/.test(stripCode(text));
}

function hastText(node: HastNode, skipLists = false): string {
  if (node.type === "text") return node.value ?? "";
  if (skipLists && (node.tagName === "ul" || node.tagName === "ol")) return "";
  return (node.children ?? []).map((child) => hastText(child, skipLists)).join("");
}

const TaskItemContext = createContext<{ label: string; offset?: number } | undefined>(undefined);

function TaskInput({
  node: _node,
  ...props
}: ComponentPropsWithoutRef<"input"> & { node?: unknown }) {
  const task = useContext(TaskItemContext);
  const { text, onRewriteNote } = useContext(PreviewNoteContext);
  if (props.type !== "checkbox") {
    return <input {...props} />;
  }
  const offset = task?.offset;
  const interactive = onRewriteNote !== undefined && offset !== undefined;
  return (
    <input
      {...props}
      aria-label={task?.label ?? "Task item"}
      disabled={!interactive}
      onClick={(event) => event.stopPropagation()}
      onChange={() => {
        // micromark drops a leading BOM, so its offsets are one short of the raw text.
        const bom = text.startsWith("\uFEFF") ? 1 : 0;
        const next = interactive ? toggleTaskAt(text, offset + bom) : null;
        if (next !== null) {
          onRewriteNote?.(next);
        }
      }}
    />
  );
}

export { safeImageSrc };

/**
 * The URL of a paragraph holding nothing but one bare, autolinked `http(s)://` URL (pasted on its
 * own line), or `null`. Labeled links such as `[Example](https://example.com)` do not count.
 */
export function bareUrlOf(paragraph: HastNode | undefined): string | null {
  const children = (paragraph?.children ?? []).filter(
    (child) => !(child.type === "text" && (child.value ?? "").trim() === ""),
  );
  const link = children[0];
  if (children.length !== 1 || link.type !== "element" || link.tagName !== "a") {
    return null;
  }
  const href = link.properties?.href;
  if (typeof href !== "string" || !isExternalHref(href)) {
    return null;
  }
  const label = hastText(link).trim();
  return label === href || `${label}/` === href || label === `${href}/` ? href : null;
}

const EMPTY_VAULT_INDEX: VaultIndex = {
  rootId: "",
  folders: [],
  files: [],
  images: [],
  truncated: false,
};

const defaultResolveImage: ImageResolver = (ref) =>
  resolveAttachmentRef({
    ref,
    noteDir: null,
    index: EMPTY_VAULT_INDEX,
    attachmentsFolder: "",
  });

const PreviewImageResolverContext = createContext<ImageResolver>(defaultResolveImage);

function ImageFallback({ title, text }: { title?: string; text: string }) {
  return (
    <span role="img" aria-label={text} title={title} className="markdown-image-fallback">
      {text}
    </span>
  );
}

function parsePositiveWidth(width: string | number | undefined): number | undefined {
  if (typeof width === "number") {
    return Number.isInteger(width) && width > 0 ? width : undefined;
  }
  if (typeof width === "string" && /^[1-9]\d*$/.test(width)) {
    return Number(width);
  }
  return undefined;
}

function MarkdownImage({
  src,
  alt,
  title,
  width,
}: {
  src?: unknown;
  alt?: string;
  title?: string;
  width?: string | number;
}) {
  const resolveImage = useContext(PreviewImageResolverContext);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const label = alt ?? "";
  const raw = typeof src === "string" ? src.trim() : "";
  if (raw.length === 0) {
    return <ImageFallback title={title} text={label || "image"} />;
  }
  const resolution = resolveImage(raw);
  if (resolution.status === "pending") {
    return <ImageFallback title={title} text={label || "Loading image…"} />;
  }
  if (resolution.status === "unresolved") {
    const reason = unresolvedReasonLabel(resolution.reason);
    return <ImageFallback title={title} text={label ? `${reason}: ${label}` : reason} />;
  }
  const safe = resolution.status === "resolved" ? safeImageSrc(resolution.src) : null;
  if (safe === null || failedSrc === safe) {
    const reason = safe !== null ? "Image unavailable: " : "Image blocked: ";
    return <ImageFallback title={title} text={`${reason}${label || "image"}`} />;
  }
  const imageWidth = parsePositiveWidth(width);
  return (
    <img
      src={safe}
      alt={label}
      title={title}
      width={imageWidth}
      loading="lazy"
      decoding="async"
      onError={() => setFailedSrc(safe)}
      className="markdown-image h-auto max-w-full rounded-lg border border-neutral-200 dark:border-neutral-800"
    />
  );
}

const CALLOUT_ICONS: Record<CalloutType, ComponentType<SVGProps<SVGSVGElement>>> = {
  note: InfoIcon,
  tip: LightbulbIcon,
  important: MessageAlertIcon,
  warning: AlertTriangleIcon,
  caution: OctagonAlertIcon,
};

function Callout({
  type,
  title,
  className,
  children,
}: {
  type: CalloutType;
  title: string;
  className?: string;
  children: ReactNode;
}) {
  const Icon = CALLOUT_ICONS[type];
  return (
    <div role="note" aria-label={title} className={className}>
      <p className="callout-title">
        <Icon className="size-4 shrink-0" />
        <span>{title}</span>
      </p>
      {children}
    </div>
  );
}

function CodeBlock({
  language,
  code,
  children,
}: {
  language?: string;
  code: string;
  children: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1_500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  return (
    <figure aria-label={language ? `${language} code` : "Code"} className="code-block">
      <figcaption className="code-block-header">
        <span className="code-block-language">{language ?? ""}</span>
        <button
          type="button"
          aria-label={copied ? "Copied" : "Copy code"}
          className="code-block-copy"
          onClick={(event) => {
            event.stopPropagation();
            void navigator.clipboard?.writeText(code).then(
              () => setCopied(true),
              () => undefined,
            );
          }}
        >
          {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </figcaption>
      {children}
    </figure>
  );
}

/**
 * Renders one fence through its plugin. The plain code block shows while the renderer loads, and
 * with an alert if it fails to load. A `rewrite-own-fence` plugin gets `rewrite` only when the note
 * is editable and the fence can be spliced byte-exactly; the host applies each proposal.
 */
function FenceHost({
  plugin,
  node,
  raw,
  codeBlock,
}: {
  plugin: FencePlugin;
  node: HastNode | undefined;
  raw: string;
  codeBlock: ReactNode;
}) {
  const { text, onRewriteNote, latest } = useContext(PreviewNoteContext);
  const [Renderer, setRenderer] = useState(() => plugin.renderer.loaded);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (Renderer !== null) return;
    let active = true;
    plugin.renderer.load().then(
      (loaded) => active && setRenderer(() => loaded),
      () => active && setFailed(true),
    );
    return () => {
      active = false;
    };
  }, [plugin, Renderer]);

  if (Renderer === null) {
    return (
      <>
        {failed && <FencePluginError message={`Unable to load this ${plugin.language} block.`} />}
        {codeBlock}
      </>
    );
  }
  const props: FencePluginProps = {
    source: raw,
    ordinal: node?.data?.fenceOrdinal ?? 1,
    fallback: codeBlock,
  };
  const start = node?.position?.start.offset;
  const end = node?.position?.end?.offset;
  if (
    plugin.capabilities.includes("rewrite-own-fence") &&
    onRewriteNote !== undefined &&
    start !== undefined &&
    end !== undefined
  ) {
    // micromark drops a leading BOM, so its offsets are one short of the raw text.
    const bom = text.startsWith("\uFEFF") ? 1 : 0;
    const fence: FenceSnapshot = {
      start: start + bom,
      end: end + bom,
      text: text.slice(start + bom, end + bom),
    };
    const body = fenceBodyRange(text, fence.start, fence.end);
    if (body !== null) {
      props.source = text.slice(body.start, body.end);
      props.rewrite = (nextSource) => {
        const next = spliceFence(latest.text, fence, nextSource);
        if (next === null) return false;
        latest.text = next;
        onRewriteNote(next);
        return true;
      };
    }
  }
  return <Renderer {...props} />;
}

function codeLanguage(code: HastNode): string | undefined {
  const className = code.properties?.className;
  const classes = Array.isArray(className) ? className : [];
  const language = classes.find(
    (name): name is string => typeof name === "string" && name.startsWith("language-"),
  );
  return language?.slice("language-".length);
}

/** Numbers each plugin's fences in document order (`data.fenceOrdinal` on their `pre`). */
function rehypeFenceOrdinals(enabledUserPlugins: readonly FencePlugin[] = []) {
  return (tree: HastNode) => {
    const counts = new Map<string, number>();
    const visit = (node: HastNode) => {
      const code =
        node.tagName === "pre"
          ? node.children?.find((child) => child.tagName === "code")
          : undefined;
      const lang = code ? codeLanguage(code) : undefined;
      const plugin =
        lang !== undefined
          ? (resolveFencePlugin(lang, "preview") ??
            (enabledUserPlugins.length > 0
              ? resolveFencePlugin(lang, "preview", enabledUserPlugins)
              : undefined))
          : undefined;
      if (plugin) {
        const ordinal = (counts.get(plugin.language) ?? 0) + 1;
        counts.set(plugin.language, ordinal);
        node.data = { ...node.data, fenceOrdinal: ordinal };
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}

interface PreviewUserPluginsValue {
  readonly enabledPlugins: readonly FencePlugin[];
  readonly unapprovedByLanguage: ReadonlyMap<string, ValidPluginEntry>;
}

const EMPTY_USER_PLUGINS: PreviewUserPluginsValue = {
  enabledPlugins: [],
  unapprovedByLanguage: new Map(),
};

const PreviewUserPluginsContext = createContext<PreviewUserPluginsValue>(EMPTY_USER_PLUGINS);

function PreviewPre({
  node,
  children,
  ...props
}: ComponentPropsWithoutRef<"pre"> & { node?: unknown }) {
  const { enabledPlugins, unapprovedByLanguage } = useContext(PreviewUserPluginsContext);
  const code = (node as HastNode | undefined)?.children?.find(
    (child) => child.type === "element" && child.tagName === "code",
  );
  if (code === undefined) {
    return <pre {...props}>{children}</pre>;
  }
  const language = codeLanguage(code);
  const raw = hastText(code).replace(/\r?\n$/, "");
  const codeBlock = (
    <CodeBlock language={language} code={raw}>
      <pre {...props}>{children}</pre>
    </CodeBlock>
  );
  const plugin =
    resolveFencePlugin(language, "preview") ??
    (enabledPlugins.length > 0
      ? resolveFencePlugin(language, "preview", enabledPlugins)
      : undefined);
  if (plugin !== undefined) {
    return (
      <FenceHost
        key={plugin.key ?? plugin.language}
        plugin={plugin}
        node={node as HastNode | undefined}
        raw={raw}
        codeBlock={codeBlock}
      />
    );
  }
  const unapproved =
    language !== undefined ? unapprovedByLanguage.get(language.toLowerCase()) : undefined;
  if (unapproved !== undefined) {
    return <UserPluginApprovalNotice entry={unapproved} codeBlock={codeBlock} />;
  }
  return codeBlock;
}

const MARKDOWN_COMPONENTS = {
  wikilink: WikilinkElement,
  h1: ({ node: _node, ...props }) => <h3 {...props} />,
  h2: ({ node: _node, ...props }) => <h4 {...props} />,
  h3: ({ node: _node, ...props }) => <h5 {...props} />,
  h4: ({ node: _node, ...props }) => <h6 {...props} />,
  h5: ({ node: _node, ...props }) => <h6 {...props} />,
  h6: ({ node: _node, ...props }) => <h6 {...props} />,
  li: ({ node, className, children, ...props }) => {
    const isTask =
      typeof className === "string" && className.split(/\s+/).includes("task-list-item");
    const hast = node as HastNode | undefined;
    const task = isTask
      ? {
          label: (hast ? hastText(hast, true).trim() : "") || "Task item",
          offset: hast?.position?.start.offset,
        }
      : undefined;
    return (
      <TaskItemContext.Provider value={task}>
        <li className={className} {...props}>
          {children}
        </li>
      </TaskItemContext.Provider>
    );
  },
  input: TaskInput,
  a: MarkdownLink,
  p: ({ node, children, ...props }) => {
    const url = bareUrlOf(node as HastNode | undefined);
    const paragraph = <p {...props}>{children}</p>;
    return url === null ? paragraph : <BareUrlBookmark url={url}>{paragraph}</BareUrlBookmark>;
  },
  img: ({ node: _node, src, alt, title, width }) => (
    <MarkdownImage src={src} alt={alt} title={title} width={width} />
  ),
  div: ({ node: _node, children, ...props }) => {
    const type = (props as Record<string, unknown>)["data-callout"];
    const title = (props as Record<string, unknown>)["data-callout-title"];
    if (typeof type === "string" && Object.hasOwn(CALLOUT_LABELS, type)) {
      return (
        <Callout type={type as CalloutType} title={String(title)} className={props.className}>
          {children}
        </Callout>
      );
    }
    return <div {...props}>{children}</div>;
  },
  pre: PreviewPre,
} as Components;

const HIGHLIGHT_OPTIONS = {
  detect: false,
  plainText: ["math", "text", "txt", ...fencePluginLanguages()],
};

export function Preview({
  text,
  onRewriteNote,
  resolveImage = defaultResolveImage,
}: {
  text: string;
  /**
   * Receives the whole rewritten note (a task checkbox flipped, or a plugin's fence rewritten);
   * omit to keep the note read-only.
   */
  onRewriteNote?: (nextText: string) => void;
  /** Resolves relative or legacy image references for this note. */
  resolveImage?: ImageResolver;
}) {
  const settings = useSettings();
  const pluginCatalog = useUserPluginCatalog();
  const userPluginsActive = settings.userPlugins && !pluginsDisabledByQuery();
  const userPluginsContext = useMemo<PreviewUserPluginsValue>(() => {
    if (!userPluginsActive || pluginCatalog.entries.length === 0) {
      return EMPTY_USER_PLUGINS;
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

  const markdown = useMemo(() => normalizeFrontmatterFence(text), [text]);
  // Render-time on purpose: an effect would run only after the parse and the code blocks' commit.
  useMemo(() => prefetchFenceRenderers(markdown), [markdown]);
  const math = useLazyModule(
    useMemo(() => hasMath(markdown), [markdown]),
    MATH,
  );
  const highlight = useLazyModule(hasFence(markdown), HIGHLIGHT);
  // One box per Preview: every rewrite, including one from an earlier render's closure (a drag
  // started before a remote edit), is checked against the current note. It takes each new `text`
  // before any event can fire, and a re-render with the same text keeps an accepted rewrite.
  const latest = useRef({ text }).current;
  useLayoutEffect(() => {
    latest.text = text;
  }, [latest, text]);
  const context = useMemo(() => ({ text, onRewriteNote, latest }), [text, onRewriteNote, latest]);

  const remarkPlugins = useMemo<PluginList>(
    () => [
      remarkFrontmatter,
      remarkGfm,
      ...(math ? [math.remarkMath] : []),
      remarkCallouts,
      remarkWikilinks,
    ],
    [math],
  );
  const rehypePlugins = useMemo<PluginList>(
    () =>
      [
        () => rehypeFenceOrdinals(userPluginsContext.enabledPlugins),
        ...(math ? [math.rehypeKatex] : []),
        ...(highlight ? [[highlight.rehypeHighlight, HIGHLIGHT_OPTIONS] as const] : []),
      ] as PluginList,
    [math, highlight, userPluginsContext.enabledPlugins],
  );

  const hasQueries = useMemo(() => hasFenceWithCapability(markdown, "vault-read"), [markdown]);
  const rendered = (
    <div className="markdown-preview">
      <Markdown
        components={MARKDOWN_COMPONENTS}
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        skipHtml
      >
        {markdown}
      </Markdown>
    </div>
  );

  return (
    <PreviewImageResolverContext.Provider value={resolveImage}>
      <PreviewNoteContext.Provider value={context}>
        <PreviewUserPluginsContext.Provider value={userPluginsContext}>
          {hasQueries ? (
            <QueryVaultDocumentsProvider>{rendered}</QueryVaultDocumentsProvider>
          ) : (
            rendered
          )}
        </PreviewUserPluginsContext.Provider>
      </PreviewNoteContext.Provider>
    </PreviewImageResolverContext.Provider>
  );
}
