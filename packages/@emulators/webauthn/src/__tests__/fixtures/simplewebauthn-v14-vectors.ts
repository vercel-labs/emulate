/**
 * Independent ES256 WebAuthn vectors produced with Node's crypto module and CBOR, for tests
 * that must not depend on the package's own virtual authenticator.
 *
 * @module
 */
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { isoCBOR } from "@simplewebauthn/server/helpers";

const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;
const BACKUP_ELIGIBLE = 0x08;
const BACKUP_STATE = 0x10;
const ATTESTED_CREDENTIAL_DATA = 0x40;

/** Flags of a synced platform passkey. */
export const PASSKEY_FLAGS = USER_PRESENT | USER_VERIFIED | BACKUP_ELIGIBLE | BACKUP_STATE;

/** Flags of a non-resident hardware security key. */
export const SECURITY_KEY_FLAGS = USER_PRESENT | USER_VERIFIED;

/** A generated P-256 key in the forms the vectors and tests need. */
export interface VectorKeyPair {
  privateKey: KeyObject;
  publicKeyDer: string;
  x: string;
  y: string;
}

export interface RegistrationVectorInput {
  challenge: string;
  rpId: string;
  origin: string;
  username: string;
  signCount?: number;
  flags?: number;
  crossOrigin?: boolean;
  topOrigin?: string;
  credentialId?: Uint8Array;
}

export interface RegistrationVector {
  response: RegistrationResponseJSON;
  keyPair: VectorKeyPair;
  credentialId: string;
  userHandle: string;
}

export interface AssertionVectorInput {
  challenge: string;
  rpId: string;
  origin: string;
  username: string;
  keyPair: VectorKeyPair;
  credentialId: string;
  counter?: number;
  flags?: number;
  crossOrigin?: boolean;
  topOrigin?: string;
  userHandle?: string | null;
  includeUserHandle?: boolean;
}

/** Hashes a username to the user handle the emulator expects in assertions. */
export function userHandleFor(username: string): string {
  return createHash("sha256").update(username).digest("base64url");
}

/** Decodes the client data JSON of a registration or assertion response. */
export function decodeClientData(
  response: RegistrationResponseJSON | AuthenticationResponseJSON,
): Record<string, unknown> & { type: string; challenge: string; origin: string } {
  return JSON.parse(Buffer.from(response.response.clientDataJSON, "base64url").toString("utf8")) as Record<
    string,
    unknown
  > & { type: string; challenge: string; origin: string };
}

/** Verifies an assertion signature with raw Node crypto, without SimpleWebAuthn's verifier. */
export function verifyAssertionSignature(response: AuthenticationResponseJSON, publicKeyDer: string): boolean {
  const authData = Buffer.from(response.response.authenticatorData, "base64url");
  const clientDataHash = createHash("sha256")
    .update(Buffer.from(response.response.clientDataJSON, "base64url"))
    .digest();
  const publicKey = createPublicKey({
    key: Buffer.from(publicKeyDer, "base64url"),
    format: "der",
    type: "spki",
  });
  return verify(
    "sha256",
    Buffer.concat([authData, clientDataHash]),
    publicKey,
    Buffer.from(response.response.signature, "base64url"),
  );
}

/** Decodes an attestation object and the attested credential data it carries. */
export function readRegistrationAuthData(response: RegistrationResponseJSON): {
  fmt: unknown;
  rpIdHash: Buffer;
  flags: number;
  signCount: number;
  credentialId: string;
  coseKey: Map<number, unknown>;
} {
  const attestation = isoCBOR.decodeFirst<Map<string, unknown>>(
    Buffer.from(response.response.attestationObject, "base64url"),
  );
  const authData = Buffer.from(attestation.get("authData") as Uint8Array);
  const credentialIdLength = authData.readUInt16BE(53);
  const credentialIdStart = 55;
  const credentialIdEnd = credentialIdStart + credentialIdLength;
  return {
    fmt: attestation.get("fmt"),
    rpIdHash: authData.subarray(0, 32),
    flags: authData[32],
    signCount: authData.readUInt32BE(33),
    credentialId: authData.subarray(credentialIdStart, credentialIdEnd).toString("base64url"),
    coseKey: isoCBOR.decodeFirst<Map<number, unknown>>(authData.subarray(credentialIdEnd)),
  };
}

/** Re-signs an assertion's exact signed bytes with a different P-256 key, producing a well-formed DER signature. */
export function wrongKeySignature(response: AuthenticationResponseJSON): AuthenticationResponseJSON {
  const authData = Buffer.from(response.response.authenticatorData, "base64url");
  const clientDataHash = createHash("sha256")
    .update(Buffer.from(response.response.clientDataJSON, "base64url"))
    .digest();
  const wrongKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
  const signature = sign("sha256", Buffer.concat([authData, clientDataHash]), wrongKey);
  return {
    ...response,
    response: { ...response.response, signature: signature.toString("base64url") },
  };
}

