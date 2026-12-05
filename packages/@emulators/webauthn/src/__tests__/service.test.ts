import { createHash } from "node:crypto";
import {
  createAdapterRuntime,
  createServer,
  Store,
  type Entity,
  type PersistenceAdapter,
  type StoreSnapshot,
} from "@emulators/core";
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createVirtualAuthenticator,
  seedFromConfig,
  webauthnPlugin,
  type Passkey,
  type WebAuthnSeedConfig,
} from "../index.js";
import { relyingParty } from "../relying-party.js";
import {
  buildAssertionVector,
  buildRegistrationVector,
  decodeClientData,
  readRegistrationAuthData,
  SECURITY_KEY_FLAGS,
  userHandleFor,
  verifyAssertionSignature,
  wrongKeySignature,
} from "./fixtures/simplewebauthn-v14-vectors.js";

const baseUrl = "http://localhost:4015";
const rpId = "localhost";

type App = ReturnType<typeof createServer>["app"];
type Server = ReturnType<typeof createServer>;

interface ErrorBody {
  error: { code: string; message: string };
}

interface StoredCredential extends Entity {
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

function createApp(config: WebAuthnSeedConfig = {}): Server {
  const server = createServer(webauthnPlugin, { baseUrl });
  seedFromConfig(server.store, baseUrl, { rp_id: rpId, ...config });
  return server;
}

function postAt(app: App, origin: string, path: string, body?: unknown): Promise<Response> {
  return app.request(`${origin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function post(app: App, path: string, body?: unknown): Promise<Response> {
  return postAt(app, baseUrl, path, body);
}

async function credentialsOf(app: App): Promise<Passkey[]> {
  const response = await app.request(`${baseUrl}/credentials`);
  expect(response.status).toBe(200);
  return ((await response.json()) as { credentials: Passkey[] }).credentials;
}

async function errorOf(response: Response): Promise<ErrorBody["error"]> {
  return ((await response.json()) as ErrorBody).error;
}

async function registrationOptions(app: App, username: unknown): Promise<PublicKeyCredentialCreationOptionsJSON> {
  const response = await post(app, "/register/options", { username });
  expect(response.status).toBe(200);
  return (await response.json()) as PublicKeyCredentialCreationOptionsJSON;
}

async function authenticationOptions(app: App, username?: string): Promise<PublicKeyCredentialRequestOptionsJSON> {
  const response = await post(app, "/authenticate/options", username === undefined ? {} : { username });
  expect(response.status).toBe(200);
  return (await response.json()) as PublicKeyCredentialRequestOptionsJSON;
}

async function register(
  app: App,
  authenticator: ReturnType<typeof createVirtualAuthenticator>,
  username: string,
): Promise<{ options: PublicKeyCredentialCreationOptionsJSON; response: unknown; passkey: Passkey }> {
  const options = await registrationOptions(app, username);
  const response = await authenticator.create(options);
  const verified = await post(app, "/register/verify", response);
  expect(verified.status).toBe(200);
  return { options, response, passkey: (await verified.json()) as Passkey };
}

async function assertionFor(
  app: App,
  authenticator: ReturnType<typeof createVirtualAuthenticator>,
  username?: string,
): Promise<{ options: PublicKeyCredentialRequestOptionsJSON; assertion: AuthenticationResponseJSON }> {
  const options = await authenticationOptions(app, username);
  const assertion = await authenticator.get(options);
  return { options, assertion };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("webauthn relying party", () => {
  it("registers a passkey, signs in at counter zero, lists it, and removes it", async () => {
    const { app } = createApp();
    const authenticator = createVirtualAuthenticator(baseUrl);
    const { passkey } = await register(app, authenticator, "alice");

    expect(passkey).toMatchObject({
      username: "alice",
      sign_count: 0,
      device_type: "multiDevice",
      backed_up: true,
      last_used_at: null,
    });
    expect(passkey).not.toHaveProperty("public_key");
    expect(passkey).not.toHaveProperty("user_handle");

    const scoped = await assertionFor(app, authenticator, "alice");
    const scopedResponse = await post(app, "/authenticate/verify", scoped.assertion);
    expect(scopedResponse.status).toBe(200);
    expect(((await scopedResponse.json()) as Passkey).sign_count).toBe(0);

    const discoverable = await assertionFor(app, authenticator);
    const discoverableResponse = await post(app, "/authenticate/verify", discoverable.assertion);
    expect(discoverableResponse.status).toBe(200);
    expect(((await discoverableResponse.json()) as Passkey).sign_count).toBe(0);

    const listed = await app.request(`${baseUrl}/credentials`);
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as { credentials: Passkey[] };
    expect(body.credentials).toHaveLength(1);
    expect(body.credentials[0].id).toBe(passkey.id);
    expect(JSON.stringify(body)).not.toContain("public_key");
    expect(JSON.stringify(body)).not.toContain("user_handle");

    const removed = await app.request(`${baseUrl}/credentials/${passkey.id}`, { method: "DELETE" });
    expect(removed.status).toBe(204);

    const missing = await post(app, "/authenticate/options", { username: "alice" });
    expect(missing.status).toBe(404);
    expect((await errorOf(missing)).code).toBe("credential_not_found");
  });

  it("tracks the signature counter and rejects an out-of-order assertion", async () => {
    const { app } = createApp();
    const username = "security-key";
    const registration = await registrationOptions(app, username);
    const vector = buildRegistrationVector({
      challenge: registration.challenge,
      rpId,
      origin: baseUrl,
      username,
      flags: SECURITY_KEY_FLAGS,
    });
    const registered = await post(app, "/register/verify", vector.response);
    expect(registered.status).toBe(200);
    expect(((await registered.json()) as Passkey).sign_count).toBe(0);

    const assertWithCounter = async (counter: number): Promise<Response> => {
      const options = await authenticationOptions(app, username);
      const assertion = buildAssertionVector({
        challenge: options.challenge,
        rpId,
        origin: baseUrl,
        username,
        keyPair: vector.keyPair,
        credentialId: vector.credentialId,
        counter,
        flags: SECURITY_KEY_FLAGS,
      });
      return post(app, "/authenticate/verify", assertion);
    };

    const first = await assertWithCounter(1);
    expect(first.status).toBe(200);
    expect(((await first.json()) as Passkey).sign_count).toBe(1);

    const second = await assertWithCounter(2);
    expect(second.status).toBe(200);
    expect(((await second.json()) as Passkey).sign_count).toBe(2);

    const stale = await assertWithCounter(1);
    expect(stale.status).toBe(400);
    expect((await errorOf(stale)).code).toBe("verification_failed");

    const listed = (await (await app.request(`${baseUrl}/credentials`)).json()) as { credentials: Passkey[] };
    expect(listed.credentials[0].sign_count).toBe(2);

    const third = await assertWithCounter(3);
    expect(third.status).toBe(200);
    expect(((await third.json()) as Passkey).sign_count).toBe(3);
  });

  it("accepts a response exactly once and leaves other ceremonies pending", async () => {
    const { app } = createApp();
    const authenticator = createVirtualAuthenticator(baseUrl);
    await register(app, authenticator, "alice");

    const { assertion } = await assertionFor(app, authenticator, "alice");
    const [first, second] = await Promise.all([
      post(app, "/authenticate/verify", assertion),
      post(app, "/authenticate/verify", assertion),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 404]);
    const failed = first.status === 404 ? first : second;
    expect((await errorOf(failed)).code).toBe("challenge_not_found");

    const replay = await post(app, "/authenticate/verify", assertion);
    expect(replay.status).toBe(404);
    expect((await errorOf(replay)).code).toBe("challenge_not_found");

    const options = await registrationOptions(app, "pending-user");
    const registrationResponse = await authenticator.create(options);
    const wrongRoute = await post(app, "/authenticate/verify", registrationResponse);
    expect(wrongRoute.status).toBe(404);
    expect((await errorOf(wrongRoute)).code).toBe("challenge_not_found");

    const correctRoute = await post(app, "/register/verify", registrationResponse);
    expect(correctRoute.status).toBe(200);
  });

  it("never issues an empty allowCredentials list for a scoped user", async () => {
    const { app } = createApp();

    const emptyBody = await post(app, "/authenticate/options");
    expect(emptyBody.status).toBe(200);
    expect(((await emptyBody.json()) as PublicKeyCredentialRequestOptionsJSON).allowCredentials).toEqual([]);

    const invalidAuth = await post(app, "/authenticate/options", { username: "" });
    expect(invalidAuth.status).toBe(400);
    expect((await errorOf(invalidAuth)).code).toBe("invalid_request");

    const invalidRegistration = await post(app, "/register/options", {});
    expect(invalidRegistration.status).toBe(400);
    expect((await errorOf(invalidRegistration)).code).toBe("invalid_request");

    const response = await post(app, "/authenticate/options", { username: "nobody" });
    expect(response.status).toBe(404);
    expect((await errorOf(response)).code).toBe("credential_not_found");
  });

  it("discards pending and in-flight challenges when the store resets", async () => {
    const server = createApp();
    const { app, store } = server;
    const authenticator = createVirtualAuthenticator(baseUrl);
    await register(app, authenticator, "alice");

    const pending = await assertionFor(app, authenticator, "alice");
    store.reset();
    const writesAfterReset = store.writes;
    const rejected = await post(app, "/authenticate/verify", pending.assertion);
    expect(rejected.status).toBe(404);
    expect((await errorOf(rejected)).code).toBe("challenge_not_found");
    expect(store.writes).toBe(writesAfterReset);

    seedFromConfig(store, baseUrl, { rp_id: rpId });
    await register(app, authenticator, "alice");
    const inFlight = await assertionFor(app, authenticator, "alice");
    const rp = relyingParty(store, baseUrl);
    const verifying = rp.finishAuthentication(inFlight.assertion);
    store.reset();
    const writesAfterSecondReset = store.writes;
    await expect(verifying).rejects.toMatchObject({ code: "challenge_not_found", status: 404 });
    expect(store.writes).toBe(writesAfterSecondReset);
  });

  it("discards pending and in-flight challenges when the store restores", async () => {
    const { app, store } = createApp();
    const authenticator = createVirtualAuthenticator(baseUrl);
    await register(app, authenticator, "alice");
    const snapshot = JSON.parse(JSON.stringify(store.snapshot())) as StoreSnapshot;

    const pending = await assertionFor(app, authenticator, "alice");
    store.restore(snapshot);
    const writesAfterRestore = store.writes;
    const rejected = await post(app, "/authenticate/verify", pending.assertion);
    expect(rejected.status).toBe(404);
    expect((await errorOf(rejected)).code).toBe("challenge_not_found");
    expect(store.writes).toBe(writesAfterRestore);

    const inFlight = await assertionFor(app, authenticator, "alice");
    const rp = relyingParty(store, baseUrl);
    const verifying = rp.finishAuthentication(inFlight.assertion);
    store.restore(snapshot);
    const writesAfterSecondRestore = store.writes;
    await expect(verifying).rejects.toMatchObject({ code: "challenge_not_found", status: 404 });
    expect(store.writes).toBe(writesAfterSecondRestore);
  });

  it("does not revive a consumed challenge when a pre-verify snapshot is restored", async () => {
    const { app, store } = createApp();
    const authenticator = createVirtualAuthenticator(baseUrl);
    await register(app, authenticator, "alice");
    const { assertion } = await assertionFor(app, authenticator, "alice");
    const snapshot = JSON.parse(JSON.stringify(store.snapshot())) as StoreSnapshot;

    const first = await post(app, "/authenticate/verify", assertion);
    expect(first.status).toBe(200);

    store.restore(snapshot);
    const replay = await post(app, "/authenticate/verify", assertion);
    expect(replay.status).toBe(404);
    expect((await errorOf(replay)).code).toBe("challenge_not_found");

    const fresh = await assertionFor(app, authenticator, "alice");
    const freshResponse = await post(app, "/authenticate/verify", fresh.assertion);
    expect(freshResponse.status).toBe(200);
  });

  it("accepts localhost subdomains and rejects foreign or cross-origin responses", async () => {
    const { app } = createApp({ rp_id: "localhost" });

    for (const origin of ["http://localhost:3000", "http://app.localhost:3000"]) {
      const username = `allowed-${new URL(origin).hostname}`;
      const options = await registrationOptions(app, username);
      const vector = buildRegistrationVector({ challenge: options.challenge, rpId, origin, username });
      const registered = await post(app, "/register/verify", vector.response);
      expect(registered.status).toBe(200);
    }

    const rejected: Array<{ origin: string; crossOrigin?: boolean; topOrigin?: string }> = [
      { origin: "https://evil.example" },
      { origin: "http://evillocalhost:3000" },
      { origin: "http://127.0.0.1:4015" },
      { origin: baseUrl, crossOrigin: true },
      { origin: baseUrl, crossOrigin: true, topOrigin: baseUrl },
    ];
    for (const [index, item] of rejected.entries()) {
      const username = `rejected-${index}`;
      const options = await registrationOptions(app, username);
      const vector = buildRegistrationVector({
        challenge: options.challenge,
        rpId,
        origin: item.origin,
        username,
        crossOrigin: item.crossOrigin,
        topOrigin: item.topOrigin,
      });
      const response = await post(app, "/register/verify", vector.response);
      expect(response.status).toBe(400);
      expect((await errorOf(response)).code).toBe("origin_not_allowed");
    }
  });

  it("checks ownership, non-resident keys, duplicate credentials, and expiry", async () => {
    const { app } = createApp();
    const authenticator = createVirtualAuthenticator(baseUrl);
    const alice = await register(app, authenticator, "alice");

    const edited = await assertionFor(app, authenticator, "alice");
    edited.assertion.response.userHandle = Buffer.from("mallory").toString("base64url");
    const editedResponse = await post(app, "/authenticate/verify", edited.assertion);
    expect(editedResponse.status).toBe(400);
    expect((await errorOf(editedResponse)).code).toBe("verification_failed");

    const omitted = await assertionFor(app, authenticator, "alice");
    delete omitted.assertion.response.userHandle;
    const omittedResponse = await post(app, "/authenticate/verify", omitted.assertion);
    expect(omittedResponse.status).toBe(200);

    const nulled = await assertionFor(app, authenticator, "alice");
    nulled.assertion.response.userHandle = null as unknown as string;
    const nulledResponse = await post(app, "/authenticate/verify", nulled.assertion);
    expect(nulledResponse.status).toBe(200);

    const blank = await assertionFor(app, authenticator, "alice");
    blank.assertion.response.userHandle = "" as unknown as string;
    const blankResponse = await post(app, "/authenticate/verify", blank.assertion);
    expect(blankResponse.status).toBe(400);
    expect((await errorOf(blankResponse)).code).toBe("verification_failed");

    const discoverable = await assertionFor(app, authenticator);
    delete discoverable.assertion.response.userHandle;
    const discoverableResponse = await post(app, "/authenticate/verify", discoverable.assertion);
    expect(discoverableResponse.status).toBe(400);
    expect((await errorOf(discoverableResponse)).code).toBe("verification_failed");

    const bobOptions = await registrationOptions(app, "bob");
    const bobVector = buildRegistrationVector({
      challenge: bobOptions.challenge,
      rpId,
      origin: baseUrl,
      username: "bob",
    });
    const bobRegistered = await post(app, "/register/verify", bobVector.response);
    expect(bobRegistered.status).toBe(200);

    const aliceOptions = await authenticationOptions(app, "alice");
    const wrongOwner = buildAssertionVector({
      challenge: aliceOptions.challenge,
      rpId,
      origin: baseUrl,
      username: "bob",
      keyPair: bobVector.keyPair,
      credentialId: bobVector.credentialId,
    });
    const wrongOwnerResponse = await post(app, "/authenticate/verify", wrongOwner);
    expect(wrongOwnerResponse.status).toBe(404);
    expect((await errorOf(wrongOwnerResponse)).code).toBe("credential_not_found");

    const duplicateOptions = await registrationOptions(app, "alice-again");
    const duplicate = buildRegistrationVector({
      challenge: duplicateOptions.challenge,
      rpId,
      origin: baseUrl,
      username: "alice-again",
      credentialId: Buffer.from(alice.passkey.id, "base64url"),
    });
    const duplicateResponse = await post(app, "/register/verify", duplicate.response);
    expect(duplicateResponse.status).toBe(400);
    expect((await errorOf(duplicateResponse)).code).toBe("verification_failed");

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const expiring = await registrationOptions(app, "expiring-user");
    vi.setSystemTime(new Date(Date.now() + 300_001));
    const expired = buildRegistrationVector({
      challenge: expiring.challenge,
      rpId,
      origin: baseUrl,
      username: "expiring-user",
    });
    const expiredResponse = await post(app, "/register/verify", expired.response);
    expect(expiredResponse.status).toBe(404);
    expect((await errorOf(expiredResponse)).code).toBe("challenge_not_found");

    const fresh = await registrationOptions(app, "fresh-user");
    const freshVector = buildRegistrationVector({
      challenge: fresh.challenge,
      rpId,
      origin: baseUrl,
      username: "fresh-user",
    });
    const freshResponse = await post(app, "/register/verify", freshVector.response);
    expect(freshResponse.status).toBe(200);

    const afterPrune = await post(app, "/register/verify", expired.response);
    expect(afterPrune.status).toBe(404);
    expect((await errorOf(afterPrune)).code).toBe("challenge_not_found");
  });

  it("validates seed config and keeps credentials across snapshot restores", async () => {
    expect(() => seedFromConfig(new Store(), baseUrl, { rp_id: "127.0.0.1" })).toThrow(/domain name/i);
    expect(() => seedFromConfig(new Store(), baseUrl, { rp_id: "http://localhost" })).toThrow(/domain name/i);
    expect(() => seedFromConfig(new Store(), baseUrl, { unexpected: true } as unknown as WebAuthnSeedConfig)).toThrow(
      /unexpected/,
    );
    expect(() => seedFromConfig(new Store(), baseUrl, { rp_id: "" })).toThrow(/domain name/i);
    for (const rp_id of ["127.1", "2130706433", "0x7f000001"]) {
      expect(() => seedFromConfig(new Store(), baseUrl, { rp_id })).toThrow(/domain name/i);
    }
    expect(() => seedFromConfig(new Store(), baseUrl, { baseUrl: "ftp://localhost" })).toThrow(/http/i);

    const { app, store } = createApp();
    const authenticator = createVirtualAuthenticator(baseUrl);
    const { passkey } = await register(app, authenticator, "alice");
    const snapshot = JSON.parse(JSON.stringify(store.snapshot())) as StoreSnapshot;
    store.restore(snapshot);

    const { assertion } = await assertionFor(app, authenticator, "alice");
    const response = await post(app, "/authenticate/verify", assertion);
    expect(response.status).toBe(200);

    const record = snapshot.collections["webauthn.credentials"].items[0] as unknown as Record<string, unknown>;
    expect(record.public_key).toBeTypeOf("string");
    expect(record).not.toHaveProperty("private_key");
    expect(JSON.stringify(snapshot)).not.toContain("privateKey");
    expect(JSON.stringify(passkey)).not.toContain("public_key");
    expect(JSON.stringify(passkey)).not.toContain("user_handle");

    const invalidJson = await app.request(`${baseUrl}/register/options`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    expect(invalidJson.status).toBe(400);
    expect((await errorOf(invalidJson)).code).toBe("invalid_request");

    const missing = await app.request(`${baseUrl}/missing`);
    expect(missing.status).toBe(404);
    expect((await errorOf(missing)).code).toBe("not_found");
  });

  it("verifies independent registration and assertion vectors with raw crypto and CBOR", async () => {
    const { app } = createApp();
    const username = "vector-user";
    const options = await registrationOptions(app, username);
    const registration = buildRegistrationVector({
      challenge: options.challenge,
      rpId,
      origin: baseUrl,
      username,
    });

    const decoded = readRegistrationAuthData(registration.response);
    expect(decoded.fmt).toBe("none");
    expect(decoded.rpIdHash.equals(createHash("sha256").update(rpId).digest())).toBe(true);
    expect(decoded.flags & 0x40).toBe(0x40);
    expect(decoded.signCount).toBe(0);
    expect(decoded.credentialId).toBe(registration.credentialId);
    expect(decoded.coseKey.get(1)).toBe(2);
    expect(decoded.coseKey.get(3)).toBe(-7);
    expect(Buffer.from(decoded.coseKey.get(-2) as Uint8Array).toString("base64url")).toBe(registration.keyPair.x);
    expect(Buffer.from(decoded.coseKey.get(-3) as Uint8Array).toString("base64url")).toBe(registration.keyPair.y);

    const registered = await post(app, "/register/verify", registration.response);
    expect(registered.status).toBe(200);

    const assertionOptions = await authenticationOptions(app, username);
    const assertion = buildAssertionVector({
      challenge: assertionOptions.challenge,
      rpId,
      origin: baseUrl,
      username,
      keyPair: registration.keyPair,
      credentialId: registration.credentialId,
    });
    expect(decodeClientData(assertion)).toMatchObject({
      type: "webauthn.get",
      challenge: assertionOptions.challenge,
      origin: baseUrl,
    });
    expect(verifyAssertionSignature(assertion, registration.keyPair.publicKeyDer)).toBe(true);
    const verified = await post(app, "/authenticate/verify", assertion);
    expect(verified.status).toBe(200);

    const beforeWrongKey = await credentialsOf(app);
    const wrongKeyOptions = await authenticationOptions(app, username);
    const validAssertion = buildAssertionVector({
      challenge: wrongKeyOptions.challenge,
      rpId,
      origin: baseUrl,
      username,
      keyPair: registration.keyPair,
      credentialId: registration.credentialId,
    });
    const wrongKey = wrongKeySignature(validAssertion);
    expect(verifyAssertionSignature(wrongKey, registration.keyPair.publicKeyDer)).toBe(false);
    const wrongKeyResponse = await post(app, "/authenticate/verify", wrongKey);
    expect(wrongKeyResponse.status).toBe(400);
    expect((await errorOf(wrongKeyResponse)).code).toBe("verification_failed");
    expect(await credentialsOf(app)).toEqual(beforeWrongKey);

    const wrongRpOptions = await authenticationOptions(app, username);
    const wrongRp = buildAssertionVector({
      challenge: wrongRpOptions.challenge,
      rpId: "evil.example",
      origin: baseUrl,
      username,
      keyPair: registration.keyPair,
      credentialId: registration.credentialId,
    });
    expect(verifyAssertionSignature(wrongRp, registration.keyPair.publicKeyDer)).toBe(true);
    const wrongRpResponse = await post(app, "/authenticate/verify", wrongRp);
    expect(wrongRpResponse.status).toBe(400);
    expect((await errorOf(wrongRpResponse)).code).toBe("rp_id_mismatch");

    const wrongOriginOptions = await authenticationOptions(app, username);
    const wrongOrigin = buildAssertionVector({
      challenge: wrongOriginOptions.challenge,
      rpId,
      origin: "https://evil.example",
      username,
      keyPair: registration.keyPair,
      credentialId: registration.credentialId,
    });
    const wrongOriginResponse = await post(app, "/authenticate/verify", wrongOrigin);
    expect(wrongOriginResponse.status).toBe(400);
    expect((await errorOf(wrongOriginResponse)).code).toBe("origin_not_allowed");

    const wrongRpRegistrationOptions = await registrationOptions(app, "vector-wrong-rp");
    const wrongRpRegistration = buildRegistrationVector({
      challenge: wrongRpRegistrationOptions.challenge,
      rpId: "evil.example",
      origin: baseUrl,
      username: "vector-wrong-rp",
    });
    const wrongRpRegistrationResponse = await post(app, "/register/verify", wrongRpRegistration.response);
    expect(wrongRpRegistrationResponse.status).toBe(400);
    expect((await errorOf(wrongRpRegistrationResponse)).code).toBe("rp_id_mismatch");

    const wrongOriginRegistrationOptions = await registrationOptions(app, "vector-wrong-origin");
    const wrongOriginRegistration = buildRegistrationVector({
      challenge: wrongOriginRegistrationOptions.challenge,
      rpId,
      origin: "https://evil.example",
      username: "vector-wrong-origin",
    });
    const wrongOriginRegistrationResponse = await post(app, "/register/verify", wrongOriginRegistration.response);
    expect(wrongOriginRegistrationResponse.status).toBe(400);
    expect((await errorOf(wrongOriginRegistrationResponse)).code).toBe("origin_not_allowed");
  });

  it("expires a verifying ceremony without mutating credentials while other requests run", async () => {
    const { app, store } = createApp();
    const authenticator = createVirtualAuthenticator(baseUrl, "security-key");
    await register(app, authenticator, "alice");
    const before = await credentialsOf(app);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const { assertion } = await assertionFor(app, authenticator, "alice");
    const rp = relyingParty(store, baseUrl);
    const verifying = rp.finishAuthentication(assertion).catch((error: unknown) => error);
    vi.setSystemTime(new Date(Date.now() + 300_001));
    const unrelated = await post(app, "/register/options", { username: "unrelated" });
    expect(unrelated.status).toBe(200);
    expect(await verifying).toMatchObject({ code: "challenge_not_found", status: 404 });
    expect(await credentialsOf(app)).toEqual(before);
  });

  it("rejects an in-flight assertion for a deleted and re-registered credential", async () => {
    const { app, store } = createApp();
    const username = "alice";
    const options = await registrationOptions(app, username);
    const original = buildRegistrationVector({ challenge: options.challenge, rpId, origin: baseUrl, username });
    const registered = await post(app, "/register/verify", original.response);
    expect(registered.status).toBe(200);
    const passkey = (await registered.json()) as Passkey;

    const authOptions = await authenticationOptions(app, username);
    const assertion = buildAssertionVector({
      challenge: authOptions.challenge,
      rpId,
      origin: baseUrl,
      username,
      keyPair: original.keyPair,
      credentialId: original.credentialId,
    });
    const rp = relyingParty(store, baseUrl);
    const verifying = rp.finishAuthentication(assertion).catch((error: unknown) => error);
    rp.remove(passkey.id);
    const replacement = buildRegistrationVector({
      challenge: "replacement",
      rpId,
      origin: baseUrl,
      username,
      credentialId: Buffer.from(original.credentialId, "base64url"),
    });
    store.collection<StoredCredential>("webauthn.credentials", ["credential_id", "username"]).insert({
      credential_id: original.credentialId,
      username,
      user_handle: userHandleFor(username),
      public_key: replacement.keyPair.publicKeyDer,
      rp_id: rpId,
      sign_count: 0,
      transports: ["internal"],
      device_type: "multiDevice",
      backed_up: true,
      last_used_at: null,
    });

    expect(await verifying).toMatchObject({ code: "credential_not_found", status: 404 });
    expect(await credentialsOf(app)).toEqual([
      expect.objectContaining({ id: original.credentialId, sign_count: 0, backed_up: true, last_used_at: null }),
    ]);
  });

  it("invalidates pending and in-flight ceremonies and isolates credentials when the rp_id changes", async () => {
    const { app, store } = createApp();
    const authenticator = createVirtualAuthenticator(baseUrl);
    const alice = await register(app, authenticator, "alice");

    const pendingOptions = await registrationOptions(app, "bob");
    const pending = buildRegistrationVector({
      challenge: pendingOptions.challenge,
      rpId,
      origin: baseUrl,
      username: "bob",
    });
    seedFromConfig(store, baseUrl, { rp_id: "example.com" });

    const stale = await post(app, "/register/verify", pending.response);
    expect(stale.status).toBe(404);
    expect((await errorOf(stale)).code).toBe("challenge_not_found");

    const scoped = await post(app, "/authenticate/options", { username: "alice" });
    expect(scoped.status).toBe(404);
    expect((await errorOf(scoped)).code).toBe("credential_not_found");

    const newOptions = await registrationOptions(app, "alice");
    expect(newOptions.rp.id).toBe("example.com");
    expect(newOptions.excludeCredentials ?? []).toHaveLength(0);
    const created = buildRegistrationVector({
      challenge: newOptions.challenge,
      rpId: "example.com",
      origin: "https://example.com",
      username: "alice",
    });
    expect((await post(app, "/register/verify", created.response)).status).toBe(200);

    const listing = await credentialsOf(app);
    expect(listing.map((item) => item.id)).toEqual(expect.arrayContaining([alice.passkey.id, created.credentialId]));

    const newScoped = await authenticationOptions(app, "alice");
    expect(newScoped.allowCredentials?.map((item) => item.id)).toEqual([created.credentialId]);

    const inFlightOptions = await authenticationOptions(app, "alice");
    const inFlight = buildAssertionVector({
      challenge: inFlightOptions.challenge,
      rpId: "example.com",
      origin: "https://example.com",
      username: "alice",
      keyPair: created.keyPair,
      credentialId: created.credentialId,
    });
    const before = await credentialsOf(app);
    const rp = relyingParty(store, baseUrl);
    const verifying = rp.finishAuthentication(inFlight).catch((error: unknown) => error);
    seedFromConfig(store, baseUrl, { rp_id: "localhost" });
    expect(await verifying).toMatchObject({ code: "challenge_not_found", status: 404 });
    expect(await credentialsOf(app)).toEqual(before);
  });

  it("derives the relying party lazily and accepts an explicit rp_id over an IP base URL", async () => {
    const ipBase = "http://127.0.0.1:4015";
    const server = createServer(webauthnPlugin, { baseUrl: ipBase });
    expect(() => seedFromConfig(server.store, ipBase, { rp_id: "localhost" })).not.toThrow();
    const seeded = await postAt(server.app, ipBase, "/register/options", { username: "alice" });
    expect(seeded.status).toBe(200);
    expect(((await seeded.json()) as PublicKeyCredentialCreationOptionsJSON).rp.id).toBe("localhost");

    const { app, store } = createApp();
    store.reset();
    const afterReset = await post(app, "/register/options", { username: "after-reset" });
    expect(afterReset.status).toBe(200);
    expect(((await afterReset.json()) as PublicKeyCredentialCreationOptionsJSON).rp.id).toBe(rpId);

    store.restore(store.snapshot());
    const afterRestore = await post(app, "/register/options", { username: "after-restore" });
    expect(afterRestore.status).toBe(200);
    expect(((await afterRestore.json()) as PublicKeyCredentialCreationOptionsJSON).rp.id).toBe(rpId);
  });

  it("rejects a scoped assertion for a credential registered after the options", async () => {
    const { app } = createApp();
    const username = "alice";
    const firstOptions = await registrationOptions(app, username);
    const first = buildRegistrationVector({ challenge: firstOptions.challenge, rpId, origin: baseUrl, username });
    expect((await post(app, "/register/verify", first.response)).status).toBe(200);

    const scoped = await authenticationOptions(app, username);
    expect(scoped.allowCredentials?.map((item) => item.id)).toEqual([first.credentialId]);

    const secondOptions = await registrationOptions(app, username);
    expect((secondOptions.excludeCredentials ?? []).map((item) => item.id)).toContain(first.credentialId);
    const second = buildRegistrationVector({ challenge: secondOptions.challenge, rpId, origin: baseUrl, username });
    expect((await post(app, "/register/verify", second.response)).status).toBe(200);

    const late = buildAssertionVector({
      challenge: scoped.challenge,
      rpId,
      origin: baseUrl,
      username,
      keyPair: second.keyPair,
      credentialId: second.credentialId,
    });
    const rejected = await post(app, "/authenticate/verify", late);
    expect(rejected.status).toBe(404);
    expect((await errorOf(rejected)).code).toBe("credential_not_found");

    const controlOptions = await authenticationOptions(app, username);
    const control = buildAssertionVector({
      challenge: controlOptions.challenge,
      rpId,
      origin: baseUrl,
      username,
      keyPair: second.keyPair,
      credentialId: second.credentialId,
    });
    expect((await post(app, "/authenticate/verify", control)).status).toBe(200);
  });

  it("rejects an assertion whose device type differs from the registration", async () => {
    const { app } = createApp();
    const username = "alice";
    const options = await registrationOptions(app, username);
    const registration = buildRegistrationVector({ challenge: options.challenge, rpId, origin: baseUrl, username });
    expect((await post(app, "/register/verify", registration.response)).status).toBe(200);
    const before = await credentialsOf(app);

    const authOptions = await authenticationOptions(app, username);
    const assertion = buildAssertionVector({
      challenge: authOptions.challenge,
      rpId,
      origin: baseUrl,
      username,
      keyPair: registration.keyPair,
      credentialId: registration.credentialId,
      flags: SECURITY_KEY_FLAGS,
    });
    const response = await post(app, "/authenticate/verify", assertion);
    expect(response.status).toBe(400);
    expect((await errorOf(response)).code).toBe("verification_failed");
    expect(await credentialsOf(app)).toEqual(before);
  });

  it("rejects malformed transports on registration", async () => {
    const { app } = createApp();
    for (const [index, transports] of ["usb", [123]].entries()) {
      const username = `transport-${index}`;
      const options = await registrationOptions(app, username);
      const vector = buildRegistrationVector({ challenge: options.challenge, rpId, origin: baseUrl, username });
      const malformed = {
        ...vector.response,
        response: { ...vector.response.response, transports },
      } as unknown as typeof vector.response;
      const response = await post(app, "/register/verify", malformed);
      expect(response.status).toBe(400);
      expect((await errorOf(response)).code).toBe("invalid_request");
    }
  });

  it("enforces the relying party origin policy on credential routes", async () => {
    const { app } = createApp();
    const authenticator = createVirtualAuthenticator(baseUrl);
    const { passkey } = await register(app, authenticator, "alice");

    const foreignGet = await app.request(`${baseUrl}/credentials`, {
      headers: { origin: "https://evil.example" },
    });
    expect(foreignGet.status).toBe(400);
    expect((await errorOf(foreignGet)).code).toBe("origin_not_allowed");

    const foreignDelete = await app.request(`${baseUrl}/credentials/${passkey.id}`, {
      method: "DELETE",
      headers: { origin: "https://evil.example" },
    });
    expect(foreignDelete.status).toBe(400);
    expect((await errorOf(foreignDelete)).code).toBe("origin_not_allowed");
    expect(await credentialsOf(app)).toHaveLength(1);

    const allowedGet = await app.request(`${baseUrl}/credentials`, {
      headers: { origin: "http://localhost:3000" },
    });
    expect(allowedGet.status).toBe(200);

    const allowedDelete = await app.request(`${baseUrl}/credentials/${passkey.id}`, {
      method: "DELETE",
      headers: { origin: "http://localhost:3000" },
    });
    expect(allowedDelete.status).toBe(204);
    expect(await credentialsOf(app)).toHaveLength(0);
  });

  it("enforces the relying party origin policy on registration and authentication POST routes", async () => {
    const { app } = createApp();
    const foreignHeaders = { "content-type": "application/json", origin: "https://evil.example" };
    const allowedHeaders = { "content-type": "application/json", origin: "http://localhost:3000" };

    const foreignRegOptions = await app.request(`${baseUrl}/register/options`, {
      method: "POST",
      headers: foreignHeaders,
      body: JSON.stringify({ username: "alice" }),
    });
    expect(foreignRegOptions.status).toBe(400);
    expect((await errorOf(foreignRegOptions)).code).toBe("origin_not_allowed");

    const options = await registrationOptions(app, "alice");
    const forgedRegistration = buildRegistrationVector({
      challenge: options.challenge,
      rpId,
      origin: baseUrl,
      username: "alice",
    });
    const foreignRegVerify = await app.request(`${baseUrl}/register/verify`, {
      method: "POST",
      headers: foreignHeaders,
      body: JSON.stringify(forgedRegistration.response),
    });
    expect(foreignRegVerify.status).toBe(400);
    expect((await errorOf(foreignRegVerify)).code).toBe("origin_not_allowed");
    expect(await credentialsOf(app)).toHaveLength(0);

    const allowedRegOptions = await app.request(`${baseUrl}/register/options`, {
      method: "POST",
      headers: allowedHeaders,
      body: JSON.stringify({ username: "alice" }),
    });
    expect(allowedRegOptions.status).toBe(200);
    const allowedOptions = (await allowedRegOptions.json()) as { challenge: string };
    const validRegistration = buildRegistrationVector({
      challenge: allowedOptions.challenge,
      rpId,
      origin: "http://localhost:3000",
      username: "alice",
    });
    const allowedRegVerify = await app.request(`${baseUrl}/register/verify`, {
      method: "POST",
      headers: allowedHeaders,
      body: JSON.stringify(validRegistration.response),
    });
    expect(allowedRegVerify.status).toBe(200);
    expect(await credentialsOf(app)).toHaveLength(1);

    const foreignAuthOptions = await app.request(`${baseUrl}/authenticate/options`, {
      method: "POST",
      headers: foreignHeaders,
      body: JSON.stringify({ username: "alice" }),
    });
    expect(foreignAuthOptions.status).toBe(400);
    expect((await errorOf(foreignAuthOptions)).code).toBe("origin_not_allowed");

    const authOptions = await authenticationOptions(app, "alice");
    const assertion = buildAssertionVector({
      challenge: authOptions.challenge,
      rpId,
      origin: baseUrl,
      username: "alice",
      keyPair: validRegistration.keyPair,
      credentialId: validRegistration.credentialId,
    });
    const foreignAuthVerify = await app.request(`${baseUrl}/authenticate/verify`, {
      method: "POST",
      headers: foreignHeaders,
      body: JSON.stringify(assertion),
    });
    expect(foreignAuthVerify.status).toBe(400);
    expect((await errorOf(foreignAuthVerify)).code).toBe("origin_not_allowed");
  });

  it("rejects untrusted Host headers even without an Origin header to prevent DNS rebinding", async () => {
    const { app } = createApp();
    const authenticator = createVirtualAuthenticator(baseUrl);
    const { passkey } = await register(app, authenticator, "alice");

    const reboundHostGet = await app.request(`${baseUrl}/credentials`, {
      headers: { host: "rebind.evil.example:4015" },
    });
    expect(reboundHostGet.status).toBe(400);
    expect((await errorOf(reboundHostGet)).code).toBe("origin_not_allowed");

    const reboundUrlGet = await app.request("http://rebind.evil.example:4015/credentials");
    expect(reboundUrlGet.status).toBe(400);
    expect((await errorOf(reboundUrlGet)).code).toBe("origin_not_allowed");

    const reboundDelete = await app.request(`${baseUrl}/credentials/${passkey.id}`, {
      method: "DELETE",
      headers: { host: "rebind.evil.example:4015" },
    });
    expect(reboundDelete.status).toBe(400);
    expect((await errorOf(reboundDelete)).code).toBe("origin_not_allowed");
    expect(await credentialsOf(app)).toHaveLength(1);

    const reboundPost = await app.request(`${baseUrl}/register/options`, {
      method: "POST",
      headers: { "content-type": "application/json", host: "rebind.evil.example:4015" },
      body: JSON.stringify({ username: "mallory" }),
    });
    expect(reboundPost.status).toBe(400);
    expect((await errorOf(reboundPost)).code).toBe("origin_not_allowed");

    const loopbackGet = await app.request("http://127.0.0.1:4015/credentials", {
      headers: { host: "127.0.0.1:4015" },
    });
    expect(loopbackGet.status).toBe(200);
  });

  it("never trusts a request-derived adapter host when publicUrl is omitted", async () => {
    let savedSnapshot: string | null = null;
    const persistence: PersistenceAdapter = {
      load: async () => savedSnapshot,
      save: async (data) => {
        savedSnapshot = data;
      },
    };
    const services = {
      webauthn: { emulator: { plugin: webauthnPlugin, seedFromConfig }, seed: { rp_id: "localhost" } },
    };
    const servicePath = (mountPath: string, service: string) => `${mountPath}/${service}`;

    const initial = createAdapterRuntime({ services, persistence }, servicePath);
    try {
      const optionsRes = await initial.handle(
        new Request("http://localhost:3000/api/webauthn/register/options", {
          method: "POST",
          headers: { "content-type": "application/json", host: "localhost:3000" },
          body: JSON.stringify({ username: "alice" }),
        }),
        ["webauthn", "register", "options"],
        "/api",
      );
      expect(optionsRes.status).toBe(200);
      const options = (await optionsRes.json()) as PublicKeyCredentialCreationOptionsJSON;
      const authenticator = createVirtualAuthenticator("http://localhost:3000");
      const verifyRes = await initial.handle(
        new Request("http://localhost:3000/api/webauthn/register/verify", {
          method: "POST",
          headers: { "content-type": "application/json", host: "localhost:3000" },
          body: JSON.stringify(await authenticator.create(options)),
        }),
        ["webauthn", "register", "verify"],
        "/api",
      );
      expect(verifyRes.status).toBe(200);
    } finally {
      await initial.close();
    }
    expect(savedSnapshot).not.toBeNull();

    const rebound = createAdapterRuntime(
      { services: { webauthn: { emulator: { plugin: webauthnPlugin, seedFromConfig }, seed: {} } }, persistence },
      servicePath,
    );
    try {
      const attack = await rebound.handle(
        new Request("http://rebind.evil.example:3000/api/webauthn/credentials", {
          headers: { host: "rebind.evil.example:3000" },
        }),
        ["webauthn", "credentials"],
        "/api",
      );
      expect(attack.status).toBe(400);
      expect((await errorOf(attack)).code).toBe("origin_not_allowed");

      const local = await rebound.handle(
        new Request("http://localhost:3000/api/webauthn/credentials", {
          headers: { host: "localhost:3000" },
        }),
        ["webauthn", "credentials"],
        "/api",
      );
      expect(local.status).toBe(200);
      const body = (await local.json()) as { credentials: Passkey[] };
      expect(body.credentials).toHaveLength(1);
      expect(body.credentials[0]?.username).toBe("alice");
    } finally {
      await rebound.close();
    }
  });
});
