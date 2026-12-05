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
}

export function encodeKeysetCursor(key: string): string {
  const payload: EncodedCursor = { v: 1, k: key };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

export function decodeKeysetCursor(cursor: string): string {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64").toString("utf8")) as Partial<EncodedCursor>;
    if (parsed && parsed.v === 1 && typeof parsed.k === "string" && parsed.k.length > 0) {
      return parsed.k;
    }
  } catch {
    // Fall through to error
  }
  throw new Error(`Invalid cursor '${cursor}'`);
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
  options: { requireLimit?: boolean; defaultLimit?: number; compareKeys?: (a: string, b: string) => number } = {},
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
  const compare = options.compareKeys ?? defaultCompareKeys;
  const isDescending = keys.length >= 2 && compare(keys[0]!, keys[keys.length - 1]!) > 0;
  const isAfter = (k: string, target: string) => (isDescending ? compare(k, target) < 0 : compare(k, target) > 0);
  const isAtOrAfter = (k: string, target: string) => (isDescending ? compare(k, target) <= 0 : compare(k, target) >= 0);

  let start = 0;
  let end = items.length;

  if (args.after !== undefined && args.after !== null) {
    const afterKey = decodeKeysetCursor(args.after);
    const idx = keys.indexOf(afterKey);
    if (idx !== -1) {
      start = idx + 1;
    } else {
      const nextIdx = keys.findIndex((k) => isAfter(k, afterKey));
      start = nextIdx === -1 ? items.length : nextIdx;
    }
  }

  if (args.before !== undefined && args.before !== null) {
    const beforeKey = decodeKeysetCursor(args.before);
    const idx = keys.indexOf(beforeKey);
    if (idx !== -1) {
      end = Math.min(end, idx);
    } else {
      const nextIdx = keys.findIndex((k) => isAtOrAfter(k, beforeKey));
      if (nextIdx !== -1) end = Math.min(end, nextIdx);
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
    cursor: encodeKeysetCursor(keys[sliceStart + offset]!),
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
