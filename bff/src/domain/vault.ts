// Backend-neutral vault item types and pure helpers shared across VaultStore adapters and use cases.

import type { Kind, Node } from "./drive.ts";

/** One file or folder as the `VaultStore` port reports it. */
export interface VaultItem {
  readonly id: string;
  readonly name: string;
  readonly kind: Kind;
  readonly modifiedTime: string;
  readonly parents: ReadonlyArray<string>;
  readonly live: boolean;
  readonly blob: boolean;
}

/** Revision metadata of a note checked before streaming its bytes (ADR 0002). */
export interface NoteRevision {
  readonly etag: string;
  readonly size: string | undefined;
  readonly readable: boolean;
}

/** A created or updated note along with its new revision tag. */
export interface NodeWithEtag {
  readonly node: Node;
  readonly etag: string;
}

/** An upload body: bytes in memory, or a raw Web stream of a known length. */
export type UploadBody =
  | Uint8Array
  | { readonly stream: ReadableStream<Uint8Array>; readonly length: number };

/** A metadata change to an item: a new name, a move to another parent, or both. */
export interface ItemChange {
  readonly name?: string | undefined;
  readonly move?: { readonly to: string; readonly from: ReadonlyArray<string> } | undefined;
}

/** A live folder: the only item whose children can be listed or mutated as a folder. */
export const isLiveFolderItem = (item: VaultItem): boolean => item.live && item.kind === "folder";

/** A live blob file (not trashed, not a folder, not a non-blob native document). */
export const isLiveFileItem = (item: VaultItem): boolean => item.live && item.blob;

/** Wire representation of a vault item. Key order matches `Node`. */
export const nodeOf = (item: Pick<VaultItem, "id" | "name" | "kind" | "modifiedTime">): Node => ({
  id: item.id,
  name: item.name,
  kind: item.kind,
  modifiedTime: item.modifiedTime,
});

/** Primary parent id of a vault item, if any. */
export const parentOf = (item: Pick<VaultItem, "parents">): string | undefined => item.parents[0];
