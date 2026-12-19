import { createHash, createPublicKey } from "node:crypto";

/** Public SSH signing key material parsed from an OpenSSH public key line. */
export interface ParsedSshPublicKey {
  /** OpenSSH key type, for example `ssh-ed25519`. */
  type: string;
  /** Canonical `type base64` line with the comment removed. */
  key: string;
  /** SHA-256 fingerprint of the key blob in GitHub's `SHA256:...` form. */
  fingerprint: string;
}

/** Raised when a value is not a supported public SSH key. */
export class InvalidSshPublicKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidSshPublicKeyError";
  }
}

const DER_INTEGER = 0x02;
const DER_BIT_STRING = 0x03;
const DER_NULL = 0x05;
const DER_OBJECT_IDENTIFIER = 0x06;
const DER_SEQUENCE = 0x30;

const OID_RSA_ENCRYPTION = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01];
const OID_EC_PUBLIC_KEY = [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01];
const OID_ED25519 = [0x2b, 0x65, 0x70];

interface EcCurve {
  oid: number[];
  sshName: string;
  pointLength: number;
}

// A Map, not a plain object, so key-type names such as `toString` or `constructor` never resolve to inherited values.
const EC_CURVES = new Map<string, EcCurve>([
  [
    "ecdsa-sha2-nistp256",
    {
      oid: [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07],
      sshName: "nistp256",
      pointLength: 65,
    },
  ],
  ["ecdsa-sha2-nistp384", { oid: [0x2b, 0x81, 0x04, 0x00, 0x22], sshName: "nistp384", pointLength: 97 }],
  ["ecdsa-sha2-nistp521", { oid: [0x2b, 0x81, 0x04, 0x00, 0x23], sshName: "nistp521", pointLength: 133 }],
]);

const MIN_RSA_BITS = 2048;
const MAX_RSA_BITS = 16384;
const MAX_KEY_LENGTH = 16 * 1024;

function encodeLength(length: number): Buffer {
  if (length < 0x80) {
    return Buffer.from([length]);
  }
  const bytes: number[] = [];
  for (let remaining = length; remaining > 0; remaining = Math.floor(remaining / 256)) {
    bytes.unshift(remaining & 0xff);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function encodeDer(tag: number, value: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeLength(value.length), value]);
}

function encodeSequence(...values: Buffer[]): Buffer {
  return encodeDer(DER_SEQUENCE, Buffer.concat(values));
}

