import { describe, expect, it } from "vite-plus/test";
import { MAX_FOLDER_NAME_BYTES, folderPathSegments, parseFolderPath } from "./folderPath";

describe("folderPath", () => {
  it("accepts single-segment and nested vault-relative paths", () => {
    expect(parseFolderPath("Templates")).toEqual({
      ok: true,
      normalized: "Templates",
      segments: ["Templates"],
    });
    expect(parseFolderPath("Meta/Templates")).toEqual({
      ok: true,
      normalized: "Meta/Templates",
      segments: ["Meta", "Templates"],
    });
    expect(parseFolderPath("Journal/2026/Daily notes")).toEqual({
      ok: true,
      normalized: "Journal/2026/Daily notes",
      segments: ["Journal", "2026", "Daily notes"],
    });
    expect(parseFolderPath("Café ☕/Notes")).toEqual({
      ok: true,
      normalized: "Café ☕/Notes",
      segments: ["Café ☕", "Notes"],
    });
  });

  it("trims whitespace around segments and drops leading/trailing slashes", () => {
    expect(parseFolderPath("/Meta/Templates/")).toEqual({
      ok: true,
      normalized: "Meta/Templates",
      segments: ["Meta", "Templates"],
    });
    expect(parseFolderPath("  / Meta / Templates /  ")).toEqual({
      ok: true,
      normalized: "Meta/Templates",
      segments: ["Meta", "Templates"],
    });
    expect(parseFolderPath("///Journal/Daily///")).toEqual({
      ok: true,
      normalized: "Journal/Daily",
      segments: ["Journal", "Daily"],
    });
  });

  it("rejects empty paths unless allowEmpty is true", () => {
    for (const empty of ["", "   ", "/", "///", " / / "]) {
      expect(parseFolderPath(empty)).toEqual({ ok: false, error: "Enter a folder path." });
      expect(parseFolderPath(empty, { allowEmpty: true })).toEqual({
        ok: true,
        normalized: "",
        segments: [],
      });
    }
  });

  it("rejects empty middle segments even when allowEmpty is true", () => {
    for (const bad of ["Meta//Templates", "Meta/ /Templates", "/Meta//Templates/", "a/b/  /c"]) {
      const rejected = { ok: false, error: "A folder path cannot contain empty segments." };
      expect(parseFolderPath(bad)).toEqual(rejected);
      expect(parseFolderPath(bad, { allowEmpty: true })).toEqual(rejected);
    }
  });

  it("rejects '.' and '..' segments anywhere in the path, while allowing dot-prefixed names", () => {
    for (const bad of [".", "..", "Meta/./Templates", "Meta/../Templates", "../Daily", "Meta/.."]) {
      expect(parseFolderPath(bad).ok).toBe(false);
      expect(parseFolderPath(bad, { allowEmpty: true }).ok).toBe(false);
    }

    expect(parseFolderPath(".meta/v1.0/..notes")).toEqual({
      ok: true,
      normalized: ".meta/v1.0/..notes",
      segments: [".meta", "v1.0", "..notes"],
    });
  });

  it("enforces the 255 UTF-8 byte limit per segment independently", () => {
    expect(MAX_FOLDER_NAME_BYTES).toBe(255);
    const maxAscii = "a".repeat(255);
    const tooLongAscii = "a".repeat(256);
    // "é" is 2 UTF-8 bytes: 127 * 2 = 254 (valid), 128 * 2 = 256 (invalid).
    const maxUtf8 = "é".repeat(127);
    const tooLongUtf8 = "é".repeat(128);

    expect(parseFolderPath(maxAscii).ok).toBe(true);
    expect(parseFolderPath(`${maxAscii}/${maxAscii}`).ok).toBe(true);
    expect(parseFolderPath(`Meta/${maxUtf8}`).ok).toBe(true);

    expect(parseFolderPath(tooLongAscii).ok).toBe(false);
    expect(parseFolderPath(`Meta/${tooLongAscii}`).ok).toBe(false);
    expect(parseFolderPath(`${tooLongAscii}/Templates`).ok).toBe(false);
    expect(parseFolderPath(`Meta/${tooLongUtf8}`).ok).toBe(false);
  });

  it("splits valid paths via folderPathSegments and returns [] for empty or invalid values", () => {
    expect(folderPathSegments(" / Meta / Templates / ")).toEqual(["Meta", "Templates"]);
    expect(folderPathSegments("")).toEqual([]);
    expect(folderPathSegments("Meta/../Templates")).toEqual([]);
  });
});
