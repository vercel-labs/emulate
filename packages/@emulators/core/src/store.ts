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

/**
 * The ordered fields of a composite index, such as `["repo_id", "number"]`. A row is found by the combined value of
 * every field, so a lookup never scans the other rows stored for any one of them.
 */
export type CompositeIndexFields<T> = readonly (keyof T)[];

/** The stored definition of one composite index: its field order and the buckets keyed by the combined row values. */
type CompositeIndex<T> = {
  fields: (keyof T)[];
  keys: Map<string, Set<number>>;
};

/** A stable identity for a composite index definition, independent of the order the fields are requested in. */
function compositeSignature(fields: readonly (string | number | symbol)[]): string {
  return JSON.stringify(fields.map(String).sort());
}

/**
 * Encodes one component of a composite index key together with its type, so values that are only equal after
 * stringification, such as `1` and `"1"`, land in separate buckets, while `null` and `undefined` keep distinct keys.
 * Returns `null` for a value an index cannot represent (objects, functions, and symbols), which leaves the row out of
 * the bucket and makes a lookup that selects such a value fall back to a scan.
 */
function encodeKeyPart(value: unknown): string | null {
  switch (typeof value) {
    case "undefined":
      return "undefined";
    case "string":
      return `string:${value}`;
    case "number":
      return `number:${Object.is(value, -0) ? "-0" : String(value)}`;
    case "bigint":
      return `bigint:${value.toString()}`;
    case "boolean":
      return value ? "boolean:true" : "boolean:false";
    default:
      return value === null ? "null" : null;
  }
}

/**
 * The index key for a row's (or a selection's) field values, or `null` when a value cannot be represented in an index.
 * Each component keeps its type, so the keyed lookup matches the exact equality a full scan would apply.
 */