function buildAuthData(
  rpId: string,
  flags: number,
  signCount: number,
  attested?: { credentialId: Uint8Array; cosePublicKey: Uint8Array },
): Buffer {
  const rpIdHash = createHash("sha256").update(rpId).digest();
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(signCount, 0);
  if (!attested) {
    return Buffer.concat([rpIdHash, Buffer.from([flags]), counter]);
  }
  const credentialIdLength = Buffer.alloc(2);
  credentialIdLength.writeUInt16BE(attested.credentialId.length, 0);
  return Buffer.concat([
    rpIdHash,
    Buffer.from([flags]),
    counter,
    Buffer.alloc(16),
    credentialIdLength,
    attested.credentialId,
    attested.cosePublicKey,
  ]);
}

function encodeClientData(
  type: string,
  challenge: string,
  origin: string,
  crossOrigin: boolean,
  topOrigin?: string,
): string {
  return Buffer.from(
    JSON.stringify({
      type,
      challenge,
      origin,
      crossOrigin,
      ...(topOrigin === undefined ? {} : { topOrigin }),
    }),
  ).toString("base64url");
}

function createKeyPair(): VectorKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = privateKey.export({ format: "jwk" });
  if (!x || !y) {
    throw new Error("Failed to export P-256 key coordinates.");
  }
  return {
    privateKey,
    publicKeyDer: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    x,
    y,
  };
}

/** Builds a real `none`-attestation registration response for the given ceremony values. */
export function buildRegistrationVector(input: RegistrationVectorInput): RegistrationVector {
  const keyPair = createKeyPair();
  const cosePublicKey = isoCBOR.encode(
    new Map<string | number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(keyPair.x, "base64url")],
      [-3, Buffer.from(keyPair.y, "base64url")],
    ]),
  );
  const credentialIdBytes = input.credentialId ?? randomBytes(32);
  const flags = (input.flags ?? PASSKEY_FLAGS) | ATTESTED_CREDENTIAL_DATA;
  const authData = buildAuthData(input.rpId, flags, input.signCount ?? 0, {
    credentialId: credentialIdBytes,
    cosePublicKey,
  });
  const attestationObject = isoCBOR.encode(
    new Map<string, string | Uint8Array | Map<string, never>>([
      ["fmt", "none"],
      ["attStmt", new Map<string, never>()],
      ["authData", authData],
    ]),
  );
  const credentialId = credentialIdBytes.toString("base64url");
  const isPasskey = (flags & BACKUP_ELIGIBLE) !== 0;
  return {
    keyPair,
    credentialId,
    userHandle: userHandleFor(input.username),
    response: {
      id: credentialId,
      rawId: credentialId,
      type: "public-key",
      authenticatorAttachment: isPasskey ? "platform" : "cross-platform",
      clientExtensionResults: {},
      response: {
        clientDataJSON: encodeClientData(
          "webauthn.create",
          input.challenge,
          input.origin,
          input.crossOrigin ?? false,
          input.topOrigin,
        ),
        attestationObject: Buffer.from(attestationObject).toString("base64url"),
        transports: isPasskey ? ["internal"] : ["usb"],
        authenticatorData: authData.toString("base64url"),
        publicKeyAlgorithm: -7,
      },
    },
  };
}

/** Builds a real ES256 assertion response for the given ceremony values. */
export function buildAssertionVector(input: AssertionVectorInput): AuthenticationResponseJSON {
  const flags = input.flags ?? PASSKEY_FLAGS;
  const authData = buildAuthData(input.rpId, flags, input.counter ?? 0);
  const clientDataJSON = encodeClientData(
    "webauthn.get",
    input.challenge,
    input.origin,
    input.crossOrigin ?? false,
    input.topOrigin,
  );
  const clientDataHash = createHash("sha256").update(Buffer.from(clientDataJSON, "base64url")).digest();
  const signature = sign("sha256", Buffer.concat([authData, clientDataHash]), input.keyPair.privateKey);
  const userHandle = input.userHandle === undefined ? userHandleFor(input.username) : input.userHandle;
  const response = {
    id: input.credentialId,
    rawId: input.credentialId,
    type: "public-key",
    authenticatorAttachment: "platform",
    clientExtensionResults: {},
    response: {
      clientDataJSON,
      authenticatorData: authData.toString("base64url"),
      signature: signature.toString("base64url"),
      ...(input.includeUserHandle === false ? {} : { userHandle }),
    },
  };
  return response as unknown as AuthenticationResponseJSON;
}
