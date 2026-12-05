/**
 * A standalone virtual WebAuthn authenticator for tests, backed by Node's crypto module.
 *
 * @module
 */
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import {
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { isoCBOR } from "@simplewebauthn/server/helpers";

const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;
const BACKUP_ELIGIBLE = 0x08;
const BACKUP_STATE = 0x10;
const ATTESTED_CREDENTIAL_DATA = 0x40;

/** The two authenticator types the helper can emulate. */
export type AuthenticatorKind = "passkey" | "security-key";

/** A virtual authenticator holding its credentials in memory. */
export interface VirtualAuthenticator {
  create(options: PublicKeyCredentialCreationOptionsJSON): Promise<RegistrationResponseJSON>;
  get(options: PublicKeyCredentialRequestOptionsJSON, credentialId?: string): Promise<AuthenticationResponseJSON>;
}

interface StoredCredential {
  id: string;
  rpId: string;
  userHandle: string;
  privateKey: KeyObject;
  signCount: number;
}

function failure(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

function normalizeOrigin(origin: string): string {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error();
    }
    return parsed.origin;
  } catch {
    throw new Error(`Invalid origin "${origin}". Pass an absolute http or https URL such as "https://example.com".`);
  }
}

function assertionFlags(kind: AuthenticatorKind): number {
  return kind === "passkey"
    ? USER_PRESENT | USER_VERIFIED | BACKUP_ELIGIBLE | BACKUP_STATE
    : USER_PRESENT | USER_VERIFIED;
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

function encodeClientData(data: { type: string; challenge: string; origin: string }): Buffer {
  return Buffer.from(JSON.stringify({ ...data, crossOrigin: false }));
}

function decodeUserHandle(userId: unknown): string {
  if (typeof userId !== "string" || !/^[A-Za-z0-9_-]+$/.test(userId)) {
    throw new TypeError("options.user.id must be a valid base64url string of 1 to 64 bytes.");
  }
  const bytes = Buffer.from(userId, "base64url");
  if (bytes.length < 1 || bytes.length > 64 || bytes.toString("base64url") !== userId) {
    throw new TypeError("options.user.id must decode to 1 to 64 bytes in canonical base64url.");
  }
  return bytes.toString("base64url");
}

function attachmentFor(kind: AuthenticatorKind): "platform" | "cross-platform" {
  return kind === "passkey" ? "platform" : "cross-platform";
}

function transportsFor(kind: AuthenticatorKind): string[] {
  return kind === "passkey" ? ["internal"] : ["usb"];
}

/**
 * Creates a virtual authenticator that registers and asserts ES256 credentials for one origin.
 *
 * @param origin The relying party origin the authenticator claims, such as `https://example.com`.
 * @param kind `"passkey"` emulates a synced platform authenticator, `"security-key"` a USB key.
 */
export function createVirtualAuthenticator(origin: string, kind: AuthenticatorKind = "passkey"): VirtualAuthenticator {
  if (kind !== "passkey" && kind !== "security-key") {
    throw new Error(`Invalid authenticator kind "${String(kind)}". Expected "passkey" or "security-key".`);
  }
  const normalizedOrigin = normalizeOrigin(origin);
  const credentials = new Map<string, StoredCredential>();

  const create = async (options: PublicKeyCredentialCreationOptionsJSON): Promise<RegistrationResponseJSON> => {
    if (!Array.isArray(options.pubKeyCredParams)) {
      throw new TypeError("options.pubKeyCredParams must be an array.");
    }
    if (
      options.pubKeyCredParams.length > 0 &&
      !options.pubKeyCredParams.some((params) => params.type === "public-key" && params.alg === -7)
    ) {
      throw failure("NotSupportedError", "The virtual authenticator only supports ES256 (-7).");
    }

    const attachment = attachmentFor(kind);
    const requestedAttachment = options.authenticatorSelection?.authenticatorAttachment;
    if (
      (requestedAttachment === "platform" || requestedAttachment === "cross-platform") &&
      requestedAttachment !== attachment
    ) {
      throw failure(
        "NotAllowedError",
        `Authenticator attachment "${attachment}" does not satisfy "${requestedAttachment}".`,
      );
    }

    const userHandle = decodeUserHandle(options.user?.id);
    const rpId = options.rp.id ?? new URL(normalizedOrigin).hostname;
    const excludedIds = new Set((options.excludeCredentials ?? []).map((credential) => credential.id));
    for (const credential of credentials.values()) {
      if (credential.rpId === rpId && excludedIds.has(credential.id)) {
        throw failure("InvalidStateError", "A credential for this relying party is already registered.");
      }
    }

    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const { x, y } = privateKey.export({ format: "jwk" });
    if (!x || !y) {
      throw new Error("Failed to export P-256 key coordinates.");
    }

    const cosePublicKey = isoCBOR.encode(
      new Map<string | number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(x, "base64url")],
        [-3, Buffer.from(y, "base64url")],
      ]),
    );

    const credentialId = randomBytes(32);
    const flags = assertionFlags(kind) | ATTESTED_CREDENTIAL_DATA;
    const authData = buildAuthData(rpId, flags, 0, { credentialId, cosePublicKey });
    const attestationObject = isoCBOR.encode(
      new Map<string, string | Uint8Array | Map<string, never>>([
        ["fmt", "none"],
        ["attStmt", new Map<string, never>()],
        ["authData", authData],
      ]),
    );

    const credentialIdBase64Url = credentialId.toString("base64url");
    const publicKeyDer = publicKey.export({ type: "spki", format: "der" });

    for (const [existingId, existing] of credentials) {
      if (existing.rpId === rpId && existing.userHandle === userHandle) {
        credentials.delete(existingId);
      }
    }

    credentials.set(credentialIdBase64Url, {
      id: credentialIdBase64Url,
      rpId,
      userHandle,
      privateKey,
      signCount: 0,
    });

    return {
      id: credentialIdBase64Url,
      rawId: credentialIdBase64Url,
      type: "public-key",
      authenticatorAttachment: attachment,
      clientExtensionResults: {},
      response: {
        clientDataJSON: encodeClientData({
          type: "webauthn.create",
          challenge: options.challenge,
          origin: normalizedOrigin,
        }).toString("base64url"),
        attestationObject: Buffer.from(attestationObject).toString("base64url"),
        transports: transportsFor(kind),
        authenticatorData: authData.toString("base64url"),
        publicKey: publicKeyDer.toString("base64url"),
        publicKeyAlgorithm: -7,
      },
    };
  };

  const get = async (
    options: PublicKeyCredentialRequestOptionsJSON,
    credentialId?: string,
  ): Promise<AuthenticationResponseJSON> => {
    const rpId = options.rpId ?? new URL(normalizedOrigin).hostname;
    const allowedIds = options.allowCredentials?.length
      ? new Set(options.allowCredentials.map((credential) => credential.id))
      : undefined;

    const eligible = [...credentials.values()].filter(
      (credential) => credential.rpId === rpId && (!allowedIds || allowedIds.has(credential.id)),
    );
    const selected =
      credentialId !== undefined ? eligible.find((credential) => credential.id === credentialId) : eligible[0];
    if (!selected) {
      throw failure("NotAllowedError", "No matching credential is available.");
    }

    if (kind === "security-key") {
      selected.signCount += 1;
    }

    const authData = buildAuthData(rpId, assertionFlags(kind), selected.signCount);
    const clientData = encodeClientData({
      type: "webauthn.get",
      challenge: options.challenge,
      origin: normalizedOrigin,
    });
    const clientDataHash = createHash("sha256").update(clientData).digest();
    const signature = sign("sha256", Buffer.concat([authData, clientDataHash]), selected.privateKey);

    return {
      id: selected.id,
      rawId: selected.id,
      type: "public-key",
      authenticatorAttachment: attachmentFor(kind),
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientData.toString("base64url"),
        authenticatorData: authData.toString("base64url"),
        signature: signature.toString("base64url"),
        userHandle: selected.userHandle,
      },
    };
  };

  return { create, get };
}
