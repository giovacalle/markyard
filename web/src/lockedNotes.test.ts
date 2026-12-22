import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  clearLockedNotes,
  isNoteLocked,
  LOCKED_NOTES_STORAGE_KEY,
  remapLockedNote,
  resetLockedNotes,
  setNoteLocked,
  useNoteLocked,
} from "./lockedNotes";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetLockedNotes();
});

describe("locked notes store", () => {
  it("locks one note without locking others and survives a reload", () => {
    expect(isNoteLocked("s3:a.md")).toBe(false);
    expect(isNoteLocked("s3:b.md")).toBe(false);

    setNoteLocked("s3:a.md", true);
    expect(isNoteLocked("s3:a.md")).toBe(true);
    expect(isNoteLocked("s3:b.md")).toBe(false);
    expect(JSON.parse(localStorage.getItem(LOCKED_NOTES_STORAGE_KEY) ?? "null")).toEqual([
      "s3:a.md",
    ]);

    resetLockedNotes();
    expect(isNoteLocked("s3:a.md")).toBe(true);
    expect(isNoteLocked("s3:b.md")).toBe(false);

    setNoteLocked("s3:a.md", false);
    expect(isNoteLocked("s3:a.md")).toBe(false);
    resetLockedNotes();
    expect(isNoteLocked("s3:a.md")).toBe(false);
  });

  it("tolerates missing, corrupt, non-array, and mixed storage values", () => {
    localStorage.setItem(LOCKED_NOTES_STORAGE_KEY, "{not json");
    resetLockedNotes();
    expect(isNoteLocked("s3:a.md")).toBe(false);

    localStorage.setItem(LOCKED_NOTES_STORAGE_KEY, JSON.stringify({ "s3:a.md": true }));
    resetLockedNotes();
    expect(isNoteLocked("s3:a.md")).toBe(false);

    localStorage.setItem(LOCKED_NOTES_STORAGE_KEY, JSON.stringify("s3:a.md"));
    resetLockedNotes();
    expect(isNoteLocked("s3:a.md")).toBe(false);

    localStorage.setItem(
      LOCKED_NOTES_STORAGE_KEY,
      JSON.stringify(["", 42, null, "s3:kept.md", "s3:kept.md"]),
    );
    resetLockedNotes();
    expect(isNoteLocked("s3:kept.md")).toBe(true);
    expect(isNoteLocked("")).toBe(false);
  });

  it("remaps a locked note to its new id and leaves unlocked ids unlocked", () => {
    setNoteLocked("s3:a.md", true);

    remapLockedNote("s3:a.md", "s3:dir/a.md");
    expect(isNoteLocked("s3:a.md")).toBe(false);
    expect(isNoteLocked("s3:dir/a.md")).toBe(true);
    resetLockedNotes();
    expect(isNoteLocked("s3:a.md")).toBe(false);
    expect(isNoteLocked("s3:dir/a.md")).toBe(true);

    remapLockedNote("s3:unlocked.md", "s3:dir/unlocked.md");
    expect(isNoteLocked("s3:unlocked.md")).toBe(false);
    expect(isNoteLocked("s3:dir/unlocked.md")).toBe(false);
  });

  it("preserves locks written by another tab before mutating storage", () => {
    // Prime in-memory cache as empty.
    expect(isNoteLocked("s3:a.md")).toBe(false);

    // Another tab locks s3:other.md directly in localStorage.
    localStorage.setItem(LOCKED_NOTES_STORAGE_KEY, JSON.stringify(["s3:other.md"]));

    setNoteLocked("s3:a.md", true);
    expect(JSON.parse(localStorage.getItem(LOCKED_NOTES_STORAGE_KEY) ?? "[]")).toEqual([
      "s3:other.md",
      "s3:a.md",
    ]);
    expect(isNoteLocked("s3:other.md")).toBe(true);
    expect(isNoteLocked("s3:a.md")).toBe(true);
  });

  it("keeps locks in memory when storage writes throw", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError");
    });

    setNoteLocked("s3:a.md", true);
    setNoteLocked("s3:b.md", true);
    expect(isNoteLocked("s3:a.md")).toBe(true);
    expect(isNoteLocked("s3:b.md")).toBe(true);

    remapLockedNote("s3:a.md", "s3:moved/a.md");
    expect(isNoteLocked("s3:a.md")).toBe(false);
    expect(isNoteLocked("s3:moved/a.md")).toBe(true);
    expect(isNoteLocked("s3:b.md")).toBe(true);
  });

  it("clears all locks and notifies subscribers", () => {
    setNoteLocked("s3:a.md", true);
    const { result, rerender } = renderHook(({ id }: { id: string | null }) => useNoteLocked(id), {
      initialProps: { id: "s3:a.md" as string | null },
    });
    expect(result.current).toBe(true);

    act(() => clearLockedNotes());
    expect(result.current).toBe(false);
    expect(localStorage.getItem(LOCKED_NOTES_STORAGE_KEY)).toBeNull();

    act(() => setNoteLocked("s3:a.md", true));
    expect(result.current).toBe(true);

    rerender({ id: null });
    expect(result.current).toBe(false);
  });
});
