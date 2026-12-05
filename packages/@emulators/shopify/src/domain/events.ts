import type { Store } from "@emulators/core";

export interface DomainEvent {
  topic: string;
  gid: string;
  before?: unknown;
  after?: unknown;
  occurredAt: string;
}

export type DomainEventListener = (store: Store, event: DomainEvent) => void;

const listeners = new WeakMap<Store, Set<DomainEventListener>>();

export function onDomainEvent(store: Store, listener: DomainEventListener): () => void {
  let set = listeners.get(store);
  if (!set) {
    set = new Set();
    listeners.set(store, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
  };
}

export function emitDomainEvent(store: Store, event: Omit<DomainEvent, "occurredAt">): void {
  const set = listeners.get(store);
  if (!set || set.size === 0) return;
  const fullEvent: DomainEvent = {
    ...event,
    occurredAt: new Date().toISOString(),
  };
  for (const listener of set) {
    listener(store, fullEvent);
  }
}
