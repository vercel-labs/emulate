/**
 * The relying party side of a WebAuthn ceremony: challenge lifecycle, request validation,
 * credential persistence, and error mapping.
 *
 * @module
 */
import { createHash } from "node:crypto";
import type { Entity, Store } from "@emulators/core";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  type VerifiedAuthenticationResponse,
  type VerifiedRegistrationResponse,
} from "@simplewebauthn/server";

/** The failure categories a relying party can return. */
export type WebAuthnErrorCode =
  | "invalid_request"
  | "challenge_not_found"
  | "origin_not_allowed"
  | "rp_id_mismatch"
  | "credential_not_found"
  | "verification_failed";

const ERROR_STATUS: Record<WebAuthnErrorCode, 400 | 404> = {
  invalid_request: 400,
  challenge_not_found: 404,
  origin_not_allowed: 400,
  rp_id_mismatch: 400,
  credential_not_found: 404,
  verification_failed: 400,
};

/** A WebAuthn failure carrying the machine-readable code and HTTP status to return. */
export class WebAuthnError extends Error {
  readonly code: WebAuthnErrorCode;
  readonly status: 400 | 404;

  constructor(code: WebAuthnErrorCode, message: string) {
    super(message);
    this.name = "WebAuthnError";
    this.code = code;
    this.status = ERROR_STATUS[code];
  }
}

/** A registered credential as exposed by the emulator. */
export interface Passkey {
  id: string;
  username: string;
  transports: string[];
  device_type: "singleDevice" | "multiDevice";
  backed_up: boolean;
  sign_count: number;
  created_at: string;
  last_used_at: string | null;
}

/** Seed config accepted under the `webauthn` key. */
export interface WebAuthnSeedConfig {
  rp_id?: string;
  port?: number;
  baseUrl?: string;
}

interface ConfigRecord extends Entity {
  key: string;
  rp_id: string;
}

interface CredentialRecord extends Entity {
  credential_id: string;
  username: string;
  user_handle: string;
  public_key: string;
  rp_id: string;
  sign_count: number;
  transports: string[];
  device_type: "singleDevice" | "multiDevice";
  backed_up: boolean;
  last_used_at: string | null;
}

type CeremonyKind = "registration" | "authentication";
type CeremonyState = "pending" | "verifying" | "verified" | "rejected" | "expired";
type CeremonyEvent = "claim" | "pass" | "reject" | "expire";

interface Ceremony {
  challenge: string;
  kind: CeremonyKind;
  username: string | null;
  rpId: string;
  allowedCredentialIds: ReadonlySet<string> | null;
  state: CeremonyState;
  expires_at: number;
  createdGeneration: number;
  createdConfigVersion: number;
}

interface CeremonyBucket {
  generation: number;
  configVersion: number;
  ceremonies: Map<string, Ceremony>;
}

interface ParsedCredentialResponse {
  id: string;
  clientData: Record<string, unknown> & { type: string; challenge: string; origin: string };
  body: Record<string, unknown>;
  response: Record<string, unknown>;
}

type RegistrationInfo = Extract<VerifiedRegistrationResponse, { verified: true }>["registrationInfo"];
type AuthenticationInfo = VerifiedAuthenticationResponse["authenticationInfo"];

type FinishOutcome =
  | { kind: "registration"; failure: { code: WebAuthnErrorCode; message: string } }
  | { kind: "registration"; info: RegistrationInfo }
  | { kind: "authentication"; failure: { code: WebAuthnErrorCode; message: string } }
  | { kind: "authentication"; info: AuthenticationInfo };

