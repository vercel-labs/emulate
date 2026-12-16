import type { AppEnv, Context, RouteContext, Store } from "@emulators/core";
import type { ClerkSession, ClerkUser } from "../entities.js";
import { generateClerkId, nowUnix } from "../helpers.js";
import { clerkError, resolveOrgClaims } from "../route-helpers.js";
import { getClerkStore } from "../store.js";
import type { ClerkStore } from "../store.js";
import { buildEnvironmentJson } from "./fapi-environment.js";
import {
  buildClientJson,
  buildSessionJson,
  fapiMembershipJson,
  fapiResponse,
  isRegisteredClient,
  isSessionActive,
  recordAuthenticationStrategy,
  registerClient,
  sessionOrgClaims,
  setActiveSession,
  setSessionActiveOrganization,
  trackedMap,
  type FapiClientJsonInput,
} from "./fapi-serializers.js";
import { createSessionToken } from "./oauth.js";

const EMAIL_CODE = "424242";
const TOTP_CODE = "424242";
const MIN_PASSWORD_LENGTH = 8;
const CODE_TTL_MS = 10 * 60 * 1000;
const ABANDON_TTL_MS = 24 * 60 * 60 * 1000;
const CLIENT_COOKIE = "__client";
const CLIENT_ID_PATTERN = /^client_[a-zA-Z0-9_-]+$/;
const SIGN_IN_STRATEGIES = ["password", "email_code"];

const SIGN_INS_KEY = "clerk.fapi.signIns";
const SIGN_UPS_KEY = "clerk.fapi.signUps";
const ACTIVE_SIGN_IN_KEY = "clerk.fapi.signIns.active";
const ACTIVE_SIGN_UP_KEY = "clerk.fapi.signUps.active";
const DEV_BROWSERS_KEY = "clerk.fapi.devBrowsers";

const PASSWORD_INCORRECT = "Password is incorrect. Try again, or use another method.";
const CODE_INCORRECT = "Incorrect code";
const IDENTIFIER_NOT_FOUND = "Couldn't find your account.";
const IDENTIFIER_EXISTS = "That email address is taken. Please try another.";
const INVALID_STATE_LONG = "We were unable to complete this action for this client. Start a new attempt.";
const INVALID_STRATEGY = "Invalid verification strategy";
const VERIFICATION_EXPIRED = "This verification has expired. You must create a new one.";
const USER_BANNED = "Your account has been banned.";
const USER_LOCKED = "Your account is locked.";
const MISSING_CREDENTIALS = "identifier and password must be included.";

type SignInStatus = "needs_identifier" | "needs_first_factor" | "needs_second_factor" | "complete";
type SignUpStatus = "missing_requirements" | "complete";

interface Verification {
  status: "verified" | "unverified";
  strategy: string;
  attempts: number | null;
  expireAt: number | null;
}

interface PendingSignIn {
  id: string;
  clientId: string;
  userId: string | null;
  identifier: string | null;
  status: SignInStatus;
  firstFactorVerification: Verification | null;
  secondFactorVerification: Verification | null;
  createdSessionId: string | null;
  abandonAt: number;
}

interface PendingSignUp {
  id: string;
  clientId: string;
  emailAddress: string;
  password: string;
  firstName: string | null;
  lastName: string | null;
  emailVerification: Verification | null;
  status: SignUpStatus;
  createdUserId: string | null;
  createdSessionId: string | null;
  abandonAt: number;
}

type SignInEvent =
  | { kind: "identify"; identifier: string }
  | { kind: "prepare_first_factor"; strategy: string }
  | { kind: "verify_first_factor"; strategy: string; credential: string }
  | { kind: "verify_second_factor"; strategy: string; credential: string };

type SignUpEvent = { kind: "prepare_verification"; strategy: string } | { kind: "verify_email"; code: string };

interface TransitionFailure {
  ok: false;
  status: number;
  code: string;
  message: string;
  longMessage: string;
}

type TransitionOutcome<T> = { ok: true; value: T } | TransitionFailure;

function failure(status: number, code: string, message: string, longMessage = message): TransitionFailure {
  return { ok: false, status, code, message, longMessage };
}

function invalidState(): TransitionFailure {
  return failure(400, "client_state_invalid", "Invalid action", INVALID_STATE_LONG);
}

function notFound(message: string): TransitionFailure {
  return failure(404, "RESOURCE_NOT_FOUND", message);
}

function verificationNotSent(): TransitionFailure {
  return failure(
    400,
    "verification_not_sent",
    "not sent",
    "You need to send a verification code before attempting to verify.",
  );
}

function verificationExpiredFailure(): TransitionFailure {
  return failure(422, "verification_expired", "expired", VERIFICATION_EXPIRED);
}

function verificationIsExpired(verification: Verification): boolean {
  return verification.expireAt !== null && Date.now() > verification.expireAt;
}

function isAbandoned(attempt: { abandonAt: number }): boolean {
  return Date.now() > attempt.abandonAt;
}

function userRestriction(user: ClerkUser): TransitionFailure | null {
  if (user.banned) return failure(403, "user_banned", USER_BANNED);
  if (user.locked) return failure(403, "user_locked", USER_LOCKED);
  return null;
}