function compositeKey(values: readonly unknown[]): string | null {
  const parts: string[] = [];
  for (const value of values) {
    const part = encodeKeyPart(value);
    if (part === null) return null;
    parts.push(part);
  }
  return JSON.stringify(parts);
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
  private compositeIndexes = new Map<string, CompositeIndex<T>>();
  private autoId = 1;
  private indexFields: (keyof T)[];
  fieldNames: string[];

  constructor(
    indexFields: (keyof T)[] = [],
    private onWrite: () => void = () => {},
    compositeIndexFields: CompositeIndexFields<T>[] = [],
  ) {
    this.indexFields = [];
    this.fieldNames = [];
    for (const field of indexFields) {
      this.addIndexField(field);
    }
    for (const fields of compositeIndexFields) {
      this.addCompositeIndex(fields);
    }
  }

  /**
   * Registers a single-field index over `field`, backfilled from the rows already stored. Registering a field that is
   * already indexed is a no-op, so a schema that gains an index can reconcile with a collection created from an older
   * snapshot, and the reverse, without dropping rows.
   */
  addIndexField(field: keyof T): void {
    const name = String(field);
    if (this.indexes.has(name)) return;
    this.indexFields.push(field);
    this.fieldNames = [...this.fieldNames, name].sort();
    this.indexes.set(name, new Map());
    for (const item of this.items.values()) {
      this.addSingleIndexEntry(field, item);
    }
  }

  /** The ordered field names of every registered composite index. */
  get compositeFieldNames(): string[][] {
    return [...this.compositeIndexes.values()].map((index) => index.fields.map(String));
  }

  /**
   * Registers a composite index over `fields`, so `findOneByFields` and `findByFields` resolve rows by the combined
   * value of those fields in constant time. Registering the same definition again is a no-op, and an index added after
   * rows were inserted is backfilled from them, so a repeated `Store.collection` call can reconcile definitions safely.
   */
  addCompositeIndex(fields: CompositeIndexFields<T>): void {
    if (fields.length < 2) {
      throw new RangeError("addCompositeIndex: a composite index needs at least two fields");
    }
    if (fields.some((field) => typeof field === "symbol")) {
      throw new TypeError("addCompositeIndex: symbol fields are not supported");
    }
    const names = fields.map(String);
    if (new Set(names).size !== names.length) {
      throw new RangeError(`addCompositeIndex: duplicate field in [${names.join(", ")}]`);
    }
    const signature = compositeSignature(names);
    if (this.compositeIndexes.has(signature)) return;
    const index: CompositeIndex<T> = { fields: [...fields], keys: new Map() };
    this.compositeIndexes.set(signature, index);
    for (const item of this.items.values()) {
      this.addToCompositeIndex(index, item);
    }
  }

  private addToCompositeIndex(index: CompositeIndex<T>, item: T): void {
    const key = compositeKey(index.fields.map((field) => item[field]));
    if (key === null) return;
    let ids = index.keys.get(key);
    if (!ids) {
      ids = new Set();
      index.keys.set(key, ids);
    }
    ids.add(item.id);
  }

  private removeFromCompositeIndex(index: CompositeIndex<T>, item: T): void {
    const key = compositeKey(index.fields.map((field) => item[field]));
    if (key === null) return;
    const ids = index.keys.get(key);
    if (!ids) return;
    ids.delete(item.id);
    if (ids.size === 0) index.keys.delete(key);
  }

  private addSingleIndexEntry(field: keyof T, item: T): void {
    const value = item[field];
    if (value === undefined || value === null) return;
    const indexMap = this.indexes.get(String(field))!;
    const key = String(value);
    let ids = indexMap.get(key);
    if (!ids) {
      ids = new Set();
      indexMap.set(key, ids);
    }
    ids.add(item.id);
  }

  private removeSingleIndexEntry(field: keyof T, item: T): void {
    const value = item[field];
    if (value === undefined || value === null) return;
    const indexMap = this.indexes.get(String(field))!;
    const key = String(value);
    const ids = indexMap.get(key);
    if (!ids) return;
    ids.delete(item.id);
    if (ids.size === 0) indexMap.delete(key);
  }

  private addToIndex(item: T): void {
    for (const field of this.indexFields) {
      this.addSingleIndexEntry(field, item);
    }
    for (const index of this.compositeIndexes.values()) {
      this.addToCompositeIndex(index, item);
    }
  }

  private removeFromIndex(item: T): void {
    for (const field of this.indexFields) {
      this.removeSingleIndexEntry(field, item);
    }
    for (const index of this.compositeIndexes.values()) {
      this.removeFromCompositeIndex(index, item);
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
    // Replacing an explicit id must drop the previous row's index memberships, or the new row is found under a tuple
    // the old row had and the index drifts from the stored rows.
    const previous = this.items.get(id);
    if (previous) this.removeFromIndex(previous);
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

  /** Enumerable own string and symbol keys of a field selection object. */
  private selectionKeys(values: Partial<T>): (string | symbol)[] {
    const keys: (string | symbol)[] = Object.keys(values);
    for (const sym of Object.getOwnPropertySymbols(values)) {
      if (Object.prototype.propertyIsEnumerable.call(values, sym)) keys.push(sym);
    }
    return keys;
  }

  /** The composite index registered for exactly the selected fields, resolved by its signature. */
  private compositeIndexFor(selection: (string | symbol)[]): CompositeIndex<T> | undefined {
    if (selection.length < 2 || selection.some((field) => typeof field === "symbol")) return undefined;
    return this.compositeIndexes.get(compositeSignature(selection));
  }

  /**
   * Rows whose values match every selected field. A composite index over exactly those fields answers the lookup from
   * one keyed bucket, so a `(repo_id, number)` selection never scans the repository's other rows; a selection no
   * composite index covers, or one holding a value an index cannot represent, falls back to a scan of the stored rows.
   */
  findByFields(values: Partial<T>): T[] {
    const selection = this.selectionKeys(values);
    if (selection.length === 0) return [];
    const index = this.compositeIndexFor(selection);
    if (index) {
      const key = compositeKey(index.fields.map((field) => values[field]));
      if (key !== null) {
        const ids = index.keys.get(key);
        if (!ids) return [];
        return Array.from(ids)
          .map((id) => this.items.get(id)!)
          .filter(Boolean);
      }
    }
    return this.all().filter((item) =>
      selection.every((field) => Object.is(item[field as keyof T], values[field as keyof T])),
    );
  }

  /** The first row matching every selected field, resolved through a composite index when one covers the selection. */
  findOneByFields(values: Partial<T>): T | undefined {
    const selection = this.selectionKeys(values);
    if (selection.length === 0) return undefined;
    const index = this.compositeIndexFor(selection);
    if (index) {
      const key = compositeKey(index.fields.map((field) => values[field]));
      if (key !== null) {
        const ids = index.keys.get(key);
        if (!ids) return undefined;
        for (const id of ids) {
          const item = this.items.get(id);
          if (item) return item;
        }
        return undefined;
      }
    }
    return this.all().find((item) =>
      selection.every((field) => Object.is(item[field as keyof T], values[field as keyof T])),
    );
  }

  /**
   * Yields the rows matching every selected field one at a time, so a caller that stops early never builds the whole
   * result set. A composite index over exactly the selected fields answers from one keyed bucket; otherwise the rows
   * are scanned.
   */
  *iterateByFields(values: Partial<T>): IterableIterator<T> {
    const selection = this.selectionKeys(values);
    if (selection.length === 0) return;
    const index = this.compositeIndexFor(selection);
    if (index) {
      const key = compositeKey(index.fields.map((field) => values[field]));
      if (key !== null) {
        const ids = index.keys.get(key);
        if (!ids) return;
        for (const id of ids) {
          const item = this.items.get(id);
          if (item) yield item;
        }
        return;
      }
    }
    for (const item of this.items.values()) {
      if (selection.every((field) => Object.is(item[field as keyof T], values[field as keyof T]))) yield item;
    }
  }

  /**
   * Yields items for an indexed field value one at a time, so a caller that stops early never builds the whole result
   * bucket. Unindexed fields fall back to a scan of the stored items.
   */
  *iterateBy(field: keyof T, value: T[keyof T] | string | number): IterableIterator<T> {
    if (this.indexes.has(String(field))) {
      const ids = this.indexes.get(String(field))!.get(String(value));
      if (!ids) return;
      for (const id of ids) {
        const item = this.items.get(id);
        if (item) yield item;
      }
      return;
    }
    for (const item of this.items.values()) {
      if (item[field] === value) yield item;
    }
  }

  /**
   * Applies a partial update and reconciles the index buckets. A field whose value did not change keeps its current
   * bucket, so iterating a bucket while updating rows that leave its indexed fields alone never removes and re-appends
   * an id, and such a loop visits every row once.
   */
  update(id: number, data: Partial<T>): T | undefined {
    const existing = this.items.get(id);
    if (!existing) return undefined;
    const updated = {
      ...existing,
      ...data,
      id,
      updated_at: new Date().toISOString(),
    } as T;
    this.items.set(id, updated);
    this.reindexUpdated(existing, updated);
    this.onWrite();
    return updated;
  }

  private reindexUpdated(previous: T, updated: T): void {
    for (const field of this.indexFields) {
      const prevKey = previous[field] === undefined || previous[field] === null ? null : String(previous[field]);
      const nextKey = updated[field] === undefined || updated[field] === null ? null : String(updated[field]);
      if (prevKey === nextKey) continue;
      this.removeSingleIndexEntry(field, previous);
      this.addSingleIndexEntry(field, updated);
    }
    for (const index of this.compositeIndexes.values()) {
      if (index.fields.every((field) => Object.is(previous[field], updated[field]))) continue;
      this.removeFromCompositeIndex(index, previous);
      this.addToCompositeIndex(index, updated);
    }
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
    for (const index of this.compositeIndexes.values()) {
      index.keys.clear();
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

  /**
   * The persisted shape of the collection. Composite index definitions stay out of it, so a snapshot written before
   * composite indexes existed still restores; `restore` rebuilds every registered composite index from the items.
   */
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

  collection<T extends Entity>(
    name: string,
    indexFields: (keyof T)[] = [],
    compositeIndexFields: CompositeIndexFields<T>[] = [],
  ): Collection<T> {
    const existing = this.collections.get(name);
    if (existing) {
      // A repeated call may request single-field indexes the existing collection lacks, for example when a snapshot
      // written before an index was added is restored first. The missing indexes are added and backfilled from the
      // stored rows, and indexes the collection already has stay in place, so definitions reconcile in either order.
      for (const field of indexFields) {
        existing.addIndexField(field);
      }
      // A repeated call may request composite indexes the first call did not. Adding one backfills its buckets from the
      // stored rows, and an already registered definition is a no-op, so definitions reconcile in either order.
      for (const fields of compositeIndexFields) {
        existing.addCompositeIndex(fields);
      }
      return existing as Collection<T>;
    }
    const col = new Collection<T>(
      indexFields,
      () => {
        this.writeCount++;
      },
      compositeIndexFields,
    );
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
