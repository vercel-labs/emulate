export interface ConnectionArgs {
  first?: number | null;
  after?: string | null;
  last?: number | null;
  before?: string | null;
}

export interface ConnectionEdge<T> {
  cursor: string;
  node: T;
}

export interface ConnectionPageInfo {
  hasNextPage: boolean;
  hasPreviousPage: boolean;
  startCursor: string | null;
  endCursor: string | null;
}

export interface ConnectionResult<T> {
  edges: ConnectionEdge<T>[];
  nodes: T[];
  pageInfo: ConnectionPageInfo;
}

const MAX_PAGE_SIZE = 250;

interface EncodedCursor {
  v: 1;
  k: string;
  /**
   * Sort position of the cursor item under the connection's active order. Optional so cursors from
   * earlier responses (key-only) keep working.
   */
  o?: Array<string | number>;
  /** Direction of the ordered list when the cursor was minted, used when it cannot be inferred. */
  d?: 0 | 1;
}

export type OrderTuple = ReadonlyArray<string | number>;

/** Order values without the direction knobs, so callers bind direction at the call site. */
export type KeysetOrderValues<T> = Omit<KeysetOrder<T>, "direction" | "cursorDirection">;

export interface KeysetOrder<T> {
  valuesOf: (item: T) => OrderTuple;
  compareValues?: (a: OrderTuple, b: OrderTuple) => number;
  /**
   * How the comparator maps onto the emitted list order: `asc` means increasing comparator values
   * walk the list, `desc` means decreasing. Required so singleton pages and mixed-rank lists never
   * rely on endpoint inference.
   */
  direction: "asc" | "desc";
  /**
   * Direction recorded in cursors and required back from them. Defaults to `direction`; search
   * overrides it so a cursor minted for one `reverse` mode is rejected by the other.
   */
  cursorDirection?: "asc" | "desc";
}

/** Compares order tuples element by element: numbers numerically, strings by code unit. */
export function compareOrderTuples(a: OrderTuple, b: OrderTuple): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (typeof left === "number" && typeof right === "number") {
      if (left !== right) return left - right;
    } else {
      const leftText = String(left);
      const rightText = String(right);
      if (leftText !== rightText) return leftText < rightText ? -1 : 1;
    }
  }
  return a.length - b.length;
}

/** Same as `compareOrderTuples`, but strings use locale rules to match text sorts. */
export function compareTextOrderTuples(a: OrderTuple, b: OrderTuple): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (typeof left === "number" && typeof right === "number") {
      if (left !== right) return left - right;
    } else {
      const comparison = String(left).localeCompare(String(right));
      if (comparison !== 0) return comparison;
    }
  }
  return a.length - b.length;
}

