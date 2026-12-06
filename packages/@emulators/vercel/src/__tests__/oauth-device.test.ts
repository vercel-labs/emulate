import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  Hono,
  Store,
  WebhookDispatcher,
  authMiddleware,
  createApiErrorHandler,
  createErrorHandler,
} from "@emulators/core";
import type { TokenMap } from "@emulators/core";
import { vercelPlugin, seedFromConfig } from "../index.js";

const base = "http://localhost:4000";

type DeviceGrantRecord = {
  userCode: string;
  clientId: string;
  status: string;
  createdAt: number;
};

function createTestApp(options: { integrations?: boolean } = {}) {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map();

  const app = new Hono();
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use("*", authMiddleware(tokenMap));
  vercelPlugin.register(app as any, store, webhooks, base, tokenMap);
  vercelPlugin.seed?.(store, base);
  seedFromConfig(store, base, {
    users: [{ username: "developer", name: "Developer", email: "dev@example.com" }],
    integrations:
      options.integrations === false
        ? []
        : [
            {
              client_id: "emu_device_client",
              client_secret: "device-secret",
              name: "Device App",
              redirect_uris: ["http://localhost:3000/callback"],
            },
            {
              client_id: "other_device_client",
              client_secret: "other-secret",
              name: "Other Device App",
              redirect_uris: ["http://localhost:3000/other"],
            },
          ],
  });

  return { app, store, tokenMap };
}

async function deviceCode(
  app: Hono,
  clientId = "emu_device_client",
): Promise<{
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}> {
  const res = await app.request(`${base}/oauth/device_authorization`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, scope: "openid email" }).toString(),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as Awaited<ReturnType<typeof deviceCode>>;
}

function decide(app: Hono, userCode: string, username: string, decision?: "deny") {
  return app.request(`${base}/oauth/device/callback`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username, user_code: userCode, ...(decision ? { decision } : {}) }).toString(),
  });
}

