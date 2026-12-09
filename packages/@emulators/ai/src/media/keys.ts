import type { CodecContext } from "../codec.js";
import {
  canonicalExpiresAt,
  hashApiKey,
  keyRemaining,
  KEY_CREATED_AT,
  KEY_PREFIX,
  KEY_TEXT_LIMITS,
  KEY_UPDATED_AT,
  MAX_EXPIRES_AT_LENGTH,
  MAX_OPENROUTER_KEYS,
  maskApiKey,
  type ProvisionedKey,
} from "../keys.js";
import { nextId } from "../state.js";
import type { AiApiKeyReset, HttpFailure } from "../types.js";
import { fail, isRecord } from "./fields.js";
import type { MediaBody, MediaResult, StateRoute } from "./route.js";

/** A state route answers JSON, bytes, or text; never server-sent events. */
type StateResult = Exclude<MediaResult, { kind: "sse" }>;

const KEYS_PATH = /(?:^|\/)keys$/;
const KEY_PATH = /(?:^|\/)keys\/([^/]+)$/;
const CURRENT_KEY_PATH = /(?:^|\/)key$/;
const RESET_VALUES: readonly string[] = ["daily", "weekly", "monthly"];
const MAX_LIMIT = 1_000_000;

/** OpenRouter pages keys in fixed 100-item slices; a longer page would make the next offset overlap the previous one. */
const MAX_KEY_PAGE = 100;

/** OpenRouter's error envelope: the HTTP status and a message, as `openrouterError` uses for decisions. */
function openrouterError(failure: HttpFailure): unknown {
  return { error: { code: failure.status, message: failure.message } };
}

function jsonBody(body: MediaBody): Record<string, unknown> {
  if (body.kind !== "json" || !isRecord(body.value)) fail("Expected a JSON object body.", "body", "invalid_request");
  return body.value;
}

function bearer(ctx: CodecContext): string | undefined {
  const header = ctx.headers?.get("authorization")?.trim() ?? "";
  return /^Bearer\s+(\S+)$/i.exec(header)?.[1];
}

/**
 * The management key a key management route requires. Without a seeded management key the routes stay
 * permissive, like the inference routes: any presented token, or none, is accepted.
 */
function authorize(ctx: CodecContext): string | undefined {
  const managementKey = ctx.state.config.managementKey;
  const token = bearer(ctx);
  if (managementKey === undefined) return token;
  if (token === undefined) fail("Missing Authentication header", undefined, "unauthorized", 401);
  if (token !== managementKey) {
    fail("Only management keys can perform this operation", undefined, "forbidden", 403);
  }
  return token;
}

function text(value: unknown, key: string, maxLength: number): string {
  if (typeof value !== "string") fail(`Expected a string for '${key}'.`, key);
  if (value.length === 0) fail(`Expected a non-empty string for '${key}'.`, key);
  if (value.length > maxLength) fail(`Expected '${key}' to be at most ${maxLength} characters.`, key);
  return value;
}

function limitField(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value >= MAX_LIMIT) {
    fail(`Expected 'limit' to be a number from 0 up to ${MAX_LIMIT}, or null.`, "limit");
  }
  return value;
}

function resetField(value: unknown): AiApiKeyReset | null {
  if (value === null) return null;
  if (typeof value !== "string" || !RESET_VALUES.includes(value)) {
    fail("Expected 'limit_reset' to be daily, weekly, monthly, or null.", "limit_reset");
  }
  return value as AiApiKeyReset;
}

function booleanField(value: unknown, key: string): boolean {
  if (typeof value !== "boolean") fail(`Expected a boolean for '${key}'.`, key);
  return value;
}

function timestampField(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string") {
    fail("Expected 'expires_at' to be an ISO 8601 timestamp, or null.", "expires_at");
  }
  const canonical = canonicalExpiresAt(value);
  if (canonical === null) {
    fail(
      `Expected 'expires_at' to be an ISO 8601 timestamp of at most ${MAX_EXPIRES_AT_LENGTH} characters, or null.`,
      "expires_at",
    );
  }
  return canonical;
}

function optionalText(value: unknown, key: string, maxLength: number): string | null {
  if (value === null) return null;
  return text(value, key, maxLength);
}

function externalUser(value: unknown): string | null {
  if (value === null) return null;
  if (!isRecord(value)) fail("Expected 'external' to be an object.", "external");
  if (value.api_key !== undefined) {
    text(value.api_key, "external.api_key", KEY_TEXT_LIMITS.external_api_key);
  }
  return text(value.user, "external.user", KEY_TEXT_LIMITS.external_user);
}

