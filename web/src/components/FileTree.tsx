import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createTreeController,
  Tree,
  TreeGroup,
  TreeItem,
  TreeItemIndicator,
  TreeItemLabel,
  type TreeController,
} from "@ui-sdk/react/tree";
import { createMenuController, type MenuController } from "@ui-sdk/react/menu";
import { createTooltipController, Tooltip, TooltipContent } from "@ui-sdk/react/tooltip";
import {
  createContext,
  memo,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { fetchChildren, type DriveNode } from "../api";
import { readCachedFolder, writeCachedFolder } from "../localCache";
import { isLocalId } from "../localIds";
import { type OpsQueue, useOptionalOpsQueue } from "../opsQueue";
import { useSettings } from "../settings";
import { useStableCallback } from "../useStableCallback";
import { useViewPrefs } from "../viewPrefs";
import {
  ancestorIdsFromPath,
  canMoveInto,
  childrenKey,
  indexedAncestorIds,
  knownAncestorIds,
  knownFolders,
  relativePath,
  subscribeToTree,
} from "../treeCache";
import { useFocusRefetch } from "../driveChanges";
import { vaultIndexQueryOptions } from "../useAttachmentRefs";
import { resolveAttachmentsFolderId } from "../vaultFolders";
import {
  readExpandedFolders,
  subscribeExpandedFolders,
  writeExpandedFolders,
} from "../treeExpanded";
import { FileActionsPopover } from "./FileActionsPopover";
import { FolderActionsPopover } from "./FolderActionsPopover";
import { ChevronIcon, FileIcon, FolderIcon } from "./icons";
import { RetryScope, type OnRetry } from "./RetryScope";
import { TOOLTIP_CONTENT_CLASS } from "./tooltipStyles";

const byName = new Intl.Collator("en", { sensitivity: "accent" });
/** Folders and Markdown files together, by name (A to Z, or Z to A), ignoring case. */
export function sortNodes(nodes: DriveNode[], descending = false): DriveNode[] {
  const direction = descending ? -1 : 1;
  return [...nodes].sort((a, b) => direction * byName.compare(a.name, b.name));
}

/** The attachments folder when it is hidden, as far as the loaded folders tell. */
function useHiddenFolderId(rootFolderId: string): string | null {
  const queryClient = useQueryClient();
  const { attachmentsFolder, showAttachmentsFolder } = useSettings();
  const subscribe = useCallback(
    (onChange: () => void) => subscribeToTree(queryClient, onChange),
    [queryClient],
  );
  // Any listing on the folder's path can change which folder it is.
  return useSyncExternalStore(subscribe, () =>
    showAttachmentsFolder
      ? null
      : resolveAttachmentsFolderId(queryClient, rootFolderId, attachmentsFolder),
  );
}

/** The rows of a listing: no files the tree cannot open, nor a hidden attachments folder. */
function useVisibleNodes(
  nodes: DriveNode[] | undefined,
  hiddenId: string | null,
): DriveNode[] | undefined {
  return useMemo(
    () => nodes?.filter((node) => node.kind !== "other" && node.id !== hiddenId),
    [nodes, hiddenId],
  );
}

function duplicateNames(nodes: DriveNode[]): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const node of nodes) {
    if (seen.has(node.name)) {
      duplicates.add(node.name);
    } else {
      seen.add(node.name);
    }
  }
  return duplicates;
}

function childrenQuery(folderId: string, queryClient: QueryClient, opsQueue: OpsQueue | null) {
  return {
    queryKey: childrenKey(folderId),
    networkMode: isLocalId(folderId) ? ("always" as const) : ("online" as const),
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      if (isLocalId(folderId)) {
        const cached = queryClient.getQueryData<DriveNode[]>(childrenKey(folderId));
        if (cached !== undefined) {
          return cached;
        }
        return (await readCachedFolder(folderId))?.nodes ?? [];
      }
      const raw = await fetchChildren(folderId, signal);
      const nodes = opsQueue !== null ? opsQueue.overlayListing(folderId, raw) : raw;
      void writeCachedFolder(folderId, nodes);
      return nodes;
    },
  };
}

function useChildren(folderId: string) {
  const queryClient = useQueryClient();
  const opsQueue = useOptionalOpsQueue();
  const refetchOnWindowFocus = useFocusRefetch();
  return useQuery({ ...childrenQuery(folderId, queryClient, opsQueue), refetchOnWindowFocus });
}

