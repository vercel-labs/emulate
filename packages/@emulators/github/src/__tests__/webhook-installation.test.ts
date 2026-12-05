import { createHmac, generateKeyPairSync, sign } from "crypto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "@emulators/core";
import { Store, WebhookDispatcher } from "@emulators/core";
import { authMiddleware, createApiErrorHandler, createErrorHandler, type TokenMap } from "@emulators/core";
import { githubPlugin, seedFromConfig, getGitHubStore, materializeGitHubSeedConfig, prepareSeed } from "../index.js";

const base = "http://localhost:4000";

function createTestApp(seedConfig?: Parameters<typeof seedFromConfig>[2]) {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map();
  tokenMap.set("test-token", { login: "octocat", id: 1, scopes: ["repo", "user", "admin:org", "admin:repo_hook"] });

  const app = new Hono();
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use(
    "*",
    authMiddleware(tokenMap, (appId) => {
      const gh = getGitHubStore(store);
      const ghApp = gh.apps.all().find((a) => a.app_id === appId);
      if (!ghApp) return null;
      return { privateKey: ghApp.private_key, slug: ghApp.slug, name: ghApp.name };
    }),
  );
  githubPlugin.register(app as any, store, webhooks, base, tokenMap);
  githubPlugin.seed?.(store, base);
  seedFromConfig(
    store,
    base,
    seedConfig ?? {
      users: [{ login: "octocat" }],
      repos: [{ owner: "octocat", name: "hello-world" }],
    },
  );

  return { app, store, webhooks, tokenMap };
}

function createAppJwt(appId: string, privateKey: string): string {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const payload = { iat: nowSeconds - 60, exp: nowSeconds + 9 * 60, iss: appId };
  const unsigned = `${base64UrlJson(header)}.${base64UrlJson(payload)}`;
  return `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), privateKey).toString("base64url")}`;
}

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function authHeaders(): Record<string, string> {
  return { Authorization: "Bearer test-token" };
}

describe("GitHub App seed materialization", () => {
  it("keeps restored keys and reports newly generated App keys", async () => {
    const restored = await materializeGitHubSeedConfig({ apps: [{ app_id: 9, slug: "restored", name: "Restored" }] });
    const restoredSecret = {
      kind: "github.app_private_key" as const,
      id: "9",
      label: "Restored",
      value: restored.config.apps![0]!.private_key!,
    };

    const prepared = await prepareSeed(
      {
        apps: [
          { app_id: 9, slug: "restored", name: "Restored" },
          { app_id: 10, slug: "new", name: "New" },
        ],
      },
      [restoredSecret],
    );

    expect(prepared.generatedSecrets).toEqual([
      restoredSecret,
      expect.objectContaining({ kind: "github.app_private_key", id: "10", label: "New" }),
    ]);
  });

  it("generates omitted keys without changing explicit keys", async () => {
    const explicitKey = "explicit-key-bytes";
    const seed = {
      apps: [
        { app_id: 10, slug: "generated", name: "Generated" },
        { app_id: 11, slug: "explicit", name: "Explicit", private_key: explicitKey },
        { app_id: 12, slug: "generated-second", name: "Generated Second" },
      ],
    };

    const materialized = await materializeGitHubSeedConfig(seed);

    expect(seed.apps[0]).not.toHaveProperty("private_key");
    expect(materialized.config.apps?.[0]?.private_key).toMatch(/^-----BEGIN RSA PRIVATE KEY-----/);
    expect(materialized.config.apps?.[1]?.private_key).toBe(explicitKey);
    expect(materialized.config.apps?.[2]?.private_key).toMatch(/^-----BEGIN RSA PRIVATE KEY-----/);
    expect(materialized.config.apps?.map((app) => app.slug)).toEqual(["generated", "explicit", "generated-second"]);
    expect(materialized.generatedPrivateKeys).toEqual([
      expect.objectContaining({
        app_id: 10,
        slug: "generated",
        private_key: materialized.config.apps?.[0]?.private_key,
      }),
      expect.objectContaining({
        app_id: 12,
        slug: "generated-second",
        private_key: materialized.config.apps?.[2]?.private_key,
      }),
    ]);
  });

  it.each([
    {
      name: "app ID",
      apps: [
        { app_id: 20, slug: "generated", name: "Generated" },
        { app_id: 21, slug: "explicit", name: "Explicit", private_key: "explicit-key" },
        { app_id: 20, slug: "duplicate-last", name: "Duplicate Last" },
      ],
      message: "Duplicate GitHub App app_id: 20",
    },
    {
      name: "slug",
      apps: [
        { app_id: 22, slug: "duplicate", name: "Generated" },
        { app_id: 23, slug: "explicit", name: "Explicit", private_key: "explicit-key" },
        { app_id: 24, slug: "duplicate", name: "Duplicate Last" },
      ],
      message: 'Duplicate GitHub App slug: "duplicate"',
    },
  ])("rejects a duplicate $name before generating keys", async ({ apps, message }) => {
    const timer = vi.fn();
    setTimeout(timer, 0);

    await expect(materializeGitHubSeedConfig({ apps })).rejects.toThrow(message);
    expect(timer).not.toHaveBeenCalled();

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(timer).toHaveBeenCalled();
  });

  it("yields the event loop while generating multiple keys", async () => {
    let timerRan = false;
    setTimeout(() => {
      timerRan = true;
    }, 0);

    const materialized = await materializeGitHubSeedConfig({
      apps: Array.from({ length: 4 }, (_, index) => ({
        app_id: 30 + index,
        slug: `async-${index}`,
        name: `Async ${index}`,
      })),
    });

    expect(timerRan).toBe(true);
    expect(materialized.generatedPrivateKeys).toHaveLength(4);
  });

  it("requires direct seed callers to provide a private key", () => {
    const store = new Store();
    githubPlugin.seed?.(store, base);

    expect(() =>
      seedFromConfig(store, base, {
        users: [{ login: "should-not-exist" }],
        apps: [{ app_id: 12, slug: "missing", name: "Missing" }],
      }),
    ).toThrow("requires private_key when seedFromConfig is called directly");
    expect(getGitHubStore(store).users.findOneBy("login", "should-not-exist")).toBeUndefined();
  });
});