/** A key record as the API returns it, with the remaining limit derived from usage. */
function publicKey(record: ProvisionedKey): Record<string, unknown> {
  return { ...record, limit_remaining: keyRemaining(record) };
}

/** Mints the next deterministic OpenRouter secret; only its hash and label are stored. */
function mintKey(ctx: CodecContext): string {
  return `${KEY_PREFIX}${hashApiKey(`emulate-openrouter-key:${nextId(ctx.state)}`)}`;
}

function createKey(body: MediaBody, ctx: CodecContext): StateResult {
  authorize(ctx);
  if (ctx.state.keys.size >= MAX_OPENROUTER_KEYS) {
    fail(
      `Expected at most ${MAX_OPENROUTER_KEYS} API keys; delete one before creating another.`,
      undefined,
      "too_many_keys",
      429,
    );
  }
  const value = jsonBody(body);
  const record: ProvisionedKey = {
    hash: "",
    name: text(value.name, "name", KEY_TEXT_LIMITS.name),
    label: "",
    disabled: false,
    limit: value.limit === undefined ? null : limitField(value.limit),
    limit_reset: value.limit_reset === undefined ? null : resetField(value.limit_reset),
    include_byok_in_limit:
      value.include_byok_in_limit === undefined
        ? false
        : booleanField(value.include_byok_in_limit, "include_byok_in_limit"),
    expires_at: value.expires_at === undefined ? null : timestampField(value.expires_at),
    workspace_id:
      value.workspace_id === undefined
        ? "default"
        : text(value.workspace_id, "workspace_id", KEY_TEXT_LIMITS.workspace_id),
    creator_user_id:
      value.creator_user_id === undefined
        ? null
        : optionalText(value.creator_user_id, "creator_user_id", KEY_TEXT_LIMITS.creator_user_id),
    external_user: value.external === undefined ? null : externalUser(value.external),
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
  const key = mintKey(ctx);
  record.hash = hashApiKey(key);
  record.label = maskApiKey(key);
  ctx.state.keys.set(record.hash, record);
  return { kind: "json", value: { data: publicKey(record), key }, status: 201 };
}

function parseBoolean(query: URLSearchParams, key: string): boolean {
  const value = query.get(key);
  if (value === null || value === "false" || value === "0") return false;
  if (value === "true" || value === "1") return true;
  fail(`Expected '${key}' to be true or false.`, key);
}

function isExpired(record: ProvisionedKey): boolean {
  return record.expires_at !== null && Date.parse(record.expires_at) <= Date.now();
}

function listKeys(query: URLSearchParams, ctx: CodecContext): StateResult {
  authorize(ctx);
  const includeDisabled = parseBoolean(query, "include_disabled");
  const includeExpired = parseBoolean(query, "include_expired");
  const rawOffset = query.get("offset");
  const offset = rawOffset === null ? 0 : Number(rawOffset);
  if (!Number.isInteger(offset) || offset < 0) fail("Expected 'offset' to be an integer of at least 0.", "offset");
  const workspace = query.get("workspace_id");
  const creator = query.get("creator_user_id");
  const records = [...ctx.state.keys.values()].filter(
    (record) =>
      (includeDisabled || !record.disabled) &&
      (includeExpired || !isExpired(record)) &&
      (workspace === null || record.workspace_id === workspace) &&
      (creator === null || record.creator_user_id === creator),
  );
  return {
    kind: "json",
    value: { data: records.slice(offset, offset + MAX_KEY_PAGE).map(publicKey) },
  };
}

function lookup(ctx: CodecContext, hash: string): ProvisionedKey {
  const record = ctx.state.keys.get(hash);
  if (!record) fail("Resource not found", "hash", "not_found", 404);
  return record;
}

/**
 * Validates every supplied update field, so a caller can apply the patch only once all of it passed and a rejected
 * field leaves the stored record untouched. `expires_at` is not one of OpenRouter's update fields, so a body that
 * carries it is ignored like any other unknown field and the stored expiration stays as created.
 */
function validateKeyPatch(value: Record<string, unknown>): Partial<ProvisionedKey> {
  const patch: Partial<ProvisionedKey> = {};
  if (value.name !== undefined) patch.name = text(value.name, "name", KEY_TEXT_LIMITS.name);
  if (value.disabled !== undefined) patch.disabled = booleanField(value.disabled, "disabled");
  if (value.limit !== undefined) patch.limit = limitField(value.limit);
  if (value.limit_reset !== undefined) patch.limit_reset = resetField(value.limit_reset);
  if (value.include_byok_in_limit !== undefined) {
    patch.include_byok_in_limit = booleanField(value.include_byok_in_limit, "include_byok_in_limit");
  }
  if (value.workspace_id !== undefined) {
    patch.workspace_id = text(value.workspace_id, "workspace_id", KEY_TEXT_LIMITS.workspace_id);
  }
  if (Object.keys(patch).length === 0) fail("No update fields provided", "body", "invalid_request");
  return patch;
}

function updateKey(body: MediaBody, ctx: CodecContext, hash: string): StateResult {
  authorize(ctx);
  const record = lookup(ctx, hash);
  const patch = validateKeyPatch(jsonBody(body));
  Object.assign(record, patch);
  record.updated_at = KEY_UPDATED_AT;
  return { kind: "json", value: { data: publicKey(record) } };
}

function deleteKey(ctx: CodecContext, hash: string): StateResult {
  authorize(ctx);
  lookup(ctx, hash);
  ctx.state.keys.delete(hash);
  return { kind: "json", value: { deleted: true } };
}

/** The usage and limit shape `GET /api/v1/key` reports for the presented key. */
function currentKeyInfo(record: ProvisionedKey | undefined, token: string, management: boolean): unknown {
  return {
    label: record?.label ?? maskApiKey(token),
    limit: record?.limit ?? null,
    limit_remaining: record ? keyRemaining(record) : null,
    limit_reset: record?.limit_reset ?? null,
    include_byok_in_limit: record?.include_byok_in_limit ?? false,
    usage: record?.usage ?? 0,
    usage_daily: record?.usage_daily ?? 0,
    usage_weekly: record?.usage_weekly ?? 0,
    usage_monthly: record?.usage_monthly ?? 0,
    byok_usage: record?.byok_usage ?? 0,
    byok_usage_daily: record?.byok_usage_daily ?? 0,
    byok_usage_weekly: record?.byok_usage_weekly ?? 0,
    byok_usage_monthly: record?.byok_usage_monthly ?? 0,
    is_free_tier: false,
    is_management_key: management,
    is_provisioning_key: management,
    expires_at: record?.expires_at ?? null,
    creator_user_id: record?.creator_user_id ?? null,
    workspace_id: record?.workspace_id ?? "default",
    organization_id: null,
    allowed_data_regions: ["global"],
    budgets: [],
    effective_budget: null,
    rate_limit: { requests: 1000, interval: "1h" },
  };
}

function currentKey(ctx: CodecContext): StateResult {
  const token = bearer(ctx);
  if (token === undefined) fail("Missing Authentication header", undefined, "unauthorized", 401);
  const managementKey = ctx.state.config.managementKey;
  if (managementKey !== undefined && token === managementKey) {
    return { kind: "json", value: { data: currentKeyInfo(undefined, token, true) } };
  }
  const record = ctx.state.keys.get(hashApiKey(token));
  return { kind: "json", value: { data: currentKeyInfo(record, token, false) } };
}

/** OpenRouter's key management and current-key routes, answered from store-backed key records. */
export const apiKeyStateRoutes: StateRoute[] = [
  {
    matches: (method, path) => method === "POST" && KEYS_PATH.test(path),
    handle: ({ body }, ctx) => createKey(body, ctx),
    errorBody: openrouterError,
  },
  {
    matches: (method, path) => method === "GET" && KEYS_PATH.test(path),
    handle: ({ query }, ctx) => listKeys(query, ctx),
    errorBody: openrouterError,
  },
  {
    matches: (method, path) => method === "GET" && CURRENT_KEY_PATH.test(path),
    handle: (_input, ctx) => currentKey(ctx),
    errorBody: openrouterError,
  },
  {
    matches: (method, path) => ["GET", "PATCH", "DELETE"].includes(method) && KEY_PATH.test(path),
    handle: ({ method, path, body }, ctx) => {
      const hash = KEY_PATH.exec(path)?.[1] ?? "";
      if (method === "GET") {
        authorize(ctx);
        return { kind: "json", value: { data: publicKey(lookup(ctx, hash)) } };
      }
      return method === "PATCH" ? updateKey(body, ctx, hash) : deleteKey(ctx, hash);
    },
    errorBody: openrouterError,
  },
];
