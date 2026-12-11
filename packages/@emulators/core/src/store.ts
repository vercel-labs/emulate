export interface Entity {
  id: number;
  created_at: string;
  updated_at: string;
}

export type InsertInput<T extends Entity> = Omit<T, "id" | "created_at" | "updated_at"> & { id?: number };

export type FilterFn<T> = (item: T) => boolean;
export type SortFn<T> = (a: T, b: T) => number;

export interface QueryOptions<T> {
  filter?: FilterFn<T>;
  sort?: SortFn<T>;
  page?: number;
  per_page?: number;
}

export interface PaginatedResult<T> {
  items: T[];
  total_count: number;
  page: number;
  per_page: number;
  has_next: boolean;
  has_prev: boolean;
}

export interface CollectionSnapshot<T extends Entity = Entity> {
  items: T[];
  autoId: number;
  indexFields: string[];
}

export interface StoreSnapshot {
  collections: Record<string, CollectionSnapshot>;
  data: Record<string, unknown>;
}

export function serializeValue(value: unknown): unknown {
  if (value instanceof Map) {
    return { __type: "Map" as const, entries: [...value.entries()].map(([k, v]) => [k, serializeValue(v)]) };
  }
  if (value instanceof Set) {
    return { __type: "Set" as const, values: [...value.values()] };
  }
  return value;
}

export function deserializeValue(value: unknown): unknown {
  if (value !== null && typeof value === "object" && "__type" in value) {
    const tagged = value as Record<string, unknown>;
    if (tagged.__type === "Map") {
      const entries = tagged.entries as [unknown, unknown][];
      return new Map(entries.map(([k, v]) => [k, deserializeValue(v)]));
    }
    if (tagged.__type === "Set") {
      return new Set(tagged.values as unknown[]);
    }
  }
  return value;
}

export class Collection<T extends Entity> {
  private items = new Map<number, T>();
  private indexes = new Map<string, Map<string | number, Set<number>>>();
  private autoId = 1;
  readonly fieldNames: string[];

  constructor(
    private indexFields: (keyof T)[] = [],
    private onWrite: () => void = () => {},
  ) {
    this.fieldNames = indexFields.map(String).sort();
    for (const field of indexFields) {
      this.indexes.set(String(field), new Map());
    }
  }

  private addToIndex(item: T): void {
    for (const field of this.indexFields) {
      const value = item[field];
      if (value === undefined || value === null) continue;
      const indexMap = this.indexes.get(String(field))!;
      const key = String(value);
      if (!indexMap.has(key)) {
        indexMap.set(key, new Set());
      }
      indexMap.get(key)!.add(item.id);
    }
  }

  private removeFromIndex(item: T): void {
    for (const field of this.indexFields) {
      const value = item[field];
      if (value === undefined || value === null) continue;
      const indexMap = this.indexes.get(String(field))!;
      const key = String(value);
      const ids = indexMap.get(key);
      if (!ids) continue;
      ids.delete(item.id);
      if (ids.size === 0) indexMap.delete(key);
    }
  }

  insert(data: InsertInput<T>): T {
    const now = new Date().toISOString();
    const explicitId = data.id != null && data.id > 0 ? data.id : undefined;
    const id = explicitId ?? this.autoId++;
    if (id >= this.autoId) {
      this.autoId = id + 1;
    }
    const item = {
      ...data,
      id,
      created_at: now,
      updated_at: now,
    } as unknown as T;
    this.items.set(id, item);
    this.addToIndex(item);
    this.onWrite();
    return item;
  }

  get(id: number): T | undefined {
    return this.items.get(id);
  }

  findBy(field: keyof T, value: T[keyof T] | string | number): T[] {
    if (this.indexes.has(String(field))) {
      const ids = this.indexes.get(String(field))!.get(String(value));
      if (!ids) return [];
      return Array.from(ids)
        .map((id) => this.items.get(id)!)
        .filter(Boolean);
    }
    return this.all().filter((item) => item[field] === value);
  }

  findOneBy(field: keyof T, value: T[keyof T] | string | number): T | undefined {
    return this.findBy(field, value)[0];
  }