describe("webhook installation enrichment", () => {
  const mockFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });

  beforeEach(() => {
    mockFetch.mockClear();
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("includes installation in webhook payload when an app is installed on the repo", async () => {
    const { app, webhooks } = createTestApp({
      users: [{ login: "octocat" }],
      repos: [{ owner: "octocat", name: "hello-world" }],
      apps: [
        {
          app_id: 100,
          slug: "test-app",
          name: "Test App",
          private_key: "fake-key",
          events: ["issues"],
          installations: [
            {
              installation_id: 42,
              account: "octocat",
              repository_selection: "all",
            },
          ],
        },
      ],
    });

    webhooks.register({
      url: "https://hooks.example/receiver",
      events: ["issues"],
      active: true,
      owner: "octocat",
      repo: "hello-world",
    });

    await app.request(`${base}/repos/octocat/hello-world/issues`, {
      method: "POST",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Test issue" }),
    });

    expect(mockFetch).toHaveBeenCalled();
    const [, init] = mockFetch.mock.calls[0]!;
    const body = JSON.parse((init as RequestInit).body as string);
    const headers = (init as RequestInit).headers as Record<string, string>;
    expect(body.installation).toBeDefined();
    expect(body.installation.id).toBe(42);
    expect(body.installation.node_id).toBeTruthy();
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["X-GitHub-Event"]).toBe("issues");
    expect(headers["X-GitHub-Delivery"]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("does not include installation when no app is installed", async () => {
    const { app, webhooks } = createTestApp({
      users: [{ login: "octocat" }],
      repos: [{ owner: "octocat", name: "hello-world" }],
    });

    webhooks.register({
      url: "https://hooks.example/receiver",
      events: ["issues"],
      active: true,
      owner: "octocat",
      repo: "hello-world",
    });

    await app.request(`${base}/repos/octocat/hello-world/issues`, {
      method: "POST",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ title: "No app issue" }),
    });

    expect(mockFetch).toHaveBeenCalled();
    const [, init] = mockFetch.mock.calls[0]!;
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.installation).toBeUndefined();
  });

  it("skips installation when the app does not subscribe to the event", async () => {
    const { app, webhooks } = createTestApp({
      users: [{ login: "octocat" }],
      repos: [{ owner: "octocat", name: "hello-world" }],
      apps: [
        {
          app_id: 200,
          slug: "push-only-app",
          name: "Push Only",
          private_key: "fake-key",
          events: ["push"],
          installations: [
            {
              installation_id: 77,
              account: "octocat",
              repository_selection: "all",
            },
          ],
        },
      ],
    });

    webhooks.register({
      url: "https://hooks.example/receiver",
      events: ["issues"],
      active: true,
      owner: "octocat",
      repo: "hello-world",
    });

    await app.request(`${base}/repos/octocat/hello-world/issues`, {
      method: "POST",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Not subscribed" }),
    });

    expect(mockFetch).toHaveBeenCalled();
    const [, init] = mockFetch.mock.calls[0]!;
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.installation).toBeUndefined();
  });

  it("includes installation in pull_request webhook on merge", async () => {
    const { app, webhooks } = createTestApp({
      users: [{ login: "octocat" }],
      repos: [{ owner: "octocat", name: "hello-world" }],
      apps: [
        {
          app_id: 300,
          slug: "pr-app",
          name: "PR App",
          private_key: "fake-key",
          events: ["pull_request"],
          installations: [
            {
              installation_id: 1,
              account: "octocat",
              repository_selection: "all",
            },
          ],
        },
      ],
    });

    webhooks.register({
      url: "https://hooks.example/receiver",
      events: ["pull_request"],
      active: true,
      owner: "octocat",
      repo: "hello-world",
    });

    const createRes = await app.request(`${base}/repos/octocat/hello-world/pulls`, {
      method: "POST",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ title: "feat: test", head: "feature", base: "main" }),
    });
    expect(createRes.status).toBe(201);

    mockFetch.mockClear();

    const prData = (await createRes.json()) as { number: number };
    const mergeRes = await app.request(`${base}/repos/octocat/hello-world/pulls/${prData.number}/merge`, {
      method: "PUT",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(mergeRes.status).toBe(200);

    expect(mockFetch).toHaveBeenCalled();
    const [, init] = mockFetch.mock.calls[0]!;
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.action).toBe("closed");
    expect(body.pull_request.merged).toBe(true);
    expect(body.installation).toBeDefined();
    expect(body.installation.id).toBe(1);
  });

  it("respects selected repository_selection", async () => {
    const { app, store, webhooks } = createTestApp({
      users: [{ login: "octocat" }],
      repos: [
        { owner: "octocat", name: "included-repo" },
        { owner: "octocat", name: "excluded-repo" },
      ],
      apps: [
        {
          app_id: 400,
          slug: "selective-app",
          name: "Selective App",
          private_key: "fake-key",
          events: ["issues"],
          installations: [
            {
              installation_id: 88,
              account: "octocat",
              repository_selection: "selected",
              repositories: ["included-repo"],
            },
          ],
        },
      ],
    });

    webhooks.register({
      url: "https://hooks.example/included",
      events: ["issues"],
      active: true,
      owner: "octocat",
      repo: "included-repo",
    });
    webhooks.register({
      url: "https://hooks.example/excluded",
      events: ["issues"],
      active: true,
      owner: "octocat",
      repo: "excluded-repo",
    });

    await app.request(`${base}/repos/octocat/hello-world/issues`, {
      method: "POST",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ title: "noop" }),
    });
    mockFetch.mockClear();

    await app.request(`${base}/repos/octocat/included-repo/issues`, {
      method: "POST",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Included" }),
    });

    const includedCall = mockFetch.mock.calls.find((c) => c[0] === "https://hooks.example/included");
    expect(includedCall).toBeDefined();
    const includedBody = JSON.parse((includedCall![1] as RequestInit).body as string);
    expect(includedBody.installation).toBeDefined();
    expect(includedBody.installation.id).toBe(88);

    mockFetch.mockClear();

    await app.request(`${base}/repos/octocat/excluded-repo/issues`, {
      method: "POST",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Excluded" }),
    });

    const excludedCall = mockFetch.mock.calls.find((c) => c[0] === "https://hooks.example/excluded");
    expect(excludedCall).toBeDefined();
    const excludedBody = JSON.parse((excludedCall![1] as RequestInit).body as string);
    expect(excludedBody.installation).toBeUndefined();
  });

  it("uses the same GUID for a repo webhook delivery header and its stored delivery record", async () => {
    const { app } = createTestApp();

    const hookResponse = await app.request(`${base}/repos/octocat/hello-world/hooks`, {
      method: "POST",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "web",
        events: ["issues"],
        config: { url: "https://hooks.example/guid-delivery" },
      }),
    });
    expect(hookResponse.status).toBe(201);
    const hook = (await hookResponse.json()) as { id: number };

    await app.request(`${base}/repos/octocat/hello-world/issues`, {
      method: "POST",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ title: "GUID delivery" }),
    });

    const deliveryCall = mockFetch.mock.calls.find((c) => c[0] === "https://hooks.example/guid-delivery");
    expect(deliveryCall).toBeDefined();
    const deliveredHeaders = (deliveryCall![1] as RequestInit).headers as Record<string, string>;
    const guidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    expect(deliveredHeaders["X-GitHub-Delivery"]).toMatch(guidPattern);

    const listResponse = await app.request(`${base}/repos/octocat/hello-world/hooks/${hook.id}/deliveries`, {
      headers: authHeaders(),
    });
    expect(listResponse.status).toBe(200);
    const deliveries = (await listResponse.json()) as Array<{ id: number; guid: string; url: string }>;
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.guid).toMatch(guidPattern);
    expect(deliveries[0]!.guid).toBe(deliveredHeaders["X-GitHub-Delivery"]);
    expect(deliveries[0]!.url).toBe(
      `${base}/repos/octocat/hello-world/hooks/${hook.id}/deliveries/${deliveries[0]!.id}`,
    );

    const detailResponse = await app.request(
      `${base}/repos/octocat/hello-world/hooks/${hook.id}/deliveries/${deliveries[0]!.id}`,
      { headers: authHeaders() },
    );
    expect(detailResponse.status).toBe(200);
    expect(((await detailResponse.json()) as { guid: string }).guid).toBe(deliveries[0]!.guid);
  });

  it("keeps delivery GUIDs globally unique across instances and resets while matching the stored guid", async () => {
    const guidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    const hookUrl = (suffix: string) => `https://hooks.example/unique-guid-${suffix}`;

    async function createHook(app: ReturnType<typeof createTestApp>["app"], url: string) {
      const response = await app.request(`${base}/repos/octocat/hello-world/hooks`, {
        method: "POST",
        headers: { ...authHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ name: "web", events: ["issues"], config: { url } }),
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { id: number }).id;
    }

    async function deliver(app: ReturnType<typeof createTestApp>["app"], hookId: number, url: string) {
      mockFetch.mockClear();
      await app.request(`${base}/repos/octocat/hello-world/issues`, {
        method: "POST",
        headers: { ...authHeaders(), "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Unique GUID" }),
      });

      const deliveryCall = mockFetch.mock.calls.find((c) => c[0] === url);
      expect(deliveryCall).toBeDefined();
      const headerGuid = ((deliveryCall![1] as RequestInit).headers as Record<string, string>)["X-GitHub-Delivery"];

      const listResponse = await app.request(`${base}/repos/octocat/hello-world/hooks/${hookId}/deliveries`, {
        headers: authHeaders(),
      });
      expect(listResponse.status).toBe(200);
      const deliveries = (await listResponse.json()) as Array<{ id: number; guid: string }>;
      expect(deliveries).toHaveLength(1);
      return { headerGuid, storedGuid: deliveries[0]!.guid };
    }

    const first = createTestApp();
    const firstHook = await createHook(first.app, hookUrl("first"));
    const firstDelivery = await deliver(first.app, firstHook, hookUrl("first"));

    // A second, independent emulator instance starts its own delivery ids at 1.
    const second = createTestApp();
    const secondHook = await createHook(second.app, hookUrl("second"));
    const secondDelivery = await deliver(second.app, secondHook, hookUrl("second"));

    // A reset clears deliveries and restarts delivery ids while keeping the same dispatcher.
    first.store.reset();
    first.webhooks.clear();
    seedFromConfig(first.store, base, {
      users: [{ login: "octocat" }],
      repos: [{ owner: "octocat", name: "hello-world" }],
    });
    const resetHook = await createHook(first.app, hookUrl("reset"));
    const resetDelivery = await deliver(first.app, resetHook, hookUrl("reset"));

    for (const { headerGuid, storedGuid } of [firstDelivery, secondDelivery, resetDelivery]) {
      expect(headerGuid).toMatch(guidPattern);
      expect(storedGuid).toBe(headerGuid);
    }
    const guids = [firstDelivery.headerGuid, secondDelivery.headerGuid, resetDelivery.headerGuid];
    expect(new Set(guids).size).toBe(3);
  });
});

