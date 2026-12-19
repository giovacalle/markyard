import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  DEFAULT_SETTINGS,
  FOLDER_SETTING_RULES,
  MAX_APPROVED_PLUGINS,
  SETTINGS_STORAGE_KEY,
  SYNCED_SETTINGS_KEYS,
  applyLayout,
  getSettings,
  parseFolderSetting,
  pickSyncedSettings,
  resetSettings,
  subscribeSettings,
  updateSettings,
  validateFolderSetting,
} from "./settings";
import { useTheme } from "./theme";

describe("settings store", () => {
  it("starts from the defaults", () => {
    expect(getSettings()).toEqual(DEFAULT_SETTINGS);
    expect(DEFAULT_SETTINGS).toEqual({
      attachmentsFolder: "_attachments",
      showAttachmentsFolder: true,
      dailyNotesFolder: "",
      templatesFolder: "Templates",
      stylesFolder: "_styles",
      customCss: true,
      pluginsFolder: "_plugins",
      userPlugins: true,
      approvedPlugins: [],
      layout: "default",
      defaultMode: "preview",
      linkPreviewsEnabled: true,
    });
  });

  it("persists updates in localStorage and reloads them", () => {
    updateSettings({ dailyNotesFolder: "Daily", defaultMode: "edit" });
    expect(getSettings()).toMatchObject({ dailyNotesFolder: "Daily", defaultMode: "edit" });
    expect(JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY) ?? "null")).toMatchObject({
      dailyNotesFolder: "Daily",
      defaultMode: "edit",
    });

    // A fresh read (as after a reload) comes from storage.
    resetSettings({ keepStorage: true });
    expect(getSettings()).toMatchObject({ dailyNotesFolder: "Daily", defaultMode: "edit" });
  });

  it("ignores corrupt or invalid stored values", () => {
    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        attachmentsFolder: "a//b",
        showAttachmentsFolder: "yes",
        defaultMode: "nope",
        linkPreviewsEnabled: 1,
      }),
    );
    resetSettings({ keepStorage: true });
    expect(getSettings()).toEqual(DEFAULT_SETTINGS);

    localStorage.setItem(SETTINGS_STORAGE_KEY, "{not json");
    resetSettings({ keepStorage: true });
    expect(getSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it("resetSettings drops storage and returns to the defaults", () => {
    updateSettings({ templatesFolder: "Snippets" });
    resetSettings();
    expect(getSettings()).toEqual(DEFAULT_SETTINGS);
    expect(localStorage.getItem(SETTINGS_STORAGE_KEY)).toBeNull();
  });

  it("notifies listeners, flagging silent updates, and skips no-op updates", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeSettings(listener);
    updateSettings({ linkPreviewsEnabled: false });
    updateSettings({ linkPreviewsEnabled: false });
    updateSettings({ defaultMode: "edit" }, { silent: true });
    unsubscribe();
    updateSettings({ defaultMode: "preview" });
    expect(listener.mock.calls).toEqual([[{ silent: false }], [{ silent: true }]]);
  });

  it("trims folder names on update", () => {
    updateSettings({ attachmentsFolder: "  Media  ", stylesFolder: "  theme  " });
    expect(getSettings().attachmentsFolder).toBe("Media");
    expect(getSettings().stylesFolder).toBe("theme");
  });

  it("accepts and normalizes vault-relative paths for attachmentsFolder, templatesFolder and dailyNotesFolder", () => {
    updateSettings({
      attachmentsFolder: " / Assets / Images / ",
      templatesFolder: " / Meta / Templates / ",
      dailyNotesFolder: "/Journal/Daily/",
    });
    expect(getSettings()).toMatchObject({
      attachmentsFolder: "Assets/Images",
      templatesFolder: "Meta/Templates",
      dailyNotesFolder: "Journal/Daily",
    });

    resetSettings({ keepStorage: true });
    expect(getSettings()).toMatchObject({
      attachmentsFolder: "Assets/Images",
      templatesFolder: "Meta/Templates",
      dailyNotesFolder: "Journal/Daily",
    });

    // Leading/trailing-only slash normalizes to vault root for dailyNotesFolder, invalid for attachmentsFolder and templatesFolder.
    updateSettings({ attachmentsFolder: "/", dailyNotesFolder: "/", templatesFolder: "/" });
    expect(getSettings()).toMatchObject({
      attachmentsFolder: "Assets/Images",
      dailyNotesFolder: "",
      templatesFolder: "Meta/Templates",
    });

    // Invalid paths (empty middle segment, dot segments, >255 byte segment) are ignored.
    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        attachmentsFolder: "Assets//Images",
        templatesFolder: "Meta//Templates",
        dailyNotesFolder: "Journal/../Daily",
      }),
    );
    resetSettings({ keepStorage: true });
    expect(getSettings()).toMatchObject({
      attachmentsFolder: "_attachments",
      templatesFolder: "Templates",
      dailyNotesFolder: "",
    });
  });

  it("persists and sanitizes stylesFolder (including nested paths) and customCss across reloads", () => {
    updateSettings({ stylesFolder: "CustomTheme", customCss: false });
    expect(getSettings()).toMatchObject({ stylesFolder: "CustomTheme", customCss: false });

    resetSettings({ keepStorage: true });
    expect(getSettings()).toMatchObject({ stylesFolder: "CustomTheme", customCss: false });

    updateSettings({ stylesFolder: " / Meta / Styles / " });
    expect(getSettings().stylesFolder).toBe("Meta/Styles");

    resetSettings({ keepStorage: true });
    expect(getSettings().stylesFolder).toBe("Meta/Styles");

    // Slashes-only, empty middle segment, dot segments, and >255 byte segment are rejected.
    updateSettings({ stylesFolder: "///" });
    expect(getSettings().stylesFolder).toBe("Meta/Styles");

    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({ stylesFolder: "Meta//Styles", customCss: "nope" }),
    );
    resetSettings({ keepStorage: true });
    expect(getSettings()).toMatchObject({ stylesFolder: "_styles", customCss: true });

    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ stylesFolder: "Meta/../Styles" }));
    resetSettings({ keepStorage: true });
    expect(getSettings().stylesFolder).toBe("_styles");
  });

  it("persists and sanitizes pluginsFolder, userPlugins and approvedPlugins across reloads", () => {
    const hashA = "a".repeat(64);
    const hashB = "b".repeat(64);
    const upperC = "C".repeat(64);
    const hashC = "c".repeat(64);

    expect(Object.isFrozen(DEFAULT_SETTINGS.approvedPlugins)).toBe(true);

    updateSettings({
      pluginsFolder: " / Meta / Plugins / ",
      userPlugins: false,
      approvedPlugins: [hashB, hashA, hashB, upperC, "not-a-hash"],
    });
    expect(getSettings()).toMatchObject({
      pluginsFolder: "Meta/Plugins",
      userPlugins: false,
      approvedPlugins: [hashA, hashB, hashC],
    });

    resetSettings({ keepStorage: true });
    expect(getSettings()).toMatchObject({
      pluginsFolder: "Meta/Plugins",
      userPlugins: false,
      approvedPlugins: [hashA, hashB, hashC],
    });

    // No-op array update with equal values does not notify listeners.
    const listener = vi.fn();
    const unsubscribe = subscribeSettings(listener);
    updateSettings({ approvedPlugins: [hashC, hashA, hashB] });
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();

    // Capped at MAX_APPROVED_PLUGINS (64) unique sorted hashes.
    const overLimit = Array.from({ length: MAX_APPROVED_PLUGINS + 5 }, (_, i) =>
      i.toString(16).padStart(64, "0"),
    );
    updateSettings({ approvedPlugins: overLimit });
    expect(getSettings().approvedPlugins).toHaveLength(MAX_APPROVED_PLUGINS);
    expect(getSettings().approvedPlugins).toEqual(overLimit.slice(0, MAX_APPROVED_PLUGINS));

    // Invalid paths and non-boolean / non-array values are ignored.
    localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({
        pluginsFolder: "Meta//Plugins",
        userPlugins: "yes",
        approvedPlugins: "not-an-array",
      }),
    );
    resetSettings({ keepStorage: true });
    expect(getSettings()).toMatchObject({
      pluginsFolder: "_plugins",
      userPlugins: true,
      approvedPlugins: [],
    });
  });

  it("persists, sanitizes and applies layout on documentElement and theme-color", () => {
    const meta = document.createElement("meta");
    meta.name = "theme-color";
    meta.content = "#ffffff";
    document.head.appendChild(meta);
    try {
      updateSettings({ layout: "borderless" });
      expect(getSettings().layout).toBe("borderless");
      expect(document.documentElement.dataset.layout).toBe("borderless");
      expect(meta.content).toBe("#f5f5f5");

      document.documentElement.classList.add("dark");
      applyLayout("borderless");
      expect(meta.content).toBe("#171717");

      resetSettings({ keepStorage: true });
      expect(getSettings().layout).toBe("borderless");

      updateSettings({ layout: "default" });
      expect(document.documentElement.dataset.layout).toBeUndefined();
      expect(meta.content).toBe("#0a0a0a");

      localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ layout: "floating" }));
      resetSettings({ keepStorage: true });
      expect(getSettings().layout).toBe("default");

      updateSettings({ layout: "borderless" });
      resetSettings();
      expect(document.documentElement.dataset.layout).toBeUndefined();
    } finally {
      meta.remove();
    }
  });

  it("keeps full-bleed theme-color on narrow viewports even when borderless is active", () => {
    const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
    let narrow = true;
    const narrowListeners = new Set<() => void>();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: query === "(max-width: 47.99rem)" ? narrow : false,
        media: query,
        onchange: null,
        addEventListener: (_event: string, listener: () => void) => {
          if (query === "(max-width: 47.99rem)") {
            narrowListeners.add(listener);
          }
        },
        removeEventListener: (_event: string, listener: () => void) => {
          if (query === "(max-width: 47.99rem)") {
            narrowListeners.delete(listener);
          }
        },
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }),
    });

    const meta = document.createElement("meta");
    meta.name = "theme-color";
    meta.content = "#ffffff";
    document.head.appendChild(meta);

    try {
      const { unmount } = renderHook(() => useTheme());
      updateSettings({ layout: "borderless" });
      expect(document.documentElement.dataset.layout).toBe("borderless");
      expect(meta.content).toBe("#ffffff");

      document.documentElement.classList.add("dark");
      applyLayout("borderless");
      expect(meta.content).toBe("#0a0a0a");

      // Crossing to a desktop viewport switches theme-color to the borderless canvas.
      narrow = false;
      for (const listener of narrowListeners) {
        listener();
      }
      expect(meta.content).toBe("#171717");

      document.documentElement.classList.remove("dark");
      applyLayout("borderless");
      expect(meta.content).toBe("#f5f5f5");

      // Crossing back to a narrow viewport restores the full-bleed light color.
      narrow = true;
      for (const listener of narrowListeners) {
        listener();
      }
      expect(meta.content).toBe("#ffffff");

      unmount();
    } finally {
      meta.remove();
      if (originalMatchMedia) {
        Object.defineProperty(window, "matchMedia", originalMatchMedia);
      }
    }
  });

  it("picks only the cloud-synced settings keys", () => {
    expect(SYNCED_SETTINGS_KEYS).toEqual([
      "attachmentsFolder",
      "showAttachmentsFolder",
      "dailyNotesFolder",
      "templatesFolder",
      "stylesFolder",
      "customCss",
      "pluginsFolder",
      "userPlugins",
      "approvedPlugins",
      "layout",
      "defaultMode",
      "linkPreviewsEnabled",
    ]);
    const full = pickSyncedSettings(DEFAULT_SETTINGS);
    expect(full).toEqual({
      attachmentsFolder: "_attachments",
      showAttachmentsFolder: true,
      dailyNotesFolder: "",
      templatesFolder: "Templates",
      stylesFolder: "_styles",
      customCss: true,
      pluginsFolder: "_plugins",
      userPlugins: true,
      approvedPlugins: [],
      layout: "default",
      defaultMode: "preview",
      linkPreviewsEnabled: true,
    });

    const partial = pickSyncedSettings({
      stylesFolder: "theme",
      customCss: false,
      templatesFolder: "Tpl",
    });
    expect(partial).toEqual({ stylesFolder: "theme", customCss: false, templatesFolder: "Tpl" });
  });
});

