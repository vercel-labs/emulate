import { createHash, randomBytes } from "node:crypto";
import type { JWTPayload } from "jose";
import type { Context } from "@emulators/core";
import type { AppEnv, RouteContext, TokenMap } from "@emulators/core";
import type { ClerkM2MToken } from "../entities.js";
import { clerkError } from "../route-helpers.js";
import { getClerkStore } from "../store.js";
import { signClerkJwt, verifyClerkJwt } from "./oauth.js";

const MOUNTS = ["/v1/m2m_tokens", "/m2m_tokens"];
const SUBJECT_PATTERN = /^mch_\w{27}$/;
const TOKEN_ID_PATTERN = /^mt_[0-9A-Fa-f]{32}$/;
const MACHINE_SECRET_PREFIX = "ak_";
const SECRET_KEY_PREFIXES = ["sk_test_", "sk_live_"];
const DEFAULT_TTL_SECONDS = 3600;
const MAX_SECONDS_UNTIL_EXPIRATION = 2147483647;
const DEFAULT_LIST_LIMIT = 10;
const MAX_LIST_LIMIT = 100;
const RESERVED_JWT_CLAIMS = new Set(["iss", "sub", "exp", "nbf", "iat", "jti"]);
const CREATE_PROPERTIES = new Set(["token_format", "seconds_until_expiration", "claims", "min_remaining_ttl_seconds"]);
const VERIFY_PROPERTIES = new Set(["token"]);
const REVOKE_PROPERTIES = new Set(["revocation_reason"]);

type M2MTokenView = Pick<
  ClerkM2MToken,
  | "token_id"
  | "token"
  | "subject"
  | "scopes"
  | "claims"
  | "revoked"
  | "revocation_reason"
  | "expiration"
  | "last_used_at"
  | "created_at_ms"
  | "updated_at_ms"
>;

type M2MAuth = { kind: "machine"; machineSubject: string } | { kind: "instance"; machineSubject: null };

type TokenLifetime = { ttlMs: number | null };

/** Stable `mch_` machine subject for a credential, so repeated calls resolve to the same machine. */
function machineSubject(seed: string): string {
  return `mch_${createHash("sha256").update(seed).digest("hex").slice(0, 27)}`;
}

function opaqueToken(): string {
  return `mt_${randomBytes(16).toString("hex")}`;
}