describe("GitHub App installation token flow", () => {
  it("uses the App bot for organization installation writes and enforces access", async () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", mockFetch);
    try {
      const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const privateKeyPem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
      const { app, store } = createTestApp({
        users: [{ login: "octocat" }],
        orgs: [{ login: "acme" }],
        repos: [
          { owner: "acme", name: "project", private: true },
          { owner: "acme", name: "other", private: true },
        ],
        apps: [
          {
            app_id: 801,
            slug: "org-app",
            name: "Organization App",
            private_key: privateKeyPem,
            permissions: {
              administration: "write",
              contents: "write",
              issues: "write",
              pull_requests: "write",
            },
            installations: [
              {
                installation_id: 101,
                account: "acme",
                repository_selection: "selected",
                repositories: ["acme/project"],
              },
            ],
          },
        ],
      });

      const mint = await app.request(`${base}/app/installations/101/access_tokens`, {
        method: "POST",
        headers: { Authorization: `Bearer ${createAppJwt("801", privateKeyPem)}` },
      });
      expect(mint.status).toBe(201);
      const token = ((await mint.json()) as { token: string }).token;

      const write = await app.request(`${base}/repos/acme/project/issues`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Created by the organization installation" }),
      });
      expect(write.status).toBe(201);
      const issue = (await write.json()) as { user: { login: string; type: string } };
      expect(issue.user).toEqual(expect.objectContaining({ login: "org-app[bot]", type: "Bot" }));

      const gh = getGitHubStore(store);
      const bot = gh.users.findOneBy("login", "org-app[bot]");
      expect(bot).toEqual(expect.objectContaining({ type: "Bot" }));

      const releaseResponse = await app.request(`${base}/repos/acme/project/releases`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ tag_name: "v1.0.0", draft: true }),
      });
      expect(releaseResponse.status).toBe(201);
      const release = (await releaseResponse.json()) as { id: number; author: { login: string } };
      expect(release.author.login).toBe("org-app[bot]");

      const listedReleases = await app.request(`${base}/repos/acme/project/releases`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(listedReleases.status).toBe(200);
      expect((await listedReleases.json()) as Array<{ id: number }>).toEqual([
        expect.objectContaining({ id: release.id }),
      ]);

      const fetchedRelease = await app.request(`${base}/repos/acme/project/releases/${release.id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(fetchedRelease.status).toBe(200);

      const pullResponse = await app.request(`${base}/repos/acme/project/pulls`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Update branch", head: "feature", base: "main" }),
      });
      expect(pullResponse.status).toBe(201);
      const pull = (await pullResponse.json()) as { number: number };

      const updateBranch = await app.request(`${base}/repos/acme/project/pulls/${pull.number}/update-branch`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(updateBranch.status).toBe(202);
      const updatedPull = gh.pullRequests.findBy("repo_id", gh.repos.findOneBy("full_name", "acme/project")!.id)[0]!;
      expect(
        gh.commits.findBy("repo_id", updatedPull.head_repo_id).find((commit) => commit.sha === updatedPull.head_sha),
      ).toEqual(expect.objectContaining({ user_id: bot!.id }));

      const hookResponse = await app.request(`${base}/repos/acme/project/hooks`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "web", events: ["push"], config: { url: "https://hooks.example/test" } }),
      });
      expect(hookResponse.status).toBe(201);
      const hook = (await hookResponse.json()) as { id: number };
      mockFetch.mockClear();

      const hookTest = await app.request(`${base}/repos/acme/project/hooks/${hook.id}/tests`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(hookTest.status).toBe(204);
      const delivery = mockFetch.mock.calls.find((call) => call[0] === "https://hooks.example/test");
      expect(delivery).toBeDefined();
      const payload = JSON.parse((delivery![1] as RequestInit).body as string);
      expect(payload.sender).toEqual(expect.objectContaining({ login: "org-app[bot]", type: "Bot" }));
      expect(payload.pusher).toEqual(expect.objectContaining({ login: "org-app[bot]", type: "Bot" }));

      const outsideSelection = await app.request(`${base}/repos/acme/other/issues`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Should be rejected" }),
      });
      expect(outsideSelection.status).toBe(403);

      const readOnlyMint = await app.request(`${base}/app/installations/101/access_tokens`, {
        method: "POST",
        headers: { Authorization: `Bearer ${createAppJwt("801", privateKeyPem)}`, "Content-Type": "application/json" },
        body: JSON.stringify({ permissions: { issues: "read", pull_requests: "read" } }),
      });
      expect(readOnlyMint.status).toBe(201);
      const readOnlyToken = ((await readOnlyMint.json()) as { token: string }).token;

      const insufficientPermission = await app.request(`${base}/repos/acme/project/issues`, {
        method: "POST",
        headers: { Authorization: `Bearer ${readOnlyToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Should be rejected" }),
      });
      expect(insufficientPermission.status).toBe(403);

      const insufficientPullRequestPermission = await app.request(`${base}/repos/acme/project/pulls`, {
        method: "POST",
        headers: { Authorization: `Bearer ${readOnlyToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Should be rejected", head: "feature", base: "main" }),
      });
      expect(insufficientPullRequestPermission.status).toBe(403);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("requires contents write for merges and pull request branch updates", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const privateKeyPem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const { app, store } = createTestApp({
      users: [{ login: "octocat" }],
      orgs: [{ login: "acme" }],
      repos: [{ owner: "acme", name: "project", private: true }],
      apps: [
        {
          app_id: 802,
          slug: "pull-app",
          name: "Pull App",
          private_key: privateKeyPem,
          permissions: { contents: "write", pull_requests: "write" },
          installations: [
            {
              installation_id: 102,
              account: "acme",
              repository_selection: "selected",
              repositories: ["acme/project"],
            },
          ],
        },
      ],
    });

    const appAuthorization = { Authorization: `Bearer ${createAppJwt("802", privateKeyPem)}` };
    const mint = async (permissions: Record<string, string>) => {
      const response = await app.request(`${base}/app/installations/102/access_tokens`, {
        method: "POST",
        headers: { ...appAuthorization, "Content-Type": "application/json" },
        body: JSON.stringify({ permissions }),
      });
      expect(response.status).toBe(201);
      return ((await response.json()) as { token: string }).token;
    };

    const fullToken = await mint({ contents: "write", pull_requests: "write" });
    const createPull = async (head: string, title: string) => {
      const response = await app.request(`${base}/repos/acme/project/pulls`, {
        method: "POST",
        headers: { Authorization: `Bearer ${fullToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title, head, base: "main" }),
      });
      expect(response.status).toBe(201);
      return (await response.json()) as { number: number };
    };

    const mergePull = await createPull("merge-feature", "Merge with contents permission");
    const contentsOnlyToken = await mint({ contents: "write" });
    const mergeResponse = await app.request(`${base}/repos/acme/project/pulls/${mergePull.number}/merge`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${contentsOnlyToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(mergeResponse.status).toBe(200);
    expect(await mergeResponse.json()).toEqual(
      expect.objectContaining({ merged: true, message: "Pull Request successfully merged" }),
    );

    const updatePull = await createPull("update-feature", "Update with contents permission");
    const gh = getGitHubStore(store);
    const project = gh.repos.findOneBy("full_name", "acme/project")!;
    const before = gh.pullRequests.findBy("repo_id", project.id).find((pull) => pull.number === updatePull.number)!;
    const pullRequestsOnlyToken = await mint({ pull_requests: "write" });
    const missingBase = await app.request(`${base}/repos/acme/project/pulls/${updatePull.number}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${pullRequestsOnlyToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ base: "missing-base" }),
    });
    expect(missingBase.status).toBe(403);
    expect(gh.branches.findBy("repo_id", project.id).find((branch) => branch.name === "missing-base")).toBeUndefined();

    const updateResponse = await app.request(`${base}/repos/acme/project/pulls/${updatePull.number}/update-branch`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${pullRequestsOnlyToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(updateResponse.status).toBe(403);
    expect(gh.pullRequests.findBy("repo_id", project.id).find((pull) => pull.number === updatePull.number)).toEqual(
      expect.objectContaining({ head_sha: before.head_sha }),
    );
  });

  it("does not create branches in a fork outside the installation", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const privateKeyPem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const { app, store } = createTestApp({
      users: [{ login: "octocat" }],
      orgs: [{ login: "acme" }],
      repos: [{ owner: "acme", name: "project" }],
      apps: [
        {
          app_id: 803,
          slug: "fork-app",
          name: "Fork App",
          private_key: privateKeyPem,
          permissions: { contents: "write", pull_requests: "write" },
          installations: [
            {
              installation_id: 103,
              account: "acme",
              repository_selection: "selected",
              repositories: ["acme/project"],
            },
          ],
        },
      ],
    });

    const forkResponse = await app.request(`${base}/repos/acme/project/forks`, {
      method: "POST",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ name: "project-fork" }),
    });
    expect(forkResponse.status).toBe(202);

    const gh = getGitHubStore(store);
    const fork = gh.repos.findOneBy("full_name", "octocat/project-fork")!;
    expect(gh.branches.findBy("repo_id", fork.id).find((branch) => branch.name === "missing-head")).toBeUndefined();

    const mint = await app.request(`${base}/app/installations/103/access_tokens`, {
      method: "POST",
      headers: { Authorization: `Bearer ${createAppJwt("803", privateKeyPem)}` },
    });
    expect(mint.status).toBe(201);
    const token = ((await mint.json()) as { token: string }).token;

    const pullResponse = await app.request(`${base}/repos/acme/project/pulls`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Create fork branch", head: "octocat:missing-head", base: "main" }),
    });
    expect(pullResponse.status).toBe(403);
    expect(gh.branches.findBy("repo_id", fork.id).find((branch) => branch.name === "missing-head")).toBeUndefined();

    const userPullResponse = await app.request(`${base}/repos/acme/project/pulls`, {
      method: "POST",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Update fork branch", head: "octocat:project-fork", base: "main" }),
    });
    expect(userPullResponse.status).toBe(201);
    const pull = (await userPullResponse.json()) as { number: number };

    const before = gh.pullRequests.findBy("repo_id", gh.repos.findOneBy("full_name", "acme/project")!.id)[0]!;
    const commitCount = gh.commits.findBy("repo_id", fork.id).length;
    const updateResponse = await app.request(`${base}/repos/acme/project/pulls/${pull.number}/update-branch`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(updateResponse.status).toBe(403);
    expect(
      gh.pullRequests.findBy("repo_id", before.repo_id).find((candidate) => candidate.number === pull.number),
    ).toEqual(expect.objectContaining({ head_sha: before.head_sha }));
    expect(gh.commits.findBy("repo_id", fork.id)).toHaveLength(commitCount);
  });

  it("accepts a valid App JWT and mints an installation token", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const privateKeyPem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const { app } = createTestApp({
      users: [{ login: "octocat" }],
      repos: [{ owner: "octocat", name: "hello-world" }],
      apps: [
        {
          app_id: 800,
          slug: "token-app",
          name: "Token App",
          private_key: privateKeyPem,
          permissions: { contents: "read", issues: "write" },
          installations: [
            {
              installation_id: 99,
              account: "octocat",
              repository_selection: "selected",
              repositories: ["octocat/hello-world"],
            },
          ],
        },
      ],
    });

    const response = await app.request(`${base}/app/installations/99/access_tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${createAppJwt("800", privateKeyPem)}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ permissions: { contents: "read" } }),
    });

    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      token: string;
      permissions: Record<string, string>;
      repositories?: Array<{ full_name: string }>;
    };
    expect(body.token).toMatch(/^ghs_/);
    expect(body.permissions).toEqual({ contents: "read" });
    expect(body.repositories).toEqual([expect.objectContaining({ full_name: "octocat/hello-world" })]);
  });

  it("inspects minted token metadata without exposing token values", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-08-28T12:00:00.000Z"));
      const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const privateKeyPem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
      const { app } = createTestApp({
        users: [{ login: "octocat" }],
        repos: [{ owner: "octocat", name: "hello-world" }],
        apps: [
          {
            app_id: 800,
            slug: "token-app",
            name: "Token App",
            private_key: privateKeyPem,
            permissions: { contents: "read", issues: "write" },
            installations: [
              {
                installation_id: 99,
                account: "octocat",
                repository_selection: "selected",
                repositories: ["octocat/hello-world"],
              },
            ],
          },
        ],
      });

      const mintResponse = await app.request(`${base}/app/installations/99/access_tokens`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${createAppJwt("800", privateKeyPem)}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ permissions: { contents: "read" } }),
      });
      const minted = (await mintResponse.json()) as { token: string };

      const inspectionResponse = await app.request(`${base}/_emulate/installation-tokens`);
      const inspection = (await inspectionResponse.json()) as {
        installation_tokens: Array<{
          permissions: Record<string, string>;
          repository_ids: number[];
        }>;
      };

      expect(inspectionResponse.status).toBe(200);
      expect(inspection.installation_tokens).toEqual([
        {
          app: { id: 800, slug: "token-app", name: "Token App" },
          installation: { id: 99 },
          account: expect.objectContaining({ login: "octocat", type: "User" }),
          permissions: { contents: "read" },
          repository_selection: "selected",
          repository_ids: [expect.any(Number)],
          issued_at: "2026-08-28T12:00:00.000Z",
          expires_at: "2026-08-28T13:00:00.000Z",
          status: "active",
        },
      ]);
      expect(JSON.stringify(inspection)).not.toContain(minted.token);
      expect(JSON.stringify(inspection)).not.toContain(minted.token.slice(0, 12));

      inspection.installation_tokens[0]!.permissions.contents = "write";
      inspection.installation_tokens[0]!.repository_ids.push(999);
      expect(await (await app.request(`${base}/_emulate/installation-tokens`)).json()).toEqual({
        installation_tokens: [
          expect.objectContaining({
            permissions: { contents: "read" },
            repository_ids: [expect.any(Number)],
          }),
        ],
      });

      vi.setSystemTime(new Date("2026-08-28T13:00:00.000Z"));
      expect(await (await app.request(`${base}/_emulate/installation-tokens`)).json()).toMatchObject({
        installation_tokens: [{ status: "expired" }],
      });
      expect(
        (
          await app.request(`${base}/user`, {
            headers: { Authorization: `Bearer ${minted.token}` },
          })
        ).status,
      ).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not record rejected mints or seeded user tokens", async () => {
    const { app } = createTestApp();
    const response = await app.request(`${base}/app/installations/999/access_tokens`, {
      method: "POST",
      headers: { Authorization: "Bearer invalid" },
    });

    expect(response.status).toBe(401);
    expect(await (await app.request(`${base}/_emulate/installation-tokens`)).json()).toEqual({
      installation_tokens: [],
    });
  });

  it("records exactly one inspection row for each successful mint", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const privateKeyPem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const { app } = createTestApp({
      users: [{ login: "octocat" }],
      repos: [{ owner: "octocat", name: "hello-world" }],
      apps: [
        {
          app_id: 800,
          slug: "token-app",
          name: "Token App",
          private_key: privateKeyPem,
          permissions: { contents: "write" },
          installations: [{ installation_id: 99, account: "octocat" }],
        },
      ],
    });
    const authorization = `Bearer ${createAppJwt("800", privateKeyPem)}`;

    for (const permission of ["read", "write"]) {
      const response = await app.request(`${base}/app/installations/99/access_tokens`, {
        method: "POST",
        headers: { Authorization: authorization, "Content-Type": "application/json" },
        body: JSON.stringify({ permissions: { contents: permission } }),
      });
      expect(response.status).toBe(201);
    }

    expect(await (await app.request(`${base}/_emulate/installation-tokens`)).json()).toMatchObject({
      installation_tokens: [
        expect.objectContaining({ permissions: { contents: "read" } }),
        expect.objectContaining({ permissions: { contents: "write" } }),
      ],
    });
  });

  it("does not authorize a token when metadata insertion fails", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const privateKeyPem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const { app, store, tokenMap } = createTestApp({
      users: [{ login: "octocat" }],
      apps: [
        {
          app_id: 800,
          slug: "token-app",
          name: "Token App",
          private_key: privateKeyPem,
          installations: [{ installation_id: 99, account: "octocat" }],
        },
      ],
    });
    vi.spyOn(getGitHubStore(store).installationTokenMetadata, "insert").mockImplementationOnce(() => {
      throw new Error("metadata unavailable");
    });

    const response = await app.request(`${base}/app/installations/99/access_tokens`, {
      method: "POST",
      headers: { Authorization: `Bearer ${createAppJwt("800", privateKeyPem)}` },
    });

    expect(response.status).toBe(500);
    expect([...tokenMap.keys()].filter((token) => token.startsWith("ghs_"))).toEqual([]);
    expect(await (await app.request(`${base}/_emulate/installation-tokens`)).json()).toEqual({
      installation_tokens: [],
    });
  });
});

