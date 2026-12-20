// Unit tests for pure vault path helpers (including derived `.trash/` slot naming).

import { describe, expect, it } from "vite-plus/test";

import {
  claimedTrashFolderName,
  isValidTrashFolderName,
  trashSlotNameFromHash,
} from "../src/domain/vault-paths.ts";

describe("trashSlotNameFromHash and claimedTrashFolderName", () => {
  it("maps hash 0n to '<baseName> 1' and satisfies isValidTrashFolderName", () => {
    const slot = trashSlotNameFromHash("Archive", 0n);
    expect(slot).toBe("Archive 1");
    expect(isValidTrashFolderName(slot, "Archive")).toBe(true);
  });

  it("maps the maximum 48-bit and 64-bit hashes to a valid safe integer with no leading zero", () => {
    const max48 = (1n << 48n) - 1n;
    const expected = `Archive ${2 ** 48}`;

    const slot48 = trashSlotNameFromHash("Archive", max48);
    expect(slot48).toBe(expected);
    expect(isValidTrashFolderName(slot48, "Archive")).toBe(true);

    const slot64 = trashSlotNameFromHash("Archive", 0xffff_ffff_ffff_ffffn);
    expect(slot64).toBe(expected);
    expect(isValidTrashFolderName(slot64, "Archive")).toBe(true);

    const suffix = slot48.slice("Archive ".length);
    expect(Number.isSafeInteger(Number(suffix))).toBe(true);
    expect(suffix.startsWith("0")).toBe(false);
  });

  it("produces deterministic, valid, distinct slot names across base names and claims", () => {
    const baseNames = ["Archive", "Archive 1", "My Notes", "Città 🗂️"];
    const claimA = "trash-key-1111.0123456789abcdef0123456789abcdef";
    const claimB = "trash-key-2222.0123456789abcdef0123456789abcdef";
    const claimC = "trash-key-1111.fedcba9876543210fedcba9876543210";

    for (const base of baseNames) {
      const first = claimedTrashFolderName(base, claimA);
      const again = claimedTrashFolderName(base, claimA);
      const otherKey = claimedTrashFolderName(base, claimB);
      const otherSource = claimedTrashFolderName(base, claimC);

      expect(first).toBe(again);
      expect(first).not.toBe(base);
      expect(otherKey).not.toBe(first);
      expect(otherSource).not.toBe(first);
      expect(otherSource).not.toBe(otherKey);

      expect(isValidTrashFolderName(first, base)).toBe(true);
      expect(isValidTrashFolderName(otherKey, base)).toBe(true);
      expect(isValidTrashFolderName(otherSource, base)).toBe(true);
    }
  });
});