const CONFIG_COLLECTION = "webauthn.config";
const CREDENTIAL_COLLECTION = "webauthn.credentials";
const DEFAULT_CONFIG_KEY = "default";
const CEREMONY_TTL_MS = 300_000;
const SUPPORTED_ALGORITHM_IDS = [-7, -257];
const SEED_KEYS = new Set(["rp_id", "port", "baseUrl"]);
const TERMINAL_STATES = new Set<CeremonyState>(["verified", "rejected", "expired"]);
const TRANSITIONS = {
  pending: { claim: "verifying", expire: "expired" },
  verifying: { pass: "verified", reject: "rejected", expire: "expired" },
} as const;
const IPV4_LITERAL = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const buckets = new WeakMap<Store, CeremonyBucket>();
const derivedStores = new WeakSet<Store>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function storeGeneration(store: Store): number {
  return store.generation;
}

function configCollection(store: Store) {
  return store.collection<ConfigRecord>(CONFIG_COLLECTION, ["key"]);
}

function credentialCollection(store: Store) {
  return store.collection<CredentialRecord>(CREDENTIAL_COLLECTION, ["credential_id", "username"]);
}

function userHandleFor(username: string): string {
  return createHash("sha256").update(username).digest("base64url");
}

type ByteArray = ReturnType<Uint8Array["slice"]>;

function userHandleBytes(username: string): ByteArray {
  return createHash("sha256").update(username).digest() as ByteArray;
}

function project(record: CredentialRecord): Passkey {
  return {
    id: record.credential_id,
    username: record.username,
    transports: record.transports,
    device_type: record.device_type,
    backed_up: record.backed_up,
    sign_count: record.sign_count,
    created_at: record.created_at,
    last_used_at: record.last_used_at,
  };
}

function invalidRequest(message: string): WebAuthnError {
  return new WebAuthnError("invalid_request", message);
}

function parseHttpUrl(value: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid ${label} "${value}" for the webauthn emulator.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid ${label} "${value}": use an http or https URL.`);
  }
  return parsed;
}

function readRpId(store: Store, baseUrl: string): string {
  const record = configCollection(store).findOneBy("key", DEFAULT_CONFIG_KEY);
  if (record) {
    return record.rp_id;
  }
  if (derivedStores.has(store)) {
    return "localhost";
  }
  return normalizeRpId(defaultRpId(baseUrl));
}

function normalizeRpId(value: string): string {
  if (value.length === 0 || /\s/.test(value)) {
    throw new Error(`Invalid relying party ID "${value}": use a domain name without whitespace.`);
  }
  const rpId = value.toLowerCase();
  if (
    rpId.startsWith(".") ||
    rpId.endsWith(".") ||
    rpId.includes("..") ||
    rpId.includes("/") ||
    rpId.includes(":") ||
    rpId.includes("[") ||
    rpId.includes("]") ||
    IPV4_LITERAL.test(rpId)
  ) {
    throw new Error(
      `Invalid relying party ID "${value}": use a domain name such as "example.com", not a URL, port, path, or IP address.`,
    );
  }
  if (rpId.length > 253 || !rpId.split(".").every((label) => DNS_LABEL.test(label))) {
    throw new Error(`Invalid relying party ID "${value}": use a valid domain name.`);
  }
  let canonical: string;
  try {
    canonical = new URL(`http://${rpId}`).hostname;
  } catch {
    throw new Error(`Invalid relying party ID "${value}": use a valid domain name.`);
  }
  if (canonical !== rpId || isIpLiteral(canonical)) {
    throw new Error(
      `Invalid relying party ID "${value}": use a domain name such as "example.com", not a URL, port, path, or IP address.`,
    );
  }
  return rpId;
}

function defaultRpId(baseUrl: string): string {
  return parseHttpUrl(baseUrl, "base URL").hostname;
}