function isExpired(token: { expiration: number | null }): boolean {
  return token.expiration !== null && token.expiration <= Date.now();
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isJsonObject(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sameScopes(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((scope, index) => scope === right[index]);
}

function m2mTokenResponse(token: M2MTokenView, includeToken: boolean): Record<string, unknown> {
  return {
    object: "machine_to_machine_token",
    id: token.token_id,
    subject: token.subject,
    claims: token.claims,
    scopes: token.scopes,
    ...(includeToken ? { token: token.token } : {}),
    revoked: token.revoked,
    revocation_reason: token.revocation_reason,
    expired: isExpired(token),
    expiration: token.expiration,
    last_used_at: token.last_used_at,
    created_at: token.created_at_ms,
    updated_at: token.updated_at_ms,
  };
}

function bearerToken(c: Context<AppEnv>): string {
  const header = c.req.header("Authorization") ?? "";
  return header.replace(/^Bearer\s+/i, "").trim();
}

/** Key kind implied by the credential prefix, or null when the bearer cannot be a Clerk key. */
function credentialKind(token: string): M2MAuth["kind"] | null {
  if (token.startsWith(MACHINE_SECRET_PREFIX) && token.length > MACHINE_SECRET_PREFIX.length) return "machine";
  if (SECRET_KEY_PREFIXES.some((prefix) => token.startsWith(prefix) && token.length > prefix.length)) {
    return "instance";
  }
  return null;
}

/**
 * Authenticates an M2M request from the Authorization header. The prefix decides whether the
 * request acts for a machine or for the instance, and a key the emulator never issued is only
 * accepted when the caller enabled permissive fallback auth.
 */
function m2mAuth(c: Context<AppEnv>, tokenMap?: TokenMap): M2MAuth | Response {
  const token = bearerToken(c);
  const kind = credentialKind(token);

  if (kind === null || (!tokenMap?.has(token) && !c.get("authUser"))) {
    return clerkError(c, 401, "UNAUTHORIZED", "Authentication failed", "Invalid or missing secret key");
  }

  return kind === "machine" ? { kind, machineSubject: machineSubject(token) } : { kind, machineSubject: null };
}

function isAuthResponse(result: M2MAuth | Response): result is Response {
  return result instanceof Response;
}

function isVisibleTo(auth: M2MAuth, token: M2MTokenView): boolean {
  return auth.machineSubject === null || token.subject === auth.machineSubject;
}

function canVerifyToken(auth: M2MAuth, token: M2MTokenView): boolean {
  if (auth.machineSubject === null) return true;
  return token.subject === auth.machineSubject || token.scopes.includes(auth.machineSubject);
}

function invalidBody(c: Context<AppEnv>): Response {
  return clerkError(c, 400, "bad_request", "Invalid request body", "Request body must be a JSON object.");
}

/** Parses the request body as JSON, rejecting malformed JSON and any non-object value. */
async function readStrictJsonObject(c: Context<AppEnv>): Promise<Record<string, unknown> | Response> {
  let parsed: unknown;
  try {
    parsed = await c.req.json();
  } catch {
    return invalidBody(c);
  }
  if (!isJsonObject(parsed)) return invalidBody(c);
  return parsed;
}

function rejectUndeclaredProperties(
  c: Context<AppEnv>,
  body: Record<string, unknown>,
  allowed: Set<string>,
): Response | null {
  const undeclared = Object.keys(body).find((key) => !allowed.has(key));
  if (undeclared === undefined) return null;
  return clerkError(c, 400, "bad_request", "Invalid request body", `"${undeclared}" is not a supported property.`);
}

function parseTokenFormat(c: Context<AppEnv>, body: Record<string, unknown>): "opaque" | "jwt" | Response {
  const value = "token_format" in body ? body.token_format : "opaque";
  if (value !== "opaque" && value !== "jwt") {
    return clerkError(c, 400, "bad_request", "Invalid token_format", 'token_format must be "opaque" or "jwt".');
  }
  return value;
}

/**
 * Resolves the token lifetime. An omitted `seconds_until_expiration` uses the machine default TTL,
 * while an explicit `null` requests a token that never expires.
 */
function parseLifetime(c: Context<AppEnv>, body: Record<string, unknown>): TokenLifetime | Response {
  if (!("seconds_until_expiration" in body) || body.seconds_until_expiration === undefined) {
    return { ttlMs: DEFAULT_TTL_SECONDS * 1000 };
  }

  const value = body.seconds_until_expiration;
  if (value === null) return { ttlMs: null };
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > MAX_SECONDS_UNTIL_EXPIRATION) {
    return clerkError(
      c,
      400,
      "bad_request",
      "Invalid seconds_until_expiration",
      `seconds_until_expiration must be greater than 0 and at most ${MAX_SECONDS_UNTIL_EXPIRATION}, or null.`,
    );
  }
  return { ttlMs: Math.max(1, Math.ceil(value * 1000)) };
}

function parseClaims(c: Context<AppEnv>, body: Record<string, unknown>): Record<string, unknown> | null | Response {
  const value = "claims" in body ? body.claims : null;
  if (value === undefined || value === null) return null;
  if (!isJsonObject(value)) {
    return clerkError(c, 400, "bad_request", "Invalid claims", "claims must be an object or null.");
  }

  const reserved = Object.keys(value).find((key) => RESERVED_JWT_CLAIMS.has(key));
  if (reserved !== undefined) {
    return clerkError(
      c,
      400,
      "bad_request",
      "Invalid claims",
      `claims must not override the reserved claim "${reserved}".`,
    );
  }
  return value;
}

function parseMinRemainingTtl(c: Context<AppEnv>, body: Record<string, unknown>): number | null | Response {
  if (!("min_remaining_ttl_seconds" in body) || body.min_remaining_ttl_seconds === undefined) return null;

  const value = body.min_remaining_ttl_seconds;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return clerkError(
      c,
      400,
      "bad_request",
      "Invalid min_remaining_ttl_seconds",
      "min_remaining_ttl_seconds must be a non-negative integer.",
    );
  }
  return value;
}

