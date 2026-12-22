// Generic portal-slot registry for CodeMirror widgets hosted inside Editor's shadow root.
// Mirrors `FenceWidgetRegistry` so inline and block React widgets (links, bookmarks, callouts,
// tables, code frames) can render through `Editor`'s React tree without per-widget roots.

export interface WidgetSlot<T> {
  readonly key: number;
  readonly dom: HTMLElement;
  readonly data: T;
}

export class WidgetSlotRegistry<T> {
  private nextKey = 1;
  private readonly slots = new Map<HTMLElement, WidgetSlot<T>>();
  private readonly listeners = new Set<() => void>();
  private snapshot: readonly WidgetSlot<T>[] = [];

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): readonly WidgetSlot<T>[] => this.snapshot;

  mount(dom: HTMLElement, data: T, equals?: (prev: T, next: T) => boolean): void {
    const existing = this.slots.get(dom);
    if (existing !== undefined && (equals ? equals(existing.data, data) : existing.data === data)) {
      return;
    }
    const key = existing?.key ?? this.nextKey++;
    this.slots.set(dom, { key, dom, data });
    this.emit();
  }

  unmount(dom: HTMLElement): void {
    if (!this.slots.delete(dom)) {
      return;
    }
    this.emit();
  }

  private emit(): void {
    this.snapshot = Array.from(this.slots.values());
    for (const listener of this.listeners) {
      listener();
    }
  }
}