function parseSeedConfig(config: unknown): { rpId?: string } {
  if (config === undefined) {
    return {};
  }
  if (!isPlainObject(config)) {
    throw new Error("The webauthn seed config must be an object.");
  }
  for (const key of Object.keys(config)) {
    if (!SEED_KEYS.has(key)) {
      throw new Error(`unknown key "${key}" in the webauthn seed config`);
    }
  }
  let rpId: string | undefined;
  if (config.rp_id !== undefined) {
    if (typeof config.rp_id !== "string") {
      throw new Error('The webauthn seed config key "rp_id" must be a string.');
    }
    rpId = config.rp_id;
  }
  if (
    config.port !== undefined &&
    (!Number.isInteger(config.port) || (config.port as number) < 1 || (config.port as number) > 65535)
  ) {
    throw new Error('The webauthn seed config key "port" must be an integer between 1 and 65535.');
  }
  if (config.baseUrl !== undefined) {
    if (typeof config.baseUrl !== "string" || config.baseUrl.trim().length === 0) {
      throw new Error('The webauthn seed config key "baseUrl" must be a non-empty string.');
    }
    parseHttpUrl(config.baseUrl, "base URL");
  }
  return { rpId };
}

/** Applies the relying party configuration, validating the optional seed block and deriving the host when it is omitted. */
export function setWebAuthnConfig(store: Store, baseUrl: string, config?: unknown): void {
  const parsed = parseSeedConfig(config);
  const bucket = getCeremonyBucket(store);
  bucket.ceremonies.clear();
  bucket.configVersion += 1;
  if (parsed.rpId === undefined && derivedStores.has(store)) {
    return;
  }
  const rpId = normalizeRpId(parsed.rpId ?? defaultRpId(baseUrl));
  const collection = configCollection(store);
  const existing = collection.findOneBy("key", DEFAULT_CONFIG_KEY);
  if (existing) {
    collection.update(existing.id, { rp_id: rpId });
    return;
  }
  collection.insert({ key: DEFAULT_CONFIG_KEY, rp_id: rpId });
}

function getCeremonyBucket(store: Store): CeremonyBucket {
  const generation = storeGeneration(store);
  const existing = buckets.get(store);
  if (!existing) {
    const bucket: CeremonyBucket = { generation, configVersion: 0, ceremonies: new Map() };
    buckets.set(store, bucket);
    return bucket;
  }
  if (existing.generation !== generation) {
    existing.ceremonies.clear();
    existing.generation = generation;
  }
  return existing;
}

function transition(ceremonies: Map<string, Ceremony>, ceremony: Ceremony, event: CeremonyEvent): void {
  const allowed = TRANSITIONS[ceremony.state as keyof typeof TRANSITIONS] as Record<string, CeremonyState> | undefined;
  const next = allowed?.[event];
  if (!next) {
    throw new WebAuthnError("challenge_not_found", "The challenge is not available for this ceremony.");
  }
  ceremony.state = next;
  if (TERMINAL_STATES.has(next)) {
    ceremonies.delete(ceremony.challenge);
  }
}

function pruneExpired(ceremonies: Map<string, Ceremony>, now: number): void {
  for (const ceremony of [...ceremonies.values()]) {
    if (ceremony.state === "pending" && now >= ceremony.expires_at) {
      transition(ceremonies, ceremony, "expire");
    }
  }
}

function isIpLiteral(hostname: string): boolean {
  return IPV4_LITERAL.test(hostname) || hostname.startsWith("[") || hostname.includes(":");
}

function isAllowedOrigin(origin: string, rpId: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.origin !== origin) {
    return false;
  }
  const hostname = parsed.hostname;
  const isSecure = parsed.protocol === "https:";
  const isLocalHttp = parsed.protocol === "http:" && (hostname === "localhost" || hostname.endsWith(".localhost"));
  if (!isSecure && !isLocalHttp) {
    return false;
  }
  if (isIpLiteral(hostname)) {
    return false;
  }
  return hostname === rpId || hostname.endsWith(`.${rpId}`);
}

