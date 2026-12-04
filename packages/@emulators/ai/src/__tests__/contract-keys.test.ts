import { createHash } from "node:crypto";
import { createServer } from "@emulators/core";
import { describe, expect, it } from "vitest";
import { AiConfigError } from "../errors.js";
import { aiPlugin, seedFromConfig, type AiSeedConfig } from "../index.js";
import { parseConfig } from "../rules.js";

const origin = "http://localhost:4000";

type App = ReturnType<typeof createServer>["app"];

interface KeyRecord {
  hash: string;
  name: string;
  label: string;
  disabled: boolean;
  limit: number | null;
  limit_remaining: number | null;
  limit_reset: string | null;
  include_byok_in_limit: boolean;
  usage: number;
  created_at: string;
  updated_at: string | null;
  expires_at: string | null;
  workspace_id: string;
  creator_user_id: string | null;
  external_user: string | null;
}

interface KeyError {
  error: { code: number; message: string };
}

function createApp(seed: AiSeedConfig = {}): App {
  const server = createServer(aiPlugin, { baseUrl: origin });
  seedFromConfig(server.store, origin, seed);
  return server.app;
}

function send(app: App, method: string, path: string, body?: unknown, token?: string): Promise<Response> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  return app.request(`${origin}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

describe("OpenRouter API keys", () => {
  it("creates a key once, returns its secret only in the create response, and resolves it from /key", async () => {
    const app = createApp();

    const created = await send(app, "POST", "/api/v1/keys", {
      name: "tenant-key",
      limit: 10,
      limit_reset: "monthly",
      include_byok_in_limit: true,
    });

    expect(created.status).toBe(201);
    const body = await json<{ data: KeyRecord; key: string }>(created);
    expect(body.key).toMatch(/^sk-or-v1-[0-9a-f]{64}$/);
    expect(body.data.hash).toBe(sha256(body.key));
    expect(body.data.name).toBe("tenant-key");
    expect(body.data.label).toContain("...");
    expect(body.data.label).not.toBe(body.key);
    expect(body.data).toMatchObject({
      disabled: false,
      limit: 10,
      limit_remaining: 10,
      limit_reset: "monthly",
      include_byok_in_limit: true,
      usage: 0,
      expires_at: null,
      external_user: null,
    });
    expect(body.data.created_at).toBeTypeOf("string");
    expect(body.data.updated_at).toBeNull();

    const current = await send(app, "GET", "/api/v1/key", undefined, body.key);
    expect(current.status).toBe(200);
    const info = await json<{ data: Record<string, unknown> }>(current);
    expect(info.data).toMatchObject({
      label: body.data.label,
      limit: 10,
      limit_remaining: 10,
      limit_reset: "monthly",
      usage: 0,
      is_free_tier: false,
      is_management_key: false,
      is_provisioning_key: false,
    });
    expect((info.data.rate_limit as Record<string, unknown>).requests).toBe(1000);

    const list = await send(app, "GET", "/api/v1/keys", undefined, "test");
    expect(list.status).toBe(200);
    const listed = await json<{ data: KeyRecord[] }>(list);
    expect(listed.data).toHaveLength(1);
    expect(listed.data[0]).toEqual(body.data);
    expect(JSON.stringify(listed)).not.toContain(body.key);

    const anonymous = await send(app, "GET", "/api/v1/key");
    expect(anonymous.status).toBe(401);
    expect(await json<KeyError>(anonymous)).toEqual({
      error: { code: 401, message: "Missing Authentication header" },
    });

    const unknown = await json<{ data: Record<string, unknown> }>(
      await send(app, "GET", "/api/v1/key", undefined, "any-token"),
    );
    expect(unknown.data).toMatchObject({ label: "any-token", limit: null, is_management_key: false });
  });

  it("lists seeded keys with disabled, expired, workspace, and offset filters", async () => {
    const app = createApp({
      keys: [
        { name: "alpha", key: "tenant-alpha-key", limit: 5 },
        { name: "beta", key: "tenant-beta-key", disabled: true },
        { name: "gamma", key: "tenant-gamma-key", expires_at: "2020-01-01T00:00:00Z" },
        { name: "delta", key: "tenant-delta-key", workspace_id: "workspace-2" },
      ],
    });

    const defaults = await json<{ data: KeyRecord[] }>(await send(app, "GET", "/api/v1/keys", undefined, "test"));
    expect(defaults.data.map((key) => key.name)).toEqual(["alpha", "delta"]);

    const disabled = await json<{ data: KeyRecord[] }>(
      await send(app, "GET", "/api/v1/keys?include_disabled=true", undefined, "test"),
    );
    expect(disabled.data.map((key) => key.name)).toEqual(["alpha", "beta", "delta"]);

    const expired = await json<{ data: KeyRecord[] }>(
      await send(app, "GET", "/api/v1/keys?include_expired=true", undefined, "test"),
    );
    expect(expired.data.map((key) => key.name)).toEqual(["alpha", "gamma", "delta"]);

    const both = await json<{ data: KeyRecord[] }>(
      await send(app, "GET", "/api/v1/keys?include_disabled=true&include_expired=true&offset=1", undefined, "test"),
    );
    expect(both.data.map((key) => key.name)).toEqual(["beta", "gamma", "delta"]);

    const scoped = await json<{ data: KeyRecord[] }>(
      await send(app, "GET", "/api/v1/keys?workspace_id=workspace-2", undefined, "test"),
    );
    expect(scoped.data.map((key) => key.name)).toEqual(["delta"]);

    const invalidOffset = await send(app, "GET", "/api/v1/keys?offset=-1", undefined, "test");
    expect(invalidOffset.status).toBe(400);
    expect((await json<KeyError>(invalidOffset)).error.code).toBe(400);
  });

  it("retrieves, updates, and deletes a key by hash", async () => {
    const app = createApp();
    const created = await json<{ data: KeyRecord; key: string }>(
      await send(app, "POST", "/api/v1/keys", { name: "tenant-key", limit: 10 }),
    );

    const fetched = await send(app, "GET", `/api/v1/keys/${created.data.hash}`, undefined, "test");
    expect(fetched.status).toBe(200);
    expect((await json<{ data: KeyRecord }>(fetched)).data.name).toBe("tenant-key");

    const patched = await send(
      app,
      "PATCH",
      `/api/v1/keys/${created.data.hash}`,
      { name: "renamed-key", disabled: true, limit: 20, limit_reset: "daily" },
      "test",
    );
    expect(patched.status).toBe(200);
    const updated = await json<{ data: KeyRecord }>(patched);
    expect(updated.data).toMatchObject({
      name: "renamed-key",
      label: created.data.label,
      disabled: true,
      limit: 20,
      limit_remaining: 20,
      limit_reset: "daily",
    });
    expect(updated.data.updated_at).toBeTypeOf("string");

    const deleted = await send(app, "DELETE", `/api/v1/keys/${created.data.hash}`, undefined, "test");
    expect(deleted.status).toBe(200);
    expect(await json<{ deleted: boolean }>(deleted)).toEqual({ deleted: true });

    const missing = await send(app, "GET", `/api/v1/keys/${created.data.hash}`, undefined, "test");
    expect(missing.status).toBe(404);
    expect(await json<KeyError>(missing)).toEqual({ error: { code: 404, message: "Resource not found" } });
  });

  it("rejects invalid bodies, empty updates, and unknown hashes in the OpenRouter error envelope", async () => {
    const app = createApp();

    for (const body of [
      {},
      { name: "" },
      { name: "x", limit: -1 },
      { name: "x", limit: 1_000_000 },
      { name: "x", limit_reset: "yearly" },
      { name: "x", expires_at: "not-a-date" },
    ]) {
      const response = await send(app, "POST", "/api/v1/keys", body);
      expect(response.status).toBe(400);
      expect((await json<KeyError>(response)).error.code).toBe(400);
    }

    const empty = await send(app, "PATCH", "/api/v1/keys/missing-hash", {}, "test");
    expect(empty.status).toBe(404);

    const created = await json<{ data: KeyRecord }>(await send(app, "POST", "/api/v1/keys", { name: "x" }));
    const noFields = await send(app, "PATCH", `/api/v1/keys/${created.data.hash}`, { ignored: true }, "test");
    expect(noFields.status).toBe(400);
    expect(await json<KeyError>(noFields)).toEqual({
      error: { code: 400, message: "No update fields provided" },
    });

    const unknown = await send(app, "DELETE", "/api/v1/keys/missing-hash", undefined, "test");
    expect(unknown.status).toBe(404);
  });

  it("separates the management key from provisioned keys when one is seeded", async () => {
    const app = createApp({
      managementKey: "mgmt-key",
      keys: [{ name: "tenant", key: "tenant-key", limit: 5 }],
    });

    const anonymous = await send(app, "POST", "/api/v1/keys", { name: "new-key" });
    expect(anonymous.status).toBe(401);
    expect(await json<KeyError>(anonymous)).toEqual({
      error: { code: 401, message: "Missing Authentication header" },
    });

    const provisioned = await send(app, "POST", "/api/v1/keys", { name: "new-key" }, "tenant-key");
    expect(provisioned.status).toBe(403);
    expect(await json<KeyError>(provisioned)).toEqual({
      error: { code: 403, message: "Only management keys can perform this operation" },
    });

    const management = await send(app, "POST", "/api/v1/keys", { name: "new-key" }, "mgmt-key");
    expect(management.status).toBe(201);

    const managementInfo = await json<{ data: Record<string, unknown> }>(
      await send(app, "GET", "/api/v1/key", undefined, "mgmt-key"),
    );
    expect(managementInfo.data).toMatchObject({ is_management_key: true, is_provisioning_key: true });

    const tenantInfo = await json<{ data: Record<string, unknown> }>(
      await send(app, "GET", "/api/v1/key", undefined, "tenant-key"),
    );
    expect(tenantInfo.data).toMatchObject({ is_management_key: false, is_provisioning_key: false, limit: 5 });
  });

  it("keeps seeded keys across a reset and clears keys created at runtime", async () => {
    const app = createApp({ keys: [{ name: "seed-key", key: "seed-token", limit: 3 }] });

    const created = await json<{ data: KeyRecord; key: string }>(
      await send(app, "POST", "/api/v1/keys", { name: "runtime-key" }, "test"),
    );
    expect((await send(app, "GET", "/api/v1/keys", undefined, "test")).status).toBe(200);

    expect((await send(app, "POST", "/_ai/reset")).status).toBe(200);

    const list = await json<{ data: KeyRecord[] }>(await send(app, "GET", "/api/v1/keys", undefined, "test"));
    expect(list.data.map((key) => key.name)).toEqual(["seed-key"]);

    const gone = await send(app, "GET", `/api/v1/keys/${created.data.hash}`, undefined, "test");
    expect(gone.status).toBe(404);

    const seeded = await json<{ data: Record<string, unknown> }>(
      await send(app, "GET", "/api/v1/key", undefined, "seed-token"),
    );
    expect(seeded.data).toMatchObject({ label: "seed-token", limit: 3 });
  });

  it("keeps the management key and seeded keys when the rules are replaced", async () => {
    const app = createApp({
      managementKey: "mgmt-key",
      keys: [{ name: "tenant", key: "tenant-key" }],
    });

    const rules = await json<Record<string, unknown>>(await send(app, "GET", "/_ai/rules"));
    expect((await send(app, "PUT", "/_ai/rules", rules)).status).toBe(200);

    const anonymous = await send(app, "POST", "/api/v1/keys", { name: "round-trip" });
    expect(anonymous.status).toBe(401);
    expect(await json<KeyError>(anonymous)).toEqual({
      error: { code: 401, message: "Missing Authentication header" },
    });
    expect((await send(app, "POST", "/api/v1/keys", { name: "round-trip" }, "tenant-key")).status).toBe(403);
    expect((await send(app, "POST", "/api/v1/keys", { name: "round-trip" }, "mgmt-key")).status).toBe(201);

    const injected = {
      rules: [],
      managementKey: "override",
      keys: [{ name: "injected", key: "injected-key" }],
    };
    expect((await send(app, "PUT", "/_ai/rules", injected)).status).toBe(200);
    expect((await send(app, "POST", "/api/v1/keys", { name: "rules-only" })).status).toBe(401);
    expect((await send(app, "POST", "/api/v1/keys", { name: "rules-only" }, "override")).status).toBe(403);
    expect((await send(app, "POST", "/api/v1/keys", { name: "rules-only" }, "mgmt-key")).status).toBe(201);

    expect((await send(app, "POST", "/_ai/reset")).status).toBe(200);
    expect((await send(app, "POST", "/api/v1/keys", { name: "seeded" })).status).toBe(401);
    expect((await send(app, "POST", "/api/v1/keys", { name: "seeded" }, "injected-key")).status).toBe(403);
    expect((await send(app, "POST", "/api/v1/keys", { name: "seeded" }, "tenant-key")).status).toBe(403);
    expect((await send(app, "POST", "/api/v1/keys", { name: "seeded" }, "mgmt-key")).status).toBe(201);

    const listed = await json<{ data: KeyRecord[] }>(
      await send(app, "GET", "/api/v1/keys", undefined, "mgmt-key"),
    );
    expect(listed.data.map((key) => key.name)).toEqual(["tenant", "seeded"]);
  });

  it("validates seeded keys at startup with their config path", () => {
    expect(() => parseConfig({ keys: [{ name: "x", limit_reset: "yearly" }] })).toThrow(AiConfigError);
    expect(() => parseConfig({ keys: [{ name: "x", limit_reset: "yearly" }] })).toThrow(
      "keys[0].limit_reset: expected one of daily, weekly, monthly, or null",
    );
    expect(() => parseConfig({ keys: [{ name: "", key: "x" }] })).toThrow("keys[0].name: expected a non-empty string");
    expect(() => parseConfig({ keys: [{ name: "x", extra: true }] })).toThrow('keys[0]: unknown key "extra"');
    expect(() => parseConfig({ managementKey: "" })).toThrow("managementKey: expected a non-empty string");
  });

  it("caps the retained key count and rejects oversized string fields", async () => {
    const seeds = Array.from({ length: 1000 }, (_, index) => ({
      name: `capped-${index}`,
      key: `capped-token-${index}`,
    }));
    const app = createApp({ keys: seeds });

    const rejected = await send(app, "POST", "/api/v1/keys", { name: "one-too-many" });
    expect(rejected.status).toBe(429);
    const failure = await json<KeyError>(rejected);
    expect(failure.error.code).toBe(429);
    expect(failure.error.message).toContain("at most 1000 API keys");

    const lastPage = await json<{ data: KeyRecord[] }>(
      await send(app, "GET", "/api/v1/keys?offset=900", undefined, "test"),
    );
    expect(lastPage.data).toHaveLength(100);
    const beyondLast = await json<{ data: KeyRecord[] }>(
      await send(app, "GET", "/api/v1/keys?offset=1000", undefined, "test"),
    );
    expect(beyondLast.data).toHaveLength(0);

    const fresh = createApp();
    const oversized = [
      { name: "x".repeat(257) },
      { name: "ok", workspace_id: "w".repeat(256) },
      { name: "ok", creator_user_id: "c".repeat(256) },
      { name: "ok", external: { user: "u".repeat(513) } },
    ];
    for (const body of oversized) {
      const response = await send(fresh, "POST", "/api/v1/keys", body);
      expect(response.status).toBe(400);
      expect((await json<KeyError>(response)).error.code).toBe(400);
    }
    const listed = await json<{ data: KeyRecord[] }>(await send(fresh, "GET", "/api/v1/keys", undefined, "test"));
    expect(listed.data).toHaveLength(0);
  });

  it("stores expires_at in canonical ISO form and rejects padded, invalid, or oversized values", async () => {
    const app = createApp();

    const created = await send(app, "POST", "/api/v1/keys", {
      name: "expiring",
      expires_at: "  2030-01-02T03:04:05Z  ",
    });
    expect(created.status).toBe(201);
    const body = await json<{ data: KeyRecord; key: string }>(created);
    expect(body.data.expires_at).toBe("2030-01-02T03:04:05.000Z");

    const fetched = await json<{ data: KeyRecord }>(
      await send(app, "GET", `/api/v1/keys/${body.data.hash}`, undefined, "test"),
    );
    expect(fetched.data.expires_at).toBe(new Date("2030-01-02T03:04:05Z").toISOString());

    for (const expires_at of ["", "   ", "not-a-date", "2020-13-45T99:99:99Z", "9".repeat(65)]) {
      const response = await send(app, "POST", "/api/v1/keys", { name: "bad-expiry", expires_at });
      expect(response.status).toBe(400);
      expect((await json<KeyError>(response)).error.code).toBe(400);
    }
  });

  it("pages matching keys in slices of at most 100 without overlap", async () => {
    const seeds = Array.from({ length: 105 }, (_, index) => ({ name: `paged-${index}` }));
    const app = createApp({ keys: seeds });

    const first = await json<{ data: KeyRecord[] }>(await send(app, "GET", "/api/v1/keys?offset=0", undefined, "test"));
    const second = await json<{ data: KeyRecord[] }>(
      await send(app, "GET", "/api/v1/keys?offset=100", undefined, "test"),
    );

    expect(first.data).toHaveLength(100);
    expect(second.data).toHaveLength(5);
    const firstNames = first.data.map((key) => key.name);
    const secondNames = second.data.map((key) => key.name);
    expect(secondNames.some((name) => firstNames.includes(name))).toBe(false);
    expect(new Set([...firstNames, ...secondNames]).size).toBe(105);
  });

  it("validates every supplied PATCH field before mutating the stored key", async () => {
    const app = createApp();
    const created = await json<{ data: KeyRecord }>(
      await send(app, "POST", "/api/v1/keys", {
        name: "atomic-key",
        limit: 10,
        expires_at: "2030-01-01T00:00:00Z",
      }),
    );

    for (const patch of [
      { name: "renamed-key", limit: -1 },
      { name: "renamed-key", limit_reset: "yearly" },
      { disabled: true, include_byok_in_limit: "yes" },
      { workspace_id: "w".repeat(256), name: "renamed-key" },
    ]) {
      const response = await send(app, "PATCH", `/api/v1/keys/${created.data.hash}`, patch, "test");
      expect(response.status).toBe(400);
      expect((await json<KeyError>(response)).error.code).toBe(400);
    }

    const fetched = await json<{ data: KeyRecord }>(
      await send(app, "GET", `/api/v1/keys/${created.data.hash}`, undefined, "test"),
    );
    expect(fetched.data).toMatchObject({
      name: "atomic-key",
      limit: 10,
      disabled: false,
      include_byok_in_limit: false,
      workspace_id: "default",
      expires_at: "2030-01-01T00:00:00.000Z",
      updated_at: null,
    });
  });

  it("leaves an existing key's expires_at unchanged because PATCH cannot update it", async () => {
    const app = createApp();
    const created = await json<{ data: KeyRecord }>(
      await send(app, "POST", "/api/v1/keys", { name: "fixed-expiry", expires_at: "2030-01-01T00:00:00Z" }),
    );
    const path = `/api/v1/keys/${created.data.hash}`;

    const alone = await send(app, "PATCH", path, { expires_at: "2031-06-07T08:09:10Z" }, "test");
    expect(alone.status).toBe(400);
    expect(await json<KeyError>(alone)).toEqual({
      error: { code: 400, message: "No update fields provided" },
    });

    const alongside = await send(app, "PATCH", path, { name: "renamed-key", expires_at: null }, "test");
    expect(alongside.status).toBe(200);
    const patched = await json<{ data: KeyRecord }>(alongside);
    expect(patched.data).toMatchObject({ name: "renamed-key", expires_at: "2030-01-01T00:00:00.000Z" });

    const fetched = await json<{ data: KeyRecord }>(await send(app, "GET", path, undefined, "test"));
    expect(fetched.data).toMatchObject({ name: "renamed-key", expires_at: "2030-01-01T00:00:00.000Z" });
  });
});
