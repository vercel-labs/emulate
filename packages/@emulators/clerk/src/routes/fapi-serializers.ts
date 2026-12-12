import type { Store } from "@emulators/core";
import type { ClerkEmailAddress, ClerkOrganizationMembership, ClerkSession, ClerkUser } from "../entities.js";
import { nowUnix } from "../helpers.js";
import { resolveOrgClaims, resolvePrimaryOrgClaims, type PrimaryOrgClaims } from "../route-helpers.js";
import { getClerkStore } from "../store.js";
import type { ClerkStore } from "../store.js";
import { createSessionToken } from "./oauth.js";

const ANONYMOUS_CLIENT_ID = "client_anonymous";

const CLIENTS_KEY = "clerk.fapi.clients";
const CLIENT_CREATED_AT_KEY = "clerk.fapi.clients.createdAt";
const CLIENT_ACTIVE_SESSION_KEY = "clerk.fapi.clients.activeSessionId";
const LAST_AUTH_STRATEGY_KEY = "clerk.fapi.clients.lastAuthenticationStrategy";
const SESSION_ACTIVE_ORGANIZATION_KEY = "clerk.fapi.sessions.activeOrganization";

/** Returns the store-tracked map under `key`, creating it on first use so `store.reset()` clears it. */
export function trackedMap<V>(store: Store, key: string): Map<string, V> {
  let map = store.getData<Map<string, V>>(key);
  if (!map) {
    map = store.track(new Map<string, V>());
    store.setData(key, map);
  }
  return map;
}

/** Returns the store-tracked set under `key`, creating it on first use so `store.reset()` clears it. */
function trackedSet(store: Store, key: string): Set<string> {
  let set = store.getData<Set<string>>(key);
  if (!set) {
    set = store.track(new Set<string>());
    store.setData(key, set);
  }
  return set;
}

function toMillis(seconds: number): number {
  return seconds * 1000;
}

function fapiImageUrl(user: ClerkUser): string {
  return user.image_url ?? `https://img.clerk.com/preview?seed=${user.clerk_id}`;
}

function fapiRoleName(role: string): string {
  const suffix = role.startsWith("org:") ? role.slice(4) : role;
  return suffix.charAt(0).toUpperCase() + suffix.slice(1);
}

function fapiEmailAddressJson(email: ClerkEmailAddress): Record<string, unknown> {
  return {
    id: email.email_id,
    object: "email_address",
    email_address: email.email_address,
    reserved: email.reserved,
    verification: {
      status: email.verification_status,
      strategy: email.verification_strategy,
    },
    linked_to: [],
    matches_sso_connection: false,
    created_at: toMillis(email.created_at_unix),
    updated_at: toMillis(email.updated_at_unix),
  };
}

function primaryEmailOf(cs: ClerkStore, user: ClerkUser): ClerkEmailAddress | undefined {
  const emails = cs.emailAddresses.findBy("user_id", user.clerk_id);
  return emails.find((email) => email.is_primary) ?? emails[0];
}

/** True when a session is still active and its `expire_at` has not passed. */
export function isSessionActive(session: ClerkSession): boolean {
  return session.status === "active" && session.expire_at > nowUnix();
}

/** Builds a `Client.OrganizationMembership` payload with millisecond timestamps. */
export function fapiMembershipJson(
  cs: ClerkStore,
  membership: ClerkOrganizationMembership,
): Record<string, unknown> | null {
  const org = cs.organizations.findOneBy("clerk_id", membership.org_id);
  if (!org) return null;
  return {
    object: "organization_membership",
    id: membership.membership_id,
    role: membership.role,
    role_name: fapiRoleName(membership.role),
    permissions: membership.permissions,
    public_metadata: membership.public_metadata,
    organization: {
      object: "organization",
      id: org.clerk_id,
      name: org.name,
      slug: org.slug,
      image_url: org.image_url,
      has_image: org.image_url !== null,
      members_count: org.members_count,
      pending_invitations_count: org.pending_invitations_count,
      max_allowed_memberships: org.max_allowed_memberships,
      admin_delete_enabled: org.admin_delete_enabled,
      public_metadata: org.public_metadata,
      created_at: toMillis(org.created_at_unix),
      updated_at: toMillis(org.updated_at_unix),
    },
    created_at: toMillis(membership.created_at_unix),
    updated_at: toMillis(membership.updated_at_unix),
  };
}

