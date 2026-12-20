import { useSyncExternalStore } from "react";

export type FolderOperationKind = "move" | "rename" | "delete";

export interface FolderOperationProgressState {
  readonly id: number;
  readonly kind: FolderOperationKind;
  readonly processed: number;
}

let nextId = 1;
const active = new Map<number, FolderOperationProgressState>();
let snapshot: FolderOperationProgressState | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  let latest: FolderOperationProgressState | null = null;
  for (const entry of active.values()) {
    latest = entry;
  }
  snapshot = latest;
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeFolderProgress(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getFolderProgressSnapshot(): FolderOperationProgressState | null {
  return snapshot;
}

export function useFolderProgress(): FolderOperationProgressState | null {
  return useSyncExternalStore(
    subscribeFolderProgress,
    getFolderProgressSnapshot,
    getFolderProgressSnapshot,
  );
}

/**
 * Tracks one batched folder operation's progress. The progress bar stays hidden until `update` is
 * called (when the BFF answers 202), so single-step Drive requests never flash an indicator.
 */
export function createFolderProgressHandle(kind: FolderOperationKind): {
  update: (processed: number) => void;
  end: () => void;
} {
  const id = nextId++;
  return {
    update(processed: number) {
      active.set(id, { id, kind, processed });
      emit();
    },
    end() {
      if (active.delete(id)) {
        emit();
      }
    },
  };
}

/** Clears all tracked progress entries (for test isolation). */
export function resetFolderProgress(): void {
  active.clear();
  emit();
}
