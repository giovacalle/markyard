/** The part of a Dexie table the local cache uses. */
export interface Rows<Row, Key> {
  get(key: Key): PromiseLike<Row | undefined>;
  put(row: Row): PromiseLike<unknown>;
  add(row: Row): PromiseLike<Key>;
  delete(key: Key): PromiseLike<void>;
  clear(): PromiseLike<void>;
  count(): PromiseLike<number>;
  each(visit: (row: Row) => void): PromiseLike<void>;
  toArray(): PromiseLike<Row[]>;
  bulkGet(keys: Key[]): PromiseLike<(Row | undefined)[]>;
  bulkPut(rows: readonly Row[]): PromiseLike<unknown>;
  bulkDelete(keys: Key[]): PromiseLike<void>;
  toCollection(): { primaryKeys(): PromiseLike<Key[]> };
  orderBy(key: string): {
    /** Only ever called with the table's key. */
    toArray(): PromiseLike<Row[]>;
    /** Visits each row's `key` and primary key, in no order to rely on. */
    eachKey(visit: (value: unknown, row: { primaryKey: Key }) => void): PromiseLike<void>;
  };
}

/**
 * Changes to one table that IndexedDB refused, read together with the rows it still holds.
 * An unreadable stored table reads as empty.
 */
export class UnstoredRows<Row, Key extends string | number> implements Rows<Row, Key> {
  /** `null` marks a row that is deleted here but may still be stored. */
  private readonly changes = new Map<Key, Row | null>();
  private cleared = false;
  private lastKey = 0;
  /** Moves with every change. */
  version = 0;

  constructor(
    private readonly stored: () => Rows<Row, Key> | undefined,
    private readonly keyName: string,
  ) {}

  private keyOf(row: Row): Key {
    return (row as Record<string, Key>)[this.keyName]!;
  }

  private async readStored<T>(read: (rows: Rows<Row, Key>) => PromiseLike<T>, fallback: T) {
    const rows = this.cleared ? undefined : this.stored();
    if (rows === undefined) {
      return fallback;
    }
    try {
      return await read(rows);
    } catch {
      return fallback;
    }
  }

  get isEmpty(): boolean {
    return this.changes.size === 0 && !this.cleared;
  }

  get isCleared(): boolean {
    return this.cleared;
  }

  get hasRows(): boolean {
    return [...this.changes.values()].some((row) => row !== null);
  }

  /** Whether the current content of `key` exists only here. */
  hasUnstored(key: Key): boolean {
    return (this.changes.get(key) ?? null) !== null;
  }

  /** Writes every change to the stored table, inside the caller's transaction. */
  async store(): Promise<void> {
    await this.storeDeletions();
    for (const row of this.changes.values()) {
      if (row !== null) {
        await this.stored()?.put(row);
      }
    }
  }

  async storeDeletions(): Promise<void> {
    if (this.cleared) {
      await this.stored()?.clear();
    }
    for (const [key, row] of this.changes) {
      if (row === null) {
        await this.stored()?.delete(key);
      }
    }
  }

  forgetDeletions(): void {
    this.cleared = false;
    for (const [key, row] of this.changes) {
      if (row === null) {
        this.changes.delete(key);
      }
    }
  }

  changedKeys(): Set<Key> {
    return new Set(this.changes.keys());
  }

  /** Drops the rows kept here, except those in `keys`. */
  forgetRowsExcept(keys: ReadonlySet<Key>): void {
    for (const [key, row] of this.changes) {
      if (row !== null && !keys.has(key)) {
        this.changes.delete(key);
      }
    }
  }

  forget(): void {
    this.cleared = false;
    this.changes.clear();
  }

  async get(key: Key): Promise<Row | undefined> {
    const change = this.changes.get(key);
    if (change !== undefined) {
      return change ?? undefined;
    }
    return this.readStored((rows) => rows.get(key), undefined);
  }

  private change(key: Key, row: Row | null): void {
    this.version += 1;
    this.changes.set(key, row);
  }

  async put(row: Row): Promise<void> {
    this.change(this.keyOf(row), row);
  }

  /**
   * Adds a row after the others, for a table keyed by an auto-incremented number. The key starts
   * from the clock so it cannot meet one that another tab's insert receives.
   */
  async add(row: Row): Promise<Key> {
    this.lastKey = Math.max(this.lastKey, Date.now());
    for (const existing of await this.toArray()) {
      this.lastKey = Math.max(this.lastKey, Number(this.keyOf(existing)));
    }
    this.lastKey += 1;
    const key = this.lastKey as Key;
    this.change(key, { ...row, [this.keyName]: key });
    return key;
  }

  async delete(key: Key): Promise<void> {
    this.change(key, null);
  }

  async clear(): Promise<void> {
    this.version += 1;
    this.changes.clear();
    this.cleared = true;
  }

  async count(): Promise<number> {
    return (await this.toArray()).length;
  }

  async each(visit: (row: Row) => void): Promise<void> {
    (await this.toArray()).forEach(visit);
  }

  async toArray(): Promise<Row[]> {
    const merged = new Map<Key, Row | null>();
    for (const row of await this.readStored((rows) => rows.toArray(), [])) {
      merged.set(this.keyOf(row), row);
    }
    for (const [key, row] of this.changes) {
      merged.set(key, row);
    }
    return [...merged]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .flatMap(([, row]) => (row === null ? [] : [row]));
  }

  async bulkGet(keys: Key[]): Promise<(Row | undefined)[]> {
    return Promise.all(keys.map((key) => this.get(key)));
  }

  async bulkPut(rows: readonly Row[]): Promise<void> {
    for (const row of rows) {
      await this.put(row);
    }
  }

  async bulkDelete(keys: Key[]): Promise<void> {
    for (const key of keys) {
      await this.delete(key);
    }
  }

  toCollection() {
    return { primaryKeys: async () => (await this.toArray()).map((row) => this.keyOf(row)) };
  }

  orderBy(key: string) {
    return {
      toArray: () => this.toArray(),
      eachKey: (visit: (value: unknown, row: { primaryKey: Key }) => void) =>
        this.each((row) =>
          visit((row as Record<string, unknown>)[key], { primaryKey: this.keyOf(row) }),
        ),
    };
  }
}
