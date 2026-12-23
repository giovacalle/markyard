import { useEffect, useState } from "react";
import { onStoredNotesChange, pendingVersions, readPendingWrite } from "./localCache";
import { useSyncQueue } from "./syncQueue";

/**
 * The unsent text of note `fileId` that another tab stored without knowing of the text this tab
 * last loaded or saved, `ownText`. `undefined` when there is none to merge.
 */
export function useOtherTabEdit(fileId: string, ownText: string): string | undefined {
  const syncQueue = useSyncQueue();
  const [otherText, setOtherText] = useState<string>();

  useEffect(() => {
    let latest = 0;
    const read = async () => {
      const turn = (latest += 1);
      // Until this tab's own edit is stored, its previous one would pass for another tab's.
      await syncQueue.settleWrites([fileId]);
      const row = await readPendingWrite(fileId);
      if (turn !== latest) {
        return;
      }
      const other = row?.diverged
        ? pendingVersions(row).find((version) => version.text !== ownText)
        : undefined;
      setOtherText(other?.text);
    };
    void read();
    const unsubscribe = onStoredNotesChange((ids) => {
      if (ids === null || ids.includes(fileId)) {
        void read();
      }
    });
    return () => {
      latest = -1;
      unsubscribe();
    };
  }, [fileId, ownText, syncQueue]);

  return otherText;
}
