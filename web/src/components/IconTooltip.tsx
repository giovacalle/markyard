import { Tooltip, TooltipContent, TooltipShortcut, TooltipTrigger } from "@ui-sdk/react/tooltip";
import { useId, type ReactElement, type ReactNode } from "react";
import {
  TOOLTIP_CONTENT_CLASS,
  TOOLTIP_DESCRIPTION_CLASS,
  TOOLTIP_SHORTCUT_CLASS,
} from "./tooltipStyles";

/**
 * Names an icon-only control with a ui-sdk tooltip: `label` is both what the
 * tooltip shows and the control's accessible name. Extras show beside it but
 * stay out of the name:
 * - `shortcut` (ui-sdk syntax, `"mod+b"`) shows the platform's keys and sets
 *   the control's `aria-keyshortcuts`; it doesn't bind them.
 * - `description` shows on a second line and becomes the accessible description.
 * - `hint` (a sort order) is visual only.
 */
export function IconTooltip({
  label,
  description,
  shortcut,
  hint,
  side = "bottom",
  render,
  children,
}: {
  label: string;
  description?: string;
  shortcut?: string;
  hint?: string;
  side?: "top" | "right" | "bottom" | "left";
  /** The control, without children or `aria-label`; its props merge with the trigger's. */
  render: ReactElement;
  /** The icon. */
  children: ReactNode;
}) {
  const descriptionId = useId();
  return (
    <Tooltip type="label" shortcut={shortcut}>
      <TooltipTrigger
        render={render}
        aria-describedby={description === undefined ? undefined : descriptionId}
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side={side} className={TOOLTIP_CONTENT_CLASS}>
        {label}
        {hint !== undefined && (
          <span aria-hidden="true" className={TOOLTIP_SHORTCUT_CLASS}>
            {hint}
          </span>
        )}
        {shortcut !== undefined && <TooltipShortcut className={TOOLTIP_SHORTCUT_CLASS} />}
        {description !== undefined && (
          <span id={descriptionId} aria-hidden="true" className={TOOLTIP_DESCRIPTION_CLASS}>
            {description}
          </span>
        )}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Says more about a control that already has its name, such as where a link
 * opens or why a button is unavailable: the tooltip describes the control and
 * turns off while `description` is unset, keeping the control mounted (and focused) as it toggles.
 * Pair it with `aria-disabled` rather than `disabled`, which would keep the
 * tooltip from ever showing, and ignore presses yourself.
 */
export function DescriptionTooltip({
  description,
  side = "top",
  render,
  children,
}: {
  description: string | undefined;
  side?: "top" | "right" | "bottom" | "left";
  /** The control, without children; its props merge with the trigger's. */
  render: ReactElement;
  children: ReactNode;
}) {
  return (
    <Tooltip type="description" disabled={description === undefined}>
      <TooltipTrigger render={render}>{children}</TooltipTrigger>
      <TooltipContent side={side} className={TOOLTIP_CONTENT_CLASS}>
        {description ?? ""}
      </TooltipContent>
    </Tooltip>
  );
}