function parseCredentialResponse(response: unknown): ParsedCredentialResponse {
  if (!isPlainObject(response)) {
    throw invalidRequest("The WebAuthn response must be an object.");
  }
  const id = response.id;
  if (typeof id !== "string" || id.length === 0) {
    throw invalidRequest("The WebAuthn response must include a non-empty credential id.");
  }
  const inner = response.response;
  if (!isPlainObject(inner)) {
    throw invalidRequest("The WebAuthn response must include a response object.");
  }
  const clientDataJSON = inner.clientDataJSON;
  if (typeof clientDataJSON !== "string" || clientDataJSON.length === 0) {
    throw invalidRequest("The WebAuthn response must include clientDataJSON.");
  }
  let clientData: unknown;
  try {
    clientData = JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf8"));
  } catch {
    throw invalidRequest("clientDataJSON is not valid JSON.");
  }
  if (
    !isPlainObject(clientData) ||
    typeof clientData.type !== "string" ||
    typeof clientData.challenge !== "string" ||
    typeof clientData.origin !== "string"
  ) {
    throw invalidRequest("clientDataJSON must include string type, challenge, and origin fields.");
  }
  return {
    id,
    clientData: clientData as ParsedCredentialResponse["clientData"],
    body: response,
    response: inner,
  };
}

function isErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

function verificationFailure(error: unknown): { code: WebAuthnErrorCode; message: string } {
  const message = error instanceof Error ? error.message : "Verification failed.";
  if (isErrorCode(error, "UNEXPECTED_RP_ID")) {
    return { code: "rp_id_mismatch", message };
  }
  if (isErrorCode(error, "UNEXPECTED_ORIGIN")) {
    return { code: "origin_not_allowed", message };
  }
  return { code: "verification_failed", message };
}

