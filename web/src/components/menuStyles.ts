/** Tailwind classes shared by the app's ui-sdk Menus, matching the Popover panels (light and dark). */

// The padding makes a 24px target (WCAG 2.5.8); the negative margin keeps the 18px layout box.
const ACTIONS_MENU_TRIGGER_STATES_CLASS =
  "-m-[3px] rounded p-[5px] transition-colors hover:bg-neutral-300/70 hover:text-neutral-900 data-open:bg-neutral-300/70 data-open:text-neutral-900 dark:hover:bg-neutral-700 dark:hover:text-neutral-100 dark:data-open:bg-neutral-700 dark:data-open:text-neutral-100";

/** The "…" trigger of a file tree row. */
export const ACTIONS_MENU_TRIGGER_CLASS = `text-neutral-400 dark:text-neutral-500 ${ACTIONS_MENU_TRIGGER_STATES_CLASS}`;

/** The "…" trigger of a kanban card: darker at rest, as it sits on a white card (WCAG 1.4.11). */
export const KANBAN_CARD_ACTIONS_TRIGGER_CLASS = `text-neutral-500 dark:text-neutral-400 ${ACTIONS_MENU_TRIGGER_STATES_CLASS}`;

const MENU_PANEL_CLASS =
  "z-50 rounded-xl border border-neutral-200 bg-white p-1 text-neutral-900 shadow-lg outline-none dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-100";

/** The popup of a file tree row's actions. */
export const ACTIONS_MENU_CONTENT_CLASS = `${MENU_PANEL_CLASS} w-44`;

/** The popup of an attachment card's copy menu. */
export const COPY_MENU_CONTENT_CLASS = `${MENU_PANEL_CLASS} w-40`;

/** The popup of the tag field's vault suggestions. */
export const TAG_SUGGESTIONS_CONTENT_CLASS = `${MENU_PANEL_CLASS} w-44`;

const MENU_ITEM_BASE_CLASS =
  "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs font-medium outline-none transition-colors select-none data-disabled:cursor-not-allowed data-disabled:opacity-40";

export const MENU_ITEM_CLASS = `${MENU_ITEM_BASE_CLASS} text-neutral-700 data-highlighted:bg-neutral-100 data-disabled:data-highlighted:bg-transparent dark:text-neutral-200 dark:data-highlighted:bg-neutral-800 dark:data-disabled:data-highlighted:bg-transparent`;

export const MENU_ITEM_DESTRUCTIVE_CLASS = `${MENU_ITEM_BASE_CLASS} text-red-600 data-highlighted:bg-red-50 dark:text-red-400 dark:data-highlighted:bg-red-950/60`;

/** The heading of a group of items. */
export const MENU_GROUP_LABEL_CLASS =
  "px-2.5 pt-1.5 pb-1 text-[11px] font-semibold tracking-wide text-neutral-500 uppercase select-none dark:text-neutral-400";

export const MENU_SEPARATOR_CLASS = "my-1 border-t border-neutral-200 dark:border-neutral-800";
