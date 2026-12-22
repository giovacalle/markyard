import { ToolbarButton } from "@ui-sdk/react/toolbar";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { OverflowToolbar, type OverflowToolbarItem } from "./components/OverflowToolbar";

const ITEM_WIDTH = 30;
const CHEVRON_WIDTH = 28;
const LABELS = ["One", "Two", "Three", "Four", "Five", "Six"];

function items(onPress = vi.fn()): OverflowToolbarItem[] {
  return LABELS.map((label, index) => ({
    key: label,
    separatorBefore: index === 3,
    node: (
      <ToolbarButton type="button" aria-label={label} onClick={() => onPress(label)}>
        {label[0]}
      </ToolbarButton>
    ),
  }));
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  readonly targets: Element[] = [];
  constructor(private readonly callback: ResizeObserverCallback) {
    FakeResizeObserver.instances.push(this);
  }
  observe(target: Element) {
    this.targets.push(target);
  }
  unobserve() {}
  disconnect() {
    this.targets.length = 0;
  }
  resize(width: number, height = 32) {
    const entries = this.targets.map(
      (target) => ({ target, contentRect: { width, height } }) as unknown as ResizeObserverEntry,
    );
    this.callback(entries, this as unknown as ResizeObserver);
  }
}

/** Lays every item out ITEM_WIDTH apart from the row's left edge, as one unwrapped row would. */
const measured = vi.fn<(key: string) => void>();
function rect(left: number, width: number): DOMRect {
  return {
    left,
    right: left + width,
    width,
    top: 0,
    bottom: 28,
    height: 28,
    x: left,
    y: 0,
  } as DOMRect;
}

beforeEach(() => {
  FakeResizeObserver.instances = [];
  measured.mockClear();
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const key = this.getAttribute("data-overflow-item");
    if (key !== null) {
      measured(key);
      return rect(LABELS.indexOf(key) * ITEM_WIDTH, ITEM_WIDTH);
    }
    if (this.hasAttribute("data-overflow-chevron")) {
      return rect(LABELS.length * ITEM_WIDTH, CHEVRON_WIDTH);
    }
    return rect(0, 0);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function resize(width: number, height?: number) {
  act(() => {
    for (const observer of FakeResizeObserver.instances) {
      observer.resize(width, height);
    }
  });
}

function mount(onPress = vi.fn()) {
  const keepFocus = (event: { preventDefault: () => void }) => event.preventDefault();
  render(
    <OverflowToolbar
      aria-label="Formatting"
      items={items(onPress)}
      onPointerDown={keepFocus}
      onMouseDown={keepFocus}
    />,
  );
  return screen.getByRole("toolbar", { name: "Formatting" });
}

const names = (container: HTMLElement) =>
  within(container)
    .getAllByRole("button")
    .map((button) => {
      const labelledBy = button.getAttribute("aria-labelledby");
      const label = labelledBy === null ? null : document.getElementById(labelledBy);
      return button.getAttribute("aria-label") ?? label?.textContent ?? button.textContent;
    });

describe("OverflowToolbar", () => {
  it("shows every item in one row, with no chevron, when they all fit", () => {
    const toolbar = mount();
    resize(LABELS.length * ITEM_WIDTH);
    expect(names(toolbar)).toEqual(LABELS);
    expect(screen.queryByRole("button", { name: "More formatting" })).toBeNull();
  });

  it("shows every item without ResizeObserver support", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    const toolbar = mount();
    expect(names(toolbar)).toEqual(LABELS);
    expect(screen.queryByRole("button", { name: "More formatting" })).toBeNull();
  });

  it("moves the tail behind a chevron that toggles a second row", () => {
    const onPress = vi.fn();
    const toolbar = mount(onPress);
    // 120px: the chevron (28) leaves room for three 30px items.
    resize(120);
    expect(names(toolbar)).toEqual(["One", "Two", "Three", "More formatting"]);
    const chevron = screen.getByRole("button", { name: "More formatting" });
    expect(chevron).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(chevron);
    expect(chevron).toHaveAttribute("aria-expanded", "true");
    const overflow = screen.getByTestId("toolbar-overflow-row");
    expect(names(overflow)).toEqual(["Four", "Five", "Six"]);
    // The tail keeps its order after the first row, and the chevron, in one roving focus.
    expect(names(toolbar)).toEqual([
      "One",
      "Two",
      "Three",
      "More formatting",
      "Four",
      "Five",
      "Six",
    ]);
    // A separator never leads a row.
    expect(overflow.firstElementChild?.querySelector('[role="separator"]')).toBeNull();

    fireEvent.click(within(overflow).getByRole("button", { name: "Five" }));
    expect(onPress).toHaveBeenCalledWith("Five");

    fireEvent.click(chevron);
    expect(chevron).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("toolbar-overflow-row")).toBeNull();
  });

  it("keeps editor focus when the chevron is pressed", () => {
    mount();
    resize(120);
    const chevron = screen.getByRole("button", { name: "More formatting" });
    expect(fireEvent.pointerDown(chevron)).toBe(false);
    expect(fireEvent.mouseDown(chevron)).toBe(false);
  });

  it("measures item widths once, so resizes and a taller second row never re-measure", () => {
    mount();
    resize(120);
    const calls = measured.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "More formatting" }));
    resize(120, 64);
    resize(119.6);
    resize(180);
    resize(60);
    expect(measured.mock.calls.length).toBe(calls);
    expect(names(screen.getByRole("toolbar"))[0]).toBe("One");
  });

  it("drops the chevron and the second row once everything fits again", () => {
    const toolbar = mount();
    resize(120);
    fireEvent.click(screen.getByRole("button", { name: "More formatting" }));
    resize(500);
    expect(names(toolbar)).toEqual(LABELS);
    expect(screen.queryByTestId("toolbar-overflow-row")).toBeNull();
  });
});
