import type { AppEnv, Context, ServicePlugin, Store } from "@emulators/core";
import type { ExpoMessageRecord, ExpoRule } from "./entities.js";
import { requestError } from "./helpers.js";
import { originGuard } from "./origin.js";
import { controlRoutes } from "./routes/control.js";
import { inboxRoutes } from "./routes/inbox.js";
import { pushRoutes } from "./routes/push.js";
import { parseConfig, type ExpoSeedConfig } from "./rules.js";
import {
  DEFAULT_CONFIG,
  applyConfig,
  getConfig,
  getExpoStore,
  getSeedConfig,
  setConfig,
  setSeedConfig,
} from "./store.js";

export { getExpoStore, type ExpoStore } from "./store.js";
export { ExpoConfigError, type ExpoSeedConfig } from "./rules.js";
export * from "./entities.js";

/** Applies a seed `expo` block, validated so an unknown key fails at startup with its path. */
export function seedFromConfig(store: Store, _baseUrl: string, config: ExpoSeedConfig): void {
  const parsed = parseConfig(config);
  setSeedConfig(store, parsed);
  applyConfig(store, parsed);
}

/** Every recipient record, oldest first. */
export function sentMessages(store: Store): ExpoMessageRecord[] {
  return getExpoStore(store).messages.all();
}

/** Messages addressed to one Expo push token, oldest first: what the service received for that device. */
export function sentTo(store: Store, token: string): ExpoMessageRecord[] {
  return getExpoStore(store).messages.findBy("token", token);
}

/** Marks a device registered or not. Later receipts for an unregistered device report DeviceNotRegistered. */
export function setDeviceRegistered(store: Store, token: string, registered: boolean): void {
  const devices = getExpoStore(store).devices;
  const existing = devices.findOneBy("token", token);
  if (existing) devices.update(existing.id, { registered });
  else devices.insert({ token, project: null, platform: null, registered });
}

/** Appends a failure rule at runtime and returns its id. */
export function addFailure(store: Store, rule: NonNullable<ExpoSeedConfig["failures"]>[number]): string {
  const config = getConfig(store);
  const parsed = parseConfig({ failures: [{ ...rule, id: rule.id ?? `rule-${config.rules.length + 1}` }] });
  const added: ExpoRule = parsed.rules[0];
  if (config.rules.some((existing) => existing.id === added.id)) {
    throw new Error(`expo: duplicate rule id "${added.id}"`);
  }
  setConfig(store, { ...config, rules: [...config.rules, added] });
  return added.id;
}

/** Clears the call record and hit counts and restores seeded devices, rules, and ids. */
export function resetExpo(store: Store): void {
  applyConfig(store, getSeedConfig(store));
}

function formatError(error: unknown, c: Context<AppEnv>, status: number): Response {
  if (status === 404) {
    return requestError(c, 404, "NOT_FOUND", "Not found. Send to POST /--/api/v2/push/send.");
  }
  const message = error instanceof Error ? error.message : "Internal error";
  return requestError(c, status, status === 401 ? "UNAUTHORIZED" : "INTERNAL_SERVER_ERROR", message);
}

/** The Expo Push Service emulator plugin. */
export const expoPlugin: ServicePlugin = {
  name: "expo",
  rateLimit: false,
  // Every route answers CORS itself, so a browser page on another site never sees an allowed origin.
  cors: false,
  formatError,
  register(app, store, webhooks, baseUrl, tokenMap, options) {
    const ctx = { app, store, webhooks, baseUrl, tokenMap };
    originGuard(ctx, options?.baseUrlDerived === true);
    controlRoutes(ctx);
    pushRoutes(ctx);
    inboxRoutes(ctx);
  },
  seed(store) {
    setSeedConfig(store, DEFAULT_CONFIG);
    applyConfig(store, DEFAULT_CONFIG);
  },
};

export default expoPlugin;