  update(id: number, data: Partial<T>): T | undefined {
    const existing = this.items.get(id);
    if (!existing) return undefined;
    this.removeFromIndex(existing);
    const updated = {
      ...existing,
      ...data,
      id,
      updated_at: new Date().toISOString(),
    } as T;
    this.items.set(id, updated);
    this.addToIndex(updated);
    this.onWrite();
    return updated;
  }

  delete(id: number): boolean {
    const existing = this.items.get(id);
    if (!existing) return false;
    this.removeFromIndex(existing);
    const deleted = this.items.delete(id);
    if (deleted) this.onWrite();
    return deleted;
  }

  all(): T[] {
    return Array.from(this.items.values());
  }

  query(options: QueryOptions<T> = {}): PaginatedResult<T> {
    let results = this.all();

    if (options.filter) {
      results = results.filter(options.filter);
    }

    const total_count = results.length;

    if (options.sort) {
      results.sort(options.sort);
    }

    const page = options.page ?? 1;
    const per_page = Math.min(options.per_page ?? 30, 100);
    const start = (page - 1) * per_page;
    const paged = results.slice(start, start + per_page);

    return {
      items: paged,
      total_count,
      page,
      per_page,
      has_next: start + per_page < total_count,
      has_prev: page > 1,
    };
  }

  count(filter?: FilterFn<T>): number {
    if (!filter) return this.items.size;
    return this.all().filter(filter).length;
  }

  clear(): void {
    this.items.clear();
    for (const indexMap of this.indexes.values()) {
      indexMap.clear();
    }
    this.autoId = 1;
    this.onWrite();
  }

  /**
   * Deletes the oldest items beyond `max`, where oldest means inserted first, and
   * drops index buckets that end up empty. Returns how many items were deleted.
   */
  trim(max: number): number {
    if (!Number.isFinite(max) || max < 0) throw new RangeError("trim: max must be a non-negative number");
    const excess = this.items.size - Math.floor(max);
    if (excess <= 0) return 0;
    let removed = 0;
    for (const id of this.items.keys()) {
      if (removed >= excess) break;
      const item = this.items.get(id);
      if (!item) continue;
      this.removeFromIndex(item);
      this.items.delete(id);
      removed += 1;
    }
    if (removed > 0) this.onWrite();
    return removed;
  }

  snapshot(): CollectionSnapshot<T> {
    return {
      items: this.all(),
      autoId: this.autoId,
      indexFields: this.fieldNames,
    };
  }

  restore(snap: CollectionSnapshot<T>): void {
    this.clear();
    this.autoId = snap.autoId;
    for (const item of snap.items) {
      this.items.set(item.id, item);
      this.addToIndex(item);
    }
  }
}

export class Store {
  private collections = new Map<string, Collection<any>>();
  private _data = new Map<string, unknown>();
  private writeCount = 0;
  private trackedContainers = new WeakSet<object>();
  private _generation = 0;
  private resetListeners = new Set<() => void>();
  private backgroundWriteListeners = new Set<() => void>();

  /** Counts every write: collection writes, `setData`, resets, restores, and changes to tracked Maps and Sets. */
  get writes(): number {
    return this.writeCount;
  }

  /** Monotonic counter incremented on reset and restore, excluded from snapshots. */
  get generation(): number {
    return this._generation;
  }

  /**
   * Runs `listener` each time `reset()` or `restore()` replaces the store's state, after the new
   * state is in place. Plugins use it to cancel background work that belongs to the old state.
   * Returns a function that removes the listener.
   *
   * Every listener runs even when an earlier one throws. Listener errors are rethrown once all
   * listeners have run, unless `restore()` itself failed, in which case its error wins.
   */
  onReset(listener: () => void): () => void {
    this.resetListeners.add(listener);
    return () => {
      this.resetListeners.delete(listener);
    };
  }

  /**
   * Runs `listener` each time a plugin reports, through `backgroundWriteSettled()`, that work it
   * started outside request handling has finished writing. Hosts use it to persist writes that
   * land after the request that scheduled them was answered. Returns a function that removes it.
   */
  onBackgroundWrite(listener: () => void): () => void {
    this.backgroundWriteListeners.add(listener);
    return () => {
      this.backgroundWriteListeners.delete(listener);
    };
  }

