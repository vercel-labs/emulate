import type { Context, Store } from "@emulators/core";
import type { MicrosoftOAuthClient } from "./entities.js";

const ACCESS_TOKENS_KEY = "microsoft.oauth.accessTokens";
const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
const GRAPH_SCOPE_PREFIX = "https://graph.microsoft.com/";

/** Mail app roles that a registered application can be granted. */
export const MAIL_APP_ROLES = ["Mail.Read", "Mail.ReadWrite", "Mail.Send"] as const;

export type MicrosoftTokenType = "delegated" | "application";

/**
 * Metadata for one Graph access token the emulator issued. Mail routes only accept
 * tokens held here, so an unrecognized bearer value never inherits a fallback principal.
 */
export interface MicrosoftAccessToken {
  token: string;
  tokenType: MicrosoftTokenType;
  clientId: string;
  tenantId: string;
  /** Delegated tokens only: the immutable user object id and its sign-in address */
  userOid?: string;
  userEmail?: string;
  /** Scopes granted at sign-in (delegated tokens) */
  scopes: string[];
  /** App roles granted to the calling application (application tokens) */
  roles: string[];
  expiresAt: number;
}

/** Lowercases a scope or role and drops the Graph resource prefix so comparisons are stable. */
export function canonicalScope(value: string): string {
  const trimmed = value.trim();
  const prefix = GRAPH_SCOPE_PREFIX.toLowerCase();
  const withoutPrefix = trimmed.toLowerCase().startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
  return withoutPrefix.toLowerCase();
}

/** Returns the mail role a scope or role names, or null when it names none. */
export function canonicalMailRole(value: string): string | null {
  const canonical = canonicalScope(value);
  if (canonical === "mail.read") return "Mail.Read";
  if (canonical === "mail.readwrite") return "Mail.ReadWrite";
  if (canonical === "mail.send") return "Mail.Send";
  return null;
}

export function bearerToken(c: Context): string {
  const header = c.req.header("Authorization");
  const match = header ? /^(?:Bearer|token)\s+(.+)$/i.exec(header.trim()) : null;
  return match ? match[1].trim() : "";
}

function accessTokens(store: Store): Map<string, MicrosoftAccessToken> {
  let tokens = store.getData<Map<string, MicrosoftAccessToken>>(ACCESS_TOKENS_KEY);
  if (!tokens) {
    tokens = new Map();
    store.setData(ACCESS_TOKENS_KEY, tokens);
  }
  return tokens;
}

function pruneExpired(tokens: Map<string, MicrosoftAccessToken>): void {
  const now = Date.now();
  for (const [token, record] of tokens) {
    if (record.expiresAt <= now) tokens.delete(token);
  }
}

export function registerAccessToken(
  store: Store,
  record: Omit<MicrosoftAccessToken, "expiresAt"> & { expiresAt?: number },
): MicrosoftAccessToken {
  const tokens = accessTokens(store);
  pruneExpired(tokens);
  const stored: MicrosoftAccessToken = {
    ...record,
    expiresAt: record.expiresAt ?? Date.now() + ACCESS_TOKEN_TTL_MS,
  };
  tokens.set(stored.token, stored);
  store.setData(ACCESS_TOKENS_KEY, tokens);
  return stored;
}

export function findAccessToken(store: Store, token: string): MicrosoftAccessToken | undefined {
  if (!token) return undefined;
  const tokens = accessTokens(store);
  const record = tokens.get(token);
  if (!record) return undefined;
  if (record.expiresAt <= Date.now()) {
    tokens.delete(token);
    store.setData(ACCESS_TOKENS_KEY, tokens);
    return undefined;
  }
  return record;
}

export function revokeAccessToken(store: Store, token: string): void {
  const tokens = accessTokens(store);
  if (tokens.delete(token)) store.setData(ACCESS_TOKENS_KEY, tokens);
}

/**
 * App roles for a client credentials token: only the roles registered on the client.
 * A mail scope named in the token request never grants a role, so an unregistered client
 * or one whose registration omits `app_roles` receives no mail access at all.
 */
export function mailRolesForClient(client: MicrosoftOAuthClient | undefined): string[] {
  if (!client) return [];
  const roles = new Map<string, string>();
  for (const role of client.app_roles ?? []) {
    const canonical = canonicalMailRole(role);
    if (canonical) roles.set(canonical.toLowerCase(), canonical);
  }
  return [...roles.values()];
}
