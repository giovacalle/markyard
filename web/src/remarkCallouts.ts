export const CALLOUT_LABELS = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
} as const;

export type CalloutType = keyof typeof CALLOUT_LABELS;

export interface ParsedCalloutMarker {
  readonly type: CalloutType;
  readonly title: string;
  /** Number of characters consumed from the start of the input (including optional trailing `\n`). */
  readonly length: number;
}

const MARKER = /^\[!([a-z]+)\][ \t]*([^\n]*)\n?/i;

function isCalloutType(value: string): value is CalloutType {
  return Object.hasOwn(CALLOUT_LABELS, value);
}

/** Parses a leading `[!type] Title` callout marker from a line or text node. */
export function parseCalloutMarker(text: string): ParsedCalloutMarker | null {
  const match = MARKER.exec(text);
  const type = match?.[1].toLowerCase();
  if (!match || type === undefined || !isCalloutType(type)) {
    return null;
  }
  return {
    type,
    title: match[2].trim() || CALLOUT_LABELS[type],
    length: match[0].length,
  };
}
