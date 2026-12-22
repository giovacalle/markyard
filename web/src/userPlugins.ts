import { useEffect, useRef, useSyncExternalStore } from "react";
import {
  type PluginCatalogEntry,
  type PluginNoteInput,
  type ValidPluginEntry,
  buildPluginCatalog,
} from "./pluginCatalog";
import {
  MAX_APPROVED_PLUGINS,
  PLUGIN_APPROVAL_SEEN_KEY,
  getSettings,
  updateSettings,
  useSettings,
} from "./settings";
import { useVaultFolderNotes } from "./useVaultFolderNotes";

export { PLUGIN_APPROVAL_SEEN_KEY };

export interface UserPluginCatalogSnapshot {
  readonly entries: readonly PluginCatalogEntry[];
  /** Configured plugins folder path known to be missing in the vault, or `null`. */
  readonly missingFolder: string | null;
  /** True once at least one known folder read has completed in this session. */
  readonly loaded: boolean;
}

interface SeenApprovalBinding {
  readonly hash: string;
  readonly rootId: string;
  readonly folderPath: string;
}

type SeenApprovalMap = Record<string, SeenApprovalBinding>;

const HASH_RE = /^[0-9a-f]{64}$/;

function readSeenBindings(): SeenApprovalMap {
  if (typeof window === "undefined") {
    return {};
  }
  try {
    const raw = window.localStorage.getItem(PLUGIN_APPROVAL_SEEN_KEY);
    if (raw === null) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const out: SeenApprovalMap = {};
    for (const [noteId, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof entry === "string" && HASH_RE.test(entry)) {
        out[noteId] = { hash: entry, rootId: "", folderPath: "" };
      } else if (
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as Record<string, unknown>).hash === "string" &&
        HASH_RE.test((entry as Record<string, unknown>).hash as string) &&
        typeof (entry as Record<string, unknown>).rootId === "string" &&
        typeof (entry as Record<string, unknown>).folderPath === "string"
      ) {
        const rec = entry as { hash: string; rootId: string; folderPath: string };
        out[noteId] = { hash: rec.hash, rootId: rec.rootId, folderPath: rec.folderPath };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeSeenBindings(map: SeenApprovalMap): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    if (Object.keys(map).length === 0) {
      window.localStorage.removeItem(PLUGIN_APPROVAL_SEEN_KEY);
    } else {
      window.localStorage.setItem(PLUGIN_APPROVAL_SEEN_KEY, JSON.stringify(map));
    }
  } catch {
    // Ignore storage errors.
  }
}

function seenHashesByNoteId(bindings: SeenApprovalMap): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [noteId, binding] of Object.entries(bindings)) {
    out[noteId] = binding.hash;
  }
  return out;
}

/** Clears the device-local approval history map (used on sign-out and account switch). */
export function clearPluginApprovalSeen(): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.removeItem(PLUGIN_APPROVAL_SEEN_KEY);
  } catch {
    // Ignore storage errors.
  }
}

let cachedNoPlugins: boolean | null = null;

/** Whether this page load disabled user plugins via `?noplugins=1` (cached for the page load). */
export function pluginsDisabledByQuery(): boolean {
  if (cachedNoPlugins === null) {
    cachedNoPlugins =
      typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("noplugins") === "1";
  }
  return cachedNoPlugins;
}

const EMPTY_SNAPSHOT: UserPluginCatalogSnapshot = Object.freeze({
  entries: Object.freeze([]),
  missingFolder: null,
  loaded: false,
});

let catalogSnapshot: UserPluginCatalogSnapshot = EMPTY_SNAPSHOT;
const catalogListeners = new Set<() => void>();
const openPluginSettingsListeners = new Set<() => void>();

/** Subscribes to requests to open Settings directly on the Plugins section. */
export function subscribeOpenPluginSettings(listener: () => void): () => void {
  openPluginSettingsListeners.add(listener);
  return () => openPluginSettingsListeners.delete(listener);
}

/** Requests opening Settings directly on the Plugins section (e.g. from plugin approval notices). */
export function requestOpenPluginSettings(): void {
  for (const listener of openPluginSettingsListeners) {
    listener();
  }
}

