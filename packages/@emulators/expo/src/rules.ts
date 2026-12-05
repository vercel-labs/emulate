import type { Store } from "@emulators/core";
import { EXPO_PUSH_ERRORS, type ExpoFault, type ExpoMatch, type ExpoPushError, type ExpoRule } from "./entities.js";
import { isPlainObject, variantIndex } from "./helpers.js";
import { DEFAULT_CONFIG, getHits, type ExpoConfig } from "./store.js";

/** The `expo` seed block, and the body of `PUT /_expo/rules` plus `devices`. */
export interface ExpoSeedConfig {
  port?: number;
  /** Seeds ticket ids and the order of rule variants. Default 1. */
  seed?: number;
  /** When set, data routes need `Authorization: Bearer <accessToken>`. */
  accessToken?: string;
  devices?: Array<{ token: string; project?: string; platform?: "ios" | "android"; registered?: boolean }>;
  failures?: Array<Omit<ExpoRule, "id" | "match"> & { id?: string; match?: ExpoMatch }>;
}

const TOP_KEYS = new Set(["port", "seed", "accessToken", "devices", "failures"]);
const MATCH_KEYS = new Set(["token", "title", "body", "channelId", "data"]);

export class ExpoConfigError extends Error {}

function fail(path: string, message: string): never {
  throw new ExpoConfigError(`expo ${path}: ${message}`);
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: Set<string>, path: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`${path}.${key}`, "unknown key");
  }
}

function parseFault(raw: unknown, path: string): ExpoFault {
  if (!isPlainObject(raw)) return fail(path, "must be an object");
  const at = raw.at;
  if (at === "ok") {
    rejectUnknownKeys(raw, new Set(["at"]), path);
    return { at };
  }
  if (at === "ticket" || at === "receipt") {
    rejectUnknownKeys(raw, new Set(["at", "error", "message"]), path);
    if (!EXPO_PUSH_ERRORS.includes(raw.error as ExpoPushError)) {
      return fail(`${path}.error`, `must be one of ${EXPO_PUSH_ERRORS.join(", ")}`);
    }
    if (raw.message !== undefined && typeof raw.message !== "string") {
      return fail(`${path}.message`, "must be a string");
    }
    return {
      at,
      error: raw.error as ExpoPushError,
      ...(raw.message === undefined ? {} : { message: raw.message as string }),
    };
  }
  if (at === "request") {
    rejectUnknownKeys(raw, new Set(["at", "status", "code", "message"]), path);
    const status = raw.status;
    if (status !== undefined && (!Number.isInteger(status) || (status as number) < 400 || (status as number) > 599)) {
      return fail(`${path}.status`, "must be an HTTP error status from 400 to 599");
    }
    for (const key of ["code", "message"] as const) {
      if (raw[key] !== undefined && typeof raw[key] !== "string") return fail(`${path}.${key}`, "must be a string");
    }
    return {
      at,
      ...(status === undefined ? {} : { status: status as number }),
      ...(raw.code === undefined ? {} : { code: raw.code as string }),
      ...(raw.message === undefined ? {} : { message: raw.message as string }),
    };
  }
  return fail(`${path}.at`, 'must be "ok", "ticket", "receipt", or "request"');
}

function parseMatch(raw: unknown, path: string): ExpoMatch {
  if (!isPlainObject(raw)) return fail(path, "must be an object");
  rejectUnknownKeys(raw, MATCH_KEYS, path);

  const match: ExpoMatch = {};
  for (const key of ["token", "title", "body", "channelId"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "string") return fail(`${path}.${key}`, "must be a string");
    match[key] = value;
  }
  if (raw.data !== undefined) {
    if (!isPlainObject(raw.data)) return fail(`${path}.data`, "must be an object");
    match.data = raw.data;
  }
  return match;
}

function parseRule(raw: unknown, index: number, ids: Set<string>): ExpoRule {
  const path = `failures[${index}]`;
  if (!isPlainObject(raw)) return fail(path, "must be an object");
  rejectUnknownKeys(raw, new Set(["id", "match", "times", "fail"]), path);

  const id = raw.id === undefined ? `rule-${index + 1}` : raw.id;
  if (typeof id !== "string" || !id) return fail(`${path}.id`, "must be a non-empty string");
  if (ids.has(id)) return fail(`${path}.id`, `duplicate rule id "${id}"`);
  ids.add(id);

  const match = raw.match === undefined ? {} : parseMatch(raw.match, `${path}.match`);

  if (raw.times !== undefined && (!Number.isInteger(raw.times) || (raw.times as number) < 1)) {
    return fail(`${path}.times`, "must be a positive integer");
  }
  if (raw.fail === undefined) return fail(`${path}.fail`, "is required");

  let fault: ExpoFault | ExpoFault[];
  if (Array.isArray(raw.fail)) {
    if (raw.fail.length === 0) return fail(`${path}.fail`, "must not be an empty array");
    fault = raw.fail.map((entry, i) => parseFault(entry, `${path}.fail[${i}]`));
  } else {
    fault = parseFault(raw.fail, `${path}.fail`);
  }

  const rule: ExpoRule = { id, match, fail: fault };
  if (raw.times !== undefined) rule.times = raw.times as number;
  return rule;
}