function encodeInteger(value: Buffer): Buffer {
  let start = 0;
  while (start < value.length - 1 && value[start] === 0) start += 1;
  let bytes = value.subarray(start);
  if (bytes.length === 0) bytes = Buffer.from([0]);
  if (bytes[0]! & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return encodeDer(DER_INTEGER, bytes);
}

function encodeBitString(value: Buffer): Buffer {
  return encodeDer(DER_BIT_STRING, Buffer.concat([Buffer.from([0]), value]));
}

function encodeOid(value: number[]): Buffer {
  return encodeDer(DER_OBJECT_IDENTIFIER, Buffer.from(value));
}

function encodeSshString(value: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(value.length);
  return Buffer.concat([length, value]);
}

function stripLeadingZeros(value: Buffer): Buffer {
  let start = 0;
  while (start < value.length - 1 && value[start] === 0) start += 1;
  return value.subarray(start);
}

function bitLength(value: Buffer): number {
  const bytes = stripLeadingZeros(value);
  return (bytes.length - 1) * 8 + (32 - Math.clz32(bytes[0]!));
}

/**
 * Encodes a positive magnitude as a minimal SSH `mpint`.
 *
 * A leading zero byte is added only when the high bit is set, so the value stays positive.
 */
function encodeMpint(magnitude: Buffer): Buffer {
  const bytes = stripLeadingZeros(magnitude);
  if (bytes.length === 0 || bytes[0]! & 0x80) {
    return Buffer.concat([Buffer.from([0]), bytes]);
  }
  return bytes;
}

class SshReader {
  private offset = 0;
  private readonly buffer: Buffer;

  constructor(buffer: Buffer) {
    this.buffer = buffer;
  }

  get remaining(): number {
    return this.buffer.length - this.offset;
  }

  readString(): Buffer {
    if (this.remaining < 4) {
      throw new InvalidSshPublicKeyError("Truncated SSH public key");
    }
    const length = this.buffer.readUInt32BE(this.offset);
    this.offset += 4;
    if (length > this.remaining) {
      throw new InvalidSshPublicKeyError("Truncated SSH public key");
    }
    const value = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  /**
   * Reads a strictly positive, minimally encoded SSH `mpint` and returns its unsigned magnitude.
   *
   * Rejects zero-length values, negative numbers (high bit set without a leading zero byte), and redundant
   * leading zero bytes, so two encodings of the same RSA parameter cannot both pass validation.
   */
  readPositiveMpint(): Buffer {
    const value = this.readString();
    if (value.length === 0) {
      throw new InvalidSshPublicKeyError("Invalid RSA public key parameters");
    }
    if (value[0]! & 0x80) {
      throw new InvalidSshPublicKeyError("Invalid RSA public key parameters");
    }
    if (value[0] === 0) {
      // A single leading zero is only acceptable to keep a value whose high bit is set positive.
      if (value.length === 1 || (value[1]! & 0x80) === 0) {
        throw new InvalidSshPublicKeyError("Invalid RSA public key parameters");
      }
      return value.subarray(1);
    }
    return value;
  }

  expectEnd(): void {
    if (this.remaining !== 0) {
      throw new InvalidSshPublicKeyError("Unexpected trailing data in SSH public key");
    }
  }
}

interface KeyMaterial {
  /** DER SubjectPublicKeyInfo used to validate the key with Node's crypto implementation. */
  spki: Buffer;
  /** Canonical SSH wire blob that is stored and fingerprinted. */
  canonical: Buffer;
}

function subjectPublicKeyInfo(type: string, reader: SshReader): KeyMaterial {
  if (type === "ssh-ed25519") {
    const key = reader.readString();
    if (key.length !== 32) {
      throw new InvalidSshPublicKeyError("Invalid Ed25519 public key length");
    }
    return {
      spki: encodeSequence(encodeSequence(encodeOid(OID_ED25519)), encodeBitString(key)),
      canonical: Buffer.concat([encodeSshString(Buffer.from(type)), encodeSshString(key)]),
    };
  }

  if (type === "ssh-rsa") {
    const exponent = reader.readPositiveMpint();
    const modulus = reader.readPositiveMpint();
    if (!(exponent[exponent.length - 1]! & 1)) {
      throw new InvalidSshPublicKeyError("Invalid RSA public key parameters");
    }
    if (BigInt(`0x${exponent.toString("hex")}`) < 3n) {
      throw new InvalidSshPublicKeyError("Invalid RSA public exponent");
    }
    const bits = bitLength(modulus);
    if (bits < MIN_RSA_BITS || bits > MAX_RSA_BITS) {
      throw new InvalidSshPublicKeyError(`RSA public keys must be between ${MIN_RSA_BITS} and ${MAX_RSA_BITS} bits`);
    }
    const publicKey = encodeSequence(encodeInteger(modulus), encodeInteger(exponent));
    // Re-serialize the validated parameters in minimal form so stored keys and fingerprints are canonical.
    const canonical = Buffer.concat([
      encodeSshString(Buffer.from(type)),
      encodeSshString(encodeMpint(exponent)),
      encodeSshString(encodeMpint(modulus)),
    ]);
    return {
      spki: encodeSequence(
        encodeSequence(encodeOid(OID_RSA_ENCRYPTION), encodeDer(DER_NULL, Buffer.alloc(0))),
        encodeBitString(publicKey),
      ),
      canonical,
    };
  }

  const curve = EC_CURVES.get(type);
  if (!curve) {
    throw new InvalidSshPublicKeyError(`Unsupported SSH public key type "${type}"`);
  }
  if (reader.readString().toString("latin1") !== curve.sshName) {
    throw new InvalidSshPublicKeyError(`SSH public key curve does not match "${type}"`);
  }
  const point = reader.readString();
  if (point.length !== curve.pointLength || point[0] !== 4) {
    throw new InvalidSshPublicKeyError("Invalid elliptic curve public key point");
  }
  return {
    spki: encodeSequence(encodeSequence(encodeOid(OID_EC_PUBLIC_KEY), encodeOid(curve.oid)), encodeBitString(point)),
    canonical: Buffer.concat([
      encodeSshString(Buffer.from(type)),
      encodeSshString(Buffer.from(curve.sshName)),
      encodeSshString(point),
    ]),
  };
}

/**
 * Parses an OpenSSH public key line such as `ssh-ed25519 AAAA... comment`.
 *
 * Accepts Ed25519, RSA and NIST ECDSA keys, rejects private keys and malformed
 * material, and validates the decoded key with Node's crypto implementation.
 */
export function parseSshPublicKey(input: string): ParsedSshPublicKey {
  const line = input.trim();
  if (!line || line.length > MAX_KEY_LENGTH || /[\r\n]/.test(line)) {
    throw new InvalidSshPublicKeyError("Expected a single SSH public key line");
  }

  // OpenSSH key lines are `type base64 [comment]`; the comment is optional and not stored.
  const [type, encoded] = line.split(/\s+/);
  if (!type || !encoded) {
    throw new InvalidSshPublicKeyError("Expected a single SSH public key line");
  }
  if (type !== "ssh-rsa" && type !== "ssh-ed25519" && !EC_CURVES.has(type)) {
    throw new InvalidSshPublicKeyError(`Unsupported SSH public key type "${type}"`);
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 === 1) {
    throw new InvalidSshPublicKeyError("SSH public key is not valid base64");
  }

  const blob = Buffer.from(encoded, "base64");
  if (blob.toString("base64").replace(/=+$/, "") !== encoded.replace(/=+$/, "")) {
    throw new InvalidSshPublicKeyError("SSH public key is not valid base64");
  }

  const reader = new SshReader(blob);
  if (reader.readString().toString("latin1") !== type) {
    throw new InvalidSshPublicKeyError("SSH public key type does not match its contents");
  }
  const { spki, canonical } = subjectPublicKeyInfo(type, reader);
  reader.expectEnd();

  try {
    createPublicKey({ key: spki, format: "der", type: "spki" });
  } catch {
    throw new InvalidSshPublicKeyError("Invalid SSH public key");
  }

  return {
    type,
    key: `${type} ${canonical.toString("base64")}`,
    fingerprint: `SHA256:${createHash("sha256").update(canonical).digest("base64").replace(/=+$/, "")}`,
  };
}