describe("validateFolderSetting", () => {
  it("accepts ordinary folder names", () => {
    expect(validateFolderSetting("_attachments")).toBeNull();
    expect(validateFolderSetting("Daily notes")).toBeNull();
    expect(validateFolderSetting("Café ☕")).toBeNull();
  });

  it("rejects slashes, dot names and empties", () => {
    expect(validateFolderSetting("a/b")).toMatch(/\//);
    expect(validateFolderSetting("..")).not.toBeNull();
    expect(validateFolderSetting(".")).not.toBeNull();
    expect(validateFolderSetting("")).not.toBeNull();
    expect(validateFolderSetting("   ")).not.toBeNull();
  });

  it("allows an empty name only when asked", () => {
    expect(validateFolderSetting("", { allowEmpty: true })).toBeNull();
    expect(validateFolderSetting("  ", { allowEmpty: true })).toBeNull();
  });

  it("rejects names longer than 255 UTF-8 bytes", () => {
    expect(validateFolderSetting("a".repeat(255))).toBeNull();
    expect(validateFolderSetting("a".repeat(256))).not.toBeNull();
    // "é" is 2 bytes in UTF-8.
    expect(validateFolderSetting("é".repeat(128))).not.toBeNull();
  });
});

describe("parseFolderSetting", () => {
  it("accepts vault-relative paths for every key and empty only for daily notes", () => {
    expect(FOLDER_SETTING_RULES).toEqual({
      attachmentsFolder: { allowEmpty: false },
      dailyNotesFolder: { allowEmpty: true },
      templatesFolder: { allowEmpty: false },
      stylesFolder: { allowEmpty: false },
      pluginsFolder: { allowEmpty: false },
    });

    expect(parseFolderSetting("dailyNotesFolder", "  ")).toEqual({ ok: true, normalized: "" });
    expect(parseFolderSetting("dailyNotesFolder", "/Journal/Daily/")).toEqual({
      ok: true,
      normalized: "Journal/Daily",
    });
    expect(parseFolderSetting("templatesFolder", " / Meta / Templates / ")).toEqual({
      ok: true,
      normalized: "Meta/Templates",
    });
    expect(parseFolderSetting("templatesFolder", "")).toMatchObject({ ok: false });
    expect(parseFolderSetting("templatesFolder", "Meta//Templates")).toMatchObject({ ok: false });

    expect(parseFolderSetting("attachmentsFolder", " Media ")).toEqual({
      ok: true,
      normalized: "Media",
    });
    expect(parseFolderSetting("attachmentsFolder", "/Assets/Images/")).toEqual({
      ok: true,
      normalized: "Assets/Images",
    });
    expect(parseFolderSetting("attachmentsFolder", "")).toMatchObject({ ok: false });
    expect(parseFolderSetting("stylesFolder", " Meta / Styles ")).toEqual({
      ok: true,
      normalized: "Meta/Styles",
    });
    expect(parseFolderSetting("stylesFolder", "Meta/../Styles")).toMatchObject({ ok: false });
    expect(parseFolderSetting("pluginsFolder", " Meta / Plugins ")).toEqual({
      ok: true,
      normalized: "Meta/Plugins",
    });
    expect(parseFolderSetting("pluginsFolder", "")).toMatchObject({ ok: false });
    expect(parseFolderSetting("pluginsFolder", "Meta/../Plugins")).toMatchObject({ ok: false });
  });
});
