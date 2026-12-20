export const PLUGIN_PROTOCOL_VERSION = 1 as const;
export const MAX_PLUGIN_TEXT_LENGTH = 1024 * 1024;
export const MAX_ERROR_MESSAGE_LENGTH = 2048;
export const MAX_THEME_TOKEN_COUNT = 256;
export const MAX_THEME_TOKEN_VALUE_LENGTH = 512;

export const THEME_TOKEN_NAME_PATTERN = /^--(markyard|ui)-[a-z0-9-]+$/;

export type PluginThemeMode = "light" | "dark";

export interface PluginTheme {
  readonly mode: PluginThemeMode;
  readonly tokens: Readonly<Record<string, string>>;
}

export interface HostInitMessage {
  readonly v: typeof PLUGIN_PROTOCOL_VERSION;
  readonly type: "init";
  readonly rev: number;
  readonly code: string;
  readonly source: string;
  readonly theme: PluginTheme;
}

export interface HostUpdateMessage {
  readonly v: typeof PLUGIN_PROTOCOL_VERSION;
  readonly type: "update";
  readonly rev: number;
  readonly source: string;
}

export interface HostThemeMessage {
  readonly v: typeof PLUGIN_PROTOCOL_VERSION;
  readonly type: "theme";
  readonly theme: PluginTheme;
}

export type HostToSandboxMessage = HostInitMessage | HostUpdateMessage | HostThemeMessage;

export interface SandboxReadyMessage {
  readonly v: typeof PLUGIN_PROTOCOL_VERSION;
  readonly type: "ready";
  readonly rev: number;
}

export interface SandboxResizeMessage {
  readonly v: typeof PLUGIN_PROTOCOL_VERSION;
  readonly type: "resize";
  readonly height: number;
}

export interface SandboxProposeMessage {
  readonly v: typeof PLUGIN_PROTOCOL_VERSION;
  readonly type: "propose";
  readonly rev: number;
  readonly body: string;
}

export interface SandboxErrorMessage {
  readonly v: typeof PLUGIN_PROTOCOL_VERSION;
  readonly type: "error";
  readonly message: string;
}

export type SandboxToHostMessage =
  | SandboxReadyMessage
  | SandboxResizeMessage
  | SandboxProposeMessage
  | SandboxErrorMessage;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasExactKeys(record: Record<string, unknown>, expectedKeys: readonly string[]): boolean {
  const keys = Object.keys(record);
  if (keys.length !== expectedKeys.length) {
    return false;
  }
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      return false;
    }
  }
  return true;
}

function isNonNegativeRev(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length <= maxLength;
}

function parseTheme(value: unknown): PluginTheme | null {
  if (!isPlainRecord(value) || !hasExactKeys(value, ["mode", "tokens"])) {
    return null;
  }
  const { mode, tokens: rawTokens } = value;
  if (mode !== "light" && mode !== "dark") {
    return null;
  }
  if (!isPlainRecord(rawTokens)) {
    return null;
  }
  const keys = Object.keys(rawTokens);
  if (keys.length > MAX_THEME_TOKEN_COUNT) {
    return null;
  }
  const tokens: Record<string, string> = {};
  for (const key of keys) {
    if (!THEME_TOKEN_NAME_PATTERN.test(key)) {
      return null;
    }
    const tokenValue = rawTokens[key];
    if (!isBoundedString(tokenValue, MAX_THEME_TOKEN_VALUE_LENGTH)) {
      return null;
    }
    tokens[key] = tokenValue;
  }
  return { mode, tokens };
}

export function parseHostMessage(data: unknown): HostToSandboxMessage | null {
  if (!isPlainRecord(data) || data.v !== PLUGIN_PROTOCOL_VERSION) {
    return null;
  }
  switch (data.type) {
    case "init": {
      if (!hasExactKeys(data, ["v", "type", "rev", "code", "source", "theme"])) {
        return null;
      }
      const theme = parseTheme(data.theme);
      if (
        !isNonNegativeRev(data.rev) ||
        !isBoundedString(data.code, MAX_PLUGIN_TEXT_LENGTH) ||
        !isBoundedString(data.source, MAX_PLUGIN_TEXT_LENGTH) ||
        theme === null
      ) {
        return null;
      }
      return {
        v: PLUGIN_PROTOCOL_VERSION,
        type: "init",
        rev: data.rev,
        code: data.code,
        source: data.source,
        theme,
      };
    }
    case "update": {
      if (!hasExactKeys(data, ["v", "type", "rev", "source"])) {
        return null;
      }
      if (!isNonNegativeRev(data.rev) || !isBoundedString(data.source, MAX_PLUGIN_TEXT_LENGTH)) {
        return null;
      }
      return {
        v: PLUGIN_PROTOCOL_VERSION,
        type: "update",
        rev: data.rev,
        source: data.source,
      };
    }
    case "theme": {
      if (!hasExactKeys(data, ["v", "type", "theme"])) {
        return null;
      }
      const theme = parseTheme(data.theme);
      if (theme === null) {
        return null;
      }
      return {
        v: PLUGIN_PROTOCOL_VERSION,
        type: "theme",
        theme,
      };
    }
    default:
      return null;
  }
}

export function parseSandboxMessage(data: unknown): SandboxToHostMessage | null {
  if (!isPlainRecord(data) || data.v !== PLUGIN_PROTOCOL_VERSION) {
    return null;
  }
  switch (data.type) {
    case "ready": {
      if (!hasExactKeys(data, ["v", "type", "rev"]) || !isNonNegativeRev(data.rev)) {
        return null;
      }
      return { v: PLUGIN_PROTOCOL_VERSION, type: "ready", rev: data.rev };
    }
    case "resize": {
      if (
        !hasExactKeys(data, ["v", "type", "height"]) ||
        typeof data.height !== "number" ||
        !Number.isFinite(data.height) ||
        data.height < 0
      ) {
        return null;
      }
      return { v: PLUGIN_PROTOCOL_VERSION, type: "resize", height: data.height };
    }
    case "propose": {
      if (
        !hasExactKeys(data, ["v", "type", "rev", "body"]) ||
        !isNonNegativeRev(data.rev) ||
        !isBoundedString(data.body, MAX_PLUGIN_TEXT_LENGTH)
      ) {
        return null;
      }
      return { v: PLUGIN_PROTOCOL_VERSION, type: "propose", rev: data.rev, body: data.body };
    }
    case "error": {
      if (
        !hasExactKeys(data, ["v", "type", "message"]) ||
        !isBoundedString(data.message, MAX_ERROR_MESSAGE_LENGTH)
      ) {
        return null;
      }
      return { v: PLUGIN_PROTOCOL_VERSION, type: "error", message: data.message };
    }
    default:
      return null;
  }
}