/** Builds the organization memberships embedded in a FAPI user resource. */
export function fapiMemberships(store: Store, userId: string): Record<string, unknown>[] {
  const cs = getClerkStore(store);
  return cs.memberships
    .findBy("user_id", userId)
    .map((membership) => fapiMembershipJson(cs, membership))
    .filter((membership): membership is Record<string, unknown> => membership !== null);
}

/** Builds a `Client.User` payload, which differs from the Backend API user by using millisecond timestamps. */
export function fapiUserJson(store: Store, user: ClerkUser): Record<string, unknown> {
  const cs = getClerkStore(store);
  const emails = cs.emailAddresses.findBy("user_id", user.clerk_id);
  return {
    object: "user",
    id: user.clerk_id,
    username: user.username,
    first_name: user.first_name,
    last_name: user.last_name,
    image_url: fapiImageUrl(user),
    profile_image_url: user.profile_image_url ?? fapiImageUrl(user),
    has_image: user.image_url !== null,
    primary_email_address_id: user.primary_email_address_id,
    primary_phone_number_id: user.primary_phone_number_id,
    primary_web3_wallet_id: null,
    password_enabled: user.password_enabled,
    two_factor_enabled: user.two_factor_enabled,
    totp_enabled: user.totp_enabled,
    backup_code_enabled: user.backup_code_enabled,
    email_addresses: emails.map(fapiEmailAddressJson),
    phone_numbers: [],
    web3_wallets: [],
    passkeys: [],
    organization_memberships: fapiMemberships(store, user.clerk_id),
    external_accounts: [],
    saml_accounts: [],
    password_last_updated_at: null,
    public_metadata: user.public_metadata,
    private_metadata: user.private_metadata,
    unsafe_metadata: user.unsafe_metadata,
    external_id: user.external_id,
    last_sign_in_at: user.last_sign_in_at === null ? null : toMillis(user.last_sign_in_at),
    banned: user.banned,
    locked: user.locked,
    created_at: toMillis(user.created_at_unix),
    updated_at: toMillis(user.updated_at_unix),
    delete_self_enabled: true,
    create_organization_enabled: true,
  };
}

/** Adds a FAPI client id to the set of clients this instance is willing to authenticate. */
export function registerClient(store: Store, clientId: string): void {
  trackedSet(store, CLIENTS_KEY).add(clientId);
}

/** True when the client id was minted by this instance rather than guessed by a caller. */
export function isRegisteredClient(store: Store, clientId: string): boolean {
  return trackedSet(store, CLIENTS_KEY).has(clientId);
}

/** Records the strategy that last authenticated one client, surfaced as `client.last_authentication_strategy`. */
export function recordAuthenticationStrategy(store: Store, clientId: string, strategy: string): void {
  trackedMap<string>(store, LAST_AUTH_STRATEGY_KEY).set(clientId, strategy);
}

/** Records the session clerk-js should treat as one client's active session. */
export function setActiveSession(store: Store, clientId: string, sessionId: string): void {
  trackedMap<string>(store, CLIENT_ACTIVE_SESSION_KEY).set(clientId, sessionId);
}

/** Returns the active session recorded for one client, if any. */
export function activeSessionId(store: Store, clientId: string): string | undefined {
  return trackedMap<string>(store, CLIENT_ACTIVE_SESSION_KEY).get(clientId);
}

function clientCreatedAt(store: Store, clientId: string): number {
  const createdAt = trackedMap<number>(store, CLIENT_CREATED_AT_KEY).get(clientId);
  if (createdAt !== undefined) return createdAt;
  const timestamp = Date.now();
  trackedMap<number>(store, CLIENT_CREATED_AT_KEY).set(clientId, timestamp);
  return timestamp;
}

/** Records the organization a session activated, or null when it switched to the personal account. */
export function setSessionActiveOrganization(store: Store, sessionId: string, organizationId: string | null): void {
  trackedMap<string | null>(store, SESSION_ACTIVE_ORGANIZATION_KEY).set(sessionId, organizationId);
}

/**
 * Org claims for a session: the organization it activated, the user's primary organization when
 * none was recorded, or no claims when it was switched to the personal account.
 */
export function sessionOrgClaims(store: Store, user: ClerkUser, session: ClerkSession): PrimaryOrgClaims {
  const organizationId = trackedMap<string | null>(store, SESSION_ACTIVE_ORGANIZATION_KEY).get(session.clerk_id);
  if (organizationId === undefined) return resolvePrimaryOrgClaims(store, user.clerk_id);
  if (organizationId === null) return {};
  return resolveOrgClaims(store, user.clerk_id, organizationId) ?? {};
}