function verificationJson(verification: Verification | null): Record<string, unknown> | null {
  if (!verification) return null;
  const json = {
    status: verification.status,
    strategy: verification.strategy,
    attempts: verification.attempts,
    expire_at: verification.expireAt,
  };
  if (verification.strategy === "password" || verification.strategy === "totp") return json;
  return { ...json, verified_at_client: null };
}

/** Builds the sign-up email verification, which advertises the next action while it is unverified. */
function signUpVerificationJson(verification: Verification | null): Record<string, unknown> | null {
  if (!verification) return null;
  const json = verificationJson(verification) ?? {};
  if (verification.status === "verified") return { ...json, next_action: "" };
  return { ...json, next_action: "", supported_strategies: ["email_code"] };
}

async function readFapiBody(c: Context<AppEnv>): Promise<Record<string, string>> {
  if ((c.req.header("Content-Type") ?? "").includes("application/json")) {
    try {
      const parsed = (await c.req.json()) as Record<string, unknown>;
      const fields: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === "string") fields[key] = value;
      }
      return fields;
    } catch {
      return {};
    }
  }
  try {
    return Object.fromEntries(new URLSearchParams(await c.req.text()));
  } catch {
    return {};
  }
}

/** Reads the method a POST stands in for, from the query string or the body, uppercased. */
async function readTunnelledMethod(c: Context<AppEnv>): Promise<string> {
  return (c.req.query("_method") ?? (await readFapiBody(c))._method ?? "").toUpperCase();
}

function signIns(store: Store): Map<string, PendingSignIn> {
  return trackedMap<PendingSignIn>(store, SIGN_INS_KEY);
}

function signUps(store: Store): Map<string, PendingSignUp> {
  return trackedMap<PendingSignUp>(store, SIGN_UPS_KEY);
}

function activeSignInId(store: Store, clientId: string): string | undefined {
  return trackedMap<string>(store, ACTIVE_SIGN_IN_KEY).get(clientId);
}

function activeSignUpId(store: Store, clientId: string): string | undefined {
  return trackedMap<string>(store, ACTIVE_SIGN_UP_KEY).get(clientId);
}

function activeSignIn(store: Store, clientId: string): PendingSignIn | undefined {
  const id = activeSignInId(store, clientId);
  return id === undefined ? undefined : signIns(store).get(id);
}

function activeSignUp(store: Store, clientId: string): PendingSignUp | undefined {
  const id = activeSignUpId(store, clientId);
  return id === undefined ? undefined : signUps(store).get(id);
}

function startSignIn(store: Store, clientId: string): PendingSignIn {
  const attempts = signIns(store);
  const previous = activeSignIn(store, clientId);
  if (previous) attempts.delete(previous.id);

  const signIn: PendingSignIn = {
    id: generateClerkId("sia_"),
    clientId,
    userId: null,
    identifier: null,
    status: "needs_identifier",
    firstFactorVerification: null,
    secondFactorVerification: null,
    createdSessionId: null,
    abandonAt: Date.now() + ABANDON_TTL_MS,
  };
  attempts.set(signIn.id, signIn);
  trackedMap<string>(store, ACTIVE_SIGN_IN_KEY).set(clientId, signIn.id);
  return signIn;
}

function startSignUp(
  store: Store,
  clientId: string,
  input: { emailAddress: string; password: string; firstName: string | null; lastName: string | null },
): PendingSignUp {
  const attempts = signUps(store);
  const previous = activeSignUp(store, clientId);
  if (previous) attempts.delete(previous.id);

  const signUp: PendingSignUp = {
    id: generateClerkId("sua_"),
    clientId,
    emailAddress: input.emailAddress,
    password: input.password,
    firstName: input.firstName,
    lastName: input.lastName,
    emailVerification: null,
    status: "missing_requirements",
    createdUserId: null,
    createdSessionId: null,
    abandonAt: Date.now() + ABANDON_TTL_MS,
  };
  attempts.set(signUp.id, signUp);
  trackedMap<string>(store, ACTIVE_SIGN_UP_KEY).set(clientId, signUp.id);
  return signUp;
}

function commitSignIn(store: Store, signIn: PendingSignIn): PendingSignIn {
  const saved = { ...signIn };
  signIns(store).set(saved.id, saved);
  return saved;
}

function commitSignUp(store: Store, signUp: PendingSignUp): PendingSignUp {
  const saved = { ...signUp };
  signUps(store).set(saved.id, saved);
  return saved;
}

/** Loads a sign-in attempt the given client owns, refusing unknown, foreign, and abandoned attempts. */
function requireSignIn(store: Store, clientId: string | null, signInId: string): TransitionOutcome<PendingSignIn> {
  const attempt = clientId === null ? undefined : signIns(store).get(signInId);
  if (!attempt || attempt.clientId !== clientId) return notFound("Sign-in not found");
  if (isAbandoned(attempt)) return invalidState();
  return { ok: true, value: attempt };
}

/** Loads a sign-up attempt the given client owns, refusing unknown, foreign, and abandoned attempts. */
function requireSignUp(store: Store, clientId: string | null, signUpId: string): TransitionOutcome<PendingSignUp> {
  const attempt = clientId === null ? undefined : signUps(store).get(signUpId);
  if (!attempt || attempt.clientId !== clientId) return notFound("Sign-up not found");
  if (isAbandoned(attempt)) return invalidState();
  return { ok: true, value: attempt };
}

