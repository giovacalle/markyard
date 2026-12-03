import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxItemIndicator,
  ComboboxItemText,
  ComboboxLabel,
  ComboboxList,
  ComboboxTrigger,
} from "@ui-sdk/react/combobox";
import { useId, useMemo, useRef, useState } from "react";
import {
  type AppSettings,
  DEFAULT_SETTINGS,
  type FolderSettingKey,
  parseFolderSetting,
  updateSettings,
  useSettings,
} from "../settings";
import { CheckIcon, ChevronsUpDownIcon, FolderIcon } from "./icons";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip";
import { TOOLTIP_CONTENT_CLASS } from "./tooltipStyles";

export interface FolderPickerProps {
  settingKey: FolderSettingKey;
  label: string;
  placeholder?: string;
  help?: string;
  /** Sorted vault-relative paths of existing folders; filtered by `settingKey`'s rule. */
  folderPaths: readonly string[];
  /** Whether the vault folder index is still loading. */
  loadingFolders?: boolean;
  /**
   * Called with a valid changed value before it is saved: `true` saves it now, `false` keeps the
   * saved value, and a promise holds the draft until it settles the same way.
   */
  beforeSave?: (next: string) => boolean | Promise<boolean>;
}

/**
 * Folder setting picker built on the ui-sdk combobox: lists existing vault folders by path,
 * filters as you type, and accepts not-yet-existing paths validated by `settings.ts`.
 */