/** How long the pointer rests on a row's name or control before its tooltip shows, as ui-sdk's Tooltip default. */
const NAME_TIP_DELAY_MS = 600;

/** How long a revealed row stays flagged; matches `--animate-reveal-flash` in `index.css`. */
const REVEAL_FLASH_MS = 1200;

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** What every row reads. It never changes with the pointer, so rows do not render for it. */
interface TreeContextValue {
  rootFolderId: string;
  /** Here so that open folders render again when it changes, as after a rename above it. */
  hiddenFolderId: string | null;
  controller: TreeController;
  /** Shows a row's full name in the tree's one tooltip, after a hover delay, when the name is cut off. */
  showNameTip: (name: HTMLElement, text: string) => void;
  /** Shows a hint for a row's badge or menu button in the tree's one tooltip, after a hover delay. */
  showRowHint: (anchor: HTMLElement, text: string) => void;
  hideNameTip: () => void;
  onCreateInFolder?: (folder: DriveNode) => void;
  onCreateSubfolder?: (folder: DriveNode) => void;
  onRenameFolder?: (folder: DriveNode) => void;
  onDeleteFolder?: (folder: DriveNode) => void;
  onDeleteFile?: (file: DriveNode) => void;
  onMove?: (node: DriveNode) => void;
  drag: TreeDrag | null;
  /** The menu last opened with a right-click, closed when another one opens. */
  openMenu: RefObject<MenuController<HTMLElement> | null>;
}

/** Drag-and-drop moves inside the tree. */
interface TreeDrag {
  start: (node: DriveNode, parentId: string) => void;
  /** Whether a row is being dragged. */
  active: () => boolean;
  /** Marks `folderId` as the drop target and returns true when the dragged row may land there. */
  over: (folderId: string) => boolean;
  leave: (folderId: string) => void;
  /** Moves the dragged row into `folderId`, or returns false when it may not land there. */
  drop: (folderId: string) => boolean;
  end: () => void;
}

/** What marks single rows. Only `Nodes` reads it, and hands each row its own flags. */
interface TreeMarks {
  opened: ReadonlySet<string>;
  draggingId: string | null;
  dropTargetId: string | null;
  /** The row briefly highlighted after an explicit reveal. */
  flashId: string | null;
}

const TreeContext = createContext<TreeContextValue | null>(null);
const TreeMarksContext = createContext<TreeMarks>({
  opened: new Set(),
  draggingId: null,
  dropTargetId: null,
  flashId: null,
});

/** `useStableCallback` for a callback that may be missing. */
function useOptionalCallback<Args extends unknown[]>(
  callback: ((...args: Args) => void) | undefined,
): ((...args: Args) => void) | undefined {
  const stable = useStableCallback((...args: Args) => callback?.(...args));
  return callback === undefined ? undefined : stable;
}

function useTreeContext(): TreeContextValue {
  const value = useContext(TreeContext);
  if (value === null) {
    throw new Error("FileTree parts must be rendered inside RootTree.");
  }
  return value;
}

export function FileTree({
  folderId,
  label,
  onOpen,
  onCreateInFolder,
  onCreateSubfolder,
  onRenameFolder,
  onDeleteFolder,
  onDeleteFile,
  onMove,
  onDropMove,
  selectedId = null,
  revealPath,
  revealRequest,
}: {
  folderId: string;
  label: string;
  onOpen: (id: string) => void;
  onCreateInFolder?: (folder: DriveNode) => void;
  onCreateSubfolder?: (folder: DriveNode) => void;
  onRenameFolder?: (folder: DriveNode) => void;
  onDeleteFolder?: (folder: DriveNode) => void;
  onDeleteFile?: (file: DriveNode) => void;
  /** Opens the "Move to…" picker for a note or folder. */
  onMove?: (node: DriveNode) => void;
  /** A note or folder was dropped onto a valid folder. */
  onDropMove?: (node: DriveNode, targetFolderId: string) => void;
  selectedId?: string | null;
  /**
   * Folder names below the root leading to `selectedId` (a search hit's `path`), for revealing a
   * note whose folders the tree has not loaded yet.
   */
  revealPath?: readonly string[];
  /**
   * Bump to reveal `selectedId` again on demand (expand its folders, scroll, flash its row), even
   * after the user collapsed them or picked the note in the tree.
   */
  revealRequest?: number;
}) {
  return (
    <RetryScope>
      {(onRetry) => (
        <RootFolderContent
          folderId={folderId}
          label={label}
          onRetry={onRetry}
          onOpen={onOpen}
          onCreateInFolder={onCreateInFolder}
          onCreateSubfolder={onCreateSubfolder}
          onRenameFolder={onRenameFolder}
          onDeleteFolder={onDeleteFolder}
          onDeleteFile={onDeleteFile}
          onMove={onMove}
          onDropMove={onDropMove}
          selectedId={selectedId}
          revealPath={revealPath}
          revealRequest={revealRequest}
        />
      )}
    </RetryScope>
  );
}