function userOf(cs: ClerkStore, signIn: PendingSignIn): ClerkUser | undefined {
  return signIn.userId === null ? undefined : cs.users.findOneBy("clerk_id", signIn.userId);
}

/** Creates an active session owned by the given FAPI client and records it as that client's active session. */
function createSession(store: Store, clientId: string, userId: string): ClerkSession {
  const now = nowUnix();
  const cs = getClerkStore(store);
  const session = cs.sessions.insert({
    clerk_id: generateClerkId("sess_"),
    user_id: userId,
    client_id: clientId,
    status: "active",
    last_active_at: now,
    expire_at: now + 86400,
    abandon_at: now + 604800,
    created_at_unix: now,
    updated_at_unix: now,
  });
  const user = cs.users.findOneBy("clerk_id", userId);
  if (user) cs.users.update(user.id, { last_sign_in_at: now, updated_at_unix: now });
  setActiveSession(store, clientId, session.clerk_id);
  return session;
}

function completeSignIn(store: Store, signIn: PendingSignIn, strategy: string): void {
  const session = createSession(store, signIn.clientId, signIn.userId!);
  signIn.status = "complete";
  signIn.createdSessionId = session.clerk_id;
  recordAuthenticationStrategy(store, signIn.clientId, strategy);
}

/**
 * Applies one event to a sign-in attempt, moving it through
 * `needs_identifier -> needs_first_factor -> needs_second_factor -> complete`.
 */
function transitionSignIn(store: Store, signIn: PendingSignIn, event: SignInEvent): TransitionOutcome<PendingSignIn> {
  if (isAbandoned(signIn)) return invalidState();

  const cs = getClerkStore(store);
  const next: PendingSignIn = { ...signIn };

  switch (event.kind) {
    case "identify": {
      if (next.status !== "needs_identifier") return invalidState();
      const email = cs.emailAddresses.findOneBy("email_address", event.identifier);
      const user = email === undefined ? undefined : cs.users.findOneBy("clerk_id", email.user_id);
      if (!user) return failure(422, "form_identifier_not_found", IDENTIFIER_NOT_FOUND);
      next.userId = user.clerk_id;
      next.identifier = event.identifier;
      next.status = "needs_first_factor";
      return { ok: true, value: commitSignIn(store, next) };
    }

    case "prepare_first_factor": {
      if (next.status !== "needs_first_factor") return invalidState();
      if (event.strategy !== "email_code") {
        return failure(400, "strategy_for_user_invalid", INVALID_STRATEGY);
      }
      next.firstFactorVerification = {
        status: "unverified",
        strategy: event.strategy,
        attempts: 0,
        expireAt: Date.now() + CODE_TTL_MS,
      };
      return { ok: true, value: commitSignIn(store, next) };
    }

    case "verify_first_factor": {
      if (next.status !== "needs_first_factor") return invalidState();
      const user = userOf(cs, next);
      if (!user) return failure(422, "form_identifier_not_found", IDENTIFIER_NOT_FOUND);
      const restriction = userRestriction(user);
      if (restriction) return restriction;

      if (event.strategy === "password") {
        if (user.password_hash !== event.credential) {
          return failure(422, "form_password_incorrect", PASSWORD_INCORRECT);
        }
        next.firstFactorVerification = { status: "verified", strategy: "password", attempts: null, expireAt: null };
      } else if (event.strategy === "email_code") {
        const verification = next.firstFactorVerification;
        if (!verification) return verificationNotSent();
        if (verificationIsExpired(verification)) return verificationExpiredFailure();
        if (event.credential !== EMAIL_CODE) {
          next.firstFactorVerification = { ...verification, attempts: (verification.attempts ?? 0) + 1 };
          commitSignIn(store, next);
          return failure(422, "form_code_incorrect", CODE_INCORRECT);
        }
        next.firstFactorVerification = { ...verification, status: "verified" };
      } else {
        return failure(400, "strategy_for_user_invalid", INVALID_STRATEGY);
      }

      if (user.totp_enabled) {
        next.status = "needs_second_factor";
      } else {
        completeSignIn(store, next, event.strategy);
      }
      return { ok: true, value: commitSignIn(store, next) };
    }

    case "verify_second_factor": {
      if (next.status !== "needs_second_factor") return invalidState();
      if (event.strategy !== "totp") {
        return failure(400, "strategy_for_user_invalid", INVALID_STRATEGY);
      }
      const user = userOf(cs, next);
      if (!user) return failure(422, "form_identifier_not_found", IDENTIFIER_NOT_FOUND);
      const restriction = userRestriction(user);
      if (restriction) return restriction;
      if (event.credential !== TOTP_CODE) {
        return failure(422, "form_code_incorrect", CODE_INCORRECT);
      }
      next.secondFactorVerification = { status: "verified", strategy: "totp", attempts: 0, expireAt: null };
      completeSignIn(store, next, "totp");
      return { ok: true, value: commitSignIn(store, next) };
    }
  }
}

