import {
  defaultKeymap,
  history,
  historyKeymap,
  indentLess,
  indentMore,
  redo,
  undo,
} from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { yamlFrontmatter, yamlLanguage } from "@codemirror/lang-yaml";
import { foldGutter, foldKeymap, HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import {
  Annotation,
  Compartment,
  EditorSelection,
  EditorState,
  type Extension,
  Prec,
  Transaction,
} from "@codemirror/state";
import { EditorView, keymap, placeholder, ViewPlugin } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { Toggle } from "@ui-sdk/react/toggle";
import { ToolbarButton } from "@ui-sdk/react/toolbar";
import {
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { ATTACHMENT_TYPES, uploadAttachment } from "../api";
import { formatImageReference, relativeReference } from "../attachmentResolver";
import { useCapabilities } from "../capabilities";
import { adoptUserSheet } from "../customCss";
import { matchCodeLanguage } from "../editorCodeLanguages";
import { type CompletionSources, pkmCompletions } from "../editorCompletion";
import { type EditorLinkSlot, editorPkm } from "../editorLinks";
import { focusMode, typewriterMode } from "../editorModes";
import { type EditorTableSlot, tableAlignmentClass, tableHeightKey } from "../editorTables";
import { WidgetSlotRegistry } from "../editorWidgetSlots";
import { BUILT_IN_FENCE_META, type FencePluginMeta } from "../fencePluginMeta";
import { fencePreviewPlugins, fencePreviews, FenceWidgetRegistry } from "../fencePreviews";
import { fenceWidgetTheme } from "../fenceWidgetThemes";
import { folderPathSegments } from "../folderPath";
import type { Frontmatter } from "../frontmatter";
import { imagePreviews } from "../imagePreviews";
import { dragHasFiles, imageFiles, imagePlaceholders, insertImages, stem } from "../imageUploads";
import { livePreview } from "../livePreview";
import {
  continueListItem,
  indentListItem,
  insertWikilink,
  outdentListItem,
  smartPaste,
  toggleTask,
} from "../markdownEditing";
import { usePkm } from "../pkm";
import { hasQueryFence } from "../queryFormat";
import { queryPreviewTheme } from "../queryPreviews";
import { getSettings } from "../settings";
import type { TemplateNote } from "../templates";
import type { AttachmentHelpers } from "../useAttachmentRefs";
import { getViewPrefs, setViewPref, useViewPrefs } from "../viewPrefs";
import { noteStem } from "../wikilinks";
import { EditorFenceHost } from "./EditorFenceHost";
import { resolveFencePlugin } from "./fencePlugins";
import { IconTooltip } from "./IconTooltip";
import { InlineMarkdown } from "./InlineMarkdown";
import { BareUrlBookmark } from "./LinkPreview";
import { MarkdownLink, Wikilink } from "./MarkdownLinks";
import { OverflowToolbar, type OverflowToolbarItem } from "./OverflowToolbar";
import { QueryBlock, QueryVaultDocumentsProvider } from "./QueryBlock";
import { UserPluginApprovalNotice, useUserFencePlugins } from "./UserPluginBlock";
import {
  BoldIcon,
  CheckSquareIcon,
  CodeBlockIcon,
  CodeIcon,
  FocusIcon,
  ImageIcon,
  IndentIcon,
  ItalicIcon,
  LinkIcon,
  ListIcon,
  ListOrderedIcon,
  OutdentIcon,
  QuoteIcon,
  RedoIcon,
  StrikethroughIcon,
  TypewriterIcon,
  UndoIcon,
} from "./icons";

function detectLineSeparator(text: string): string {
  return /\r\n|\n|\r/.exec(text)?.[0] ?? "\n";
}

/**
 * Skips `command` on a read-only editor. CodeMirror's built-in commands check
 * `state.readOnly` themselves; the custom ones dispatch changes directly.
 */
function whenEditable(command: (view: EditorView) => boolean): (view: EditorView) => boolean {
  return (view) => !view.state.readOnly && command(view);
}

/**
 * Drops typing, deleting and dropping edits (e.g. the Markdown language's Enter and Backspace
 * keys, which skip the `readOnly` check). Programmatic changes such as external syncs and
 * in-flight image uploads swapping their placeholder still apply.
 */
const refuseUserEdits = EditorState.transactionFilter.of((tr) =>
  tr.docChanged && (tr.isUserEvent("input") || tr.isUserEvent("delete") || tr.isUserEvent("move"))
    ? []
    : tr,
);

/**
 * The read-only lock: no edits, no contenteditable, selection and copy still work.
 */
function readOnlyLock(locked: boolean) {
  return locked
    ? [EditorState.readOnly.of(true), EditorView.editable.of(false), refuseUserEdits]
    : [];
}

const MARKDOWN_EDITING = [
  Prec.high(
    keymap.of([
      { key: "Enter", run: whenEditable(continueListItem) },
      {
        key: "Tab",
        run: whenEditable(indentListItem),
        shift: whenEditable(outdentListItem),
      },
    ]),
  ),
  foldGutter(),
  keymap.of(foldKeymap),
  EditorView.domEventHandlers({
    paste: (event, view) => {
      if (view.state.readOnly) {
        return false;
      }
      const spec = smartPaste(view.state, event.clipboardData?.getData("text/plain") ?? "");
      if (spec === null) {
        return false;
      }
      event.preventDefault();
      view.dispatch(spec);
      return true;
    },
  }),
];

function wrapSelection(
  view: EditorView,
  before: string,
  after: string,
  placeholder: string,
): boolean {
  const tr = view.state.changeByRange((range) => {
    const selected = view.state.sliceDoc(range.from, range.to);
    if (selected.length === 0) {
      const insert = `${before}${placeholder}${after}`;
      return {
        changes: { from: range.from, to: range.to, insert },
        range: EditorSelection.range(
          range.from + before.length,
          range.from + before.length + placeholder.length,
        ),
      };
    }

    // Unwrap if the surrounding markers match.
    const prefixStart = range.from - before.length;
    const suffixEnd = range.to + after.length;
    if (
      prefixStart >= 0 &&
      suffixEnd <= view.state.doc.length &&
      view.state.sliceDoc(prefixStart, range.from) === before &&
      view.state.sliceDoc(range.to, suffixEnd) === after
    ) {
      return {
        changes: [
          { from: prefixStart, to: range.from, insert: "" },
          { from: range.to, to: suffixEnd, insert: "" },
        ],
        range: EditorSelection.range(prefixStart, prefixStart + selected.length),
      };
    }

    // Unwrap if the selection itself includes the markers.
    if (
      selected.length >= before.length + after.length &&
      selected.startsWith(before) &&
      selected.endsWith(after)
    ) {
      const inner = selected.slice(before.length, selected.length - after.length);
      return {
        changes: { from: range.from, to: range.to, insert: inner },
        range: EditorSelection.range(range.from, range.from + inner.length),
      };
    }

    const insert = `${before}${selected}${after}`;
    return {
      changes: { from: range.from, to: range.to, insert },
      range: EditorSelection.range(
        range.from + before.length,
        range.from + before.length + selected.length,
      ),
    };
  });

  view.dispatch(tr);
  view.focus();
  return true;
}

function toggleHeading(view: EditorView, level: 1 | 2 | 3): boolean {
  const prefix = `${"#".repeat(level)} `;
  const range = view.state.selection.main;
  const line = view.state.doc.lineAt(range.from);
  const existing = /^(#{1,6})\s+/.exec(line.text);

  if (existing && existing[1].length === level) {
    view.dispatch({
      changes: { from: line.from, to: line.from + existing[0].length, insert: "" },
    });
  } else if (existing) {
    view.dispatch({
      changes: { from: line.from, to: line.from + existing[0].length, insert: prefix },
    });
  } else {
    view.dispatch({
      changes: { from: line.from, to: line.from, insert: prefix },
    });
  }
  view.focus();
  return true;
}

function toggleLinePrefix(view: EditorView, prefix: string, numbered = false): boolean {
  const { from, to } = view.state.selection.main;
  const startLine = view.state.doc.lineAt(from);
  const endLine = view.state.doc.lineAt(to);
  const lines = [];
  for (let n = startLine.number; n <= endLine.number; n += 1) {
    lines.push(view.state.doc.line(n));
  }

  const allPrefixed = numbered
    ? lines.every((l) => /^\d+\.\s+/.test(l.text))
    : lines.every((l) => l.text.startsWith(prefix));

  const changes = lines.map((line, index) => {
    if (allPrefixed) {
      const matchLen = numbered ? (/^\d+\.\s+/.exec(line.text)?.[0].length ?? 0) : prefix.length;
      return { from: line.from, to: line.from + matchLen, insert: "" };
    }
    const insert = numbered ? `${index + 1}. ` : prefix;
    return { from: line.from, to: line.from, insert };
  });

  view.dispatch({ changes });
  view.focus();
  return true;
}

function insertCodeBlock(view: EditorView): boolean {
  const range = view.state.selection.main;
  const selected = view.state.sliceDoc(range.from, range.to);
  const body = selected || "code";
  const insert = `\`\`\`\n${body}\n\`\`\``;
  view.dispatch({
    changes: { from: range.from, to: range.to, insert },
    selection: EditorSelection.range(range.from + 4, range.from + 4 + body.length),
  });
  view.focus();
  return true;
}

function insertLink(view: EditorView): boolean {
  const range = view.state.selection.main;
  const selected = view.state.sliceDoc(range.from, range.to);
  const label = selected || "link text";
  const url = "https://";
  const insert = `[${label}](${url})`;
  const urlStart = range.from + 1 + label.length + 2;
  view.dispatch({
    changes: { from: range.from, to: range.to, insert },
    selection: EditorSelection.range(urlStart, urlStart + url.length),
  });
  view.focus();
  return true;
}

const MARKDOWN_HIGHLIGHT = HighlightStyle.define([
  { tag: t.strong, fontWeight: "700" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through", color: "var(--cm-muted, #737373)" },
  {
    tag: t.monospace,
    fontFamily:
      "var(--markyard-font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace)",
    fontSize: "0.9em",
    backgroundColor: "var(--cm-code-bg, #f5f5f5)",
    color: "var(--cm-code-fg, #171717)",
    borderRadius: "4px",
    padding: "0.1em 0.3em",
  },
  {
    tag: [t.link, t.url],
    color: "var(--markyard-accent, var(--cm-link, #2563eb))",
    textDecoration: "underline",
  },
  { tag: t.processingInstruction, color: "var(--cm-muted, #737373)" },
  { tag: t.propertyName, color: "var(--cm-yaml-key, #0369a1)" },
  { tag: t.string, color: "var(--cm-yaml-string, #047857)" },
  { tag: [t.number, t.bool, t.null, t.atom], color: "var(--cm-yaml-atom, #b45309)" },
  { tag: t.comment, color: "var(--cm-yaml-comment, #666666)", fontStyle: "italic" },
  {
    tag: [t.meta, t.separator, t.punctuation, t.squareBracket, t.brace],
    color: "var(--cm-yaml-fence, var(--cm-muted, #737373))",
  },
]);

const CODE_HIGHLIGHT = HighlightStyle.define([
  { tag: [t.keyword, t.modifier], color: "var(--cm-code-keyword, #6d28d9)" },
  {
    tag: [t.typeName, t.className, t.tagName, t.namespace, t.macroName, t.standard(t.variableName)],
    color: "var(--cm-code-type, #be123c)",
  },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.variableName)],
    color: "var(--cm-code-function, var(--cm-link, #2563eb))",
  },
  {
    tag: [t.attributeName, t.special(t.variableName)],
    color: "var(--cm-yaml-key, #0369a1)",
  },
  {
    tag: [t.regexp, t.special(t.string), t.inserted],
    color: "var(--cm-yaml-string, #047857)",
  },
  { tag: t.self, color: "var(--cm-yaml-atom, #b45309)" },
  {
    tag: [t.operator, t.derefOperator, t.definitionOperator, t.typeOperator, t.controlOperator],
    color: "var(--cm-quote, #525252)",
  },
  { tag: [t.paren, t.angleBracket], color: "var(--cm-yaml-fence, var(--cm-muted, #737373))" },
  { tag: [t.deleted, t.invalid], color: "var(--cm-code-deleted, #b91c1c)" },
]);

const YAML_HIGHLIGHT = HighlightStyle.define(
  [
    { tag: t.content, color: "var(--cm-yaml-string, #047857)" },
    { tag: [t.labelName, t.typeName, t.keyword], color: "var(--cm-yaml-atom, #b45309)" },
  ],
  { scope: yamlLanguage },
);

/**
 * Marks the editor while the last press was a pointer's, so a click shows no focus outline. The app
 * focuses the text from script (CodeMirror, a table cell, a press on the margin), which Chrome
 * reports as `:focus-visible` even for a mouse. A key pressed elsewhere or the text losing focus
 * clears the mark; the latter covers keys pressed in a plugin's iframe, which never reach the page.
 */
const pointerFocus = ViewPlugin.define((view) => {
  const { ownerDocument } = view.dom;
  const mark = () => view.dom.toggleAttribute("data-pointer-focus", true);
  // Switching window also blurs the text, but it stays the active element and gets focus back.
  const clearUnlessActive = () => {
    if (view.root.activeElement !== view.contentDOM) {
      view.dom.removeAttribute("data-pointer-focus");
    }
  };
  ownerDocument.addEventListener("mousedown", mark, true);
  ownerDocument.addEventListener("keydown", clearUnlessActive, true);
  view.contentDOM.addEventListener("blur", clearUnlessActive);
  return {
    destroy: () => {
      ownerDocument.removeEventListener("mousedown", mark, true);
      ownerDocument.removeEventListener("keydown", clearUnlessActive, true);
      view.contentDOM.removeEventListener("blur", clearUnlessActive);
    },
  };
});

const EDITOR_THEME = EditorView.theme({
  "&": {
    minHeight: "60vh",
    height: "100%",
    cursor: "text",
    backgroundColor: "var(--cm-bg, transparent)",
    color: "var(--cm-fg, #171717)",
    fontFamily:
      'var(--markyard-font-text, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif)',
    fontSize: "var(--markyard-text-size, 0.9375rem)",
    lineHeight: "var(--markyard-line-height, 1.7)",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-content": {
    outline: "none",
    padding: "0.25rem 0 4rem",
    caretColor: "var(--cm-caret, #171717)",
  },
  // A locked note has no caret, so keyboard focus needs an outline; a click shows none.
  '&:not([data-pointer-focus]) .cm-content[contenteditable="false"]:focus-visible': {
    outline: "2px solid var(--markyard-accent, var(--cm-link, #2563eb))",
    outlineOffset: "4px",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--cm-caret, #171717)",
  },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection":
    {
      backgroundColor: "var(--cm-selection, rgba(37, 99, 235, 0.16))",
    },
  ".cm-scroller": {
    minHeight: "60vh",
    fontFamily: "inherit",
    overflow: "visible",
  },
  ".cm-line": {
    padding: "0",
  },
  ".cm-gutters": {
    backgroundColor: "transparent",
    border: "none",
    color: "var(--cm-muted, #737373)",
  },
});

const TOOLBAR_BUTTON_CLASS =
  "inline-flex h-7 min-w-7 shrink-0 items-center justify-center rounded-md px-1.5 text-xs font-medium text-neutral-600 transition-colors hover:bg-neutral-200/70 hover:text-neutral-950 focus-visible:outline-2 focus-visible:outline-blue-600 data-pressed:bg-blue-100 data-pressed:text-blue-700 data-pressed:ring-1 data-pressed:ring-inset data-pressed:ring-blue-300 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-50 dark:data-pressed:bg-blue-950/70 dark:data-pressed:text-blue-300 dark:data-pressed:ring-blue-800";

/** Indents a list item, or the line with the default indent unit elsewhere. */
function indent(view: EditorView): boolean {
  return indentListItem(view) || indentMore(view);
}

function outdent(view: EditorView): boolean {
  return outdentListItem(view) || indentLess(view);
}

/** Marks a transaction that re-syncs the editor with text changed outside it (not a user edit). */
const externalSync = Annotation.define<boolean>();

/**
 * Brings a kept-alive editor up to date with `text` (e.g. a task ticked in Tasks or a query block)
 * using the smallest single replacement, so the selection and undo history around it survive.
 */
function syncDocument(view: EditorView, text: string, addToHistory = false): void {
  const current = view.state.doc.toString();
  const target = text.split(/\r\n|\r|\n/).join("\n");
  if (current === target) {
    return;
  }
  let start = 0;
  const maxStart = Math.min(current.length, target.length);
  while (start < maxStart && current.charCodeAt(start) === target.charCodeAt(start)) {
    start += 1;
  }
  let endCurrent = current.length;
  let endTarget = target.length;
  while (
    endCurrent > start &&
    endTarget > start &&
    current.charCodeAt(endCurrent - 1) === target.charCodeAt(endTarget - 1)
  ) {
    endCurrent -= 1;
    endTarget -= 1;
  }
  view.dispatch({
    changes: { from: start, to: endCurrent, insert: target.slice(start, endTarget) },
    annotations: [externalSync.of(true), Transaction.addToHistory.of(addToHistory)],
  });
}

export interface EditorHandle {
  focus: (toEnd?: boolean) => void;
  goToLine: (lineNumber: number) => void;
  /**
   * Replaces the text with `text` as one undoable edit (smallest single change), without
   * reporting it through `onChange`: the caller already owns the new text.
   */
  replaceText: (text: string) => void;
  /**
   * Syncs the editor buffer to `text` without recording an undo entry or firing `onChange`
   * (e.g. when switching between Visual body-only and Raw YAML full-doc mode), optionally moving
   * the cursor to `cursorPos`.
   */
  syncText: (text: string, cursorPos?: number) => void;
}

const MODE_OFF: Extension = [];

/** Swaps an extension, unless the editor already runs it (as it does when it was just created). */
function reconfigure(view: EditorView | null, compartment: Compartment, extension: Extension) {
  if (view !== null && compartment.get(view.state) !== extension) {
    view.dispatch({ effects: compartment.reconfigure(extension) });
  }
}

/** Memoized: the editor renders on every keystroke, and nothing here depends on the text. */
const FormattingToolbar = memo(function FormattingToolbar({
  run,
  pickImage,
}: {
  run: (command: (view: EditorView) => boolean) => void;
  pickImage: () => void;
}) {
  const prefs = useViewPrefs();

  // Cancelling both pointerdown and mousedown on the whole row keeps editor focus, the selection
  // and the iOS keyboard when a button (or a gap between buttons) is pressed.
  const keepFocus = (event: { preventDefault: () => void }) => {
    event.preventDefault();
  };

  const action = (
    key: string,
    label: string,
    icon: ReactNode,
    onClick: () => void,
    extra: { shortcut?: string; description?: string; separatorBefore?: boolean } = {},
  ): OverflowToolbarItem => ({
    key,
    separatorBefore: extra.separatorBefore,
    node: (
      <IconTooltip
        label={label}
        shortcut={extra.shortcut}
        description={extra.description}
        render={<ToolbarButton type="button" onClick={onClick} className={TOOLBAR_BUTTON_CLASS} />}
      >
        {icon}
      </IconTooltip>
    ),
  });

  const modeToggle = (
    key: "focusMode" | "typewriterMode",
    label: string,
    description: string,
    icon: ReactNode,
    separatorBefore = false,
  ): OverflowToolbarItem => ({
    key,
    separatorBefore,
    node: (
      <IconTooltip
        label={label}
        description={description}
        render={
          <Toggle
            pressed={prefs[key]}
            onPressedChange={(pressed) => setViewPref(key, pressed)}
            className={TOOLBAR_BUTTON_CLASS}
          />
        }
      >
        {icon}
      </IconTooltip>
    ),
  });

  // One row in this order; whatever does not fit moves, in order, to the overflow row.
  const toolbarItems: OverflowToolbarItem[] = [
    action("h1", "H1 Heading 1", "H1", () => run((v) => toggleHeading(v, 1))),
    action("h2", "H2 Heading 2", "H2", () => run((v) => toggleHeading(v, 2))),
    action("h3", "H3 Heading 3", "H3", () => run((v) => toggleHeading(v, 3))),
    action(
      "bold",
      "Bold",
      <BoldIcon className="size-3.5" />,
      () => run((v) => wrapSelection(v, "**", "**", "bold")),
      { shortcut: "mod+b", separatorBefore: true },
    ),
    action(
      "italic",
      "Italic",
      <ItalicIcon className="size-3.5" />,
      () => run((v) => wrapSelection(v, "*", "*", "italic")),
      { shortcut: "mod+i" },
    ),
    action("strike", "Strikethrough", <StrikethroughIcon className="size-3.5" />, () =>
      run((v) => wrapSelection(v, "~~", "~~", "text")),
    ),
    action(
      "code",
      "Inline code",
      <CodeIcon className="size-3.5" />,
      () => run((v) => wrapSelection(v, "`", "`", "code")),
      { shortcut: "mod+e" },
    ),
    action(
      "bullet",
      "Bullet list",
      <ListIcon className="size-3.5" />,
      () => run((v) => toggleLinePrefix(v, "- ")),
      { separatorBefore: true },
    ),
    action("numbered", "Numbered list", <ListOrderedIcon className="size-3.5" />, () =>
      run((v) => toggleLinePrefix(v, "1. ", true)),
    ),
    action("task", "Task list", <CheckSquareIcon className="size-3.5" />, () => run(toggleTask)),
    action("outdent", "Outdent", <OutdentIcon className="size-3.5" />, () => run(outdent)),
    action("indent", "Indent", <IndentIcon className="size-3.5" />, () => run(indent)),
    action("quote", "Quote", <QuoteIcon className="size-3.5" />, () =>
      run((v) => toggleLinePrefix(v, "> ")),
    ),
    action("codeblock", "Code block", <CodeBlockIcon className="size-3.5" />, () =>
      run(insertCodeBlock),
    ),
    action("link", "Link", <LinkIcon className="size-3.5" />, () => run(insertLink), {
      shortcut: "mod+shift+k",
      separatorBefore: true,
    }),
    action("wikilink", "Wikilink", <span className="font-mono">[[</span>, () =>
      run(insertWikilink),
    ),
    action("image", "Insert image", <ImageIcon className="size-3.5" />, pickImage, {
      description: "Or paste or drop one into the note",
    }),
    action("undo", "Undo", <UndoIcon className="size-3.5" />, () => run(undo), {
      shortcut: "mod+z",
      separatorBefore: true,
    }),
    action("redo", "Redo", <RedoIcon className="size-3.5" />, () => run(redo), {
      shortcut: "mod+shift+z",
    }),
    modeToggle(
      "focusMode",
      "Focus mode",
      "Dims everything but the current paragraph",
      <FocusIcon className="size-3.5" />,
      true,
    ),
    modeToggle(
      "typewriterMode",
      "Typewriter mode",
      "Keeps the current line centered",
      <TypewriterIcon className="size-3.5" />,
    ),
  ];

  return (
    <OverflowToolbar
      aria-label="Markdown formatting"
      items={toolbarItems}
      onPointerDown={keepFocus}
      onMouseDown={keepFocus}
    />
  );
});

const IMAGE_ACCEPT = ATTACHMENT_TYPES.join(",");

export const LIVE_DRAFT_DEBOUNCE_MS = 300;

interface ImageHandlers {
  insert: (view: EditorView, files: readonly File[], pos: number) => void;
  setDropTarget: (active: boolean) => void;
}

export function Editor({
  initialText,
  onChange,
  onToggleTask,
  getFullText,
  onUploadingChange,
  editorRef,
  autoFocus = false,
  initialCursor,
  frontmatter,
  active = true,
  readOnly = false,
  text,
  aboveEditor,
  toolbarContainer,
  attachments,
}: {
  initialText: string;
  onChange: (text: string) => void;
  /** Called when an inline query widget toggles a task inside the currently open note. */
  onToggleTask?: (nextText: string) => void;
  /** Returns the open note's latest full Markdown (frontmatter + body) so live queries never read stale autosave buffers. */
  getFullText?: () => string;
  /** Called when inline image uploads start or finish (`true` while at least one is in flight). */
  onUploadingChange?: (uploading: boolean) => void;
  editorRef?: RefObject<EditorHandle | null>;
  autoFocus?: boolean;
  /** Optional initial caret offset inside `initialText` (overrides the autoFocus end-of-doc jump). */
  initialCursor?: number;
  /** Parsed frontmatter of the full note (for `/` template `{{fm.<key>}}` lookups in visual mode). */
  frontmatter?: Frontmatter | null;
  /**
   * Whether the editor is showing. A kept-alive editor stays mounted while hidden (behind the
   * merge view); on becoming active it catches up with `text` and takes focus
   * when `autoFocus` asks for it, keeping its last cursor position.
   */
  active?: boolean;
  /** Locks the editor against edits via its read-only Compartment without remounting. */
  readOnly?: boolean;
  /** The note's current text, for catching up after it changed while the editor was hidden. */
  text?: string;
  /** Optional content rendered above the CodeMirror editor surface. */
  aboveEditor?: ReactNode;
  /**
   * Element the Markdown formatting toolbar renders into (the note header's formatting row). The
   * toolbar is omitted while it is null or missing; the editor itself works the same.
   */
  toolbarContainer?: HTMLElement | null;
  /** Attachment resolver and relative-path upload helpers for the open note. */
  attachments?: AttachmentHelpers;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const initialTextRef = useRef(initialText);
  const initialCursorRef = useRef(initialCursor);
  const frontmatterRef = useRef(frontmatter);
  frontmatterRef.current = frontmatter;
  const onChangeRef = useRef(onChange);
  const getFullTextRef = useRef(getFullText);
  getFullTextRef.current = getFullText;
  const autoFocusRef = useRef(autoFocus);
  autoFocusRef.current = autoFocus;
  const textRef = useRef(text);
  textRef.current = text;
  const activeRef = useRef(active);
  const capabilities = useCapabilities();
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const resolveImage = attachments?.resolve;
  const imageExtension = useMemo(
    () => imagePreviews({ thumbnails: capabilities.thumbnails, resolve: resolveImage }),
    [capabilities.thumbnails, resolveImage],
  );
  const imageExtensionRef = useRef(imageExtension);
  imageExtensionRef.current = imageExtension;
  const imagePreviewsRef = useRef(new Compartment());
  const fencePluginsRef = useRef(new Compartment());
  const pkmCompartmentRef = useRef(new Compartment());
  const focusModeRef = useRef(new Compartment());
  const typewriterRef = useRef(new Compartment());
  const readOnlyRef = useRef(new Compartment());
  const readOnlyValueRef = useRef(readOnly);
  readOnlyValueRef.current = readOnly;
  const prefs = useViewPrefs();
  // Follows `view.state.readOnly` after each reconfigure, so fence hosts re-render with it.
  const [viewReadOnly, setViewReadOnly] = useState(readOnly);
  const pkm = usePkm();
  const pkmRef = useRef(pkm);
  pkmRef.current = pkm;
  const appliedPkmRef = useRef<typeof pkm | undefined>(undefined);
  const { enabledPlugins, unapprovedByLanguage } = useUserFencePlugins();
  const fencePreviewMetas = useMemo(() => {
    const metas: FencePluginMeta[] = [
      ...Object.values(BUILT_IN_FENCE_META).filter((meta) =>
        meta.surfaces.includes("live-preview"),
      ),
      ...enabledPlugins,
    ];
    const seenUnapproved = new Set<string>();
    for (const entry of unapprovedByLanguage.values()) {
      if (seenUnapproved.has(entry.id)) {
        continue;
      }
      seenUnapproved.add(entry.id);
      const allowedNames = [entry.manifest.language, ...entry.manifest.aliases].filter(
        (name) => unapprovedByLanguage.get(name) === entry,
      );
      if (allowedNames.length === 0) {
        continue;
      }
      metas.push({
        language: allowedNames[0],
        aliases: allowedNames.slice(1),
        surfaces: ["live-preview"],
        capabilities: ["source"],
      });
    }
    const key = metas
      .map(
        (meta) =>
          `${meta.language}\0${(meta.aliases ?? []).join(",")}\0${
            meta.capabilities.includes("rewrite-own-fence") ? "1" : "0"
          }`,
      )
      .join("\n");
    return { metas, key };
  }, [enabledPlugins, unapprovedByLanguage]);
  const fencePreviewMetasRef = useRef(fencePreviewMetas);
  fencePreviewMetasRef.current = fencePreviewMetas;
  const appliedFenceMetasKeyRef = useRef<string | null>(null);
  const [fenceWidgets] = useState(() => new FenceWidgetRegistry());
  const slots = useSyncExternalStore(fenceWidgets.subscribe, fenceWidgets.getSnapshot);
  const [linkWidgets] = useState(() => new WidgetSlotRegistry<EditorLinkSlot>());
  const linkSlots = useSyncExternalStore(linkWidgets.subscribe, linkWidgets.getSnapshot);
  const [tableWidgets] = useState(() => new WidgetSlotRegistry<EditorTableSlot>());
  const tableSlots = useSyncExternalStore(tableWidgets.subscribe, tableWidgets.getSnapshot);
  const requestEditorMeasure = useCallback(() => {
    viewRef.current?.requestMeasure();
  }, []);
  const [hasQueryBlocks, setHasQueryBlocks] = useState(() => hasQueryFence(text ?? initialText));
  const [liveDraft, setLiveDraft] = useState<string | undefined>(() => getFullText?.());
  const liveDraftTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const scheduleLiveDraft = useCallback(() => {
    clearTimeout(liveDraftTimerRef.current);
    liveDraftTimerRef.current = setTimeout(() => {
      setLiveDraft(getFullTextRef.current?.());
    }, LIVE_DRAFT_DEBOUNCE_MS);
  }, []);
  const readCurrentNoteText = useCallback(() => getFullTextRef.current?.(), []);
  const handleToggleTask = useMemo(
    () =>
      onToggleTask === undefined
        ? undefined
        : (nextText: string) => {
            clearTimeout(liveDraftTimerRef.current);
            setLiveDraft(nextText);
            onToggleTask(nextText);
            clearTimeout(liveDraftTimerRef.current);
          },
    [onToggleTask],
  );
  const slotContentChangeRef = useRef(new WeakMap<HTMLElement, () => void>());
  const onSlotContentChange = useCallback(
    (dom: HTMLElement) => {
      let handler = slotContentChangeRef.current.get(dom);
      if (handler === undefined) {
        handler = () => {
          fenceWidgets.settle(dom);
          viewRef.current?.requestMeasure();
        };
        slotContentChangeRef.current.set(dom, handler);
      }
      return handler;
    },
    [fenceWidgets],
  );
  const templatesRef = useRef<readonly TemplateNote[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState(false);
  const imageHandlersRef = useRef<ImageHandlers>(null as unknown as ImageHandlers);
  imageHandlersRef.current = {
    insert: (view, files, pos) => {
      if (files.length === 0) {
        return;
      }
      setUploadError(null);
      const attFolder = getSettings().attachmentsFolder;
      insertImages(view, files, pos, {
        upload: (file) => uploadAttachment(file, undefined, attFolder),
        linkFor: (uploaded) => {
          const targetPath =
            attachmentsRef.current?.referenceFor(uploaded) ??
            relativeReference(null, [...folderPathSegments(attFolder), uploaded.name]);
          return formatImageReference(stem(uploaded.name), targetPath);
        },
        onUploaded: (uploaded) => attachmentsRef.current?.recordUpload(uploaded),
        onStart: () => setUploading((n) => n + 1),
        onSettled: () => setUploading((n) => Math.max(0, n - 1)),
        onError: setUploadError,
      });
    },
    setDropTarget,
  };

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    onUploadingChange?.(uploading > 0);
  }, [uploading, onUploadingChange]);

  useEffect(() => () => onUploadingChange?.(false), [onUploadingChange]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }
    const separator = detectLineSeparator(initialTextRef.current);
    const initialPrefs = getViewPrefs();
    const formattingKeymap = keymap.of([
      { key: "Mod-b", run: whenEditable((view) => wrapSelection(view, "**", "**", "bold")) },
      { key: "Mod-i", run: whenEditable((view) => wrapSelection(view, "*", "*", "italic")) },
      { key: "Mod-e", run: whenEditable((view) => wrapSelection(view, "`", "`", "code")) },
      { key: "Mod-Shift-k", run: whenEditable(insertLink) },
    ]);

    const completionSources: CompletionSources = {
      getNotes: () => pkmRef.current?.notes ?? [],
      getTemplates: () => templatesRef.current,
      loadTemplates: async () => {
        const load = pkmRef.current?.loadTemplates;
        if (load !== undefined) {
          templatesRef.current = await load();
        }
      },
      getTitle: () => {
        const current = pkmRef.current;
        const note = current?.notes.find((n) => n.id === current.currentFileId);
        return note === undefined ? "" : noteStem(note.name);
      },
      getFolder: () => {
        const current = pkmRef.current;
        const note = current?.notes.find((n) => n.id === current.currentFileId);
        return note === undefined ? "" : note.path.join("/");
      },
      getFrontmatter: () => frontmatterRef.current ?? null,
    };

    const images = () => imageHandlersRef.current;
    const imageEvents = Prec.high(
      EditorView.domEventHandlers({
        paste: (event, view) => {
          if (view.state.readOnly) {
            return false;
          }
          const files = imageFiles(event.clipboardData);
          // Office apps put a rendered image next to the copied text: keep those as text.
          if (files.length === 0 || (event.clipboardData?.getData("text/plain") ?? "") !== "") {
            return false;
          }
          event.preventDefault();
          images().insert(view, files, view.state.selection.main.head);
          return true;
        },
        dragover: (event, view) => {
          if (view.state.readOnly || !dragHasFiles(event.dataTransfer)) {
            return false;
          }
          event.preventDefault();
          if (event.dataTransfer) {
            event.dataTransfer.dropEffect = "copy";
          }
          images().setDropTarget(true);
          return true;
        },
        dragleave: (event, view) => {
          if (event.relatedTarget instanceof Node && view.dom.contains(event.relatedTarget)) {
            return false;
          }
          images().setDropTarget(false);
          return false;
        },
        dragend: () => {
          images().setDropTarget(false);
          return false;
        },
        drop: (event, view) => {
          images().setDropTarget(false);
          const files = imageFiles(event.dataTransfer);
          // A read-only editor falls through to CodeMirror, which refuses the drop.
          if (view.state.readOnly || files.length === 0) {
            return false;
          }
          event.preventDefault();
          let pos: number | null = null;
          try {
            pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
          } catch {
            // Layout is unavailable (e.g. a hidden editor): fall back to the cursor.
          }
          images().insert(view, files, pos ?? view.state.selection.main.head);
          return true;
        },
      }),
    );

    const initialFenceMetas = fencePreviewMetasRef.current;
    appliedFenceMetasKeyRef.current = initialFenceMetas.key;
    appliedPkmRef.current = pkmRef.current;

    const state = EditorState.create({
      doc: initialTextRef.current,
      extensions: [
        EDITOR_THEME,
        yamlFrontmatter({
          content: markdown({ base: markdownLanguage, codeLanguages: matchCodeLanguage }),
        }),
        syntaxHighlighting(MARKDOWN_HIGHLIGHT),
        syntaxHighlighting(CODE_HIGHLIGHT),
        syntaxHighlighting(YAML_HIGHLIGHT),
        livePreview({ linkSlots: linkWidgets, tableSlots: tableWidgets }),
        pkmCompartmentRef.current.of(editorPkm.of(pkmRef.current)),
        history(),
        imagePlaceholders,
        imagePreviewsRef.current.of(imageExtensionRef.current),
        fencePreviews(fenceWidgets),
        fencePluginsRef.current.of(fencePreviewPlugins.of(initialFenceMetas.metas)),
        fenceWidgetTheme,
        queryPreviewTheme,
        imageEvents,
        MARKDOWN_EDITING,
        pkmCompletions(completionSources),
        formattingKeymap,
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.lineWrapping,
        placeholder("Click anywhere to start writing…"),
        focusModeRef.current.of(initialPrefs.focusMode ? focusMode : MODE_OFF),
        typewriterRef.current.of(initialPrefs.typewriterMode ? typewriterMode : MODE_OFF),
        readOnlyRef.current.of(readOnlyLock(readOnlyValueRef.current)),
        // Permanent tabindex="0" keeps the editor focusable when locked (contenteditable="false")
        // and avoids a brief unfocusable gap when unlocking, which otherwise blurs in Chrome.
        EditorView.contentAttributes.of({ "aria-label": "Note text", tabindex: "0" }),
        pointerFocus,
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const serialized = update.state.doc.sliceString(0, undefined, separator);
            const found = hasQueryFence(serialized);
            if (!update.transactions.some((tr) => tr.annotation(externalSync) === true)) {
              onChangeRef.current(serialized);
            }
            setHasQueryBlocks((prev) => (prev === found ? prev : found));
            if (found) {
              scheduleLiveDraft();
            }
          }
        }),
      ],
    });
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
    const view = new EditorView({ state, parent: shadow, root: shadow });
    adoptUserSheet(shadow);
    viewRef.current = view;
    if (editorRef) {
      editorRef.current = {
        focus: (toEnd = false) => {
          if (toEnd) {
            const end = view.state.doc.length;
            view.dispatch({ selection: EditorSelection.cursor(end) });
          }
          view.focus();
        },
        goToLine: (lineNumber: number) => {
          const clamped = Math.max(1, Math.min(lineNumber, view.state.doc.lines));
          const line = view.state.doc.line(clamped);
          view.dispatch({
            selection: EditorSelection.cursor(line.from),
            effects: EditorView.scrollIntoView(line.from, { y: "center" }),
          });
          view.focus();
        },
        replaceText: (nextText: string) => syncDocument(view, nextText, true),
        syncText: (nextText: string, cursorPos?: number) => {
          syncDocument(view, nextText, false);
          if (cursorPos !== undefined) {
            const clamped = Math.max(0, Math.min(cursorPos, view.state.doc.length));
            view.dispatch({ selection: EditorSelection.cursor(clamped) });
          }
        },
      };
    }
    if (initialCursorRef.current !== undefined) {
      const pos = Math.max(0, Math.min(initialCursorRef.current, view.state.doc.length));
      view.dispatch({ selection: EditorSelection.cursor(pos) });
      if (autoFocusRef.current) {
        view.focus();
      }
    } else if (autoFocusRef.current) {
      const end = view.state.doc.length;
      if (end > 0) {
        view.dispatch({ selection: EditorSelection.cursor(end) });
      }
      view.focus();
    }
    return () => {
      if (editorRef) {
        editorRef.current = null;
      }
      viewRef.current = null;
      view.destroy();
    };
  }, [editorRef, fenceWidgets, linkWidgets, tableWidgets, scheduleLiveDraft]);

  useEffect(() => () => clearTimeout(liveDraftTimerRef.current), []);

  // Refresh the live-draft overlay when frontmatter or text changes outside CodeMirror
  // (e.g., Visual-mode property edits or external syncs) while the editor is active.
  useEffect(() => {
    if (!hasQueryBlocks || !active) {
      return;
    }
    scheduleLiveDraft();
  }, [hasQueryBlocks, active, frontmatter, text, scheduleLiveDraft]);

  useEffect(() => {
    if (slots.length > 0 || linkSlots.length > 0 || tableSlots.length > 0) {
      viewRef.current?.requestMeasure();
    }
  }, [slots, linkSlots, tableSlots]);

  useEffect(() => {
    if (appliedPkmRef.current === pkm) {
      return;
    }
    appliedPkmRef.current = pkm;
    viewRef.current?.dispatch({
      effects: pkmCompartmentRef.current.reconfigure(editorPkm.of(pkm)),
    });
  }, [pkm]);

  // Hidden → shown: catch up with text edited elsewhere, then focus where the cursor was left.
  useEffect(() => {
    const wasActive = activeRef.current;
    activeRef.current = active;
    const view = viewRef.current;
    if (!active || wasActive || view === null) {
      return;
    }
    if (textRef.current !== undefined) {
      syncDocument(view, textRef.current);
    }
    if (autoFocusRef.current) {
      view.focus();
    }
  }, [active]);

  // Flush liveDraft immediately when query widgets become active (closing fence completed or
  // hidden → shown transition) and cancel pending timers when query blocks disappear or hide.
  useEffect(() => {
    clearTimeout(liveDraftTimerRef.current);
    if (hasQueryBlocks && active) {
      setLiveDraft(getFullTextRef.current?.());
    }
  }, [hasQueryBlocks, active]);

  useEffect(() => {
    reconfigure(viewRef.current, focusModeRef.current, prefs.focusMode ? focusMode : MODE_OFF);
    reconfigure(
      viewRef.current,
      typewriterRef.current,
      prefs.typewriterMode ? typewriterMode : MODE_OFF,
    );
  }, [prefs.focusMode, prefs.typewriterMode]);

  useEffect(() => {
    const view = viewRef.current;
    if (view !== null && view.state.readOnly !== readOnly) {
      view.dispatch({ effects: readOnlyRef.current.reconfigure(readOnlyLock(readOnly)) });
    }
    setViewReadOnly(readOnly);
  }, [readOnly]);

  useEffect(() => {
    reconfigure(viewRef.current, imagePreviewsRef.current, imageExtension);
  }, [imageExtension]);

  const fenceMetasKey = fencePreviewMetas.key;
  useEffect(() => {
    if (appliedFenceMetasKeyRef.current === fenceMetasKey) {
      return;
    }
    appliedFenceMetasKeyRef.current = fenceMetasKey;
    viewRef.current?.dispatch({
      effects: fencePluginsRef.current.reconfigure(
        fencePreviewPlugins.of(fencePreviewMetasRef.current.metas),
      ),
    });
  }, [fenceMetasKey]);

  const run = useCallback((command: (view: EditorView) => boolean) => {
    if (viewRef.current) {
      command(viewRef.current);
    }
  }, []);

  const pickImage = useCallback(() => fileInputRef.current?.click(), []);

  return (
    <div className="flex flex-1 flex-col space-y-3">
      {toolbarContainer && !readOnly
        ? createPortal(<FormattingToolbar run={run} pickImage={pickImage} />, toolbarContainer)
        : null}
      {aboveEditor}

      <input
        ref={fileInputRef}
        type="file"
        accept={IMAGE_ACCEPT}
        multiple
        hidden
        tabIndex={-1}
        aria-label="Choose an image to insert"
        onChange={(event) => {
          const input = event.currentTarget;
          const files = Array.from(input.files ?? []);
          input.value = "";
          const view = viewRef.current;
          if (view !== null) {
            imageHandlersRef.current.insert(view, files, view.state.selection.main.head);
          }
        }}
      />
      {uploading > 0 && (
        <p role="status" className="text-xs text-neutral-500 dark:text-neutral-400">
          Uploading {uploading} {uploading === 1 ? "image" : "images"}…
        </p>
      )}
      {uploadError !== null && (
        <div
          role="alert"
          className="flex items-start justify-between gap-3 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
        >
          <p>{uploadError}</p>
          <button
            type="button"
            onClick={() => setUploadError(null)}
            className="shrink-0 rounded-md border border-red-200 bg-white px-2 py-0.5 text-xs font-medium text-red-700 hover:bg-red-50 dark:border-red-900/60 dark:bg-red-950 dark:text-red-300"
          >
            Dismiss
          </button>
        </div>
      )}
      <div
        ref={hostRef}
        data-testid="editor-host"
        data-drop-target={dropTarget ? "true" : undefined}
        className="min-h-[60vh] flex-1 cursor-text rounded-lg transition-shadow data-[drop-target=true]:bg-blue-50/40 data-[drop-target=true]:ring-2 data-[drop-target=true]:ring-blue-400/60 dark:data-[drop-target=true]:bg-blue-950/20"
      />
      {hasQueryBlocks && (
        <QueryVaultDocumentsProvider enabled={active}>
          {slots.map((slot) =>
            slot.language === "query"
              ? createPortal(
                  <QueryBlock
                    source={slot.source}
                    ordinal={slot.ordinal}
                    live={slot.mode === "live"}
                    inEditor
                    currentNoteText={liveDraft}
                    getCurrentNoteText={readCurrentNoteText}
                    onToggleTask={handleToggleTask}
                    onContentChange={onSlotContentChange(slot.dom)}
                  />,
                  slot.dom,
                  String(slot.key),
                )
              : null,
          )}
        </QueryVaultDocumentsProvider>
      )}
      {slots.map((slot) => {
        if (slot.language === "query") {
          return null;
        }
        const plugin =
          resolveFencePlugin(slot.language, "live-preview") ??
          (enabledPlugins.length > 0
            ? resolveFencePlugin(slot.language, "live-preview", enabledPlugins)
            : undefined);
        if (plugin !== undefined) {
          return createPortal(
            <EditorFenceHost
              key={plugin.key ?? plugin.language}
              slot={slot}
              plugin={plugin}
              view={viewRef.current}
              readOnly={viewReadOnly}
              initialHeight={fenceWidgets.heightFor(slot.language, slot.ordinal)}
              onContentChange={onSlotContentChange(slot.dom)}
            />,
            slot.dom,
            String(slot.key),
          );
        }
        const unapproved = unapprovedByLanguage.get(slot.language);
        if (unapproved !== undefined) {
          return createPortal(
            <UserPluginApprovalNotice
              key={`approval:${unapproved.id}:${unapproved.status}`}
              entry={unapproved}
              codeBlock={
                <pre className="cm-fence-fallback">
                  <code>{slot.source}</code>
                </pre>
              }
              source={slot.source}
              onContentChange={onSlotContentChange(slot.dom)}
            />,
            slot.dom,
            String(slot.key),
          );
        }
        return null;
      })}
      {linkSlots.map((slot) => {
        const data = slot.data;
        if (data.kind === "link") {
          return createPortal(
            <MarkdownLink href={data.href} title={data.title} className="cm-md-link">
              {data.label}
            </MarkdownLink>,
            slot.dom,
            String(slot.key),
          );
        }
        if (data.kind === "wikilink") {
          return createPortal(
            <Wikilink target={data.target} heading={data.heading}>
              {data.label}
            </Wikilink>,
            slot.dom,
            String(slot.key),
          );
        }
        return createPortal(
          <BareUrlBookmark url={data.url}>
            <MarkdownLink href={data.url} className="cm-md-link">
              {data.url}
            </MarkdownLink>
          </BareUrlBookmark>,
          slot.dom,
          String(slot.key),
        );
      })}
      {tableSlots.map((slot) =>
        createPortal(
          <EditorTablePortal
            slot={slot.data}
            dom={slot.dom}
            registry={tableWidgets}
            onMeasure={requestEditorMeasure}
          />,
          slot.dom,
          String(slot.key),
        ),
      )}
    </div>
  );
}

