import { createServer as createHttpServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createRemoteJWKSet, jwtVerify } from "jose";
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

async function createPatchTargets(app: Hono, store: Store, token: string) {
  const ms = getMicrosoftStore(store);
  const alice = ms.users.findOneBy("email", "alice@contoso.com")!;
  const bob = ms.users.findOneBy("email", "bob@contoso.com")!;
  const teamId = "00000000-0000-4000-8000-000000000001";
  const channelId = "19:general@thread.tacv2";
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  const messageRes = await app.request(`${base}/v1.0/teams/${teamId}/channels/${channelId}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ body: { contentType: "text", content: "Original message" } }),
  });
  expect(messageRes.status).toBe(201);
  const message = (await messageRes.json()) as { id: string; etag: string };

  const replyRes = await app.request(
    `${base}/v1.0/teams/${teamId}/channels/${channelId}/messages/${message.id}/replies`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ body: { contentType: "text", content: "Original reply" } }),
    },
  );
  expect(replyRes.status).toBe(201);
  const reply = (await replyRes.json()) as { id: string; etag: string };

  const chatRes = await app.request(`${base}/v1.0/chats`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      chatType: "oneOnOne",
      members: [{ userId: alice.oid }, { userId: bob.oid }],
    }),
  });
  expect(chatRes.status).toBe(201);
  const chat = (await chatRes.json()) as { id: string };

  const chatMessageRes = await app.request(`${base}/v1.0/chats/${encodeURIComponent(chat.id)}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ body: { contentType: "text", content: "Original chat message" } }),
  });
  expect(chatMessageRes.status).toBe(201);
  const chatMessage = (await chatMessageRes.json()) as { id: string; etag: string };

  return [
    { path: `${base}/v1.0/teams/${teamId}/channels/${channelId}/messages/${message.id}`, etag: message.etag },
    {
      path: `${base}/v1.0/teams/${teamId}/channels/${channelId}/messages/${message.id}/replies/${reply.id}`,
      etag: reply.etag,
    },
    {
      path: `${base}/v1.0/chats/${encodeURIComponent(chat.id)}/messages/${chatMessage.id}`,
      etag: chatMessage.etag,
    },
  ];
}

function patchMessage(app: Hono, path: string, token: string, content: string) {
  return app.request(path, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ body: { contentType: "text", content } }),
  });
}