export function FolderPicker({
  settingKey,
  label,
  placeholder,
  help,
  folderPaths,
  loadingFolders = false,
  beforeSave,
}: FolderPickerProps) {
  const settings = useSettings();
  const saved = settings[settingKey];
  const fallback = DEFAULT_SETTINGS[settingKey];
  const helpId = useId();
  const errorId = useId();

  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [fieldAnchor, setFieldAnchor] = useState<HTMLDivElement | null>(null);
  const lastCloseReasonRef = useRef<string | null>(null);
  // A `beforeSave` still deciding: the field is read-only and further commits (blur after
  // Enter) are ignored meanwhile, so the value being decided is the one that is saved.
  const decidingRef = useRef(false);
  const [deciding, setDeciding] = useState(false);

  const options = useMemo(
    () => folderPaths.filter((path) => parseFolderSetting(settingKey, path).ok),
    [folderPaths, settingKey],
  );

  const query = draft ?? saved;
  const selectedValue = saved.length > 0 ? saved : null;
  const parsedDraft = draft !== null ? parseFolderSetting(settingKey, draft) : null;
  const error = parsedDraft !== null && !parsedDraft.ok ? parsedDraft.error : null;

  const commitValue = (raw: string): boolean => {
    const parsed = parseFolderSetting(settingKey, raw);
    if (!parsed.ok) {
      return false;
    }
    if (decidingRef.current) {
      return true;
    }
    const next = parsed.normalized;
    const save = (ok: boolean) => {
      if (ok) {
        updateSettings({ [settingKey]: next } as Partial<AppSettings>);
      }
      setDraft(null);
    };
    const decision = beforeSave !== undefined && next !== saved ? beforeSave(next) : true;
    if (typeof decision === "boolean") {
      save(decision);
      return true;
    }
    decidingRef.current = true;
    setDeciding(true);
    decision
      .then(save, () => save(false))
      .finally(() => {
        decidingRef.current = false;
        setDeciding(false);
      });
    return true;
  };

  const emptyMessage = () => {
    if (loadingFolders && options.length === 0) {
      return "Loading folders…";
    }
    if (parsedDraft !== null && parsedDraft.ok && parsedDraft.normalized.length > 0) {
      return `No matching folder. Press Enter to use “${parsedDraft.normalized}”.`;
    }
    if (options.length === 0) {
      return "No folders in vault yet.";
    }
    return "No matching folder.";
  };

  return (
    <div className="space-y-1">
      <Combobox
        allowCustomValue
        readOnly={deciding}
        open={open}
        onOpenChange={(nextOpen, details) => {
          if (!nextOpen) {
            lastCloseReasonRef.current = details.reason;
            if (details.reason === "escape-key") {
              if (!decidingRef.current) {
                setDraft(null);
              }
            } else if (
              (details.reason === "focus-out" || details.reason === "outside-press") &&
              draft !== null
            ) {
              // Commit on focus-out / outside-press (including empty values like vault root, which ui-sdk's commitCustom skips).
              commitValue(draft);
            }
          } else {
            lastCloseReasonRef.current = null;
          }
          setOpen(nextOpen);
        }}
        value={selectedValue}
        onValueChange={(next, details) => {
          if (details.reason === "item-press") {
            if (typeof next !== "string" || !commitValue(next)) {
              details.cancel();
            }
            return;
          }
          if (details.reason === "input-change") {
            if (next === null || lastCloseReasonRef.current === "escape-key") {
              details.cancel();
              return;
            }
            if (typeof next !== "string" || !commitValue(next)) {
              details.cancel();
            }
          }
        }}
        query={query}
        onQueryChange={(nextQuery, details) => {
          if (details.reason === "input-change") {
            setDraft(nextQuery);
            return;
          }
          if (details.reason === "item-press") {
            setDraft(null);
            return;
          }
          // Keep any in-progress (including invalid) draft rather than letting ui-sdk revert it.
          details.cancel();
        }}
        status={loadingFolders && options.length === 0 ? "loading" : "idle"}
      >
        <ComboboxLabel className="block text-sm font-medium text-neutral-800 dark:text-neutral-200">
          {label}
        </ComboboxLabel>
        <div className="flex items-center gap-2">
          <div ref={setFieldAnchor} className="relative flex min-w-0 flex-1 items-center">
            <ComboboxInput
              placeholder={placeholder}
              aria-busy={deciding || undefined}
              aria-invalid={error !== null}
              aria-describedby={error !== null ? errorId : help ? helpId : undefined}
              onBlur={(event) => {
                const nextTarget = event.relatedTarget;
                if (
                  nextTarget instanceof Node &&
                  (fieldAnchor?.contains(nextTarget) ||
                    (nextTarget instanceof Element &&
                      nextTarget.closest('[data-slot="combobox-content"]') !== null))
                ) {
                  return;
                }
                if (draft !== null) {
                  commitValue(draft);
                }
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing) {
                  return;
                }
                if (open && event.currentTarget.getAttribute("aria-activedescendant")) {
                  // Let ui-sdk choose the highlighted option.
                  return;
                }
                event.preventDefault();
                if (draft === null) {
                  if (open) {
                    setOpen(false);
                  }
                  return;
                }
                if (commitValue(draft)) {
                  setOpen(false);
                }
              }}
              className="w-full rounded-lg border border-neutral-300 bg-white py-1.5 pr-8 pl-3 text-sm text-neutral-900 placeholder:text-neutral-400 focus:border-blue-500 focus:outline-2 focus:outline-blue-500/30 aria-invalid:border-red-500 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:placeholder:text-neutral-500"
            />
            <Tooltip type="label">
              <TooltipTrigger
                render={
                  <ComboboxTrigger className="absolute right-1 inline-flex size-6 items-center justify-center rounded-md text-neutral-400 transition-colors hover:bg-neutral-100 hover:text-neutral-700 dark:text-neutral-500 dark:hover:bg-neutral-800 dark:hover:text-neutral-200" />
                }
              >
                <ChevronsUpDownIcon className="size-3.5" />
              </TooltipTrigger>
              <TooltipContent className={TOOLTIP_CONTENT_CLASS}>
                Show {label.toLowerCase()} options
              </TooltipContent>
            </Tooltip>
          </div>
          {saved !== fallback && draft === null && (
            <button
              type="button"
              aria-label={`Reset ${label.toLowerCase()}`}
              onClick={() => updateSettings({ [settingKey]: fallback } as Partial<AppSettings>)}
              className="shrink-0 rounded-lg border border-neutral-300 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
            >
              Reset
            </button>
          )}
        </div>
        <ComboboxContent
          anchor={fieldAnchor}
          side="bottom"
          align="start"
          sideOffset={4}
          className="z-50 max-h-60 min-w-(--anchor-width) overflow-y-auto rounded-xl border border-neutral-200 bg-white p-1 text-neutral-900 shadow-lg outline-none dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-100"
        >
          <ComboboxEmpty className="px-2.5 py-2 text-xs text-neutral-500 dark:text-neutral-400">
            {emptyMessage()}
          </ComboboxEmpty>
          <ComboboxList>
            {options.map((path) => (
              <ComboboxItem
                key={path}
                value={path}
                label={path}
                className="flex cursor-default items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm text-neutral-700 outline-none select-none data-highlighted:bg-neutral-100 data-highlighted:text-neutral-950 data-selected:font-medium data-selected:text-neutral-950 dark:text-neutral-200 dark:data-highlighted:bg-neutral-800 dark:data-highlighted:text-neutral-50 dark:data-selected:text-neutral-50"
              >
                <FolderIcon className="size-3.5 shrink-0 text-neutral-400 dark:text-neutral-500" />
                <ComboboxItemText className="min-w-0 flex-1 truncate">
                  {(state) =>
                    state.segments.map((segment, index) =>
                      segment.match ? (
                        <mark
                          key={index}
                          className="bg-transparent font-semibold text-neutral-950 dark:text-neutral-50"
                        >
                          {segment.text}
                        </mark>
                      ) : (
                        segment.text
                      ),
                    )
                  }
                </ComboboxItemText>
                <ComboboxItemIndicator className="shrink-0 text-blue-600 dark:text-blue-400">
                  <CheckIcon className="size-3.5" />
                </ComboboxItemIndicator>
              </ComboboxItem>
            ))}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
      {error !== null ? (
        <p id={errorId} role="alert" className="text-xs text-red-600 dark:text-red-400">
          {error}
        </p>
      ) : (
        help && (
          <p id={helpId} className="text-xs text-neutral-500 dark:text-neutral-400">
            {help}
          </p>
        )
      )}
    </div>
  );
}
