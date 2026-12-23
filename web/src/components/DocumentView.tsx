import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createToaster, Toast, ToastRegion, ToastTitle } from "@ui-sdk/react/toast";
import {
  lazy,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ApiError,
  fetchContent,
  isConflict,
  isNameExists,
  isNotFound,
  describeError,
  isRateLimited,
  isTooLarge,
  isUnauthenticated,
  NotUtf8Error,
  type DriveNode,
  type Revision,
} from "../api";
import { hasUploadPlaceholder } from "../attachmentResolver";
import { collectKnownTags } from "../attachmentTags";
import { useBackend, useCapabilities, usesDriveWording } from "../capabilities";
import { normalizeFileName, stripMarkdownExtension } from "../fileName";
import {
  joinFrontmatter,
  parseFrontmatter,
  parseFrontmatterEditable,
  splitFrontmatter,
} from "../frontmatter";
import {
  CACHE_STALE_TIMESTAMP,
  deleteCachedRemoteFile,
  ownPendingVersion,
  readCachedFile,
  readSyncedFile,
  remapItemIdInDb,
  renameCachedChild,
  updateCachedVaultIndex,
  writeCachedFile,
  writeCachedRemoteFile,
} from "../localCache";
import { isLocalId } from "../localIds";
import { remapLockedNote, setNoteLocked, useNoteLocked } from "../lockedNotes";
import { registerOpenDocument, remapOpenFileId } from "../openDocument";
import { useOtherTabEdit } from "../useOtherTabEdit";
import { useVaultDocuments } from "../useVaultDocuments";
import { useOptionalOpsQueue, usePendingOps } from "../opsQueue";
import { useExternalChange, useOptionalDriveChanges } from "../driveChanges";
import {
  NotStoredError,
  isPermanentSyncError,
  useFileDiscardVersion,
  useFileSyncState,
  useSyncQueue,
} from "../syncQueue";
import {
  remapNodeId,
  remappedInIndex,
  renameChild,
  useNodeFolderPath,
  useNodeName,
} from "../treeCache";
import { useAttachmentRefs } from "../useAttachmentRefs";
import { remapRecentFile, type HeadingItem } from "../commandSearch";
import { setViewPref, toggleViewPref, useViewPrefs } from "../viewPrefs";
import { DescriptionTooltip, IconTooltip } from "./IconTooltip";
import type { EditorHandle } from "./Editor";
import { HistoryIcon, LockIcon, PanelRightIcon } from "./icons";
import { InfoDrawer } from "./InfoDrawer";
import { PropertiesBar } from "./PropertiesBar";
import { PropertiesEditor } from "./PropertiesEditor";
import { RetryScope, type OnRetry } from "./RetryScope";
import { formatRevisionDate, VersionHistoryDialog } from "./VersionHistoryDialog";

export const AUTOSAVE_DELAY_MS = 1_500;

const NOOP = () => {};
/** How long the "Updated from Drive" and "Restored revision" toasts stay up. */
const UPDATED_TOAST_MS = 4_000;
const UPDATED_TOAST_ID = "updated-from-drive";
const RESTORED_TOAST_ID = "restored-revision";
/** Top center, below the note header, where the inline notice used to sit. */
const TOAST_REGION_CLASS = "top-16 flex flex-col items-center px-4";
/** The pill look of the former inline notices, lifted off the page by a ring and a shadow. */
const TOAST_CLASS =
  "mb-2 w-fit rounded-full bg-neutral-100 px-3 py-1 text-center text-xs font-medium text-neutral-600 shadow-sm ring-1 ring-neutral-200 transition-opacity duration-150 select-none data-ending-style:opacity-0 data-starting-style:opacity-0 dark:bg-neutral-800 dark:text-neutral-300 dark:ring-neutral-700";
function reloadConfirm(drive: boolean): string {
  return drive
    ? "Discard your changes and load the version on Drive?"
    : "Discard your changes and load the stored version?";
}

export interface DocumentHandle {
  getText: () => string;
  startRename: () => void;
  jumpToHeading: (heading: { line: number; index: number }) => void;
  openVersionHistory: () => void;
}

function EditorLoadFailed() {
  return (
    <p className="text-red-600" role="alert">
      Unable to load the editor. Reload the page and try again.
    </p>
  );
}

type EditorComponent = typeof import("./Editor").Editor;
type EditorProps = Parameters<EditorComponent>[0];

let editorImport: Promise<EditorComponent> | null = null;
let loadedEditor: EditorComponent | null = null;

/**
 * Fetches and evaluates the CodeMirror chunk ahead of the first note open. Safe to call
 * repeatedly; a failed load is forgotten so the next call tries again.
 */
export function preloadEditor(): Promise<EditorComponent> {
  editorImport ??= import("./Editor").then(
    (m) => {
      loadedEditor = m.Editor;
      return m.Editor;
    },
    (error: unknown) => {
      editorImport = null;
      throw error;
    },
  );
  return editorImport;
}

const LazyEditor = lazy(() =>
  preloadEditor()
    .then((Editor) => ({ default: Editor }))
    .catch(() => ({ default: EditorLoadFailed })),
);

/** Renders the editor without a Suspense round-trip once its chunk is already loaded. */
function EditorSlot(props: EditorProps) {
  // Pinned at mount: swapping component types later would remount CodeMirror mid-edit.
  const [Loaded] = useState(() => loadedEditor);
  if (Loaded !== null) {
    return <Loaded {...props} />;
  }
  return (
    <Suspense
      fallback={
        <p className="text-sm text-neutral-500 dark:text-neutral-400" role="status">
          Loading editor…
        </p>
      }
    >
      <LazyEditor {...props} />
    </Suspense>
  );
}

function MergeLoadFailed() {
  return (
    <p className="text-red-600" role="alert">
      Unable to load the merge view. Reload the page and try again.
    </p>
  );
}

const ConflictMerge = lazy(() =>
  import("./ConflictMerge")
    .then((m) => ({ default: m.ConflictMerge }))
    .catch(() => ({ default: MergeLoadFailed })),
);

function renameErrorMessage(error: unknown, drive: boolean): string {
  if (isNameExists(error)) {
    return "A file with this name already exists in this folder.";
  }
  if (isUnauthenticated(error)) {
    return "Your session has ended. Sign in again.";
  }
  if (isRateLimited(error)) {
    return drive
      ? "Google Drive is busy. Try again shortly."
      : "Storage is busy. Try again shortly.";
  }
  if (isNotFound(error)) {
    return "This note could not be found.";
  }
  if (error instanceof ApiError && error.message.length > 0) {
    return error.message;
  }
  return "Unable to rename the note. Try again.";
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  return (
    target.closest(
      'button, a, input, textarea, select, summary, details, [data-slot="collapsible"], [data-properties-editor], [role="toolbar"], [role="alert"], [role="dialog"]',
    ) !== null
  );
}

function clickedInsideEditorContent(event: MouseEvent<HTMLDivElement>): boolean {
  const path = event.nativeEvent.composedPath?.() ?? [];
  for (const node of path) {
    if (node instanceof Element && node.classList.contains("cm-content")) {
      return true;
    }
  }
  return false;
}

