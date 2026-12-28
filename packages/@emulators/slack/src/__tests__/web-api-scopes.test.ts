import { describe, expect, it } from "vitest";
import {
  Hono,
  Store,
  WebhookDispatcher,
  authMiddleware,
  createApiErrorHandler,
  createErrorHandler,
} from "@emulators/core";
import type { TokenMap } from "@emulators/core";
import { getSlackStore, slackPlugin } from "../index.js";
import { authHeaders, createSlackTestApp, slackTestBaseUrl, slackTestToken } from "./helpers.js";

function seedSlackToken(scopes: string[], token: string) {
  return { token, token_type: "bot" as const, team_id: "T000000001", user_id: "U000000001", scopes };
}

describe("Slack X-OAuth-Scopes header", () => {
  it("reports a seeded token record's scopes on a successful and on an error response", async () => {
    const app = createSlackTestApp();
    getSlackStore(app.store).tokens.insert(seedSlackToken(["chat:write", "channels:read"], "xoxb-record-token"));

    const auth = await app.app.request(`${slackTestBaseUrl}/api/auth.test`, {
      method: "POST",
      headers: { Authorization: "Bearer xoxb-record-token" },
    });
    expect(auth.status).toBe(200);
    expect(auth.headers.get("x-oauth-scopes")).toBe("chat:write,channels:read");
    expect(await auth.json()).toMatchObject({ ok: true, user_id: "U000000001" });

    const failure = await app.app.request(`${slackTestBaseUrl}/api/conversations.info`, {
      method: "POST",
      headers: { Authorization: "Bearer xoxb-record-token", "Content-Type": "application/x-www-form-urlencoded" },
      body: "channel=C000000404",
    });
    expect(failure.headers.get("x-oauth-scopes")).toBe("chat:write,channels:read");
    expect(await failure.json()).toEqual({ ok: false, error: "channel_not_found" });
  });

  it("sends no header without a token", async () => {
    const app = createSlackTestApp();
    const anonymous = await app.app.request(`${slackTestBaseUrl}/api/auth.test`, { method: "POST" });
    expect(anonymous.headers.get("x-oauth-scopes")).toBeNull();
    expect(await anonymous.json()).toEqual({ ok: false, error: "not_authed" });
  });

  it("drops scope entries that cannot go in a header value and keeps the response intact", async () => {
    const app = createSlackTestApp();
    const ss = getSlackStore(app.store);
    ss.tokens.insert(seedSlackToken(["chat:write", "bad\nscope", "ünïcode", ""], "xoxb-messy-scopes"));
    ss.tokens.insert(seedSlackToken(["bad\nscope", ""], "xoxb-unusable-scopes"));

    const messy = await app.app.request(`${slackTestBaseUrl}/api/auth.test`, {
      method: "POST",
      headers: { Authorization: "Bearer xoxb-messy-scopes" },
    });
    expect(messy.status).toBe(200);
    expect(messy.headers.get("x-oauth-scopes")).toBe("chat:write");
    expect(await messy.json()).toMatchObject({ ok: true, user_id: "U000000001" });

    // A token whose every scope entry is unusable still authenticates, and its response carries no header.
    const unusable = await app.app.request(`${slackTestBaseUrl}/api/auth.test`, {
      method: "POST",
      headers: { Authorization: "Bearer xoxb-unusable-scopes" },
    });
    expect(unusable.status).toBe(200);
    expect(unusable.headers.get("x-oauth-scopes")).toBeNull();
    expect(await unusable.json()).toMatchObject({ ok: true, user_id: "U000000001" });
  });

  it("reports no fallback user's scopes on a Basic client credential exchange", async () => {
    const app = createSlackTestApp(slackTestBaseUrl, {
      fallbackUser: { login: "U000000001", id: 1, scopes: ["chat:write", "channels:read"] },
    });
    const basic = `Basic ${Buffer.from("client-id:client-secret").toString("base64")}`;

    for (const path of ["/api/oauth.v2.access", "/api/openid.connect.token"]) {
      const exchange = await app.app.request(`${slackTestBaseUrl}${path}`, {
        method: "POST",
        headers: { Authorization: basic, "Content-Type": "application/x-www-form-urlencoded" },
        body: "code=expired",
      });
      expect(exchange.headers.get("x-oauth-scopes")).toBeNull();
    }
  });

  it("reports the scopes of a token passed as a JSON argument to auth.revoke", async () => {
    const app = createSlackTestApp();
    getSlackStore(app.store).tokens.insert(seedSlackToken(["users:read"], "xoxb-json-token"));

    const revoked = await app.app.request(`${slackTestBaseUrl}/api/auth.revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "xoxb-json-token", test: "1" }),
    });
    expect(revoked.headers.get("x-oauth-scopes")).toBe("users:read");
    expect(await revoked.json()).toEqual({ ok: true, revoked: false });
  });

  it("reports the scopes of a token passed as a query argument to apps.uninstall", async () => {
    const app = createSlackTestApp();
    getSlackStore(app.store).tokens.insert(seedSlackToken(["users:read"], "xoxb-query-token"));

    const uninstall = await app.app.request(`${slackTestBaseUrl}/api/apps.uninstall?token=xoxb-query-token`, {
      method: "POST",
    });
    expect(uninstall.headers.get("x-oauth-scopes")).toBe("users:read");
    expect(await uninstall.json()).toEqual({ ok: false, error: "invalid_client_id" });
  });

  it("keeps the header on the response the error handler builds for a thrown route", async () => {
    const store = new Store();
    const tokenMap: TokenMap = new Map([[slackTestToken, { login: "U000000001", id: 1, scopes: ["chat:write"] }]]);
    const app = new Hono();
    app.onError(createApiErrorHandler());
    app.use("*", createErrorHandler());
    app.use("*", authMiddleware(tokenMap, undefined, undefined, slackPlugin.requestToken));
    slackPlugin.register(app as any, store, new WebhookDispatcher(), slackTestBaseUrl, tokenMap);
    slackPlugin.seed?.(store, slackTestBaseUrl);
    app.post("/api/explode", () => {
      throw new Error("route failed");
    });

    const res = await app.request(`${slackTestBaseUrl}/api/explode`, { method: "POST", headers: authHeaders() });
    expect(res.status).toBe(500);
    expect(res.headers.get("x-oauth-scopes")).toBe("chat:write");
  });
});
