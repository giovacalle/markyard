import { useEffect, useRef, useState } from "react";
import {
  ApiError,
  DEFAULT_ATTACHMENTS_FOLDER,
  exportAttachmentTags,
  type ExportAttachmentTagsResult,
} from "../api";
import { useOnlineStatus } from "../useOnlineStatus";

interface ExportAttachmentTagsProps {
  attachmentsFolder: string;
}

function folderDisplayName(folder: string): string {
  const trimmed = folder.trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_ATTACHMENTS_FOLDER;
}

function formatOutcome(folder: string, result: ExportAttachmentTagsResult): string {
  if (result.folderId === null) {
    return `No “${folder}” folder found.`;
  }
  if (result.exported === 0) {
    return `No images found in “${folder}”.`;
  }
  const count = `${result.exported} ${result.exported === 1 ? "image" : "images"}`;
  if (result.changed) {
    return `Exported tags for ${count} to ${folder}/.markyard-attachments.json.`;
  }
  return `${folder}/.markyard-attachments.json is already up to date (${count}).`;
}

export function ExportAttachmentTags({ attachmentsFolder }: ExportAttachmentTagsProps) {
  const online = useOnlineStatus();
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState<{ text: string; isError: boolean } | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setStatus(null);
  }, [attachmentsFolder]);

  const folderLabel = folderDisplayName(attachmentsFolder);
  const disabled = !online || running;

  const handleExport = async () => {
    setRunning(true);
    setStatus(null);
    try {
      const result = await exportAttachmentTags(attachmentsFolder);
      if (mountedRef.current) {
        setStatus({ text: formatOutcome(folderLabel, result), isError: false });
      }
    } catch (error) {
      if (mountedRef.current) {
        const message =
          error instanceof ApiError && error.message.length > 0
            ? error.message
            : "Could not export attachment tags.";
        setStatus({ text: message, isError: true });
      }
    } finally {
      if (mountedRef.current) {
        setRunning(false);
      }
    }
  };

  const liveMessage = running ? "Exporting attachment tags…" : (status?.text ?? null);

  return (
    <div className="space-y-2 border-t border-neutral-200 pt-3 dark:border-neutral-800">
      <div className="flex items-center justify-between gap-3">
        <span className="min-w-0">
          <span className="block text-sm font-medium text-neutral-800 dark:text-neutral-200">
            Export attachment tags
          </span>
          <span className="block text-xs text-neutral-500 dark:text-neutral-400">
            {online
              ? `Write Drive tags and upload times for “${folderLabel}” into .markyard-attachments.json without changing Drive metadata.`
              : "Requires an internet connection."}
          </span>
        </span>
        <button
          type="button"
          disabled={disabled}
          title={!online ? "Connect to the internet to run this action." : undefined}
          onClick={() => void handleExport()}
          className="shrink-0 rounded-lg border border-neutral-300 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-50 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
        >
          {running ? "Exporting…" : "Export tags"}
        </button>
      </div>
      <p
        role="status"
        aria-live="polite"
        data-testid="export-attachment-tags-status"
        className={
          liveMessage === null
            ? "sr-only"
            : status?.isError
              ? "text-xs text-red-700 dark:text-red-300"
              : "text-xs text-neutral-600 dark:text-neutral-300"
        }
      >
        {liveMessage ?? ""}
      </p>
    </div>
  );
}
