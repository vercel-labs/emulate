import { createPublicKey } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Hono, Store, WebhookDispatcher } from "@emulators/core";
import { authMiddleware, createApiErrorHandler, createErrorHandler, type TokenMap } from "@emulators/core";
import { githubPlugin, seedFromConfig, type GitHubSeedConfig } from "../index.js";

const base = "http://localhost:4000";

const seedConfig: GitHubSeedConfig = {
  users: [{ login: "octocat" }, { login: "outsider" }],
  orgs: [
    {
      login: "my-org",
      members: [{ login: "octocat", role: "admin" }],
    },
  ],
  repos: [
    { owner: "octocat", name: "hello-world" },
    { owner: "octocat", name: "other" },
    { owner: "my-org", name: "private-repo", private: true },
  ],
};

function createTestApp() {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map([
    ["repro_token", { login: "octocat", id: 1, scopes: ["repo", "admin:org"] }],
    ["outsider_token", { login: "outsider", id: 2, scopes: ["repo"] }],
  ]);

  const app = new Hono();
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use("*", authMiddleware(tokenMap));
  githubPlugin.register(app as any, store, webhooks, base, tokenMap);
  githubPlugin.seed?.(store, base);
  seedFromConfig(store, base, seedConfig);

  return { app, store };
}

function authHeaders(token = "repro_token"): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

function expectCurve25519PublicKey(key: string): void {
  const raw = Buffer.from(key, "base64");
  expect(raw).toHaveLength(32);
  expect(raw.toString("base64")).toBe(key);
  const spki = Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), raw]);
  const imported = createPublicKey({ key: spki, format: "der", type: "spki" });
  expect(imported.asymmetricKeyType).toBe("x25519");
}

describe("GitHub Actions secrets public keys", () => {
  it("returns a stable repository public key", async () => {
    const { app, store } = createTestApp();
    const path = `${base}/repos/octocat/hello-world/actions/secrets/public-key`;

    const first = await app.request(path, { headers: authHeaders() });
    expect(first.status).toBe(200);
    const body = (await first.json()) as { key_id: string; key: string };
    expect(body.key_id).toMatch(/^\d{18}$/);
    expectCurve25519PublicKey(body.key);
    expect(Object.keys(body).sort()).toEqual(["key", "key_id"]);

    const second = await app.request(path, { headers: authHeaders() });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(body);

    store.reset();
    githubPlugin.seed?.(store, base);
    seedFromConfig(store, base, seedConfig);
    const afterReset = await app.request(path, { headers: authHeaders() });
    expect(afterReset.status).toBe(200);
    expect(await afterReset.json()).toEqual(body);
  });

  it("uses a different key for each repository and organization", async () => {
    const { app } = createTestApp();

    const repo = await app.request(`${base}/repos/octocat/hello-world/actions/secrets/public-key`, {
      headers: authHeaders(),
    });
    const other = await app.request(`${base}/repos/octocat/other/actions/secrets/public-key`, {
      headers: authHeaders(),
    });
    const org = await app.request(`${base}/orgs/my-org/actions/secrets/public-key`, {
      headers: authHeaders(),
    });

    expect(repo.status).toBe(200);
    expect(other.status).toBe(200);
    expect(org.status).toBe(200);
    const repoBody = (await repo.json()) as { key_id: string; key: string };
    const otherBody = (await other.json()) as { key_id: string; key: string };
    const orgBody = (await org.json()) as { key_id: string; key: string };
    expectCurve25519PublicKey(otherBody.key);
    expectCurve25519PublicKey(orgBody.key);
    expect(otherBody).not.toEqual(repoBody);
    expect(orgBody).not.toEqual(repoBody);
    expect(orgBody.key_id).toMatch(/^\d{18}$/);
  });

  it("hides missing repositories and restricts organization keys to admins", async () => {
    const { app } = createTestApp();

    const missingRepo = await app.request(`${base}/repos/octocat/missing/actions/secrets/public-key`, {
      headers: authHeaders(),
    });
    expect(missingRepo.status).toBe(404);

    const privateRepo = await app.request(`${base}/repos/my-org/private-repo/actions/secrets/public-key`, {
      headers: authHeaders("outsider_token"),
    });
    expect(privateRepo.status).toBe(404);

    const ownerPrivate = await app.request(`${base}/repos/my-org/private-repo/actions/secrets/public-key`, {
      headers: authHeaders(),
    });
    expect(ownerPrivate.status).toBe(200);

    const missingOrg = await app.request(`${base}/orgs/missing/actions/secrets/public-key`, {
      headers: authHeaders(),
    });
    expect(missingOrg.status).toBe(404);

    const anonymousOrg = await app.request(`${base}/orgs/my-org/actions/secrets/public-key`);
    expect(anonymousOrg.status).toBe(401);

    const outsiderOrg = await app.request(`${base}/orgs/my-org/actions/secrets/public-key`, {
      headers: authHeaders("outsider_token"),
    });
    expect(outsiderOrg.status).toBe(403);
  });
});
