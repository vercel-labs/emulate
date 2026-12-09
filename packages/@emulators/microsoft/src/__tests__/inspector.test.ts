import { createServer as createHttpServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { Hono, Store, WebhookDispatcher, authMiddleware, type TokenMap } from "@emulators/core";
import { getMicrosoftStore, microsoftPlugin, seedFromConfig, type MicrosoftSeedConfig } from "../index.js";

const base = "http://localhost:4005";

function createTeamsApp(seedConfig?: MicrosoftSeedConfig) {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map();
  const app = new Hono();
  app.use("*", authMiddleware(tokenMap));
  microsoftPlugin.register(app as any, store, webhooks, base, tokenMap);
  microsoftPlugin.seed?.(store, base);
  if (seedConfig) {
    seedFromConfig(store, base, seedConfig);
  }
  return { app, store, tokenMap };
}

async function issueDelegatedTokens(
  app: Hono,
  email: string,
  scope: string,
  clientId = "client-1",
  clientSecret = "secret-1",
) {
  const authRes = await app.request(`${base}/oauth2/v2.0/authorize/callback`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      email,
      redirect_uri: "http://localhost:3000/callback",
      scope,
      state: "s",
      nonce: "",
      client_id: clientId,
      response_mode: "query",
      code_challenge: "",
      code_challenge_method: "",
    }).toString(),
  });
  const code = new URL(authRes.headers.get("location")!).searchParams.get("code")!;
  const tokRes = await app.request(`${base}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: "http://localhost:3000/callback",
    }).toString(),
  });
  const body = (await tokRes.json()) as { access_token: string; refresh_token: string };
  return { accessToken: body.access_token, refreshToken: body.refresh_token };
}

async function issueUserToken(
  app: Hono,
  email: string,
  scope: string,
  clientId = "client-1",
  clientSecret = "secret-1",
) {
  return (await issueDelegatedTokens(app, email, scope, clientId, clientSecret)).accessToken;
}

async function issueClientCredentialsToken(
  app: Hono,
  clientId: string,
  clientSecret: string,
  scope: string,
  tenant = "",
) {
  const path = tenant ? `/${tenant}/oauth2/v2.0/token` : "/oauth2/v2.0/token";
  const res = await app.request(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
      scope,
    }).toString(),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { access_token: string }).access_token;
}

const activeServers: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
});

async function startReceiver(
  handler: (req: {
    method: string;
    url: string;
    headers: Record<string, string | string[] | undefined>;
    body: string;
  }) => {
    status?: number;
    headers?: Record<string, string>;
    body?: string;
  },
  host = "127.0.0.1",
) {
  const received: Array<{
    method: string;
    url: string;
    headers: Record<string, string | string[] | undefined>;
    body: string;
  }> = [];
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const entry = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      received.push(entry);
      const out = handler(entry);
      res.writeHead(out.status ?? 200, out.headers ?? { "Content-Type": "application/json" });
      res.end(out.body ?? "{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const port = (server.address() as { port: number }).port;
  activeServers.push({
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  });
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  return { url: `http://${formattedHost}:${port}`, port, received };
}