/** Applies one event to a sign-up attempt, moving it from `missing_requirements` to `complete`. */
function transitionSignUp(store: Store, signUp: PendingSignUp, event: SignUpEvent): TransitionOutcome<PendingSignUp> {
  if (isAbandoned(signUp)) return invalidState();
  if (signUp.status === "complete") {
    return failure(
      400,
      "verification_already_verified",
      "already verified",
      "This verification has already been verified.",
    );
  }

  const next: PendingSignUp = { ...signUp };

  switch (event.kind) {
    case "prepare_verification": {
      if (event.strategy !== "email_code") {
        return failure(400, "strategy_for_user_invalid", INVALID_STRATEGY);
      }
      next.emailVerification = {
        status: "unverified",
        strategy: "email_code",
        attempts: 0,
        expireAt: Date.now() + CODE_TTL_MS,
      };
      return { ok: true, value: commitSignUp(store, next) };
    }

    case "verify_email": {
      const verification = next.emailVerification;
      if (!verification) return verificationNotSent();
      if (verificationIsExpired(verification)) return verificationExpiredFailure();
      if (event.code !== EMAIL_CODE) {
        next.emailVerification = { ...verification, attempts: (verification.attempts ?? 0) + 1 };
        commitSignUp(store, next);
        return failure(422, "form_code_incorrect", CODE_INCORRECT);
      }

      const cs = getClerkStore(store);
      if (cs.emailAddresses.findOneBy("email_address", next.emailAddress)) {
        return failure(422, "form_identifier_exists", IDENTIFIER_EXISTS);
      }

      const now = nowUnix();
      const userId = generateClerkId("user_");
      const user = cs.users.insert({
        clerk_id: userId,
        username: null,
        first_name: next.firstName,
        last_name: next.lastName,
        image_url: null,
        profile_image_url: null,
        external_id: null,
        primary_email_address_id: null,
        primary_phone_number_id: null,
        password_enabled: true,
        password_hash: next.password,
        totp_enabled: false,
        backup_code_enabled: false,
        two_factor_enabled: false,
        banned: false,
        locked: false,
        public_metadata: {},
        private_metadata: {},
        unsafe_metadata: {},
        last_active_at: now,
        last_sign_in_at: now,
        created_at_unix: now,
        updated_at_unix: now,
      });
      const email = cs.emailAddresses.insert({
        email_id: generateClerkId("idn_"),
        email_address: next.emailAddress,
        user_id: userId,
        verification_status: "verified",
        verification_strategy: "email_code",
        is_primary: true,
        reserved: false,
        created_at_unix: now,
        updated_at_unix: now,
      });
      cs.users.update(user.id, { primary_email_address_id: email.email_id });

      next.emailVerification = { ...verification, status: "verified" };
      next.status = "complete";
      next.createdUserId = userId;
      next.createdSessionId = createSession(store, next.clientId, userId).clerk_id;
      recordAuthenticationStrategy(store, next.clientId, "email_code");
      return { ok: true, value: commitSignUp(store, next) };
    }
  }
}

function signInJson(store: Store, signIn: PendingSignIn): Record<string, unknown> {
  const cs = getClerkStore(store);
  const user = userOf(cs, signIn);
  const emails = user ? cs.emailAddresses.findBy("user_id", user.clerk_id) : [];
  const primaryEmail = emails.find((email) => email.is_primary) ?? emails[0];
  const identifier = signIn.identifier ?? primaryEmail?.email_address ?? "";

  const supportedFirstFactors: Record<string, unknown>[] = [];
  if (user) {
    supportedFirstFactors.push({ strategy: "password", safe_identifier: identifier });
    if (primaryEmail) {
      supportedFirstFactors.push({
        strategy: "email_code",
        safe_identifier: primaryEmail.email_address,
        email_address_id: primaryEmail.email_id,
      });
    }
  }

  return {
    object: "sign_in_attempt",
    id: signIn.id,
    status: signIn.status,
    supported_identifiers: ["email_address"],
    identifier,
    user_data: user
      ? {
          first_name: user.first_name,
          last_name: user.last_name,
          image_url: user.image_url ?? `https://img.clerk.com/preview?seed=${user.clerk_id}`,
          has_image: user.image_url !== null,
        }
      : null,
    supported_first_factors: supportedFirstFactors,
    supported_second_factors: user?.totp_enabled ? [{ strategy: "totp" }] : [],
    first_factor_verification: verificationJson(signIn.firstFactorVerification),
    second_factor_verification: verificationJson(signIn.secondFactorVerification),
    created_session_id: signIn.createdSessionId,
    abandon_at: signIn.abandonAt,
    timezone: null,
  };
}

function signUpJson(signUp: PendingSignUp): Record<string, unknown> {
  return {
    object: "sign_up_attempt",
    id: signUp.id,
    status: signUp.status,
    required_fields: ["email_address", "password"],
    optional_fields: ["first_name", "last_name"],
    missing_fields: [],
    unverified_fields: signUp.emailVerification?.status === "verified" ? [] : ["email_address"],
    verifications: {
      email_address: signUpVerificationJson(signUp.emailVerification),
      phone_number: null,
      web3_wallet: null,
      external_account: null,
    },
    username: null,
    email_address: signUp.emailAddress,
    phone_number: null,
    web3_wallet: null,
    external_account_strategy: null,
    external_account: null,
    first_name: signUp.firstName,
    last_name: signUp.lastName,
    password_enabled: true,
    unsafe_metadata: {},
    custom_action: false,
    external_id: null,
    created_session_id: signUp.createdSessionId,
    created_user_id: signUp.createdUserId,
    abandon_at: signUp.abandonAt,
    legal_accepted_at: null,
    locale: null,
    timezone: null,
  };
}

