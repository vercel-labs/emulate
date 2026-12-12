import type { Store } from "@emulators/core";
import type { ClerkEmailAddress, ClerkOrganizationMembership, ClerkSession, ClerkUser } from "../entities.js";
import { resolvePrimaryOrgClaims } from "../route-helpers.js";
import { getClerkStore } from "../store.js";
import type { ClerkStore } from "../store.js";
import { createSessionToken } from "./oauth.js";

const CLIENT_ID = "client_emulate";
const CLIENT_CREATED_AT_KEY = "clerk.fapi.client.createdAt";
const LAST_AUTH_STRATEGY_KEY = "clerk.fapi.client.lastAuthenticationStrategy";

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

/** Records the strategy that last authenticated this client, surfaced as `client.last_authentication_strategy`. */
export function recordAuthenticationStrategy(store: Store, strategy: string): void {
  store.setData(LAST_AUTH_STRATEGY_KEY, strategy);
}

/**
 * Builds a `Client.Session` payload with the embedded user, public user data, org memberships,
 * and a live session token in `last_active_token`.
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
  let userJson: Record<string, unknown> | null = null;

  if (user) {
    const orgClaims = resolvePrimaryOrgClaims(store, user.clerk_id);
    lastActiveOrganizationId = orgClaims.orgId ?? null;
    const jwt = await createSessionToken(store, user, session.clerk_id, baseUrl, orgClaims);
    lastActiveToken = { object: "token", jwt };
    userJson = fapiUserJson(store, user);
  }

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

/** Builds a `Client.Client` payload with every active session of the emulated client. */
export async function buildClientJson(
  store: Store,
  baseUrl: string,
  input: FapiClientJsonInput = {},
): Promise<Record<string, unknown>> {
  const cs = getClerkStore(store);
  const sessions = cs.sessions
    .all()
    .filter((session) => session.status === "active")
    .sort((a, b) => b.created_at_unix - a.created_at_unix || b.id - a.id);
  const sessionJsons = await Promise.all(sessions.map((session) => buildSessionJson(store, baseUrl, session)));
  const now = Date.now();

  let createdAt = store.getData<number>(CLIENT_CREATED_AT_KEY);
  if (createdAt === undefined) {
    createdAt = now;
    store.setData(CLIENT_CREATED_AT_KEY, createdAt);
  }

  return {
    object: "client",
    id: CLIENT_ID,
    sessions: sessionJsons,
    sign_in: input.signIn ?? null,
    sign_up: input.signUp ?? null,
    last_active_session_id: input.activeSessionId ?? sessionJsons[0]?.id ?? null,
    last_authentication_strategy: store.getData<string>(LAST_AUTH_STRATEGY_KEY) ?? null,
    cookie_expires_at: null,
    captcha_bypass: true,
    created_at: createdAt,
    updated_at: now,
  };
}

/** Wraps a FAPI resource in the `{ response, client }` envelope that clerk-js expects. */
export async function fapiResponse(
  response: unknown,
  store: Store,
  baseUrl: string,
  input: FapiClientJsonInput = {},
): Promise<Record<string, unknown>> {
  return { response, client: await buildClientJson(store, baseUrl, input) };
}
