/** Tailwind classes shared by the app's ui-sdk Tooltips (light and dark). */

/**
 * The tooltip bubble: a small inverted chip that grows out of its trigger,
 * fades only under reduced motion, and skips the animation when it opens at
 * once after another tooltip.
 */
export const TOOLTIP_CONTENT_CLASS =
  "z-50 max-w-xs rounded-md bg-neutral-900 px-2 py-1 text-xs font-medium break-words text-white shadow-md origin-(--transform-origin) transition-[opacity,scale] duration-150 ease-out data-starting-style:opacity-0 data-ending-style:opacity-0 motion-safe:data-starting-style:scale-95 motion-safe:data-ending-style:scale-95 data-instant:transition-none dark:bg-neutral-100 dark:text-neutral-900";

/** The platform keys (⌘S, Ctrl+S) next to a tooltip's text. */
export const TOOLTIP_SHORTCUT_CLASS = "ml-2 text-neutral-400 dark:text-neutral-500";

/** A second line under a tooltip's label that says more about the control. */
export const TOOLTIP_DESCRIPTION_CLASS = "block font-normal text-neutral-300 dark:text-neutral-600";
