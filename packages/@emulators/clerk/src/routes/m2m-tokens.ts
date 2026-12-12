import { createHash, randomBytes } from "node:crypto";
import type { JWTPayload } from "jose";
import type { Context, TokenMap } from "@emulators/core";
import type { AppEnv, RouteContext } from "@emulators/core";
import type { ClerkM2MToken } from "../entities.js";
import { clerkError, readJsonBody } from "../route-helpers.js";
import { getClerkStore } from "../store.js";
import { signClerkJwt, verifyClerkJwt } from "./oauth.js";

const MOUNTS = ["/v1/m2m_tokens", "/m2m_tokens"];
const SUBJECT_PATTERN = /^mch_\w{27}$/;
const SECRET_KEY_PREFIXES = ["sk_test_", "sk_live_"];
const MAX_SECONDS_UNTIL_EXPIRATION = 2147483647;
const DEFAULT_LIST_LIMIT = 10;
const MAX_LIST_LIMIT = 100;
const RESERVED_JWT_CLAIMS = new Set(["iss", "sub", "exp", "nbf", "iat", "jti"]);
const DEFAULT_MACHINE_SUBJECT = machineSubject("emulate-clerk-default-machine");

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

type M2MAuth = { machineSubject: string | null };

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

/**
 * Authenticates an M2M request. Machine secret keys act for their own derived machine,
 * secret keys act for the instance and may name any machine.
 */
function m2mAuth(c: Context<AppEnv>, tokenMap?: TokenMap): M2MAuth | Response {
  const token = bearerToken(c);

  if (token.startsWith("mch_") && SUBJECT_PATTERN.test(token)) return { machineSubject: token };
  if (token.startsWith("ak_") && token.length > 3) return { machineSubject: machineSubject(token) };

  const isSecretKey = SECRET_KEY_PREFIXES.some((prefix) => token.startsWith(prefix));
  if (c.get("authUser") || (isSecretKey && tokenMap?.has(token))) return { machineSubject: null };

  return clerkError(c, 401, "UNAUTHORIZED", "Authentication failed", "Invalid or missing secret key");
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

function createSubject(c: Context<AppEnv>, auth: M2MAuth, requested: unknown): string | Response {
  if (auth.machineSubject !== null) {
    if (requested === undefined || requested === null || requested === auth.machineSubject) {
      return auth.machineSubject;
    }
    return clerkError(
      c,
      403,
      "authorization_invalid",
      "Machine secret keys can only issue tokens for their own machine",
      "subject must match the machine the machine secret key belongs to.",
    );
  }

  if (requested === undefined || requested === null) return DEFAULT_MACHINE_SUBJECT;
  if (typeof requested !== "string" || !SUBJECT_PATTERN.test(requested)) {
    return clerkError(
      c,
      400,
      "bad_request",
      "Invalid subject",
      "subject must match the pattern mch_ followed by 27 word characters.",
    );
  }
  return requested;
}

function parseSecondsUntilExpiration(c: Context<AppEnv>, value: unknown): number | null | Response {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > MAX_SECONDS_UNTIL_EXPIRATION) {
    return clerkError(
      c,
      400,
      "bad_request",
      "Invalid seconds_until_expiration",
      `seconds_until_expiration must be greater than 0 and at most ${MAX_SECONDS_UNTIL_EXPIRATION}, or null.`,
    );
  }
  return value;
}