describe("Microsoft Teams inspector", () => {
  it("renders seeded and created data across every inspector tab", async () => {
    const botReceiver = await startReceiver(() => ({ status: 200, body: JSON.stringify({ ok: true }) }));
    const { app, store } = createTeamsApp({
      allowed_callback_hosts: ["127.0.0.1"],
      users: [
        { email: "alice@contoso.com", name: "Alice" },
        { email: "bob@contoso.com", name: "Bob" },
      ],
      oauth_clients: [
        {
          client_id: "inspector-client",
          client_secret: "inspector-secret",
          name: "Inspector App",
          redirect_uris: ["http://localhost:3000/callback"],
        },
      ],
      bots: [
        {
          app_id: "inspector-bot",
          app_secret: "inspector-secret",
          name: "InspectorBot",
          messaging_endpoint: `${botReceiver.url}/api/messages`,
        },
      ],
    });
    const ms = getMicrosoftStore(store);
    const alice = ms.users.findOneBy("email", "alice@contoso.com")!;
    const bob = ms.users.findOneBy("email", "bob@contoso.com")!;
    const token = await issueUserToken(
      app,
      "alice@contoso.com",
      "ChannelMessage.Send Chat.Create Chat.ReadWrite ChatMessage.Send",
      "inspector-client",
      "inspector-secret",
    );

    const channelMessage = await app.request(
      `${base}/v1.0/teams/00000000-0000-4000-8000-000000000001/channels/19:general@thread.tacv2/messages`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ body: { contentType: "text", content: "Inspector channel message" } }),
      },
    );
    expect(channelMessage.status).toBe(201);

    const chatRes = await app.request(`${base}/v1.0/chats`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        chatType: "group",
        topic: "Inspector Chat",
        members: [{ userId: alice.oid }, { userId: bob.oid }],
      }),
    });
    expect(chatRes.status).toBe(201);
    const chat = (await chatRes.json()) as { id: string };

    const chatMessage = await app.request(`${base}/v1.0/chats/${encodeURIComponent(chat.id)}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ body: { contentType: "text", content: "Inspector chat message" } }),
    });
    expect(chatMessage.status).toBe(201);

    const botToken = await issueClientCredentialsToken(
      app,
      "inspector-bot",
      "inspector-secret",
      "https://api.botframework.com/.default",
    );
    const simulated = await app.request(`${base}/_microsoft/simulate/message`, {
      method: "POST",
      headers: { Authorization: `Bearer ${botToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        bot: "inspector-bot",
        channel: "19:general@thread.tacv2",
        text: "Inspector bot activity",
        mention_bot: true,
      }),
    });
    expect(simulated.status).toBe(200);
    const simulatedBody = (await simulated.json()) as { delivery: { success: boolean } };
    expect(simulatedBody.delivery.success).toBe(true);

    const expectedByTab: Record<string, string[]> = {
      messages: ["Teams Messages", "Inspector channel message", "Inspector chat message"],
      teams: ["Teams", "Channels", "Engineering", "General", "Random"],
      chats: ["Chats", "Inspector Chat"],
      users: ["Users", "OAuth Clients", "alice@contoso.com", "Inspector App"],
      bots: ["Bots", "Incoming Webhooks", "InspectorBot", "Default Incoming Webhook", "/webhooks/teams/:webhookId"],
      deliveries: ["Outbound Deliveries", "bot_activity", `${botReceiver.url}/api/messages`],
    };

    for (const [tab, needles] of Object.entries(expectedByTab)) {
      const htmlRes = await app.request(`${base}/?tab=${tab}`);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain("Microsoft Emulator");
      expect(html).toContain("Microsoft Inspector");
      for (const needle of needles) {
        expect(html, `${tab} tab is missing ${needle}`).toContain(needle);
      }
    }

    const botsHtml = await (await app.request(`${base}/?tab=bots`)).text();
    expect(botsHtml).not.toContain("/webhooks/teams/wh_default");
    expect(botsHtml).not.toContain("wh_default");
  });

  it("enforces strict_scopes when enabled and renders inspector tabs", async () => {
    const { app } = createTeamsApp({
      strict_scopes: true,
      oauth_clients: [
        {
          client_id: "strict-client",
          client_secret: "strict-secret",
          name: "Strict App",
          redirect_uris: ["http://localhost:3000/callback"],
        },
      ],
    });

    const noAuth = await app.request(`${base}/v1.0/teams`);
    expect(noAuth.status).toBe(401);

    const userOnlyToken = await issueUserToken(
      app,
      "testuser@outlook.com",
      "User.Read",
      "strict-client",
      "strict-secret",
    );
    const meOk = await app.request(`${base}/v1.0/me`, {
      headers: { Authorization: `Bearer ${userOnlyToken}` },
    });
    expect(meOk.status).toBe(200);

    const teamsDenied = await app.request(`${base}/v1.0/teams`, {
      headers: { Authorization: `Bearer ${userOnlyToken}` },
    });
    expect(teamsDenied.status).toBe(403);
    const deniedBody = (await teamsDenied.json()) as { error: { code: string } };
    expect(deniedBody.error.code).toBe("Authorization_RequestDenied");

    const teamsToken = await issueUserToken(
      app,
      "testuser@outlook.com",
      "Team.ReadBasic.All",
      "strict-client",
      "strict-secret",
    );
    const teamsOk = await app.request(`${base}/v1.0/teams`, {
      headers: { Authorization: `Bearer ${teamsToken}` },
    });
    expect(teamsOk.status).toBe(200);

    const expectedByTab: Record<string, string> = {
      messages: "Teams Messages",
      teams: "Engineering",
      chats: "Chats",
      users: "OAuth Clients",
      bots: "/webhooks/teams/:webhookId",
      deliveries: "Outbound Deliveries",
    };

    for (const [tab, expected] of Object.entries(expectedByTab)) {
      const htmlRes = await app.request(`${base}/?tab=${tab}`);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain("Microsoft Inspector");
      expect(html).toContain("Microsoft Emulator");
      expect(html).toContain(expected);
    }
  });

  it("never renders webhook credentials, URL credentials, or client state", async () => {
    const { app, store } = createTeamsApp({
      strict_scopes: true,
      oauth_clients: [
        {
          client_id: "leaky-client",
          client_secret: "leaky-secret",
          name: "Leaky App",
          redirect_uris: ["http://user:pass@localhost:3000/cb?token=redirect-secret"],
        },
      ],
      bots: [
        {
          app_id: "leaky-bot",
          app_secret: "leaky-bot-secret",
          name: "LeakyBot",
          messaging_endpoint: "http://bot:botpass@127.0.0.1:9/api/messages?code=bot-secret",
        },
      ],
      incoming_webhooks: [
        {
          id: "wh_secret_credential_123",
          channel: "19:general@thread.tacv2",
          name: "Credential Hook",
        },
      ],
    });
    const ms = getMicrosoftStore(store);
    const now = new Date().toISOString();
    ms.subscriptions.insert({
      subscription_id: "leaky-subscription",
      resource: "teams/00000000-0000-4000-8000-000000000001/channels/19:general@thread.tacv2/messages",
      change_type: "created",
      notification_url: "http://sub:subpass@127.0.0.1:9/hook?token=callback-secret",
      client_state: "subscription-client-state",
      expiration_date_time: now,
      tenant_id: "9188040d-6c67-4c5b-b112-36a304b66dad",
    });
    ms.deliveries.insert({
      delivery_id: "leaky-delivery",
      kind: "graph_notification",
      target_url: "http://sub:subpass@127.0.0.1:9/hook?token=callback-secret",
      event_type: "chatMessage.created",
      status_code: 200,
      success: true,
      payload: { value: [{ clientState: "subscription-client-state", changeType: "created" }] },
      response_body: null,
      delivered_at: now,
    });

    const secrets = [
      "wh_secret_credential_123",
      "redirect-secret",
      "bot-secret",
      "callback-secret",
      "subscription-client-state",
      "user:pass",
      "bot:botpass",
      "sub:subpass",
    ];
    const pages: Record<string, string> = {};
    for (const tab of ["messages", "teams", "chats", "users", "bots", "deliveries"]) {
      const res = await app.request(`${base}/?tab=${tab}`);
      expect(res.status).toBe(200);
      pages[tab] = await res.text();
    }

    for (const [tab, html] of Object.entries(pages)) {
      for (const secret of secrets) {
        expect(html, `${tab} leaked ${secret}`).not.toContain(secret);
      }
    }

    expect(pages.bots).toContain("/webhooks/teams/:webhookId");
    expect(pages.bots).toContain("http://127.0.0.1:9/api/messages");
    expect(pages.bots).toContain("http://127.0.0.1:9/hook");
    expect(pages.deliveries).toContain("http://127.0.0.1:9/hook");
    expect(pages.deliveries).toContain("[redacted]");
    expect(pages.users).toContain("http://localhost:3000/cb");
  });
});