function RootFolderContent({
  folderId,
  label,
  onRetry,
  onOpen,
  onCreateInFolder,
  onCreateSubfolder,
  onRenameFolder,
  onDeleteFolder,
  onDeleteFile,
  onMove,
  onDropMove,
  selectedId,
  revealPath,
  revealRequest,
}: {
  folderId: string;
  label: string;
  onRetry: OnRetry;
  onOpen: (id: string) => void;
  onCreateInFolder?: (folder: DriveNode) => void;
  onCreateSubfolder?: (folder: DriveNode) => void;
  onRenameFolder?: (folder: DriveNode) => void;
  onDeleteFolder?: (folder: DriveNode) => void;
  onDeleteFile?: (file: DriveNode) => void;
  /** Opens the "Move to…" picker for a note or folder. */
  onMove?: (node: DriveNode) => void;
  /** A note or folder was dropped onto a valid folder. */
  onDropMove?: (node: DriveNode, targetFolderId: string) => void;
  selectedId: string | null;
  revealPath?: readonly string[];
  revealRequest?: number;
}) {
  const { data, error, refetch } = useChildren(folderId);
  const visible = useVisibleNodes(data, useHiddenFolderId(folderId));

  if (visible === undefined) {
    if (error) {
      return (
        <div className="px-2 py-1.5 text-sm">
          <p className="text-red-600 dark:text-red-400" role="alert">
            Unable to load this folder.
          </p>
          <button
            className="mt-2 rounded-md border border-neutral-300 bg-white px-2.5 py-1 text-xs font-medium text-neutral-700 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
            type="button"
            onClick={() => onRetry(refetch)}
          >
            Retry
          </button>
        </div>
      );
    }
    return (
      <p className="px-2 py-1.5 text-sm text-neutral-500 dark:text-neutral-400" role="status">
        Loading folder…
      </p>
    );
  }

  if (visible.length === 0) {
    return (
      <p className="px-2 py-1.5 text-sm text-neutral-500 dark:text-neutral-400">
        This folder is empty.
      </p>
    );
  }

  return (
    <RootTree
      rootFolderId={folderId}
      label={label}
      nodes={visible}
      onOpen={onOpen}
      onCreateInFolder={onCreateInFolder}
      onCreateSubfolder={onCreateSubfolder}
      onRenameFolder={onRenameFolder}
      onDeleteFolder={onDeleteFolder}
      onDeleteFile={onDeleteFile}
      onMove={onMove}
      onDropMove={onDropMove}
      selectedId={selectedId}
      revealPath={revealPath}
      revealRequest={revealRequest}
    />
  );
}

