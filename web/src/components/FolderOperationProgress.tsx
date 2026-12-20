import { Progress, ProgressIndicator, ProgressLabel, ProgressTrack } from "@ui-sdk/react/progress";
import { useFolderProgress, type FolderOperationKind } from "../folderProgress";

function progressText(kind: FolderOperationKind, processed: number): string {
  const verb = kind === "move" ? "Moving" : kind === "rename" ? "Renaming" : "Deleting";
  if (processed <= 0) {
    return `${verb} folder…`;
  }
  const unit = processed === 1 ? "item" : "items";
  return `${verb} folder… ${processed} ${unit}`;
}

/** Floating indeterminate progress card shown while a batched S3 folder operation is running. */
export function FolderOperationProgress() {
  const state = useFolderProgress();
  if (state === null) {
    return null;
  }

  return (
    <div
      data-slot="folder-operation-progress"
      aria-live="polite"
      className="pointer-events-none fixed right-4 bottom-4 z-50 w-72 max-w-[calc(100vw-2rem)] rounded-xl border border-neutral-200 bg-white/95 p-3.5 text-neutral-900 shadow-lg backdrop-blur-xs dark:border-neutral-800 dark:bg-neutral-900/95 dark:text-neutral-100"
    >
      <Progress value={null} className="space-y-2">
        <ProgressLabel className="block text-xs font-medium text-neutral-700 dark:text-neutral-200">
          {progressText(state.kind, state.processed)}
        </ProgressLabel>
        <ProgressTrack className="relative h-1.5 w-full overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-800">
          <ProgressIndicator className="h-full w-2/5 rounded-full bg-blue-600 animate-folder-progress motion-reduce:w-full motion-reduce:animate-none dark:bg-blue-500" />
        </ProgressTrack>
      </Progress>
    </div>
  );
}
