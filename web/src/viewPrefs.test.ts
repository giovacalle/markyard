import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  getViewPrefs,
  resetViewPrefs,
  setViewPref,
  toggleViewPref,
  useViewPrefs,
  VIEW_PREFS_STORAGE_KEY,
} from "./viewPrefs";

describe("view preferences", () => {
  it("defaults every mode to off and the formatting toolbar open on a wide screen", () => {
    expect(getViewPrefs()).toEqual({
      readOnly: false,
      focusMode: false,
      typewriterMode: false,
      infoDrawerOpen: false,
      treeSortDesc: false,
      formattingToolbarOpen: true,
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
      formattingToolbarOpen: true,
    });
  });

  describe("formatting toolbar", () => {
    const originalMatchMedia = window.matchMedia;
    afterEach(() => {
      window.matchMedia = originalMatchMedia;
    });

    function stubNarrow(): void {
      window.matchMedia = ((query: string) => ({
        matches: query === "(max-width: 47.99rem)",
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })) as typeof window.matchMedia;
    }

    it("defaults closed below md", () => {
      stubNarrow();
      resetViewPrefs();
      expect(getViewPrefs().formattingToolbarOpen).toBe(false);
    });

    it("defaults open when matchMedia is unavailable", () => {
      // @ts-expect-error -- simulate an environment without matchMedia
      delete window.matchMedia;
      resetViewPrefs();
      expect(getViewPrefs().formattingToolbarOpen).toBe(true);
    });

    it("persists an explicit choice across reloads, whatever the viewport", () => {
      setViewPref("formattingToolbarOpen", false);
      expect(JSON.parse(localStorage.getItem(VIEW_PREFS_STORAGE_KEY) ?? "null")).toMatchObject({
        formattingToolbarOpen: false,
      });
      resetViewPrefs();
      expect(getViewPrefs().formattingToolbarOpen).toBe(false);

      stubNarrow();
      setViewPref("formattingToolbarOpen", true);
      resetViewPrefs();
      expect(getViewPrefs().formattingToolbarOpen).toBe(true);
    });

    it("keeps the viewport default when another preference is written", () => {
      toggleViewPref("focusMode");
      expect(JSON.parse(localStorage.getItem(VIEW_PREFS_STORAGE_KEY) ?? "null")).not.toHaveProperty(
        "formattingToolbarOpen",
      );
      stubNarrow();
      resetViewPrefs();
      expect(getViewPrefs().formattingToolbarOpen).toBe(false);
      toggleViewPref("focusMode");
      expect(JSON.parse(localStorage.getItem(VIEW_PREFS_STORAGE_KEY) ?? "null")).not.toHaveProperty(
        "formattingToolbarOpen",
      );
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
