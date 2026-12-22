import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Buffer as NodeBuffer } from "node:buffer";
import { test } from "node:test";
import zlib from "node:zlib";
import { createContext as nodeCreateContext, Script as NodeScript } from "node:vm";
import { Buffer } from "../lib/emulator-browser/buffer.ts";
import shimCryptoDefault, * as shimCrypto from "../lib/emulator-browser/crypto.ts";
import * as shimUtil from "../lib/emulator-browser/util.ts";
import { createContext, Script } from "../lib/emulator-browser/vm.ts";
import * as shimZlib from "../lib/emulator-browser/zlib.ts";

const hashAlgorithms = ["md5", "sha1", "sha224", "sha256", "sha384", "sha512"];
const hmacAlgorithms = ["md5", "sha1", "sha256", "sha512"];
const text = "héllo wörld 🚀";
const bytes = new Uint8Array([0, 1, 2, 250, 255]);
const digestEncodings = ["hex", "base64", "base64url"] as const;
const bigBytes = crypto.randomBytes(3 * 1024 * 1024);

test("createHash matches node for every algorithm, encoding and multi-part update", () => {
  assert.equal(shimCryptoDefault.createHash, shimCrypto.createHash);
  for (const algorithm of hashAlgorithms) {
    for (const encoding of digestEncodings) {
      const expected = crypto.createHash(algorithm).update(text).update(bytes).digest(encoding);
      const actual = shimCrypto.createHash(algorithm).update(text).update(bytes).digest(encoding);
      assert.equal(actual, expected, `${algorithm} ${encoding}`);
    }
    const expectedRaw = crypto.createHash(algorithm).update(text).update(bytes).digest();
    const actualRaw = shimCrypto.createHash(algorithm).update(text).update(bytes).digest();
    assert.deepEqual(Array.from(actualRaw), Array.from(expectedRaw), `${algorithm} raw`);
  }
});

test("createHash and createHmac accept input encodings like node", () => {
  assert.equal(
    shimCrypto.createHash("sha256").update("00ff", "hex").digest("hex"),
    crypto.createHash("sha256").update("00ff", "hex").digest("hex"),
  );
  for (const algorithm of hmacAlgorithms) {
    for (const key of ["secret", bytes]) {
      for (const encoding of digestEncodings) {
        const expected = crypto.createHmac(algorithm, key).update(text).update(bytes).digest(encoding);
        const actual = shimCrypto.createHmac(algorithm, key).update(text).update(bytes).digest(encoding);
        assert.equal(actual, expected, `hmac ${algorithm} ${encoding}`);
      }
      const expectedRaw = crypto.createHmac(algorithm, key).update(text).update(bytes).digest();
      const actualRaw = shimCrypto.createHmac(algorithm, key).update(text).update(bytes).digest();
      assert.deepEqual(Array.from(actualRaw), Array.from(expectedRaw), `hmac ${algorithm} raw`);
    }
  }
});

test("unsupported algorithms and cipher APIs fail with a clear message", () => {
  assert.throws(
    () => shimCrypto.createHash("sha3-256"),
    /crypto\.createHash\(sha3-256\) is not available in the browser playground/,
  );
  assert.throws(() => shimCrypto.createCipheriv(), /crypto\.createCipheriv is not available in the browser playground/);
});

test("scryptSync matches node with defaults and with explicit cost", () => {
  assert.equal(
    shimCrypto.scryptSync("password", "salt", 32).toString("hex"),
    crypto.scryptSync("password", "salt", 32).toString("hex"),
  );
  const options = { cost: 1024, blockSize: 8, parallelization: 2 };
  assert.equal(
    shimCrypto.scryptSync("password", "salt", 64, options).toString("hex"),
    crypto.scryptSync("password", "salt", 64, options).toString("hex"),
  );
});

test("timingSafeEqual compares bytes and rejects length mismatches like node", () => {
  const a = Buffer.from("secret-value");
  assert.equal(shimCrypto.timingSafeEqual(a, Buffer.from("secret-value")), true);
  assert.equal(shimCrypto.timingSafeEqual(a, Buffer.from("secret-valuX")), false);
  assert.throws(() => shimCrypto.timingSafeEqual(a, Buffer.from("short")), RangeError);
  assert.throws(() => crypto.timingSafeEqual(NodeBuffer.from("secret-value"), NodeBuffer.from("short")), RangeError);
});

