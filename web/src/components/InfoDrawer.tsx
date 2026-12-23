import { useQuery } from "@tanstack/react-query";
import { memo, type RefObject, useDeferredValue, useMemo, useRef, useState } from "react";
import { fetchAttachments } from "../api";
import { attachmentPreviewUrl } from "../attachmentRefs";
import type { ImageResolver } from "../attachmentResolver";
import { collectKnownTags } from "../attachmentTags";
import { useCapabilities } from "../capabilities";
import { extractHeadings, type HeadingItem } from "../commandSearch";
import { documentStats } from "../documentStats";
import { extractFrontmatterTags, type Frontmatter } from "../frontmatter";
import { findBacklinks } from "../linkIndex";
import {
  type AttachmentRef,
  extractAttachmentRefs,
  removeAttachmentRefs,
} from "../noteAttachments";
import { usePkm } from "../pkm";
import { useSettings } from "../settings";
import { useVaultDocuments } from "../useVaultDocuments";
import { noteStem } from "../wikilinks";
import { attachmentsQueryKey, AttachmentThumb, RemoveAttachmentDialog } from "./AttachmentDialogs";
import { AttachmentInfoDialog } from "./AttachmentTags";
import { CloseIcon, HistoryIcon, TrashIcon } from "./icons";
import { IconTooltip } from "./IconTooltip";

const LEVEL_INDENT = ["pl-2", "pl-2", "pl-5", "pl-8", "pl-11", "pl-14", "pl-17"];

/** "Linked mentions": every locally cached note whose wikilinks resolve to `fileId`. */
function Backlinks({ fileId }: { fileId: string }) {
  const pkm = usePkm();
  const notes = pkm?.notes;
  const docs = useVaultDocuments(pkm !== null);
  const backlinks = useMemo(
    () => (notes === undefined || docs === null ? null : findBacklinks(fileId, docs, notes)),
    [fileId, docs, notes],
  );
  if (pkm === null) {
    return null;
  }
  return (
    <section aria-label="Backlinks" className="space-y-1.5">
      <h3 className="text-[11px] font-semibold tracking-wider text-neutral-400 uppercase dark:text-neutral-500">
        Linked mentions
        {backlinks !== null && backlinks.length > 0 && (
          <span className="ml-1 tabular-nums">· {backlinks.length}</span>
        )}
      </h3>
      {backlinks === null ? (
        <p className="text-xs text-neutral-400 dark:text-neutral-500">Scanning notes…</p>
      ) : backlinks.length === 0 ? (
        <p className="text-xs text-neutral-400 dark:text-neutral-500">No notes link here yet.</p>
      ) : (
        <ul className="space-y-1">
          {backlinks.map(({ note, contexts }) => (
            <li key={note.id}>
              <button
                type="button"
                onClick={() => pkm.openNote(note.id)}
                className="block w-full cursor-pointer rounded-md px-2 py-1.5 text-left transition-colors hover:bg-neutral-200/70 dark:hover:bg-neutral-800"
              >
                <span className="block truncate font-medium text-neutral-800 dark:text-neutral-200">
                  {noteStem(note.name)}
                </span>
                {note.path.length > 0 && (
                  <span className="block truncate text-[11px] text-neutral-400 dark:text-neutral-500">
                    {note.path.join(" / ")}
                  </span>
                )}
                {contexts.map((context) => (
                  <span
                    key={context.line}
                    className="mt-0.5 block line-clamp-2 break-words text-xs text-neutral-500 dark:text-neutral-400"
                  >
                    {context.text}
                  </span>
                ))}
              </button>
            </li>
          ))}
        </ul>
      )}
      {!pkm.vaultPinned && (
        <p className="text-[11px] text-neutral-400 dark:text-neutral-500">
          Pin vault offline for full-vault backlinks.
        </p>
      )}
    </section>
  );
}