export function encodeKeysetCursor(key: string, order?: OrderTuple | null, descending?: boolean): string {
  const payload: EncodedCursor = { v: 1, k: key };
  if (order && order.length > 0) {
    payload.o = [...order];
    payload.d = descending ? 1 : 0;
  }
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

const MAX_CURSOR_LENGTH = 4096;
const MAX_ORDER_TUPLE_LENGTH = 8;

function invalidCursor(): never {
  throw new Error("Invalid cursor");
}

function isOrderValue(value: unknown): value is string | number {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function decodeCursor(cursor: string): { key: string; order: OrderTuple | null; descending: boolean | null } {
  if (cursor.length > MAX_CURSOR_LENGTH) invalidCursor();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64").toString("utf8"));
  } catch {
    invalidCursor();
  }
  if (!parsed || typeof parsed !== "object") invalidCursor();
  const payload = parsed as Partial<EncodedCursor>;
  if (payload.v !== 1 || typeof payload.k !== "string" || payload.k.length === 0) invalidCursor();

  let order: OrderTuple | null = null;
  if (payload.o !== undefined) {
    const candidate = payload.o;
    if (!Array.isArray(candidate) || candidate.length === 0 || candidate.length > MAX_ORDER_TUPLE_LENGTH) {
      invalidCursor();
    }
    if (!candidate.every(isOrderValue)) invalidCursor();
    order = candidate as OrderTuple;
  }
  if (payload.d !== undefined && payload.d !== 0 && payload.d !== 1) invalidCursor();
  if (order !== null && payload.d === undefined) invalidCursor();

  return {
    key: payload.k,
    order,
    descending: payload.d === undefined ? null : payload.d === 1,
  };
}

export function decodeKeysetCursor(cursor: string): string {
  return decodeCursor(cursor).key;
}

function defaultCompareKeys(a: string, b: string): number {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    return Number(a) - Number(b);
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

export function paginateKeyset<T>(
  items: readonly T[],
  args: ConnectionArgs,
  keyOf: (item: T) => string,
  options: {
    requireLimit?: boolean;
    defaultLimit?: number;
    compareKeys?: (a: string, b: string) => number;
    /**
     * Sort position of each item under the connection's active order. Cursors then carry the
     * position, so resuming still lands on the right item when the cursor item itself has left the
     * result set (sold out, deleted, or filtered out between pages) on a non-ID order.
     */
    order?: KeysetOrder<T>;
  } = {},
): ConnectionResult<T> {
  const hasFirst = args.first !== undefined && args.first !== null;
  const hasLast = args.last !== undefined && args.last !== null;

  if (hasFirst && hasLast) {
    throw new Error("Cannot provide both 'first' and 'last' arguments on a connection.");
  }

  const requireLimit = options.requireLimit ?? true;
  if (!hasFirst && !hasLast && requireLimit) {
    throw new Error("You must provide one of 'first' or 'last' arguments on this connection.");
  }

  if (hasFirst) {
    if (!Number.isInteger(args.first) || args.first! < 0) {
      throw new Error("Argument 'first' must be a non-negative integer.");
    }
    if (args.first! > MAX_PAGE_SIZE) {
      throw new Error(`Requesting ${args.first} records exceeds the maximum allowed limit of ${MAX_PAGE_SIZE}.`);
    }
  }

  if (hasLast) {
    if (!Number.isInteger(args.last) || args.last! < 0) {
      throw new Error("Argument 'last' must be a non-negative integer.");
    }
    if (args.last! > MAX_PAGE_SIZE) {
      throw new Error(`Requesting ${args.last} records exceeds the maximum allowed limit of ${MAX_PAGE_SIZE}.`);
    }
  }

  const keys = items.map(keyOf);
  const order = options.order;
  const orderValues = order ? items.map((item) => order.valuesOf(item)) : null;
  const compareValues = order?.compareValues ?? compareOrderTuples;
  const compare = options.compareKeys ?? defaultCompareKeys;

  const afterCursor = args.after !== undefined && args.after !== null ? decodeCursor(args.after) : null;
  const beforeCursor = args.before !== undefined && args.before !== null ? decodeCursor(args.before) : null;

  const isDescending = order
    ? order.direction === "desc"
    : keys.length >= 2 && compare(keys[0]!, keys[keys.length - 1]!) > 0;
  const cursorDescending = order ? (order.cursorDirection ?? order.direction) === "desc" : isDescending;

  for (const cursor of [afterCursor, beforeCursor]) {
    if (cursor?.order && cursor.descending !== null && cursor.descending !== cursorDescending) {
      invalidCursor();
    }
    if (cursor?.order && orderValues && orderValues.length > 0) {
      const expected = orderValues[0]!;
      if (cursor.order.length !== expected.length) invalidCursor();
      for (let index = 0; index < expected.length; index++) {
        if (typeof cursor.order[index] !== typeof expected[index]) invalidCursor();
      }
    }
  }

  const isAfter = (k: string, target: string) => (isDescending ? compare(k, target) < 0 : compare(k, target) > 0);
  const isAtOrAfter = (k: string, target: string) => (isDescending ? compare(k, target) <= 0 : compare(k, target) >= 0);
  const isAfterOrder = (values: OrderTuple, target: OrderTuple) =>
    isDescending ? compareValues(values, target) < 0 : compareValues(values, target) > 0;
  const isAtOrAfterOrder = (values: OrderTuple, target: OrderTuple) =>
    isDescending ? compareValues(values, target) <= 0 : compareValues(values, target) >= 0;

  let start = 0;
  let end = items.length;

  if (afterCursor) {
    if (orderValues && afterCursor.order) {
      // Resume strictly after the cursor's stored sort position. This matches the item's own index
      // when it is still present and lands on the next item when it has left or moved.
      const nextIdx = orderValues.findIndex((values) => isAfterOrder(values, afterCursor.order!));
      start = nextIdx === -1 ? items.length : nextIdx;
    } else {
      const idx = keys.indexOf(afterCursor.key);
      if (idx !== -1) {
        start = idx + 1;
      } else {
        const nextIdx = keys.findIndex((k) => isAfter(k, afterCursor.key));
        start = nextIdx === -1 ? items.length : nextIdx;
      }
    }
  }

  if (beforeCursor) {
    if (orderValues && beforeCursor.order) {
      const nextIdx = orderValues.findIndex((values) => isAtOrAfterOrder(values, beforeCursor.order!));
      if (nextIdx !== -1) end = Math.min(end, nextIdx);
    } else {
      const idx = keys.indexOf(beforeCursor.key);
      if (idx !== -1) {
        end = Math.min(end, idx);
      } else {
        const nextIdx = keys.findIndex((k) => isAtOrAfter(k, beforeCursor.key));
        if (nextIdx !== -1) end = Math.min(end, nextIdx);
      }
    }
  }

  if (start > end) {
    start = end;
  }

  let sliceStart = start;
  let sliceEnd = end;
  let hasNextPage = false;
  let hasPreviousPage = false;

  if (hasFirst) {
    const limit = args.first!;
    sliceEnd = Math.min(end, start + limit);
    hasNextPage = sliceEnd < end;
    hasPreviousPage = start > 0;
  } else if (hasLast) {
    const limit = args.last!;
    sliceStart = Math.max(start, end - limit);
    hasPreviousPage = sliceStart > start;
    hasNextPage = end < items.length;
  } else {
    const limit = Math.min(options.defaultLimit ?? MAX_PAGE_SIZE, MAX_PAGE_SIZE);
    sliceEnd = Math.min(end, start + limit);
    hasNextPage = sliceEnd < end;
    hasPreviousPage = start > 0;
  }

  const slice = items.slice(sliceStart, sliceEnd);
  const edges: ConnectionEdge<T>[] = slice.map((node, offset) => ({
    cursor: encodeKeysetCursor(keys[sliceStart + offset]!, orderValues?.[sliceStart + offset], cursorDescending),
    node,
  }));

  return {
    edges,
    nodes: slice,
    pageInfo: {
      hasNextPage,
      hasPreviousPage,
      startCursor: edges[0]?.cursor ?? null,
      endCursor: edges[edges.length - 1]?.cursor ?? null,
    },
  };
}
