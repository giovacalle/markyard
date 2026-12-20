import { describe, expect, it } from "vite-plus/test";
import {
  MAX_ERROR_MESSAGE_LENGTH,
  MAX_PLUGIN_TEXT_LENGTH,
  PLUGIN_PROTOCOL_VERSION,
  parseHostMessage,
  parseSandboxMessage,
} from "./pluginProtocol";

describe("pluginProtocol", () => {
  const validTheme = {
    mode: "dark" as const,
    tokens: {
      "--markyard-bg": "#111111",
      "--markyard-text-muted": "#999999",
      "--ui-surface-2": "#222222",
    },
  };

  describe("parseHostMessage", () => {
    it("accepts valid init, update, and theme messages", () => {
      expect(
        parseHostMessage({
          v: PLUGIN_PROTOCOL_VERSION,
          type: "init",
          rev: 0,
          code: "export default () => {}",
          source: "hello",
          theme: validTheme,
        }),
      ).toEqual({
        v: 1,
        type: "init",
        rev: 0,
        code: "export default () => {}",
        source: "hello",
        theme: validTheme,
      });

      expect(
        parseHostMessage({
          v: 1,
          type: "update",
          rev: 4,
          source: "next",
        }),
      ).toEqual({
        v: 1,
        type: "update",
        rev: 4,
        source: "next",
      });

      expect(
        parseHostMessage({
          v: 1,
          type: "theme",
          theme: { mode: "light", tokens: {} },
        }),
      ).toEqual({
        v: 1,
        type: "theme",
        theme: { mode: "light", tokens: {} },
      });
    });

    it("rejects wrong version, unknown type, missing or wrong-typed fields, and extra fields", () => {
      const invalid = [
        null,
        undefined,
        "init",
        [],
        { v: 2, type: "theme", theme: validTheme },
        { v: "1", type: "theme", theme: validTheme },
        { v: 1, type: "ready", rev: 0 },
        { v: 1, type: "unknown" },
        { v: 1, type: "init", rev: -1, code: "", source: "", theme: validTheme },
        { v: 1, type: "init", rev: 1.5, code: "", source: "", theme: validTheme },
        { v: 1, type: "init", rev: Number.NaN, code: "", source: "", theme: validTheme },
        { v: 1, type: "init", rev: 0, code: 123, source: "", theme: validTheme },
        { v: 1, type: "init", rev: 0, code: "", source: null, theme: validTheme },
        { v: 1, type: "init", rev: 0, code: "", source: "", theme: validTheme, extra: 1 },
        { v: 1, type: "update", rev: 0, source: "x", extra: "bad" },
        { v: 1, type: "theme", theme: { mode: "sepia", tokens: {} } },
        { v: 1, type: "theme", theme: { mode: "light", tokens: null } },
        { v: 1, type: "theme", theme: { mode: "light", tokens: [] } },
        { v: 1, type: "theme", theme: { mode: "light", tokens: {}, extra: true } },
      ];
      for (const input of invalid) {
        expect(parseHostMessage(input), JSON.stringify(input)).toBeNull();
      }
    });

    it("rejects disallowed theme token names and non-string token values", () => {
      for (const badTokens of [
        { "--other-bg": "#fff" },
        { "--markyard-UPPER": "#fff" },
        { "--markyard_bad": "#fff" },
        { "background-color": "red" },
        { "--ui-": "#fff" },
        { "--markyard-bg": 42 },
      ]) {
        expect(
          parseHostMessage({
            v: 1,
            type: "theme",
            theme: { mode: "light", tokens: badTokens },
          }),
          JSON.stringify(badTokens),
        ).toBeNull();
      }
    });

    it("rejects oversized code and source strings", () => {
      const tooLong = "a".repeat(MAX_PLUGIN_TEXT_LENGTH + 1);
      expect(
        parseHostMessage({
          v: 1,
          type: "init",
          rev: 0,
          code: tooLong,
          source: "",
          theme: validTheme,
        }),
      ).toBeNull();
      expect(
        parseHostMessage({
          v: 1,
          type: "update",
          rev: 1,
          source: tooLong,
        }),
      ).toBeNull();
    });
  });

  describe("parseSandboxMessage", () => {
    it("accepts valid ready, resize, propose, and error messages", () => {
      expect(parseSandboxMessage({ v: 1, type: "ready", rev: 0 })).toEqual({
        v: 1,
        type: "ready",
        rev: 0,
      });
      expect(parseSandboxMessage({ v: 1, type: "resize", height: 0 })).toEqual({
        v: 1,
        type: "resize",
        height: 0,
      });
      expect(parseSandboxMessage({ v: 1, type: "resize", height: 245.5 })).toEqual({
        v: 1,
        type: "resize",
        height: 245.5,
      });
      expect(parseSandboxMessage({ v: 1, type: "propose", rev: 3, body: "a\nb\n" })).toEqual({
        v: 1,
        type: "propose",
        rev: 3,
        body: "a\nb\n",
      });
      expect(parseSandboxMessage({ v: 1, type: "error", message: "boom" })).toEqual({
        v: 1,
        type: "error",
        message: "boom",
      });
    });

    it("rejects invalid sandbox messages, non-finite/negative heights, extra fields, and oversized strings", () => {
      const invalid = [
        null,
        { v: 2, type: "ready", rev: 0 },
        { v: 1, type: "init", rev: 0 },
        { v: 1, type: "ready", rev: -1 },
        { v: 1, type: "ready", rev: 0, extra: true },
        { v: 1, type: "resize", height: -1 },
        { v: 1, type: "resize", height: Number.NaN },
        { v: 1, type: "resize", height: Number.POSITIVE_INFINITY },
        { v: 1, type: "resize", height: "100" },
        { v: 1, type: "propose", rev: 0, body: 123 },
        { v: 1, type: "propose", rev: 0, body: "x".repeat(MAX_PLUGIN_TEXT_LENGTH + 1) },
        { v: 1, type: "error", message: 123 },
        { v: 1, type: "error", message: "e".repeat(MAX_ERROR_MESSAGE_LENGTH + 1) },
      ];
      for (const input of invalid) {
        expect(parseSandboxMessage(input), JSON.stringify(input)).toBeNull();
      }
    });
  });
});