export function DocumentView({
  fileId,
  sessionKey,
  fallbackName,
  fallbackPath,
  autoFocusEditor = false,
  initialCursor,
  offline = false,
  offlineMessage,
  leadingControl,
  trailingControl,
  documentRef,
  onDirtyChange = NOOP,
  onFileRenamed,
  onNotFound,
  onTagClick,
  onRevealInTree,
}: {
  fileId: string;
  /** Stable key kept across `local:` → real Drive ID remap so CodeMirror never unmounts. */
  sessionKey?: string;
  fallbackName?: string;
  fallbackPath?: readonly string[];
  /** Focuses the editor once it mounts (a newly created note); an opened note never grabs focus. */
  autoFocusEditor?: boolean;
  /** Optional initial caret offset in the full note text (e.g. from a template's `{{cursor}}`). */
  initialCursor?: number;
  offline?: boolean;
  offlineMessage?: string;
  leadingControl?: ReactNode;
  trailingControl?: ReactNode;
  documentRef?: RefObject<DocumentHandle | null>;
  onDirtyChange?: (dirty: boolean) => void;
  onFileRenamed?: (node: DriveNode, previousName?: string) => void;
  /** Drive answered 404 for this note's content. */
  onNotFound?: (fileId: string) => void;
  onTagClick?: (tag: string) => void;
  /** Expands the file tree down to this note and scrolls it into view. */
  onRevealInTree?: () => void;
}) {
  return (
    <RetryScope className="flex min-h-0 flex-1 flex-col">
      {(onRetry) => (
        <DocumentContent
          fileId={fileId}
          sessionKey={sessionKey}
          fallbackName={fallbackName}
          fallbackPath={fallbackPath}
          autoFocusEditor={autoFocusEditor}
          initialCursor={initialCursor}
          offline={offline}
          offlineMessage={offlineMessage}
          leadingControl={leadingControl}
          trailingControl={trailingControl}
          documentRef={documentRef}
          onDirtyChange={onDirtyChange}
          onFileRenamed={onFileRenamed}
          onNotFound={onNotFound}
          onTagClick={onTagClick}
          onRevealInTree={onRevealInTree}
          onRetry={onRetry}
        />
      )}
    </RetryScope>
  );
}