function RootTree({
  rootFolderId,
  label,
  nodes,
  onOpen,
  onCreateInFolder,
  onCreateSubfolder,
  onRenameFolder,
  onDeleteFolder,
  onDeleteFile,
  onMove,
  onDropMove,
  selectedId,
  revealPath,
  revealRequest,
}: {
  rootFolderId: string;
  label: string;
  nodes: DriveNode[];
  onOpen: (id: string) => void;
  onCreateInFolder?: (folder: DriveNode) => void;
  onCreateSubfolder?: (folder: DriveNode) => void;
  onRenameFolder?: (folder: DriveNode) => void;
  onDeleteFolder?: (folder: DriveNode) => void;
  onDeleteFile?: (file: DriveNode) => void;
  /** Opens the "Move to…" picker for a note or folder. */
  onMove?: (node: DriveNode) => void;
  /** A note or folder was dropped onto a valid folder. */
  onDropMove?: (node: DriveNode, targetFolderId: string) => void;
  selectedId: string | null;
  revealPath?: readonly string[];
  revealRequest?: number;
}) {
  const queryClient = useQueryClient();
  const opsQueue = useOptionalOpsQueue();
  const [expanded, setExpanded] = useState<string[]>(() => readExpandedFolders(rootFolderId));
  const [opened, setOpened] = useState<Set<string>>(() => new Set(expanded));
  const [controller] = useState(() => createTreeController());
  // One visual-only tooltip for the whole tree: rows already carry their
  // names, and their badges and menu buttons their own text or `aria-label`,
  // so none of them are tooltip triggers and rows get no ARIA from it.
  const [nameTip] = useState(() => createTooltipController<string>());
  const nameTipTimer = useRef<number | undefined>(undefined);
  const hideNameTip = useStableCallback(() => {
    window.clearTimeout(nameTipTimer.current);
    nameTip.close();
  });
  const showRowHint = useStableCallback((anchor: HTMLElement, text: string) => {
    window.clearTimeout(nameTipTimer.current);
    // Moving along the rows with the tooltip open retargets it at once.
    nameTipTimer.current = window.setTimeout(
      () => void nameTip.open({ payload: text, anchor }),
      nameTip.isOpen() ? 0 : NAME_TIP_DELAY_MS,
    );
  });
  const showNameTip = useStableCallback((name: HTMLElement, text: string) => {
    if (name.scrollWidth <= name.clientWidth) {
      hideNameTip();
      return;
    }
    showRowHint(name, text);
  });
  useEffect(() => () => window.clearTimeout(nameTipTimer.current), []);
  const openMenu = useRef<MenuController<HTMLElement> | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  // The dragged row, with the folder it sits in and the folders known when the drag started.
  const dragged = useRef<{
    node: DriveNode;
    parentId: string;
    folders: ReturnType<typeof knownFolders>;
  } | null>(null);
  const dropMove = useOptionalCallback(onDropMove);
  const drag = useMemo((): TreeDrag | null => {
    if (dropMove === undefined) {
      return null;
    }
    const canDrop = (folderId: string) => {
      const item = dragged.current;
      return (
        item !== null &&
        canMoveInto(
          item.folders,
          rootFolderId,
          { id: item.node.id, kind: item.node.kind, parentId: item.parentId },
          folderId,
        )
      );
    };
    const end = () => {
      dragged.current = null;
      setDraggingId(null);
      setDropTargetId(null);
    };
    return {
      start: (node, parentId) => {
        dragged.current = { node, parentId, folders: knownFolders(queryClient) };
        setDraggingId(node.id);
      },
      active: () => dragged.current !== null,
      over: (folderId) => {
        // A folder listed since the drag started.
        if (folderId !== rootFolderId && dragged.current?.folders.has(folderId) === false) {
          dragged.current.folders = knownFolders(queryClient);
        }
        const allowed = canDrop(folderId);
        setDropTargetId(allowed ? folderId : null);
        return allowed;
      },
      leave: (folderId) => setDropTargetId((current) => (current === folderId ? null : current)),
      drop: (folderId) => {
        const item = dragged.current;
        if (item === null) {
          return false;
        }
        // Folders may have changed since the drag started.
        item.folders = knownFolders(queryClient);
        if (!canDrop(folderId)) {
          return false;
        }
        end();
        dropMove(item.node, folderId);
        return true;
      },
      end,
    };
  }, [dropMove, queryClient, rootFolderId]);

  const expandedRef = useRef(expanded);
  const containerRef = useRef<HTMLDivElement>(null);
  const [scrollTarget, setScrollTarget] = useState<string | null>(null);
  // A note picked in the tree is already in view: only notes opened elsewhere are revealed.
  const pickedInTreeRef = useRef<string | null>(null);
  // The last `revealRequest` acted on: a newer one forces a reveal of the selected note.
  const handledRevealRef = useRef(revealRequest);
  const flashOnScrollRef = useRef(false);
  const [flashId, setFlashId] = useState<string | null>(null);

  const showExpanded = (nextExpanded: string[]) => {
    expandedRef.current = nextExpanded;
    setExpanded(nextExpanded);
    setOpened((prev) => {
      let next: Set<string> | null = null;
      for (const id of nextExpanded) {
        if (!prev.has(id)) {
          next ??= new Set(prev);
          next.add(id);
        }
      }
      return next ?? prev;
    });
  };

  const handleExpandedChange = (nextExpanded: string[]) => {
    showExpanded(nextExpanded);
    writeExpandedFolders(rootFolderId, nextExpanded);
  };

  // Follow writes made elsewhere (cloud state sync applying another device's folders).
  useEffect(
    () =>
      subscribeExpandedFolders((root, next) => {
        const current = expandedRef.current;
        if (
          root === rootFolderId &&
          (next.length !== current.length || next.some((id, i) => id !== current[i]))
        ) {
          showExpanded([...next]);
        }
      }),
    // showExpanded only touches state setters and refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rootFolderId],
  );

  // Search paths arrive as fresh arrays: key the effect on their content, read them via the ref.
  const revealPathRef = useRef(revealPath);
  revealPathRef.current = revealPath;
  const revealKey = revealPath?.join("/");
  // Reveal the open note: expand the folders above it, then scroll it into view. Runs when the
  // selection changes (Cmd+K, a restored note, `?file=`), so collapsing a folder later sticks.
  useEffect(() => {
    const forced = revealRequest !== handledRevealRef.current;
    if (selectedId === null || (!forced && selectedId === pickedInTreeRef.current)) {
      return;
    }
    pickedInTreeRef.current = null;
    let cancelled = false;
    const reveal = (ancestors: string[]) => {
      if (cancelled) {
        return;
      }
      if (forced) {
        handledRevealRef.current = revealRequest;
        flashOnScrollRef.current = true;
      }
      const current = expandedRef.current;
      const missing = ancestors.filter((id) => !current.includes(id));
      if (missing.length > 0) {
        handleExpandedChange([...current, ...missing]);
      }
      setScrollTarget(selectedId);
    };
    const known = knownAncestorIds(queryClient, rootFolderId, selectedId);
    if (known !== null) {
      reveal(known);
      return;
    }
    const path = revealPathRef.current;
    if (path !== undefined) {
      ancestorIdsFromPath(rootFolderId, path, selectedId, (id) =>
        queryClient.ensureQueryData(childrenQuery(id, queryClient, opsQueue)),
      ).then(
        (ids) => {
          if (ids !== null) {
            reveal(ids);
          }
        },
        () => undefined,
      );
      return () => {
        cancelled = true;
      };
    }
    // No path to follow (a restored note, `?file=`): wait for the listing that holds the note
    // (e.g. cached folders hydrating). Once the root listing is in and the note is still not
    // found, it sits in a folder the tree never listed: ask the vault index for its folders.
    let indexRequested = false;
    let done = false;
    const check = () => {
      if (done) {
        return;
      }
      const found = indexedAncestorIds(queryClient, rootFolderId, selectedId);
      if (found !== null) {
        done = true;
        unsubscribe();
        reveal(found);
        return;
      }
      if (!indexRequested && queryClient.getQueryData(childrenKey(rootFolderId)) !== undefined) {
        indexRequested = true;
        queryClient.fetchQuery(vaultIndexQueryOptions(opsQueue)).catch(() => undefined);
      }
    };
    const unsubscribe = queryClient.getQueryCache().subscribe(check);
    check();
    return () => {
      cancelled = true;
      unsubscribe();
    };
    // handleExpandedChange only touches state setters and refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, revealKey, revealRequest, rootFolderId, queryClient, opsQueue]);

  // The note's row may render only after its folders' listings load: scroll once it is there.
  useEffect(() => {
    const container = containerRef.current;
    if (scrollTarget === null || container === null) {
      return;
    }
    const tryScroll = () => {
      const row = container.querySelector<HTMLElement>(
        `[data-node-id="${CSS.escape(scrollTarget)}"]`,
      );
      if (row === null) {
        return false;
      }
      row.scrollIntoView?.({
        block: "nearest",
        behavior: prefersReducedMotion() ? "auto" : "smooth",
      });
      if (flashOnScrollRef.current) {
        flashOnScrollRef.current = false;
        setFlashId(scrollTarget);
      }
      setScrollTarget(null);
      return true;
    };
    if (tryScroll()) {
      return;
    }
    const observer = new MutationObserver(() => {
      if (tryScroll()) {
        observer.disconnect();
      }
    });
    observer.observe(container, { childList: true, subtree: true });
    const giveUp = window.setTimeout(() => {
      observer.disconnect();
      setScrollTarget(null);
    }, 10_000);
    return () => {
      observer.disconnect();
      window.clearTimeout(giveUp);
    };
  }, [scrollTarget]);

  useEffect(() => {
    if (flashId === null) {
      return;
    }
    const timer = window.setTimeout(() => setFlashId(null), REVEAL_FLASH_MS);
    return () => window.clearTimeout(timer);
  }, [flashId]);

  const expandFolder = (folder: DriveNode) => {
    if (!expanded.includes(folder.id)) {
      handleExpandedChange([...expanded, folder.id]);
    }
  };
  const createInFolder = useOptionalCallback(
    onCreateInFolder &&
      ((folder: DriveNode) => {
        expandFolder(folder);
        onCreateInFolder(folder);
      }),
  );
  const createSubfolder = useOptionalCallback(
    onCreateSubfolder &&
      ((folder: DriveNode) => {
        expandFolder(folder);
        onCreateSubfolder(folder);
      }),
  );
  const renameFolder = useOptionalCallback(onRenameFolder);
  const deleteFolder = useOptionalCallback(onDeleteFolder);
  const deleteFile = useOptionalCallback(onDeleteFile);
  const move = useOptionalCallback(onMove);

  const handleAction = (value: string) => {
    for (const [, list] of queryClient.getQueriesData<DriveNode[]>({ queryKey: ["folders"] })) {
      const hit = list?.find((node) => node.id === value);
      if (hit) {
        if (hit.kind === "markdown") {
          pickedInTreeRef.current = hit.id;
          onOpen(hit.id);
        }
        return;
      }
    }
  };

  const hiddenFolderId = useHiddenFolderId(rootFolderId);
  const context = useMemo(
    (): TreeContextValue => ({
      rootFolderId,
      hiddenFolderId,
      controller,
      showNameTip,
      showRowHint,
      hideNameTip,
      onCreateInFolder: createInFolder,
      onCreateSubfolder: createSubfolder,
      onRenameFolder: renameFolder,
      onDeleteFolder: deleteFolder,
      onDeleteFile: deleteFile,
      onMove: move,
      drag,
      openMenu,
    }),
    [
      rootFolderId,
      hiddenFolderId,
      controller,
      showNameTip,
      showRowHint,
      hideNameTip,
      createInFolder,
      createSubfolder,
      renameFolder,
      deleteFolder,
      deleteFile,
      move,
      drag,
    ],
  );
  const marks = useMemo(
    (): TreeMarks => ({ opened, draggingId, dropTargetId, flashId }),
    [opened, draggingId, dropTargetId, flashId],
  );

  return (
    <TreeContext value={context}>
      <div
        ref={containerRef}
        data-drop-target={dropTargetId === rootFolderId ? "true" : undefined}
        onDragOver={(event) => {
          if (drag?.active() && drag.over(rootFolderId)) {
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
          }
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            drag?.leave(rootFolderId);
          }
        }}
        onDrop={(event) => {
          if (drag?.drop(rootFolderId)) {
            event.preventDefault();
          }
        }}
        className="rounded-md data-[drop-target]:bg-blue-50 data-[drop-target]:outline-2 data-[drop-target]:outline-blue-400 dark:data-[drop-target]:bg-blue-950/40"
      >
        <Tree
          aria-label={label}
          controller={controller}
          value={selectedId}
          expanded={expanded}
          onExpandedChange={handleExpandedChange}
          onAction={handleAction}
          className="space-y-0.5 text-sm"
        >
          <TreeMarksContext value={marks}>
            <Nodes nodes={nodes} parentId={rootFolderId} />
          </TreeMarksContext>
        </Tree>
        <Tooltip controller={nameTip}>
          <TooltipContent<string> side="right" className={TOOLTIP_CONTENT_CLASS}>
            {(state) => state.payload}
          </TooltipContent>
        </Tooltip>
      </div>
    </TreeContext>
  );
}

function Nodes({ nodes, parentId }: { nodes: DriveNode[]; parentId: string }) {
  const { opened, draggingId, dropTargetId, flashId } = useContext(TreeMarksContext);
  const { treeSortDesc } = useViewPrefs();
  const sorted = useMemo(() => sortNodes(nodes, treeSortDesc), [nodes, treeSortDesc]);
  const duplicates = useMemo(() => duplicateNames(nodes), [nodes]);
  return (
    <>
      {sorted.map((node) => (
        <Row
          key={node.id}
          node={node}
          parentId={parentId}
          duplicateName={duplicates.has(node.name)}
          opened={opened.has(node.id)}
          dragging={draggingId === node.id}
          dropTarget={dropTargetId === node.id}
          flash={flashId === node.id}
        />
      ))}
    </>
  );
}

/** One row and, once its folder was opened, the rows below it. */
const Row = memo(function Row({
  node,
  parentId,
  duplicateName,
  opened,
  dragging,
  dropTarget,
  flash,
}: {
  node: DriveNode;
  parentId: string;
  /** Another row of the same folder has this name. */
  duplicateName: boolean;
  /** Whether this folder was ever expanded, so its rows stay mounted. */
  opened: boolean;
  dragging: boolean;
  dropTarget: boolean;
  flash: boolean;
}) {
  const queryClient = useQueryClient();
  const {
    rootFolderId,
    showNameTip,
    showRowHint,
    hideNameTip,
    onCreateInFolder,
    onCreateSubfolder,
    onRenameFolder,
    onDeleteFolder,
    onDeleteFile,
    onMove,
    drag,
    openMenu,
  } = useTreeContext();
  // A right-click can open the row's menu with focus on the first item, as the ⋯ button does. Its
  // payload is the row it opened from, where focus returns on close; the ⋯ button opens it without
  // one.
  const [menu] = useState(() => createMenuController<HTMLElement>());
  // At most one row's menu is open. A long press on another row sends no click, so the open menu does
  // not see it as a press outside.
  const closeOtherMenu = () => {
    if (openMenu.current !== menu) {
      openMenu.current?.close();
      openMenu.current = menu;
    }
  };
  /** Pointer handlers that show `text` in the tree's tooltip while the mouse rests on an element. */
  const rowHint = (text: string) => ({
    onPointerEnter: (event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType === "mouse") {
        showRowHint(event.currentTarget, text);
      }
    },
    onPointerLeave: hideNameTip,
    onPointerDown: hideNameTip,
  });
  const isFolder = node.kind === "folder";
  // Every folder and note has at least "Copy path".
  const hasPopover = isFolder || node.kind === "markdown";
  const getPath = () => relativePath(queryClient, rootFolderId, node.id);
  // Dropping onto a note's row means its folder; onto a folder's row, that folder.
  const dropFolderId = isFolder ? node.id : parentId;
  const draggable = drag !== null && (isFolder || node.kind === "markdown");
  return (
    <TreeItem
      value={node.id}
      data-node-id={node.id}
      label={node.name}
      branch={isFolder}
      disabled={node.kind === "other"}
      className="outline-none"
      onContextMenu={(event) => {
        // A nested row's event bubbles through its folder's item.
        event.stopPropagation();
        if (!hasPopover) {
          return;
        }
        event.preventDefault();
        // Shift+F10 and the context-menu key target the focused row;
        // a right-click focuses it too, so the tree's tab stop follows.
        const row = event.currentTarget;
        row.focus({ preventScroll: true });
        closeOtherMenu();
        void menu.open({
          focus: "first",
          payload: row,
          event: event.nativeEvent,
        });
      }}
    >
      <TreeItemLabel
        draggable={draggable || undefined}
        data-drop-target={dropTarget ? "true" : undefined}
        data-dragging={dragging ? "true" : undefined}
        data-reveal-flash={flash ? "true" : undefined}
        onDragStart={
          draggable
            ? (event) => {
                event.stopPropagation();
                event.dataTransfer?.setData("text/plain", node.name);
                if (event.dataTransfer) {
                  event.dataTransfer.effectAllowed = "move";
                }
                drag?.start(node, parentId);
              }
            : undefined
        }
        onDragEnd={drag ? () => drag.end() : undefined}
        onDragOver={
          drag
            ? (event) => {
                if (!drag.active()) {
                  return;
                }
                event.stopPropagation();
                if (drag.over(dropFolderId)) {
                  event.preventDefault();
                  if (event.dataTransfer) {
                    event.dataTransfer.dropEffect = "move";
                  }
                }
              }
            : undefined
        }
        onDrop={
          drag
            ? (event) => {
                event.stopPropagation();
                if (drag.drop(dropFolderId)) {
                  event.preventDefault();
                }
              }
            : undefined
        }
        className="group flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1.5 text-neutral-700 select-none hover:bg-neutral-200/60 [[role=treeitem]:focus-visible>&]:outline-2 [[role=treeitem]:focus-visible>&]:outline-blue-600 data-[selected]:bg-neutral-200/90 data-[selected]:font-medium data-[selected]:text-neutral-950 data-[disabled]:cursor-not-allowed data-[disabled]:text-neutral-400 data-[disabled]:hover:bg-transparent data-[dragging]:opacity-50 data-[drop-target]:bg-blue-100 data-[drop-target]:outline-2 data-[drop-target]:outline-blue-500 data-[reveal-flash]:motion-safe:animate-reveal-flash dark:text-neutral-300 dark:data-[drop-target]:bg-blue-950/60 dark:hover:bg-neutral-800/70 dark:data-[selected]:bg-neutral-800 dark:data-[selected]:text-neutral-50 dark:data-[disabled]:text-neutral-600"
      >
        {isFolder ? (
          <TreeItemIndicator className="inline-flex size-4 shrink-0 items-center justify-center text-neutral-400 transition-transform data-[expanded]:rotate-90 dark:text-neutral-500">
            <ChevronIcon className="size-3.5" />
          </TreeItemIndicator>
        ) : (
          <span aria-hidden="true" className="inline-block size-4 shrink-0" />
        )}
        {isFolder ? (
          <FolderIcon className="size-4 shrink-0 text-neutral-500 dark:text-neutral-400" />
        ) : (
          <FileIcon className="size-4 shrink-0 text-neutral-400 dark:text-neutral-500" />
        )}
        <span
          className="truncate"
          onPointerEnter={(event) => {
            if (event.pointerType === "mouse") {
              showNameTip(event.currentTarget, node.name);
            }
          }}
          onPointerLeave={hideNameTip}
          onPointerDown={hideNameTip}
        >
          {node.name}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {duplicateName && (
            <span
              {...rowHint(
                "Another item in this folder has this name. Rename one to tell them apart.",
              )}
              className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-300"
            >
              Duplicate name
            </span>
          )}
          {isFolder && (
            <FolderActionsPopover
              folder={node}
              triggerHint={rowHint("Folder actions")}
              controller={menu}
              onOpen={closeOtherMenu}
              finalFocus={() => menu.getPayload() ?? null}
              onCreateNote={onCreateInFolder}
              onCreateSubfolder={onCreateSubfolder}
              onRename={onRenameFolder}
              onMove={onMove}
              onDelete={onDeleteFolder}
              getPath={getPath}
            />
          )}
          {node.kind === "markdown" && (
            <FileActionsPopover
              file={node}
              triggerHint={rowHint("More actions")}
              controller={menu}
              onOpen={closeOtherMenu}
              finalFocus={() => menu.getPayload() ?? null}
              onMove={onMove}
              onDelete={onDeleteFile}
              getPath={getPath}
            />
          )}
        </span>
      </TreeItemLabel>
      {isFolder && opened && (
        <TreeGroup keepMounted className="pl-3">
          <FolderChildren folderId={node.id} />
        </TreeGroup>
      )}
    </TreeItem>
  );
});

const FolderChildren = memo(function FolderChildren({ folderId }: { folderId: string }) {
  const { controller, hiddenFolderId } = useTreeContext();
  const { data, error, refetch } = useChildren(folderId);
  const visible = useVisibleNodes(data, hiddenFolderId);

  if (visible === undefined) {
    if (error) {
      return (
        <div className="px-2 py-1 text-sm">
          <p className="text-red-600 dark:text-red-400" role="alert">
            Unable to load this folder.
          </p>
          <button
            className="mt-1.5 rounded-md border border-neutral-300 bg-white px-2 py-0.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
            type="button"
            onKeyDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              controller.focus(folderId);
              void refetch();
            }}
          >
            Retry
          </button>
        </div>
      );
    }
    return (
      <p className="px-2 py-1 text-xs text-neutral-500 dark:text-neutral-400" role="status">
        Loading folder…
      </p>
    );
  }

  if (visible.length === 0) {
    return (
      <p className="px-2 py-1 text-xs text-neutral-500 dark:text-neutral-400">
        This folder is empty.
      </p>
    );
  }

  return <Nodes nodes={visible} parentId={folderId} />;
});
