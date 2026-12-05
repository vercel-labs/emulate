import { createHash } from "node:crypto";
import { createServer, Store, type StoreSnapshot } from "@emulators/core";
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
  tamperSignature,
  verifyAssertionSignature,
} from "./fixtures/simplewebauthn-v14-vectors.js";

const baseUrl = "http://localhost:4015";
const rpId = "localhost";

type App = ReturnType<typeof createServer>["app"];
type Server = ReturnType<typeof createServer>;

interface ErrorBody {
  error: { code: string; message: string };
}

function createApp(config: WebAuthnSeedConfig = {}): Server {
  const server = createServer(webauthnPlugin, { baseUrl });
  seedFromConfig(server.store, baseUrl, { rp_id: rpId, ...config });
  return server;
}

function post(app: App, path: string, body?: unknown): Promise<Response> {
  return app.request(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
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
    const rp = relyingParty(store);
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
    const rp = relyingParty(store);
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

    const tamperedOptions = await authenticationOptions(app, username);
    const validAssertion = buildAssertionVector({
      challenge: tamperedOptions.challenge,
      rpId,
      origin: baseUrl,
      username,
      keyPair: registration.keyPair,
      credentialId: registration.credentialId,
    });
    const tampered = tamperSignature(validAssertion);
    expect(verifyAssertionSignature(tampered, registration.keyPair.publicKeyDer)).toBe(false);
    const tamperedResponse = await post(app, "/authenticate/verify", tampered);
    expect(tamperedResponse.status).toBe(400);
    expect((await errorOf(tamperedResponse)).code).toBe("verification_failed");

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
});
