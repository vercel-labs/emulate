import { createHash, createPublicKey, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type WebAuthnCredential,
} from "@simplewebauthn/server";
import { decodeAttestationObject } from "@simplewebauthn/server/helpers";
import { createVirtualAuthenticator, type VirtualAuthenticator } from "../index.js";

const origin = "https://example.com";
const rpID = "example.com";
const encoder = new TextEncoder();

async function register(authenticator: VirtualAuthenticator, userName = "user@example.com", expectedOrigin = origin) {
  const options = await generateRegistrationOptions({
    rpName: "Emulate",
    rpID,
    userName,
    userID: encoder.encode(userName),
  });
  const response = await authenticator.create(options);
  const verification = await verifyRegistrationResponse({
    response,
    expectedChallenge: options.challenge,
    expectedOrigin,
    expectedRPID: rpID,
  });
  if (!verification.verified) {
    throw new Error("Registration was not verified");
  }
  return { options, response, registrationInfo: verification.registrationInfo };
}

async function authenticationOptions(credential: WebAuthnCredential) {
  return generateAuthenticationOptions({ rpID, allowCredentials: [{ id: credential.id }] });
}

describe("createVirtualAuthenticator", () => {
  it("registers and asserts a passkey at a zero signature counter", async () => {
    const authenticator = createVirtualAuthenticator(origin);
    const { response, registrationInfo } = await register(authenticator);

    expect(response.authenticatorAttachment).toBe("platform");
    expect(response.response.transports).toEqual(["internal"]);
    expect(registrationInfo.credentialDeviceType).toBe("multiDevice");
    expect(registrationInfo.credentialBackedUp).toBe(true);
    expect(registrationInfo.credential.counter).toBe(0);

    const options = await authenticationOptions(registrationInfo.credential);
    const results = [];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const assertion = await authenticator.get(options);
      const verification = await verifyAuthenticationResponse({
        response: assertion,
        expectedChallenge: options.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        credential: registrationInfo.credential,
      });
      results.push(verification);
    }

    expect(results.every((result) => result.verified)).toBe(true);
    expect(results.map((result) => result.authenticationInfo.newCounter)).toEqual([0, 0]);
    expect(results[0].authenticationInfo.credentialBackedUp).toBe(true);
  });

  it("increments the counter only for a security key", async () => {
    const authenticator = createVirtualAuthenticator(origin, "security-key");
    const { response, registrationInfo } = await register(authenticator);

    expect(response.authenticatorAttachment).toBe("cross-platform");
    expect(response.response.transports).toEqual(["usb"]);
    expect(registrationInfo.credentialDeviceType).toBe("singleDevice");
    expect(registrationInfo.credentialBackedUp).toBe(false);
    expect(registrationInfo.credential.counter).toBe(0);

    const options = await authenticationOptions(registrationInfo.credential);
    let credential = registrationInfo.credential;
    const counters: number[] = [];
    const firstResponse = await authenticator.get(options);
    const responses = [firstResponse, await authenticator.get(options), await authenticator.get(options)];

    for (const assertion of responses) {
      const verification = await verifyAuthenticationResponse({
        response: assertion,
        expectedChallenge: options.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        credential,
      });
      expect(verification.verified).toBe(true);
      counters.push(verification.authenticationInfo.newCounter);
      credential = { ...credential, counter: verification.authenticationInfo.newCounter };
    }

    expect(counters).toEqual([1, 2, 3]);

    await expect(
      verifyAuthenticationResponse({
        response: firstResponse,
        expectedChallenge: options.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        credential,
      }),
    ).rejects.toThrow("Response counter value 1 was lower than expected 3");
  });

  it("selects a discoverable credential by creation order or by id", async () => {
    const authenticator = createVirtualAuthenticator(origin);
    const alice = await register(authenticator, "alice@example.com");
    const bob = await register(authenticator, "bob@example.com");

    const options = await generateAuthenticationOptions({ rpID });

    const first = await authenticator.get(options);
    expect(first.id).toBe(alice.response.id);
    expect(first.response.userHandle).toBe(Buffer.from("alice@example.com").toString("base64url"));

    const second = await authenticator.get(options, bob.response.id);
    expect(second.id).toBe(bob.response.id);
    expect(second.response.userHandle).toBe(Buffer.from("bob@example.com").toString("base64url"));

    await expect(authenticator.get(options, "unknown")).rejects.toMatchObject({ name: "NotAllowedError" });
    await expect(authenticator.get(options, "")).rejects.toMatchObject({ name: "NotAllowedError" });
  });

  it("replaces an existing discoverable credential for the same rpId and userHandle", async () => {
    const authenticator = createVirtualAuthenticator(origin);
    const first = await register(authenticator, "ada@example.com");
    const second = await register(authenticator, "ada@example.com");

    expect(second.response.id).not.toBe(first.response.id);

    const options = await generateAuthenticationOptions({ rpID });
    const assertion = await authenticator.get(options);
    expect(assertion.id).toBe(second.response.id);
    await expect(authenticator.get(options, first.response.id)).rejects.toMatchObject({ name: "NotAllowedError" });
  });

  it("emits matching registration authenticatorData and SPKI publicKey bytes", async () => {
    const authenticator = createVirtualAuthenticator(origin);
    const { response, registrationInfo } = await register(authenticator);
    const decoded = decodeAttestationObject(Buffer.from(response.response.attestationObject, "base64url"));

    expect(response.response.publicKeyAlgorithm).toBe(-7);
    expect(response.response.authenticatorData).toBe(Buffer.from(decoded.get("authData")).toString("base64url"));

    const assertion = await authenticator.get(await authenticationOptions(registrationInfo.credential));
    const authData = Buffer.from(assertion.response.authenticatorData, "base64url");
    const clientDataHash = createHash("sha256")
      .update(Buffer.from(assertion.response.clientDataJSON, "base64url"))
      .digest();
    const spkiKey = createPublicKey({
      key: Buffer.from(response.response.publicKey!, "base64url"),
      format: "der",
      type: "spki",
    });

    expect(
      verify(
        "sha256",
        Buffer.concat([authData, clientDataHash]),
        spkiKey,
        Buffer.from(assertion.response.signature, "base64url"),
      ),
    ).toBe(true);
  });

  it("reports registration errors for excluded, unsupported, mismatched, or invalid inputs", async () => {
    const authenticator = createVirtualAuthenticator(origin);
    const { options, response } = await register(authenticator);

    await expect(
      authenticator.create({ ...options, excludeCredentials: [{ id: response.id, type: "public-key" }] }),
    ).rejects.toMatchObject({ name: "InvalidStateError" });

    await expect(
      authenticator.create({ ...options, pubKeyCredParams: [{ alg: -8, type: "public-key" }] }),
    ).rejects.toMatchObject({ name: "NotSupportedError" });

    await expect(
      authenticator.create({
        ...options,
        pubKeyCredParams: [{ alg: -7, type: "other" as unknown as "public-key" }],
      }),
    ).rejects.toMatchObject({ name: "NotSupportedError" });

    await expect(authenticator.create({ ...options, pubKeyCredParams: undefined as unknown as [] })).rejects.toThrow(
      TypeError,
    );

    const defaultAlgoRegistration = await authenticator.create({ ...options, pubKeyCredParams: [] });
    const verifiedDefault = await verifyRegistrationResponse({
      response: defaultAlgoRegistration,
      expectedChallenge: options.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
    });
    expect(verifiedDefault.verified).toBe(true);

    await expect(
      authenticator.create({
        ...options,
        authenticatorSelection: { authenticatorAttachment: "cross-platform" },
      }),
    ).rejects.toMatchObject({ name: "NotAllowedError" });

    await expect(
      authenticator.create({
        ...options,
        user: { ...options.user, id: Buffer.alloc(65, 1).toString("base64url") },
      }),
    ).rejects.toThrow(TypeError);

    await expect(
      authenticator.create({
        ...options,
        user: { ...options.user, id: "" },
      }),
    ).rejects.toThrow(TypeError);
  });

  it("reports NotAllowedError when no credential matches the request", async () => {
    const authenticator = createVirtualAuthenticator(origin);
    await register(authenticator);

    await expect(authenticator.get({ challenge: "Y2hhbGxlbmdl", rpId: "other.example" })).rejects.toMatchObject({
      name: "NotAllowedError",
    });

    const { registrationInfo } = await register(authenticator, "second@example.com");
    const options = await authenticationOptions(registrationInfo.credential);
    await expect(
      authenticator.get({ ...options, allowCredentials: [{ id: "unknown", type: "public-key" }] }),
    ).rejects.toMatchObject({ name: "NotAllowedError" });
  });

  it("rejects a registration that claims a different origin", async () => {
    const authenticator = createVirtualAuthenticator("https://evil.example");
    const options = await generateRegistrationOptions({
      rpName: "Emulate",
      rpID,
      userName: "user@example.com",
      userID: encoder.encode("user@example.com"),
    });
    const response = await authenticator.create(options);

    await expect(
      verifyRegistrationResponse({
        response,
        expectedChallenge: options.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
      }),
    ).rejects.toMatchObject({ code: "UNEXPECTED_ORIGIN" });
  });

  it("rejects a registration that claims a different relying party", async () => {
    const authenticator = createVirtualAuthenticator(origin);
    const options = await generateRegistrationOptions({
      rpName: "Emulate",
      rpID,
      userName: "user@example.com",
      userID: encoder.encode("user@example.com"),
    });
    const response = await authenticator.create({ ...options, rp: { ...options.rp, id: "evil.example" } });

    await expect(
      verifyRegistrationResponse({
        response,
        expectedChallenge: options.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
      }),
    ).rejects.toMatchObject({ code: "UNEXPECTED_RP_ID" });
  });

  it("rejects assertions signed for a different origin or relying party", async () => {
    const authenticator = createVirtualAuthenticator(origin);
    const { registrationInfo } = await register(authenticator);
    const credential = registrationInfo.credential;
    const options = await authenticationOptions(credential);

    const evilOrigin = createVirtualAuthenticator("https://evil.example");
    const evil = await register(evilOrigin, "evil@example.com", "https://evil.example");
    const wrongOriginOptions = await authenticationOptions(evil.registrationInfo.credential);
    const wrongOrigin = await evilOrigin.get(wrongOriginOptions);
    await expect(
      verifyAuthenticationResponse({
        response: wrongOrigin,
        expectedChallenge: wrongOriginOptions.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        credential: evil.registrationInfo.credential,
      }),
    ).rejects.toMatchObject({ code: "UNEXPECTED_ORIGIN" });

    const wrongRp = await authenticator.get(options);
    await expect(
      verifyAuthenticationResponse({
        response: wrongRp,
        expectedChallenge: options.challenge,
        expectedOrigin: origin,
        expectedRPID: "evil.example",
        credential,
      }),
    ).rejects.toMatchObject({ code: "UNEXPECTED_RP_ID" });
  });
});
