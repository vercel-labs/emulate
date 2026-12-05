import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  Hono,
  Store,
  WebhookDispatcher,
  authMiddleware,
  createApiErrorHandler,
  createErrorHandler,
  type AppEnv,
  type TokenMap,
} from "@emulators/core";
import { githubPlugin, getGitHubStore, seedFromConfig } from "../index.js";
import { InvalidSshPublicKeyError, parseSshPublicKey } from "../ssh-public-keys.js";

const base = "http://localhost:4000";

function sshString(value: string | Buffer): Buffer {
  const bytes = typeof value === "string" ? Buffer.from(value) : value;
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function mpintBytes(value: Buffer): Buffer {
  let start = 0;
  while (start < value.length - 1 && value[start] === 0) start += 1;
  let bytes = value.subarray(start);
  if (bytes[0]! & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return bytes;
}

function sshMpint(value: Buffer): Buffer {
  return sshString(mpintBytes(value));
}

function publicKeyLine(type: string, body: Buffer): string {
  return `${type} ${Buffer.concat([sshString(type), body]).toString("base64")}`;
}

function ed25519Key(): string {
  const { publicKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  return publicKeyLine("ssh-ed25519", sshString(Buffer.from(jwk.x!, "base64url")));
}

function rsaComponents(): { exponent: Buffer; modulus: Buffer } {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" });
  return { exponent: Buffer.from(jwk.e!, "base64url"), modulus: Buffer.from(jwk.n!, "base64url") };
}

function rsaKeyLine(exponent: Buffer, modulus: Buffer): string {
  return publicKeyLine("ssh-rsa", Buffer.concat([sshMpint(exponent), sshMpint(modulus)]));
}

function rsaKey(): string {
  const { exponent, modulus } = rsaComponents();
  return rsaKeyLine(exponent, modulus);
}

function ecdsaKey(name: "nistp256" | "nistp384" | "nistp521" = "nistp256"): string {
  const namedCurve = { nistp256: "prime256v1", nistp384: "secp384r1", nistp521: "secp521r1" }[name];
  const { publicKey } = generateKeyPairSync("ec", { namedCurve });
  const jwk = publicKey.export({ format: "jwk" });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
  return publicKeyLine(`ecdsa-sha2-${name}`, Buffer.concat([sshString(name), sshString(point)]));
}

function privateKeyPem(key: KeyObject): string {
  return key.export({ type: "pkcs8", format: "pem" }).toString();
}

function createTestApp(options: { strictScopes?: boolean; extraTokens?: Record<string, string[]> } = {}) {
  const store = new Store();
  const tokenMap: TokenMap = new Map();
  const app = new Hono<AppEnv>();
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use("*", authMiddleware(tokenMap));
  githubPlugin.register(app, store, new WebhookDispatcher(), base, tokenMap);
  seedFromConfig(store, base, {
    users: [{ login: "octocat" }, { login: "bob" }],
    ...(options.strictScopes === undefined ? {} : { strict_scopes: options.strictScopes }),
  });
  const gh = getGitHubStore(store);
  for (const login of ["octocat", "bob"]) {
    tokenMap.set(`${login}-token`, { login, id: gh.users.findOneBy("login", login)!.id, scopes: ["user"] });
  }
  for (const [token, scopes] of Object.entries(options.extraTokens ?? {})) {
    tokenMap.set(token, { login: "octocat", id: gh.users.findOneBy("login", "octocat")!.id, scopes });
  }
  tokenMap.set("installation-token", {
    login: "octocat",
    id: 1,
    scopes: [],
    installation: {
      installationId: 1,
      appId: 1,
      accountId: 1,
      accountType: "User",
      permissions: {},
      repositoryIds: [],
      repositorySelection: "all",
    },
  });

  const request = (path: string, method = "GET", body?: unknown, token = "octocat-token") =>
    app.request(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  return { app, store, request };
}

describe("SSH signing keys", () => {
  let app: ReturnType<typeof createTestApp>["app"];
  let store: Store;
  let request: ReturnType<typeof createTestApp>["request"];

  beforeEach(() => {
    ({ app, store, request } = createTestApp());
  });

  it("creates, paginates, gets and deletes SSH signing keys with owner-only mutations", async () => {
    const key = ed25519Key();
    const response = await request("/user/ssh_signing_keys", "POST", { key, title: "Laptop" });
    expect(response.status).toBe(201);
    const created = (await response.json()) as { id: number; key: string; title: string; created_at: string };
    expect(created).toMatchObject({ key, title: "Laptop" });
    expect(created).not.toHaveProperty("fingerprint");
    expect(created).not.toHaveProperty("user_id");
    expect(typeof created.created_at).toBe("string");
    expect(response.headers.get("Location")).toBe(`/user/ssh_signing_keys/${created.id}`);

    expect((await request(`/user/ssh_signing_keys/${created.id}`)).status).toBe(200);
    expect((await request(`/user/ssh_signing_keys/${created.id}`, "GET", undefined, "bob-token")).status).toBe(404);
    expect((await request(`/user/ssh_signing_keys/${created.id}`, "DELETE", undefined, "bob-token")).status).toBe(404);
    expect((await request("/user/ssh_signing_keys/999999")).status).toBe(404);

    await request("/user/ssh_signing_keys", "POST", { key: ecdsaKey() });
    const secondPage = await request("/user/ssh_signing_keys?per_page=1&page=2");
    expect(secondPage.status).toBe(200);
    expect(await secondPage.json()).toHaveLength(1);
    const firstPage = await request("/user/ssh_signing_keys?per_page=1");
    expect(firstPage.headers.get("Link")).toContain('page=2>; rel="next"');
    expect(await firstPage.json()).toHaveLength(1);

    expect(await (await request("/users/octocat/ssh_signing_keys")).json()).toHaveLength(2);
    expect(await (await request("/users/bob/ssh_signing_keys")).json()).toHaveLength(0);

    expect((await request(`/user/ssh_signing_keys/${created.id}`, "DELETE")).status).toBe(204);
    expect((await request(`/user/ssh_signing_keys/${created.id}`)).status).toBe(404);
    expect(await (await request("/users/octocat/ssh_signing_keys")).json()).toHaveLength(1);
  });

  it("lists a user's public signing keys for a mixed-case login", async () => {
    const key = ed25519Key();
    expect((await request("/user/ssh_signing_keys", "POST", { key })).status).toBe(201);

    const mixedCase = await request("/users/OctoCat/ssh_signing_keys");
    expect(mixedCase.status).toBe(200);
    expect(await mixedCase.json()).toMatchObject([{ key }]);
  });

  it("supports Ed25519, RSA and NIST ECDSA public keys", async () => {
    for (const key of [ed25519Key(), rsaKey(), ecdsaKey("nistp256"), ecdsaKey("nistp384"), ecdsaKey("nistp521")]) {
      const response = await request("/user/ssh_signing_keys", "POST", { key });
      expect(response.status).toBe(201);
      expect((await response.json()) as { key: string }).toMatchObject({ key });
    }
  });

  it("rejects private keys, unsupported or malformed keys and duplicate material", async () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    expect((await request("/user/ssh_signing_keys", "POST", { key: privateKeyPem(privateKey) })).status).toBe(422);
    expect((await request("/user/ssh_signing_keys", "POST", { key: "not a key" })).status).toBe(422);
    expect((await request("/user/ssh_signing_keys", "POST", { key: "" })).status).toBe(422);
    expect((await request("/user/ssh_signing_keys", "POST", {})).status).toBe(422);
    expect((await request("/user/ssh_signing_keys", "POST", { key: "ssh-dss AAAAB3NzaC1kc3M=" })).status).toBe(422);
    expect((await request("/user/ssh_signing_keys", "POST", { key: "ssh-ed25519 !!!" })).status).toBe(422);

    const key = ed25519Key();
    expect((await request("/user/ssh_signing_keys", "POST", { key, title: 42 })).status).toBe(422);
    expect((await request("/user/ssh_signing_keys", "POST", { key: `${key}\n${key}` })).status).toBe(422);

    expect((await request("/user/ssh_signing_keys", "POST", { key: `${key} Laptop` })).status).toBe(201);
    expect((await request("/user/ssh_signing_keys", "POST", { key }, "bob-token")).status).toBe(422);
    expect((await request("/user/ssh_signing_keys", "POST", { key: `${key} Other` }, "bob-token")).status).toBe(422);
  });

  it("rejects non-minimal RSA mpints so equivalent encodings cannot bypass duplicate detection", async () => {
    const { exponent, modulus } = rsaComponents();
    const canonical = rsaKeyLine(exponent, modulus);
    expect((await request("/user/ssh_signing_keys", "POST", { key: canonical })).status).toBe(201);

    // Same RSA key with a redundant leading zero byte on the modulus.
    const paddedModulus = publicKeyLine(
      "ssh-rsa",
      Buffer.concat([sshMpint(exponent), sshString(Buffer.concat([Buffer.from([0]), mpintBytes(modulus)]))]),
    );
    expect(paddedModulus).not.toBe(canonical);
    expect((await request("/user/ssh_signing_keys", "POST", { key: paddedModulus })).status).toBe(422);

    // Same RSA key with a redundant leading zero byte on the exponent.
    const paddedExponent = publicKeyLine(
      "ssh-rsa",
      Buffer.concat([sshString(Buffer.concat([Buffer.from([0]), mpintBytes(exponent)])), sshMpint(modulus)]),
    );
    expect((await request("/user/ssh_signing_keys", "POST", { key: paddedExponent })).status).toBe(422);

    // Dropping the sign byte turns the modulus into a negative mpint.
    const magnitude = mpintBytes(modulus);
    const negativeModulus =
      magnitude[0] === 0
        ? magnitude.subarray(1)
        : Buffer.concat([Buffer.from([magnitude[0]! | 0x80]), magnitude.subarray(1)]);
    const negative = publicKeyLine("ssh-rsa", Buffer.concat([sshMpint(exponent), sshString(negativeModulus)]));
    expect(() => parseSshPublicKey(negative)).toThrow(InvalidSshPublicKeyError);

    expect(getGitHubStore(store).sshSigningKeys.all()).toHaveLength(1);
  });

  it("enforces SSH signing key OAuth scopes in strict_scopes mode", async () => {
    const strict = createTestApp({
      strictScopes: true,
      extraTokens: {
        "read-token": ["read:ssh_signing_key"],
        "write-token": ["write:ssh_signing_key"],
        "admin-token": ["admin:ssh_signing_key"],
      },
    });
    const key = ed25519Key();

    // A token without an SSH signing key scope is rejected, and the error names the accepted scopes.
    const missing = await strict.request("/user/ssh_signing_keys", "POST", { key });
    expect(missing.status).toBe(403);
    expect(((await missing.json()) as { message: string }).message).toContain("'write:ssh_signing_key'");
    expect((await strict.request("/user/ssh_signing_keys")).status).toBe(403);

    // read:ssh_signing_key supports reads but not writes.
    expect((await strict.request("/user/ssh_signing_keys", "POST", { key }, "read-token")).status).toBe(403);
    const created = await strict.request("/user/ssh_signing_keys", "POST", { key }, "write-token");
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: number };
    expect((await strict.request("/user/ssh_signing_keys", "GET", undefined, "read-token")).status).toBe(200);
    expect((await strict.request(`/user/ssh_signing_keys/${id}`, "GET", undefined, "read-token")).status).toBe(200);
    // write:ssh_signing_key includes read access.
    expect((await strict.request("/user/ssh_signing_keys", "GET", undefined, "write-token")).status).toBe(200);
    expect((await strict.request(`/user/ssh_signing_keys/${id}`, "GET", undefined, "write-token")).status).toBe(200);

    // Deletion requires admin:ssh_signing_key; read and write scopes are not enough.
    expect((await strict.request(`/user/ssh_signing_keys/${id}`, "DELETE", undefined, "read-token")).status).toBe(403);
    const writeDelete = await strict.request(`/user/ssh_signing_keys/${id}`, "DELETE", undefined, "write-token");
    expect(writeDelete.status).toBe(403);
    const writeDeleteMessage = ((await writeDelete.json()) as { message: string }).message;
    expect(writeDeleteMessage).toContain("'admin:ssh_signing_key'");
    expect(writeDeleteMessage).not.toContain("'write:ssh_signing_key'");
    // The rejected deletes left the key in place.
    expect((await strict.request(`/user/ssh_signing_keys/${id}`, "GET", undefined, "read-token")).status).toBe(200);

    // admin:ssh_signing_key covers reads, writes and deletion.
    expect((await strict.request(`/user/ssh_signing_keys/${id}`, "GET", undefined, "admin-token")).status).toBe(200);
    expect((await strict.request(`/user/ssh_signing_keys/${id}`, "DELETE", undefined, "admin-token")).status).toBe(204);

    // Public key listings stay public in strict mode.
    expect((await strict.app.request(`${base}/users/octocat/ssh_signing_keys`)).status).toBe(200);

    // Permissive mode ignores scopes, so the plain user token still works.
    expect((await request("/user/ssh_signing_keys", "POST", { key })).status).toBe(201);
  });

  it("rejects key-type names that shadow Object prototype properties", async () => {
    for (const type of ["toString", "constructor", "__proto__", "hasOwnProperty", "valueOf"]) {
      expect(() => parseSshPublicKey(`${type} AAAA`)).toThrow(InvalidSshPublicKeyError);
      expect(() => parseSshPublicKey(`${type} AAAA`)).toThrow(/Unsupported SSH public key type/);
      expect((await request("/user/ssh_signing_keys", "POST", { key: `${type} AAAA` })).status).toBe(422);
    }
  });

  it("rejects oversized request bodies before parsing", async () => {
    const key = ed25519Key();
    const padded = `${key} ${"x".repeat(40 * 1024)}`;
    const response = await request("/user/ssh_signing_keys", "POST", { key: padded });
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ message: "Request body too large" });
    expect(getGitHubStore(store).sshSigningKeys.all()).toHaveLength(0);
  });

  it("requires user authentication and returns 404 for unknown users", async () => {
    expect((await app.request(`${base}/user/ssh_signing_keys`)).status).toBe(401);
    expect((await request("/users/missing/ssh_signing_keys")).status).toBe(404);
    expect((await request("/user/ssh_signing_keys", "GET", undefined, "installation-token")).status).toBe(403);
    expect((await request("/user/ssh_signing_keys", "POST", { key: ed25519Key() }, "installation-token")).status).toBe(
      403,
    );
  });

  it("clears SSH signing keys with the store", async () => {
    expect((await request("/user/ssh_signing_keys", "POST", { key: ed25519Key() })).status).toBe(201);
    expect(getGitHubStore(store).sshSigningKeys.all()).toHaveLength(1);
    store.reset();
    expect(getGitHubStore(store).sshSigningKeys.all()).toHaveLength(0);
  });
});