test("randomBytes returns the requested length and randomUUID is a v4 UUID", () => {
  assert.equal(shimCrypto.randomBytes(32).length, 32);
  assert.equal(shimCrypto.randomBytes(70000).length, 70000);
  assert.match(shimCrypto.randomUUID(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("Buffer encodes and decodes utf8, hex, base64 and base64url like node, including 3 MB inputs", () => {
  const utf8 = "aé🚀 ".repeat(400_000);
  assert.equal(Buffer.from(utf8).toString("hex"), NodeBuffer.from(utf8).toString("hex"));
  assert.equal(Buffer.from(Buffer.from(utf8).toString("utf8")).toString("hex"), NodeBuffer.from(utf8).toString("hex"));

  for (const encoding of ["hex", "base64", "base64url"] as const) {
    const encoded = Buffer.from(bigBytes).toString(encoding);
    assert.equal(encoded, bigBytes.toString(encoding), encoding);
    assert.equal(Buffer.from(encoded, encoding).toString("hex"), bigBytes.toString("hex"), `${encoding} decode`);
    assert.equal(
      Buffer.byteLength(encoded, encoding),
      NodeBuffer.byteLength(encoded, encoding),
      `${encoding} byteLength`,
    );
  }
  assert.equal(Buffer.from("-_8", "base64url").toString("hex"), NodeBuffer.from("-_8", "base64url").toString("hex"));
});

test("a vm Script tests a pattern against a value like Node, and refuses any other script", () => {
  const code =
    "(() => { let regex; try { regex = new RegExp(pattern, 'u'); } catch { try { regex = new RegExp(pattern); } catch { return null; } } return regex.test(value); })()";
  for (const values of [
    { pattern: "^a+$", value: "aaa" },
    { pattern: "^a+$", value: "b" },
    { pattern: "\\_", value: "_" },
    { pattern: "(", value: "x" },
  ]) {
    const expected = new NodeScript(code).runInContext(nodeCreateContext({ ...values }));
    assert.equal(new Script(code).runInContext(createContext({ ...values })), expected, JSON.stringify(values));
  }
  assert.throws(() => new Script("1 + 1"), /not available in the browser playground/);
});

test("crc32 and deflateSync match node's zlib for the PNG encoder", () => {
  for (const data of [new Uint8Array(0), bytes, new Uint8Array(bigBytes)]) {
    assert.equal(shimZlib.crc32(data), zlib.crc32(data));
    assert.equal(shimZlib.crc32(data, 0x1234abcd), zlib.crc32(data, 0x1234abcd));
    assert.deepEqual(new Uint8Array(zlib.inflateSync(shimZlib.deflateSync(data))), data);
  }
});

test("util.deprecate returns the function's result and warns once per code like node", () => {
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (...parts: unknown[]) => void warnings.push(parts.join(" "));
  try {
    const double = shimUtil.deprecate((value: number) => value * 2, "double is deprecated", "TEST_DEP_CODE");
    const increment = shimUtil.deprecate((value: number) => value + 1, "double is deprecated", "TEST_DEP_CODE");
    assert.equal(double(2), 4);
    assert.equal(double(3), 6);
    assert.equal(increment(1), 2);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /TEST_DEP_CODE.*double is deprecated/);
  } finally {
    console.warn = warn;
  }
});

const RSA_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIB1zCCAUCgAwIBAgIUCl1VXNAnN1ipqJEk6AAUo45rJOEwDQYJKoZIhvcNAQEL
BQAwDjEMMAoGA1UEAwwDcnNhMB4XDTI2MTIwMTE2MjI0OFoXDTM2MTEyODE2MjI0
OFowDjEMMAoGA1UEAwwDcnNhMIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCs
eYw7CSINzAH6nEXirlqMP1N+Q20UslegIm716daAdMsIGuCqw1Ih9Xddgzf3Ls34
OA5DZ1gqvomGMMySSM+z7dlNnmyUV69ki9JWcMdZbnxtEi61g4NbN77F0VZNGlTb
IT/YdD+NV6pasM9aG9pslVoRthdPdnm3mbyz7L/GUwIDAQABozIwMDAdBgNVHQ4E
FgQUUcjfugMKpbTgVswvNDyVBSX9yrgwDwYDVR0TAQH/BAUwAwEB/zANBgkqhkiG
9w0BAQsFAAOBgQAF6x8Aip5AtKDLEZ3Ue3OSsxyteAxIroLF9Yxg9fwCldLxLLmf
aRiPjnk76l43RoLkDy9VdGyc6LMmaP6vX/FT+8Ra0kwITcQrF7ZQUYUGEQwn5wZo
yR4JB8JPg0VAfLWMh0KeKancvLBYouNhHjRBtuImxM56bE5m5UxWA3a8sA==
-----END CERTIFICATE-----`;

const EC_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIBTDCB9KADAgECAhRujrba+aUSjiy0KBoh4DeHXTzD+TAKBggqhkjOPQQDAjAN
MQswCQYDVQQDDAJlYzAeFw0yNjEyMDExNjIyNDhaFw0zNjExMjgxNjIyNDhaMA0x
CzAJBgNVBAMMAmVjMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE4QkhW7G+s+tQ
E2SBid54CCtRbsynmEdg+LGKzjlVC65Vwinv380nhu2JgiFkMsETF40OZFz+54JT
EyguEQBeqKMyMDAwHQYDVR0OBBYEFNrApTQggANG39LunZtl3mEdafxDMA8GA1Ud
EwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDRwAwRAIgQP9p8oy++G9tu66f5P2QKy/i
hjNVB1DCn4YGEJd/2j8CIBtnlFsw6BhC0P4Jx+LSvmXSnCJ7f2/hxA8Er2Z0BpOV
-----END CERTIFICATE-----`;

const DSA_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIICsDCCAl6gAwIBAgIUCXRR0E4MLnXgMGsprA6tRUl9ZigwCwYJYIZIAWUDBAMC
MA4xDDAKBgNVBAMMA2RzYTAeFw0yNjEyMDExNjIyNDhaFw0zNjExMjgxNjIyNDha
MA4xDDAKBgNVBAMMA2RzYTCCAb4wggEzBgcqhkjOOAQBMIIBJgKBgQD7z3KtpDjZ
iwGoxAx4r0Gj4qPILFc+02PuyY7c9wbubb/li4T4wqxF6VwJBuzGu7WcdWJIbbA0
uVtvlHehdl/sP4l2FomFahi2t8eb0/WKzVApJpWFIqX/1KfbL8eOdGOhy2DZP5fM
bIsXZbuU3A7G99ZnkOmCGuDSloNzdTj4VwIdALxRrjBXaCjOLz482EbmAuz5MJCy
sZcuc2HC7N8CgYB+JOec7qAsI3Bu5yxIcO15MUqTWu84jEt2pHgE2OLpakK8q0rG
jhspY/ExTrhxiya7SmCgXx08JvJ8N+opUO6qjPGUfFagnTIaySuAHwfY19Obmpv/
6pqkArTQs0AgvY42Ca71czck3VM1wuyLaCpNscn/wdomkgmRmIZgmlGwZAOBhAAC
gYBrDqolx+6mcuhcy+rZmWCzrJL7MLzbhp3hAi9Z6xuG1bSjKec3KMf/9ppkwYM1
+gLGGWJDje0CuGat2pELmh/JfdHNvgFlXlKrl7iEQf38lldODErLI7xv91UrJFnk
LePAaxMpl9saCgdi44fAUAT3SkqEAoZ3Gfrzmh6+a3UJpaMyMDAwHQYDVR0OBBYE
FGQLhImCSs/u2q3jbMsnRgtfIDaDMA8GA1UdEwEB/wQFMAMBAf8wCwYJYIZIAWUD
BAMCAz8AMDwCHBQvhp8acYoE6U1GgubrjSnw69oWSeFrcTCLk3ECHEP/DvM+XKsV
fFoU3NpEfiJZmfl94WGpwVuP7rw=
-----END CERTIFICATE-----`;

const ED25519_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIBDTCBwKADAgECAhRh9QloUrhZmW3CiQ7x8uO6sWZ3PjAFBgMrZXAwDTELMAkG
A1UEAwwCZWQwHhcNMjYxMjAxMTYyMjQ4WhcNMzYxMTI4MTYyMjQ4WjANMQswCQYD
VQQDDAJlZDAqMAUGAytlcAMhAKylfWt5YHnlVQ2EQOtlIb6dqZLtP2U0T/EtNUKK
sYiCozIwMDAdBgNVHQ4EFgQUPr5U91PsnoaFVhfHjNmhiq1QQVMwDwYDVR0TAQH/
BAUwAwEB/zAFBgMrZXADQQA8N0OGkXVfIdYRGh8Tg7l3wVnFFKbOrIrst+m80M7t
08KlGBw6fs/mlztDSkHCg/8PU93bAFMmebT129zrZ7kF
-----END CERTIFICATE-----`;

test("X509Certificate reads a certificate's public key type like node, from PEM or DER", () => {
  for (const pem of [RSA_CERTIFICATE, EC_CERTIFICATE, DSA_CERTIFICATE, ED25519_CERTIFICATE]) {
    const expected = new crypto.X509Certificate(pem).publicKey.asymmetricKeyType;
    assert.equal(new shimCrypto.X509Certificate(pem).publicKey.asymmetricKeyType, expected);
    const der = new crypto.X509Certificate(pem).raw;
    assert.equal(new shimCrypto.X509Certificate(new Uint8Array(der)).publicKey.asymmetricKeyType, expected);
    assert.equal(new shimCrypto.X509Certificate(NodeBuffer.from(pem)).publicKey.asymmetricKeyType, expected);
  }
  assert.equal(shimCryptoDefault.X509Certificate, shimCrypto.X509Certificate);
});

test("X509Certificate refuses what node refuses as a certificate", () => {
  const body = RSA_CERTIFICATE.split("\n").slice(1, -1).join("");
  for (const input of [
    "not a certificate",
    "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----",
    `-----BEGIN CERTIFICATE-----\n${body.slice(0, 200)}\n-----END CERTIFICATE-----`,
  ]) {
    assert.throws(() => new crypto.X509Certificate(input), JSON.stringify(input));
    assert.throws(() => new shimCrypto.X509Certificate(input), /not an X\.509 certificate/, JSON.stringify(input));
  }
  assert.throws(() => new crypto.X509Certificate(NodeBuffer.from("garbage")));
  assert.throws(() => new shimCrypto.X509Certificate(new Uint8Array([1, 2, 3])), /not an X\.509 certificate/);
});

test("gunzipSync reads gzip like node and refuses output past maxOutputLength", () => {
  const document = JSON.stringify({ version: "2.1.0", runs: [{ tool: { driver: { name: "CodeQL" } } }] });
  const compressed = new Uint8Array(zlib.gzipSync(Buffer.from(document)));
  assert.equal(Buffer.from(shimZlib.gunzipSync(compressed)).toString("utf8"), document);
  assert.equal(shimZlib.gunzipSync(compressed, { maxOutputLength: document.length }).length, document.length);

  const bomb = new Uint8Array(zlib.gzipSync(NodeBuffer.alloc(8 * 1024 * 1024)));
  const overCap = (error: RangeError & { code?: string }) => error.code === "ERR_BUFFER_TOO_LARGE";
  assert.throws(() => shimZlib.gunzipSync(bomb, { maxOutputLength: 1024 }), overCap);
  assert.throws(() => zlib.gunzipSync(bomb, { maxOutputLength: 1024 }), overCap);
  assert.equal(
    Buffer.from(shimZlib.gunzipSync(bomb, { maxOutputLength: bomb.byteLength * 2048 })).length,
    8 * 1024 * 1024,
  );

  assert.throws(() => shimZlib.gunzipSync(new Uint8Array([1, 2, 3, 4])));
  assert.throws(() => zlib.gunzipSync(NodeBuffer.from([1, 2, 3, 4])));
});
