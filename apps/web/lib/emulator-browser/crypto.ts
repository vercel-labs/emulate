/** Node crypto subset for the browser playground, built on @noble/hashes and the Web Crypto API. Load buffer.ts first so base64url works on digests. */
import { hmac } from "@noble/hashes/hmac.js";
import { md5, sha1 } from "@noble/hashes/legacy.js";
import { scrypt } from "@noble/hashes/scrypt.js";
import { sha224, sha256, sha384, sha512 } from "@noble/hashes/sha2.js";
import type { CHash } from "@noble/hashes/utils.js";
import { Buffer } from "buffer/index.js";

type Input = string | ArrayBufferView;
type Hasher = { update(data: Uint8Array): unknown; digest(): Uint8Array };
type ScryptOptions = { cost?: number; blockSize?: number; parallelization?: number; maxmem?: number };

const hashes = new Map<string, CHash>([
  ["md5", md5],
  ["sha1", sha1],
  ["sha224", sha224],
  ["sha256", sha256],
  ["sha384", sha384],
  ["sha512", sha512],
]);

function unsupported(name: string): Error {
  return new Error(`${name} is not available in the browser playground`);
}

function unsupportedFunction(name: string): () => never {
  return () => {
    throw unsupported(name);
  };
}

function hashFor(fn: string, algorithm: string): CHash {
  const hash = hashes.get(algorithm.toLowerCase());
  if (!hash) throw unsupported(`${fn}(${algorithm})`);
  return hash;
}

function bytesOf(data: Input, encoding?: string): Uint8Array {
  return typeof data === "string"
    ? Buffer.from(data, encoding)
    : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

class Digest {
  private readonly hasher: Hasher;

  constructor(hasher: Hasher) {
    this.hasher = hasher;
  }

  update(data: Input, inputEncoding?: string): this {
    this.hasher.update(bytesOf(data, inputEncoding));
    return this;
  }

  digest(): Buffer;
  digest(encoding: string): string;
  digest(encoding?: string): Buffer | string {
    const bytes = Buffer.from(this.hasher.digest());
    return encoding === undefined ? bytes : bytes.toString(encoding);
  }
}

export function createHash(algorithm: string): Digest {
  return new Digest(hashFor("crypto.createHash", algorithm).create());
}

export function createHmac(algorithm: string, key: Input): Digest {
  return new Digest(hmac.create(hashFor("crypto.createHmac", algorithm), bytesOf(key)));
}

export function randomBytes(size: number): Buffer {
  const out = new Uint8Array(size);
  for (let offset = 0; offset < size; offset += 65536)
    globalThis.crypto.getRandomValues(out.subarray(offset, offset + 65536));
  return Buffer.from(out);
}

export function randomUUID(): string {
  return globalThis.crypto.randomUUID();
}

export function timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView): boolean {
  if (a.byteLength !== b.byteLength) throw new RangeError("Input buffers must have the same byte length");
  const left = bytesOf(a);
  const right = bytesOf(b);
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

export function scryptSync(password: Input, salt: Input, keylen: number, options: ScryptOptions = {}): Buffer {
  const { cost = 16384, blockSize = 8, parallelization = 1, maxmem = 32 * 1024 * 1024 } = options;
  return Buffer.from(
    scrypt(bytesOf(password), bytesOf(salt), { N: cost, r: blockSize, p: parallelization, dkLen: keylen, maxmem }),
  );
}

// The algorithm OIDs of SubjectPublicKeyInfo (RFC 5280, 4.1.2.7), DER-encoded, and node's name for each key type.
const KEY_TYPES = new Map([
  ["2a864886f70d010101", "rsa"],
  ["2a864886f70d01010a", "rsa-pss"],
  ["2a8648ce380401", "dsa"],
  ["2a8648ce3d0201", "ec"],
  ["2a864886f70d010301", "dh"],
  ["2b656e", "x25519"],
  ["2b656f", "x448"],
  ["2b6570", "ed25519"],
  ["2b6571", "ed448"],
]);

type DerElement = { tag: number; start: number; end: number };

function invalidCertificate(): Error {
  return new Error("The input is not an X.509 certificate");
}

function readDer(bytes: Uint8Array, offset: number, limit: number): DerElement {
  if (offset + 2 > limit) throw invalidCertificate();
  const tag = bytes[offset];
  let length = bytes[offset + 1];
  let start = offset + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count === 0 || count > 4 || start + count > limit) throw invalidCertificate();
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + bytes[start + i];
    start += count;
  }
  if (start + length > limit) throw invalidCertificate();
  return { tag, start, end: start + length };
}

