import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Buffer as NodeBuffer } from "node:buffer";
import { test } from "node:test";
import zlib from "node:zlib";
import { createContext as nodeCreateContext, Script as NodeScript } from "node:vm";
import { Buffer } from "../lib/emulator-browser/buffer.ts";
import shimCryptoDefault, * as shimCrypto from "../lib/emulator-browser/crypto.ts";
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

test("randomInt draws integers in range and refuses the ranges node refuses", () => {
  const seen = new Set<number>();
  for (let i = 0; i < 2000; i++) {
    const value = shimCrypto.randomInt(0, 36);
    assert.ok(Number.isInteger(value) && value >= 0 && value < 36, String(value));
    seen.add(value);
  }
  assert.equal(seen.size, 36);
  for (let i = 0; i < 200; i++) {
    const value = shimCrypto.randomInt(10);
    assert.ok(value >= 0 && value < 10);
    const negative = shimCrypto.randomInt(-5, -2);
    assert.ok(negative >= -5 && negative < -2);
  }
  assert.equal(shimCrypto.randomInt(7, 8), 7);
  for (const [min, max] of [
    [0, 0],
    [5, 1],
    [0, 2 ** 48],
    [1.5, 3],
    [0, Number.MAX_SAFE_INTEGER + 1],
  ]) {
    const expected = (() => {
      try {
        crypto.randomInt(min, max);
      } catch (error) {
        return (error as Error).constructor;
      }
    })();
    assert.ok(expected, `node accepts ${min}, ${max}`);
    assert.throws(() => shimCrypto.randomInt(min, max), expected, `${min}, ${max}`);
  }
  assert.equal(shimCryptoDefault.randomInt, shimCrypto.randomInt);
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