/** Active vault context from `useUserPluginsSync`, used when recording manual approvals. */
let activeFolderContext: { rootId: string; folderPath: string } | null = null;

function emitCatalog(): void {
  for (const listener of catalogListeners) {
    listener();
  }
}

function setCatalogSnapshot(next: UserPluginCatalogSnapshot): void {
  catalogSnapshot = next;
  emitCatalog();
}

export function getUserPluginCatalog(): UserPluginCatalogSnapshot {
  return catalogSnapshot;
}

export function subscribeUserPluginCatalog(listener: () => void): () => void {
  catalogListeners.add(listener);
  return () => catalogListeners.delete(listener);
}

export function useUserPluginCatalog(): UserPluginCatalogSnapshot {
  return useSyncExternalStore(
    subscribeUserPluginCatalog,
    getUserPluginCatalog,
    () => EMPTY_SNAPSHOT,
  );
}

/** Test helper: seeds the user plugin catalog store directly for standalone UI tests. */
export function setUserPluginCatalogForTests(snapshot: Partial<UserPluginCatalogSnapshot>): void {
  setCatalogSnapshot({
    entries: snapshot.entries ?? [],
    missingFolder: snapshot.missingFolder ?? null,
    loaded: snapshot.loaded ?? true,
  });
}

/** Resets cached `?noplugins=1`, in-memory catalog snapshot, and seen-approval storage for tests. */
export function resetUserPluginsForTests(): void {
  cachedNoPlugins = null;
  activeFolderContext = null;
  clearPluginApprovalSeen();
  setCatalogSnapshot(EMPTY_SNAPSHOT);
}

/**
 * Approves a valid plugin by adding its SHA-256 hash to `settings.approvedPlugins` and recording
 * the device-local note-to-hash binding. Refuses when already at `MAX_APPROVED_PLUGINS` (64).
 */
export function approveUserPlugin(
  entry: Pick<ValidPluginEntry, "id" | "hash">,
): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  const settings = getSettings();
  const alreadyApproved = settings.approvedPlugins.includes(entry.hash);
  if (!alreadyApproved && settings.approvedPlugins.length >= MAX_APPROVED_PLUGINS) {
    return {
      ok: false,
      error: `You can approve at most ${MAX_APPROVED_PLUGINS} plugins. Revoke an existing plugin first.`,
    };
  }
  const bindings = readSeenBindings();
  bindings[entry.id] = {
    hash: entry.hash,
    rootId: activeFolderContext?.rootId ?? "",
    folderPath: activeFolderContext?.folderPath ?? settings.pluginsFolder,
  };
  writeSeenBindings(bindings);
  if (!alreadyApproved) {
    updateSettings({ approvedPlugins: [...settings.approvedPlugins, entry.hash] });
  }
  return { ok: true };
}

/** Revokes approval for a plugin hash and clears its device-local seen binding. */
export function revokeUserPlugin(entry: Pick<ValidPluginEntry, "id" | "hash">): void {
  const settings = getSettings();
  const bindings = readSeenBindings();
  if (entry.id in bindings) {
    delete bindings[entry.id];
    writeSeenBindings(bindings);
  }
  if (settings.approvedPlugins.includes(entry.hash)) {
    updateSettings({
      approvedPlugins: settings.approvedPlugins.filter((hash) => hash !== entry.hash),
    });
  }
}

interface LastKnownFolderRead {
  readonly notes: readonly PluginNoteInput[];
  readonly resolutionStatus: "found" | "missing";
  readonly rootId: string;
  readonly folderPath: string;
}

/**
 * Keeps the user plugin catalog synchronized with the configured plugins folder, live edits, Drive
 * changes, settings updates, vault switches, and sign-out. Prunes obsolete approvals safely.
 */
