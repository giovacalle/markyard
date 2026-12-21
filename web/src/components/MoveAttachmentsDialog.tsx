import type { QueryClient } from "@tanstack/react-query";
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@ui-sdk/react/alert-dialog";
import {
  createToaster,
  Toast,
  ToastAction,
  ToastClose,
  ToastRegion,
  ToastTitle,
} from "@ui-sdk/react/toast";
import {
  type AttachmentsMoveOffer,
  describeAttachmentsMove,
  retryOffer,
  runAttachmentsMove,
} from "../attachmentsMove";
import { useId } from "react";
import type { OpsQueue } from "../opsQueue";
import { CloseIcon } from "./icons";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip";
import { TOOLTIP_CONTENT_CLASS } from "./tooltipStyles";

export type MoveAttachmentsChoice = "move" | "leave" | "cancel";

const BUTTON_CLASS =
  "rounded-lg border border-neutral-300 bg-white px-3 py-1.5 text-sm font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800";

const PATH_CLASS =
  "rounded bg-neutral-100 px-1 py-0.5 font-mono text-xs text-neutral-800 dark:bg-neutral-800 dark:text-neutral-200";

/**
 * Asks what to do with the old attachments folder's contents when the Attachments path changes:
 * Move them, leave them where they are (save only), or Cancel (keep the old setting).
 */
export function MoveAttachmentsDialog({
  offer,
  onChoose,
}: {
  offer: AttachmentsMoveOffer | null;
  onChoose: (choice: MoveAttachmentsChoice) => void;
}) {
  const nestedId = useId();
  if (offer === null) {
    return null;
  }
  const items = `${offer.count} item${offer.count === 1 ? "" : "s"}`;
  const them = offer.count === 1 ? "it" : "them";
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onChoose("cancel");
        }
      }}
    >
      <AlertDialogBackdrop className="fixed inset-0 z-50 bg-neutral-950/30" />
      <AlertDialogContent className="fixed top-1/2 left-1/2 z-50 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 rounded-xl border border-neutral-200 bg-white p-6 text-neutral-900 shadow-xl outline-none dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-100">
        <div className="space-y-4">
          <div className="space-y-1">
            <AlertDialogTitle className="text-base font-semibold">
              Move attachments?
            </AlertDialogTitle>
            <AlertDialogDescription className="text-sm text-neutral-500 dark:text-neutral-400">
              <code className={PATH_CLASS}>{offer.fromPath}</code> has {items}. Move {them} to{" "}
              <code className={PATH_CLASS}>{offer.toPath}</code>? Notes keep showing {them} either
              way.
            </AlertDialogDescription>
          </div>
          {offer.kept.length > 0 && (
            <ul className="space-y-0.5 text-sm text-neutral-600 dark:text-neutral-300">
              {offer.kept.map((child) => (
                <li key={child.id}>
                  <code className={PATH_CLASS}>{child.name}</code> stays: it holds your{" "}
                  {child.label}.
                </li>
              ))}
            </ul>
          )}
          {offer.nested && (
            <p id={nestedId} className="text-sm text-amber-700 dark:text-amber-400">
              The new folder is inside the old one, so {offer.count === 1 ? "it" : "they"} cannot be
              moved there.
            </p>
          )}
          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <button type="button" className={BUTTON_CLASS} onClick={() => onChoose("cancel")}>
              Cancel
            </button>
            <button type="button" className={BUTTON_CLASS} onClick={() => onChoose("leave")}>
              Leave them where they are
            </button>
            <button
              type="button"
              disabled={offer.nested}
              aria-describedby={offer.nested ? nestedId : undefined}
              onClick={() => onChoose("move")}
              className="rounded-lg bg-blue-600 px-3.5 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50 dark:bg-blue-600 dark:hover:bg-blue-500"
            >
              Move
            </button>
          </div>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** App-wide queue for move notices: a move outlives the Settings dialog that started it. */
const notices = createToaster({ duration: 6000 });
const queuedMoveCleanups = new Map<string, () => void>();
let runs = 0;

function isQueuedMoveActive(opsQueue: OpsQueue, opId: string): boolean {
  const entry = opsQueue.getSnapshot().ops.find((item) => item.op.opId === opId);
  if (entry === undefined) {
    return false;
  }
  return entry.state.status !== "error" || entry.state.retry !== undefined;
}

/**
 * Shows a non-blocking notice for a queued move and clears it automatically once `opId` syncs,
 * is discarded, or enters a terminal error state. Shows nothing when `opId` is undefined: the
 * move cancelled out against a queued one, so nothing is left to wait for.
 */