  /** Reports that background work settled, so hosts can save any writes it made. Listener errors are ignored. */
  backgroundWriteSettled(): void {
    for (const listener of [...this.backgroundWriteListeners]) {
      try {
        listener();
      } catch {
        // A host listener failure must not break the plugin's background work.
      }
    }
  }

  /** Runs every reset listener in isolation and returns the errors they threw. */
  private runResetListeners(): unknown[] {
    const errors: unknown[] = [];
    for (const listener of [...this.resetListeners]) {
      try {
        listener();
      } catch (err) {
        errors.push(err);
      }
    }
    return errors;
  }

  private notifyReset(): void {
    throwListenerErrors(this.runResetListeners());
  }

  collection<T extends Entity>(name: string, indexFields: (keyof T)[] = []): Collection<T> {
    const existing = this.collections.get(name);
    if (existing) {
      if (indexFields.length > 0) {
        const requested = indexFields.map(String).sort();
        if (existing.fieldNames.length !== requested.length || existing.fieldNames.some((f, i) => f !== requested[i])) {
          throw new Error(
            `Collection "${name}" already exists with indexes [${existing.fieldNames}] but was requested with [${requested}]`,
          );
        }
      }
      return existing as Collection<T>;
    }
    const col = new Collection<T>(indexFields, () => {
      this.writeCount++;
    });
    this.collections.set(name, col);
    return col;
  }

  getData<V>(key: string): V | undefined {
    return this._data.get(key) as V | undefined;
  }

  setData<V>(key: string, value: V): void {
    if (!this._data.has(key) || this._data.get(key) !== value) this.writeCount++;
    this._data.set(key, value);
    this.track(value);
  }

  /** Counts changes to a Map or Set as store writes; other values are returned untouched. */
  track<T>(container: T): T {
    if (!(container instanceof Map || container instanceof Set) || this.trackedContainers.has(container)) {
      return container;
    }
    this.trackedContainers.add(container);
    const changes: Record<string, (...args: unknown[]) => boolean> = {
      set: (key, value) => !container.has(key) || (container as Map<unknown, unknown>).get(key) !== value,
      add: (value) => !container.has(value),
      delete: (key) => container.has(key),
      clear: () => container.size > 0,
    };
    const methods = container as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const name of container instanceof Map ? ["set", "delete", "clear"] : ["add", "delete", "clear"]) {
      const original = methods[name];
      Object.defineProperty(container, name, {
        value: (...args: unknown[]) => {
          if (changes[name](...args)) this.writeCount++;
          return original.apply(container, args);
        },
      });
    }
    return container;
  }

  reset(): void {
    this._generation += 1;
    for (const collection of this.collections.values()) {
      collection.clear();
    }
    this._data.clear();
    this.writeCount++;
    this.notifyReset();
  }

  snapshot(): StoreSnapshot {
    const collections: Record<string, CollectionSnapshot> = {};
    for (const [name, col] of this.collections) {
      collections[name] = col.snapshot();
    }
    const data: Record<string, unknown> = {};
    for (const [key, value] of this._data) {
      data[key] = serializeValue(value);
    }
    return { collections, data };
  }

  restore(snap: StoreSnapshot): void {
    this._generation += 1;
    // Listeners run even when a malformed snapshot throws partway, since the old state is already gone.
    // The snapshot's own error takes precedence over any listener error.
    let restoreFailed = false;
    let restoreError: unknown;
    try {
      const snapshotNames = new Set(Object.keys(snap.collections));
      for (const name of this.collections.keys()) {
        if (!snapshotNames.has(name)) {
          this.collections.delete(name);
        }
      }
      for (const [name, colSnap] of Object.entries(snap.collections)) {
        const indexFields = colSnap.indexFields as (keyof Entity)[];
        const col = this.collection(name, indexFields);
        col.restore(colSnap as CollectionSnapshot<any>);
      }
      this._data.clear();
      for (const [key, value] of Object.entries(snap.data)) {
        const restored = deserializeValue(value);
        this._data.set(key, restored);
        this.track(restored);
      }
      this.writeCount++;
    } catch (err) {
      restoreFailed = true;
      restoreError = err;
    }
    const listenerErrors = this.runResetListeners();
    if (restoreFailed) throw restoreError;
    throwListenerErrors(listenerErrors);
  }
}

function throwListenerErrors(errors: unknown[]): void {
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, `${errors.length} store reset listeners failed`);
}