function parseIntegerQuery(
  c: Context<AppEnv>,
  name: string,
  minimum: number,
  maximum: number,
  fallback: number,
): number | Response {
  const raw = c.req.query(name);
  if (raw === undefined || raw === "") return fallback;

  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    return clerkError(
      c,
      400,
      "bad_request",
      `Invalid ${name}`,
      `${name} must be an integer between ${minimum} and ${maximum}.`,
    );
  }
  return value;
}

async function createToken(c: Context<AppEnv>, ctx: RouteContext): Promise<Response> {
  const auth = m2mAuth(c, ctx.tokenMap);
  if (isAuthResponse(auth)) return auth;
  if (auth.machineSubject === null) {
    return clerkError(
      c,
      403,
      "authorization_invalid",
      "Creating an M2M token requires a Machine Secret Key",
      "Creating an M2M token requires a Machine Secret Key.",
    );
  }

  const body = await readStrictJsonObject(c);
  if (body instanceof Response) return body;

  const undeclared = rejectUndeclaredProperties(c, body, CREATE_PROPERTIES);
  if (undeclared !== null) return undeclared;

  const tokenFormat = parseTokenFormat(c, body);
  if (tokenFormat instanceof Response) return tokenFormat;

  const lifetime = parseLifetime(c, body);
  if (lifetime instanceof Response) return lifetime;

  const claims = parseClaims(c, body);
  if (claims instanceof Response) return claims;

  const minRemainingTtl = parseMinRemainingTtl(c, body);
  if (minRemainingTtl instanceof Response) return minRemainingTtl;

  if (minRemainingTtl !== null && lifetime.ttlMs !== null && minRemainingTtl * 1000 >= lifetime.ttlMs) {
    return clerkError(
      c,
      400,
      "bad_request",
      "Invalid min_remaining_ttl_seconds",
      "min_remaining_ttl_seconds must be smaller than the effective token lifetime.",
    );
  }

  const subject = auth.machineSubject;
  const scopes: string[] = [];
  const cs = getClerkStore(ctx.store);

  if (tokenFormat === "opaque" && minRemainingTtl !== null) {
    const reusable = cs.m2mTokens
      .findBy("subject", subject)
      .find(
        (token) =>
          !token.revoked &&
          !isExpired(token) &&
          sameScopes(token.scopes, scopes) &&
          canonicalJson(token.claims) === canonicalJson(claims) &&
          (token.expiration === null || token.expiration - Date.now() >= minRemainingTtl * 1000),
      );
    if (reusable) return c.json(m2mTokenResponse(reusable, true), 201);
  }

  const nowMs = Date.now();
  const nowSeconds = Math.floor(nowMs / 1000);
  const tokenId = opaqueToken();

  if (tokenFormat === "jwt") {
    const expSec = lifetime.ttlMs === null ? null : Math.ceil((nowMs + lifetime.ttlMs) / 1000);
    const expiration = expSec === null ? null : expSec * 1000;
    const payload: Record<string, unknown> = {
      iss: ctx.baseUrl,
      sub: subject,
      jti: tokenId,
      iat: nowSeconds,
      nbf: nowSeconds,
      ...(expSec === null ? {} : { exp: expSec }),
      ...(claims ?? {}),
    };

    const token: M2MTokenView = {
      token_id: tokenId,
      token: await signClerkJwt(payload),
      subject,
      scopes,
      claims,
      revoked: false,
      revocation_reason: null,
      expiration,
      last_used_at: null,
      created_at_ms: nowMs,
      updated_at_ms: nowMs,
    };
    return c.json(m2mTokenResponse(token, true), 201);
  }

  const expiration = lifetime.ttlMs === null ? null : nowMs + lifetime.ttlMs;
  const record = cs.m2mTokens.insert({
    token_id: tokenId,
    token: opaqueToken(),
    subject,
    scopes,
    claims,
    revoked: false,
    revocation_reason: null,
    expiration,
    last_used_at: null,
    created_at_ms: nowMs,
    updated_at_ms: nowMs,
  });

  return c.json(m2mTokenResponse(record, true), 201);
}