/** The images the open note embeds from `_attachments`, each inspectable/taggable or removable. */
function NoteAttachments({
  text,
  resolveImage,
  readOnly,
  offline,
  onRemove,
}: {
  text: string;
  resolveImage: ImageResolver;
  readOnly: boolean;
  offline: boolean;
  onRemove?: (attachmentId: string) => void;
}) {
  const { attachmentsFolder } = useSettings();
  const capabilities = useCapabilities();
  const pkm = usePkm();
  const refs = useMemo(() => extractAttachmentRefs(text, resolveImage), [text, resolveImage]);
  const noteTags = useMemo(() => extractFrontmatterTags(text), [text]);
  const [removing, setRemoving] = useState<AttachmentRef | null>(null);
  const [inspecting, setInspecting] = useState<AttachmentRef | null>(null);
  const docs = useVaultDocuments(inspecting !== null && pkm !== null);
  // Filenames & cached tags, when the Attachments list was already loaded; never fetched from here.
  const listing = useQuery({
    queryKey: attachmentsQueryKey(attachmentsFolder),
    queryFn: ({ signal }) => fetchAttachments(signal, attachmentsFolder),
    enabled: false,
  });
  const byId = useMemo(
    () => new Map((listing.data?.attachments ?? []).map((item) => [item.id, item])),
    [listing.data],
  );
  const tagSuggestions = useMemo(
    () => (inspecting === null ? [] : collectKnownTags(listing.data?.attachments ?? [], docs)),
    [inspecting, listing.data, docs],
  );
  if (refs.length === 0) {
    return null;
  }
  const label = (ref: AttachmentRef) => ref.alt.trim() || byId.get(ref.id)?.name || ref.id;
  const editable = !readOnly && onRemove !== undefined;

  return (
    <section aria-label="Attachments" className="space-y-1.5">
      <h3 className="text-[11px] font-semibold tracking-wider text-neutral-400 uppercase dark:text-neutral-500">
        Attachments
        <span className="ml-1 tabular-nums">· {refs.length}</span>
      </h3>
      <ul className="space-y-1">
        {refs.map((ref) => {
          const cached = byId.get(ref.id);
          const itemTags = capabilities.tags ? (cached?.tags ?? []) : [];
          return (
            <li
              key={ref.id}
              className="flex items-center gap-1 rounded-md px-1 py-0.5 hover:bg-neutral-200/50 dark:hover:bg-neutral-800/60"
            >
              <button
                type="button"
                aria-label={`Details for ${label(ref)}`}
                onClick={() => setInspecting(ref)}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-0.5 py-0.5 text-left focus-visible:outline-2 focus-visible:outline-blue-600"
              >
                <AttachmentThumb
                  src={attachmentPreviewUrl(ref.id, 96, capabilities.thumbnails)}
                  alt={label(ref)}
                  className="size-8 shrink-0 rounded border border-neutral-200 dark:border-neutral-700"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-neutral-800 dark:text-neutral-200">
                    {label(ref)}
                  </span>
                  {itemTags.length > 0 && (
                    <span className="block truncate text-[11px] text-blue-600 dark:text-blue-400">
                      {itemTags.map((tag) => `#${tag}`).join(" ")}
                    </span>
                  )}
                </span>
                {ref.count > 1 && (
                  <span
                    title={`Shown ${ref.count} times`}
                    className="shrink-0 rounded-full bg-neutral-200 px-1.5 text-[11px] text-neutral-600 tabular-nums dark:bg-neutral-800 dark:text-neutral-300"
                  >
                    ×{ref.count}
                  </span>
                )}
              </button>
              <IconTooltip
                label={`Remove ${label(ref)}`}
                description={editable ? undefined : "Unlock editing to remove"}
                side="left"
                render={
                  <button
                    type="button"
                    aria-disabled={!editable || undefined}
                    onClick={() => {
                      if (editable) {
                        setRemoving(ref);
                      }
                    }}
                    className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-neutral-400 transition-colors hover:bg-red-50 hover:text-red-600 aria-disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:hover:bg-transparent aria-disabled:hover:text-neutral-400 dark:text-neutral-500 dark:hover:bg-red-950/50 dark:hover:text-red-400"
                  />
                }
              >
                <TrashIcon className="size-3.5" />
              </IconTooltip>
            </li>
          );
        })}
      </ul>
      {inspecting !== null && (
        <AttachmentInfoDialog
          key={inspecting.id}
          attachmentId={inspecting.id}
          fallbackLabel={label(inspecting)}
          cachedItem={byId.get(inspecting.id)}
          noteTags={noteTags}
          suggestions={tagSuggestions}
          readOnly={readOnly}
          offline={offline}
          onClose={() => setInspecting(null)}
        />
      )}
      {removing !== null && (
        <RemoveAttachmentDialog
          key={removing.id}
          label={label(removing)}
          attachmentId={removing.id}
          count={removing.count}
          offline={offline}
          onRemoveFromNote={() => onRemove?.(removing.id)}
          onClose={() => setRemoving(null)}
        />
      )}
    </section>
  );
}

/**
 * `heading` of `shownText` as it is in `text`, edited since. Its line is counted from the end of the
 * note when it is below the edit, so equal headings are not mixed up.
 */
