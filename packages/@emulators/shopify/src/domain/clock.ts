import type { Store } from "@emulators/core";

const CLOCK_OFFSET_KEY = "shopify.clock_offset_ms";

export function nowMs(store: Store): number {
  const offset = store.getData<number>(CLOCK_OFFSET_KEY) ?? 0;
  return Date.now() + offset;
}

export function nowIso(store: Store): string {
  return new Date(nowMs(store)).toISOString();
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
