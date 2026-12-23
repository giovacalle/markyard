import type { QueryClient } from "@tanstack/react-query";
import { fetchContent, isNotFound } from "./api";
import type { DriveChanges } from "./driveChanges";
import {
  deleteCachedRemoteFile,
  ownPendingVersion,
  readCachedFile,
  readSyncedFile,
  writeCachedRemoteFile,
} from "./localCache";
import { isLocalId } from "./localIds";
import type { SyncQueue } from "./syncQueue";

/** The content query of an open note: the server's text, or this device's when that one is newer. */
export async function loadNoteContent(
  fileId: string,
  signal: AbortSignal,
  {
    queryClient,
    syncQueue,
    driveChanges,
  }: {
    queryClient: QueryClient;
    syncQueue: SyncQueue;
    driveChanges?: DriveChanges | null;
  },
): Promise<{ text: string; revision: string }> {
  if (isLocalId(fileId)) {
    return (await readCachedFile(fileId)) ?? { text: "", revision: "" };
  }
  const generation = syncQueue.writeGeneration(fileId);
  const readShown = () =>
    queryClient.getQueryData<{ text: string; revision: string }>(["files", fileId, "content"]);
  // A local edit was queued or discarded, or an upload landed, while this read was in flight:
  // Drive's answer may predate it, so keep what is saved locally instead of reverting to it.
  const readNewer = () =>
    syncQueue.writeGeneration(fileId) === generation ? undefined : readShown();
  try {
    const known = driveChanges?.takeReportedContent(fileId) ?? (await readSyncedFile(fileId));
    const fresh = await fetchContent(fileId, signal, known);
    const newer = readNewer();
    if (newer !== undefined) {
      return newer;
    }
    const pending = await writeCachedRemoteFile(
      fileId,
      fresh.text,
      fresh.revision,
      readShown()?.text,
    );
    const newerStill = readNewer();
    if (newerStill !== undefined) {
      return newerStill;
    }
    if (pending !== undefined) {
      return { text: pending.text, revision: pending.baseRevision };
    }
    syncQueue.observeRemoteRevision(fileId, fresh.revision, fresh.text);
    return fresh;
  } catch (err) {
    if (isNotFound(err)) {
      const newer = readNewer();
      if (newer !== undefined) {
        return newer;
      }
      const shown = readShown();
      const pending = ownPendingVersion(await deleteCachedRemoteFile(fileId), shown?.text);
      if (pending !== undefined) {
        return { text: pending.text, revision: pending.baseRevision };
      }
    }
    throw err;
  }
}
