import { describe, expect, it } from "vite-plus/test";
import {
  MAX_FOLDER_NAME_BYTES,
  folderPathSegments,
  normalizeFolderPath,
  parseFolderPath,
  validateFolderPath,
} from "./folderPath";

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
    expect(normalizeFolderPath("/Meta/Templates/")).toBe("Meta/Templates");
    expect(validateFolderPath("/Meta/Templates/")).toBeNull();
  });

  it("rejects empty paths unless allowEmpty is true", () => {
    for (const empty of ["", "   ", "/", "///", " / / "]) {
      expect(validateFolderPath(empty)).not.toBeNull();
      expect(normalizeFolderPath(empty)).toBeNull();
      expect(parseFolderPath(empty, { allowEmpty: true })).toEqual({
        ok: true,
        normalized: "",
        segments: [],
      });
      expect(validateFolderPath(empty, { allowEmpty: true })).toBeNull();
      expect(normalizeFolderPath(empty, { allowEmpty: true })).toBe("");
    }
  });

  it("rejects empty middle segments even when allowEmpty is true", () => {
    for (const bad of ["Meta//Templates", "Meta/ /Templates", "/Meta//Templates/", "a/b/  /c"]) {
      const error = validateFolderPath(bad);
      expect(error).not.toBeNull();
      expect(validateFolderPath(bad, { allowEmpty: true })).toBe(error);
      expect(normalizeFolderPath(bad)).toBeNull();
    }
  });

  it("rejects '.' and '..' segments anywhere in the path, while allowing dot-prefixed names", () => {
    for (const bad of [".", "..", "Meta/./Templates", "Meta/../Templates", "../Daily", "Meta/.."]) {
      expect(validateFolderPath(bad)).not.toBeNull();
      expect(validateFolderPath(bad, { allowEmpty: true })).not.toBeNull();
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

    expect(validateFolderPath(maxAscii)).toBeNull();
    expect(validateFolderPath(`${maxAscii}/${maxAscii}`)).toBeNull();
    expect(validateFolderPath(`Meta/${maxUtf8}`)).toBeNull();

    expect(validateFolderPath(tooLongAscii)).not.toBeNull();
    expect(validateFolderPath(`Meta/${tooLongAscii}`)).not.toBeNull();
    expect(validateFolderPath(`${tooLongAscii}/Templates`)).not.toBeNull();
    expect(validateFolderPath(`Meta/${tooLongUtf8}`)).not.toBeNull();
  });

  it("splits valid paths via folderPathSegments and returns [] for empty or invalid values", () => {
    expect(folderPathSegments(" / Meta / Templates / ")).toEqual(["Meta", "Templates"]);
    expect(folderPathSegments("")).toEqual([]);
    expect(folderPathSegments("Meta/../Templates")).toEqual([]);
  });
});