/** Validates a seed block into the canonical configuration; an unknown key fails with its path. */
export function parseConfig(raw: unknown): ExpoConfig {
  if (raw === undefined || raw === null) return { ...DEFAULT_CONFIG, rules: [], devices: [] };
  if (!isPlainObject(raw)) return fail("config", "must be an object");
  rejectUnknownKeys(raw, TOP_KEYS, "config");

  if (raw.seed !== undefined && (!Number.isSafeInteger(raw.seed) || (raw.seed as number) < 0)) {
    return fail("seed", "must be a non-negative integer");
  }
  if (raw.accessToken !== undefined && (typeof raw.accessToken !== "string" || !raw.accessToken)) {
    return fail("accessToken", "must be a non-empty string");
  }

  const devices: ExpoConfig["devices"] = [];
  if (raw.devices !== undefined) {
    if (!Array.isArray(raw.devices)) return fail("devices", "must be an array");
    raw.devices.forEach((device, index) => {
      const path = `devices[${index}]`;
      if (!isPlainObject(device)) return fail(path, "must be an object");
      rejectUnknownKeys(device, new Set(["token", "project", "platform", "registered"]), path);
      if (typeof device.token !== "string" || !device.token) {
        return fail(`${path}.token`, "must be a non-empty string");
      }
      if (device.project !== undefined) {
        if (typeof device.project !== "string") return fail(`${path}.project`, "must be a string");
        if (device.project.trim() === "") return fail(`${path}.project`, "must be a non-empty string");
      }
      if (device.platform !== undefined && device.platform !== "ios" && device.platform !== "android") {
        return fail(`${path}.platform`, 'must be "ios" or "android"');
      }
      if (device.registered !== undefined && typeof device.registered !== "boolean") {
        return fail(`${path}.registered`, "must be a boolean");
      }
      devices.push({
        token: device.token,
        project: (device.project as string | undefined) ?? null,
        platform: (device.platform as "ios" | "android" | undefined) ?? null,
        registered: (device.registered as boolean | undefined) ?? true,
      });
    });
  }

  const ids = new Set<string>();
  let rules: ExpoRule[] = [];
  if (raw.failures !== undefined) {
    if (!Array.isArray(raw.failures)) return fail("failures", "must be an array");
    rules = raw.failures.map((rule, index) => parseRule(rule, index, ids));
  }

  return {
    seed: (raw.seed as number | undefined) ?? DEFAULT_CONFIG.seed,
    accessToken: (raw.accessToken as string | undefined) ?? null,
    rules,
    devices,
  };
}

export interface ExpoRecipient {
  token: string;
  message: Record<string, unknown>;
}

/** Deep equality for JSON values, so object key order never decides whether a rule matches. */
function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((entry, index) => deepEqual(entry, right[index]));
  }
  if (!isPlainObject(left) || !isPlainObject(right)) return false;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => Object.hasOwn(right, key) && deepEqual(left[key], right[key]));
}

function matches(match: ExpoMatch, recipient: ExpoRecipient): boolean {
  const { token, message } = recipient;
  if (match.token !== undefined && match.token !== token) return false;
  if (match.title !== undefined && !(typeof message.title === "string" && message.title.includes(match.title))) {
    return false;
  }
  if (match.body !== undefined && !(typeof message.body === "string" && message.body.includes(match.body))) {
    return false;
  }
  if (match.channelId !== undefined && message.channelId !== match.channelId) return false;
  if (match.data !== undefined) {
    const data = isPlainObject(message.data) ? message.data : {};
    for (const [key, value] of Object.entries(match.data)) {
      if (!deepEqual(data[key], value)) return false;
    }
  }
  return true;
}

/**
 * The fault the first matching rule with budget left applies to this recipient,
 * counting one hit, or null when no rule matches.
 */
export function decideFault(store: Store, config: ExpoConfig, recipient: ExpoRecipient): ExpoFault | null {
  const hits = getHits(store);
  for (const rule of config.rules) {
    if (!matches(rule.match, recipient)) continue;
    const hit = hits[rule.id] ?? 0;
    if (rule.times !== undefined && hit >= rule.times) continue;
    hits[rule.id] = hit + 1;
    const variants = Array.isArray(rule.fail) ? rule.fail : [rule.fail];
    return variants[variantIndex(config.seed, rule.id, hit, variants.length)];
  }
  return null;
}