function poll(app: Hono, code: string) {
  return app.request(`${base}/login/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: "emu_device_client",
      device_code: code,
    }).toString(),
  });
}

describe("Vercel device authorization grant", () => {
  let app: Hono;
  let store: Store;
  let tokenMap: TokenMap;

  beforeEach(() => {
    ({ app, store, tokenMap } = createTestApp());
  });

  it("documents the endpoints in its OpenID configuration", async () => {
    const res = await app.request(`${base}/.well-known/openid-configuration`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      device_authorization_endpoint: string;
      token_endpoint: string;
      grant_types_supported: string[];
    };
    expect(body.device_authorization_endpoint).toBe(`${base}/oauth/device_authorization`);
    expect(body.token_endpoint).toBe(`${base}/login/oauth/token`);
    expect(body.grant_types_supported).toContain("urn:ietf:params:oauth:grant-type:device_code");
  });

  it("starts a grant and answers authorization_pending until it is approved", async () => {
    const started = await deviceCode(app);
    expect(started.device_code).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(started.user_code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(started.verification_uri).toBe(`${base}/oauth/device`);
    expect(started.verification_uri_complete).toContain(encodeURIComponent(started.user_code));
    expect(started.expires_in).toBeGreaterThan(0);
    expect(started.interval).toBeGreaterThan(0);

    const pending = await poll(app, started.device_code);
    expect(pending.status).toBe(400);
    expect(((await pending.json()) as { error: string }).error).toBe("authorization_pending");

    const quickly = await poll(app, started.device_code);
    expect(quickly.status).toBe(400);
    expect(((await quickly.json()) as { error: string }).error).toBe("slow_down");

    const page = await app.request(`${base}/oauth/device?user_code=${encodeURIComponent(started.user_code)}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("developer");

    const approved = await app.request(`${base}/oauth/device/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username: "developer", user_code: started.user_code }).toString(),
    });
    expect(approved.status).toBe(200);
    expect(await approved.text()).toContain("Device connected");

    const exchanged = await poll(app, started.device_code);
    expect(exchanged.status).toBe(200);
    const token = (await exchanged.json()) as { access_token: string; token_type: string; scope: string };
    expect(token.token_type).toBe("Bearer");
    expect(token.scope).toBe("openid email");
    expect(tokenMap.has(token.access_token)).toBe(true);

    const info = await app.request(`${base}/login/oauth/userinfo`, {
      headers: { Authorization: `Bearer ${token.access_token}` },
    });
    expect(info.status).toBe(200);
    expect(((await info.json()) as { preferred_username: string }).preferred_username).toBe("developer");

    const again = await poll(app, started.device_code);
    expect(again.status).toBe(400);
    expect(((await again.json()) as { error: string }).error).toBe("invalid_grant");
  });

  it("binds a device code to the client it was issued to", async () => {
    const started = await deviceCode(app);
    await app.request(`${base}/oauth/device/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username: "developer", user_code: started.user_code }).toString(),
    });
    const other = await app.request(`${base}/login/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: "other_device_client",
        device_code: started.device_code,
      }).toString(),
    });
    expect(other.status).toBe(400);
    expect(((await other.json()) as { error: string }).error).toBe("invalid_grant");
  });

  it("accepts HTTP Basic client authentication at the token endpoint", async () => {
    const started = await deviceCode(app);
    await app.request(`${base}/oauth/device/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username: "developer", user_code: started.user_code }).toString(),
    });
    const basic = `Basic ${Buffer.from("emu_device_client:device-secret").toString("base64")}`;
    const device = await app.request(`${base}/login/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: basic },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: started.device_code,
      }).toString(),
    });
    expect(device.status).toBe(200);
    expect(((await device.json()) as { access_token: string }).access_token).toMatch(/^vercel_/);

    const callback = await app.request(`${base}/oauth/authorize/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        username: "developer",
        redirect_uri: "http://localhost:3000/callback",
        scope: "openid",
        client_id: "emu_device_client",
      }).toString(),
    });
    expect(callback.status).toBe(302);
    const code = new URL(callback.headers.get("Location")!).searchParams.get("code")!;
    const exchanged = await app.request(`${base}/login/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: basic },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: "http://localhost:3000/callback",
      }).toString(),
    });
    expect(exchanged.status).toBe(200);
    expect(((await exchanged.json()) as { access_token: string }).access_token).toMatch(/^vercel_/);
  });

  it("answers a denial and an unknown code", async () => {
    const started = await deviceCode(app);
    await app.request(`${base}/oauth/device/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username: "developer", user_code: started.user_code, decision: "deny" }).toString(),
    });
    const denied = await poll(app, started.device_code);
    expect(denied.status).toBe(400);
    expect(((await denied.json()) as { error: string }).error).toBe("access_denied");

    const unknown = await poll(app, "not-a-device-code");
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as { error: string }).error).toBe("invalid_grant");
  });

  it("rejects an unregistered client", async () => {
    const res = await app.request(`${base}/oauth/device_authorization`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: "unknown" }),
    });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_client");
  });

  it("makes a pending decision one-way", async () => {
    const denied = await deviceCode(app);
    expect((await decide(app, denied.user_code, "developer", "deny")).status).toBe(200);
    expect((await decide(app, denied.user_code, "developer")).status).toBe(400);
    const deniedPoll = await poll(app, denied.device_code);
    expect(deniedPoll.status).toBe(400);
    expect(((await deniedPoll.json()) as { error: string }).error).toBe("access_denied");

    const approved = await deviceCode(app);
    expect((await decide(app, approved.user_code, "developer")).status).toBe(200);
    expect((await decide(app, approved.user_code, "admin")).status).toBe(400);
    const exchanged = await poll(app, approved.device_code);
    expect(exchanged.status).toBe(200);
    const token = (await exchanged.json()) as { access_token: string };
    const info = await app.request(`${base}/login/oauth/userinfo`, {
      headers: { Authorization: `Bearer ${token.access_token}` },
    });
    expect(((await info.json()) as { preferred_username: string }).preferred_username).toBe("developer");
  });

  it("requires a client_id and binds every grant to it", async () => {
    const missing = await app.request(`${base}/oauth/device_authorization`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ scope: "openid" }).toString(),
    });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error: string }).error).toBe("invalid_request");

    const bare = createTestApp({ integrations: false });
    const started = await deviceCode(bare.app, "public-client");
    await decide(bare.app, started.user_code, "developer");

    const forged = await bare.app.request(`${base}/login/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: "someone-else",
        device_code: started.device_code,
      }).toString(),
    });
    expect(forged.status).toBe(400);
    expect(((await forged.json()) as { error: string }).error).toBe("invalid_grant");

    const genuine = await bare.app.request(`${base}/login/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: "public-client",
        device_code: started.device_code,
      }).toString(),
    });
    expect(genuine.status).toBe(200);
    expect(((await genuine.json()) as { access_token: string }).access_token).toMatch(/^vercel_/);
  });

  it("rejects a wrong client secret on the device grant", async () => {
    const started = await deviceCode(app);
    await decide(app, started.user_code, "developer");
    const basic = `Basic ${Buffer.from("emu_device_client:wrong-secret").toString("base64")}`;
    const wrong = await app.request(`${base}/login/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: basic },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: started.device_code,
      }).toString(),
    });
    expect(wrong.status).toBe(401);
    expect(((await wrong.json()) as { error: string }).error).toBe("invalid_client");

    const ok = await poll(app, started.device_code);
    expect(ok.status).toBe(200);
  });

  it("marks device and token responses as non-cacheable", async () => {
    const res = await app.request(`${base}/oauth/device_authorization`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: "emu_device_client", scope: "openid" }).toString(),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const started = (await res.json()) as { device_code: string; user_code: string };

    await decide(app, started.user_code, "developer");
    const exchanged = await poll(app, started.device_code);
    expect(exchanged.status).toBe(200);
    expect(exchanged.headers.get("cache-control")).toBe("no-store");
  });

  it("drops expired grants and refuses an expired user code", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const first = await deviceCode(app);
      const live = await app.request(`${base}/oauth/device?user_code=${encodeURIComponent(first.user_code)}`);
      expect(live.status).toBe(200);

      clock.mockReturnValue(now + 16 * 60 * 1000);
      const expiredPage = await app.request(`${base}/oauth/device?user_code=${encodeURIComponent(first.user_code)}`);
      expect(expiredPage.status).toBe(400);

      const second = await deviceCode(app);
      const grants = store.getData<Map<string, DeviceGrantRecord>>("vercel.oauth.deviceGrants");
      expect(grants).toBeDefined();
      expect(grants!.size).toBe(1);
      expect([...grants!.values()][0]!.userCode).toBe(second.user_code);
    } finally {
      clock.mockRestore();
    }
  });

  it("accepts a user code without the hyphen or in another case", async () => {
    const started = await deviceCode(app);
    const loose = started.user_code.replace("-", "").toLowerCase();
    const page = await app.request(`${base}/oauth/device?user_code=${encodeURIComponent(loose)}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("developer");
    expect((await decide(app, loose, "developer")).status).toBe(200);
    const exchanged = await poll(app, started.device_code);
    expect(exchanged.status).toBe(200);
  });

  it("does not print the device code in debug output", async () => {
    vi.resetModules();
    vi.stubEnv("DEBUG", "1");
    const core = await import("@emulators/core");
    const { vercelPlugin: plugin, seedFromConfig: seed } = await import("../index.js");
    const freshStore = new core.Store();
    const freshTokens: TokenMap = new Map();
    const freshApp = new core.Hono();
    freshApp.onError(core.createApiErrorHandler());
    freshApp.use("*", core.createErrorHandler());
    freshApp.use("*", core.authMiddleware(freshTokens));
    plugin.register(freshApp as any, freshStore, new core.WebhookDispatcher(), base, freshTokens);
    plugin.seed?.(freshStore, base);
    seed(freshStore, base, {
      users: [{ username: "developer" }],
      integrations: [
        {
          client_id: "emu_device_client",
          client_secret: "device-secret",
          name: "Device App",
          redirect_uris: ["http://localhost:3000/callback"],
        },
      ],
    });

    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map((arg) => String(arg)).join(" "));
    });
    try {
      const h = freshApp as unknown as Hono;
      const started = await deviceCode(h);
      await decide(h, started.user_code, "developer");
      const exchanged = await poll(h, started.device_code);
      expect(exchanged.status).toBe(200);
      const output = logs.join("\n");
      expect(output).toContain("[vercel.oauth]");
      expect(output).not.toContain(started.device_code);
    } finally {
      spy.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});
