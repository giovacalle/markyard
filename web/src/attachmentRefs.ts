// Markdown references to Drive attachments (`/api/files/<id>/blob`, see `uploadAttachment`).

/** The same-origin URL an attachment is served from. */
export function attachmentUrl(id: string): string {
  return `/api/files/${encodeURIComponent(id)}/blob`;
}

/**
 * A small preview of an attachment, `size` pixels on its longest edge: Drive's thumbnail through
 * the BFF (a few KB), or the original while Drive has none yet. GIFs come back as a still frame.
 */
export function attachmentThumbUrl(id: string, size: number): string {
  return `/api/files/${encodeURIComponent(id)}/thumb?size=${size}`;
}

/** Thumbnail URL when the backend supports thumbnails, otherwise the full blob URL. */
export function attachmentPreviewUrl(id: string, size: number, thumbnails: boolean): string {
  return thumbnails ? attachmentThumbUrl(id, size) : attachmentUrl(id);
}

const ID = String.raw`([^\s/?#)>"'\\]+)`;
/** Any reference to a blob URL (images, links, bare URLs); group 1: id. */
const BLOB_URL = new RegExp(String.raw`/api/files/${ID}/blob\b`, "g");

function decodeId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Every attachment id `text` references through a blob URL, in first-occurrence order. */
export function attachmentIdsIn(text: string): Set<string> {
  const ids = new Set<string>();
  if (!text.includes("/api/files/")) {
    return ids;
  }
  for (const match of text.matchAll(BLOB_URL)) {
    ids.add(decodeId(match[1]));
  }
  return ids;
}
