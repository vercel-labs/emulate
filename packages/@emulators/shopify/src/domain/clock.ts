import type { Store } from "@emulators/core";

const CLOCK_OFFSET_KEY = "shopify.clock_offset_ms";

export function nowMs(store: Store): number {
  const offset = store.getData<number>(CLOCK_OFFSET_KEY) ?? 0;
  return Date.now() + offset;
}

export function nowIso(store: Store): string {
  return new Date(nowMs(store)).toISOString();
}

export function isAtOrBeforeNow(store: Store, iso: string | null | undefined): boolean {
  if (!iso) return false;
  const ms = Date.parse(iso);
  const now = nowMs(store);
  return Number.isFinite(ms) && Number.isFinite(now) && ms <= now;
}

/**
 * Orders two RFC 3339 timestamps by instant rather than by text, so values written with different
 * offsets sort correctly. Unparseable timestamps sort after every valid one.
 */
export function compareTimestamps(a: string | null | undefined, b: string | null | undefined): number {
  const left = Date.parse(a ?? "");
  const right = Date.parse(b ?? "");
  const leftValid = Number.isFinite(left);
  const rightValid = Number.isFinite(right);
  if (!leftValid && !rightValid) return 0;
  if (!leftValid) return 1;
  if (!rightValid) return -1;
  return left - right;
}

/**
 * JSON-safe sort key for a timestamp: `[0, epochMs]` for a parseable value and `[1, 0]` for an
 * invalid one, so invalid values sort last without leaking `Infinity` into cursors.
 */
export function timestampSortKey(iso: string | null | undefined): [number, number] {
  const parsed = Date.parse(iso ?? "");
  return Number.isFinite(parsed) ? [0, parsed] : [1, 0];
}

export function advanceClockMs(store: Store, deltaMs: number): number {
  const current = store.getData<number>(CLOCK_OFFSET_KEY) ?? 0;
  const next = current + deltaMs;
  store.setData(CLOCK_OFFSET_KEY, next);
  return next;
}

export function setClockOffsetMs(store: Store, offsetMs: number): void {
  store.setData(CLOCK_OFFSET_KEY, offsetMs);
}