function currentHeading(text: string, shownText: string, heading: HeadingItem): HeadingItem {
  const before = shownText.split("\n");
  const now = text.split("\n");
  const shorter = Math.min(before.length, now.length);
  let same = 0;
  while (same < shorter && before[same] === now[same]) {
    same += 1;
  }
  let line = heading.line;
  if (line > same) {
    let sameAtEnd = 0;
    while (sameAtEnd < shorter - same && before.at(-1 - sameAtEnd) === now.at(-1 - sameAtEnd)) {
      sameAtEnd += 1;
    }
    if (line > before.length - sameAtEnd) {
      line += now.length - before.length;
    }
  }
  return extractHeadings(text).find((item) => item.line === line) ?? { ...heading, line };
}

interface InfoDrawerProps {
  id: string;
  /** The open note, for its backlinks. */
  fileId?: string;
  text: string;
  /** The open note's image resolver, so its attachment list matches the editor. */
  resolveImage: ImageResolver;
  readOnly?: boolean;
  offline?: boolean;
  /** Saves `nextText` as the note's whole content (e.g. with an image removed). */
  onEditText?: (nextText: string) => void;
  /**
   * Opens the note's Version history dialog. Set only when the backend has revisions; the
   * entry renders below `md` only, where the header hides its own Version history button.
   */
  onOpenVersionHistory?: () => void;
  frontmatter: Frontmatter | null;
  drawerRef: RefObject<HTMLElement | null>;
  onJump: (heading: HeadingItem) => void;
  onClose: () => void;
}

/**
 * Full-height right sidebar mirroring the left file sidebar: shows the note's outline, stats and
 * frontmatter properties. Docked beside the document column on desktop; a fixed overlay sheet with
 * a backdrop on narrow screens.
 */
export function InfoDrawer(props: InfoDrawerProps) {
  const latest = useRef(props);
  latest.current = props;
  // Handlers that never change, so that a keystroke does not render the drawer. They use the note as
  // it is now: the text the drawer shows can be a moment behind.
  const [actions] = useState(() => ({
    onJump: (heading: HeadingItem, shownText: string) =>
      latest.current.onJump(currentHeading(latest.current.text, shownText, heading)),
    onClose: () => latest.current.onClose(),
    onOpenVersionHistory: () => latest.current.onOpenVersionHistory?.(),
    onRemoveAttachment: (attachmentId: string) => {
      const { text, resolveImage, onEditText } = latest.current;
      onEditText?.(removeAttachmentRefs(text, attachmentId, resolveImage));
    },
  }));
  const { id, fileId, resolveImage, drawerRef, readOnly = false, offline = false } = props;
  return (
    <DrawerContent
      id={id}
      fileId={fileId}
      text={useDeferredValue(props.text)}
      frontmatter={useDeferredValue(props.frontmatter)}
      resolveImage={resolveImage}
      drawerRef={drawerRef}
      readOnly={readOnly}
      offline={offline}
      onJump={actions.onJump}
      onClose={actions.onClose}
      onOpenVersionHistory={
        props.onOpenVersionHistory === undefined ? undefined : actions.onOpenVersionHistory
      }
      onRemoveAttachment={props.onEditText === undefined ? undefined : actions.onRemoveAttachment}
    />
  );
}

