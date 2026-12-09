import type { Store, TokenMap } from "@emulators/core";
import type { MicrosoftOAuthClient } from "./entities.js";

const ACCESS_TOKENS_KEY = "microsoft.oauth.accessTokens";
const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
const GRAPH_SCOPE_PREFIX = "https://graph.microsoft.com/";
const boundTokenMaps = new WeakMap<Store, TokenMap>();

/** Binds the core TokenMap to a Microsoft store so token expiration and revocation stay synchronized. */
export function bindTokenMap(store: Store, tokenMap?: TokenMap): void {
  if (tokenMap) boundTokenMaps.set(store, tokenMap);
}

/** Mail app roles that a registered application can be granted. */
export const MAIL_APP_ROLES = ["Mail.Read", "Mail.ReadWrite", "Mail.Send"] as const;

/** Graph resource default scope for client-credentials tokens. */
export const GRAPH_DEFAULT_SCOPE = "https://graph.microsoft.com/.default";

/** Bot Framework resource default scope for client-credentials tokens. */
export const BOT_DEFAULT_SCOPE = "https://api.botframework.com/.default";

export type MicrosoftTokenType = "delegated" | "application";

/** Resource a token was requested for. */
export type MicrosoftTokenAudience = "graph" | "botframework";

/**
 * Metadata for one Graph access token the emulator issued. Mail routes only accept
 * tokens held here, so an unrecognized bearer value never inherits a fallback principal.
 */
export interface MicrosoftAccessToken {
  token: string;
  tokenType: MicrosoftTokenType;
  audience: MicrosoftTokenAudience;
  clientId: string;
  tenantId: string;
  /** Delegated tokens only: the immutable user object id and its sign-in address */
  userOid?: string;
  userEmail?: string;
  /** Bot application ID when authenticated via the bots registry */
  botAppId?: string;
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

/** Returns true when a scope names the Bot Framework resource. */
export function isBotFrameworkScope(value: string): boolean {
  return canonicalScope(value).startsWith("https://api.botframework.com/");
}

/** Returns the resource a client-credentials scope set targets; bare permission names and empty sets target Graph. */
export function audienceForScopes(scopes: string[]): MicrosoftTokenAudience {
  return scopes.some(isBotFrameworkScope) ? "botframework" : "graph";
}

/** Returns the mail role a scope or role names, or null when it names none. */
export function canonicalMailRole(value: string): string | null {
  const canonical = canonicalScope(value);
  if (canonical === "mail.read") return "Mail.Read";
  if (canonical === "mail.readwrite") return "Mail.ReadWrite";
  if (canonical === "mail.send") return "Mail.Send";
  return null;
}

function accessTokens(store: Store): Map<string, MicrosoftAccessToken> {
  let tokens = store.getData<Map<string, MicrosoftAccessToken>>(ACCESS_TOKENS_KEY);
  if (!tokens) {
    tokens = new Map();
    store.setData(ACCESS_TOKENS_KEY, tokens);
  }
  return tokens;
}

function pruneExpired(store: Store, tokens: Map<string, MicrosoftAccessToken>): boolean {
  const now = Date.now();
  const tokenMap = boundTokenMaps.get(store);
  let removed = false;
  for (const [token, record] of tokens) {
    if (record.expiresAt <= now) {
      tokens.delete(token);
      tokenMap?.delete(token);
      removed = true;
    }
  }
  return removed;
}

/** Evicts expired Microsoft access tokens from both the Microsoft store and the bound core TokenMap. */
export function pruneExpiredAccessTokens(store: Store): void {
  const tokens = accessTokens(store);
  if (pruneExpired(store, tokens)) store.setData(ACCESS_TOKENS_KEY, tokens);
}

export function registerAccessToken(
  store: Store,
  record: Omit<MicrosoftAccessToken, "expiresAt"> & { expiresAt?: number },
): MicrosoftAccessToken {
  const tokens = accessTokens(store);
  pruneExpired(store, tokens);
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
    boundTokenMaps.get(store)?.delete(token);
    store.setData(ACCESS_TOKENS_KEY, tokens);
    return undefined;
  }
  return record;
}

export function revokeAccessToken(store: Store, token: string): void {
  const tokens = accessTokens(store);
  boundTokenMaps.get(store)?.delete(token);
  if (tokens.delete(token)) store.setData(ACCESS_TOKENS_KEY, tokens);
}

/** Returns the non-empty app roles configured on a client, keeping their registered names. */
export function appRolesForClient(client: MicrosoftOAuthClient | undefined): string[] {
  return (client?.app_roles ?? []).map((role) => role.trim()).filter(Boolean);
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