function listTokens(c: Context<AppEnv>, ctx: RouteContext): Response {
  const auth = m2mAuth(c, ctx.tokenMap);
  if (isAuthResponse(auth)) return auth;

  const subject = c.req.query("subject");
  if (subject === undefined || !SUBJECT_PATTERN.test(subject)) {
    return clerkError(
      c,
      400,
      "bad_request",
      "Invalid subject",
      "subject is required and must match the pattern mch_ followed by 27 word characters.",
    );
  }
  if (auth.machineSubject !== null && subject !== auth.machineSubject) {
    return clerkError(
      c,
      403,
      "authorization_invalid",
      "Machine secret keys can only list their own tokens",
      "subject must match the machine the machine secret key belongs to.",
    );
  }

  const limit = parseIntegerQuery(c, "limit", 1, MAX_LIST_LIMIT, DEFAULT_LIST_LIMIT);
  if (limit instanceof Response) return limit;

  const offset = parseIntegerQuery(c, "offset", 0, Number.MAX_SAFE_INTEGER, 0);
  if (offset instanceof Response) return offset;

  const includeRevoked = c.req.query("revoked") === "true";
  const includeExpired = c.req.query("expired") === "true";

  const tokens = getClerkStore(ctx.store)
    .m2mTokens.all()
    .filter((token) => token.subject === subject)
    .filter((token) => includeRevoked || !token.revoked)
    .filter((token) => includeExpired || !isExpired(token))
    .sort((left, right) => right.created_at_ms - left.created_at_ms);

  return c.json({
    m2m_tokens: tokens.slice(offset, offset + limit).map((token) => m2mTokenResponse(token, false)),
    total_count: tokens.length,
  });
}

function customClaimsFromPayload(payload: JWTPayload): Record<string, unknown> | null {
  const claims: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (RESERVED_JWT_CLAIMS.has(key)) continue;
    claims[key] = value;
  }
  return Object.keys(claims).length > 0 ? claims : null;
}

async function verifyJwtToken(c: Context<AppEnv>, ctx: RouteContext, token: string, auth: M2MAuth): Promise<Response> {
  const verification = await verifyClerkJwt(token, ctx.baseUrl);

  if (verification.status === "expired") {
    return clerkError(c, 400, "m2m_token_expired", "M2M token has expired");
  }
  if (verification.status === "invalid") {
    return clerkError(
      c,
      400,
      "m2m_token_invalid",
      "M2M token is invalid",
      "The token signature or claims could not be verified.",
    );
  }

  const payload = verification.payload;
  const subject = typeof payload.sub === "string" ? payload.sub : null;
  const tokenId = typeof payload.jti === "string" ? payload.jti : null;
  if (subject === null || tokenId === null || !SUBJECT_PATTERN.test(subject) || !TOKEN_ID_PATTERN.test(tokenId)) {
    return clerkError(
      c,
      400,
      "m2m_token_invalid",
      "M2M token is invalid",
      "The token is not a machine to machine token issued by this instance.",
    );
  }

  if (auth.machineSubject !== null && auth.machineSubject !== subject) {
    return clerkError(c, 404, "RESOURCE_NOT_FOUND", "M2M token not found");
  }

  const issuedAt = typeof payload.iat === "number" ? payload.iat * 1000 : Date.now();
  const view: M2MTokenView = {
    token_id: tokenId,
    token,
    subject,
    scopes: [],
    claims: customClaimsFromPayload(payload),
    revoked: false,
    revocation_reason: null,
    expiration: typeof payload.exp === "number" ? payload.exp * 1000 : null,
    last_used_at: null,
    created_at_ms: issuedAt,
    updated_at_ms: issuedAt,
  };
  return c.json(m2mTokenResponse(view, false));
}

