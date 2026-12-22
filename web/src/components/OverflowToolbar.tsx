import { Toolbar, ToolbarButton, ToolbarSeparator } from "@ui-sdk/react/toolbar";
import {
  type ComponentProps,
  type ReactElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { visibleItemCount } from "../toolbarOverflow";
import { ChevronIcon } from "./icons";
import { IconTooltip } from "./IconTooltip";

export interface OverflowToolbarItem {
  /** Stable and unique: it names the item's slot while it is measured. */
  key: string;
  /** Draws a separator before the item, unless the item starts a row. */
  separatorBefore?: boolean;
  /** A toolbar control (ToolbarButton, Toggle, ...), usually wrapped in an IconTooltip. */
  node: ReactElement;
}

interface Measurement {
  itemsKey: string;
  widths: number[];
  chevron: number;
}

const SEPARATOR_CLASS = "mx-1 h-4 w-px shrink-0 bg-neutral-200 dark:bg-neutral-700";

/**
 * A ui-sdk Toolbar that keeps one row: the items that fit show in order, and when any do not, a
 * chevron at the end of the row toggles a second row holding the rest. Both rows and the chevron
 * share the toolbar's single roving tab stop.
 *
 * Item widths are measured once, from a layout with every item in one row, and the row's width
 * comes from a ResizeObserver on the toolbar, which a second row never widens: the split is a
 * function of the width alone, so it never loops between one and two rows. Without
 * ResizeObserver every item shows, wrapping.
 */
export function OverflowToolbar({
  items,
  moreLabel = "More formatting",
  className = "",
  ...toolbarProps
}: {
  items: OverflowToolbarItem[];
  moreLabel?: string;
  className?: string;
} & Omit<ComponentProps<typeof Toolbar>, "children" | "className">) {
  const supported = typeof ResizeObserver === "function";
  const itemsKey = items.map((item) => item.key).join("\n");
  const rowRef = useRef<HTMLDivElement>(null);
  const [measurement, setMeasurement] = useState<Measurement | null>(null);
  const [available, setAvailable] = useState<number | null>(null);
  const [expanded, setExpanded] = useState(false);
  const measuring = supported && measurement?.itemsKey !== itemsKey;

  // Reads the one-row layout rendered while `measuring`; a hidden or detached row measures zero
  // and is retried on the next resize.
  const measure = useCallback(() => {
    const row = rowRef.current;
    if (row === null) {
      return;
    }
    const rowLeft = row.getBoundingClientRect().left;
    const widths: number[] = [];
    let previousEnd = rowLeft;
    for (const element of row.querySelectorAll("[data-overflow-item]")) {
      const end = element.getBoundingClientRect().right;
      widths.push(Math.max(0, end - previousEnd));
      previousEnd = end;
    }
    const chevron = row.querySelector("[data-overflow-chevron]")?.getBoundingClientRect().width;
    if (widths.every((width) => width === 0) || !chevron) {
      return;
    }
    const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 0;
    setMeasurement({ itemsKey, widths, chevron: chevron + gap });
  }, [itemsKey]);

  useLayoutEffect(() => {
    if (measuring) {
      measure();
    }
  }, [measuring, measure]);

  const measuringRef = useRef(measuring);
  measuringRef.current = measuring;
  useEffect(() => {
    const toolbar = rowRef.current?.parentElement;
    if (!supported || !toolbar) {
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const width = entries[entries.length - 1]?.contentRect.width;
      if (width === undefined) {
        return;
      }
      setAvailable(Math.floor(width));
      if (measuringRef.current) {
        measure();
      }
    });
    observer.observe(toolbar);
    return () => observer.disconnect();
  }, [supported, measure]);

  const visible =
    measuring || measurement === null || available === null
      ? items.length
      : visibleItemCount(measurement.widths, available, measurement.chevron);
  const overflowing = visible < items.length;
  const showChevron = measuring || overflowing;

  const renderItem = (item: OverflowToolbarItem, leading: boolean) => (
    <span
      key={item.key}
      data-overflow-item={item.key}
      className="inline-flex shrink-0 items-center gap-0.5"
    >
      {item.separatorBefore && !leading && <ToolbarSeparator className={SEPARATOR_CLASS} />}
      {item.node}
    </span>
  );

  return (
    <Toolbar {...toolbarProps} className={`flex min-w-0 flex-col gap-1 ${className}`}>
      <div
        ref={rowRef}
        data-overflow-row=""
        className={`flex min-w-0 items-center gap-0.5 ${supported ? "overflow-hidden" : "flex-wrap"}`}
      >
        {items.slice(0, visible).map((item, index) => renderItem(item, index === 0))}
        {showChevron && (
          <IconTooltip
            label={moreLabel}
            render={
              <ToolbarButton
                type="button"
                data-overflow-chevron=""
                aria-expanded={expanded}
                onClick={() => setExpanded((open) => !open)}
                className="ml-auto inline-flex h-7 min-w-7 shrink-0 items-center justify-center rounded-md px-1.5 text-neutral-600 transition-colors hover:bg-neutral-200/70 hover:text-neutral-950 focus-visible:outline-2 focus-visible:outline-blue-600 aria-expanded:bg-neutral-200/70 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-50 dark:aria-expanded:bg-neutral-800"
              />
            }
          >
            <ChevronIcon
              className={`size-3.5 transition-transform ${expanded ? "-rotate-90" : "rotate-90"}`}
            />
          </IconTooltip>
        )}
      </div>
      {overflowing && expanded && (
        <div
          data-testid="toolbar-overflow-row"
          className="flex min-w-0 flex-wrap items-center gap-0.5"
        >
          {items.slice(visible).map((item, index) => renderItem(item, index === 0))}
        </div>
      )}
    </Toolbar>
  );
}