function DocumentContent({
  fileId,
  sessionKey,
  fallbackName,
  fallbackPath,
  autoFocusEditor,
  initialCursor,
  offline,
  offlineMessage,
  leadingControl,
  trailingControl,
  documentRef,
  onDirtyChange,
  onFileRenamed,
  onNotFound,
  onTagClick,
  onRevealInTree,
  onRetry,
}: {
  fileId: string;
  sessionKey?: string;
  fallbackName?: string;
  fallbackPath?: readonly string[];
  autoFocusEditor: boolean;
  initialCursor?: number;
  offline: boolean;
  offlineMessage?: string;
  leadingControl?: ReactNode;
  trailingControl?: ReactNode;
  documentRef?: RefObject<DocumentHandle | null>;
  onDirtyChange: (dirty: boolean) => void;
  onFileRenamed?: (node: DriveNode, previousName?: string) => void;
  /** Drive answered 404 for this note's content. */
  onNotFound?: (fileId: string) => void;
  onTagClick?: (tag: string) => void;
  onRevealInTree?: () => void;
  onRetry: OnRetry;
}) {
  const queryClient = useQueryClient();
  const syncQueue = useSyncQueue();
  const driveChanges = useOptionalDriveChanges();
  const containerRef = useRef<HTMLElement>(null);
  const activeSessionKey = sessionKey ?? fileId;
  const [renamed, setRenamed] = useState<{ fileId: string; name: string } | null>(null);
  const { data, error, refetch } = useQuery({
    queryKey: ["files", fileId, "content"],
    networkMode: isLocalId(fileId) ? "always" : "online",
    queryFn: async ({ signal }) => {
      if (isLocalId(fileId)) {
        return (await readCachedFile(fileId)) ?? { text: "", revision: "" };
      }
      const generation = syncQueue.writeGeneration(fileId);
      const readShown = () =>
        queryClient.getQueryData<{ text: string; revision: string }>(["files", fileId, "content"]);
      // A local edit was queued or discarded, or an upload landed, while this read was in flight:
      // Drive's answer may predate it, so keep what is saved locally instead of reverting to it.
      const readNewer = () =>
        syncQueue.writeGeneration(fileId) === generation ? undefined : readShown();
      try {
        const known = driveChanges?.takeReportedContent(fileId) ?? (await readSyncedFile(fileId));
        const fresh = await fetchContent(fileId, signal, known);
        const newer = readNewer();
        if (newer !== undefined) {
          return newer;
        }
        const pending = await writeCachedRemoteFile(
          fileId,
          fresh.text,
          fresh.revision,
          readShown()?.text,
        );
        const newerStill = readNewer();
        if (newerStill !== undefined) {
          return newerStill;
        }
        if (pending !== undefined) {
          return { text: pending.text, revision: pending.baseRevision };
        }
        syncQueue.observeRemoteRevision(fileId, fresh.revision, fresh.text);
        return fresh;
      } catch (err) {
        if (isNotFound(err)) {
          const newer = readNewer();
          if (newer !== undefined) {
            return newer;
          }
          const shown = readShown();
          const pending = ownPendingVersion(await deleteCachedRemoteFile(fileId), shown?.text);
          if (pending !== undefined) {
            return { text: pending.text, revision: pending.baseRevision };
          }
        }
        throw err;
      }
    },
    staleTime: 30_000,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    if (isLocalId(fileId)) {
      return;
    }
    let active = true;
    void readCachedFile(fileId).then((cached) => {
      if (!active || cached === undefined) {
        return;
      }
      const state = queryClient.getQueryState(["files", fileId, "content"]);
      if (
        state?.data !== undefined ||
        isUnauthenticated(state?.error) ||
        isNotFound(state?.error)
      ) {
        return;
      }
      queryClient.setQueryData(["files", fileId, "content"], cached, {
        updatedAt: CACHE_STALE_TIMESTAMP,
      });
    });
    return () => {
      active = false;
    };
  }, [fileId, queryClient]);

  const notFound = isNotFound(error);
  useEffect(() => {
    if (notFound) {
      onNotFound?.(fileId);
    }
  }, [notFound, fileId, onNotFound]);

  useEffect(() => {
    void activeSessionKey;
    if (window.matchMedia?.("(max-width: 47.99rem)").matches) {
      containerRef.current?.scrollIntoView?.({ block: "start" });
    }
  }, [activeSessionKey]);

  const title = "Editor";
  const cachedNodeName = useNodeName(fileId);
  const cachedFolderPath = useNodeFolderPath(fileId);
  const folderPath =
    cachedFolderPath !== null
      ? cachedFolderPath
      : fallbackPath !== undefined
        ? fallbackPath.join(" / ")
        : "";
  const knownFileName =
    cachedNodeName ?? (renamed?.fileId === fileId ? renamed.name : undefined) ?? fallbackName;
  const fileName = knownFileName ?? title;

  const handleRenamed = useCallback(
    (updated: DriveNode, previousName?: string) => {
      setRenamed({ fileId: updated.id, name: updated.name });
      renameChild(queryClient, updated.id, updated);
      void renameCachedChild(updated.id, updated);
      onFileRenamed?.(updated, previousName);
    },
    [queryClient, onFileRenamed],
  );

  return (
    <section
      ref={containerRef}
      aria-label={title}
      className="flex min-h-0 flex-1 flex-col bg-white dark:bg-neutral-950"
    >
      {data !== undefined ? (
        <DocumentSession
          key={activeSessionKey}
          fileId={fileId}
          fileName={fileName}
          folderPath={folderPath}
          hasKnownName={knownFileName !== undefined}
          remote={data}
          autoFocusEditor={autoFocusEditor}
          initialCursor={initialCursor}
          offline={offline}
          offlineMessage={offlineMessage}
          leadingControl={leadingControl}
          trailingControl={trailingControl}
          documentRef={documentRef}
          onDirtyChange={onDirtyChange}
          onRenamed={handleRenamed}
          onTagClick={onTagClick}
          onRevealInTree={onRevealInTree}
          onRetry={onRetry}
        />
      ) : (
        <div data-region="editor" className="flex min-h-0 min-w-0 flex-1 flex-col">
          {(leadingControl || trailingControl || offline) && (
            <header
              data-region="note-header"
              data-offline={offline ? "true" : undefined}
              className={`flex min-h-14 shrink-0 items-center justify-between gap-3 border-b px-4 py-2 transition-colors sm:px-6 ${
                offline
                  ? "border-red-200 bg-red-50/90 dark:border-red-900/70 dark:bg-red-950/55"
                  : "border-neutral-200 dark:border-neutral-800"
              }`}
            >
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                {leadingControl}
                <div className="flex min-w-0 flex-col">
                  <h2 className="truncate text-sm font-semibold text-neutral-900 dark:text-neutral-100">
                    {fileName}
                  </h2>
                  <FolderPath path={folderPath} onReveal={onRevealInTree} />
                </div>
                {offline && offlineMessage && (
                  <span
                    role="status"
                    title={offlineMessage}
                    className="min-w-0 truncate text-xs font-medium text-red-700 dark:text-red-300"
                  >
                    {offlineMessage}
                  </span>
                )}
              </div>
              {trailingControl && (
                <div className="flex shrink-0 items-center gap-2">{trailingControl}</div>
              )}
            </header>
          )}
          <div className="mx-auto w-full max-w-[var(--markyard-text-width,48rem)] px-4 py-8 sm:px-8">
            {error ? (
              <DocumentError error={error} onRetry={() => onRetry(refetch)} />
            ) : (
              <p className="text-sm text-neutral-500 dark:text-neutral-400" role="status">
                Loading note…
              </p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

function RenameableTitle({
  fileId,
  fileName,
  hasKnownName,
  startRenameRef,
  onRenamed,
}: {
  fileId: string;
  fileName: string;
  hasKnownName: boolean;
  startRenameRef: RefObject<(() => void) | null>;
  onRenamed: (node: DriveNode, previousName?: string) => void;
}) {
  const queryClient = useQueryClient();
  const backend = useBackend();
  const opsQueue = useOptionalOpsQueue();
  const syncQueue = useSyncQueue();
  const driveChanges = useOptionalDriveChanges();
  const [editing, setEditing] = useState(false);
  const [rawName, setRawName] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelledRef = useRef(false);

  const mutation = useMutation({
    mutationFn: async ({ name, previousName }: { name: string; previousName?: string }) => {
      if (opsQueue !== null) {
        const res = await opsQueue.renameFile(fileId, name, previousName);
        return { node: res.node, previousName };
      }
      const res = await syncQueue.renameFile(fileId, name);
      if (res.node.id !== fileId) {
        await remapItemIdInDb(fileId, res.node);
        remapNodeId(queryClient, fileId, res.node);
        await updateCachedVaultIndex((index) => remappedInIndex(index, fileId, res.node));
        remapLockedNote(fileId, res.node.id);
        remapOpenFileId(fileId, res.node.id);
        remapRecentFile(fileId, res.node.id);
      }
      return { node: res.node, previousName };
    },
    onSuccess: ({ node, previousName }) => {
      void driveChanges?.renameNote(fileId, node);
      onRenamed(node, previousName);
      setEditing(false);
      setValidationError(null);
    },
  });

  useEffect(() => {
    if (editing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editing]);

  const startEditing = useCallback(() => {
    cancelledRef.current = false;
    setValidationError(null);
    mutation.reset();
    setRawName(hasKnownName ? stripMarkdownExtension(fileName) : "");
    setEditing(true);
  }, [fileName, hasKnownName, mutation]);

  useEffect(() => {
    startRenameRef.current = startEditing;
    return () => {
      if (startRenameRef.current === startEditing) {
        startRenameRef.current = null;
      }
    };
  }, [startEditing, startRenameRef]);

  const cancelEditing = () => {
    cancelledRef.current = true;
    setEditing(false);
    setValidationError(null);
    mutation.reset();
  };

  const commitRename = () => {
    if (cancelledRef.current || mutation.isPending) {
      return;
    }
    const result = normalizeFileName(rawName);
    if (!result.ok) {
      setValidationError(result.error);
      inputRef.current?.focus();
      return;
    }
    if (hasKnownName && result.name === fileName) {
      setEditing(false);
      setValidationError(null);
      return;
    }
    setValidationError(null);
    mutation.mutate({ name: result.name, previousName: hasKnownName ? fileName : undefined });
  };

  const activeError =
    validationError ??
    (mutation.error !== null
      ? renameErrorMessage(mutation.error, usesDriveWording(backend))
      : null);

  if (editing) {
    const showExtSuffix = !rawName.trim().toLowerCase().endsWith(".md");
    return (
      <div className="flex flex-col gap-0.5">
        <div className="flex items-baseline">
          <span className="inline-grid items-center">
            <span
              aria-hidden="true"
              className="invisible col-start-1 row-start-1 whitespace-pre px-1 py-0.5 text-sm font-semibold"
            >
              {rawName.length > 0 ? `${rawName} ` : "Untitled "}
            </span>
            <input
              ref={inputRef}
              type="text"
              aria-label="File name"
              aria-invalid={activeError !== null}
              value={rawName}
              disabled={mutation.isPending}
              onChange={(event) => {
                setRawName(event.target.value);
                if (validationError !== null) {
                  setValidationError(null);
                }
                if (mutation.error !== null) {
                  mutation.reset();
                }
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  commitRename();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  cancelEditing();
                }
              }}
              onBlur={() => {
                commitRename();
              }}
              className={`col-start-1 row-start-1 w-full min-w-[4ch] border-0 bg-transparent px-1 py-0.5 text-sm font-semibold text-neutral-900 caret-neutral-900 focus:outline-none focus:ring-0 disabled:opacity-50 dark:text-neutral-100 dark:caret-neutral-100 ${
                activeError !== null ? "underline decoration-red-500 underline-offset-4" : ""
              }`}
            />
          </span>
          {showExtSuffix && (
            <span className="shrink-0 text-sm font-semibold text-neutral-400 dark:text-neutral-500">
              .md
            </span>
          )}
        </div>
        {activeError !== null && (
          <p className="px-1 text-xs text-red-600 dark:text-red-400" role="alert">
            {activeError}
          </p>
        )}
      </div>
    );
  }

  return (
    <h2 className="min-w-0 text-sm font-semibold text-neutral-900 dark:text-neutral-100">
      <button
        type="button"
        aria-label={hasKnownName ? undefined : "Rename note"}
        onClick={startEditing}
        title="Click to rename"
        className="block max-w-full truncate rounded-md px-1 py-0.5 text-left transition-colors hover:bg-neutral-100 focus-visible:outline-2 focus-visible:outline-blue-600 dark:hover:bg-neutral-800"
      >
        {fileName}
      </button>
    </h2>
  );
}

/** The note's folder path under its name; a button that reveals the note in the tree when it can. */
function FolderPath({
  path,
  onReveal,
  className = "",
}: {
  path: string;
  onReveal?: () => void;
  className?: string;
}) {
  if (path.length === 0) {
    return null;
  }
  const base = `truncate text-left text-[11px] leading-tight text-neutral-400 dark:text-neutral-500 ${className}`;
  if (onReveal === undefined) {
    return (
      <span data-testid="document-path" title={path} className={base}>
        {path}
      </span>
    );
  }
  return (
    <button
      type="button"
      data-testid="document-path"
      title={`Show in file tree: ${path}`}
      onClick={onReveal}
      className={`${base} max-w-full cursor-pointer self-start rounded-sm underline-offset-2 transition-colors hover:text-neutral-700 hover:underline focus-visible:outline-2 focus-visible:outline-blue-600 dark:hover:text-neutral-300`}
    >
      {path}
    </button>
  );
}

function DocumentSession({
  fileId,
  fileName,
  folderPath,
  hasKnownName,
  remote,
  autoFocusEditor,
  initialCursor,
  offline,
  offlineMessage,
  leadingControl,
  trailingControl,
  documentRef,
  onDirtyChange,
  onRenamed,
  onTagClick,
  onRevealInTree,
  onRetry,
}: {
  fileId: string;
  fileName: string;
  folderPath: string;
  hasKnownName: boolean;
  remote: { text: string; revision: string };
  autoFocusEditor: boolean;
  initialCursor?: number;
  offline: boolean;
  offlineMessage?: string;
  leadingControl?: ReactNode;
  trailingControl?: ReactNode;
  documentRef?: RefObject<DocumentHandle | null>;
  onDirtyChange: (dirty: boolean) => void;
  onRenamed: (node: DriveNode, previousName?: string) => void;
  onTagClick?: (tag: string) => void;
  onRevealInTree?: () => void;
  onRetry: OnRetry;
}) {
  const queryClient = useQueryClient();
  const drive = usesDriveWording(useBackend());
  const syncQueue = useSyncQueue();
  const syncState = useFileSyncState(fileId);
  const pendingOps = usePendingOps();
  const isLocalFile = isLocalId(fileId);
  const localFileOp = isLocalFile
    ? pendingOps.find((entry) => entry.op.targetId === fileId)
    : undefined;
  const isOpSyncing = localFileOp?.state.status === "syncing";
  const discardVersion = useFileDiscardVersion(fileId);
  const sessionEpochRef = useRef(syncQueue.sessionEpoch);
  const prevDiscardVersionRef = useRef(discardVersion);
  const editorHandleRef = useRef<EditorHandle | null>(null);
  const startRenameRef = useRef<(() => void) | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  const [formattingRow, setFormattingRow] = useState<HTMLDivElement | null>(null);
  const drawerId = useId();
  const prefs = useViewPrefs();
  const readOnly = useNoteLocked(fileId);
  const [base, setBase] = useState(remote);
  const [localSavedText, setLocalSavedText] = useState(remote.text);
  const [draft, setDraft] = useState(remote.text);
  const [editorGeneration, setEditorGeneration] = useState(0);
  /** What is being merged into the draft: the server's version, or another tab's unsent edit. */
  const [mergeRemote, setMergeRemote] = useState<
    { text: string; revision: string } | { text: string; fromOtherTab: true } | null
  >(null);
  const otherTabText = useOtherTabEdit(fileId, localSavedText);
  const [rawYamlMode, setRawYamlMode] = useState(false);
  // Tag suggestions need every note's text, so it is read only once a tag is about to be typed.
  const [suggestTags, setSuggestTags] = useState(false);
  const vaultDocs = useVaultDocuments(suggestTags);
  const vaultTags = useMemo(
    () => (suggestTags ? collectKnownTags([], vaultDocs) : []),
    [suggestTags, vaultDocs],
  );
  const [uploadingImages, setUploadingImages] = useState(false);
  const frontmatter = useMemo(() => parseFrontmatter(draft), [draft]);
  const editableFrontmatter = useMemo(() => parseFrontmatterEditable(draft), [draft]);
  const split = useMemo(
    () => splitFrontmatter(draft, editableFrontmatter),
    [draft, editableFrontmatter],
  );
  const attachments = useAttachmentRefs(fileId, draft);
  const editorActive = mergeRemote === null;
  const showFormatting = editorActive && !readOnly;
  const editorText = rawYamlMode ? draft : split.body;
  const rawYamlModeRef = useRef(rawYamlMode);
  rawYamlModeRef.current = rawYamlMode;
  // Pinned to the frontmatter prefix CodeMirror's current buffer is split against. Never
  // overwritten while the editor is active (typing YAML or a leading newline into the body must
  // not shift the prefix out from under CM6); refreshed only when CM6 is hidden or explicitly synced.
  const frontmatterRawRef = useRef(split.frontmatterRaw);
  if (!editorActive) {
    frontmatterRawRef.current = split.frontmatterRaw;
  }

  const hasUnflushedDraft = draft !== localSavedText;
  const saveError = syncState.status === "error" ? syncState.error : null;
  const permanentError = saveError !== null && isPermanentSyncError(saveError);
  // A 413 `too_large` error refuses the oversized payload, not a shortened edit the user makes next.
  const blocksNewSave = permanentError && !isTooLarge(saveError);
  const hasActiveUploadPlaceholder = uploadingImages && hasUploadPlaceholder(draft);
  const isSyncing = syncState.status === "syncing";
  const isPendingLocal = syncState.status === "pending";
  const isSynced = syncState.status === "synced";
  const dirty = hasUnflushedDraft || (saveError !== null && draft !== base.text);
  const sessionLostWithUnsaved = isUnauthenticated(saveError) && draft !== base.text;
  const notStored = syncState.status === "error" && syncState.notStored === true;

  const [externalBanner, setExternalBanner] = useState(false);
  const prevRemoteRef = useRef(remote);
  // Apply background Drive updates seamlessly when clean; never clobber unsaved edits or local saves.
  useEffect(() => {
    const discarded = discardVersion !== prevDiscardVersionRef.current;
    if (discarded) {
      prevDiscardVersionRef.current = discardVersion;
    }
    if (!discarded && remote === prevRemoteRef.current) {
      return;
    }
    const prevRemote = prevRemoteRef.current;
    prevRemoteRef.current = remote;
    if (discarded) {
      setBase(remote);
      setLocalSavedText(remote.text);
      draftRef.current = remote.text;
      frontmatterRawRef.current = splitFrontmatter(remote.text).frontmatterRaw;
      setDraft(remote.text);
      setEditorGeneration((n) => n + 1);
      return;
    }
    if (isSynced && remote.text === localSavedText) {
      setBase(remote);
      return;
    }
    if (remote.text === draft && remote.revision !== base.revision) {
      setBase(remote);
      return;
    }
    if (hasUnflushedDraft || isPendingLocal || isSyncing || saveError !== null) {
      // Only when the draft started from that very text: saving over another one would erase it.
      if (base.revision === "" && remote.revision !== "" && remote.text === base.text) {
        setBase(remote);
      }
      // Not applied yet: the draft may still be undone, and the note must catch up then.
      prevRemoteRef.current = prevRemote;
      return;
    }
    if (remote.text === base.text && remote.revision !== base.revision) {
      setBase((prev) => ({ ...prev, revision: remote.revision }));
      return;
    }
    if (
      remote.revision !== base.revision ||
      remote.text !== base.text ||
      remote.text !== draft ||
      remote.text !== localSavedText
    ) {
      setBase(remote);
      setLocalSavedText(remote.text);
      draftRef.current = remote.text;
      frontmatterRawRef.current = splitFrontmatter(remote.text).frontmatterRaw;
      setDraft(remote.text);
      setEditorGeneration((n) => n + 1);
      setExternalBanner(false);
    }
  }, [
    remote,
    discardVersion,
    draft,
    localSavedText,
    hasUnflushedDraft,
    isSynced,
    isPendingLocal,
    isSyncing,
    saveError,
    base.revision,
    base.text,
  ]);

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  // Only warn on unload if the session already expired and local edits could be lost on refresh.
  useEffect(() => {
    if (!sessionLostWithUnsaved) {
      return;
    }
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [sessionLostWithUnsaved]);

  const reloadMutation = useMutation({
    mutationFn: () => fetchContent(fileId),
    onSuccess: (fresh) => {
      void syncQueue.discardFile(fileId, fresh.revision, fresh.text, localSavedTextRef.current);
      setBase(fresh);
      setLocalSavedText(fresh.text);
      draftRef.current = fresh.text;
      frontmatterRawRef.current = splitFrontmatter(fresh.text).frontmatterRaw;
      setDraft(fresh.text);
      setEditorGeneration((n) => n + 1);
      queryClient.setQueryData(["files", fileId, "content"], fresh);
      void writeCachedFile(fileId, fresh.text, fresh.revision);
    },
  });

  const compareMutation = useMutation({
    mutationFn: () => fetchContent(fileId),
    onSuccess: setMergeRemote,
  });

  // The merged text replaces the draft. It syncs against the Drive tag just fetched, or takes the
  // place of both tabs' edits.
  const handleSaveMerged = (merged: string) => {
    if (mergeRemote === null) {
      return;
    }
    setMergeRemote(null);
    const fromOtherTab = "fromOtherTab" in mergeRemote;
    const mergedBase = fromOtherTab ? base : mergeRemote;
    const options = fromOtherTab
      ? { knownText: localSavedTextRef.current, mergedText: mergeRemote.text }
      : { knownText: mergeRemote.text };
    if (!fromOtherTab) {
      void syncQueue.discardFile(
        fileId,
        mergeRemote.revision,
        mergeRemote.text,
        localSavedTextRef.current,
      );
      setBase(mergeRemote);
    }
    localSavedTextRef.current = merged;
    draftRef.current = merged;
    frontmatterRawRef.current = splitFrontmatter(merged).frontmatterRaw;
    setLocalSavedText(merged);
    setDraft(merged);
    setEditorGeneration((n) => n + 1);
    syncQueue.enqueueSave(fileId, merged, mergedBase.revision, mergedBase.text, options);
  };

  const fileIdRef = useRef(fileId);
  const draftRef = useRef(draft);
  const localSavedTextRef = useRef(localSavedText);
  const baseRevisionRef = useRef(base.revision);
  const baseTextRef = useRef(base.text);
  const blocksNewSaveRef = useRef(blocksNewSave);
  const reloadingRef = useRef(reloadMutation.isPending);
  fileIdRef.current = fileId;
  draftRef.current = draft;
  localSavedTextRef.current = localSavedText;
  baseRevisionRef.current = base.revision;
  baseTextRef.current = base.text;
  blocksNewSaveRef.current = blocksNewSave;
  reloadingRef.current = reloadMutation.isPending;

  // Under an open conflict too, which only stops autosave: the draft is stored nowhere else.
  const flushPendingDraft = useCallback(() => {
    const activeId = fileIdRef.current;
    if (
      reloadingRef.current ||
      syncQueue.sessionEpoch !== sessionEpochRef.current ||
      syncQueue.isDeleted(activeId) ||
      syncQueue.discardVersion(activeId) !== prevDiscardVersionRef.current
    ) {
      return;
    }
    const currentDraft = draftRef.current;
    if (currentDraft === localSavedTextRef.current) {
      return;
    }
    const knownText = localSavedTextRef.current;
    localSavedTextRef.current = currentDraft;
    setLocalSavedText(currentDraft);
    syncQueue.enqueueSave(activeId, currentDraft, baseRevisionRef.current, baseTextRef.current, {
      knownText,
    });
  }, [syncQueue]);

  // Flush any pending draft locally and queue background sync when switching files, hiding, or leaving.
  useEffect(() => {
    const handlePageHide = () => flushPendingDraft();
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flushPendingDraft();
      }
    };
    window.addEventListener("pagehide", handlePageHide);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", handlePageHide);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      flushPendingDraft();
    };
  }, [flushPendingDraft]);

  const canSave =
    (hasUnflushedDraft || (saveError !== null && !permanentError)) &&
    !reloadMutation.isPending &&
    !blocksNewSave;

  const triggerSave = useCallback(() => {
    if (!canSave) {
      return;
    }
    const knownText = localSavedTextRef.current;
    localSavedTextRef.current = draft;
    setLocalSavedText(draft);
    syncQueue.enqueueSave(fileId, draft, base.revision, base.text, { knownText });
  }, [canSave, draft, syncQueue, fileId, base.revision, base.text]);

  // Local-first autosave: flushes edits into IndexedDB and starts background Drive sync after a pause.
  useEffect(() => {
    if (
      !hasUnflushedDraft ||
      reloadMutation.isPending ||
      blocksNewSave ||
      hasActiveUploadPlaceholder
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      triggerSave();
    }, AUTOSAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [
    hasUnflushedDraft,
    reloadMutation.isPending,
    blocksNewSave,
    hasActiveUploadPlaceholder,
    triggerSave,
  ]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        triggerSave();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [triggerSave]);

  const handleDraftChange = useCallback(
    (nextDraft: string) => {
      draftRef.current = nextDraft;
      setDraft(nextDraft);
      if (nextDraft === base.text && saveError !== null) {
        void syncQueue.discardFile(fileId, base.revision, base.text, localSavedTextRef.current);
        localSavedTextRef.current = base.text;
        setLocalSavedText(base.text);
        queryClient.setQueryData(["files", fileId, "content"], base);
      }
    },
    [base, saveError, queryClient, syncQueue, fileId],
  );

  const editorActiveRef = useRef(editorActive);
  editorActiveRef.current = editorActive;
  const getFullText = useCallback(() => draftRef.current, []);

  // Whole-note edits (task toggles, restored revisions, drawer edits): update the draft, sync the
  // kept-alive editor, and enqueue a save right away. While the editor is active in Visual mode,
  // keep the pinned `frontmatterRawRef` whenever `nextText` still starts with it so YAML or a
  // leading newline typed into the body does not get stripped out from under CM6.
  const applyWholeNoteEdit = useCallback(
    (nextText: string, undoable: boolean, options?: { repinFrontmatter?: boolean }) => {
      setDraft(nextText);
      draftRef.current = nextText;
      let nextEditorText: string;
      const pinned = frontmatterRawRef.current;
      if (
        !options?.repinFrontmatter &&
        editorActiveRef.current &&
        !rawYamlModeRef.current &&
        nextText.startsWith(pinned)
      ) {
        const sliced = nextText.slice(pinned.length);
        nextEditorText =
          pinned !== "" && !/(?:\r\n|\r|\n)$/.test(pinned)
            ? sliced.replace(/^(?:\r\n|\r|\n)/, "")
            : sliced;
      } else {
        const nextSplit = splitFrontmatter(nextText);
        frontmatterRawRef.current = nextSplit.frontmatterRaw;
        nextEditorText = rawYamlModeRef.current ? nextText : nextSplit.body;
      }
      if (undoable) {
        editorHandleRef.current?.replaceText(nextEditorText);
      } else {
        editorHandleRef.current?.syncText(nextEditorText);
      }
      if (blocksNewSaveRef.current || reloadingRef.current) {
        return;
      }
      const knownText = localSavedTextRef.current;
      localSavedTextRef.current = nextText;
      setLocalSavedText(nextText);
      syncQueue.enqueueSave(fileId, nextText, baseRevisionRef.current, baseTextRef.current, {
        knownText,
      });
    },
    [fileId, syncQueue],
  );

  // Task toggles from an inline query widget record an undoable editor edit, so Cmd/Ctrl+Z reverts
  // them cleanly.
  const handleRewriteNote = useCallback(
    (nextText: string) => applyWholeNoteEdit(nextText, true),
    [applyWholeNoteEdit],
  );

  // Register this open note so post-move attachment rewrites preserve unsaved edits and update CM6
  // in place.
  useEffect(
    () =>
      registerOpenDocument(fileId, {
        getText: () => draftRef.current,
        applyRewrite: (nextText) => applyWholeNoteEdit(nextText, false),
      }),
    [fileId, applyWholeNoteEdit],
  );

  const statusText =
    isSyncing || isOpSyncing
      ? "Saving…"
      : hasUnflushedDraft
        ? "Unsaved changes"
        : isPendingLocal || isLocalFile
          ? "Saved locally"
          : isSynced
            ? "Saved"
            : "";

  const handleReload = () => {
    if (window.confirm(reloadConfirm(drive))) {
      onRetry(() => reloadMutation.mutate());
    }
  };

  // Drive reported that someone else changed this note.
  const driveChanges = useOptionalDriveChanges();
  const externalChange = useExternalChange(fileId);
  const hasLocalWork = hasUnflushedDraft || isPendingLocal || isSyncing || saveError !== null;
  const hasLocalWorkRef = useRef(hasLocalWork);
  hasLocalWorkRef.current = hasLocalWork;
  const capabilities = useCapabilities();
  const [historyOpen, setHistoryOpen] = useState(false);
  // This note's own toast queue: its notices never outlive the note they are about.
  const [toaster] = useState(() => createToaster({ duration: UPDATED_TOAST_MS }));
  useEffect(
    () => () => {
      toaster.dismiss(UPDATED_TOAST_ID);
      toaster.dismiss(RESTORED_TOAST_ID);
    },
    [fileId, toaster],
  );
  // The toast region lives in the top layer, so ui-sdk centers it on the window; pin its center to
  // the note column instead, where the former inline notices sat. CSSOM keeps the CSP intact.
  const columnRef = useRef<HTMLDivElement>(null);
  const [toastRegion, setToastRegion] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const column = columnRef.current;
    if (!column || !toastRegion) return;
    const place = () => {
      const { left, width } = column.getBoundingClientRect();
      toastRegion.style.setProperty("left", `${left + width / 2}px`);
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(column);
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [toastRegion]);
  // A restored version is one undoable edit in the editor, saved through the sync queue with the
  // note's current Drive tag, so a concurrent change on Drive still surfaces as a conflict.
  const handleRestore = (text: string, revision: Revision) => {
    setHistoryOpen(false);
    applyWholeNoteEdit(text, true, { repinFrontmatter: true });
    toaster(`Restored revision from ${formatRevisionDate(revision.modifiedTime)}`, {
      id: RESTORED_TOAST_ID,
    });
  };
  // Whole-note edits from the Info Drawer (removing an image): one undoable editor change, saved
  // right away like a task toggle.
  const handleReplaceText = (text: string) => {
    if (text === draftRef.current) {
      return;
    }
    applyWholeNoteEdit(text, true, { repinFrontmatter: true });
  };
  const handleEditorChange = useCallback(
    (nextEditorText: string) => {
      const nextDraft = rawYamlModeRef.current
        ? nextEditorText
        : joinFrontmatter(frontmatterRawRef.current, nextEditorText);
      handleDraftChange(nextDraft);
    },
    [handleDraftChange],
  );
  const handleFrontmatterChange = useCallback(
    (nextDraft: string) => {
      const nextSplit = splitFrontmatter(nextDraft);
      frontmatterRawRef.current = nextSplit.frontmatterRaw;
      handleDraftChange(nextDraft);
      editorHandleRef.current?.syncText(rawYamlModeRef.current ? nextDraft : nextSplit.body);
    },
    [handleDraftChange],
  );
  const handleToggleRawYaml = useCallback((nextRaw: boolean) => {
    rawYamlModeRef.current = nextRaw;
    setRawYamlMode(nextRaw);
    const currentDraft = draftRef.current;
    const nextSplit = splitFrontmatter(currentDraft);
    frontmatterRawRef.current = nextSplit.frontmatterRaw;
    if (nextRaw) {
      editorHandleRef.current?.syncText(currentDraft, 0);
      editorHandleRef.current?.focus(false);
    } else {
      editorHandleRef.current?.syncText(nextSplit.body);
    }
  }, []);
  useEffect(() => {
    if (externalChange === null) {
      return;
    }
    driveChanges?.dismissExternal(fileId);
    if (hasLocalWorkRef.current) {
      setExternalBanner(true);
      return;
    }
    void queryClient.invalidateQueries({ queryKey: ["files", fileId, "content"], exact: true });
    toaster(drive ? "Updated from Drive" : "Updated from storage", {
      id: UPDATED_TOAST_ID,
    });
  }, [drive, externalChange, driveChanges, fileId, queryClient, toaster]);
  const handleExternalReload = () => {
    if (window.confirm(reloadConfirm(drive))) {
      setExternalBanner(false);
      onRetry(() => reloadMutation.mutate());
    }
  };
  const handleExternalCompare = () => {
    setExternalBanner(false);
    onRetry(() => compareMutation.mutate());
  };

  const jumpToHeading = useCallback(({ line }: Pick<HeadingItem, "line">) => {
    const prefixLines = (frontmatterRawRef.current.match(/\r\n|\r|\n/g) ?? []).length;
    const targetLine = rawYamlModeRef.current ? line : Math.max(1, line - prefixLines);
    editorHandleRef.current?.goToLine(targetLine);
  }, []);

  // Cmd/Ctrl+Shift+I toggles the Info Drawer.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "i"
      ) {
        event.preventDefault();
        toggleViewPref("infoDrawerOpen");
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const handleDrawerJump = (heading: HeadingItem) => {
    jumpToHeading(heading);
    // The overlay sheet covers the note on phones: get it out of the way after a jump.
    if (window.matchMedia?.("(max-width: 47.99rem)").matches) {
      toggleViewPref("infoDrawerOpen");
    }
  };

  useEffect(() => {
    if (!documentRef) {
      return;
    }
    const handle: DocumentHandle = {
      getText: () => draftRef.current,
      startRename: () => {
        startRenameRef.current?.();
      },
      jumpToHeading,
      openVersionHistory: () => {
        if (capabilities.revisions) {
          setHistoryOpen(true);
        }
      },
    };
    documentRef.current = handle;
    return () => {
      if (documentRef.current === handle) {
        documentRef.current = null;
      }
    };
  }, [capabilities.revisions, documentRef, jumpToHeading]);

  // A press on the canvas outside the editor text (the margins, the space below the note) puts the
  // cursor at the end of the note, so a click anywhere starts writing.
  const handleCanvasMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return;
    }
    if (isInteractiveTarget(event.target) || clickedInsideEditorContent(event)) {
      return;
    }
    event.preventDefault();
    editorHandleRef.current?.focus(true);
  };

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      <div
        ref={columnRef}
        data-slot="document-column"
        data-region="editor"
        className="flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <header
          data-region="note-header"
          data-offline={offline ? "true" : undefined}
          className={`flex min-h-14 shrink-0 flex-wrap items-center justify-between gap-3 border-b px-4 py-2 transition-colors sm:px-6 ${
            offline
              ? "border-red-200 bg-red-50/90 dark:border-red-900/70 dark:bg-red-950/55"
              : "border-neutral-200 dark:border-neutral-800"
          }`}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            {leadingControl}
            <div className="flex min-w-0 flex-col">
              <RenameableTitle
                fileId={fileId}
                fileName={fileName}
                hasKnownName={hasKnownName}
                startRenameRef={startRenameRef}
                onRenamed={onRenamed}
              />
              <FolderPath path={folderPath} onReveal={onRevealInTree} className="px-1" />
            </div>
            <span className="shrink-0 text-xs text-neutral-500 dark:text-neutral-400" role="status">
              {statusText}
            </span>
            {offline && offlineMessage && (
              <span
                title={offlineMessage}
                className="min-w-0 truncate text-xs font-medium text-red-700 dark:text-red-300"
                role="status"
              >
                {offlineMessage}
              </span>
            )}
            {readOnly && (
              <DescriptionTooltip
                description="Unlock note"
                side="bottom"
                render={
                  <button
                    type="button"
                    aria-label="Read-only: Unlock note"
                    onClick={(event) => {
                      setNoteLocked(fileId, false);
                      if (event.detail === 0) {
                        editorHandleRef.current?.focus();
                      }
                    }}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800 transition-colors hover:bg-amber-200/80 focus-visible:outline-2 focus-visible:outline-blue-600 dark:bg-amber-950/60 dark:text-amber-300 dark:hover:bg-amber-950/90"
                  />
                }
              >
                <LockIcon className="size-3" />
                Read-only
              </DescriptionTooltip>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {capabilities.revisions && (
              <IconTooltip
                label="Version history"
                description={
                  offline
                    ? "Needs a connection"
                    : isLocalFile
                      ? "Available after this note syncs to Drive"
                      : "Compare and restore"
                }
                render={
                  <button
                    type="button"
                    aria-disabled={offline || undefined}
                    onClick={() => {
                      if (!offline) {
                        setHistoryOpen(true);
                      }
                    }}
                    className={`hidden md:inline-flex ${HEADER_ICON_BUTTON_REST_CLASS} aria-disabled:cursor-not-allowed aria-disabled:opacity-40`}
                  />
                }
              >
                <HistoryIcon className="size-4" />
              </IconTooltip>
            )}
            <IconTooltip
              label="Document info"
              shortcut="mod+shift+i"
              render={
                <button
                  type="button"
                  aria-expanded={prefs.infoDrawerOpen}
                  aria-controls={prefs.infoDrawerOpen ? drawerId : undefined}
                  onClick={() => toggleViewPref("infoDrawerOpen")}
                  className={HEADER_ICON_BUTTON_CLASS}
                />
              }
            >
              <PanelRightIcon className="size-4" />
            </IconTooltip>
            {trailingControl}
          </div>
          {showFormatting && (
            <div
              ref={setFormattingRow}
              data-slot="formatting-row"
              className="-mx-1 min-w-0 basis-full border-t border-neutral-200 pt-1.5 dark:border-neutral-800"
            />
          )}
        </header>

        <div
          data-testid="editor-canvas"
          onMouseDown={handleCanvasMouseDown}
          className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-4 py-6 sm:px-8 ${
            readOnly ? "" : "cursor-text"
          }`}
        >
          <div
            data-testid="editor-column"
            className="mx-auto flex w-full max-w-[var(--markyard-text-width,48rem)] flex-1 flex-col space-y-4"
          >
            {externalBanner && !isConflict(saveError) && (
              <div
                className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3.5 text-sm dark:border-amber-800/70 dark:bg-amber-950/50"
                role="alert"
              >
                <p className="font-medium text-amber-900 dark:text-amber-200">
                  {drive ? "This note was updated on Drive" : "This note was updated in storage"}
                </p>
                <p className="text-amber-800 dark:text-amber-300">
                  Your unsaved changes are kept. Reload{" "}
                  {drive ? "Drive's version" : "the stored version"}, or compare and merge.
                </p>
                <div className="flex flex-wrap gap-2">
                  <button
                    className={CONFLICT_BUTTON_CLASS}
                    type="button"
                    disabled={compareMutation.isPending || reloadMutation.isPending}
                    onClick={handleExternalCompare}
                  >
                    Compare & Merge
                  </button>
                  <button
                    className={CONFLICT_BUTTON_CLASS}
                    type="button"
                    disabled={reloadMutation.isPending}
                    onClick={handleExternalReload}
                  >
                    Reload
                  </button>
                  <button
                    className={CONFLICT_BUTTON_CLASS}
                    type="button"
                    onClick={() => setExternalBanner(false)}
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            )}
            {otherTabText !== undefined && mergeRemote === null && !isConflict(saveError) && (
              <div
                className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3.5 text-sm dark:border-amber-800/70 dark:bg-amber-950/50"
                role="alert"
              >
                <p className="font-medium text-amber-900 dark:text-amber-200">
                  This note was also edited in another tab
                </p>
                <p className="text-amber-800 dark:text-amber-300">
                  Both versions are kept on this device. Compare and merge them into one.
                </p>
                <button
                  className={CONFLICT_BUTTON_CLASS}
                  type="button"
                  onClick={() => setMergeRemote({ text: otherTabText, fromOtherTab: true })}
                >
                  Compare & merge
                </button>
              </div>
            )}
            {saveError !== null && (
              <SaveError
                error={saveError}
                notStored={notStored}
                retry={syncState.status === "error" ? syncState.retry : undefined}
                isReloading={reloadMutation.isPending}
                reloadFailed={reloadMutation.isError}
                onRetrySave={() => onRetry(() => void syncQueue.retryFile(fileId))}
                onReload={handleReload}
                isComparing={compareMutation.isPending}
                compareFailed={compareMutation.isError}
                onCompare={() => onRetry(() => compareMutation.mutate())}
              />
            )}
            {mergeRemote !== null && (
              <Suspense
                fallback={
                  <p className="text-sm text-neutral-500 dark:text-neutral-400" role="status">
                    Loading merge view…
                  </p>
                }
              >
                <ConflictMerge
                  mine={draft}
                  remote={mergeRemote.text}
                  fromOtherTab={"fromOtherTab" in mergeRemote}
                  onSave={handleSaveMerged}
                  onCancel={() => setMergeRemote(null)}
                />
              </Suspense>
            )}
            {/* Kept mounted (hidden) while merging, so the merge never costs a CodeMirror setup. */}
            <div
              hidden={mergeRemote !== null}
              data-testid="editor-slot"
              className="flex flex-1 flex-col"
            >
              <EditorSlot
                key={editorGeneration}
                initialText={editorText}
                text={editorText}
                active={mergeRemote === null}
                readOnly={readOnly}
                onChange={handleEditorChange}
                onToggleTask={readOnly ? undefined : handleRewriteNote}
                getFullText={getFullText}
                onUploadingChange={setUploadingImages}
                editorRef={editorHandleRef}
                autoFocus={autoFocusEditor}
                initialCursor={
                  initialCursor === undefined
                    ? undefined
                    : rawYamlMode
                      ? initialCursor
                      : Math.max(0, initialCursor - split.bodyStart)
                }
                frontmatter={frontmatter}
                attachments={attachments}
                toolbarContainer={formattingRow}
                aboveEditor={
                  readOnly && !rawYamlMode ? (
                    frontmatter !== null && (
                      <PropertiesBar frontmatter={frontmatter} onTagClick={onTagClick} />
                    )
                  ) : (
                    <PropertiesEditor
                      text={draft}
                      frontmatter={editableFrontmatter}
                      rawMode={rawYamlMode}
                      vaultTags={vaultTags}
                      onTagInputFocus={() => setSuggestTags(true)}
                      onChange={handleFrontmatterChange}
                      onToggleRawMode={handleToggleRawYaml}
                    />
                  )
                }
              />
            </div>
          </div>
        </div>
      </div>
      <ToastRegion
        ref={setToastRegion}
        toaster={toaster}
        side="top"
        align="center"
        className={TOAST_REGION_CLASS}
      >
        {() => (
          <Toast className={TOAST_CLASS}>
            <ToastTitle />
          </Toast>
        )}
      </ToastRegion>
      {capabilities.revisions && historyOpen && (
        <VersionHistoryDialog
          fileId={fileId}
          fileName={fileName}
          currentText={draft}
          readOnly={readOnly}
          offline={offline}
          onRestore={handleRestore}
          onClose={() => setHistoryOpen(false)}
        />
      )}
      {prefs.infoDrawerOpen && (
        <InfoDrawer
          id={drawerId}
          fileId={fileId}
          text={draft}
          resolveImage={attachments.resolve}
          frontmatter={frontmatter}
          drawerRef={drawerRef}
          readOnly={readOnly}
          offline={offline}
          onEditText={handleReplaceText}
          onOpenVersionHistory={
            capabilities.revisions
              ? () => {
                  setViewPref("infoDrawerOpen", false);
                  setHistoryOpen(true);
                }
              : undefined
          }
          onJump={handleDrawerJump}
          onClose={() => toggleViewPref("infoDrawerOpen")}
        />
      )}
    </div>
  );
}

// Below `md` the Version history button moves into Document info, so it takes the display
// token separately (`hidden md:inline-flex`) instead of the shared `inline-flex`.
const HEADER_ICON_BUTTON_REST_CLASS =
  "size-8 shrink-0 items-center justify-center rounded-md text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-900 focus-visible:outline-2 focus-visible:outline-blue-600 aria-expanded:bg-neutral-100 aria-expanded:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100 dark:aria-expanded:bg-neutral-800 dark:aria-expanded:text-neutral-100";

const HEADER_ICON_BUTTON_CLASS = `inline-flex ${HEADER_ICON_BUTTON_REST_CLASS}`;

const CONFLICT_BUTTON_CLASS =
  "rounded-md border border-neutral-300 bg-white px-2.5 py-1 text-xs font-medium text-neutral-900 hover:bg-neutral-50 disabled:opacity-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100 dark:hover:bg-neutral-800";

function SaveError({
  error,
  notStored,
  retry,
  isReloading,
  reloadFailed,
  onRetrySave,
  onReload,
  isComparing,
  compareFailed,
  onCompare,
}: {
  error: unknown;
  notStored: boolean;
  retry?: { attempt: number; maxAttempts: number; at: number };
  isReloading: boolean;
  reloadFailed: boolean;
  onRetrySave: () => void;
  onReload: () => void;
  isComparing: boolean;
  compareFailed: boolean;
  onCompare: () => void;
}) {
  const drive = usesDriveWording(useBackend());
  if (isConflict(error)) {
    return (
      <div
        className="space-y-2 rounded-lg border border-red-200 bg-red-50 p-3.5 text-sm dark:border-red-900/60 dark:bg-red-950/50"
        role="alert"
      >
        <p className="text-red-700 dark:text-red-300">
          This note changed {drive ? "on Drive" : "in storage"} since you opened it. Your changes
          are not saved.
        </p>
        {reloadFailed && (
          <p className="text-red-700 dark:text-red-300">
            Unable to load the remote version. Try again.
          </p>
        )}
        {compareFailed && (
          <p className="text-red-700 dark:text-red-300">
            Unable to load the {drive ? "Drive" : "stored"} version to compare. Reload it, or keep
            editing.
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <button
            className={CONFLICT_BUTTON_CLASS}
            type="button"
            disabled={isComparing || isReloading}
            onClick={onCompare}
          >
            Compare & merge
          </button>
          <button
            className={CONFLICT_BUTTON_CLASS}
            type="button"
            disabled={isReloading}
            onClick={onReload}
          >
            Reload the remote version
          </button>
        </div>
      </div>
    );
  }
  if (isUnauthenticated(error)) {
    return (
      <p
        className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
        role="alert"
      >
        Your session has ended. Your changes are not saved.
      </p>
    );
  }
  if (isNotFound(error)) {
    return (
      <p
        className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
        role="alert"
      >
        This note could not be found. It may have been deleted. Your changes are not saved.
      </p>
    );
  }
  if (isTooLarge(error)) {
    return (
      <p
        className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
        role="alert"
      >
        This note is larger than 10 MB and cannot be saved.
      </p>
    );
  }
  const message = notStored
    ? "Your changes are not synced, and this device could not store them. Keep this page open until they sync."
    : isRateLimited(error)
      ? `${drive ? "Google Drive" : "Storage"} is busy. Your changes are saved locally and will sync when retried.`
      : error instanceof TypeError
        ? "Unable to reach the server. Your changes are saved locally and will sync when online."
        : `Unable to sync to ${drive ? "Drive" : "storage"}. Your changes are saved locally.`;
  return (
    <div
      className="space-y-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm dark:border-red-900/60 dark:bg-red-950/50"
      role="alert"
    >
      <p className="text-red-700 dark:text-red-300">{message}</p>
      {!(error instanceof NotStoredError) && (
        <p className="text-xs text-red-600/90 dark:text-red-300/80">
          Reason: {describeError(error)}
        </p>
      )}
      {retry !== undefined && (
        <p className="text-xs text-red-600/90 dark:text-red-300/80">
          Retrying automatically (attempt {retry.attempt} of {retry.maxAttempts})…
        </p>
      )}
      <button
        className="rounded-md border border-neutral-300 bg-white px-2.5 py-1 text-xs font-medium text-neutral-900 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100 dark:hover:bg-neutral-800"
        type="button"
        onClick={onRetrySave}
      >
        Retry
      </button>
    </div>
  );
}

function DocumentError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  if (isNotFound(error)) {
    return (
      <p className="text-sm text-red-600 dark:text-red-400" role="alert">
        This note could not be found. It may have been deleted.
      </p>
    );
  }
  if (isTooLarge(error)) {
    return (
      <p className="text-sm text-red-600 dark:text-red-400" role="alert">
        This file is larger than 10 MB and cannot be opened.
      </p>
    );
  }
  if (error instanceof NotUtf8Error) {
    return (
      <p className="text-sm text-red-600 dark:text-red-400" role="alert">
        This file is not valid UTF-8 text and cannot be opened.
      </p>
    );
  }
  return (
    <div className="space-y-2 text-sm">
      <p className="text-red-600 dark:text-red-400" role="alert">
        Unable to load this note.
      </p>
      <button
        className="rounded-md border border-neutral-300 bg-white px-2.5 py-1 text-xs font-medium text-neutral-700 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
        type="button"
        onClick={onRetry}
      >
        Retry
      </button>
    </div>
  );
}