function activeAttempts(store: Store, clientId: string | null): FapiClientJsonInput {
  if (clientId === null) return { signIn: null, signUp: null };
  const signIn = activeSignIn(store, clientId);
  const signUp = activeSignUp(store, clientId);
  return {
    signIn: signIn && !isAbandoned(signIn) ? signInJson(store, signIn) : null,
    signUp: signUp && !isAbandoned(signUp) ? signUpJson(signUp) : null,
  };
}

async function respond(
  c: Context<AppEnv>,
  store: Store,
  baseUrl: string,
  clientId: string | null,
  response: unknown,
  input: FapiClientJsonInput = {},
): Promise<Response> {
  const attempts = activeAttempts(store, clientId);
  return c.json(
    await fapiResponse(response, store, baseUrl, clientId, { ...attempts, activeSessionId: input.activeSessionId }),
  );
}

function respondWithFailure(c: Context<AppEnv>, outcome: TransitionFailure): Response {
  return clerkError(c, outcome.status, outcome.code, outcome.message, outcome.longMessage);
}

function readPagination(c: Context<AppEnv>): { limit: number; offset: number } {
  const limit = Math.min(Math.max(Number.parseInt(c.req.query("limit") ?? "10", 10) || 10, 1), 500);
  const offset = Math.max(Number.parseInt(c.req.query("offset") ?? "0", 10) || 0, 0);
  return { limit, offset };
}

function readCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return null;
}

function devBrowserClientId(store: Store, token: string): string | undefined {
  return trackedMap<string>(store, DEV_BROWSERS_KEY).get(token);
}

/** Resolves the FAPI client behind a request from a dev-browser token, the `__client` cookie, or `Authorization`. */
function resolveRequestClientId(c: Context<AppEnv>, store: Store): string | null {
  const token =
    c.req.query("__dev_session") ??
    c.req.query("__clerk_db_jwt") ??
    c.req.query("_clerk_db_jwt") ??
    c.req.header("Clerk-Db-Jwt");
  if (token) return devBrowserClientId(store, token) ?? null;

  const cookieClientId = readCookie(c.req.header("Cookie"), CLIENT_COOKIE);
  const authorization = (c.req.header("Authorization") ?? "").trim();
  const headerClientId = CLIENT_ID_PATTERN.test(authorization) ? authorization : null;
  const candidate = cookieClientId ?? headerClientId;
  if (candidate === null || !isRegisteredClient(store, candidate)) return null;
  return candidate;
}

/** Resolves the caller's FAPI client, minting and announcing a new isolated one when the request carries none. */
function resolveOrCreateClientId(c: Context<AppEnv>, store: Store): string {
  const existing = resolveRequestClientId(c, store);
  if (existing !== null) return existing;

  const clientId = generateClerkId("client_");
  registerClient(store, clientId);
  c.header("Set-Cookie", `${CLIENT_COOKIE}=${clientId}; Path=/; HttpOnly`);
  c.header("Authorization", clientId);
  return clientId;
}