function children(bytes: Uint8Array, parent: DerElement): DerElement[] {
  const out: DerElement[] = [];
  for (let offset = parent.start; offset < parent.end; offset = out[out.length - 1].end) {
    out.push(readDer(bytes, offset, parent.end));
  }
  return out;
}

const SEQUENCE = 0x30;

function certificateDer(input: string | ArrayBufferView): Uint8Array {
  const text = typeof input === "string" ? input : Buffer.from(bytesOf(input)).toString("latin1");
  const pem = /-----BEGIN CERTIFICATE-----([A-Za-z0-9+/=\s]+)-----END CERTIFICATE-----/.exec(text);
  if (pem) return Buffer.from(pem[1].replace(/\s+/g, ""), "base64");
  if (typeof input === "string") throw invalidCertificate();
  return bytesOf(input);
}

/**
 * Reads an X.509 certificate's public key type, the one thing the emulators ask of node's X509Certificate. Parsing
 * follows the certificate's DER structure (RFC 5280, 4.1); the certificate is not verified and no other field is read.
 */
export class X509Certificate {
  readonly publicKey: { type: "public"; asymmetricKeyType: string | undefined };

  constructor(input: string | ArrayBufferView) {
    const der = certificateDer(input);
    const certificate = readDer(der, 0, der.length);
    const parts = certificate.tag === SEQUENCE ? children(der, certificate) : [];
    if (certificate.end !== der.length || parts.length !== 3 || parts[0].tag !== SEQUENCE) throw invalidCertificate();
    const tbs = children(der, parts[0]);
    const fields = tbs[0]?.tag === 0xa0 ? tbs.slice(1) : tbs;
    const spki = fields[5];
    if (!spki || spki.tag !== SEQUENCE) throw invalidCertificate();
    const algorithm = children(der, spki)[0];
    const oid = algorithm?.tag === SEQUENCE ? children(der, algorithm)[0] : undefined;
    if (!oid || oid.tag !== 0x06) throw invalidCertificate();
    const hex = Buffer.from(der.subarray(oid.start, oid.end)).toString("hex");
    this.publicKey = { type: "public", asymmetricKeyType: KEY_TYPES.get(hex) };
  }
}

export const createCipheriv = unsupportedFunction("crypto.createCipheriv");
export const createDecipheriv = unsupportedFunction("crypto.createDecipheriv");
export const createPublicKey = unsupportedFunction("crypto.createPublicKey");
export const createPrivateKey = unsupportedFunction("crypto.createPrivateKey");
export const generateKeyPair = unsupportedFunction("crypto.generateKeyPair");
export const generateKeyPairSync = unsupportedFunction("crypto.generateKeyPairSync");
export const sign = unsupportedFunction("crypto.sign");
export const verify = unsupportedFunction("crypto.verify");
export const createSign = unsupportedFunction("crypto.createSign");
export const createVerify = unsupportedFunction("crypto.createVerify");

const nodeCrypto = {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
  scryptSync,
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  createPrivateKey,
  generateKeyPair,
  generateKeyPairSync,
  sign,
  verify,
  createSign,
  createVerify,
  X509Certificate,
};

export default nodeCrypto;
