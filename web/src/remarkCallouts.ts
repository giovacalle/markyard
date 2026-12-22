export const CALLOUT_LABELS = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
} as const;

export type CalloutType = keyof typeof CALLOUT_LABELS;

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  data?: Record<string, unknown>;
}

export interface ParsedCalloutMarker {
  readonly type: CalloutType;
  readonly title: string;
  /** Number of characters consumed from the start of the input (including optional trailing `\n`). */
  readonly length: number;
}

const MARKER = /^\[!([a-z]+)\][ \t]*([^\n]*)\n?/i;

export function isCalloutType(value: string): value is CalloutType {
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

function toCallout(blockquote: MdNode): void {
  const paragraph = blockquote.children?.[0];
  const text = paragraph?.type === "paragraph" ? paragraph.children?.[0] : undefined;
  const parsed = text?.type === "text" ? parseCalloutMarker(text.value ?? "") : null;
  if (!paragraph?.children || !text || parsed === null) {
    return;
  }

  text.value = (text.value ?? "").slice(parsed.length);
  if (text.value.length === 0) {
    paragraph.children.shift();
  }
  if (paragraph.children.length === 0) {
    blockquote.children?.shift();
  }
  blockquote.data = {
    ...blockquote.data,
    hName: "div",
    hProperties: {
      className: ["callout", `callout-${parsed.type}`],
      dataCallout: parsed.type,
      dataCalloutTitle: parsed.title,
    },
  };
}

function visit(node: MdNode): void {
  for (const child of node.children ?? []) {
    if (child.type === "blockquote") {
      toCallout(child);
    }
    visit(child);
  }
}

/** Turns GitHub/Obsidian alert blockquotes (`> [!NOTE] Title`) into callout containers. */
export function remarkCallouts() {
  return (tree: MdNode) => visit(tree);
}
