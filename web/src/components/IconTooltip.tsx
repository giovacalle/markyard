import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip";
import type { ReactElement, ReactNode } from "react";
import { TOOLTIP_CONTENT_CLASS, TOOLTIP_SHORTCUT_CLASS } from "./tooltipStyles";

/**
 * Names an icon-only control with a ui-sdk tooltip: `label` is both what the
 * tooltip shows and the control's accessible name. `hint` (a shortcut, a sort
 * order) shows beside it but stays out of the name; pass it to the control
 * another way, such as `aria-keyshortcuts`, when it matters to assistive tech.
 */
export function IconTooltip({
  label,
  hint,
  side = "bottom",
  render,
  children,
}: {
  label: string;
  hint?: string;
  side?: "top" | "right" | "bottom" | "left";
  /** The control, without children or `aria-label`; its props merge with the trigger's. */
  render: ReactElement;
  /** The icon. */
  children: ReactNode;
}) {
  return (
    <Tooltip type="label">
      <TooltipTrigger render={render}>{children}</TooltipTrigger>
      <TooltipContent side={side} className={TOOLTIP_CONTENT_CLASS}>
        {label}
        {hint !== undefined && (
          <span aria-hidden="true" className={TOOLTIP_SHORTCUT_CLASS}>
            {hint}
          </span>
        )}
      </TooltipContent>
    </Tooltip>
  );
}