function parseMinRemainingTtl(c: Context<AppEnv>, value: unknown): number | null | Response {
  if (value === undefined || value === null) return null;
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

function parseClaims(c: Context<AppEnv>, value: unknown): Record<string, unknown> | null | Response {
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

function parseScopes(c: Context<AppEnv>, value: unknown): string[] | Response {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    return clerkError(c, 400, "bad_request", "Invalid scopes", "scopes must be an array of strings.");
  }

  const scopes = value.filter((scope): scope is string => typeof scope === "string");
  if (scopes.length !== value.length) {
    return clerkError(c, 400, "bad_request", "Invalid scopes", "scopes must be an array of strings.");
  }
  return scopes;
}

function queryLimit(c: Context<AppEnv>): number {
  const parsed = Number.parseInt(c.req.query("limit") ?? "", 10);
  if (!Number.isFinite(parsed)) return DEFAULT_LIST_LIMIT;
  return Math.min(Math.max(parsed, 1), MAX_LIST_LIMIT);
}

function queryOffset(c: Context<AppEnv>): number {
  const parsed = Number.parseInt(c.req.query("offset") ?? "", 10);
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(parsed, 0);
}

async function createToken(c: Context<AppEnv>, ctx: RouteContext): Promise<Response> {
  const auth = m2mAuth(c, ctx.tokenMap);
  if (isAuthResponse(auth)) return auth;

  const body = await readJsonBody(c);

  const requestedFormat = body.token_format ?? "opaque";
  if (requestedFormat !== "opaque" && requestedFormat !== "jwt") {
    return clerkError(c, 400, "bad_request", "Invalid token_format", 'token_format must be "opaque" or "jwt".');
  }
  const tokenFormat = requestedFormat === "jwt" ? "jwt" : "opaque";

  const secondsUntilExpiration = parseSecondsUntilExpiration(c, body.seconds_until_expiration);
  if (secondsUntilExpiration instanceof Response) return secondsUntilExpiration;

  const claims = parseClaims(c, body.claims);
  if (claims instanceof Response) return claims;

  const scopes = parseScopes(c, body.scopes);
  if (scopes instanceof Response) return scopes;

  const minRemainingTtl = parseMinRemainingTtl(c, body.min_remaining_ttl_seconds);
  if (minRemainingTtl instanceof Response) return minRemainingTtl;

  const subject = createSubject(c, auth, body.subject);
  if (subject instanceof Response) return subject;

  if (minRemainingTtl !== null && secondsUntilExpiration !== null && minRemainingTtl >= secondsUntilExpiration) {
    return clerkError(
      c,
      400,
      "bad_request",
      "Invalid min_remaining_ttl_seconds",
      "min_remaining_ttl_seconds must be smaller than seconds_until_expiration.",
    );
  }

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
  const expiresAt = secondsUntilExpiration === null ? null : nowSeconds + Math.round(secondsUntilExpiration);
  const expiration = expiresAt === null ? null : expiresAt * 1000;

  if (tokenFormat === "jwt") {
    const payload: Record<string, unknown> = {
      iss: ctx.baseUrl,
      sub: subject,
      jti: tokenId,
      iat: nowSeconds,
      nbf: nowSeconds,
      ...(expiresAt !== null ? { exp: expiresAt } : {}),
      ...(claims ?? {}),
    };
    if (scopes.length > 0) payload.scopes = scopes.join(" ");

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

  const subject = auth.machineSubject ?? c.req.query("subject") ?? null;
  const includeRevoked = c.req.query("revoked") === "true";
  const includeExpired = c.req.query("expired") === "true";
  const limit = queryLimit(c);
  const offset = queryOffset(c);

  const tokens = getClerkStore(ctx.store)
    .m2mTokens.all()
    .filter((token) => subject === null || token.subject === subject)
    .filter((token) => includeRevoked || !token.revoked)
    .filter((token) => includeExpired || !isExpired(token))
    .sort((left, right) => right.created_at_ms - left.created_at_ms);

  return c.json({
    m2m_tokens: tokens.slice(offset, offset + limit).map((token) => m2mTokenResponse(token, false)),
    total_count: tokens.length,
  });
}

function scopesFromPayload(payload: JWTPayload): string[] {
  const scopes = payload.scopes;
  if (typeof scopes === "string") return scopes.split(" ").filter(Boolean);
  if (Array.isArray(scopes)) return scopes.filter((scope): scope is string => typeof scope === "string");
  return [];
}

function customClaimsFromPayload(payload: JWTPayload): Record<string, unknown> | null {
  const claims: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === "scopes" || RESERVED_JWT_CLAIMS.has(key)) continue;
    claims[key] = value;
  }
  return Object.keys(claims).length > 0 ? claims : null;
}

async function verifyJwtToken(c: Context<AppEnv>, token: string, auth: M2MAuth): Promise<Response> {
  const verification = await verifyClerkJwt(token);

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
  if (subject === null || tokenId === null || !SUBJECT_PATTERN.test(subject) || !tokenId.startsWith("mt_")) {
    return clerkError(
      c,
      400,
      "m2m_token_invalid",
      "M2M token is invalid",
      "The token is not a machine to machine token issued by this instance.",
    );
  }

  const scopes = scopesFromPayload(payload);
  if (auth.machineSubject !== null && auth.machineSubject !== subject && !scopes.includes(auth.machineSubject)) {
    return clerkError(c, 404, "RESOURCE_NOT_FOUND", "M2M token not found");
  }

  const issuedAt = typeof payload.iat === "number" ? payload.iat * 1000 : Date.now();
  const view: M2MTokenView = {
    token_id: tokenId,
    token,
    subject,
    scopes,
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

  const body = await readJsonBody(c);
  const token = body.token;
  if (typeof token !== "string" || token.length === 0) {
    return clerkError(c, 400, "bad_request", "Invalid token", "token must be a non-empty string.");
  }

  if (token.split(".").length === 3) return verifyJwtToken(c, token, auth);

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

  const cs = getClerkStore(ctx.store);
  const record = cs.m2mTokens.findOneBy("token_id", tokenId);
  if (!record || !isVisibleTo(auth, record)) {
    return clerkError(c, 404, "RESOURCE_NOT_FOUND", "M2M token not found");
  }

  const body = await readJsonBody(c);
  const reason = body.revocation_reason ?? null;
  if (reason !== null && typeof reason !== "string") {
    return clerkError(
      c,
      400,
      "bad_request",
      "Invalid revocation_reason",
      "revocation_reason must be a string or null.",
    );
  }

  const revoked = cs.m2mTokens.update(record.id, {
    revoked: true,
    revocation_reason: reason,
    updated_at_ms: Date.now(),
  });
  return c.json(m2mTokenResponse(revoked ?? record, false));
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
