import { useSyncExternalStore } from "react";

// Per-note, per-device read-only locks stored in this browser's localStorage. Never written to
// note content and never synced via cloud state.

export const LOCKED_NOTES_STORAGE_KEY = "markyard:locked-notes:v1";

let current: Set<string> | null = null;
let storageWriteFailed = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

function readStorage(): Set<string> | null {
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(LOCKED_NOTES_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) {
    return new Set();
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return new Set();
    }
    const ids = new Set<string>();
    for (const item of parsed) {
      if (typeof item === "string" && item.length > 0) {
        ids.add(item);
      }
    }
    return ids;
  } catch {
    return new Set();
  }
}

function getSet(): Set<string> {
  current ??= readStorage() ?? new Set();
  return current;
}

function baseForMutation(): Set<string> {
  if (!storageWriteFailed) {
    const fresh = readStorage();
    if (fresh !== null) {
      return fresh;
    }
  }
  return new Set(getSet());
}

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const id of a) {
    if (!b.has(id)) {
      return false;
    }
  }
  return true;
}

function commit(next: Set<string>, prev: Set<string> | null, writeStorage: boolean): void {
  if (writeStorage) {
    try {
      window.localStorage.setItem(LOCKED_NOTES_STORAGE_KEY, JSON.stringify([...next]));
      storageWriteFailed = false;
    } catch {
      // Ignore storage quota / privacy mode errors: keep the in-memory set for this session.
      storageWriteFailed = true;
    }
  }
  const changed = prev === null || !setsEqual(prev, next);
  current = next;
  if (changed) {
    notify();
  }
}

export function isNoteLocked(id: string): boolean {
  return id.length > 0 && getSet().has(id);
}

export function setNoteLocked(id: string, locked: boolean): void {
  if (id.length === 0) {
    return;
  }
  const prev = current;
  const next = baseForMutation();
  const had = next.has(id);
  if (locked) {
    next.add(id);
  } else {
    next.delete(id);
  }
  const writeStorage = had !== locked;
  if (!writeStorage && prev !== null && setsEqual(prev, next)) {
    return;
  }
  commit(next, prev, writeStorage);
}

/** Carries a lock across an id change (e.g. local-to-real or S3 path rename/move). */
export function remapLockedNote(oldId: string, newId: string): void {
  if (oldId.length === 0 || oldId === newId) {
    return;
  }
  const prev = current;
  const next = baseForMutation();
  if (!next.has(oldId)) {
    if (prev !== null && !setsEqual(prev, next)) {
      current = next;
      notify();
    }
    return;
  }
  next.delete(oldId);
  if (newId.length > 0) {
    next.add(newId);
  }
  commit(next, prev, true);
}

/** Clears all locked notes in this browser (e.g. account or vault switch). */
export function clearLockedNotes(): void {
  const prev = current;
  current = new Set();
  try {
    window.localStorage.removeItem(LOCKED_NOTES_STORAGE_KEY);
    storageWriteFailed = false;
  } catch {
    storageWriteFailed = true;
  }
  if (prev === null || prev.size > 0) {
    notify();
  }
}

/** Drops the in-memory set so the next read reloads storage (tests). */
export function resetLockedNotes(): void {
  current = null;
  storageWriteFailed = false;
  notify();
}

export function subscribeLockedNotes(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useNoteLocked(fileId: string | null): boolean {
  return useSyncExternalStore(subscribeLockedNotes, () =>
    fileId === null ? false : isNoteLocked(fileId),
  );
}
