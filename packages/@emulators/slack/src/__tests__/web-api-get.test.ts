import { describe, expect, it } from "vitest";
import { getSlackStore } from "../index.js";
import { authHeaders, createSlackTestApp, slackTestBaseUrl as base, slackTestToken } from "./helpers.js";

const oauthClientId = "12345.67890";
const oauthClientSecret = "test-secret";
const oauthRedirectUri = "http://localhost:3000/callback";

function seedOAuthApp(store: ReturnType<typeof createSlackTestApp>["store"]): void {
  getSlackStore(store).oauthApps.insert({
    app_id: "A000000001",
    client_id: oauthClientId,
    client_secret: oauthClientSecret,
    name: "Test App",
    redirect_uris: [oauthRedirectUri],
    scopes: ["chat:write", "channels:read"],
    bot_id: "B000000099",
    bot_user_id: "U000000099",
    bot_name: "test-app",
  });
}

async function authorizeCode(app: ReturnType<typeof createSlackTestApp>["app"]): Promise<string> {
  const callback = await app.request(`${base}/oauth/v2/authorize/callback`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      user_id: "U000000001",
      redirect_uri: oauthRedirectUri,
      scope: "chat:write,channels:read",
      client_id: oauthClientId,
    }).toString(),
  });
  expect(callback.status).toBe(302);
  const code = new URL(callback.headers.get("Location")!).searchParams.get("code");
  expect(code).toBeTruthy();
  return code!;
}

describe("Slack Web API GET requests", () => {
  it("accepts GET query arguments for methods Slack serves with GET", async () => {
    const { app } = createSlackTestApp();
    const headers = { Authorization: `Bearer ${slackTestToken}` };

    const conversation = await app.request(`${base}/api/conversations.info?channel=C000000001`, {
      method: "GET",
      headers,
    });
    expect(conversation.status).toBe(200);
    const conversationBody = (await conversation.json()) as {
      ok: boolean;
      channel?: { id?: string };
    };
    expect(conversationBody.ok).toBe(true);
    expect(conversationBody.channel?.id).toBe("C000000001");

    const user = await app.request(`${base}/api/users.info?user=U000000001`, {
      method: "GET",
      headers,
    });
    expect(user.status).toBe(200);
    const userBody = (await user.json()) as { ok: boolean; user?: { id?: string } };
    expect(userBody.ok).toBe(true);
    expect(userBody.user?.id).toBe("U000000001");
  });

  it("merges query arguments with a POST body", async () => {
    const { app } = createSlackTestApp();
    const response = await app.request(`${base}/api/conversations.info?channel=C000000001`, {
      method: "POST",
      headers: authHeaders(),
      body: "{}",
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; channel?: { id?: string } };
    expect(body.ok).toBe(true);
    expect(body.channel?.id).toBe("C000000001");
  });

  it("exchanges an authorization code sent as GET query arguments", async () => {
    const { app, store } = createSlackTestApp();
    seedOAuthApp(store);
    const code = await authorizeCode(app);

    const query = new URLSearchParams({
      code,
      client_id: oauthClientId,
      client_secret: oauthClientSecret,
      redirect_uri: oauthRedirectUri,
    });
    const response = await app.request(`${base}/api/oauth.v2.access?${query.toString()}`, { method: "GET" });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      ok: boolean;
      access_token?: string;
      token_type?: string;
      scope?: string;
      app_id?: string;
      authed_user?: { id?: string };
    };
    expect(body.ok).toBe(true);
    expect(body.access_token).toMatch(/^xoxb-/);
    expect(body.token_type).toBe("bot");
    expect(body.scope).toBe("chat:write,channels:read");
    expect(body.app_id).toBe("A000000001");
    expect(body.authed_user?.id).toBe("U000000001");
  });

  it("exchanges an authorization code over GET with Basic client credentials", async () => {
    const { app, store } = createSlackTestApp();
    seedOAuthApp(store);
    const code = await authorizeCode(app);

    const response = await app.request(`${base}/api/oauth.v2.access?code=${code}`, {
      method: "GET",
      headers: {
        Authorization: `Basic ${Buffer.from(`${oauthClientId}:${oauthClientSecret}`).toString("base64")}`,
      },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; access_token?: string; app_id?: string };
    expect(body.ok).toBe(true);
    expect(body.access_token).toMatch(/^xoxb-/);
    expect(body.app_id).toBe("A000000001");
  });

  it("does not accept GET for block-actions simulation", async () => {
    const { app } = createSlackTestApp();
    const response = await app.request(`${base}/_slack/simulate/block-actions`, {
      method: "GET",
      headers: authHeaders(),
    });
    expect(response.status).toBe(404);
  });
});
