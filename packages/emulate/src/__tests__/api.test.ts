import { generateKeyPairSync, sign } from "crypto";
import { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeAll, describe, it, expect, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_SID as TWILIO_ACCOUNT_SID,
  DEFAULT_AUTH_TOKEN as TWILIO_AUTH_TOKEN,
  DEFAULT_PHONE_NUMBER as TWILIO_FROM,
} from "@emulators/twilio";
import { createVirtualAuthenticator } from "@emulators/webauthn";
import { createEmulator, type Emulator, type EmulatorOptions } from "../api.js";
import { SERVICE_REGISTRY } from "../registry.js";

function createAppJwt(appId: string, privateKey: string): string {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 9 * 60, iss: appId })).toString(
    "base64url",
  );
  const unsigned = `${header}.${payload}`;
  return `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), privateKey).toString("base64url")}`;
}

async function createInstallationToken(url: string, appId: string, installationId: number, privateKey: string) {
  return fetch(`${url}/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    headers: { Authorization: `Bearer ${createAppJwt(appId, privateKey)}` },
  });
}

const emulators: Emulator[] = [];

async function startEmulator(options: Omit<EmulatorOptions, "port">): Promise<Emulator> {
  const emulator = await createEmulator({ ...options, port: 0 });
  emulators.push(emulator);
  return emulator;
}

function observeListeners(): Server[] {
  return vi.spyOn(Server.prototype, "listen").mock.contexts as Server[];
}

function listenerUrl(server: Server): string {
  return `http://localhost:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  try {
    await Promise.all(emulators.splice(0).map((emulator) => emulator.close()));
  } finally {
    vi.restoreAllMocks();
  }
});