function EditorTablePortal({
  slot,
  dom,
  registry,
  onMeasure,
}: {
  readonly slot: EditorTableSlot;
  readonly dom: HTMLElement;
  readonly registry: WidgetSlotRegistry<EditorTableSlot>;
  readonly onMeasure: () => void;
}) {
  const { table, ordinal, selectCell } = slot;

  useLayoutEffect(() => {
    registry.settle(dom, tableHeightKey(ordinal));
    onMeasure();
  }, [dom, onMeasure, ordinal, registry, table.source]);

  const handleCellClick = (event: ReactMouseEvent, relativeFrom: number) => {
    const target = event.target;
    const el =
      target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
    if (el?.closest("a, button") !== null) {
      return;
    }
    selectCell(relativeFrom);
  };

  return (
    <table className="cm-md-table">
      <thead>
        <tr>
          {table.header.map((cell, colIndex) => {
            const align = table.alignments[colIndex] ?? null;
            return (
              <th
                key={colIndex}
                scope="col"
                className={tableAlignmentClass(align)}
                data-align={align ?? undefined}
                onClick={(event) => handleCellClick(event, cell.relativeFrom)}
              >
                <InlineMarkdown text={cell.text} />
              </th>
            );
          })}
        </tr>
      </thead>
      {table.rows.length > 0 && (
        <tbody>
          {table.rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, colIndex) => {
                const align = table.alignments[colIndex] ?? null;
                return (
                  <td
                    key={colIndex}
                    className={tableAlignmentClass(align)}
                    data-align={align ?? undefined}
                    onClick={(event) => handleCellClick(event, cell.relativeFrom)}
                  >
                    <InlineMarkdown text={cell.text} />
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      )}
    </table>
  );
}
