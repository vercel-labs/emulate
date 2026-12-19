import type { Collection, Store } from "@emulators/core";
import type { ExpoDevice, ExpoMessageRecord, ExpoPushPlatform, ExpoRequestRecord, ExpoRule } from "./entities.js";

export interface ExpoStore {
  devices: Collection<ExpoDevice>;
  requests: Collection<ExpoRequestRecord>;
  messages: Collection<ExpoMessageRecord>;
}

export function getExpoStore(store: Store): ExpoStore {
  return {
    devices: store.collection<ExpoDevice>("expo.devices", ["token"]),
    requests: store.collection<ExpoRequestRecord>("expo.requests"),
    messages: store.collection<ExpoMessageRecord>("expo.messages", ["token", "request_id"]),
  };
}

export interface ExpoDeviceSeed {
  token: string;
  project: string | null;
  platform: ExpoPushPlatform | null;
  registered: boolean;
}

/** The parsed seed block: everything that reset restores. */
export interface ExpoConfig {
  seed: number;
  /** When set, data routes need `Authorization: Bearer <accessToken>`, like Expo's enhanced push security. */
  accessToken: string | null;
  rules: ExpoRule[];
  devices: ExpoDeviceSeed[];
}

const CONFIG_KEY = "expo.config";
const SEED_CONFIG_KEY = "expo.seed_config";
const HITS_KEY = "expo.hits";
const ORDINAL_KEY = "expo.ticket_ordinal";

/** The most recipient records kept; the oldest fall out first. */
export const MAX_EXPO_MESSAGES = 5000;
/** The most request log entries kept; the oldest fall out first. */
export const MAX_EXPO_REQUESTS = 1000;

export const DEFAULT_CONFIG: ExpoConfig = { seed: 1, accessToken: null, rules: [], devices: [] };

/** The live configuration that requests read. */
export function getConfig(store: Store): ExpoConfig {
  return store.getData<ExpoConfig>(CONFIG_KEY) ?? DEFAULT_CONFIG;
}

export function setConfig(store: Store, config: ExpoConfig): void {
  store.setData(CONFIG_KEY, config);
}

/** The configuration reset restores. */
export function setSeedConfig(store: Store, config: ExpoConfig): void {
  store.setData(SEED_CONFIG_KEY, config);
}

export function getSeedConfig(store: Store): ExpoConfig {
  return store.getData<ExpoConfig>(SEED_CONFIG_KEY) ?? DEFAULT_CONFIG;
}

/** Hits per rule id; a hit is one recipient a rule decided. */
export function getHits(store: Store): Record<string, number> {
  let hits = store.getData<Record<string, number>>(HITS_KEY);
  if (!hits) {
    hits = {};
    store.setData(HITS_KEY, hits);
  }
  return hits;
}

/** Next ordinal for seeded ticket ids. */
export function nextTicketOrdinal(store: Store): number {
  const next = (store.getData<number>(ORDINAL_KEY) ?? 0) + 1;
  store.setData(ORDINAL_KEY, next);
  return next;
}

/** Replaces devices, rules, the call record, hit counts, and the id counter with the given configuration. */
export function applyConfig(store: Store, config: ExpoConfig): void {
  const es = getExpoStore(store);
  es.devices.clear();
  es.requests.clear();
  es.messages.clear();
  store.setData(HITS_KEY, {});
  store.setData(ORDINAL_KEY, 0);
  setConfig(store, config);
  for (const device of config.devices) es.devices.insert({ ...device });
}