const DrawerContent = memo(function DrawerContent({
  id,
  fileId,
  text,
  resolveImage,
  frontmatter,
  drawerRef,
  readOnly,
  offline,
  onRemoveAttachment,
  onOpenVersionHistory,
  onJump,
  onClose,
}: Omit<InfoDrawerProps, "onEditText" | "onJump" | "readOnly" | "offline"> & {
  readOnly: boolean;
  offline: boolean;
  onRemoveAttachment?: (attachmentId: string) => void;
  onJump: (heading: HeadingItem, shownText: string) => void;
}) {
  const headings = useMemo(() => extractHeadings(text), [text]);
  const stats = useMemo(() => documentStats(text), [text]);
  const properties = frontmatter?.properties ?? [];

  return (
    <>
      <div
        aria-hidden="true"
        onClick={onClose}
        className="fixed inset-0 z-30 bg-neutral-950/40 md:hidden"
      />
      <aside
        id={id}
        ref={drawerRef}
        data-region="info-drawer"
        aria-label="Document info"
        className="fixed inset-y-0 right-0 z-40 flex w-[85vw] max-w-sm flex-col border-l border-neutral-200 bg-neutral-50 text-sm shadow-xl md:static md:z-auto md:w-72 md:max-w-none md:shrink-0 md:shadow-none dark:border-neutral-800 dark:bg-neutral-900"
      >
        <div
          data-slot="drawer-header"
          className="flex min-h-14 shrink-0 items-center justify-between gap-2 border-b border-neutral-200 px-3.5 py-2 dark:border-neutral-800"
        >
          <h2 className="truncate text-sm font-semibold tracking-tight text-neutral-900 dark:text-neutral-100">
            Document info
          </h2>
          <IconTooltip
            label="Close document info"
            render={
              <button
                type="button"
                onClick={onClose}
                className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-neutral-500 transition-colors hover:bg-neutral-200/70 hover:text-neutral-900 md:hidden dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
              />
            }
          >
            <CloseIcon className="size-4" />
          </IconTooltip>
        </div>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-3.5 py-3.5">
          {onOpenVersionHistory !== undefined && (
            <div className="md:hidden">
              <button
                type="button"
                aria-label="Open version history"
                aria-disabled={offline || undefined}
                title={offline ? "Needs a connection" : undefined}
                onClick={() => {
                  if (!offline) {
                    onOpenVersionHistory();
                  }
                }}
                className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-neutral-700 transition-colors hover:bg-neutral-200/70 hover:text-neutral-950 aria-disabled:cursor-not-allowed aria-disabled:opacity-40 dark:text-neutral-300 dark:hover:bg-neutral-800 dark:hover:text-neutral-50"
              >
                <HistoryIcon className="size-4 shrink-0" />
                Version history
              </button>
            </div>
          )}
          <nav aria-label="Outline" className="space-y-1.5">
            <h3 className="text-[11px] font-semibold tracking-wider text-neutral-400 uppercase dark:text-neutral-500">
              Outline
            </h3>
            {headings.length === 0 ? (
              <p className="text-xs text-neutral-400 dark:text-neutral-500">No headings yet.</p>
            ) : (
              <ul className="space-y-0.5">
                {headings.map((heading) => (
                  <li key={`${heading.line}-${heading.index}`}>
                    <button
                      type="button"
                      data-level={heading.level}
                      onClick={() => onJump(heading, text)}
                      className={`block w-full cursor-pointer truncate rounded-md py-1 pr-2 text-left text-neutral-700 transition-colors hover:bg-neutral-200/70 hover:text-neutral-950 dark:text-neutral-300 dark:hover:bg-neutral-800 dark:hover:text-neutral-50 ${
                        LEVEL_INDENT[heading.level] ?? "pl-2"
                      } ${heading.level === 1 ? "font-medium" : ""}`}
                    >
                      {heading.text}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </nav>

          {fileId !== undefined && <Backlinks fileId={fileId} />}

          <NoteAttachments
            text={text}
            resolveImage={resolveImage}
            readOnly={readOnly}
            offline={offline}
            onRemove={onRemoveAttachment}
          />

          <section aria-label="Stats" className="space-y-1.5">
            <h3 className="text-[11px] font-semibold tracking-wider text-neutral-400 uppercase dark:text-neutral-500">
              Stats
            </h3>
            <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-neutral-800 dark:text-neutral-200">
              <dt className="text-neutral-500 dark:text-neutral-400">Words</dt>
              <dd className="text-right tabular-nums">{stats.words.toLocaleString()}</dd>
              <dt className="text-neutral-500 dark:text-neutral-400">Characters</dt>
              <dd className="text-right tabular-nums">{stats.characters.toLocaleString()}</dd>
              <dt className="text-neutral-500 dark:text-neutral-400">Lines</dt>
              <dd className="text-right tabular-nums">{stats.lines.toLocaleString()}</dd>
              {stats.tasks.total > 0 && (
                <>
                  <dt className="text-neutral-500 dark:text-neutral-400">Tasks</dt>
                  <dd className="text-right tabular-nums">
                    {stats.tasks.done} / {stats.tasks.total}
                  </dd>
                </>
              )}
              <dt className="text-neutral-500 dark:text-neutral-400">Reading time</dt>
              <dd className="text-right tabular-nums">{stats.readingMinutes} min</dd>
            </dl>
          </section>

          {properties.length > 0 && (
            <div role="group" aria-label="Properties" className="space-y-1.5">
              <h3 className="text-[11px] font-semibold tracking-wider text-neutral-400 uppercase dark:text-neutral-500">
                Properties
              </h3>
              <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1">
                {properties.map((property, index) => (
                  <div key={`${property.key}-${index}`} className="contents">
                    <dt className="text-neutral-500 dark:text-neutral-400">{property.key}</dt>
                    <dd className="break-words text-neutral-800 dark:text-neutral-200">
                      {Array.isArray(property.value) ? property.value.join(", ") : property.value}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
        </div>
      </aside>
    </>
  );
});
