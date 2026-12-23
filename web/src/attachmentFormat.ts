import type { AttachmentItem } from "./api";

/** `1.2 MB`-style size, or `null` when Drive reported none. */
export function formatBytes(size: number | undefined): string | null {
  if (size === undefined || !Number.isFinite(size) || size < 0) {
    return null;
  }
  if (size < 1024) {
    return `${size} B`;
  }
  const units = ["KB", "MB", "GB"];
  let value = size / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

function formatTime(time: string | undefined): string | null {
  if (time === undefined) {
    return null;
  }
  const date = new Date(time);
  return Number.isNaN(date.getTime())
    ? null
    : date.toLocaleString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
}

/** `image/png` → `PNG`. */
function imageKind(mimeType: string): string {
  const subtype = mimeType.split("/")[1] ?? mimeType;
  return subtype.toUpperCase();
}

/** The labelled detail rows of an image; `null` marks a value the vault did not report. */
export function attachmentDetails(item: AttachmentItem): [label: string, value: string | null][] {
  return [
    ["Type", imageKind(item.mimeType)],
    ["Size", formatBytes(item.size)],
    ["Uploaded", formatTime(item.createdTime)],
    ["Modified", formatTime(item.modifiedTime)],
  ];
}
