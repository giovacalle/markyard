import type { QueryClient } from "@tanstack/react-query";
import { onStoredNotesChange, readStoredNotes } from "./localCache";
import { isDataUpdate } from "./treeCache";
import { buildVaultDocuments, noStoredNotes, type VaultDocument } from "./vaultDocuments";

const REFRESH_DEBOUNCE_MS = 300;
/** Waits before reading again what could not be read; after these, the next change or view does. */
const RETRY_DELAYS_MS = [2_000, 10_000, 60_000];
/** Switching notes unmounts one view and mounts the next: keep the texts meanwhile. */
const KEEP_UNUSED_MS = 10_000;

/**
 * The vault's locally stored notes, shared by every view of one `QueryClient`. The first view reads
 * them all; after that only the notes that were written are read again (debounced). A document keeps
 * its identity until something about it changes.
 */
class VaultDocumentStore {
  private docs: VaultDocument[] | null = null;
  private stored = noStoredNotes();
  /** Notes to read again; `null` for all of them. */
  private outdated: Set<string> | null = null;
  private textChanged = false;
  private loads = Promise.resolve();
  private stop: (() => void) | null = null;
  private failures = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private dropTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly queryClient: QueryClient) {}

  readonly getDocuments = () => this.docs;

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) {
      clearTimeout(this.dropTimer);
      this.stop ??= this.watch();
    }
    if (this.listeners.size === 1 || this.failures > 0) {
      this.refresh();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        clearTimeout(this.refreshTimer);
        clearTimeout(this.retryTimer);
        this.dropTimer = setTimeout(this.drop, KEEP_UNUSED_MS);
      }
    };
  };

  private watch() {
    const stopStored = onStoredNotesChange((ids) => {
      if (ids === null) {
        this.outdated = null;
        if (this.listeners.size === 0) {
          // Possibly another vault now: the next view must not start with these texts.
          clearTimeout(this.dropTimer);
          this.drop();
        }
      } else {
        ids.forEach((id) => this.outdated?.add(id));
      }
      this.schedule();
    });
    const stopQueries = this.queryClient.getQueryCache().subscribe((event) => {
      if (!isDataUpdate(event)) {
        return;
      }
      const [head, , part] = event.query.queryKey;
      if (head === "files" && part === "content") {
        this.textChanged = true;
        this.schedule();
      } else if (head === "root" || head === "folders") {
        this.schedule();
      }
    });
    return () => {
      stopStored();
      stopQueries();
    };
  }

  private schedule() {
    clearTimeout(this.refreshTimer);
    if (this.listeners.size > 0) {
      this.refreshTimer = setTimeout(() => this.refresh(), REFRESH_DEBOUNCE_MS);
    }
  }

  private refresh() {
    this.loads = this.loads.then(() => this.load());
  }

  private async load() {
    if (this.stop === null) {
      return; // Dropped before this load's turn: with no watcher, its rows would go stale.
    }
    const { outdated, stored } = this;
    this.outdated = new Set();
    if (outdated === null || outdated.size > 0) {
      const read = await readStoredNotes(outdated === null ? undefined : [...outdated]);
      if (this.stored !== stored) {
        return; // Dropped meanwhile.
      }
      if (read === undefined) {
        // Keep what was read before, and try these again.
        this.outdated =
          outdated === null || this.outdated === null
            ? null
            : new Set([...outdated, ...this.outdated]);
        this.retryLater();
      } else {
        this.failures = 0;
        if (outdated === null) {
          this.stored = read;
        } else {
          for (const id of outdated) {
            replace(stored.files, id, read.files.get(id));
            replace(stored.pending, id, read.pending.get(id));
          }
        }
      }
    }
    const previous = this.docs;
    const next = buildVaultDocuments(this.queryClient, this.stored, previous ?? []);
    // After a text was set, always a new list: a view showing an edit that was discarded before
    // this read has to look again, even though every document is back to what it was.
    if (
      previous === null ||
      this.textChanged ||
      next.length !== previous.length ||
      next.some((doc, index) => doc !== previous[index])
    ) {
      this.textChanged = false;
      this.docs = next;
      this.listeners.forEach((listener) => listener());
    }
  }

  private retryLater() {
    const delay = RETRY_DELAYS_MS[this.failures];
    this.failures += 1;
    clearTimeout(this.retryTimer);
    if (delay !== undefined && this.listeners.size > 0) {
      this.retryTimer = setTimeout(() => this.refresh(), delay);
    }
  }

  private readonly drop = () => {
    this.stop?.();
    this.stop = null;
    this.docs = null;
    this.stored = noStoredNotes();
    this.outdated = null;
    this.failures = 0;
  };
}

function replace<T>(map: Map<string, T>, id: string, value: T | undefined) {
  if (value === undefined) {
    map.delete(id);
  } else {
    map.set(id, value);
  }
}

const stores = new WeakMap<QueryClient, VaultDocumentStore>();

export function vaultDocumentStore(queryClient: QueryClient): VaultDocumentStore {
  let store = stores.get(queryClient);
  if (store === undefined) {
    store = new VaultDocumentStore(queryClient);
    stores.set(queryClient, store);
  }
  return store;
}
