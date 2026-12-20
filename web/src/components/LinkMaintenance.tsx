import type { QueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
  formatLinkMaintenanceSummary,
  runConvertLegacyLinks,
  runRepairLinks,
  type LinkMaintenanceProgress,
  type LinkMaintenanceResult,
} from "../linkMaintenance";
import type { SyncQueue } from "../syncQueue";
import { useOnlineStatus } from "../useOnlineStatus";

interface LinkMaintenanceProps {
  queryClient: QueryClient;
  syncQueue: SyncQueue;
  attachmentsFolder: string;
}

type ActionKind = "convert" | "repair";

export function LinkMaintenance({
  queryClient,
  syncQueue,
  attachmentsFolder,
}: LinkMaintenanceProps) {
  const online = useOnlineStatus();
  const [confirming, setConfirming] = useState<ActionKind | null>(null);
  const [running, setRunning] = useState<ActionKind | null>(null);
  const [progress, setProgress] = useState<LinkMaintenanceProgress | null>(null);
  const [result, setResult] = useState<LinkMaintenanceResult | null>(null);
  const mountedRef = useRef(true);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRefs = useRef<Partial<Record<ActionKind, HTMLButtonElement | null>>>({});
  const returnFocusTo = useRef<ActionKind | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (confirming !== null || running !== null || returnFocusTo.current === null) {
      return;
    }
    const target = returnFocusTo.current;
    returnFocusTo.current = null;
    const active = document.activeElement;
    if (active === null || active === document.body || containerRef.current?.contains(active)) {
      triggerRefs.current[target]?.focus();
    }
  }, [confirming, running]);

  const isBusy = running !== null;
  const disabled = !online || isBusy;

  const runAction = async (kind: ActionKind) => {
    setConfirming(null);
    setRunning(kind);
    setResult(null);
    setProgress({
      phase: "index",
      completed: 0,
      total: 0,
      message: "Loading vault index…",
    });
    const ctx = {
      queryClient,
      syncQueue,
      attachmentsFolder,
      onProgress: (next: LinkMaintenanceProgress) => {
        if (mountedRef.current) {
          setProgress(next);
        }
      },
    };
    try {
      const outcome =
        kind === "convert" ? await runConvertLegacyLinks(ctx) : await runRepairLinks(ctx);
      if (mountedRef.current) {
        setResult(outcome);
      }
    } finally {
      if (mountedRef.current) {
        setRunning(null);
        setProgress(null);
      }
    }
  };

  const liveMessage =
    running !== null
      ? (progress?.message ?? "Working…")
      : result !== null
        ? formatLinkMaintenanceSummary(result)
        : null;

  return (
    <div
      ref={containerRef}
      className="space-y-3 border-t border-neutral-200 pt-3 dark:border-neutral-800"
    >
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-3">
          <span className="min-w-0">
            <span className="block text-sm font-medium text-neutral-800 dark:text-neutral-200">
              Legacy attachment links
            </span>
            <span className="block text-xs text-neutral-500 dark:text-neutral-400">
              {online
                ? "Rename duplicate attachments and convert /api/files/… image links into relative paths."
                : "Requires an internet connection."}
            </span>
          </span>
          {confirming !== "convert" && (
            <button
              ref={(el) => {
                triggerRefs.current.convert = el;
              }}
              type="button"
              disabled={disabled}
              title={!online ? "Connect to the internet to run this action." : undefined}
              onClick={() => {
                returnFocusTo.current = "convert";
                setResult(null);
                setConfirming("convert");
              }}
              className="shrink-0 rounded-lg border border-neutral-300 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-50 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
            >
              {running === "convert" ? "Converting…" : "Convert legacy links"}
            </button>
          )}
        </div>
        {confirming === "convert" && (
          <div
            role="group"
            aria-label="Confirm converting legacy attachment links"
            className="flex items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200"
          >
            <span>
              Rename duplicate attachments and convert legacy image links across the vault?
            </span>
            <span className="flex shrink-0 gap-1.5">
              <button
                type="button"
                autoFocus
                disabled={isBusy}
                onClick={() => setConfirming(null)}
                className="rounded-md px-2 py-1 font-medium hover:bg-amber-100 disabled:opacity-50 dark:hover:bg-amber-900/50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={disabled}
                onClick={() => void runAction("convert")}
                className="rounded-md bg-amber-700 px-2 py-1 font-semibold text-white hover:bg-amber-800 disabled:opacity-50"
              >
                Convert links
              </button>
            </span>
          </div>
        )}
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-3">
          <span className="min-w-0">
            <span className="block text-sm font-medium text-neutral-800 dark:text-neutral-200">
              Repair attachment links
            </span>
            <span className="block text-xs text-neutral-500 dark:text-neutral-400">
              {online
                ? "Rewrite fallback image references into direct note-relative paths."
                : "Requires an internet connection."}
            </span>
          </span>
          {confirming !== "repair" && (
            <button
              ref={(el) => {
                triggerRefs.current.repair = el;
              }}
              type="button"
              disabled={disabled}
              title={!online ? "Connect to the internet to run this action." : undefined}
              onClick={() => {
                returnFocusTo.current = "repair";
                setResult(null);
                setConfirming("repair");
              }}
              className="shrink-0 rounded-lg border border-neutral-300 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 disabled:opacity-50 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
            >
              {running === "repair" ? "Repairing…" : "Repair links"}
            </button>
          )}
        </div>
        {confirming === "repair" && (
          <div
            role="group"
            aria-label="Confirm repairing attachment links"
            className="flex items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200"
          >
            <span>
              Rewrite fallback image references into note-relative paths across the vault?
            </span>
            <span className="flex shrink-0 gap-1.5">
              <button
                type="button"
                autoFocus
                disabled={isBusy}
                onClick={() => setConfirming(null)}
                className="rounded-md px-2 py-1 font-medium hover:bg-amber-100 disabled:opacity-50 dark:hover:bg-amber-900/50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={disabled}
                onClick={() => void runAction("repair")}
                className="rounded-md bg-amber-700 px-2 py-1 font-semibold text-white hover:bg-amber-800 disabled:opacity-50"
              >
                Repair now
              </button>
            </span>
          </div>
        )}
      </div>

      <p
        role="status"
        aria-live="polite"
        data-testid="link-maintenance-status"
        className={
          liveMessage === null
            ? "sr-only"
            : result?.status === "error" || result?.status === "aborted"
              ? "text-xs text-red-700 dark:text-red-300"
              : "text-xs text-neutral-600 dark:text-neutral-300"
        }
      >
        {liveMessage ?? ""}
      </p>
    </div>
  );
}
