import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";
import {
  getViewPrefs,
  resetViewPrefs,
  setViewPref,
  toggleViewPref,
  useViewPrefs,
  VIEW_PREFS_STORAGE_KEY,
} from "./viewPrefs";

describe("view preferences", () => {
  it("defaults every mode to off", () => {
    expect(getViewPrefs()).toEqual({
      readOnly: false,
      focusMode: false,
      typewriterMode: false,
      infoDrawerOpen: false,
      treeSortDesc: false,
    });
  });

  it("persists read-only, focus, typewriter modes and tree sort in localStorage but not the drawer", () => {
    toggleViewPref("readOnly");
    setViewPref("treeSortDesc", true);
    setViewPref("typewriterMode", true);
    toggleViewPref("infoDrawerOpen");
    expect(JSON.parse(localStorage.getItem(VIEW_PREFS_STORAGE_KEY) ?? "null")).toEqual({
      readOnly: true,
      focusMode: false,
      typewriterMode: true,
      treeSortDesc: true,
    });

    resetViewPrefs();
    expect(getViewPrefs()).toEqual({
      readOnly: true,
      focusMode: false,
      typewriterMode: true,
      infoDrawerOpen: false,
      treeSortDesc: true,
    });
  });

  it("ignores and drops the retired formattingToolbarOpen key", () => {
    localStorage.setItem(
      VIEW_PREFS_STORAGE_KEY,
      JSON.stringify({ readOnly: true, formattingToolbarOpen: false }),
    );
    resetViewPrefs();
    expect(getViewPrefs()).not.toHaveProperty("formattingToolbarOpen");
    expect(getViewPrefs().readOnly).toBe(true);

    toggleViewPref("focusMode");
    expect(JSON.parse(localStorage.getItem(VIEW_PREFS_STORAGE_KEY) ?? "null")).toEqual({
      readOnly: true,
      focusMode: true,
      typewriterMode: false,
      treeSortDesc: false,
    });
  });

  it("ignores corrupt storage", () => {
    localStorage.setItem(VIEW_PREFS_STORAGE_KEY, "{not json");
    resetViewPrefs();
    expect(getViewPrefs().readOnly).toBe(false);
  });

  it("re-renders subscribers when a preference changes", () => {
    const { result } = renderHook(() => useViewPrefs());
    expect(result.current.focusMode).toBe(false);
    act(() => toggleViewPref("focusMode"));
    expect(result.current.focusMode).toBe(true);
  });
});