describe("createEmulator", () => {
  beforeAll(async () => {
    await Promise.all([SERVICE_REGISTRY.github.load(), SERVICE_REGISTRY.vercel.load(), SERVICE_REGISTRY.slack.load()]);
  });

  it("starts github and returns a url", async () => {
    const servers = observeListeners();
    const github = await startEmulator({ service: "github" });

    expect(github.url).toBe(listenerUrl(servers[0]));

    const res = await fetch(`${github.url}/user`, {
      headers: { Authorization: "token test_token_admin" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { login: string };
    expect(body.login).toBe("admin");
  });

  it("starts multiple services independently", async () => {
    const servers = observeListeners();
    const [github, vercel] = await Promise.all([
      startEmulator({ service: "github" }),
      startEmulator({ service: "vercel" }),
    ]);

    expect([github.url, vercel.url].sort()).toEqual(servers.map(listenerUrl).sort());
    expect(github.url).not.toBe(vercel.url);
    expect(vercel.generatedSecrets).toEqual([]);
  });

  it("reset wipes and re-seeds stores", async () => {
    const github = await startEmulator({
      service: "github",
      seed: { github: { users: [{ login: "test-user" }] } },
    });

    const createRes = await fetch(`${github.url}/user/repos`, {
      method: "POST",
      headers: {
        Authorization: "token test_token_admin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "my-repo", private: false }),
    });
    expect(createRes.status).toBe(201);

    github.reset();

    const listRes = await fetch(`${github.url}/user/repos`, {
      headers: { Authorization: "token test_token_admin" },
    });
    expect(listRes.status).toBe(200);
    const repos = (await listRes.json()) as unknown[];
    expect(repos).toHaveLength(0);
  });

  it("generates a GitHub App key once and keeps it across reset", async () => {
    const github = await startEmulator({
      service: "github",
      seed: {
        github: {
          users: [{ login: "octocat" }],
          orgs: [{ login: "acme" }],
          repos: [{ owner: "acme", name: "private-repo", private: true }],
          apps: [
            {
              app_id: 900,
              slug: "generated-key-app",
              name: "Generated Key App",
              installations: [{ installation_id: 901, account: "acme" }],
            },
          ],
        },
      },
    });

    expect(github.generatedSecrets).toHaveLength(1);
    expect(github.generatedSecrets[0]).toMatchObject({
      service: "github",
      kind: "github.app_private_key",
      id: "900",
      label: "Generated Key App",
    });
    const privateKey = github.generatedSecrets[0]!.value;
    expect(privateKey).toMatch(/^-----BEGIN RSA PRIVATE KEY-----/);

    const firstToken = await createInstallationToken(github.url, "900", 901, privateKey);
    expect(firstToken.status).toBe(201);
    const firstTokenValue = ((await firstToken.json()) as { token: string }).token;
    expect(firstTokenValue).toMatch(/^ghs_/);
    expect(await (await fetch(`${github.url}/_emulate/installation-tokens`)).json()).toMatchObject({
      installation_tokens: [expect.objectContaining({ installation: { id: 901 }, status: "active" })],
    });
    expect(
      (
        await fetch(`${github.url}/repos/acme/private-repo`, {
          headers: { Authorization: `Bearer ${firstTokenValue}` },
        })
      ).status,
    ).toBe(200);

    github.reset();

    expect(await (await fetch(`${github.url}/_emulate/installation-tokens`)).json()).toEqual({
      installation_tokens: [],
    });
    const resetTokenUser = await fetch(`${github.url}/user`, {
      headers: { Authorization: `Bearer ${firstTokenValue}` },
    });
    expect(resetTokenUser.status).toBe(200);
    expect(await resetTokenUser.json()).toMatchObject({ login: "octocat", type: "User" });
    expect(
      (
        await fetch(`${github.url}/repos/acme/private-repo`, {
          headers: { Authorization: `Bearer ${firstTokenValue}` },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(`${github.url}/user`, {
          headers: { Authorization: "Bearer test_token_admin" },
        })
      ).status,
    ).toBe(200);

    const tokenAfterReset = await createInstallationToken(github.url, "900", 901, privateKey);
    expect(tokenAfterReset.status).toBe(201);
    const tokenAfterResetValue = ((await tokenAfterReset.json()) as { token: string }).token;
    expect(tokenAfterResetValue).toMatch(/^ghs_/);
    expect(
      (
        await fetch(`${github.url}/repos/acme/private-repo`, {
          headers: { Authorization: `Bearer ${tokenAfterResetValue}` },
        })
      ).status,
    ).toBe(200);
    expect(github.generatedSecrets[0]!.value).toBe(privateKey);
  });

  it("uses an explicit GitHub App key without exposing it", async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "pkcs1", format: "pem" },
    });
    const github = await startEmulator({
      service: "github",
      seed: {
        github: {
          users: [{ login: "octocat" }],
          apps: [
            {
              app_id: 910,
              slug: "explicit-key-app",
              name: "Explicit Key App",
              private_key: privateKey,
              installations: [{ installation_id: 911, account: "octocat" }],
            },
          ],
        },
      },
    });

    expect(github.generatedSecrets).toEqual([]);
    const token = await createInstallationToken(github.url, "910", 911, privateKey);
    expect(token.status).toBe(201);
  });

  it("rejects a JWT signed with the wrong GitHub App key", async () => {
    const github = await startEmulator({
      service: "github",
      seed: {
        github: {
          users: [{ login: "octocat" }],
          apps: [
            {
              app_id: 920,
              slug: "wrong-key-app",
              name: "Wrong Key App",
              installations: [{ installation_id: 921, account: "octocat" }],
            },
          ],
        },
      },
    });
    const { privateKey: wrongKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "pkcs1", format: "pem" },
    });

    const response = await createInstallationToken(github.url, "920", 921, wrongKey);
    expect(response.status).toBe(401);
  });

  it("rejects an empty explicit GitHub App key", async () => {
    await expect(
      createEmulator({
        service: "github",
        port: 0,
        seed: {
          github: {
            apps: [{ app_id: 930, slug: "empty-key-app", name: "Empty Key App", private_key: "" }],
          },
        },
      }),
    ).rejects.toThrow('GitHub App "empty-key-app" private_key must not be empty');
  });

  it.each([
    {
      name: "app ID",
      apps: [
        { app_id: 940, slug: "first-app", name: "First App" },
        { app_id: 940, slug: "second-app", name: "Second App" },
      ],
      message: "Duplicate GitHub App app_id: 940",
    },
    {
      name: "slug",
      apps: [
        { app_id: 950, slug: "duplicate-app", name: "First App" },
        { app_id: 951, slug: "duplicate-app", name: "Second App" },
      ],
      message: 'Duplicate GitHub App slug: "duplicate-app"',
    },
  ])("rejects a duplicate GitHub App $name before startup", async ({ apps, message }) => {
    const servers = observeListeners();
    await expect(
      createEmulator({
        service: "github",
        port: 0,
        seed: { github: { apps } },
      }),
    ).rejects.toThrow(message);

    expect(servers).toHaveLength(1);
    expect(servers[0].listening).toBe(false);
  });

  it("rejects unknown Slack tokens in strict mode", async () => {
    const slack = await startEmulator({
      service: "slack",
      seed: { slack: { strict_scopes: true } },
    });

    const res = await fetch(`${slack.url}/api/chat.postMessage`, {
      method: "POST",
      headers: {
        Authorization: "Bearer arbitrary-slack-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ channel: "C000000001", text: "strict fallback" }),
    });
    expect(await res.json()).toEqual({ ok: false, error: "invalid_auth" });
  });

  it.each([true, false])("restores a revoked startup token on reset (strict_scopes: %s)", async (strict) => {
    const slack = await startEmulator({
      service: "slack",
      seed: {
        tokens: { "xoxb-opt": { login: "bob", scopes: ["chat:write"] } },
        slack: { strict_scopes: strict, users: [{ name: "bob" }] },
      },
    });
    const call = async (method: string) =>
      (await (
        await fetch(`${slack.url}/api/${method}`, { method: "POST", headers: { Authorization: "Bearer xoxb-opt" } })
      ).json()) as Record<string, unknown>;

    expect(await call("auth.test")).toMatchObject({ ok: true, user: "bob" });
    expect(await call("auth.revoke")).toEqual({ ok: true, revoked: true });
    expect(await call("auth.test")).toEqual({ ok: false, error: "invalid_auth" });

    slack.reset();
    expect(await call("auth.test")).toMatchObject({ ok: true, user: "bob" });
  });

  it("aborts the request signal when a client disconnects from a plugin that sets abortOnClose", async () => {
    let resolveAborted!: () => void;
    const aborted = new Promise<void>((resolve) => {
      resolveAborted = resolve;
    });
    const originalLoad = SERVICE_REGISTRY.vercel.load;
    const load = vi.spyOn(SERVICE_REGISTRY.vercel, "load").mockImplementation(async () => {
      const loaded = await originalLoad.call(SERVICE_REGISTRY.vercel);
      return {
        ...loaded,
        plugin: {
          ...loaded.plugin,
          abortOnClose: true,
          register(app, store, webhooks, baseUrl, tokenMap) {
            loaded.plugin.register(app, store, webhooks, baseUrl, tokenMap);
            app.get("/__abort_probe", (c) => {
              c.req.raw.signal.addEventListener("abort", () => resolveAborted());
              return new Response(
                new ReadableStream({
                  start(controller) {
                    controller.enqueue(new TextEncoder().encode("first"));
                  },
                }),
              );
            });
          },
        },
      };
    });

    try {
      const emulator = await createEmulator({ service: "vercel", port: 0 });
      try {
        const controller = new AbortController();
        const response = await fetch(`${emulator.url}/__abort_probe`, {
          headers: { Authorization: "Bearer test_token_admin" },
          signal: controller.signal,
        });
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        const first = await reader.read();
        expect(new TextDecoder().decode(first.value)).toBe("first");
        controller.abort();
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("request signal did not abort")), 2000);
          void aborted.then(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      } finally {
        await emulator.close();
      }
    } finally {
      load.mockRestore();
    }
  });

  it("completes registration and discoverable sign-in for webauthn", async () => {
    const webauthn = await createEmulator({ service: "webauthn", port: 0 });
    expect(webauthn.url.startsWith("http://localhost:")).toBe(true);

    const authenticator = createVirtualAuthenticator(webauthn.url);
    const optionsRes = await fetch(`${webauthn.url}/register/options`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "ada" }),
    });
    expect(optionsRes.status).toBe(200);
    const creationOptions = (await optionsRes.json()) as Parameters<typeof authenticator.create>[0];
    const registration = await authenticator.create(creationOptions);

    const registerRes = await fetch(`${webauthn.url}/register/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(registration),
    });
    expect(registerRes.status).toBe(200);
    expect(await registerRes.json()).toMatchObject({ username: "ada", sign_count: 0 });

    const authOptionsRes = await fetch(`${webauthn.url}/authenticate/options`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(authOptionsRes.status).toBe(200);
    const requestOptions = (await authOptionsRes.json()) as Parameters<typeof authenticator.get>[0];
    expect(requestOptions.allowCredentials).toEqual([]);
    const assertion = await authenticator.get(requestOptions);

    const authenticateRes = await fetch(`${webauthn.url}/authenticate/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(assertion),
    });
    expect(authenticateRes.status).toBe(200);
    expect(await authenticateRes.json()).toMatchObject({ username: "ada", sign_count: 0 });

    await webauthn.close();
  });

  it("aborts in-flight twilio status callbacks when the emulator closes", async () => {
    const realFetch = globalThis.fetch;
    let callbackSignal: AbortSignal | undefined;
    let callbackStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      callbackStarted = resolve;
    });
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://example.test/hook") {
        return new Promise<Response>((_resolve, reject) => {
          callbackSignal = init?.signal ?? undefined;
          callbackSignal?.addEventListener("abort", () => reject(new Error("callback aborted")));
          callbackStarted?.();
        });
      }
      return realFetch(input, init);
    });

    const emulator = await startEmulator({ service: "twilio" });
    try {
      const credentials = Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString("base64");
      const create = await realFetch(`${emulator.url}/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`, {
        method: "POST",
        headers: {
          Authorization: `Basic ${credentials}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          To: "+15550001111",
          From: TWILIO_FROM,
          Body: "Close abort",
          StatusCallback: "https://example.test/hook",
        }).toString(),
      });
      expect(create.status).toBe(201);
      await started;
      expect(callbackSignal?.aborted).toBe(false);

      await emulator.close();
      expect(callbackSignal?.aborted).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      await emulator.close();
    }
  });

  it("cancels pre-reset twilio status callbacks on reset and keeps delivering new ones", async () => {
    const realFetch = globalThis.fetch;
    let oldSignal: AbortSignal | undefined;
    let oldStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      oldStarted = resolve;
    });
    const hookCalls: string[] = [];
    let newDelivered: (() => void) | undefined;
    const delivered = new Promise<void>((resolve) => {
      newDelivered = resolve;
    });
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://example.test/old") {
        hookCalls.push(url);
        return new Promise<Response>((_resolve, reject) => {
          oldSignal = init?.signal ?? undefined;
          oldSignal?.addEventListener("abort", () => reject(new Error("callback aborted")));
          oldStarted?.();
        });
      }
      if (url === "https://example.test/new") {
        hookCalls.push(url);
        newDelivered?.();
        return Promise.resolve(new Response("ok", { status: 200 }));
      }
      return realFetch(input, init);
    });

    const emulator = await startEmulator({ service: "twilio" });
    try {
      const credentials = Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString("base64");
      const send = (statusCallback: string) =>
        realFetch(`${emulator.url}/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`, {
          method: "POST",
          headers: {
            Authorization: `Basic ${credentials}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            To: "+15550001111",
            From: TWILIO_FROM,
            Body: "Reset",
            StatusCallback: statusCallback,
          }).toString(),
        });

      // One callback in flight on a stalled receiver, and a later status callback for the same
      // message queued behind it.
      const create = await send("https://example.test/old");
      expect(create.status).toBe(201);
      const { sid } = (await create.json()) as { sid: string };
      await started;
      const messageUrl = `${emulator.url}/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages/${sid}.json`;
      const update = realFetch(messageUrl, {
        method: "POST",
        headers: {
          Authorization: `Basic ${credentials}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ Status: "sent" }).toString(),
      });
      // Wait until the update has stored its status, which means its callback is queued.
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const current = await realFetch(messageUrl, { headers: { Authorization: `Basic ${credentials}` } });
        if (((await current.json()) as { status: string }).status === "sent") break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      emulator.reset();
      expect(oldSignal?.aborted).toBe(true);
      // The update whose callback was dropped still answers.
      expect((await update).status).toBe(200);

      expect((await send("https://example.test/new")).status).toBe(201);
      await delivered;
      // The queued pre-reset callback was dropped before it ever reached the receiver.
      expect(hookCalls).toEqual(["https://example.test/old", "https://example.test/new"]);
    } finally {
      vi.unstubAllGlobals();
      await emulator.close();
    }
  });

  it("throws on unknown service", async () => {
    // @ts-expect-error testing invalid service name
    await expect(createEmulator({ service: "unknown-svc" })).rejects.toThrow("Unknown service");
  });

  it("snapshot saves and restore recovers state", async () => {
    const github = await createEmulator({
      service: "github",
      port: 14030,
      seed: { github: { users: [{ login: "test-user" }] } },
    });

    // Create a repo
    await fetch(`${github.url}/user/repos`, {
      method: "POST",
      headers: {
        Authorization: "token test_token_admin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "snap-repo", private: false }),
    });

    // Save a snapshot
    const snap = github.snapshot();

    // Create another repo (this will be lost after restore)
    await fetch(`${github.url}/user/repos`, {
      method: "POST",
      headers: {
        Authorization: "token test_token_admin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "extra-repo", private: false }),
    });

    // Verify we now have 2 repos
    const beforeRestore = await fetch(`${github.url}/user/repos`, {
      headers: { Authorization: "token test_token_admin" },
    });
    const reposBefore = (await beforeRestore.json()) as unknown[];
    expect(reposBefore).toHaveLength(2);

    // Restore the snapshot
    github.restore(snap);

    // Should be back to 1 repo
    const afterRestore = await fetch(`${github.url}/user/repos`, {
      headers: { Authorization: "token test_token_admin" },
    });
    const reposAfter = (await afterRestore.json()) as unknown[];
    expect(reposAfter).toHaveLength(1);

    await github.close();
  });

  it("health endpoint returns service status", async () => {
    const github = await createEmulator({ service: "github", port: 14040 });

    const res = await fetch(`${github.url}/_emulate/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; service: string; uptime_ms: number };
    expect(body.status).toBe("ready");
    expect(body.service).toBe("github");
    expect(body.uptime_ms).toBeGreaterThanOrEqual(0);

    await github.close();
  });

  it("snapshot via HTTP control endpoint", async () => {
    const github = await createEmulator({
      service: "github",
      port: 14050,
      seed: { github: { users: [{ login: "test-user" }] } },
    });

    // Create a repo
    await fetch(`${github.url}/user/repos`, {
      method: "POST",
      headers: {
        Authorization: "token test_token_admin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "http-snap-repo", private: false }),
    });

    // Save snapshot via HTTP
    const snapRes = await fetch(`${github.url}/_emulate/snapshot`, { method: "POST" });
    expect(snapRes.status).toBe(200);
    const snap = await snapRes.json();

    // Create another repo
    await fetch(`${github.url}/user/repos`, {
      method: "POST",
      headers: {
        Authorization: "token test_token_admin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "extra-http-repo", private: false }),
    });

    // Restore via HTTP
    const restoreRes = await fetch(`${github.url}/_emulate/snapshot`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(snap),
    });
    expect(restoreRes.status).toBe(200);

    // Should be back to 1 repo
    const listRes = await fetch(`${github.url}/user/repos`, {
      headers: { Authorization: "token test_token_admin" },
    });
    const repos = (await listRes.json()) as unknown[];
    expect(repos).toHaveLength(1);

    await github.close();
  });
});
