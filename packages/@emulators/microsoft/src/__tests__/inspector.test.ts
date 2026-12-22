import { afterEach, describe, expect, it } from "vitest";
import { getMicrosoftStore } from "../index.js";
import {
  BASE,
  DEFAULT_TEAM_ID,
  GENERAL_CHANNEL_ID,
  REDIRECT_URI,
  api,
  channelPath,
  chatPath,
  closeActiveServers,
  createMicrosoftTestApp,
  expectTabsRender,
  issueClientCredentialsToken,
  issueUserToken,
  startReceiver,
} from "./test-helpers.js";

afterEach(async () => {
  await closeActiveServers();
});

describe("Microsoft Teams inspector", () => {
  it("renders seeded and created data across every inspector tab", async () => {
    const botReceiver = await startReceiver(() => ({ status: 200, body: JSON.stringify({ ok: true }) }));
    const { app, store } = createMicrosoftTestApp({
      allowed_callback_hosts: ["127.0.0.1"],
      users: [
        { email: "alice@contoso.com", name: "Alice" },
        { email: "bob@contoso.com", name: "Bob" },
      ],
      teams: [
        {
          id: DEFAULT_TEAM_ID,
          display_name: "Engineering",
          members: ["testuser@outlook.com", "alice@contoso.com"],
        },
      ],
      oauth_clients: [
        {
          client_id: "inspector-client",
          client_secret: "inspector-secret",
          name: "Inspector App",
          redirect_uris: [REDIRECT_URI],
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
      incoming_webhooks: [
        {
          id: "wh_inspector_secret",
          channel: GENERAL_CHANNEL_ID,
          name: "Inspector Incoming Webhook",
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

    const channelMessage = await api(app, "POST", `${channelPath(DEFAULT_TEAM_ID, GENERAL_CHANNEL_ID)}/messages`, {
      token,
      body: { body: { contentType: "text", content: "Inspector channel message" } },
    });
    expect(channelMessage.status).toBe(201);

    const chatResponse = await api(app, "POST", "/v1.0/chats", {
      token,
      body: {
        chatType: "group",
        topic: "Inspector Chat",
        members: [{ userId: alice.oid }, { userId: bob.oid }],
      },
    });
    expect(chatResponse.status).toBe(201);
    const chat = (await chatResponse.json()) as { id: string };

    const chatMessage = await api(app, "POST", `${chatPath(chat.id)}/messages`, {
      token,
      body: { body: { contentType: "text", content: "Inspector chat message" } },
    });
    expect(chatMessage.status).toBe(201);

    const botToken = await issueClientCredentialsToken(
      app,
      "inspector-bot",
      "inspector-secret",
      "https://api.botframework.com/.default",
    );
    expect(botToken.status).toBe(200);
    const simulated = await api(app, "POST", "/_microsoft/simulate/message", {
      token: botToken.access_token,
      body: {
        bot: "inspector-bot",
        channel: GENERAL_CHANNEL_ID,
        text: "Inspector bot activity",
        mention_bot: true,
      },
    });
    expect(simulated.status).toBe(200);
    expect(((await simulated.json()) as { delivery: { success: boolean } }).delivery.success).toBe(true);

    await expectTabsRender(app, {
      messages: ["Teams Messages", "Inspector channel message", "Inspector chat message"],
      teams: ["Teams", "Channels", "Engineering", "General", "Random"],
      chats: ["Chats", "Inspector Chat"],
      users: ["Users", "OAuth Clients", "alice@contoso.com", "Inspector App"],
      bots: ["Bots", "Incoming Webhooks", "InspectorBot", "Inspector Incoming Webhook", "/webhooks/teams/:webhookId"],
      deliveries: ["Outbound Deliveries", "bot_activity", `${botReceiver.url}/api/messages`],
    });

    const botsHtml = await (await api(app, "GET", "/?tab=bots")).text();
    expect(botsHtml).not.toContain("wh_inspector_secret");
  });

  it("enforces strict_scopes when enabled and renders inspector tabs", async () => {
    const { app } = createMicrosoftTestApp({
      strict_scopes: true,
      oauth_clients: [
        {
          client_id: "strict-client",
          client_secret: "strict-secret",
          name: "Strict App",
          redirect_uris: [REDIRECT_URI],
        },
      ],
    });

    expect((await api(app, "GET", `${BASE}/v1.0/teams`)).status).toBe(401);

    const userOnlyToken = await issueUserToken(
      app,
      "testuser@outlook.com",
      "User.Read",
      "strict-client",
      "strict-secret",
    );
    expect((await api(app, "GET", "/v1.0/me", { token: userOnlyToken })).status).toBe(200);

    const teamsDenied = await api(app, "GET", "/v1.0/teams", { token: userOnlyToken });
    expect(teamsDenied.status).toBe(403);
    expect(((await teamsDenied.json()) as { error: { code: string } }).error.code).toBe("Authorization_RequestDenied");

    const teamsToken = await issueUserToken(
      app,
      "testuser@outlook.com",
      "Team.ReadBasic.All",
      "strict-client",
      "strict-secret",
    );
    expect((await api(app, "GET", "/v1.0/teams", { token: teamsToken })).status).toBe(200);

    await expectTabsRender(app, {
      messages: "Teams Messages",
      teams: "Engineering",
      chats: "Chats",
      users: "OAuth Clients",
      bots: "No incoming webhooks seeded.",
      deliveries: "Outbound Deliveries",
    });
  });

  it("never renders webhook credentials, URL credentials, or client state", async () => {
    const { app, store } = createMicrosoftTestApp({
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
          channel: GENERAL_CHANNEL_ID,
          name: "Credential Hook",
        },
      ],
    });
    const ms = getMicrosoftStore(store);
    const now = new Date().toISOString();
    ms.subscriptions.insert({
      subscription_id: "leaky-subscription",
      resource: `teams/${DEFAULT_TEAM_ID}/channels/${GENERAL_CHANNEL_ID}/messages`,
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

    const posted = await api(app, "POST", "/webhooks/teams/wh_secret_credential_123", {
      body: { text: "Webhook posted message" },
    });
    expect(posted.status).toBe(200);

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
      const res = await api(app, "GET", `/?tab=${tab}`);
      expect(res.status).toBe(200);
      pages[tab] = await res.text();
    }

    for (const [tab, html] of Object.entries(pages)) {
      for (const secret of secrets) {
        expect(html, `${tab} leaked ${secret}`).not.toContain(secret);
      }
    }

    expect(pages.messages).toContain("Webhook posted message");
    expect(pages.messages).toContain("Credential Hook");
    expect(pages.messages).toContain("webhook");
    expect(pages.bots).toContain("/webhooks/teams/:webhookId");
    expect(pages.bots).toContain("http://127.0.0.1:9/api/messages");
    expect(pages.bots).toContain("http://127.0.0.1:9/hook");
    expect(pages.deliveries).toContain("http://127.0.0.1:9/hook");
    expect(pages.deliveries).toContain("[redacted]");
    expect(pages.users).toContain("http://localhost:3000/cb");
  });

  it("redacts credentials and query secrets from malformed URLs", async () => {
    const { app } = createMicrosoftTestApp({
      oauth_clients: [
        {
          client_id: "malformed-client",
          client_secret: "malformed-secret",
          name: "Malformed App",
          redirect_uris: [
            "http://user:pass@host:bad/cb?token=secret",
            "http://a@b:topsecret@host:bad/cb",
            "user:pass@host:bad/cb",
            "http://user:pass@host:bad\\cb",
            "//alice:hunter2@host/cb?token=rel-secret",
            "\\\\bob:secret99@host\\cb",
            "/\\carol:pw123@host/cb",
            "http:/dave:pw456@host/cb",
          ],
        },
      ],
      bots: [
        {
          app_id: "malformed-bot",
          app_secret: "malformed-bot-secret",
          name: "MalformedBot",
          messaging_endpoint: "http://bot:botpass@host:bad/api/messages?code=bot-secret",
        },
      ],
    });

    const pages: Record<string, string> = {};
    for (const tab of ["users", "bots", "deliveries"]) {
      const res = await api(app, "GET", `/?tab=${tab}`);
      expect(res.status, tab).toBe(200);
      pages[tab] = await res.text();
    }

    for (const [tab, html] of Object.entries(pages)) {
      for (const secret of [
        "user:pass",
        "pass",
        "topsecret",
        "token=secret",
        "botpass",
        "bot-secret",
        "malformed-secret",
        "alice:hunter2",
        "hunter2",
        "rel-secret",
        "secret99",
        "pw123",
        "pw456",
      ]) {
        expect(html, `${tab} leaked ${secret}`).not.toContain(secret);
      }
    }

    expect(pages.users).toContain("http://host:bad/cb");
    expect(pages.users).toContain("http://host:bad\\cb");
    expect(pages.users).toContain("host:bad/cb");
    expect(pages.users).toContain("//host/cb");
    expect(pages.users).toContain("\\\\host\\cb");
    expect(pages.users).toContain("/\\host/cb");
    expect(pages.users).toContain("http://host/cb");
    expect(pages.bots).toContain("http://host:bad/api/messages");
  });

  it("fails closed on ambiguous URL delimiters and query secrets", async () => {
    const { app } = createMicrosoftTestApp({
      oauth_clients: [
        {
          client_id: "ambiguous-client",
          client_secret: "ambiguous-secret",
          name: "Ambiguous App",
          redirect_uris: [
            "http://alice:hunter2?@callback.example/cb",
            "http://alice:hunter2#@callback.example/cb",
            "//alice:hunter2?@callback.example/cb",
            "myapp://user:pass?@callback.example/cb",
            "alice:hunter2?@callback.example/cb",
            "http://alice:hunter2/@callback.example/cb",
            "http://alice:hunter2\\@callback.example/cb",
            "http://host:bad?email=alice@example.com&token=querysecret",
            "http://host:bad/cb?email=alice@example.com&token=pathquerysecret",
          ],
        },
      ],
      bots: [
        {
          app_id: "ambiguous-bot",
          app_secret: "ambiguous-bot-secret",
          name: "AmbiguousBot",
          messaging_endpoint: "http://alice:hunter2?@callback.example/api/messages",
        },
      ],
    });

    const pages: Record<string, string> = {};
    for (const tab of ["users", "bots", "deliveries"]) {
      const res = await api(app, "GET", `/?tab=${tab}`);
      expect(res.status, tab).toBe(200);
      pages[tab] = await res.text();
    }

    for (const [tab, html] of Object.entries(pages)) {
      for (const secret of [
        "hunter2",
        "alice:hunter2",
        "user:pass",
        "querysecret",
        "pathquerysecret",
        "ambiguous-secret",
        "ambiguous-bot-secret",
      ]) {
        expect(html, `${tab} leaked ${secret}`).not.toContain(secret);
      }
      expect(html, tab).not.toContain("callback.example");
    }

    expect(pages.users).toContain("[redacted]");
    expect(pages.users).toContain("http://host:bad/cb");
    expect(pages.bots).toContain("[redacted]");
  });
});