async function expectUpdatedPatch(
  res: { status: number; json(): Promise<unknown> },
  content: string,
  previousEtag: string,
) {
  expect(res.status).toBe(200);
  const body = (await res.json()) as { body: { content: string }; etag: string; lastEditedDateTime: string };
  expect(body.body.content).toBe(content);
  expect(body.etag).not.toBe(previousEtag);
  expect(body.lastEditedDateTime).toBeTruthy();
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

describe("Microsoft Teams Bot Framework and incoming webhooks", () => {
  it("seeds default Engineering team, General/Random channels, and incoming webhook", async () => {
    const { app } = createTeamsApp();
    const token = await issueUserToken(app, "testuser@outlook.com", "openid User.Read Team.ReadBasic.All");

    const teamsRes = await app.request(`${base}/v1.0/me/joinedTeams`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(teamsRes.status).toBe(200);
    const teamsBody = (await teamsRes.json()) as { value: Array<{ id: string; displayName: string }> };
    expect(teamsBody.value).toHaveLength(1);
    expect(teamsBody.value[0]!.displayName).toBe("Engineering");

    const channelsRes = await app.request(`${base}/v1.0/teams/${teamsBody.value[0]!.id}/channels`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(channelsRes.status).toBe(200);
    const channelsBody = (await channelsRes.json()) as { value: Array<{ id: string; displayName: string }> };
    expect(channelsBody.value.map((c) => c.displayName)).toEqual(["General", "Random"]);

    const whRes = await app.request(`${base}/webhooks/teams/wh_default`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Deploy", text: "Build succeeded" }),
    });
    expect(whRes.status).toBe(200);
    expect(await whRes.text()).toBe("1");

    const msgsRes = await app.request(
      `${base}/v1.0/teams/${teamsBody.value[0]!.id}/channels/19:general@thread.tacv2/messages`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    const msgsBody = (await msgsRes.json()) as { value: Array<{ subject: string; body: { content: string } }> };
    expect(msgsBody.value).toHaveLength(1);
    expect(msgsBody.value[0]!.subject).toBe("Deploy");
    expect(msgsBody.value[0]!.body.content).toBe("Build succeeded");
  });

  it("handles Bot Framework activities, signed webhooks, adaptive card invokes, and reactions", async () => {
    const botReceiver = await startReceiver((req) => {
      const payload = JSON.parse(req.body) as { type: string; name?: string; value?: unknown };
      if (payload.type === "invoke") {
        return {
          status: 200,
          body: JSON.stringify({ status: 200, body: { acknowledged: true, action: payload.value } }),
        };
      }
      return { status: 200, body: JSON.stringify({ ok: true }) };
    });

    const { app, store } = createTeamsApp({
      allowed_callback_hosts: ["127.0.0.1"],
      bots: [
        {
          app_id: "bot-app-1",
          app_secret: "bot-secret-1",
          name: "OpsBot",
          messaging_endpoint: `${botReceiver.url}/api/messages`,
        },
      ],
    });

    const botToken = await issueClientCredentialsToken(
      app,
      "bot-app-1",
      "bot-secret-1",
      "https://api.botframework.com/.default",
      "botframework.com",
    );

    const simMsgRes = await app.request(`${base}/_microsoft/simulate/message`, {
      method: "POST",
      headers: { Authorization: `Bearer ${botToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        bot: "bot-app-1",
        channel: "19:general@thread.tacv2",
        text: "deploy status",
        mention_bot: true,
      }),
    });
    expect(simMsgRes.status).toBe(200);
    const simMsgBody = (await simMsgRes.json()) as {
      ok: boolean;
      message_id: string;
      conversation_id: string;
      delivery: { success: boolean; status_code: number };
    };
    expect(simMsgBody.delivery.success).toBe(true);

    const authHeader = String(botReceiver.received[0]!.headers.authorization ?? "");
    expect(authHeader.startsWith("Bearer ")).toBe(true);
    const jwksRes = await app.request(`${base}/v1/.well-known/keys`);
    const jwks = (await jwksRes.json()) as { keys: Array<Record<string, unknown>> };
    const { payload: verifiedClaims } = await jwtVerify(
      authHeader.slice(7),
      async () => {
        const remote = createRemoteJWKSet(new URL(`${base}/v1/.well-known/keys`));
        expect(remote).toBeDefined();
        const { importJWK } = await import("jose");
        return importJWK(jwks.keys[0]! as any, "RS256");
      },
      { issuer: "https://api.botframework.com", audience: "bot-app-1" },
    );
    expect(verifiedClaims.serviceurl).toBe(base);

    const replyConvId = encodeURIComponent(`${simMsgBody.conversation_id};messageid=${simMsgBody.message_id}`);
    const botReplyRes = await app.request(`${base}/v3/conversations/${replyConvId}/activities`, {
      method: "POST",
      headers: { Authorization: `Bearer ${botToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "message",
        text: "All systems green",
        attachments: [
          {
            contentType: "application/vnd.microsoft.card.adaptive",
            content: { type: "AdaptiveCard", body: [{ type: "TextBlock", text: "Healthy" }] },
          },
        ],
      }),
    });
    expect(botReplyRes.status).toBe(200);
    const botReply = (await botReplyRes.json()) as { id: string };

    const repliesRes = await app.request(
      `${base}/v1.0/teams/00000000-0000-4000-8000-000000000001/channels/19:general@thread.tacv2/messages/${simMsgBody.message_id}/replies`,
      { headers: { Authorization: `Bearer ${botToken}` } },
    );
    const replies = (
      (await repliesRes.json()) as {
        value: Array<{ id: string; body: { content: string }; from: { application: { id: string } } }>;
      }
    ).value;
    expect(replies).toHaveLength(1);
    expect(replies[0]!.id).toBe(botReply.id);
    expect(replies[0]!.body.content).toBe("All systems green");
    expect(replies[0]!.from.application.id).toBe("bot-app-1");

    const invokeRes = await app.request(`${base}/_microsoft/simulate/invoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${botToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        bot: "bot-app-1",
        message_id: botReply.id,
        name: "adaptiveCard/action",
        value: { action: { verb: "approve" } },
      }),
    });
    expect(invokeRes.status).toBe(200);
    const invokeBody = (await invokeRes.json()) as { delivery: { response_body: { body: { acknowledged: boolean } } } };
    expect(invokeBody.delivery.response_body.body.acknowledged).toBe(true);

    const reactRes = await app.request(`${base}/_microsoft/simulate/reaction`, {
      method: "POST",
      headers: { Authorization: `Bearer ${botToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        bot: "bot-app-1",
        message_id: botReply.id,
        reaction_type: "like",
        action: "add",
      }),
    });
    expect(reactRes.status).toBe(200);
    const msgInStore = getMicrosoftStore(store).teamsMessages.findOneBy("message_id", botReply.id)!;
    expect(msgInStore.reactions).toHaveLength(1);

    const membersRes = await app.request(
      `${base}/v3/conversations/${encodeURIComponent(simMsgBody.conversation_id)}/pagedmembers`,
      {
        headers: { Authorization: `Bearer ${botToken}` },
      },
    );
    expect(membersRes.status).toBe(200);
    const membersBody = (await membersRes.json()) as { members: Array<{ aadObjectId: string }> };
    expect(membersBody.members.length).toBeGreaterThan(0);

    const dmRes = await app.request(`${base}/v3/conversations`, {
      method: "POST",
      headers: { Authorization: `Bearer ${botToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        isGroup: false,
        members: [{ aadObjectId: membersBody.members[0]!.aadObjectId }],
        activity: { type: "message", text: "Proactive DM" },
      }),
    });
    expect(dmRes.status).toBe(201);
    const dmBody = (await dmRes.json()) as { id: string; activityId: string; serviceUrl: string };
    expect(dmBody.activityId).toBeDefined();
    expect(dmBody.serviceUrl).toBe(base);
  });

  it("isolates bot DM fallback from human 1:1 chats and rejects unknown explicit simulator targets", async () => {
    const { app, store } = createTeamsApp({
      users: [
        { email: "alice@contoso.com", name: "Alice" },
        { email: "bob@contoso.com", name: "Bob" },
      ],
      bots: [{ app_id: "bot-1", app_secret: "bot-secret", name: "BotOne" }],
    });
    const ms = getMicrosoftStore(store);
    const alice = ms.users.findOneBy("email", "alice@contoso.com")!;
    const bob = ms.users.findOneBy("email", "bob@contoso.com")!;
    const userToken = await issueUserToken(app, "alice@contoso.com", "Chat.ReadWrite");
    const botToken = await issueClientCredentialsToken(
      app,
      "bot-1",
      "bot-secret",
      "https://api.botframework.com/.default",
    );

    const humanChatRes = await app.request(`${base}/v1.0/chats`, {
      method: "POST",
      headers: { Authorization: `Bearer ${userToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        chatType: "oneOnOne",
        members: [
          { "user@odata.bind": `https://graph.microsoft.com/v1.0/users('${alice.oid}')` },
          { "user@odata.bind": `https://graph.microsoft.com/v1.0/users('${bob.oid}')` },
        ],
      }),
    });
    const humanChat = (await humanChatRes.json()) as { id: string };

    const missingTarget = await app.request(`${base}/_microsoft/simulate/message`, {
      method: "POST",
      headers: { Authorization: `Bearer ${botToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        bot: "bot-1",
        user: "alice@contoso.com",
        chat_id: "19:does-not-exist@thread.v2",
        text: "hi",
      }),
    });
    expect(missingTarget.status).toBe(404);

    const dmRes = await app.request(`${base}/_microsoft/simulate/message`, {
      method: "POST",
      headers: { Authorization: `Bearer ${botToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ bot: "bot-1", user: "alice@contoso.com", text: "hello bot" }),
    });
    expect(dmRes.status).toBe(200);
    const dmBody = (await dmRes.json()) as { conversation_id: string };
    expect(dmBody.conversation_id).not.toBe(humanChat.id);

    const humanMsgs = await app.request(`${base}/v1.0/chats/${encodeURIComponent(humanChat.id)}/messages`, {
      headers: { Authorization: `Bearer ${userToken}` },
    });
    expect(((await humanMsgs.json()) as { value: unknown[] }).value).toHaveLength(0);
  });

  it("returns 200 with the updated message for bot client-credentials edits", async () => {
    const { app, store } = createTeamsApp({
      users: [
        { email: "alice@contoso.com", name: "Alice" },
        { email: "bob@contoso.com", name: "Bob" },
      ],
      oauth_clients: [
        {
          client_id: "patch-app",
          client_secret: "patch-app-secret",
          name: "Patch App",
          redirect_uris: ["http://localhost:3000/callback"],
        },
      ],
      bots: [{ app_id: "patch-bot", app_secret: "patch-bot-secret", name: "Patch Bot" }],
    });
    const setupToken = await issueUserToken(
      app,
      "alice@contoso.com",
      "ChannelMessage.Send Chat.ReadWrite",
      "patch-app",
      "patch-app-secret",
    );
    const botToken = await issueClientCredentialsToken(
      app,
      "patch-bot",
      "patch-bot-secret",
      "https://api.botframework.com/.default",
    );

    const targets = await createPatchTargets(app, store, setupToken);
    for (const target of targets) {
      const res = await patchMessage(app, target.path, botToken, "Edited by bot token");
      await expectUpdatedPatch(res, "Edited by bot token", target.etag);
    }
  });

  it("returns 200 for bot client-credentials edits under strict scopes when the token carries Graph scopes", async () => {
    const { app, store } = createTeamsApp({
      strict_scopes: true,
      users: [
        { email: "alice@contoso.com", name: "Alice" },
        { email: "bob@contoso.com", name: "Bob" },
      ],
      oauth_clients: [
        {
          client_id: "strict-app",
          client_secret: "strict-app-secret",
          name: "Strict App",
          redirect_uris: ["http://localhost:3000/callback"],
        },
      ],
      bots: [{ app_id: "strict-bot", app_secret: "strict-bot-secret", name: "Strict Bot" }],
    });
    const setupToken = await issueUserToken(
      app,
      "alice@contoso.com",
      "ChannelMessage.Send Chat.Create Chat.ReadWrite",
      "strict-app",
      "strict-app-secret",
    );
    const botToken = await issueClientCredentialsToken(
      app,
      "strict-bot",
      "strict-bot-secret",
      "ChannelMessage.Send ChatMessage.Send",
    );

    const targets = await createPatchTargets(app, store, setupToken);
    for (const target of targets) {
      const res = await patchMessage(app, target.path, botToken, "Edited by strict bot");
      await expectUpdatedPatch(res, "Edited by strict bot", target.etag);
    }
  });

  it("rejects application and bot tokens on /v1.0/me and delegated tokens on Bot Framework routes", async () => {
    const { app } = createTeamsApp({
      strict_scopes: true,
      users: [
        { email: "alice@contoso.com", name: "Alice" },
        { email: "bob@contoso.com", name: "Bob" },
      ],
      oauth_clients: [
        {
          client_id: "principal-app",
          client_secret: "principal-app-secret",
          name: "Principal App",
          redirect_uris: ["http://localhost:3000/callback"],
        },
      ],
      bots: [{ app_id: "principal-bot", app_secret: "principal-bot-secret", name: "Principal Bot" }],
    });
    const appToken = await issueClientCredentialsToken(
      app,
      "principal-app",
      "principal-app-secret",
      "https://graph.microsoft.com/.default",
    );
    const botToken = await issueClientCredentialsToken(
      app,
      "principal-bot",
      "principal-bot-secret",
      "https://api.botframework.com/.default",
    );
    const delegated = await issueDelegatedTokens(
      app,
      "alice@contoso.com",
      "Team.ReadBasic.All ChannelMessage.Send Chat.ReadWrite",
      "principal-app",
      "principal-app-secret",
    );

    for (const [label, token] of [
      ["application", appToken],
      ["bot", botToken],
    ] as const) {
      const me = await app.request(`${base}/v1.0/me`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(me.status, label).toBe(403);
    }

    const v3 = await app.request(`${base}/v3/conversations`, {
      method: "POST",
      headers: { Authorization: `Bearer ${delegated.accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ isGroup: false, members: [] }),
    });
    expect(v3.status).toBe(403);
  });

  it("keeps a channel incoming webhook working before deletion and returns 404 after the channel is deleted", async () => {
    const { app } = createTeamsApp({
      users: [
        { email: "alice@contoso.com", name: "Alice" },
        { email: "bob@contoso.com", name: "Bob" },
      ],
      teams: [
        {
          id: "custom-team-id",
          display_name: "Engineering",
          channels: [
            {
              id: "19:custom-general@thread.tacv2",
              display_name: "General",
              incoming_webhooks: [{ id: "wh_custom", name: "Custom Hook" }],
            },
            {
              id: "19:ephemeral@thread.tacv2",
              display_name: "Ephemeral",
              incoming_webhooks: [{ id: "wh_ephemeral", name: "Temp Hook" }],
            },
          ],
        },
      ],
    });
    const token = await issueUserToken(
      app,
      "alice@contoso.com",
      "ChannelMember.ReadWrite.All Channel.Delete.All Chat.ReadWrite",
    );

    const liveHook = await app.request(`${base}/webhooks/teams/wh_ephemeral`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "before delete" }),
    });
    expect(liveHook.status).toBe(200);
    expect(await liveHook.text()).toBe("1");

    const delChannel = await app.request(`${base}/v1.0/teams/custom-team-id/channels/19:ephemeral@thread.tacv2`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(delChannel.status).toBe(204);

    const deadHook = await app.request(`${base}/webhooks/teams/wh_ephemeral`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "should fail" }),
    });
    expect(deadHook.status).toBe(404);
  });

  it("returns 4xx rather than 500 for null JSON bodies and encoded percent route parameters", async () => {
    const { app } = createTeamsApp();
    const token = await issueUserToken(app, "testuser@outlook.com", "Team.Create Chat.ReadWrite");

    for (const req of [
      { path: "/v3/conversations", method: "POST" },
      { path: "/webhooks/teams/wh_default", method: "POST" },
    ]) {
      const res = await app.request(`${base}${req.path}`, {
        method: req.method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: "null",
      });
      expect(res.status, `${req.method} ${req.path}`).toBe(400);
    }

    const badConv = await app.request(`${base}/v3/conversations/%25/members`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(badConv.status).toBe(404);
  });

  it("blocks strict-mode simulator spoofing and rejects bot tokens on /v1.0/me", async () => {
    const store = new Store();
    const webhooks = new WebhookDispatcher();
    const tokenMap: TokenMap = new Map();
    const app = new Hono();
    app.use("*", authMiddleware(tokenMap, undefined, { login: "testuser@outlook.com", id: 1, scopes: ["User.Read"] }));
    microsoftPlugin.register(app as any, store, webhooks, base, tokenMap);
    microsoftPlugin.seed?.(store, base);
    seedFromConfig(store, base, {
      strict_scopes: true,
      bots: [{ app_id: "bot-strict", app_secret: "bot-secret", name: "StrictBot" }],
    });

    const forgedSim = await app.request(`${base}/_microsoft/simulate/message`, {
      method: "POST",
      headers: { Authorization: "Bearer fabricated-token", "Content-Type": "application/json" },
      body: JSON.stringify({ text: "spoofed" }),
    });
    expect(forgedSim.status).toBe(401);

    const botToken = await issueClientCredentialsToken(
      app,
      "bot-strict",
      "bot-secret",
      "https://api.botframework.com/.default",
    );
    const botOnMe = await app.request(`${base}/v1.0/me`, {
      headers: { Authorization: `Bearer ${botToken}` },
    });
    expect(botOnMe.status).toBe(403);
  });

  it("reuses the same bot DM conversation across proactive Connector and simulator in permissive mode", async () => {
    const store = new Store();
    const webhooks = new WebhookDispatcher();
    const tokenMap: TokenMap = new Map();
    const app = new Hono();
    app.use("*", authMiddleware(tokenMap, undefined, { login: "testuser@outlook.com", id: 1, scopes: ["User.Read"] }));
    microsoftPlugin.register(app as any, store, webhooks, base, tokenMap);
    microsoftPlugin.seed?.(store, base);
    seedFromConfig(store, base, {
      bots: [{ app_id: "perm-bot", app_secret: "perm-secret", name: "PermBot" }],
    });

    const user = getMicrosoftStore(store).users.findOneBy("email", "testuser@outlook.com")!;
    const proactive = await app.request(`${base}/v3/conversations`, {
      method: "POST",
      headers: { Authorization: "Bearer arbitrary-dev-token", "Content-Type": "application/json" },
      body: JSON.stringify({
        isGroup: false,
        members: [{ aadObjectId: user.oid }],
        activity: { type: "message", text: "Hello proactively" },
      }),
    });
    expect(proactive.status).toBe(201);
    const proactiveBody = (await proactive.json()) as { id: string };

    const simulated = await app.request(`${base}/_microsoft/simulate/message`, {
      method: "POST",
      headers: { Authorization: "Bearer arbitrary-dev-token", "Content-Type": "application/json" },
      body: JSON.stringify({ user: user.email, text: "Reply back" }),
    });
    expect(simulated.status).toBe(200);
    const simBody = (await simulated.json()) as { conversation_id: string };
    expect(simBody.conversation_id).toBe(proactiveBody.id);
  });

  it("creates channel threads from channelData.channel.id without creating chats", async () => {
    const { app, store } = createTeamsApp();
    const ms = getMicrosoftStore(store);
    const token = await issueUserToken(app, "testuser@outlook.com", "Chat.ReadWrite");
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const teamId = "00000000-0000-4000-8000-000000000001";
    const channelId = "19:general@thread.tacv2";
    const chatsBefore = ms.chats.all().length;

    const createRes = await app.request(`${base}/v3/conversations`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        channelData: { team: { id: teamId }, channel: { id: channelId } },
        activity: { type: "message", text: "Channel thread root" },
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; activityId: string; serviceUrl: string };
    expect(created.id).toBe(`${channelId};messageid=${created.activityId}`);
    expect(created.serviceUrl).toBe(base);
    expect(ms.chats.all()).toHaveLength(chatsBefore);

    const messagesRes = await app.request(
      `${base}/v1.0/teams/${teamId}/channels/${encodeURIComponent(channelId)}/messages`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(messagesRes.status).toBe(200);
    const messagesBody = (await messagesRes.json()) as { value: Array<{ id: string; body: { content: string } }> };
    expect(messagesBody.value.find((message) => message.id === created.activityId)?.body.content).toBe(
      "Channel thread root",
    );

    const membersRes = await app.request(`${base}/v3/conversations/${encodeURIComponent(created.id)}/members`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(membersRes.status).toBe(200);
    const members = (await membersRes.json()) as Array<{ aadObjectId: string }>;
    expect(members.length).toBeGreaterThan(0);

    const replyRes = await app.request(`${base}/v3/conversations/${encodeURIComponent(created.id)}/activities`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "message", text: "Thread reply" }),
    });
    expect(replyRes.status).toBe(200);
    const reply = (await replyRes.json()) as { id: string };

    const repliesRes = await app.request(
      `${base}/v1.0/teams/${teamId}/channels/${encodeURIComponent(channelId)}/messages/${created.activityId}/replies`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(repliesRes.status).toBe(200);
    const replies = (await repliesRes.json()) as { value: Array<{ id: string; replyToId: string }> };
    expect(replies.value.find((entry) => entry.id === reply.id)?.replyToId).toBe(created.activityId);

    const bareRes = await app.request(`${base}/v3/conversations`, {
      method: "POST",
      headers,
      body: JSON.stringify({ channelData: { channel: { id: channelId } } }),
    });
    expect(bareRes.status).toBe(201);
    const bare = (await bareRes.json()) as { id: string; activityId?: string };
    expect(bare.id).toBe(channelId);
    expect(bare.activityId).toBeUndefined();

    const unknownChannel = await app.request(`${base}/v3/conversations`, {
      method: "POST",
      headers,
      body: JSON.stringify({ channelData: { channel: { id: "19:missing@thread.tacv2" } } }),
    });
    expect(unknownChannel.status).toBe(404);

    const unknownTeam = await app.request(`${base}/v3/conversations`, {
      method: "POST",
      headers,
      body: JSON.stringify({ channelData: { team: { id: "missing-team" }, channel: { id: channelId } } }),
    });
    expect(unknownTeam.status).toBe(404);
    expect(ms.chats.all()).toHaveLength(chatsBefore);
  });

  it("preserves explicit empty activity text and existing bodies on Connector updates", async () => {
    const { app, store } = createTeamsApp();
    const token = await issueUserToken(app, "testuser@outlook.com", "Chat.ReadWrite");
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const user = getMicrosoftStore(store).users.findOneBy("email", "testuser@outlook.com")!;

    const createRes = await app.request(`${base}/v3/conversations`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        isGroup: false,
        members: [{ aadObjectId: user.oid }],
        activity: { type: "message", text: "Initial text" },
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; activityId: string };
    const activityPath = `${base}/v3/conversations/${encodeURIComponent(created.id)}/activities/${created.activityId}`;

    const cleared = await app.request(activityPath, {
      method: "PUT",
      headers,
      body: JSON.stringify({ text: "" }),
    });
    expect(cleared.status).toBe(200);
    expect(getMicrosoftStore(store).teamsMessages.findOneBy("message_id", created.activityId)!.body.content).toBe("");

    const htmlUpdate = await app.request(activityPath, {
      method: "PUT",
      headers,
      body: JSON.stringify({ text: "Updated text", textFormat: "xml" }),
    });
    expect(htmlUpdate.status).toBe(200);

    const attachmentsOnly = await app.request(activityPath, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content: { type: "AdaptiveCard" } }],
      }),
    });
    expect(attachmentsOnly.status).toBe(200);
    const stored = getMicrosoftStore(store).teamsMessages.findOneBy("message_id", created.activityId)!;
    expect(stored.body.content).toBe("Updated text");
    expect(stored.body.contentType).toBe("html");
    expect(stored.attachments).toHaveLength(1);
    expect(stored.last_edited_at).toBeTruthy();
  });

  it("persists simulator invoke conversations and rejects unknown targets", async () => {
    const receiver = await startReceiver(() => ({ status: 200, body: JSON.stringify({ ok: true }) }));
    const { app, store } = createTeamsApp({
      allowed_callback_hosts: ["127.0.0.1"],
      users: [{ email: "alice@contoso.com", name: "Alice" }],
      bots: [
        {
          app_id: "invoke-bot",
          app_secret: "invoke-secret",
          name: "InvokeBot",
          messaging_endpoint: `${receiver.url}/api/messages`,
        },
      ],
    });
    const botToken = await issueClientCredentialsToken(
      app,
      "invoke-bot",
      "invoke-secret",
      "https://api.botframework.com/.default",
    );
    const headers = { Authorization: `Bearer ${botToken}`, "Content-Type": "application/json" };

    const invokeRes = await app.request(`${base}/_microsoft/simulate/invoke`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        bot: "invoke-bot",
        user: "alice@contoso.com",
        name: "adaptiveCard/action",
        value: { verb: "approve" },
      }),
    });
    expect(invokeRes.status).toBe(200);
    const invokeBody = (await invokeRes.json()) as { conversation_id: string; delivery: { success: boolean } };
    expect(invokeBody.delivery.success).toBe(true);
    expect(getMicrosoftStore(store).chats.findOneBy("chat_id", invokeBody.conversation_id)).toBeDefined();

    const replyRes = await app.request(
      `${base}/v3/conversations/${encodeURIComponent(invokeBody.conversation_id)}/activities`,
      { method: "POST", headers, body: JSON.stringify({ type: "message", text: "Invoke reply" }) },
    );
    expect(replyRes.status).toBe(200);

    const membersRes = await app.request(
      `${base}/v3/conversations/${encodeURIComponent(invokeBody.conversation_id)}/members`,
      { headers: { Authorization: `Bearer ${botToken}` } },
    );
    expect(membersRes.status).toBe(200);

    for (const target of [
      { message_id: "999999999" },
      { chat_id: "19:missing@thread.v2" },
      { channel: "19:missing@thread.tacv2" },
    ]) {
      const res = await app.request(`${base}/_microsoft/simulate/invoke`, {
        method: "POST",
        headers,
        body: JSON.stringify({ bot: "invoke-bot", ...target }),
      });
      expect(res.status, JSON.stringify(target)).toBe(404);
    }
  });

  it("reports channel thread roots and group chats in simulator reactions", async () => {
    const received: Array<{
      conversation: { id: string; isGroup: boolean; conversationType: string };
      channelData: { tenant?: { id: string }; team?: { id: string }; channel?: { id: string } };
    }> = [];
    const receiver = await startReceiver((req) => {
      received.push(JSON.parse(req.body));
      return { status: 200, body: JSON.stringify({ ok: true }) };
    });
    const { app, store } = createTeamsApp({
      allowed_callback_hosts: ["127.0.0.1"],
      users: [
        { email: "alice@contoso.com", name: "Alice" },
        { email: "bob@contoso.com", name: "Bob" },
      ],
      bots: [
        {
          app_id: "react-bot",
          app_secret: "react-secret",
          name: "ReactBot",
          messaging_endpoint: `${receiver.url}/api/messages`,
        },
      ],
    });
    const ms = getMicrosoftStore(store);
    const alice = ms.users.findOneBy("email", "alice@contoso.com")!;
    const bob = ms.users.findOneBy("email", "bob@contoso.com")!;
    const botToken = await issueClientCredentialsToken(
      app,
      "react-bot",
      "react-secret",
      "https://api.botframework.com/.default",
    );
    const headers = { Authorization: `Bearer ${botToken}`, "Content-Type": "application/json" };
    const channelId = "19:general@thread.tacv2";

    const rootRes = await app.request(`${base}/v3/conversations`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        channelData: { channel: { id: channelId } },
        activity: { type: "message", text: "Reaction root" },
      }),
    });
    expect(rootRes.status).toBe(201);
    const root = (await rootRes.json()) as { id: string; activityId: string };
    const replyRes = await app.request(`${base}/v3/conversations/${encodeURIComponent(root.id)}/activities`, {
      method: "POST",
      headers,
      body: JSON.stringify({ type: "message", text: "Reaction reply" }),
    });
    expect(replyRes.status).toBe(200);
    const reply = (await replyRes.json()) as { id: string };

    const channelReaction = await app.request(`${base}/_microsoft/simulate/reaction`, {
      method: "POST",
      headers,
      body: JSON.stringify({ bot: "react-bot", message_id: reply.id, reaction_type: "like", action: "add" }),
    });
    expect(channelReaction.status).toBe(200);
    const channelActivity = received[received.length - 1]!;
    expect(channelActivity.conversation.id).toBe(`${channelId};messageid=${root.activityId}`);
    expect(channelActivity.conversation.conversationType).toBe("channel");
    expect(channelActivity.channelData.channel?.id).toBe(channelId);
    expect(channelActivity.channelData.team?.id).toBe("00000000-0000-4000-8000-000000000001");

    const groupRes = await app.request(`${base}/v3/conversations`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        isGroup: true,
        members: [{ aadObjectId: alice.oid }, { aadObjectId: bob.oid }],
        activity: { type: "message", text: "Group root" },
      }),
    });
    expect(groupRes.status).toBe(201);
    const group = (await groupRes.json()) as { id: string; activityId: string };

    const groupReaction = await app.request(`${base}/_microsoft/simulate/reaction`, {
      method: "POST",
      headers,
      body: JSON.stringify({ bot: "react-bot", message_id: group.activityId, reaction_type: "heart", action: "add" }),
    });
    expect(groupReaction.status).toBe(200);
    const groupActivity = received[received.length - 1]!;
    expect(groupActivity.conversation.id).toBe(group.id);
    expect(groupActivity.conversation.isGroup).toBe(true);
    expect(groupActivity.conversation.conversationType).toBe("groupChat");
    expect(groupActivity.channelData.tenant?.id).toBeDefined();
    expect(groupActivity.channelData.channel).toBeUndefined();
  });

  it("does not contact an unallowlisted local messaging endpoint", async () => {
    const receiver = await startReceiver(() => ({ status: 200, body: JSON.stringify({ ok: true }) }));
    const { app } = createTeamsApp({
      bots: [
        {
          app_id: "local-bot",
          app_secret: "local-secret",
          name: "LocalBot",
          messaging_endpoint: `${receiver.url}/api/messages`,
        },
      ],
    });
    const token = await issueUserToken(app, "testuser@outlook.com", "Chat.ReadWrite");

    const res = await app.request(`${base}/_microsoft/simulate/message`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ bot: "local-bot", channel: "19:general@thread.tacv2", text: "blocked" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      delivery: { success: boolean; status_code: number | null; response_body: { error: string } };
    };
    expect(body.delivery.success).toBe(false);
    expect(body.delivery.status_code).toBeNull();
    expect(body.delivery.response_body.error).toContain("disallowed");
    expect(receiver.received).toHaveLength(0);
  });

  it("requires the Bot Framework default scope for connector conversation creation under strict scopes", async () => {
    const { app, store } = createTeamsApp({
      strict_scopes: true,
      users: [{ email: "alice@contoso.com", name: "Alice" }],
      bots: [{ app_id: "scope-bot", app_secret: "scope-secret", name: "ScopeBot" }],
    });
    const alice = getMicrosoftStore(store).users.findOneBy("email", "alice@contoso.com")!;
    const graphToken = await issueClientCredentialsToken(
      app,
      "scope-bot",
      "scope-secret",
      "https://graph.microsoft.com/.default",
    );
    const botToken = await issueClientCredentialsToken(
      app,
      "scope-bot",
      "scope-secret",
      "https://api.botframework.com/.default",
    );
    const payload = JSON.stringify({ isGroup: false, members: [{ aadObjectId: alice.oid }] });

    const graphRes = await app.request(`${base}/v3/conversations`, {
      method: "POST",
      headers: { Authorization: `Bearer ${graphToken}`, "Content-Type": "application/json" },
      body: payload,
    });
    expect(graphRes.status).toBe(403);

    const botRes = await app.request(`${base}/v3/conversations`, {
      method: "POST",
      headers: { Authorization: `Bearer ${botToken}`, "Content-Type": "application/json" },
      body: payload,
    });
    expect(botRes.status).toBe(201);
  });
});