export function showMoveQueued(
  opsQueue: OpsQueue,
  opId: string | undefined,
  name: string,
  toPath?: string,
): void {
  if (opId === undefined) {
    return;
  }

  const dest = toPath !== undefined ? ` to ${toPath}` : "";
  const offline = typeof navigator !== "undefined" && !navigator.onLine;
  const title = offline
    ? `“${name}” will move${dest} when you are back online`
    : `“${name}” will move${dest} once the server responds`;

  const id = `move-queued-${opId}`;
  queuedMoveCleanups.get(id)?.();
  queuedMoveCleanups.delete(id);

  if (!isQueuedMoveActive(opsQueue, opId)) {
    return;
  }

  notices.info(title, { id, duration: Infinity });

  const cleanup = () => {
    unsubscribe();
    queuedMoveCleanups.delete(id);
  };
  const syncNotice = () => {
    if (!isQueuedMoveActive(opsQueue, opId)) {
      cleanup();
      notices.dismiss(id);
    }
  };
  const unsubscribe = opsQueue.subscribe(syncNotice);
  queuedMoveCleanups.set(id, cleanup);
  // Check once after subscribing in case the op drained before the listener attached.
  syncNotice();
}

/** Reports that a queued trash of the old attachments folder stood down: Drive still lists items in it. */
export function showAttachmentsFolderKept(folderName: string): void {
  notices.warning(`Kept ${folderName}: it still had items in it`, { duration: Infinity });
}

/** Closes every move notice, e.g. when they no longer describe the current vault. */
export function dismissAttachmentsMoveNotices(): void {
  for (const cleanup of queuedMoveCleanups.values()) {
    cleanup();
  }
  queuedMoveCleanups.clear();
  notices.dismiss();
}

/**
 * Runs an accepted move in the background with a progress notice that turns into the result:
 * moved and failed counts, with a Retry for the failures.
 */
export function startAttachmentsMove(
  queryClient: QueryClient,
  opsQueue: OpsQueue,
  offer: AttachmentsMoveOffer,
  driveWording: boolean,
): Promise<void> {
  const items = `${offer.count} attachment${offer.count === 1 ? "" : "s"}`;
  // A fresh id per run: Retry closes the previous notice, which must not swallow this one.
  runs += 1;
  const id = `attachments-move-${runs}`;
  notices.loading(`Moving ${items} to ${offer.toPath}…`, { id });
  return runAttachmentsMove(queryClient, opsQueue, offer).then(
    (result) => {
      const title = describeAttachmentsMove(result, driveWording);
      if (result.failedCount > 0) {
        notices.update(id, {
          title,
          type: "error",
          duration: Infinity,
          action: {
            label: "Retry",
            onAction: () => {
              void startAttachmentsMove(
                queryClient,
                opsQueue,
                retryOffer(offer, result),
                driveWording,
              );
            },
          },
        });
      } else {
        notices.update(id, {
          title,
          type: result.keptOldFolder === "not_empty" ? "warning" : "success",
          duration: result.keptOldFolder === "not_empty" ? Infinity : 6000,
        });
      }
    },
    () => {
      notices.update(id, {
        title: "Unable to move the attachments. The old folder was kept.",
        type: "error",
        duration: Infinity,
      });
    },
  );
}

/** Where move notices show; rendered once near the app root. */
export function AttachmentsMoveNotices() {
  return (
    <ToastRegion
      toaster={notices}
      side="bottom"
      align="end"
      className="bottom-4 flex flex-col items-end px-4"
    >
      {(item) => (
        <Toast className="mb-2 flex max-w-sm items-center gap-3 rounded-lg bg-white px-3 py-2 text-sm text-neutral-800 shadow-lg ring-1 ring-neutral-200 transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0 data-[type=error]:ring-red-300 dark:bg-neutral-900 dark:text-neutral-100 dark:ring-neutral-700 dark:data-[type=error]:ring-red-800">
          <ToastTitle className="min-w-0 flex-1" />
          {item.action !== undefined && (
            <ToastAction className="shrink-0 rounded-md border border-neutral-300 px-2 py-1 text-xs font-medium hover:bg-neutral-50 dark:border-neutral-700 dark:hover:bg-neutral-800" />
          )}
          {item.type !== "loading" && (
            <Tooltip type="label">
              <TooltipTrigger
                render={
                  <ToastClose className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800" />
                }
              >
                <CloseIcon className="size-3.5" />
              </TooltipTrigger>
              <TooltipContent className={TOOLTIP_CONTENT_CLASS}>Dismiss</TooltipContent>
            </Tooltip>
          )}
        </Toast>
      )}
    </ToastRegion>
  );
}
