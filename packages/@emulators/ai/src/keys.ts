import { createHash } from "node:crypto";
import { AiConfigError } from "./errors.js";
import type { AiApiKeyReset, AiApiKeySeed, AiConfig } from "./types.js";

/** The fixed creation timestamp every minted key carries, so repeated runs return identical records. */
export const KEY_CREATED_AT = new Date(1_730_000_000_000).toISOString();

/** The fixed update timestamp a patched key carries. */
export const KEY_UPDATED_AT = new Date(1_730_003_600_000).toISOString();

/** The plaintext prefix of a minted key. The hash of the whole token addresses the record. */
export const KEY_PREFIX = "sk-or-v1-";

/** The most API keys the emulator keeps at once, so repeated creates cannot grow the store without bound. */
export const MAX_OPENROUTER_KEYS = 1000;

/** The longest `expires_at` input read before parsing, in characters. */
export const MAX_EXPIRES_AT_LENGTH = 64;

/** Length ceilings for the string fields of a key record. */
export const KEY_TEXT_LIMITS = {
  name: 256,
  label: 255,
  workspace_id: 255,
  creator_user_id: 255,
  external_user: 512,
  external_api_key: 512,
} as const;

/** The stored metadata for one provisioned OpenRouter API key. The plaintext secret is never kept. */
export interface ProvisionedKey {
  hash: string;
  name: string;
  label: string;
  disabled: boolean;
  limit: number | null;
  limit_reset: AiApiKeyReset | null;
  include_byok_in_limit: boolean;
  expires_at: string | null;
  workspace_id: string;
  creator_user_id: string | null;
  external_user: string | null;
  created_at: string;
  updated_at: string | null;
  last_used_at: string | null;
  usage: number;
  usage_daily: number;
  usage_weekly: number;
  usage_monthly: number;
  byok_usage: number;
  byok_usage_daily: number;
  byok_usage_weekly: number;
  byok_usage_monthly: number;
}

const RESET_VALUES: readonly string[] = ["daily", "weekly", "monthly"];
const SEED_KEYS = new Set([
  "name",
  "key",
  "limit",
  "limit_reset",
  "include_byok_in_limit",
  "disabled",
  "expires_at",
  "workspace_id",
  "creator_user_id",
  "external_user",
]);

/** The SHA-256 hash OpenRouter uses to address a key without keeping its secret. */
export function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/** The label OpenRouter shows for a key: the start and end of its secret, never the whole value. */
export function maskApiKey(key: string): string {
  const masked = key.length > 18 ? `${key.slice(0, 12)}...${key.slice(-4)}` : key;
  return masked.slice(0, KEY_TEXT_LIMITS.label);
}

/** The largest absolute millisecond value a JavaScript Date can represent. */
const MAX_TIME_VALUE = 8.64e15;

/**
 * Canonicalizes an `expires_at` input: trims surrounding whitespace, bounds the input length, rejects values that
 * are not real timestamps, and returns the ISO 8601 form the key store keeps. Returns null for a value a caller must
 * reject, leaving each caller to raise its own error shape.
 */
export function canonicalExpiresAt(raw: string): string | null {
  const value = raw.trim();
  if (value.length === 0 || value.length > MAX_EXPIRES_AT_LENGTH) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || Math.abs(parsed) > MAX_TIME_VALUE) return null;
  return new Date(parsed).toISOString();
}

/** A stable token for a seeded key that names no explicit secret. */
export function seedToken(seed: AiApiKeySeed, index: number): string {
  if (seed.key !== undefined) return seed.key;
  return `${KEY_PREFIX}${hashApiKey(`emulate-openrouter-key:${index}:${seed.name}`)}`;
}

/** A key record built from one seed entry, with zero usage. */
export function seedKey(seed: AiApiKeySeed, index: number): ProvisionedKey {
  const token = seedToken(seed, index);
  return {
    hash: hashApiKey(token),
    name: seed.name,
    label: maskApiKey(token),
    disabled: seed.disabled ?? false,
    limit: seed.limit ?? null,
    limit_reset: seed.limit_reset ?? null,
    include_byok_in_limit: seed.include_byok_in_limit ?? false,
    expires_at: seed.expires_at ?? null,
    workspace_id: seed.workspace_id ?? "default",
    creator_user_id: seed.creator_user_id ?? null,
    external_user: seed.external_user ?? null,
    created_at: KEY_CREATED_AT,
    updated_at: null,
    last_used_at: null,
    usage: 0,
    usage_daily: 0,
    usage_weekly: 0,
    usage_monthly: 0,
    byok_usage: 0,
    byok_usage_daily: 0,
    byok_usage_weekly: 0,
    byok_usage_monthly: 0,
  };
}