/** Registers the Clerk Frontend API routes that clerk-js talks to when no proxy is configured. */
export function fapiRoutes({ app, store, baseUrl }: RouteContext): void {
  const cs = getClerkStore(store);

  const ownedSession = (clientId: string | null, sessionId: string): ClerkSession | undefined => {
    if (clientId === null) return undefined;
    const session = cs.sessions.findOneBy("clerk_id", sessionId);
    return session?.client_id === clientId ? session : undefined;
  };

  /** Applies the organization a token endpoint asked for to the session, refusing organizations the user cannot use. */
  const selectSessionOrganization = (
    session: ClerkSession,
    user: ClerkUser,
    requested: string | undefined,
  ): TransitionFailure | null => {
    if (requested === undefined) return null;
    if (requested === "") {
      setSessionActiveOrganization(store, session.clerk_id, null);
      return null;
    }
    const selected = resolveOrgClaims(store, user.clerk_id, requested);
    if (!selected) {
      return failure(
        403,
        "organization_not_found_or_unauthorized",
        "not found or unauthorized",
        "Given organization not found, or you don't have permission to access the organization",
      );
    }
    setSessionActiveOrganization(store, session.clerk_id, selected.orgId ?? null);
    return null;
  };

  app.post("/v1/dev_browser", (c) => {
    const token = generateClerkId("db_");
    const clientId = generateClerkId("client_");
    trackedMap<string>(store, DEV_BROWSERS_KEY).set(token, clientId);
    registerClient(store, clientId);
    c.header("Clerk-Db-Jwt", token);
    c.header("Set-Cookie", `${CLIENT_COOKIE}=${clientId}; Path=/; HttpOnly`);
    return c.json({ id: token });
  });

  const environmentHandler = (c: Context<AppEnv>) => c.json(buildEnvironmentJson(baseUrl));
  app.get("/v1/environment", environmentHandler);
  app.post("/v1/environment", environmentHandler);
  app.patch("/v1/environment", environmentHandler);

  const clientEnvelope = async (c: Context<AppEnv>, clientId: string | null): Promise<Response> => {
    const attempts = activeAttempts(store, clientId);
    const client = await buildClientJson(store, baseUrl, clientId, attempts);
    return c.json({ response: client, client });
  };

  const readClientHandler = async (c: Context<AppEnv>) => clientEnvelope(c, resolveRequestClientId(c, store));
  app.get("/v1/client", readClientHandler);

  const endAllSessions = (clientId: string | null): void => {
    if (clientId === null) return;
    const now = nowUnix();
    for (const session of cs.sessions.all()) {
      if (session.client_id === clientId && isSessionActive(session)) {
        cs.sessions.update(session.id, { status: "ended", updated_at_unix: now });
      }
    }
  };

  const deleteClientHandler = async (c: Context<AppEnv>): Promise<Response> => {
    const clientId = resolveRequestClientId(c, store);
    endAllSessions(clientId);
    return respond(c, store, baseUrl, clientId, null);
  };

  const createClientHandler = async (c: Context<AppEnv>) => clientEnvelope(c, resolveOrCreateClientId(c, store));

  const writeClientHandler = async (c: Context<AppEnv>): Promise<Response> => {
    if ((await readTunnelledMethod(c)) === "DELETE") return deleteClientHandler(c);
    return createClientHandler(c);
  };

  app.post("/v1/client", writeClientHandler);
  app.put("/v1/client", writeClientHandler);

  app.post("/v1/client/sign_ins", async (c) => {
    const body = await readFapiBody(c);
    if (body.strategy !== undefined && !SIGN_IN_STRATEGIES.includes(body.strategy)) {
      return clerkError(c, 400, "strategy_for_user_invalid", INVALID_STRATEGY);
    }
    if (body.strategy === "password" && (!body.identifier || !body.password)) {
      return clerkError(c, 422, "form_param_missing", "identifier and password are required", MISSING_CREDENTIALS);
    }
    if (body.strategy === "email_code" && !body.identifier) {
      return clerkError(c, 422, "form_param_missing", "identifier is required", "identifier must be included.");
    }

    const clientId = resolveOrCreateClientId(c, store);
    let signIn = startSignIn(store, clientId);

    if (body.identifier) {
      const identified = transitionSignIn(store, signIn, { kind: "identify", identifier: body.identifier });
      if (!identified.ok) {
        abandonSignIn(store, signIn);
        return respondWithFailure(c, identified);
      }
      signIn = identified.value;
      if (body.strategy === "email_code") {
        const prepared = transitionSignIn(store, signIn, { kind: "prepare_first_factor", strategy: "email_code" });
        if (!prepared.ok) return respondWithFailure(c, prepared);
        signIn = prepared.value;
        if (body.code !== undefined) {
          const verified = transitionSignIn(store, signIn, {
            kind: "verify_first_factor",
            strategy: "email_code",
            credential: body.code,
          });
          if (!verified.ok) return respondWithFailure(c, verified);
          signIn = verified.value;
        }
      } else if (body.password !== undefined) {
        const verified = transitionSignIn(store, signIn, {
          kind: "verify_first_factor",
          strategy: "password",
          credential: body.password,
        });
        if (!verified.ok) return respondWithFailure(c, verified);
        signIn = verified.value;
      }
    }

    return respond(c, store, baseUrl, clientId, signInJson(store, signIn), {
      activeSessionId: signIn.createdSessionId,
    });
  });

  app.get("/v1/client/sign_ins/:signInId", async (c) => {
    const clientId = resolveRequestClientId(c, store);
    const found = requireSignIn(store, clientId, c.req.param("signInId"));
    if (!found.ok) return respondWithFailure(c, found);
    return respond(c, store, baseUrl, clientId, signInJson(store, found.value));
  });

  app.post("/v1/client/sign_ins/:signInId/prepare_first_factor", async (c) => {
    const body = await readFapiBody(c);
    const clientId = resolveRequestClientId(c, store);
    const found = requireSignIn(store, clientId, c.req.param("signInId"));
    if (!found.ok) return respondWithFailure(c, found);

    const prepared = transitionSignIn(store, found.value, {
      kind: "prepare_first_factor",
      strategy: body.strategy ?? "",
    });
    if (!prepared.ok) return respondWithFailure(c, prepared);
    return respond(c, store, baseUrl, clientId, signInJson(store, prepared.value));
  });

  app.post("/v1/client/sign_ins/:signInId/attempt_first_factor", async (c) => {
    const body = await readFapiBody(c);
    const clientId = resolveRequestClientId(c, store);
    const found = requireSignIn(store, clientId, c.req.param("signInId"));
    if (!found.ok) return respondWithFailure(c, found);

    const strategy = body.strategy ?? "password";
    const verified = transitionSignIn(store, found.value, {
      kind: "verify_first_factor",
      strategy,
      credential: strategy === "password" ? (body.password ?? "") : (body.code ?? ""),
    });
    if (!verified.ok) return respondWithFailure(c, verified);
    return respond(c, store, baseUrl, clientId, signInJson(store, verified.value), {
      activeSessionId: verified.value.createdSessionId,
    });
  });

  app.post("/v1/client/sign_ins/:signInId/attempt_second_factor", async (c) => {
    const body = await readFapiBody(c);
    const clientId = resolveRequestClientId(c, store);
    const found = requireSignIn(store, clientId, c.req.param("signInId"));
    if (!found.ok) return respondWithFailure(c, found);

    const verified = transitionSignIn(store, found.value, {
      kind: "verify_second_factor",
      strategy: body.strategy ?? "totp",
      credential: body.code ?? "",
    });
    if (!verified.ok) return respondWithFailure(c, verified);
    return respond(c, store, baseUrl, clientId, signInJson(store, verified.value), {
      activeSessionId: verified.value.createdSessionId,
    });
  });

  app.post("/v1/client/sign_ups", async (c) => {
    const body = await readFapiBody(c);
    const emailAddress = body.email_address ?? "";
    const password = body.password ?? "";

    if (!emailAddress) {
      return clerkError(c, 422, "form_param_missing", "email_address is missing", "email_address must be included.");
    }
    if (cs.emailAddresses.findOneBy("email_address", emailAddress)) {
      return clerkError(c, 422, "form_identifier_exists", IDENTIFIER_EXISTS);
    }
    if (!password) {
      return clerkError(c, 422, "form_param_missing", "password is missing", "password must be included.");
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      return clerkError(
        c,
        422,
        "form_password_length_too_short",
        `Passwords must be ${MIN_PASSWORD_LENGTH} characters or more.`,
      );
    }

    const clientId = resolveOrCreateClientId(c, store);
    const signUp = startSignUp(store, clientId, {
      emailAddress,
      password,
      firstName: body.first_name ?? null,
      lastName: body.last_name ?? null,
    });
    return respond(c, store, baseUrl, clientId, signUpJson(signUp));
  });

  app.get("/v1/client/sign_ups/:signUpId", async (c) => {
    const clientId = resolveRequestClientId(c, store);
    const found = requireSignUp(store, clientId, c.req.param("signUpId"));
    if (!found.ok) return respondWithFailure(c, found);
    return respond(c, store, baseUrl, clientId, signUpJson(found.value));
  });

  app.post("/v1/client/sign_ups/:signUpId/prepare_verification", async (c) => {
    const body = await readFapiBody(c);
    const clientId = resolveRequestClientId(c, store);
    const found = requireSignUp(store, clientId, c.req.param("signUpId"));
    if (!found.ok) return respondWithFailure(c, found);

    const prepared = transitionSignUp(store, found.value, {
      kind: "prepare_verification",
      strategy: body.strategy ?? "email_code",
    });
    if (!prepared.ok) return respondWithFailure(c, prepared);
    return respond(c, store, baseUrl, clientId, signUpJson(prepared.value));
  });

  app.post("/v1/client/sign_ups/:signUpId/attempt_verification", async (c) => {
    const body = await readFapiBody(c);
    const clientId = resolveRequestClientId(c, store);
    const found = requireSignUp(store, clientId, c.req.param("signUpId"));
    if (!found.ok) return respondWithFailure(c, found);
    if (body.strategy !== undefined && body.strategy !== "email_code") {
      return clerkError(c, 400, "strategy_for_user_invalid", INVALID_STRATEGY);
    }

    const verified = transitionSignUp(store, found.value, { kind: "verify_email", code: body.code ?? "" });
    if (!verified.ok) return respondWithFailure(c, verified);
    return respond(c, store, baseUrl, clientId, signUpJson(verified.value), {
      activeSessionId: verified.value.createdSessionId,
    });
  });

  app.get("/v1/client/sessions/:sessionId", async (c) => {
    const clientId = resolveRequestClientId(c, store);
    const session = ownedSession(clientId, c.req.param("sessionId"));
    if (!session) return clerkError(c, 404, "RESOURCE_NOT_FOUND", "Session not found");

    return respond(c, store, baseUrl, clientId, await buildSessionJson(store, baseUrl, session));
  });

  app.post("/v1/client/sessions/:sessionId/tokens", async (c) => {
    const body = await readFapiBody(c);
    const clientId = resolveRequestClientId(c, store);
    const session = ownedSession(clientId, c.req.param("sessionId"));
    if (!session) return clerkError(c, 404, "RESOURCE_NOT_FOUND", "Session not found");
    if (!isSessionActive(session)) return clerkError(c, 403, "resource_forbidden", "Access denied");

    const user = cs.users.findOneBy("clerk_id", session.user_id);
    if (!user) return clerkError(c, 404, "RESOURCE_NOT_FOUND", "User not found");

    const selection = selectSessionOrganization(session, user, body.organization_id);
    if (selection) return respondWithFailure(c, selection);

    const jwt = await createSessionToken(
      store,
      user,
      session.clerk_id,
      baseUrl,
      sessionOrgClaims(store, user, session),
    );
    cs.sessions.update(session.id, { last_active_at: nowUnix() });
    return c.json({ object: "token", jwt });
  });

  app.post("/v1/client/sessions/:sessionId/tokens/:templateName", async (c) => {
    const body = await readFapiBody(c);
    const clientId = resolveRequestClientId(c, store);
    const session = ownedSession(clientId, c.req.param("sessionId"));
    if (!session) return clerkError(c, 404, "RESOURCE_NOT_FOUND", "Session not found");
    if (!isSessionActive(session)) return clerkError(c, 403, "resource_forbidden", "Access denied");

    const user = cs.users.findOneBy("clerk_id", session.user_id);
    if (!user) return clerkError(c, 404, "RESOURCE_NOT_FOUND", "User not found");

    const selection = selectSessionOrganization(session, user, body.organization_id);
    if (selection) return respondWithFailure(c, selection);

    const jwt = await createSessionToken(
      store,
      user,
      session.clerk_id,
      baseUrl,
      sessionOrgClaims(store, user, session),
    );
    cs.sessions.update(session.id, { last_active_at: nowUnix() });
    return c.json({ object: "token", jwt });
  });

  app.post("/v1/client/sessions/:sessionId/touch", async (c) => {
    const body = await readFapiBody(c);
    const clientId = resolveRequestClientId(c, store);
    if (clientId === null) return clerkError(c, 404, "RESOURCE_NOT_FOUND", "Session not found");
    const session = ownedSession(clientId, c.req.param("sessionId"));
    if (!session) return clerkError(c, 404, "RESOURCE_NOT_FOUND", "Session not found");
    if (!isSessionActive(session)) return clerkError(c, 403, "resource_forbidden", "Access denied");

    const user = cs.users.findOneBy("clerk_id", session.user_id);
    if (body.active_organization_id !== undefined) {
      if (body.active_organization_id === "") {
        setSessionActiveOrganization(store, session.clerk_id, null);
      } else if (user) {
        const claims = resolveOrgClaims(store, user.clerk_id, body.active_organization_id);
        if (claims?.orgId) setSessionActiveOrganization(store, session.clerk_id, claims.orgId);
      }
    }

    cs.sessions.update(session.id, { last_active_at: nowUnix() });
    setActiveSession(store, clientId, session.clerk_id);
    const touched = cs.sessions.findOneBy("clerk_id", session.clerk_id)!;
    return respond(c, store, baseUrl, clientId, await buildSessionJson(store, baseUrl, touched), {
      activeSessionId: touched.clerk_id,
    });
  });

  app.post("/v1/client/sessions/:sessionId/end", async (c) => {
    const clientId = resolveRequestClientId(c, store);
    const session = ownedSession(clientId, c.req.param("sessionId"));
    if (!session) return clerkError(c, 404, "RESOURCE_NOT_FOUND", "Session not found");

    cs.sessions.update(session.id, { status: "ended", updated_at_unix: nowUnix() });
    const ended = cs.sessions.findOneBy("clerk_id", session.clerk_id)!;
    return respond(c, store, baseUrl, clientId, await buildSessionJson(store, baseUrl, ended));
  });

  const removeSession = async (c: Context<AppEnv>): Promise<Response> => {
    const clientId = resolveRequestClientId(c, store);
    const session = ownedSession(clientId, c.req.param("sessionId"));
    if (!session) return clerkError(c, 404, "RESOURCE_NOT_FOUND", "Session not found");

    cs.sessions.update(session.id, { status: "ended", updated_at_unix: nowUnix() });
    const removed = cs.sessions.findOneBy("clerk_id", session.clerk_id)!;
    const removedJson = await buildSessionJson(store, baseUrl, removed);
    cs.sessions.delete(removed.id);
    return respond(c, store, baseUrl, clientId, removedJson);
  };
  app.post("/v1/client/sessions/:sessionId/remove", removeSession);

  const removeSessionTunnelHandler = async (c: Context<AppEnv>): Promise<Response> => {
    if ((await readTunnelledMethod(c)) !== "DELETE") {
      return clerkError(
        c,
        400,
        "client_state_invalid",
        "Invalid action",
        "POST /v1/client/sessions/:sessionId only supports the _method=DELETE form.",
      );
    }
    return removeSession(c);
  };
  app.post("/v1/client/sessions/:sessionId", removeSessionTunnelHandler);
  app.delete("/v1/client/sessions/:sessionId", removeSession);

  const removeAllSessionsHandler = async (c: Context<AppEnv>): Promise<Response> => {
    if (c.req.method === "POST" && (await readTunnelledMethod(c)) !== "DELETE") {
      return clerkError(
        c,
        400,
        "client_state_invalid",
        "Invalid action",
        "POST /v1/client/sessions only supports the _method=DELETE form.",
      );
    }
    const clientId = resolveRequestClientId(c, store);
    endAllSessions(clientId);
    return respond(c, store, baseUrl, clientId, null);
  };
  app.post("/v1/client/sessions", removeAllSessionsHandler);
  app.delete("/v1/client/sessions", removeAllSessionsHandler);

  app.delete("/v1/client", deleteClientHandler);

  app.get("/v1/me/organization_memberships", async (c) => {
    const clientId = resolveRequestClientId(c, store);
    if (clientId === null) {
      return clerkError(
        c,
        401,
        "authentication_invalid",
        "Unauthenticated",
        "You need to sign in to access this resource.",
      );
    }

    const sessionId = c.req.query("_clerk_session_id");
    const session = sessionId ? ownedSession(clientId, sessionId) : undefined;
    if (!session || !isSessionActive(session)) {
      return clerkError(c, 404, "RESOURCE_NOT_FOUND", "Session not found");
    }

    const memberships = cs.memberships
      .findBy("user_id", session.user_id)
      .map((membership) => fapiMembershipJson(cs, membership))
      .filter((membership): membership is Record<string, unknown> => membership !== null);

    const { limit, offset } = readPagination(c);
    return respond(
      c,
      store,
      baseUrl,
      clientId,
      { data: memberships.slice(offset, offset + limit), total_count: memberships.length },
      { activeSessionId: session.clerk_id },
    );
  });
}

function abandonSignIn(store: Store, signIn: PendingSignIn): void {
  signIns(store).delete(signIn.id);
  const active = trackedMap<string>(store, ACTIVE_SIGN_IN_KEY);
  if (active.get(signIn.clientId) === signIn.id) active.delete(signIn.clientId);
}
