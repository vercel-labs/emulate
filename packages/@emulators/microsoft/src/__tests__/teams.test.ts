import { createServer as createHttpServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { Hono, Store, WebhookDispatcher, authMiddleware, type TokenMap } from "@emulators/core";
import { getMicrosoftStore, microsoftPlugin, seedFromConfig, type MicrosoftSeedConfig } from "../index.js";
import { postValidatedCallback } from "../notifications.js";

const dnsLookupMock = vi.hoisted(() => vi.fn());

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return {
    ...actual,
    lookup: (...args: Parameters<typeof actual.lookup>) =>
      dnsLookupMock.getMockImplementation() ? dnsLookupMock(...args) : actual.lookup(...args),
  };
});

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

async function expectEmptyPatch(res: { status: number; text(): Promise<string> }) {
  expect(res.status).toBe(204);
  expect(await res.text()).toBe("");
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
  dnsLookupMock.mockReset();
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

describe("Microsoft Teams emulation", () => {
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

  it("supports Graph teams, channels, members, messages, replies, softDelete, and $top pagination", async () => {
    const { app } = createTeamsApp({
      users: [
        { email: "alice@contoso.com", name: "Alice" },
        { email: "bob@contoso.com", name: "Bob" },
      ],
    });
    const token = await issueUserToken(
      app,
      "alice@contoso.com",
      "openid Team.Create Channel.Create ChannelMessage.Send",
    );

    const createTeamRes = await app.request(`${base}/v1.0/teams`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ displayName: "Platform", description: "Core platform", visibility: "private" }),
    });
    expect(createTeamRes.status).toBe(202);
    const location = createTeamRes.headers.get("location");
    expect(location).toContain("/v1.0/teams(");
    const opRes = await app.request(location!, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(opRes.status).toBe(200);
    const op = (await opRes.json()) as { status: string; targetResourceId: string };
    expect(op.status).toBe("succeeded");
    const teamRes = await app.request(`${base}/v1.0/teams/${op.targetResourceId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(teamRes.status).toBe(200);
    const team = (await teamRes.json()) as { id: string; displayName: string };

    const usersRes = await app.request(`${base}/v1.0/users`, { headers: { Authorization: `Bearer ${token}` } });
    const users = ((await usersRes.json()) as { value: Array<{ id: string; mail: string }> }).value;
    const bob = users.find((u) => u.mail === "bob@contoso.com")!;

    const addMemberRes = await app.request(`${base}/v1.0/teams/${team.id}/members`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        "@odata.type": "#microsoft.graph.aadUserConversationMember",
        roles: [],
        "user@odata.bind": `https://graph.microsoft.com/v1.0/users('${bob.id}')`,
      }),
    });
    expect(addMemberRes.status).toBe(201);

    const createChanRes = await app.request(`${base}/v1.0/teams/${team.id}/channels`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ displayName: "Alerts", description: "Prod alerts" }),
    });
    expect(createChanRes.status).toBe(201);
    const channel = (await createChanRes.json()) as { id: string };

    for (let i = 1; i <= 3; i++) {
      const mRes = await app.request(`${base}/v1.0/teams/${team.id}/channels/${channel.id}/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ body: { contentType: "text", content: `Message ${i}` } }),
      });
      expect(mRes.status).toBe(201);
    }

    const page1Res = await app.request(`${base}/v1.0/teams/${team.id}/channels/${channel.id}/messages?$top=2`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const page1 = (await page1Res.json()) as {
      value: Array<{ id: string; body: { content: string } }>;
      "@odata.nextLink"?: string;
    };
    expect(page1.value).toHaveLength(2);
    expect(page1.value.map((m) => m.body.content)).toEqual(["Message 3", "Message 2"]);
    expect(new URL(page1["@odata.nextLink"]!).searchParams.get("$skiptoken")).toBe("2");

    const page2Res = await app.request(page1["@odata.nextLink"]!, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const page2 = (await page2Res.json()) as { value: Array<{ id: string; body: { content: string } }> };
    expect(page2.value).toHaveLength(1);
    expect(page2.value[0]!.body.content).toBe("Message 1");

    const oldestId = page2.value[0]!.id;
    const replyRes = await app.request(
      `${base}/v1.0/teams/${team.id}/channels/${channel.id}/messages/${oldestId}/replies`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ body: { contentType: "html", content: "<b>Ack 1</b>" } }),
      },
    );
    expect(replyRes.status).toBe(201);
    const reply = (await replyRes.json()) as { id: string; replyToId: string };
    expect(reply.replyToId).toBe(oldestId);

    const reply2Res = await app.request(
      `${base}/v1.0/teams/${team.id}/channels/${channel.id}/messages/${oldestId}/replies`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ body: { contentType: "text", content: "Ack 2" } }),
      },
    );
    expect(reply2Res.status).toBe(201);

    const latestReplyRes = await app.request(
      `${base}/v1.0/teams/${team.id}/channels/${channel.id}/messages/${oldestId}/replies?$top=1`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    const latestReplies = ((await latestReplyRes.json()) as { value: Array<{ body: { content: string } }> }).value;
    expect(latestReplies).toHaveLength(1);
    expect(latestReplies[0]!.body.content).toBe("Ack 2");

    const patchRes = await app.request(`${base}/v1.0/teams/${team.id}/channels/${channel.id}/messages/${oldestId}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ body: { contentType: "text", content: "Message 1 (edited)" } }),
    });
    expect(patchRes.status).toBe(204);

    const getPatchedRes = await app.request(
      `${base}/v1.0/teams/${team.id}/channels/${channel.id}/messages/${oldestId}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(getPatchedRes.status).toBe(200);
    const patched = (await getPatchedRes.json()) as { body: { content: string }; lastEditedDateTime: string };
    expect(patched.body.content).toBe("Message 1 (edited)");
    expect(patched.lastEditedDateTime).toBeTruthy();

    const afterEditRes = await app.request(`${base}/v1.0/teams/${team.id}/channels/${channel.id}/messages?$top=1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const afterEdit = ((await afterEditRes.json()) as { value: Array<{ body: { content: string } }> }).value;
    expect(afterEdit[0]!.body.content).toBe("Message 1 (edited)");

    const delReplyRes = await app.request(
      `${base}/v1.0/teams/${team.id}/channels/${channel.id}/messages/${oldestId}/replies/${reply.id}/softDelete`,
      { method: "POST", headers: { Authorization: `Bearer ${token}` } },
    );
    expect(delReplyRes.status).toBe(204);

    const delRes = await app.request(
      `${base}/v1.0/teams/${team.id}/channels/${channel.id}/messages/${oldestId}/softDelete`,
      { method: "POST", headers: { Authorization: `Bearer ${token}` } },
    );
    expect(delRes.status).toBe(204);
  });

  it("supports Graph 1:1 and group chats and deduplicates oneOnOne chats", async () => {
    const { app, store } = createTeamsApp({
      users: [
        { email: "alice@contoso.com", name: "Alice" },
        { email: "bob@contoso.com", name: "Bob" },
      ],
    });
    const ms = getMicrosoftStore(store);
    const alice = ms.users.findOneBy("email", "alice@contoso.com")!;
    const bob = ms.users.findOneBy("email", "bob@contoso.com")!;
    const token = await issueUserToken(app, "alice@contoso.com", "Chat.ReadWrite");

    const createPayload = {
      chatType: "oneOnOne",
      members: [
        { "user@odata.bind": `https://graph.microsoft.com/v1.0/users('${alice.oid}')` },
        { "user@odata.bind": `https://graph.microsoft.com/v1.0/users('${bob.oid}')` },
      ],
    };
    const r1 = await app.request(`${base}/v1.0/chats`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(createPayload),
    });
    const r2 = await app.request(`${base}/v1.0/chats`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(createPayload),
    });
    const c1 = (await r1.json()) as { id: string };
    const c2 = (await r2.json()) as { id: string };
    expect(c1.id).toBe(c2.id);

    const msgRes = await app.request(`${base}/v1.0/chats/${encodeURIComponent(c1.id)}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ body: { contentType: "text", content: "Hey Bob" } }),
    });
    expect(msgRes.status).toBe(201);
    const firstChatMsg = (await msgRes.json()) as { id: string };

    const msg2Res = await app.request(`${base}/v1.0/chats/${encodeURIComponent(c1.id)}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ body: { contentType: "text", content: "Second ping" } }),
    });
    expect(msg2Res.status).toBe(201);

    const latestChatMsgRes = await app.request(`${base}/v1.0/chats/${encodeURIComponent(c1.id)}/messages?$top=1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const latestChatMsgs = ((await latestChatMsgRes.json()) as { value: Array<{ body: { content: string } }> }).value;
    expect(latestChatMsgs).toHaveLength(1);
    expect(latestChatMsgs[0]!.body.content).toBe("Second ping");

    await app.request(`${base}/v1.0/chats/${encodeURIComponent(c1.id)}/messages/${firstChatMsg.id}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ body: { contentType: "text", content: "Hey Bob (edited)" } }),
    });
    const editedChatTopRes = await app.request(`${base}/v1.0/chats/${encodeURIComponent(c1.id)}/messages?$top=1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const editedChatTop = ((await editedChatTopRes.json()) as { value: Array<{ body: { content: string } }> }).value;
    expect(editedChatTop[0]!.body.content).toBe("Hey Bob (edited)");

    const listChatsRes = await app.request(`${base}/v1.0/me/chats`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const chats = ((await listChatsRes.json()) as { value: Array<{ id: string }> }).value;
    expect(chats.some((ch) => ch.id === c1.id)).toBe(true);
  });

  it("validates Graph subscriptions with validationToken and delivers change notifications", async () => {
    const receiver = await startReceiver((req) => {
      const url = new URL(req.url, "http://127.0.0.1");
      const token = url.searchParams.get("validationToken");
      if (token) {
        return { status: 200, headers: { "Content-Type": "text/plain" }, body: token };
      }
      return { status: 202, body: "" };
    });

    const { app } = createTeamsApp({
      allowed_callback_hosts: ["127.0.0.1"],
    });
    const token = await issueUserToken(app, "testuser@outlook.com", "ChannelMessage.Read.All ChannelMessage.Send");

    const badSubRes = await app.request(`${base}/v1.0/subscriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        changeType: "created",
        notificationUrl: "http://127.0.0.1:1/unreachable",
        resource: "teams/00000000-0000-4000-8000-000000000001/channels/19:general@thread.tacv2/messages",
        expirationDateTime: new Date(Date.now() + 3600_000).toISOString(),
      }),
    });
    expect(badSubRes.status).toBe(400);

    const subRes = await app.request(`${base}/v1.0/subscriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        changeType: "created,updated",
        notificationUrl: `${receiver.url}/notify`,
        resource: "teams/00000000-0000-4000-8000-000000000001/channels/19:general@thread.tacv2/messages",
        expirationDateTime: new Date(Date.now() + 3600_000).toISOString(),
        clientState: "secret-state",
      }),
    });
    expect(subRes.status).toBe(201);

    await app.request(
      `${base}/v1.0/teams/00000000-0000-4000-8000-000000000001/channels/19:general@thread.tacv2/messages`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ body: { contentType: "text", content: "Notify me" } }),
      },
    );

    await vi.waitFor(() => {
      expect(receiver.received.filter((r) => !r.url.includes("validationToken"))).toHaveLength(1);
    });
    const notifications = receiver.received.filter((r) => !r.url.includes("validationToken"));
    const payload = JSON.parse(notifications[0]!.body) as {
      value: Array<{
        changeType: string;
        clientState: string;
        resource: string;
        resourceData: { "@odata.id": string };
      }>;
    };
    expect(payload.value[0]!.changeType).toBe("created");
    expect(payload.value[0]!.clientState).toBe("secret-state");
    expect(payload.value[0]!.resource).toContain("messages");

    const fetchNotified = await app.request(`${base}/v1.0/${payload.value[0]!.resource}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(fetchNotified.status).toBe(200);
    const notifiedMsg = (await fetchNotified.json()) as { body: { content: string } };
    expect(notifiedMsg.body.content).toBe("Notify me");

    const fetchODataId = await app.request(`${base}/v1.0/${payload.value[0]!.resourceData["@odata.id"]}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(fetchODataId.status).toBe(200);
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

    for (const tab of ["messages", "teams", "chats", "users", "bots", "deliveries"]) {
      const htmlRes = await app.request(`${base}/?tab=${tab}`);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain("Microsoft Inspector");
    }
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

  it("selects credential registry by requested scope when bot and OAuth client share an app ID", async () => {
    const { app } = createTeamsApp({
      oauth_clients: [
        {
          client_id: "shared-app-id",
          client_secret: "graph-secret",
          name: "Shared Graph Client",
          redirect_uris: ["http://localhost:3000/callback"],
        },
      ],
      bots: [
        {
          app_id: "shared-app-id",
          app_secret: "bot-secret",
          name: "Shared Bot",
        },
      ],
    });

    const graphRes = await app.request(`${base}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: "shared-app-id",
        client_secret: "graph-secret",
        scope: "https://graph.microsoft.com/.default",
      }).toString(),
    });
    expect(graphRes.status).toBe(200);

    const botRes = await app.request(`${base}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: "shared-app-id",
        client_secret: "bot-secret",
        scope: "https://api.botframework.com/.default",
      }).toString(),
    });
    expect(botRes.status).toBe(200);
  });

  it("returns 204 with an empty body for delegated channel, reply, and chat message edits", async () => {
    const { app, store } = createTeamsApp({
      users: [
        { email: "alice@contoso.com", name: "Alice" },
        { email: "bob@contoso.com", name: "Bob" },
      ],
    });
    const delegated = await issueDelegatedTokens(app, "alice@contoso.com", "ChannelMessage.Send Chat.ReadWrite");
    const targets = await createPatchTargets(app, store, delegated.accessToken);

    for (const target of targets) {
      await expectEmptyPatch(
        await patchMessage(app, target.path, delegated.accessToken, "Edited with authorization code"),
      );
    }

    const refreshRes = await app.request(`${base}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: delegated.refreshToken,
        client_id: "client-1",
        client_secret: "secret-1",
      }).toString(),
    });
    expect(refreshRes.status).toBe(200);
    const refreshed = ((await refreshRes.json()) as { access_token: string }).access_token;

    for (const target of targets) {
      await expectEmptyPatch(await patchMessage(app, target.path, refreshed, "Edited with refresh token"));
    }
  });

  it("returns 200 with the updated message for application and bot client-credentials edits", async () => {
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
    const appToken = await issueClientCredentialsToken(
      app,
      "patch-app",
      "patch-app-secret",
      "https://graph.microsoft.com/.default",
    );
    const botToken = await issueClientCredentialsToken(
      app,
      "patch-bot",
      "patch-bot-secret",
      "https://api.botframework.com/.default",
    );

    for (const [label, token] of [
      ["application", appToken],
      ["bot", botToken],
    ] as const) {
      const targets = await createPatchTargets(app, store, setupToken);
      for (const target of targets) {
        const res = await patchMessage(app, target.path, token, `Edited by ${label} token`);
        await expectUpdatedPatch(res, `Edited by ${label} token`, target.etag);
      }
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

  it("rejects application and bot principals on delegated routes and revokes delegated tokens across Teams and Mail", async () => {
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
          app_roles: ["Mail.ReadWrite"],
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
      "Mail.Read Team.ReadBasic.All ChannelMessage.Send Chat.ReadWrite",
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

    const teamsBefore = await app.request(`${base}/v1.0/teams`, {
      headers: { Authorization: `Bearer ${delegated.accessToken}` },
    });
    expect(teamsBefore.status).toBe(200);

    const mailBefore = await app.request(`${base}/v1.0/me/mailFolders`, {
      headers: { Authorization: `Bearer ${delegated.accessToken}` },
    });
    expect(mailBefore.status).toBe(200);

    const revoke = await app.request(`${base}/oauth2/v2.0/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: delegated.accessToken }).toString(),
    });
    expect(revoke.status).toBe(200);

    const teamsAfter = await app.request(`${base}/v1.0/teams`, {
      headers: { Authorization: `Bearer ${delegated.accessToken}` },
    });
    expect(teamsAfter.status).toBe(401);

    const mailAfter = await app.request(`${base}/v1.0/me/mailFolders`, {
      headers: { Authorization: `Bearer ${delegated.accessToken}` },
    });
    expect(mailAfter.status).toBe(401);
  });

  it("delivers Graph change notifications asynchronously without blocking committed writes", async () => {
    const slowReceived: string[] = [];
    const slowServer = createHttpServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      const vt = u.searchParams.get("validationToken");
      if (vt) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(vt);
        return;
      }
      setTimeout(() => {
        slowReceived.push(u.pathname);
        res.writeHead(202);
        res.end();
      }, 220);
    });
    await new Promise<void>((r) => slowServer.listen(0, "127.0.0.1", r));
    const slowPort = (slowServer.address() as { port: number }).port;
    activeServers.push({
      close: () => new Promise<void>((resolve, reject) => slowServer.close((err) => (err ? reject(err) : resolve()))),
    });

    const { app } = createTeamsApp({
      allowed_callback_hosts: [`127.0.0.1:${slowPort}`],
    });
    const token = await issueUserToken(app, "testuser@outlook.com", "ChannelMessage.Read.All ChannelMessage.Send");
    const resource = "teams/00000000-0000-4000-8000-000000000001/channels/19:general@thread.tacv2/messages";

    for (const path of ["/sub1", "/sub2"]) {
      const subRes = await app.request(`${base}/v1.0/subscriptions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          changeType: "created",
          notificationUrl: `http://127.0.0.1:${slowPort}${path}`,
          resource,
          expirationDateTime: new Date(Date.now() + 3600_000).toISOString(),
        }),
      });
      expect(subRes.status).toBe(201);
    }

    const start = Date.now();
    const msgRes = await app.request(`${base}/v1.0/${resource}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ body: { contentType: "text", content: "Fast write" } }),
    });
    const elapsed = Date.now() - start;
    expect(msgRes.status).toBe(201);
    expect(elapsed).toBeLessThan(150);

    await vi.waitFor(() => {
      expect(slowReceived).toHaveLength(2);
    });
  });

  it("enforces standard channel, 1:1 chat, seed IDs, deleted channel webhooks, and subscription expiry/redirects", async () => {
    const { app, store } = createTeamsApp({
      allowed_callback_hosts: ["127.0.0.1"],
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
    const ms = getMicrosoftStore(store);
    expect(ms.teams.findOneBy("team_id", "custom-team-id")).toBeDefined();
    expect(ms.channels.findOneBy("channel_id", "19:custom-general@thread.tacv2")).toBeDefined();

    const alice = ms.users.findOneBy("email", "alice@contoso.com")!;
    const bob = ms.users.findOneBy("email", "bob@contoso.com")!;
    const token = await issueUserToken(
      app,
      "alice@contoso.com",
      "ChannelMember.ReadWrite.All Channel.Delete.All Chat.ReadWrite",
    );

    const stdMemberRes = await app.request(
      `${base}/v1.0/teams/custom-team-id/channels/19:custom-general@thread.tacv2/members`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ userId: bob.oid }),
      },
    );
    expect(stdMemberRes.status).toBe(400);

    const chatRes = await app.request(`${base}/v1.0/chats`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ chatType: "oneOnOne", members: [{ userId: alice.oid }, { userId: bob.oid }] }),
    });
    const chat = (await chatRes.json()) as { id: string };
    const chatAddMember = await app.request(`${base}/v1.0/chats/${encodeURIComponent(chat.id)}/members`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ userId: "testuser@outlook.com" }),
    });
    expect(chatAddMember.status).toBe(400);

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

    const badExpiry = await app.request(`${base}/v1.0/subscriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        changeType: "created",
        notificationUrl: "http://127.0.0.1:9999/notify",
        resource: "teams/custom-team-id/channels/19:custom-general@thread.tacv2/messages",
        expirationDateTime: "2020-01-01T00:00:00.000Z",
      }),
    });
    expect(badExpiry.status).toBe(400);

    const redirectServer = await startReceiver(() => ({
      status: 302,
      headers: { Location: "http://127.0.0.1:1/private" },
      body: "",
    }));
    const redirectSub = await app.request(`${base}/v1.0/subscriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        changeType: "created",
        notificationUrl: `${redirectServer.url}/redir`,
        resource: "teams/custom-team-id/channels/19:custom-general@thread.tacv2/messages",
        expirationDateTime: new Date(Date.now() + 3600_000).toISOString(),
      }),
    });
    expect(redirectSub.status).toBe(400);
  });

  it("blocks private, loopback, and metadata callback destinations unless explicitly allowlisted", async () => {
    const { app } = createTeamsApp();
    const token = await issueUserToken(app, "testuser@outlook.com", "ChannelMessage.Read.All");
    const resource = "teams/00000000-0000-4000-8000-000000000001/channels/19:general@thread.tacv2/messages";
    const exp = new Date(Date.now() + 3600_000).toISOString();

    for (const blockedUrl of [
      "http://127.0.0.1:8080/internal",
      "http://localhost:3000/webhook",
      "http://10.0.0.5/internal",
      "http://172.16.0.1/internal",
      "http://192.168.1.1/internal",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]:8080/internal",
      "http://[::ffff:127.0.0.1]:8080/internal",
    ]) {
      const res = await app.request(`${base}/v1.0/subscriptions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          changeType: "created",
          notificationUrl: blockedUrl,
          resource,
          expirationDateTime: exp,
        }),
      });
      expect(res.status, blockedUrl).toBe(400);
    }

    const receiver = await startReceiver((req) => {
      const vt = new URL(req.url, "http://127.0.0.1").searchParams.get("validationToken");
      return vt ? { status: 200, headers: { "Content-Type": "text/plain" }, body: vt } : { status: 202, body: "" };
    });
    const allowedPort = new URL(receiver.url).port;
    const scoped = createTeamsApp({
      allowed_callback_hosts: [`127.0.0.1:${allowedPort}`],
    });
    const scopedToken = await issueUserToken(scoped.app, "testuser@outlook.com", "ChannelMessage.Read.All");

    const wrongPort = await scoped.app.request(`${base}/v1.0/subscriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${scopedToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        changeType: "created",
        notificationUrl: "http://127.0.0.1:9999/other",
        resource,
        expirationDateTime: exp,
      }),
    });
    expect(wrongPort.status).toBe(400);

    const okSub = await scoped.app.request(`${base}/v1.0/subscriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${scopedToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        changeType: "created",
        notificationUrl: `${receiver.url}/hook`,
        resource,
        expirationDateTime: exp,
      }),
    });
    expect(okSub.status).toBe(201);

    const ipv6Receiver = await startReceiver((req) => {
      const vt = new URL(req.url, "http://[::1]").searchParams.get("validationToken");
      return vt ? { status: 200, headers: { "Content-Type": "text/plain" }, body: vt } : { status: 202, body: "" };
    }, "::1");
    const ipv6Scoped = createTeamsApp({
      allowed_callback_hosts: ["::1"],
    });
    const ipv6Token = await issueUserToken(ipv6Scoped.app, "testuser@outlook.com", "ChannelMessage.Read.All");
    const ipv6Sub = await ipv6Scoped.app.request(`${base}/v1.0/subscriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ipv6Token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        changeType: "created",
        notificationUrl: `${ipv6Receiver.url}/hook`,
        resource,
        expirationDateTime: exp,
      }),
    });
    expect(ipv6Sub.status).toBe(201);

    const ipv6PortScoped = createTeamsApp({
      allowed_callback_hosts: [`[::1]:${ipv6Receiver.port}`],
    });
    const ipv6PortToken = await issueUserToken(ipv6PortScoped.app, "testuser@outlook.com", "ChannelMessage.Read.All");
    const ipv6PortSub = await ipv6PortScoped.app.request(`${base}/v1.0/subscriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ipv6PortToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        changeType: "created",
        notificationUrl: `${ipv6Receiver.url}/hook`,
        resource,
        expirationDateTime: exp,
      }),
    });
    expect(ipv6PortSub.status).toBe(201);

    const privateScoped = createTeamsApp({
      allowed_callback_hosts: ["10.0.0.5", "169.254.169.254"],
    });
    const privateResult = await postValidatedCallback(privateScoped.store, "http://10.0.0.5:8080/hook", {
      headers: {},
      timeoutMs: 50,
    });
    expect(privateResult.ok).toBe(false);
    if (!privateResult.ok) {
      expect(privateResult.kind).toBe("request");
    }

    const metadataResult = await postValidatedCallback(privateScoped.store, "http://169.254.169.254/latest/meta-data", {
      headers: {},
      timeoutMs: 50,
    });
    expect(metadataResult.ok).toBe(false);
    if (!metadataResult.ok) {
      expect(metadataResult.kind).toBe("validation");
    }

    const rebindTrap = await startReceiver((req) => {
      const vt = new URL(req.url, "http://127.0.0.1").searchParams.get("validationToken");
      return vt ? { status: 200, headers: { "Content-Type": "text/plain" }, body: vt } : { status: 202, body: "" };
    });
    const unallowlisted = createTeamsApp();
    dnsLookupMock
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
    const rebindResult = await postValidatedCallback(
      unallowlisted.store,
      `http://rebind.test:${rebindTrap.port}/hook`,
      { headers: {}, timeoutMs: 100 },
    );
    expect(rebindResult.ok).toBe(false);
    expect(dnsLookupMock).toHaveBeenCalledTimes(1);
    expect(rebindTrap.received).toHaveLength(0);
  });

  it("returns 4xx rather than 500 for null JSON bodies and encoded percent route parameters", async () => {
    const { app } = createTeamsApp();
    const token = await issueUserToken(app, "testuser@outlook.com", "Team.Create Chat.ReadWrite");

    for (const req of [
      { path: "/v1.0/teams", method: "POST" },
      { path: "/v1.0/teams/00000000-0000-4000-8000-000000000001", method: "PATCH" },
      { path: "/v1.0/chats", method: "POST" },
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

    const badChat = await app.request(`${base}/v1.0/chats/%25`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(badChat.status).toBe(404);

    const badConv = await app.request(`${base}/v3/conversations/%25/members`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(badConv.status).toBe(404);
  });

  it("blocks strict-mode simulator spoofing, enforces token principals, and rejects off-origin tenant paths", async () => {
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

    const badTenant = await app.request(
      `${base}/%2F%2Fevil.com/oauth2/v2.0/authorize?client_id=x&redirect_uri=http://localhost:3000/cb`,
    );
    expect(badTenant.status).toBe(400);
    const badHtml = await badTenant.text();
    expect(badHtml).not.toContain("//evil.com");

    const settingsToken = await issueUserToken(app, "testuser@outlook.com", "TeamSettings.ReadWrite.All");
    const createBySettings = await app.request(`${base}/v1.0/teams`, {
      method: "POST",
      headers: { Authorization: `Bearer ${settingsToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ displayName: "SettingsCreated" }),
    });
    expect(createBySettings.status).toBe(202);
    const pollBySettings = await app.request(createBySettings.headers.get("location")!, {
      headers: { Authorization: `Bearer ${settingsToken}` },
    });
    expect(pollBySettings.status).toBe(200);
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
});
