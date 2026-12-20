// `GET /api/vault/index`: every live folder and Markdown file under the root folder in one call,
// so the web app can sync the whole vault offline and resolve any item's folder path locally.
// Folders are listed level by level with bounded concurrency; a visited set makes a Drive folder
// cycle harmless, and caps keep one request bounded (the answer then says `truncated`).

import * as Effect from "effect/Effect";

import { isAllowlistedImageName } from "../domain/attachments.ts";
import { VaultStore, type StoreFailure } from "./ports.ts";

/** How many folders are listed at once. */
export const INDEX_CONCURRENCY = 4;
export const MAX_INDEX_FOLDERS = 500;
export const MAX_INDEX_FILES = 10_000;

export interface IndexEntry {
  readonly id: string;
  readonly name: string;
  readonly parentId: string;
  readonly modifiedTime: string;
}

export interface ImageIndexEntry extends IndexEntry {
  readonly createdTime?: string;
}

export interface VaultIndex {
  readonly rootId: string;
  readonly folders: ReadonlyArray<IndexEntry>;
  readonly files: ReadonlyArray<IndexEntry>;
  readonly images: ReadonlyArray<ImageIndexEntry>;
  readonly truncated: boolean;
}

export const vaultIndex = (
  rootFolderId: string,
): Effect.Effect<VaultIndex, StoreFailure, VaultStore> =>
  Effect.gen(function* () {
    const store = yield* VaultStore;
    const seen = new Set([rootFolderId]);
    const folders: Array<IndexEntry> = [];
    const files: Array<IndexEntry> = [];
    const images: Array<ImageIndexEntry> = [];
    let truncated = false;
    let level = [rootFolderId];
    while (level.length > 0) {
      const listings = yield* Effect.forEach(level, (id) => store.listChildren(id), {
        concurrency: INDEX_CONCURRENCY,
      });
      const next: Array<string> = [];
      for (const [i, children] of listings.entries()) {
        const parentId = level[i]!;
        for (const { id, name, kind, modifiedTime, createdTime, live, blob } of children) {
          if (!live || seen.has(id)) continue;
          if (kind === "folder") {
            if (folders.length >= MAX_INDEX_FOLDERS) {
              truncated = true;
              continue;
            }
            seen.add(id);
            folders.push({ id, name, parentId, modifiedTime });
            next.push(id);
          } else if (kind === "markdown") {
            if (files.length + images.length >= MAX_INDEX_FILES) {
              truncated = true;
              continue;
            }
            seen.add(id);
            files.push({ id, name, parentId, modifiedTime });
          } else if (blob && isAllowlistedImageName(name)) {
            if (files.length + images.length >= MAX_INDEX_FILES) {
              truncated = true;
              continue;
            }
            seen.add(id);
            images.push({
              id,
              name,
              parentId,
              modifiedTime,
              ...(createdTime === undefined ? {} : { createdTime }),
            });
          }
        }
      }
      level = next;
    }
    return { rootId: rootFolderId, folders, files, images, truncated };
  });