async function verifyToken(c: Context<AppEnv>, ctx: RouteContext): Promise<Response> {
  const auth = m2mAuth(c, ctx.tokenMap);
  if (isAuthResponse(auth)) return auth;

  const body = await readStrictJsonObject(c);
  if (body instanceof Response) return body;

  const undeclared = rejectUndeclaredProperties(c, body, VERIFY_PROPERTIES);
  if (undeclared !== null) return undeclared;

  const token = body.token;
  if (typeof token !== "string" || token.length === 0) {
    return clerkError(c, 400, "bad_request", "Invalid token", "token must be a non-empty string.");
  }

  if (token.split(".").length === 3) return verifyJwtToken(c, ctx, token, auth);

  const cs = getClerkStore(ctx.store);
  const record = cs.m2mTokens.findOneBy("token", token);
  if (!record || !canVerifyToken(auth, record)) {
    return clerkError(c, 404, "RESOURCE_NOT_FOUND", "M2M token not found");
  }
  if (record.revoked) {
    return clerkError(c, 400, "m2m_token_revoked", "M2M token has been revoked");
  }
  if (isExpired(record)) {
    return clerkError(c, 400, "m2m_token_expired", "M2M token has expired");
  }

  const used = cs.m2mTokens.update(record.id, { last_used_at: Date.now() }) ?? record;
  return c.json(m2mTokenResponse(used, false));
}

async function revokeToken(c: Context<AppEnv>, ctx: RouteContext, tokenId: string): Promise<Response> {
  const auth = m2mAuth(c, ctx.tokenMap);
  if (isAuthResponse(auth)) return auth;

  if (!TOKEN_ID_PATTERN.test(tokenId)) {
    return clerkError(
      c,
      400,
      "bad_request",
      "Invalid m2m_token_id",
      "m2m_token_id must match the pattern mt_ followed by 32 hexadecimal characters.",
    );
  }

  const body = await readStrictJsonObject(c);
  if (body instanceof Response) return body;

  const undeclared = rejectUndeclaredProperties(c, body, REVOKE_PROPERTIES);
  if (undeclared !== null) return undeclared;

  const reason = "revocation_reason" in body ? body.revocation_reason : null;
  if (reason !== null && reason !== undefined && typeof reason !== "string") {
    return clerkError(
      c,
      400,
      "bad_request",
      "Invalid revocation_reason",
      "revocation_reason must be a string or null.",
    );
  }

  const cs = getClerkStore(ctx.store);
  const record = cs.m2mTokens.findOneBy("token_id", tokenId);
  if (!record || !isVisibleTo(auth, record)) {
    return clerkError(c, 404, "RESOURCE_NOT_FOUND", "M2M token not found");
  }

  const revoked = cs.m2mTokens.update(record.id, {
    revoked: true,
    revocation_reason: reason ?? null,
    updated_at_ms: Date.now(),
  });
  if (!revoked) {
    return clerkError(c, 404, "RESOURCE_NOT_FOUND", "M2M token not found");
  }
  return c.json(m2mTokenResponse(revoked, false));
}

/** Registers the M2M token routes on both the versioned and unversioned BAPI paths. */
export function m2mTokenRoutes(ctx: RouteContext): void {
  const { app } = ctx;

  for (const mount of MOUNTS) {
    app.post(mount, (c) => createToken(c, ctx));
    app.get(mount, (c) => listTokens(c, ctx));
    app.post(`${mount}/verify`, (c) => verifyToken(c, ctx));
    app.post(`${mount}/:tokenId/revoke`, (c) => revokeToken(c, ctx, c.req.param("tokenId")));
  }
}