function counterAdvances(stored: number, next: number): boolean {
  return (stored === 0 && next === 0) || next > stored;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

function parseHostHeader(hostHeader: string): string | null {
  if (hostHeader.length === 0 || /[\s/?#@\\]/.test(hostHeader)) {
    return null;
  }
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Returns the relying party operations backed by the given store. */
export function relyingParty(store: Store, baseUrl: string, baseUrlDerived = false) {
  if (baseUrlDerived) {
    derivedStores.add(store);
  }
  const trustedBaseHost = baseUrlDerived ? null : parseHttpUrl(baseUrl, "base URL").hostname.toLowerCase();

  const isTrustedHost = (hostname: string): boolean => {
    if (isLoopbackHost(hostname) || (trustedBaseHost !== null && hostname === trustedBaseHost)) {
      return true;
    }
    try {
      const rpId = readRpId(store, baseUrl);
      return hostname === rpId || hostname.endsWith(`.${rpId}`);
    } catch {
      return false;
    }
  };

  const assertAllowedRequest = (request: Request): void => {
    let urlHost: string;
    try {
      urlHost = new URL(request.url).hostname.toLowerCase();
    } catch {
      throw new WebAuthnError("origin_not_allowed", "Request URL host is not allowed for this relying party.");
    }
    if (!isTrustedHost(urlHost)) {
      throw new WebAuthnError("origin_not_allowed", `Host "${urlHost}" is not allowed for this relying party.`);
    }
    const hostHeader = request.headers.get("host");
    if (hostHeader !== null) {
      const headerHost = parseHostHeader(hostHeader);
      if (headerHost === null || !isTrustedHost(headerHost)) {
        throw new WebAuthnError("origin_not_allowed", `Host "${hostHeader}" is not allowed for this relying party.`);
      }
    }
    const originHeader = request.headers.get("origin");
    if (originHeader !== null) {
      const rpId = readRpId(store, baseUrl);
      if (!isAllowedOrigin(originHeader, rpId)) {
        throw new WebAuthnError(
          "origin_not_allowed",
          `Origin "${originHeader}" is not allowed for relying party "${rpId}".`,
        );
      }
    }
  };

  const startRegistration = async (username: string): Promise<PublicKeyCredentialCreationOptionsJSON> => {
    if (typeof username !== "string" || username.trim().length === 0) {
      throw invalidRequest("username must be a non-empty string.");
    }
    const bucket = getCeremonyBucket(store);
    pruneExpired(bucket.ceremonies, Date.now());
    const createdGeneration = storeGeneration(store);
    const createdConfigVersion = bucket.configVersion;
    const rpId = readRpId(store, baseUrl);
    const existing = credentialCollection(store)
      .findBy("username", username)
      .filter((credential) => credential.rp_id === rpId);
    const options = await generateRegistrationOptions({
      rpName: "emulate",
      rpID: rpId,
      userName: username,
      userDisplayName: username,
      userID: userHandleBytes(username),
      attestationType: "none",
      supportedAlgorithmIDs: SUPPORTED_ALGORITHM_IDS,
      timeout: CEREMONY_TTL_MS,
      excludeCredentials: existing.map((credential) => ({ id: credential.credential_id })),
    });
    if (storeGeneration(store) !== createdGeneration || bucket.configVersion !== createdConfigVersion) {
      throw new WebAuthnError("challenge_not_found", "The store changed while the challenge was created.");
    }
    bucket.ceremonies.set(options.challenge, {
      challenge: options.challenge,
      kind: "registration",
      username,
      rpId,
      allowedCredentialIds: null,
      state: "pending",
      expires_at: Date.now() + CEREMONY_TTL_MS,
      createdGeneration,
      createdConfigVersion,
    });
    return options;
  };

  const startAuthentication = async (username?: string): Promise<PublicKeyCredentialRequestOptionsJSON> => {
    const bucket = getCeremonyBucket(store);
    pruneExpired(bucket.ceremonies, Date.now());
    const createdGeneration = storeGeneration(store);
    const createdConfigVersion = bucket.configVersion;
    const rpId = readRpId(store, baseUrl);
    let scoped: CredentialRecord[] | undefined;
    let ceremonyUsername: string | null = null;
    if (username !== undefined) {
      if (typeof username !== "string" || username.trim().length === 0) {
        throw invalidRequest("username must be a non-empty string.");
      }
      scoped = credentialCollection(store)
        .findBy("username", username)
        .filter((credential) => credential.rp_id === rpId);
      if (scoped.length === 0) {
        throw new WebAuthnError("credential_not_found", "No credentials are registered for this user.");
      }
      ceremonyUsername = username;
    }
    const options = await generateAuthenticationOptions({
      rpID: rpId,
      timeout: CEREMONY_TTL_MS,
      allowCredentials: scoped ? scoped.map((credential) => ({ id: credential.credential_id })) : [],
    });
    if (storeGeneration(store) !== createdGeneration || bucket.configVersion !== createdConfigVersion) {
      throw new WebAuthnError("challenge_not_found", "The store changed while the challenge was created.");
    }
    bucket.ceremonies.set(options.challenge, {
      challenge: options.challenge,
      kind: "authentication",
      username: ceremonyUsername,
      rpId,
      allowedCredentialIds: scoped ? new Set(scoped.map((credential) => credential.credential_id)) : null,
      state: "pending",
      expires_at: Date.now() + CEREMONY_TTL_MS,
      createdGeneration,
      createdConfigVersion,
    });
    return options;
  };

  const finish = async (expectedKind: CeremonyKind, response: unknown): Promise<Passkey> => {
    const parsed = parseCredentialResponse(response);
    const bucket = getCeremonyBucket(store);
    const ceremonies = bucket.ceremonies;
    pruneExpired(ceremonies, Date.now());
    const ceremony = ceremonies.get(parsed.clientData.challenge);
    if (
      !ceremony ||
      ceremony.kind !== expectedKind ||
      storeGeneration(store) !== ceremony.createdGeneration ||
      bucket.configVersion !== ceremony.createdConfigVersion
    ) {
      throw new WebAuthnError(
        "challenge_not_found",
        "The challenge is unknown, expired, or not valid for this ceremony.",
      );
    }
    transition(ceremonies, ceremony, "claim");
    const reject = (code: WebAuthnErrorCode, message: string): never => {
      transition(ceremonies, ceremony, "reject");
      throw new WebAuthnError(code, message);
    };

    if (parsed.clientData.crossOrigin === true || parsed.clientData.topOrigin !== undefined) {
      reject("origin_not_allowed", "Cross-origin WebAuthn responses are not allowed.");
    }
    if (!isAllowedOrigin(parsed.clientData.origin, ceremony.rpId)) {
      reject(
        "origin_not_allowed",
        `Origin "${parsed.clientData.origin}" is not allowed for relying party "${ceremony.rpId}".`,
      );
    }
    const transports = parsed.response.transports;
    if (transports !== undefined && !isStringArray(transports)) {
      reject("invalid_request", "The transports field must be an array of strings.");
    }
    const validTransports = isStringArray(transports) ? transports : undefined;

    let authenticationCredential: CredentialRecord | undefined;
    if (expectedKind === "authentication") {
      if (ceremony.allowedCredentialIds !== null && !ceremony.allowedCredentialIds.has(parsed.id)) {
        reject("credential_not_found", "The credential was not part of the issued allowCredentials list.");
      }
      const found = credentialCollection(store).findOneBy("credential_id", parsed.id);
      if (
        !found ||
        found.rp_id !== ceremony.rpId ||
        (ceremony.username !== null && found.username !== ceremony.username)
      ) {
        reject("credential_not_found", "No matching credential is registered.");
      }
      const credential = found as CredentialRecord;
      authenticationCredential = credential;
      const expectedUserHandle = credential.user_handle;
      const userHandle = parsed.response.userHandle;
      if (ceremony.username === null) {
        if (typeof userHandle !== "string" || userHandle.length === 0 || userHandle !== expectedUserHandle) {
          reject("verification_failed", "The user handle does not match the registered credential.");
        }
      } else if (userHandle !== undefined && userHandle !== null && userHandle !== expectedUserHandle) {
        reject("verification_failed", "The user handle does not match the registered credential.");
      }
    }

    let outcome: FinishOutcome;
    if (expectedKind === "registration") {
      try {
        const verification = await verifyRegistrationResponse({
          response: parsed.body as unknown as RegistrationResponseJSON,
          expectedChallenge: ceremony.challenge,
          expectedOrigin: parsed.clientData.origin,
          expectedRPID: ceremony.rpId,
          requireUserVerification: false,
          supportedAlgorithmIDs: SUPPORTED_ALGORITHM_IDS,
        });
        if (!verification.verified) {
          throw new Error("Registration verification failed.");
        }
        outcome = { kind: "registration", info: verification.registrationInfo };
      } catch (error) {
        outcome = { kind: "registration", failure: verificationFailure(error) };
      }
    } else {
      const credential = authenticationCredential as CredentialRecord;
      try {
        const verification = await verifyAuthenticationResponse({
          response: parsed.body as unknown as AuthenticationResponseJSON,
          expectedChallenge: ceremony.challenge,
          expectedOrigin: parsed.clientData.origin,
          expectedRPID: ceremony.rpId,
          requireUserVerification: false,
          credential: {
            id: credential.credential_id,
            publicKey: Buffer.from(credential.public_key, "base64url"),
            counter: credential.sign_count,
            transports: credential.transports,
          },
        });
        if (!verification.verified) {
          throw new Error("Authentication verification failed.");
        }
        outcome = { kind: "authentication", info: verification.authenticationInfo };
      } catch (error) {
        outcome = { kind: "authentication", failure: verificationFailure(error) };
      }
    }

    if (
      storeGeneration(store) !== ceremony.createdGeneration ||
      bucket.configVersion !== ceremony.createdConfigVersion ||
      ceremony.state !== "verifying" ||
      ceremonies.get(ceremony.challenge) !== ceremony
    ) {
      if (ceremonies.get(ceremony.challenge) === ceremony) {
        ceremonies.delete(ceremony.challenge);
      }
      throw new WebAuthnError("challenge_not_found", "The store changed while the response was verified.");
    }
    if (Date.now() >= ceremony.expires_at) {
      transition(ceremonies, ceremony, "expire");
      throw new WebAuthnError("challenge_not_found", "The challenge expired while the response was verified.");
    }

    const credentials = credentialCollection(store);
    if ("failure" in outcome) {
      transition(ceremonies, ceremony, "reject");
      throw new WebAuthnError(outcome.failure.code, outcome.failure.message);
    }

    if (outcome.kind === "registration") {
      const info = outcome.info;
      if (info.credential.id !== parsed.id) {
        transition(ceremonies, ceremony, "reject");
        throw new WebAuthnError("verification_failed", "The verified credential id does not match the response.");
      }
      if (credentials.findOneBy("credential_id", info.credential.id)) {
        transition(ceremonies, ceremony, "reject");
        throw new WebAuthnError("verification_failed", "This credential is already registered.");
      }
      const username = ceremony.username;
      if (username === null) {
        transition(ceremonies, ceremony, "reject");
        throw new WebAuthnError("verification_failed", "The registration has no username.");
      }
      const record = credentials.insert({
        credential_id: info.credential.id,
        username,
        user_handle: userHandleFor(username),
        public_key: Buffer.from(info.credential.publicKey).toString("base64url"),
        rp_id: ceremony.rpId,
        sign_count: info.credential.counter,
        transports: info.credential.transports ?? validTransports ?? [],
        device_type: info.credentialDeviceType,
        backed_up: info.credentialBackedUp,
        last_used_at: null,
      });
      transition(ceremonies, ceremony, "pass");
      return project(record);
    }

    const info = outcome.info;
    const authenticated = authenticationCredential as CredentialRecord;
    const latest = credentials.findOneBy("credential_id", parsed.id);
    if (
      !latest ||
      latest.id !== authenticated.id ||
      latest.public_key !== authenticated.public_key ||
      latest.username !== authenticated.username ||
      latest.rp_id !== ceremony.rpId
    ) {
      transition(ceremonies, ceremony, "reject");
      throw new WebAuthnError("credential_not_found", "The credential is no longer registered.");
    }
    if (!counterAdvances(latest.sign_count, info.newCounter)) {
      transition(ceremonies, ceremony, "reject");
      throw new WebAuthnError(
        "verification_failed",
        `Response counter value ${info.newCounter} was lower than expected ${latest.sign_count}.`,
      );
    }
    if (info.credentialDeviceType !== latest.device_type) {
      transition(ceremonies, ceremony, "reject");
      throw new WebAuthnError(
        "verification_failed",
        "Authenticator backup eligibility changed from registered device type.",
      );
    }
    const updated = credentials.update(latest.id, {
      sign_count: info.newCounter,
      backed_up: info.credentialBackedUp,
      last_used_at: new Date().toISOString(),
    });
    if (!updated) {
      transition(ceremonies, ceremony, "reject");
      throw new WebAuthnError("credential_not_found", "The credential is no longer registered.");
    }
    transition(ceremonies, ceremony, "pass");
    return project(updated);
  };

  return {
    startRegistration,
    finishRegistration: (response: unknown): Promise<Passkey> => finish("registration", response),
    startAuthentication,
    finishAuthentication: (response: unknown): Promise<Passkey> => finish("authentication", response),
    rpId: (): string => readRpId(store, baseUrl),
    credentials: (): Passkey[] => credentialCollection(store).all().map(project),
    remove: (credentialId: string): void => {
      const credentials = credentialCollection(store);
      const record = credentials.findOneBy("credential_id", credentialId);
      if (!record) {
        throw new WebAuthnError("credential_not_found", "No matching credential is registered.");
      }
      credentials.delete(record.id);
    },
    assertAllowedRequest,
  };
}