/**
 * Builds a `Client.Session` payload with the embedded user, public user data, org memberships,
 * and a session token in `last_active_token` while the session is active and unexpired.
 */
export async function buildSessionJson(
  store: Store,
  baseUrl: string,
  session: ClerkSession,
): Promise<Record<string, unknown>> {
  const cs = getClerkStore(store);
  const user = cs.users.findOneBy("clerk_id", session.user_id);
  const primaryEmail = user ? primaryEmailOf(cs, user) : undefined;

  let lastActiveToken: Record<string, unknown> | null = null;
  let lastActiveOrganizationId: string | null = null;

  if (user) {
    const orgClaims = sessionOrgClaims(store, user, session);
    lastActiveOrganizationId = orgClaims.orgId ?? null;
    if (isSessionActive(session)) {
      const jwt = await createSessionToken(store, user, session.clerk_id, baseUrl, orgClaims);
      lastActiveToken = { object: "token", jwt };
    }
  }
  const userJson = user ? fapiUserJson(store, user) : null;

  return {
    object: "session",
    id: session.clerk_id,
    status: session.status,
    factor_verification_age: [0, 0],
    expire_at: toMillis(session.expire_at),
    abandon_at: toMillis(session.abandon_at),
    last_active_at: toMillis(session.last_active_at ?? session.created_at_unix),
    last_active_token: lastActiveToken,
    last_active_organization_id: lastActiveOrganizationId,
    actor: null,
    tasks: [],
    user: userJson,
    public_user_data: user
      ? {
          first_name: user.first_name,
          last_name: user.last_name,
          image_url: fapiImageUrl(user),
          profile_image_url: user.profile_image_url ?? fapiImageUrl(user),
          has_image: user.image_url !== null,
          identifier: primaryEmail?.email_address ?? user.username ?? user.clerk_id,
          user_id: user.clerk_id,
          username: user.username,
          banned: user.banned,
        }
      : null,
    created_at: toMillis(session.created_at_unix),
    updated_at: toMillis(session.updated_at_unix),
  };
}

export interface FapiClientJsonInput {
  activeSessionId?: string | null;
  signIn?: Record<string, unknown> | null;
  signUp?: Record<string, unknown> | null;
}

function emptyClientJson(): Record<string, unknown> {
  const now = Date.now();
  return {
    object: "client",
    id: ANONYMOUS_CLIENT_ID,
    sessions: [],
    sign_in: null,
    sign_up: null,
    last_active_session_id: null,
    last_authentication_strategy: null,
    cookie_expires_at: null,
    captcha_bypass: true,
    created_at: now,
    updated_at: now,
  };
}

/**
 * Builds a `Client.Client` payload for one FAPI client, listing only that client's active,
 * unexpired sessions. A null client id yields an empty anonymous client with no sessions.
 */
export async function buildClientJson(
  store: Store,
  baseUrl: string,
  clientId: string | null,
  input: FapiClientJsonInput = {},
): Promise<Record<string, unknown>> {
  if (clientId === null) return emptyClientJson();

  const cs = getClerkStore(store);
  const sessions = cs.sessions
    .all()
    .filter((session) => session.client_id === clientId && isSessionActive(session))
    .sort((a, b) => b.created_at_unix - a.created_at_unix || b.id - a.id);
  const sessionJsons = await Promise.all(sessions.map((session) => buildSessionJson(store, baseUrl, session)));
  const recorded = activeSessionId(store, clientId);
  const lastActiveSessionId =
    input.activeSessionId ??
    sessions.find((session) => session.clerk_id === recorded)?.clerk_id ??
    sessionJsons[0]?.id ??
    null;

  return {
    object: "client",
    id: clientId,
    sessions: sessionJsons,
    sign_in: input.signIn ?? null,
    sign_up: input.signUp ?? null,
    last_active_session_id: lastActiveSessionId,
    last_authentication_strategy: trackedMap<string>(store, LAST_AUTH_STRATEGY_KEY).get(clientId) ?? null,
    cookie_expires_at: null,
    captcha_bypass: true,
    created_at: clientCreatedAt(store, clientId),
    updated_at: Date.now(),
  };
}

/** Wraps a FAPI resource in the `{ response, client }` envelope that clerk-js expects. */
export async function fapiResponse(
  response: unknown,
  store: Store,
  baseUrl: string,
  clientId: string | null,
  input: FapiClientJsonInput = {},
): Promise<Record<string, unknown>> {
  return { response, client: await buildClientJson(store, baseUrl, clientId, input) };
}