describe("app webhook_url delivery", () => {
  const mockFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });

  beforeEach(() => {
    mockFetch.mockClear();
    vi.stubGlobal("fetch", mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("delivers to app webhook_url with installation in payload", async () => {
    const { app } = createTestApp({
      users: [{ login: "octocat" }],
      repos: [{ owner: "octocat", name: "hello-world" }],
      apps: [
        {
          app_id: 500,
          slug: "webhook-app",
          name: "Webhook App",
          private_key: "fake-key",
          events: ["issues"],
          webhook_url: "https://app.example/webhook",
          installations: [
            {
              installation_id: 55,
              account: "octocat",
              repository_selection: "all",
            },
          ],
        },
      ],
    });

    await app.request(`${base}/repos/octocat/hello-world/issues`, {
      method: "POST",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ title: "App webhook test" }),
    });

    const appCall = mockFetch.mock.calls.find((c) => c[0] === "https://app.example/webhook");
    expect(appCall).toBeDefined();

    const headers = (appCall![1] as RequestInit).headers as Record<string, string>;
    expect(headers["X-GitHub-Event"]).toBe("issues");
    expect(headers["Content-Type"]).toBe("application/json");

    const body = JSON.parse((appCall![1] as RequestInit).body as string);
    expect(body.installation).toBeDefined();
    expect(body.installation.id).toBe(55);
  });

  it("gives each app webhook delivery its own GUID, even within the same millisecond", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      const { app } = createTestApp({
        users: [{ login: "octocat" }],
        repos: [{ owner: "octocat", name: "hello-world" }],
        apps: [
          {
            app_id: 550,
            slug: "delivery-app",
            name: "Delivery App",
            private_key: "fake-key",
            events: ["issues"],
            webhook_url: "https://delivery.example/webhook",
            installations: [{ installation_id: 57, account: "octocat", repository_selection: "all" }],
          },
        ],
      });

      for (const title of ["First delivery", "Second delivery"]) {
        await app.request(`${base}/repos/octocat/hello-world/issues`, {
          method: "POST",
          headers: { ...authHeaders(), "Content-Type": "application/json" },
          body: JSON.stringify({ title }),
        });
      }

      const ids = mockFetch.mock.calls
        .filter((c) => c[0] === "https://delivery.example/webhook")
        .map((c) => ((c[1] as RequestInit).headers as Record<string, string>)["X-GitHub-Delivery"]);
      expect(ids).toHaveLength(2);
      for (const id of ids) {
        expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      }
      expect(new Set(ids).size).toBe(2);
    } finally {
      now.mockRestore();
    }
  });

  it("signs app webhook delivery with webhook_secret", async () => {
    const secret = "app-webhook-secret";
    const { app } = createTestApp({
      users: [{ login: "octocat" }],
      repos: [{ owner: "octocat", name: "hello-world" }],
      apps: [
        {
          app_id: 600,
          slug: "signed-app",
          name: "Signed App",
          private_key: "fake-key",
          events: ["issues"],
          webhook_url: "https://signed.example/webhook",
          webhook_secret: secret,
          installations: [
            {
              installation_id: 66,
              account: "octocat",
              repository_selection: "all",
            },
          ],
        },
      ],
    });

    await app.request(`${base}/repos/octocat/hello-world/issues`, {
      method: "POST",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Signed webhook test" }),
    });

    const appCall = mockFetch.mock.calls.find((c) => c[0] === "https://signed.example/webhook");
    expect(appCall).toBeDefined();

    const headers = (appCall![1] as RequestInit).headers as Record<string, string>;
    const rawBody = (appCall![1] as RequestInit).body as string;
    const expectedHmac = createHmac("sha256", secret).update(rawBody).digest("hex");
    expect(headers["X-Hub-Signature-256"]).toBe(`sha256=${expectedHmac}`);
  });

  it("distinguishes user and organization installations with the same account ID", async () => {
    const { app, webhooks } = createTestApp({
      users: [{ login: "octocat" }],
      orgs: [{ login: "first-org" }, { login: "second-org" }, { login: "acme" }],
      repos: [{ owner: "acme", name: "project" }],
      apps: [
        {
          app_id: 701,
          slug: "user-app",
          name: "User App",
          private_key: "fake-key",
          events: ["push"],
          webhook_url: "https://user.example/webhook",
          installations: [{ installation_id: 81, account: "octocat", repository_selection: "all" }],
        },
        {
          app_id: 702,
          slug: "org-app",
          name: "Organization App",
          private_key: "fake-key",
          events: ["push"],
          webhook_url: "https://org.example/webhook",
          installations: [{ installation_id: 82, account: "acme", repository_selection: "all" }],
        },
      ],
    });

    const installation = await app.request(`${base}/repos/acme/project/installation`, { headers: authHeaders() });
    expect(installation.status).toBe(200);
    expect(await installation.json()).toEqual(expect.objectContaining({ id: 82, target_type: "Organization" }));

    mockFetch.mockClear();
    await webhooks.dispatch("push", undefined, { ref: "refs/heads/main" }, "acme", "project");

    expect(mockFetch.mock.calls.some((call) => call[0] === "https://org.example/webhook")).toBe(true);
    expect(mockFetch.mock.calls.some((call) => call[0] === "https://user.example/webhook")).toBe(false);
  });

  it("does not deliver to app when webhook_url is null", async () => {
    const { app } = createTestApp({
      users: [{ login: "octocat" }],
      repos: [{ owner: "octocat", name: "hello-world" }],
      apps: [
        {
          app_id: 700,
          slug: "no-url-app",
          name: "No URL App",
          private_key: "fake-key",
          events: ["issues"],
          installations: [
            {
              installation_id: 77,
              account: "octocat",
              repository_selection: "all",
            },
          ],
        },
      ],
    });

    await app.request(`${base}/repos/octocat/hello-world/issues`, {
      method: "POST",
      headers: { ...authHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ title: "No URL test" }),
    });

    expect(mockFetch).not.toHaveBeenCalled();
  });
});