export function useUserPluginsSync({
  accountEmail,
  signedOut,
}: {
  accountEmail: string | undefined;
  signedOut: boolean;
}): void {
  const settings = useSettings();
  const lastReadRef = useRef<LastKnownFolderRead | null>(null);
  const runIdRef = useRef(0);

  const recomputeFromRead = async (
    read: LastKnownFolderRead,
    options: { allowPrune: boolean },
  ): Promise<void> => {
    const runId = ++runIdRef.current;
    const currentSettings = getSettings();
    const bindings = readSeenBindings();
    const entries = await buildPluginCatalog({
      notes: read.notes,
      approvedHashes: currentSettings.approvedPlugins,
      seenApprovedByNoteId: seenHashesByNoteId(bindings),
      masterEnabled: currentSettings.userPlugins,
      disabledByQuery: pluginsDisabledByQuery(),
    });
    if (runId !== runIdRef.current) {
      return;
    }

    // Update the device-local seen map BEFORE pruning (F7 / validator finding 11).
    let bindingsChanged = false;
    const currentValidHashes = new Set<string>();
    const currentNoteIds = new Set(read.notes.map((note) => note.id));
    for (const entry of entries) {
      if (entry.status === "invalid") {
        continue;
      }
      currentValidHashes.add(entry.hash);
      if (entry.approved) {
        const prev = bindings[entry.id];
        if (
          prev === undefined ||
          prev.hash !== entry.hash ||
          prev.rootId !== read.rootId ||
          prev.folderPath !== read.folderPath
        ) {
          bindings[entry.id] = {
            hash: entry.hash,
            rootId: read.rootId,
            folderPath: read.folderPath,
          };
          bindingsChanged = true;
        }
      }
    }

    if (options.allowPrune && read.resolutionStatus === "found" && read.rootId.length > 0) {
      // Only prune hashes this device itself saw bound to a plugin note in this exact
      // (rootId, folderPath) that is now gone or changed; never prune unseen hashes.
      const seenInThisFolder = new Set<string>();
      for (const [noteId, binding] of Object.entries(bindings)) {
        if (binding.rootId === read.rootId && binding.folderPath === read.folderPath) {
          seenInThisFolder.add(binding.hash);
          if (!currentNoteIds.has(noteId)) {
            delete bindings[noteId];
            bindingsChanged = true;
          }
        }
      }
      if (bindingsChanged) {
        writeSeenBindings(bindings);
        bindingsChanged = false;
      }

      const latestApproved = getSettings().approvedPlugins;
      const pruned = latestApproved.filter(
        (hash) => currentValidHashes.has(hash) || !seenInThisFolder.has(hash),
      );
      if (pruned.length !== latestApproved.length) {
        updateSettings({ approvedPlugins: pruned });
      }
    } else if (bindingsChanged) {
      writeSeenBindings(bindings);
    }

    setCatalogSnapshot({
      entries,
      missingFolder: read.resolutionStatus === "missing" ? read.folderPath : null,
      loaded: true,
    });
  };

  useVaultFolderNotes({
    accountEmail,
    signedOut,
    enabled: !signedOut,
    folderPath: settings.pluginsFolder,
    onReset: (reason) => {
      runIdRef.current += 1;
      lastReadRef.current = null;
      activeFolderContext = null;
      if (reason === "signed-out" || reason === "account-switch") {
        clearPluginApprovalSeen();
      }
      setCatalogSnapshot(EMPTY_SNAPSHOT);
    },
    onResult: async (result, { rootId, folderPath, isEpochTransition }) => {
      if (result.resolution.status === "unknown") {
        return;
      }
      if (result.state === "unknown" && result.notes.length === 0) {
        return;
      }
      activeFolderContext = { rootId, folderPath };
      const read: LastKnownFolderRead = {
        notes: result.notes,
        resolutionStatus: result.resolution.status,
        rootId,
        folderPath,
      };
      lastReadRef.current = read;
      await recomputeFromRead(read, {
        allowPrune:
          result.state === "known" && result.resolution.status === "found" && !isEpochTransition,
      });
    },
  });

  // Re-evaluate catalog immediately when approvals or master switch change without a folder re-read.
  useEffect(() => {
    if (signedOut || lastReadRef.current === null) {
      return;
    }
    void recomputeFromRead(lastReadRef.current, { allowPrune: false });
  }, [signedOut, settings.approvedPlugins, settings.userPlugins]);
}
