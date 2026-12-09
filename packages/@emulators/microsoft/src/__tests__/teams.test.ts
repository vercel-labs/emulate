import { createServer as createHttpServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono, Store, WebhookDispatcher, authMiddleware, type TokenMap } from "@emulators/core";
import { getMicrosoftStore, microsoftPlugin, seedFromConfig, type MicrosoftSeedConfig } from "../index.js";
import { MAX_VALIDATION_RESPONSE_BYTES } from "../notifications.js";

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
  const body = (await tokRes.json()) as {
    access_token: string;
    refresh_token: string;
  };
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
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };

  const messageRes = await app.request(`${base}/v1.0/teams/${teamId}/channels/${channelId}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      body: { contentType: "text", content: "Original message" },
    }),
  });
  expect(messageRes.status).toBe(201);
  const message = (await messageRes.json()) as { id: string; etag: string };

  const replyRes = await app.request(
    `${base}/v1.0/teams/${teamId}/channels/${channelId}/messages/${message.id}/replies`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        body: { contentType: "text", content: "Original reply" },
      }),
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
    body: JSON.stringify({
      body: { contentType: "text", content: "Original chat message" },
    }),
  });
  expect(chatMessageRes.status).toBe(201);
  const chatMessage = (await chatMessageRes.json()) as {
    id: string;
    etag: string;
  };

  return [
    {
      path: `${base}/v1.0/teams/${teamId}/channels/${channelId}/messages/${message.id}`,
      etag: message.etag,
    },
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
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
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
  const body = (await res.json()) as {
    body: { content: string };
    etag: string;
    lastEditedDateTime: string;
  };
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
    req.on("data", (c) => {
      chunks.push(c);
    });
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
  it("seeds default Engineering team and General/Random channels", async () => {
    const { app } = createTeamsApp();
    const token = await issueUserToken(app, "testuser@outlook.com", "openid User.Read Team.ReadBasic.All");

    const teamsRes = await app.request(`${base}/v1.0/me/joinedTeams`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(teamsRes.status).toBe(200);
    const teamsBody = (await teamsRes.json()) as {
      value: Array<{ id: string; displayName: string }>;
    };
    expect(teamsBody.value).toHaveLength(1);
    expect(teamsBody.value[0]!.displayName).toBe("Engineering");

    const channelsRes = await app.request(`${base}/v1.0/teams/${teamsBody.value[0]!.id}/channels`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(channelsRes.status).toBe(200);
    const channelsBody = (await channelsRes.json()) as {
      value: Array<{ id: string; displayName: string }>;
    };
    expect(channelsBody.value.map((c) => c.displayName)).toEqual(["General", "Random"]);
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
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        displayName: "Platform",
        description: "Core platform",
        visibility: "private",
      }),
    });
    expect(createTeamRes.status).toBe(202);
    const location = createTeamRes.headers.get("location");
    expect(location).toContain("/v1.0/teams(");
    const opRes = await app.request(location!, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(opRes.status).toBe(200);
    const op = (await opRes.json()) as {
      status: string;
      targetResourceId: string;
    };
    expect(op.status).toBe("succeeded");
    const teamRes = await app.request(`${base}/v1.0/teams/${op.targetResourceId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(teamRes.status).toBe(200);
    const team = (await teamRes.json()) as { id: string; displayName: string };

    const usersRes = await app.request(`${base}/v1.0/users`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const users = ((await usersRes.json()) as { value: Array<{ id: string; mail: string }> }).value;
    const bob = users.find((u) => u.mail === "bob@contoso.com")!;

    const addMemberRes = await app.request(`${base}/v1.0/teams/${team.id}/members`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        "@odata.type": "#microsoft.graph.aadUserConversationMember",
        roles: [],
        "user@odata.bind": `https://graph.microsoft.com/v1.0/users('${bob.id}')`,
      }),
    });
    expect(addMemberRes.status).toBe(201);

    const createChanRes = await app.request(`${base}/v1.0/teams/${team.id}/channels`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        displayName: "Alerts",
        description: "Prod alerts",
      }),
    });
    expect(createChanRes.status).toBe(201);
    const channel = (await createChanRes.json()) as { id: string };

    for (let i = 1; i <= 3; i++) {
      const mRes = await app.request(`${base}/v1.0/teams/${team.id}/channels/${channel.id}/messages`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          body: { contentType: "text", content: `Message ${i}` },
        }),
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
    const page2 = (await page2Res.json()) as {
      value: Array<{ id: string; body: { content: string } }>;
    };
    expect(page2.value).toHaveLength(1);
    expect(page2.value[0]!.body.content).toBe("Message 1");

    const oldestId = page2.value[0]!.id;
    const replyRes = await app.request(
      `${base}/v1.0/teams/${team.id}/channels/${channel.id}/messages/${oldestId}/replies`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          body: { contentType: "html", content: "<b>Ack 1</b>" },
        }),
      },
    );
    expect(replyRes.status).toBe(201);
    const reply = (await replyRes.json()) as { id: string; replyToId: string };
    expect(reply.replyToId).toBe(oldestId);

    const reply2Res = await app.request(
      `${base}/v1.0/teams/${team.id}/channels/${channel.id}/messages/${oldestId}/replies`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          body: { contentType: "text", content: "Ack 2" },
        }),
      },
    );
    expect(reply2Res.status).toBe(201);

    const latestReplyRes = await app.request(
      `${base}/v1.0/teams/${team.id}/channels/${channel.id}/messages/${oldestId}/replies?$top=1`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    const latestReplies = (
      (await latestReplyRes.json()) as {
        value: Array<{ body: { content: string } }>;
      }
    ).value;
    expect(latestReplies).toHaveLength(1);
    expect(latestReplies[0]!.body.content).toBe("Ack 2");

    const patchRes = await app.request(`${base}/v1.0/teams/${team.id}/channels/${channel.id}/messages/${oldestId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        body: { contentType: "text", content: "Message 1 (edited)" },
      }),
    });
    expect(patchRes.status).toBe(204);

    const getPatchedRes = await app.request(
      `${base}/v1.0/teams/${team.id}/channels/${channel.id}/messages/${oldestId}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(getPatchedRes.status).toBe(200);
    const patched = (await getPatchedRes.json()) as {
      body: { content: string };
      lastEditedDateTime: string;
    };
    expect(patched.body.content).toBe("Message 1 (edited)");
    expect(patched.lastEditedDateTime).toBeTruthy();

    const afterEditRes = await app.request(`${base}/v1.0/teams/${team.id}/channels/${channel.id}/messages?$top=1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const afterEdit = (
      (await afterEditRes.json()) as {
        value: Array<{ body: { content: string } }>;
      }
    ).value;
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
        {
          "user@odata.bind": `https://graph.microsoft.com/v1.0/users('${alice.oid}')`,
        },
        {
          "user@odata.bind": `https://graph.microsoft.com/v1.0/users('${bob.oid}')`,
        },
      ],
    };
    const r1 = await app.request(`${base}/v1.0/chats`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(createPayload),
    });
    const r2 = await app.request(`${base}/v1.0/chats`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(createPayload),
    });
    const c1 = (await r1.json()) as { id: string };
    const c2 = (await r2.json()) as { id: string };
    expect(c1.id).toBe(c2.id);

    const msgRes = await app.request(`${base}/v1.0/chats/${encodeURIComponent(c1.id)}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        body: { contentType: "text", content: "Hey Bob" },
      }),
    });
    expect(msgRes.status).toBe(201);
    const firstChatMsg = (await msgRes.json()) as { id: string };

    const msg2Res = await app.request(`${base}/v1.0/chats/${encodeURIComponent(c1.id)}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        body: { contentType: "text", content: "Second ping" },
      }),
    });
    expect(msg2Res.status).toBe(201);

    const latestChatMsgRes = await app.request(`${base}/v1.0/chats/${encodeURIComponent(c1.id)}/messages?$top=1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const latestChatMsgs = (
      (await latestChatMsgRes.json()) as {
        value: Array<{ body: { content: string } }>;
      }
    ).value;
    expect(latestChatMsgs).toHaveLength(1);
    expect(latestChatMsgs[0]!.body.content).toBe("Second ping");

    await app.request(`${base}/v1.0/chats/${encodeURIComponent(c1.id)}/messages/${firstChatMsg.id}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        body: { contentType: "text", content: "Hey Bob (edited)" },
      }),
    });
    const editedChatTopRes = await app.request(`${base}/v1.0/chats/${encodeURIComponent(c1.id)}/messages?$top=1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const editedChatTop = (
      (await editedChatTopRes.json()) as {
        value: Array<{ body: { content: string } }>;
      }
    ).value;
    expect(editedChatTop[0]!.body.content).toBe("Hey Bob (edited)");

    const listChatsRes = await app.request(`${base}/v1.0/me/chats`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const chats = ((await listChatsRes.json()) as { value: Array<{ id: string }> }).value;
    expect(chats.some((ch) => ch.id === c1.id)).toBe(true);
  });

  it("scopes delegated chat listings and chat resources to chat membership", async () => {
    const { app, store } = createTeamsApp({
      strict_scopes: true,
      users: [
        { email: "alice@contoso.com", name: "Alice" },
        { email: "bob@contoso.com", name: "Bob" },
      ],
      oauth_clients: [
        {
          client_id: "chat-app",
          client_secret: "chat-secret",
          name: "Chat App",
          redirect_uris: ["http://localhost:3000/callback"],
        },
      ],
      chats: [{ members: ["bob@contoso.com", "testuser@outlook.com"] }],
    });
    const ms = getMicrosoftStore(store);
    const alice = ms.users.findOneBy("email", "alice@contoso.com")!;
    const bob = ms.users.findOneBy("email", "bob@contoso.com")!;
    const aliceToken = await issueUserToken(
      app,
      "alice@contoso.com",
      "Chat.ReadWrite Chat.Create",
      "chat-app",
      "chat-secret",
    );
    const appToken = await issueClientCredentialsToken(
      app,
      "chat-app",
      "chat-secret",
      "https://graph.microsoft.com/.default",
    );

    const createRes = await app.request(`${base}/v1.0/chats`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aliceToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ chatType: "oneOnOne", members: [{ userId: alice.oid }, { userId: bob.oid }] }),
    });
    expect(createRes.status).toBe(201);
    const aliceChat = (await createRes.json()) as { id: string };
    const seededChat = ms.chats.all().find((chat) => chat.chat_id !== aliceChat.id)!;

    const aliceChatsRes = await app.request(`${base}/v1.0/chats`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(aliceChatsRes.status).toBe(200);
    const aliceChats = ((await aliceChatsRes.json()) as { value: Array<{ id: string }> }).value;
    expect(aliceChats.map((chat) => chat.id)).toEqual([aliceChat.id]);

    const bobChatsRes = await app.request(`${base}/v1.0/users/${bob.oid}/chats`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(bobChatsRes.status).toBe(403);
    expect(((await bobChatsRes.json()) as { error: { code: string } }).error.code).toBe("ErrorAccessDenied");

    const ownChatsRes = await app.request(`${base}/v1.0/users/${alice.oid}/chats`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(ownChatsRes.status).toBe(200);
    expect(((await ownChatsRes.json()) as { value: Array<{ id: string }> }).value.map((chat) => chat.id)).toEqual([
      aliceChat.id,
    ]);

    const appChatsRes = await app.request(`${base}/v1.0/chats`, {
      headers: { Authorization: `Bearer ${appToken}` },
    });
    expect(appChatsRes.status).toBe(200);
    const appChats = ((await appChatsRes.json()) as { value: Array<{ id: string }> }).value;
    expect(appChats.map((chat) => chat.id).sort()).toEqual([aliceChat.id, seededChat.chat_id].sort());

    const appBobChatsRes = await app.request(`${base}/v1.0/users/${bob.oid}/chats`, {
      headers: { Authorization: `Bearer ${appToken}` },
    });
    expect(appBobChatsRes.status).toBe(200);
    expect(
      ((await appBobChatsRes.json()) as { value: Array<{ id: string }> }).value.map((chat) => chat.id).sort(),
    ).toEqual([aliceChat.id, seededChat.chat_id].sort());

    const memberMessages = await app.request(`${base}/v1.0/chats/${encodeURIComponent(aliceChat.id)}/messages`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(memberMessages.status).toBe(200);

    const nonMemberMessages = await app.request(
      `${base}/v1.0/chats/${encodeURIComponent(seededChat.chat_id)}/messages`,
      { headers: { Authorization: `Bearer ${aliceToken}` } },
    );
    expect(nonMemberMessages.status).toBe(403);

    const appMeChats = await app.request(`${base}/v1.0/me/chats`, {
      headers: { Authorization: `Bearer ${appToken}` },
    });
    expect(appMeChats.status).toBe(403);

    const unissued = await app.request(`${base}/v1.0/chats`, {
      headers: { Authorization: "Bearer not-issued" },
    });
    expect(unissued.status).toBe(401);
  });

  it("validates Graph subscriptions with validationToken and delivers change notifications", async () => {
    const receiver = await startReceiver((req) => {
      const url = new URL(req.url, "http://127.0.0.1");
      const token = url.searchParams.get("validationToken");
      if (token) {
        return {
          status: 200,
          headers: { "Content-Type": "text/plain" },
          body: token,
        };
      }
      return { status: 202, body: "" };
    });

    const { app } = createTeamsApp({
      allowed_callback_hosts: ["127.0.0.1"],
    });
    const token = await issueUserToken(app, "testuser@outlook.com", "ChannelMessage.Read.All ChannelMessage.Send");

    const badSubRes = await app.request(`${base}/v1.0/subscriptions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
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
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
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
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          body: { contentType: "text", content: "Notify me" },
        }),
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
    const notifiedMsg = (await fetchNotified.json()) as {
      body: { content: string };
    };
    expect(notifiedMsg.body.content).toBe("Notify me");

    const fetchODataId = await app.request(`${base}/v1.0/${payload.value[0]!.resourceData["@odata.id"]}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(fetchODataId.status).toBe(200);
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

  it("returns 200 with the updated message for OAuth-client client-credentials edits", async () => {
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

    const targets = await createPatchTargets(app, store, setupToken);
    for (const target of targets) {
      const res = await patchMessage(app, target.path, appToken, "Edited by application token");
      await expectUpdatedPatch(res, "Edited by application token", target.etag);
    }
  });

  it("revokes a delegated token across Teams endpoints", async () => {
    const { app } = createTeamsApp({
      strict_scopes: true,
      oauth_clients: [
        {
          client_id: "principal-app",
          client_secret: "principal-app-secret",
          name: "Principal App",
          redirect_uris: ["http://localhost:3000/callback"],
        },
      ],
    });
    const delegated = await issueDelegatedTokens(
      app,
      "testuser@outlook.com",
      "Team.ReadBasic.All",
      "principal-app",
      "principal-app-secret",
    );

    const teamsBefore = await app.request(`${base}/v1.0/teams`, {
      headers: { Authorization: `Bearer ${delegated.accessToken}` },
    });
    expect(teamsBefore.status).toBe(200);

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
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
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
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        body: { contentType: "text", content: "Fast write" },
      }),
    });
    const elapsed = Date.now() - start;
    expect(msgRes.status).toBe(201);
    expect(elapsed).toBeLessThan(150);

    await vi.waitFor(() => {
      expect(slowReceived).toHaveLength(2);
    });
  });

  it("enforces standard channel, 1:1 chat, seed IDs, and subscription expiry/redirects", async () => {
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
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ userId: bob.oid }),
      },
    );
    expect(stdMemberRes.status).toBe(400);

    const chatRes = await app.request(`${base}/v1.0/chats`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        chatType: "oneOnOne",
        members: [{ userId: alice.oid }, { userId: bob.oid }],
      }),
    });
    const chat = (await chatRes.json()) as { id: string };
    const chatAddMember = await app.request(`${base}/v1.0/chats/${encodeURIComponent(chat.id)}/members`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ userId: "testuser@outlook.com" }),
    });
    expect(chatAddMember.status).toBe(400);

    const delChannel = await app.request(`${base}/v1.0/teams/custom-team-id/channels/19:ephemeral@thread.tacv2`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(delChannel.status).toBe(204);

    const badExpiry = await app.request(`${base}/v1.0/subscriptions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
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
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        changeType: "created",
        notificationUrl: `${redirectServer.url}/redir`,
        resource: "teams/custom-team-id/channels/19:custom-general@thread.tacv2/messages",
        expirationDateTime: new Date(Date.now() + 3600_000).toISOString(),
      }),
    });
    expect(redirectSub.status).toBe(400);
  });

  it("cascades channel deletion and removes channel-scoped records", async () => {
    const { app, store } = createTeamsApp({
      allowed_callback_hosts: ["127.0.0.1"],
      users: [
        { email: "alice@contoso.com", name: "Alice" },
        { email: "bob@contoso.com", name: "Bob" },
      ],
      teams: [
        {
          id: "cascade-team",
          display_name: "Cascade",
          channels: [
            { id: "19:cascade-general@thread.tacv2", display_name: "General" },
            {
              id: "19:cascade-doomed@thread.tacv2",
              display_name: "Doomed",
              membership_type: "private",
              incoming_webhooks: [{ id: "wh_doomed", name: "Doomed Hook" }],
            },
            { id: "19:cascade-members@thread.tacv2", display_name: "Members", membership_type: "private" },
          ],
        },
      ],
    });
    const ms = getMicrosoftStore(store);
    const bob = ms.users.findOneBy("email", "bob@contoso.com")!;
    const token = await issueUserToken(
      app,
      "alice@contoso.com",
      "Channel.Delete.All ChannelMessage.Send ChannelMessage.Read ChannelMessage.ReadWrite ChannelMember.ReadWrite.All",
    );
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const generalId = "19:cascade-general@thread.tacv2";
    const doomedId = "19:cascade-doomed@thread.tacv2";
    const membersId = "19:cascade-members@thread.tacv2";
    const doomedPath = `${base}/v1.0/teams/cascade-team/channels/${encodeURIComponent(doomedId)}`;

    const messageRes = await app.request(`${doomedPath}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ body: { contentType: "text", content: "Root" } }),
    });
    expect(messageRes.status).toBe(201);
    const message = (await messageRes.json()) as { id: string };

    const replyRes = await app.request(`${doomedPath}/messages/${message.id}/replies`, {
      method: "POST",
      headers,
      body: JSON.stringify({ body: { contentType: "text", content: "Reply" } }),
    });
    expect(replyRes.status).toBe(201);
    const reply = (await replyRes.json()) as { id: string };

    const doomedMemberRes = await app.request(`${doomedPath}/members`, {
      method: "POST",
      headers,
      body: JSON.stringify({ userId: bob.oid }),
    });
    expect(doomedMemberRes.status).toBe(201);

    const membersChannelRes = await app.request(
      `${base}/v1.0/teams/cascade-team/channels/${encodeURIComponent(membersId)}/members`,
      { method: "POST", headers, body: JSON.stringify({ userId: bob.oid }) },
    );
    expect(membersChannelRes.status).toBe(201);

    const receiver = await startReceiver((req) => {
      const validationToken = new URL(req.url, "http://127.0.0.1").searchParams.get("validationToken");
      return validationToken
        ? { status: 200, headers: { "Content-Type": "text/plain" }, body: validationToken }
        : { status: 202, body: "" };
    });
    const expirationDateTime = new Date(Date.now() + 3600_000).toISOString();
    const doomedSubscriptions = [
      `teams/cascade-team/channels/${doomedId}/messages`,
      `teams('cascade-team')/channels('${doomedId}')/messages`,
    ];
    for (const resource of [...doomedSubscriptions, `teams/cascade-team/channels/${generalId}/messages`]) {
      const subRes = await app.request(`${base}/v1.0/subscriptions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          changeType: "created",
          notificationUrl: `${receiver.url}/hook`,
          resource,
          expirationDateTime,
        }),
      });
      expect(subRes.status).toBe(201);
    }

    const deleteChannelRes = await app.request(doomedPath, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(deleteChannelRes.status).toBe(204);

    const closedRequests: Array<{ method: string; path: string; body?: string }> = [
      { method: "GET", path: doomedPath },
      { method: "GET", path: `${doomedPath}/messages` },
      { method: "GET", path: `${doomedPath}/messages/${message.id}` },
      {
        method: "PATCH",
        path: `${doomedPath}/messages/${message.id}`,
        body: JSON.stringify({ body: { contentType: "text", content: "Edited" } }),
      },
      { method: "POST", path: `${doomedPath}/messages/${message.id}/softDelete` },
      { method: "GET", path: `${doomedPath}/messages/${message.id}/replies` },
      {
        method: "POST",
        path: `${doomedPath}/messages/${message.id}/replies`,
        body: JSON.stringify({ body: { contentType: "text", content: "Another reply" } }),
      },
      { method: "GET", path: `${doomedPath}/messages/${message.id}/replies/${reply.id}` },
      {
        method: "PATCH",
        path: `${doomedPath}/messages/${message.id}/replies/${reply.id}`,
        body: JSON.stringify({ body: { contentType: "text", content: "Edited reply" } }),
      },
      { method: "POST", path: `${doomedPath}/messages/${message.id}/replies/${reply.id}/softDelete` },
      { method: "GET", path: `${doomedPath}/members` },
    ];
    for (const closed of closedRequests) {
      const res = await app.request(closed.path, {
        method: closed.method,
        headers: closed.body ? headers : { Authorization: `Bearer ${token}` },
        ...(closed.body ? { body: closed.body } : {}),
      });
      expect(res.status, `${closed.method} ${closed.path}`).toBe(404);
    }

    expect(ms.teamsMessages.findBy("channel_id", doomedId)).toHaveLength(0);
    expect(ms.channelMembers.findBy("channel_id", doomedId)).toHaveLength(0);
    expect(ms.incomingWebhooks.findOneBy("webhook_id", "wh_doomed")).toBeUndefined();
    expect(ms.channels.findOneBy("channel_id", doomedId)).toBeUndefined();

    const remainingResources = ms.subscriptions.all().map((subscription) => subscription.resource);
    expect(remainingResources).toContain(`teams/cascade-team/channels/${generalId}/messages`);
    for (const resource of doomedSubscriptions) {
      expect(remainingResources).not.toContain(resource);
    }

    const bobTeamMember = ms.teamMembers
      .findBy("team_id", "cascade-team")
      .find((member) => member.user_oid === bob.oid)!;
    const deleteMemberRes = await app.request(`${base}/v1.0/teams/cascade-team/members/${bobTeamMember.member_id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(deleteMemberRes.status).toBe(204);
    expect(
      ms.channelMembers.findBy("user_oid", bob.oid).filter((member) => member.team_id === "cascade-team"),
    ).toHaveLength(0);
  });

  it("creates a team with explicit members and preserves the acting-user fallback", async () => {
    const { app, store } = createTeamsApp({
      users: [
        { email: "alice@contoso.com", name: "Alice" },
        { email: "bob@contoso.com", name: "Bob" },
      ],
    });
    const ms = getMicrosoftStore(store);
    const alice = ms.users.findOneBy("email", "alice@contoso.com")!;
    const bob = ms.users.findOneBy("email", "bob@contoso.com")!;
    const testuser = ms.users.findOneBy("email", "testuser@outlook.com")!;
    const token = await issueUserToken(app, "bob@contoso.com", "Team.Create");
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    const createRes = await app.request(`${base}/v1.0/teams`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        displayName: "Explicit Team",
        members: [
          {
            "@odata.type": "#microsoft.graph.aadUserConversationMember",
            roles: ["owner"],
            "user@odata.bind": `https://graph.microsoft.com/v1.0/users('${alice.oid}')`,
          },
          { userId: bob.oid, roles: [] },
        ],
      }),
    });
    expect(createRes.status).toBe(202);
    const operationRes = await app.request(createRes.headers.get("location")!, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(operationRes.status).toBe(200);
    const operation = (await operationRes.json()) as { targetResourceId: string };

    const membersRes = await app.request(`${base}/v1.0/teams/${operation.targetResourceId}/members`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(membersRes.status).toBe(200);
    const members = (
      (await membersRes.json()) as {
        value: Array<{ userId: string; roles: string[] }>;
      }
    ).value;
    expect(members).toHaveLength(2);
    expect(members.find((member) => member.userId === alice.oid)?.roles).toEqual(["owner"]);
    expect(members.find((member) => member.userId === bob.oid)?.roles).toEqual([]);
    expect(members.some((member) => member.userId === testuser.oid)).toBe(false);
    expect(
      ms.channelMembers
        .findBy("team_id", operation.targetResourceId)
        .map((member) => member.user_oid)
        .sort(),
    ).toEqual([alice.oid, bob.oid].sort());

    const promotedRes = await app.request(`${base}/v1.0/teams`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        displayName: "Promoted Team",
        members: [{ userId: alice.oid, roles: [] }],
      }),
    });
    expect(promotedRes.status).toBe(202);
    const promotedOperationRes = await app.request(promotedRes.headers.get("location")!, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const promotedOperation = (await promotedOperationRes.json()) as { targetResourceId: string };
    const promotedMembers = ms.teamMembers.findBy("team_id", promotedOperation.targetResourceId);
    expect(promotedMembers).toHaveLength(1);
    expect(promotedMembers[0]!.user_oid).toBe(alice.oid);
    expect(promotedMembers[0]!.roles).toEqual(["owner"]);

    const fallbackRes = await app.request(`${base}/v1.0/teams`, {
      method: "POST",
      headers,
      body: JSON.stringify({ displayName: "Fallback Team" }),
    });
    expect(fallbackRes.status).toBe(202);
    const fallbackOperationRes = await app.request(fallbackRes.headers.get("location")!, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const fallbackOperation = (await fallbackOperationRes.json()) as { targetResourceId: string };
    const fallbackMembers = ms.teamMembers.findBy("team_id", fallbackOperation.targetResourceId);
    expect(fallbackMembers).toHaveLength(1);
    expect(fallbackMembers[0]!.user_oid).toBe(bob.oid);
    expect(fallbackMembers[0]!.roles).toEqual(["owner"]);

    const unknownRes = await app.request(`${base}/v1.0/teams`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        displayName: "Ghost Team",
        members: [{ userId: "missing@contoso.com" }],
      }),
    });
    expect(unknownRes.status).toBe(404);
    expect(ms.teams.all().some((team) => team.display_name === "Ghost Team")).toBe(false);
  });

  it("rejects oversized subscription validation responses", async () => {
    const { app } = createTeamsApp({ allowed_callback_hosts: ["127.0.0.1"] });
    const token = await issueUserToken(app, "testuser@outlook.com", "ChannelMessage.Read.All");
    const receiver = await startReceiver((req) => {
      const validationToken = new URL(req.url, "http://127.0.0.1").searchParams.get("validationToken");
      return {
        status: 200,
        headers: { "Content-Type": "text/plain" },
        body: validationToken ? validationToken.padEnd(MAX_VALIDATION_RESPONSE_BYTES + 1, "x") : "",
      };
    });
    const res = await app.request(`${base}/v1.0/subscriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        changeType: "created",
        notificationUrl: `${receiver.url}/hook`,
        resource: "teams/00000000-0000-4000-8000-000000000001/channels/19:general@thread.tacv2/messages",
        expirationDateTime: new Date(Date.now() + 3600_000).toISOString(),
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("ValidationError");
    expect(body.error.message).toContain("exceeded");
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
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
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
      headers: {
        Authorization: `Bearer ${scopedToken}`,
        "Content-Type": "application/json",
      },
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
      headers: {
        Authorization: `Bearer ${scopedToken}`,
        "Content-Type": "application/json",
      },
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
      headers: {
        Authorization: `Bearer ${ipv6Token}`,
        "Content-Type": "application/json",
      },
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
      headers: {
        Authorization: `Bearer ${ipv6PortToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        changeType: "created",
        notificationUrl: `${ipv6Receiver.url}/hook`,
        resource,
        expirationDateTime: exp,
      }),
    });
    expect(ipv6PortSub.status).toBe(201);
  });

  it("returns 4xx rather than 500 for null JSON bodies and encoded percent route parameters", async () => {
    const { app } = createTeamsApp();
    const token = await issueUserToken(app, "testuser@outlook.com", "Team.Create Chat.ReadWrite");

    for (const req of [
      { path: "/v1.0/teams", method: "POST" },
      {
        path: "/v1.0/teams/00000000-0000-4000-8000-000000000001",
        method: "PATCH",
      },
      { path: "/v1.0/chats", method: "POST" },
    ]) {
      const res = await app.request(`${base}${req.path}`, {
        method: req.method,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: "null",
      });
      expect(res.status, `${req.method} ${req.path}`).toBe(400);
    }

    const badChat = await app.request(`${base}/v1.0/chats/%25`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(badChat.status).toBe(404);
  });

  it("enforces operation scopes for Teams create and poll under strict scopes", async () => {
    const { app } = createTeamsApp({
      strict_scopes: true,
    });
    const settingsToken = await issueUserToken(app, "testuser@outlook.com", "TeamSettings.ReadWrite.All");
    const createBySettings = await app.request(`${base}/v1.0/teams`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${settingsToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ displayName: "SettingsCreated" }),
    });
    expect(createBySettings.status).toBe(202);
    const pollBySettings = await app.request(createBySettings.headers.get("location")!, {
      headers: { Authorization: `Bearer ${settingsToken}` },
    });
    expect(pollBySettings.status).toBe(200);
  });

  it("returns 204 No Content when updating teams and channels", async () => {
    const { app } = createTeamsApp();
    const token = await issueUserToken(
      app,
      "testuser@outlook.com",
      "TeamSettings.ReadWrite.All ChannelSettings.ReadWrite.All",
    );
    const teamId = "00000000-0000-4000-8000-000000000001";
    const channelId = "19:general@thread.tacv2";

    const patchTeam = await app.request(`${base}/v1.0/teams/${teamId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ displayName: "Platform", description: "Platform engineering" }),
    });
    expect(patchTeam.status).toBe(204);
    expect(await patchTeam.text()).toBe("");

    const fetchedTeam = (await (
      await app.request(`${base}/v1.0/teams/${teamId}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json()) as { displayName: string; description: string };
    expect(fetchedTeam.displayName).toBe("Platform");
    expect(fetchedTeam.description).toBe("Platform engineering");

    const patchChannel = await app.request(`${base}/v1.0/teams/${teamId}/channels/${channelId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ displayName: "Announcements", description: "Team announcements" }),
    });
    expect(patchChannel.status).toBe(204);
    expect(await patchChannel.text()).toBe("");

    const fetchedChannel = (await (
      await app.request(`${base}/v1.0/teams/${teamId}/channels/${channelId}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json()) as { displayName: string; description: string };
    expect(fetchedChannel.displayName).toBe("Announcements");
    expect(fetchedChannel.description).toBe("Team announcements");
  });
});