/** Builds the key store from the seeded key list; later entries win when two seeds share a secret. */
export function seedApiKeys(config: AiConfig): Map<string, ProvisionedKey> {
  const keys = new Map<string, ProvisionedKey>();
  (config.keys ?? []).forEach((seed, index) => {
    const record = seedKey(seed, index);
    keys.set(record.hash, record);
  });
  return keys;
}

/** The remaining limit for a record with zero usage; null when the key has no limit. */
export function keyRemaining(key: ProvisionedKey): number | null {
  return key.limit === null ? null : Math.max(0, key.limit - key.usage);
}

/** Validates the `keys` seed block into canonical seed entries. */
export function parseApiKeySeeds(raw: unknown, path: string): AiApiKeySeed[] {
  if (!Array.isArray(raw)) throw new AiConfigError("expected an array of keys", path);
  return raw.map((value, index) => parseApiKeySeed(value, `${path}[${index}]`));
}

function parseApiKeySeed(raw: unknown, path: string): AiApiKeySeed {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new AiConfigError("expected an object", path);
  }
  const value = raw as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    if (!SEED_KEYS.has(key)) throw new AiConfigError(`unknown key "${key}"`, path);
  }
  const seed: AiApiKeySeed = { name: expectString(value.name, "name", true, path) };
  if (value.key !== undefined) seed.key = expectString(value.key, "key", true, path);
  if (value.limit !== undefined) seed.limit = parseLimit(value.limit, "limit", path);
  if (value.limit_reset !== undefined) seed.limit_reset = parseReset(value.limit_reset, "limit_reset", path);
  if (value.include_byok_in_limit !== undefined) {
    seed.include_byok_in_limit = expectBoolean(value.include_byok_in_limit, "include_byok_in_limit", path);
  }
  if (value.disabled !== undefined) seed.disabled = expectBoolean(value.disabled, "disabled", path);
  if (value.expires_at !== undefined) {
    seed.expires_at = value.expires_at === null ? null : expectTimestamp(value.expires_at, "expires_at", path);
  }
  if (value.workspace_id !== undefined) {
    seed.workspace_id = expectString(value.workspace_id, "workspace_id", true, path);
  }
  if (value.creator_user_id !== undefined) {
    seed.creator_user_id =
      value.creator_user_id === null ? null : expectString(value.creator_user_id, "creator_user_id", true, path);
  }
  if (value.external_user !== undefined) {
    seed.external_user =
      value.external_user === null ? null : expectString(value.external_user, "external_user", true, path);
  }
  return seed;
}

function parseLimit(raw: unknown, key: string, path: string): number | null {
  if (raw === null) return null;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw >= 1_000_000) {
    throw new AiConfigError("expected a number from 0 up to 1000000, or null", `${path}.${key}`);
  }
  return raw;
}

function parseReset(raw: unknown, key: string, path: string): AiApiKeyReset | null {
  if (raw === null || RESET_VALUES.includes(raw as string)) return raw as AiApiKeyReset | null;
  throw new AiConfigError("expected one of daily, weekly, monthly, or null", `${path}.${key}`);
}

function expectTimestamp(raw: unknown, key: string, path: string): string {
  const value = expectString(raw, key, true, path);
  const canonical = canonicalExpiresAt(value);
  if (canonical === null) throw new AiConfigError("expected an ISO 8601 timestamp", `${path}.${key}`);
  return canonical;
}

function expectString(raw: unknown, key: string, nonEmpty: boolean, path: string): string {
  if (typeof raw !== "string") throw new AiConfigError("expected a string", `${path}.${key}`);
  if (nonEmpty && raw.length === 0) throw new AiConfigError("expected a non-empty string", `${path}.${key}`);
  return raw;
}

function expectBoolean(raw: unknown, key: string, path: string): boolean {
  if (typeof raw !== "boolean") throw new AiConfigError("expected a boolean", `${path}.${key}`);
  return raw;
}
