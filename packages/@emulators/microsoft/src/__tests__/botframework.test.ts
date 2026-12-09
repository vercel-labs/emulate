import { afterEach, describe, expect, it, vi } from "vitest";
import { jwtVerify } from "jose";
import type { Store } from "@emulators/core";
import { getMicrosoftStore } from "../index.js";
import {
  BASE,
  DEFAULT_TEAM_ID,
  GENERAL_CHANNEL_ID,
  REDIRECT_URI,
  api,
  apiJson,
  channelPath,
  chatPath,
  closeActiveServers,
  conversationPath,
  createMicrosoftTestApp,
  createPatchTargets,
  expectNullJsonBodyRejected,
  expectUpdatedPatch,
  issueClientCredentialsToken,
  issueUserToken,
  patchMessage,
  startReceiver,
} from "./test-helpers.js";

type TestApp = ReturnType<typeof createMicrosoftTestApp>["app"];

interface GraphMessage {
  id: string;
  etag: string;
  body: { contentType: string; content: string };
  from: { application: { id: string } | null; user: { id: string } | null };
}

interface Activity {
  conversation: { id: string; isGroup: boolean; conversationType: string };
  channelData: { tenant?: { id: string }; team?: { id: string }; channel?: { id: string } };
}

const BOT_SCOPE = "https://api.botframework.com/.default";
const GRAPH_SCOPE = "https://graph.microsoft.com/.default";
const TENANT = "9188040d-6c67-4c5b-b112-36a304b66dad";
const ALICE = { email: "alice@contoso.com", name: "Alice" };
const BOB = { email: "bob@contoso.com", name: "Bob" };
const FALLBACK = { login: "testuser@outlook.com", id: 1, scopes: ["User.Read"] };

const future = () => new Date(Date.now() + 3_600_000).toISOString();

function seedClient(clientId: string) {
  return {
    client_id: clientId,
    client_secret: `${clientId}-secret`,
    name: clientId,
    redirect_uris: [REDIRECT_URI],
  };
}

function startActivityReceiver() {
  return startReceiver(() => ({ status: 200, body: JSON.stringify({ ok: true }) }));
}

async function botToken(app: TestApp, appId: string) {
  const issued = await issueClientCredentialsToken(app, appId, `${appId}-secret`, BOT_SCOPE);
  expect(issued.status).toBe(200);
  return issued.access_token;
}

async function expectStatus(
  app: TestApp,
  method: string,
  path: string,
  code: number,
  opts?: Parameters<typeof api>[3],
) {
  const res = await api(app, method, path, opts);
  expect(res.status, `${method} ${path}`).toBe(code);
}

async function sendActivity(app: TestApp, token: string, text: string) {
  return apiJson<{ id: string; activityId: string; serviceUrl: string }>(app, "POST", "/v3/conversations", {
    token,
    body: { channelData: { channel: { id: GENERAL_CHANNEL_ID } }, activity: { type: "message", text } },
  });
}

function subscribeToChannelBaseline(store: Store, notificationUrl: string) {
  getMicrosoftStore(store).subscriptions.insert({
    subscription_id: "sub-bot-connector",
    resource: `teams/${DEFAULT_TEAM_ID}/channels/${GENERAL_CHANNEL_ID}/messages`,
    change_type: "created,updated,deleted",
    notification_url: notificationUrl,
    expiration_date_time: future(),
    tenant_id: TENANT,
  });
}

afterEach(async () => {
  await closeActiveServers();
});

describe("Microsoft Teams Bot Framework and incoming webhooks", () => {
  it("serves the default incoming webhook into the General channel", async () => {
    const { app } = createMicrosoftTestApp();
    const token = await issueUserToken(app, "testuser@outlook.com", "openid User.Read Team.ReadBasic.All");

    const hook = await api(app, "POST", "/webhooks/teams/wh_default", {
      body: { title: "Deploy", text: "Build succeeded" },
    });
    expect(hook.status).toBe(200);
    expect(await hook.text()).toBe("1");

    const messages = await apiJson<{ value: Array<{ subject: string; body: { content: string } }> }>(
      app,
      "GET",
      `${channelPath(DEFAULT_TEAM_ID, GENERAL_CHANNEL_ID)}/messages`,
      { token },
    );
    expect(messages.status).toBe(200);
    expect(messages.data.value).toHaveLength(1);
    expect(messages.data.value[0]!.subject).toBe("Deploy");
    expect(messages.data.value[0]!.body.content).toBe("Build succeeded");
  });

  it("delivers signed bot activities, adaptive card invokes, reactions, and proactive DMs", async () => {
    const receiver = await startReceiver((req) => {
      const payload = JSON.parse(req.body) as { type: string; value?: unknown };
      if (payload.type === "invoke") {
        return {
          status: 200,
          body: JSON.stringify({ status: 200, body: { acknowledged: true, action: payload.value } }),
        };
      }
      return { status: 200, body: JSON.stringify({ ok: true }) };
    });
    const { app, store } = createMicrosoftTestApp({
      allowed_callback_hosts: ["127.0.0.1"],
      bots: [
        {
          app_id: "bot-app-1",
          app_secret: "bot-app-1-secret",
          name: "OpsBot",
          messaging_endpoint: `${receiver.url}/api/messages`,
        },
      ],
    });
    const token = await botToken(app, "bot-app-1");

    const simulated = await apiJson<{
      message_id: string;
      conversation_id: string;
      delivery: { success: boolean };
    }>(app, "POST", "/_microsoft/simulate/message", {
      token,
      body: { bot: "bot-app-1", channel: GENERAL_CHANNEL_ID, text: "deploy status", mention_bot: true },
    });
    expect(simulated.status).toBe(200);
    expect(simulated.data.delivery.success).toBe(true);

    const authorization = String(receiver.received[0]!.headers.authorization ?? "");
    expect(authorization.startsWith("Bearer ")).toBe(true);
    const jwks = await apiJson<{ keys: Array<Record<string, unknown>> }>(app, "GET", "/v1/.well-known/keys");
    const { payload: claims } = await jwtVerify(
      authorization.slice(7),
      async () => {
        const { importJWK } = await import("jose");
        return importJWK(jwks.data.keys[0]!, "RS256");
      },
      { issuer: "https://api.botframework.com", audience: "bot-app-1" },
    );
    expect(claims.serviceurl).toBe(BASE);

    const replyConversation = conversationPath(
      `${simulated.data.conversation_id};messageid=${simulated.data.message_id}`,
    );
    const reply = await apiJson<{ id: string }>(app, "POST", `${replyConversation}/activities`, {
      token,
      body: {
        type: "message",
        text: "All systems green",
        attachments: [
          {
            contentType: "application/vnd.microsoft.card.adaptive",
            content: { type: "AdaptiveCard", body: [{ type: "TextBlock", text: "Healthy" }] },
          },
        ],
      },
    });
    expect(reply.status).toBe(200);

    const replies = await apiJson<{ value: GraphMessage[] }>(
      app,
      "GET",
      `${channelPath(DEFAULT_TEAM_ID, GENERAL_CHANNEL_ID)}/messages/${simulated.data.message_id}/replies`,
      { token },
    );
    expect(replies.data.value).toHaveLength(1);
    expect(replies.data.value[0]!.id).toBe(reply.data.id);
    expect(replies.data.value[0]!.body.content).toBe("All systems green");
    expect(replies.data.value[0]!.from.application?.id).toBe("bot-app-1");

    const invoke = await apiJson<{ delivery: { response_body: { body: { acknowledged: boolean } } } }>(
      app,
      "POST",
      "/_microsoft/simulate/invoke",
      {
        token,
        body: {
          bot: "bot-app-1",
          message_id: reply.data.id,
          name: "adaptiveCard/action",
          value: { action: { verb: "approve" } },
        },
      },
    );
    expect(invoke.status).toBe(200);
    expect(invoke.data.delivery.response_body.body.acknowledged).toBe(true);

    const reaction = await api(app, "POST", "/_microsoft/simulate/reaction", {
      token,
      body: { bot: "bot-app-1", message_id: reply.data.id, reaction_type: "like", action: "add" },
    });
    expect(reaction.status).toBe(200);
    expect(getMicrosoftStore(store).teamsMessages.findOneBy("message_id", reply.data.id)!.reactions).toHaveLength(1);

    const members = await apiJson<{ members: Array<{ aadObjectId: string }> }>(
      app,
      "GET",
      `${conversationPath(simulated.data.conversation_id)}/pagedmembers`,
      { token },
    );
    expect(members.status).toBe(200);
    expect(members.data.members.length).toBeGreaterThan(0);

    const dm = await apiJson<{ id: string; activityId: string; serviceUrl: string }>(app, "POST", "/v3/conversations", {
      token,
      body: {
        isGroup: false,
        members: [{ aadObjectId: members.data.members[0]!.aadObjectId }],
        activity: { type: "message", text: "Proactive DM" },
      },
    });
    expect(dm.status).toBe(201);
    expect(dm.data.activityId).toBeDefined();
    expect(dm.data.serviceUrl).toBe(BASE);
  });

  it("isolates bot DM fallback from human 1:1 chats and rejects unknown simulator targets", async () => {
    const { app, store } = createMicrosoftTestApp({
      users: [ALICE, BOB],
      bots: [{ app_id: "bot-1", app_secret: "bot-1-secret", name: "BotOne" }],
    });
    const ms = getMicrosoftStore(store);
    const alice = ms.users.findOneBy("email", "alice@contoso.com")!;
    const bob = ms.users.findOneBy("email", "bob@contoso.com")!;
    const userToken = await issueUserToken(app, "alice@contoso.com", "Chat.ReadWrite");
    const token = await botToken(app, "bot-1");

    const humanChat = await apiJson<{ id: string }>(app, "POST", "/v1.0/chats", {
      token: userToken,
      body: {
        chatType: "oneOnOne",
        members: [
          { "user@odata.bind": `https://graph.microsoft.com/v1.0/users('${alice.oid}')` },
          { "user@odata.bind": `https://graph.microsoft.com/v1.0/users('${bob.oid}')` },
        ],
      },
    });

    await expectStatus(app, "POST", "/_microsoft/simulate/message", 404, {
      token,
      body: { bot: "bot-1", user: "alice@contoso.com", chat_id: "19:does-not-exist@thread.v2", text: "hi" },
    });

    const dm = await apiJson<{ conversation_id: string }>(app, "POST", "/_microsoft/simulate/message", {
      token,
      body: { bot: "bot-1", user: "alice@contoso.com", text: "hello bot" },
    });
    expect(dm.status).toBe(200);
    expect(dm.data.conversation_id).not.toBe(humanChat.data.id);

    const humanMessages = await apiJson<{ value: unknown[] }>(app, "GET", `${chatPath(humanChat.data.id)}/messages`, {
      token: userToken,
    });
    expect(humanMessages.data.value).toHaveLength(0);
  });

  it.each([
    {
      label: "permissive",
      strict: false,
      client: "patch-app",
      setupScope: "ChannelMessage.Send Chat.ReadWrite",
      botScope: BOT_SCOPE,
    },
    {
      label: "strict",
      strict: true,
      client: "strict-app",
      setupScope: "User.ReadBasic.All ChannelMessage.Send Chat.Create Chat.ReadWrite",
      botScope: "ChannelMessage.Send ChatMessage.Send",
    },
  ])(
    "returns 200 for $label bot client-credentials message edits",
    async ({ strict, client, setupScope, botScope }) => {
      const botApp = `${client}-bot`;
      const { app } = createMicrosoftTestApp({
        strict_scopes: strict,
        users: [ALICE, BOB],
        teams: [
          {
            id: DEFAULT_TEAM_ID,
            display_name: "Engineering",
            members: ["testuser@outlook.com", "alice@contoso.com"],
          },
        ],
        oauth_clients: [seedClient(client)],
        bots: [{ app_id: botApp, app_secret: `${botApp}-secret`, name: botApp }],
      });
      const setup = await issueUserToken(app, "alice@contoso.com", setupScope, client, `${client}-secret`);
      const issued = await issueClientCredentialsToken(app, botApp, `${botApp}-secret`, botScope);
      expect(issued.status).toBe(200);

      const targets = await createPatchTargets(app, setup);
      for (const target of targets) {
        await expectUpdatedPatch(
          await patchMessage(app, target.path, issued.access_token, "Edited by bot token"),
          target.etag,
          "Edited by bot token",
        );
      }
    },
  );

  it("rejects delegated tokens on Bot Framework routes", async () => {
    const { app } = createMicrosoftTestApp({
      strict_scopes: true,
      users: [ALICE, BOB],
      oauth_clients: [seedClient("principal-app")],
      bots: [{ app_id: "principal-bot", app_secret: "principal-bot-secret", name: "Principal Bot" }],
    });
    const token = await issueUserToken(
      app,
      "alice@contoso.com",
      "Team.ReadBasic.All ChannelMessage.Send Chat.ReadWrite",
      "principal-app",
      "principal-app-secret",
    );
    await expectStatus(app, "POST", "/v3/conversations", 403, {
      token,
      body: { isGroup: false, members: [] },
    });
  });

  it("keeps a channel incoming webhook working until the channel is deleted", async () => {
    const { app } = createMicrosoftTestApp({
      users: [ALICE, BOB],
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

    const live = await api(app, "POST", "/webhooks/teams/wh_ephemeral", { body: { text: "before delete" } });
    expect(live.status).toBe(200);
    expect(await live.text()).toBe("1");

    await expectStatus(app, "DELETE", channelPath("custom-team-id", "19:ephemeral@thread.tacv2"), 204, { token });
    await expectStatus(app, "POST", "/webhooks/teams/wh_ephemeral", 404, { body: { text: "should fail" } });
  });

  it("returns 4xx rather than 500 for null JSON bodies and encoded percent route parameters", async () => {
    const { app } = createMicrosoftTestApp();
    const token = await issueUserToken(app, "testuser@outlook.com", "Team.Create Chat.ReadWrite");

    await expectNullJsonBodyRejected(app, token, [
      { method: "POST", path: "/v3/conversations" },
      { method: "POST", path: "/webhooks/teams/wh_default" },
    ]);

    await expectStatus(app, "GET", "/v3/conversations/%25/members", 404, { token });
  });

  it("blocks strict-mode simulator spoofing", async () => {
    const { app } = createMicrosoftTestApp(
      {
        strict_scopes: true,
        bots: [{ app_id: "bot-strict", app_secret: "bot-strict-secret", name: "StrictBot" }],
      },
      FALLBACK,
    );

    await expectStatus(app, "POST", "/_microsoft/simulate/message", 401, {
      token: "fabricated-token",
      body: { text: "spoofed" },
    });
  });

  it("reuses the same bot DM across proactive Connector and simulator in permissive mode", async () => {
    const { app, store } = createMicrosoftTestApp(
      { bots: [{ app_id: "perm-bot", app_secret: "perm-bot-secret", name: "PermBot" }] },
      FALLBACK,
    );
    const user = getMicrosoftStore(store).users.findOneBy("email", "testuser@outlook.com")!;

    const proactive = await apiJson<{ id: string }>(app, "POST", "/v3/conversations", {
      token: "arbitrary-dev-token",
      body: {
        isGroup: false,
        members: [{ aadObjectId: user.oid }],
        activity: { type: "message", text: "Hello proactively" },
      },
    });
    expect(proactive.status).toBe(201);

    const simulated = await apiJson<{ conversation_id: string }>(app, "POST", "/_microsoft/simulate/message", {
      token: "arbitrary-dev-token",
      body: { user: user.email, text: "Reply back" },
    });
    expect(simulated.status).toBe(200);
    expect(simulated.data.conversation_id).toBe(proactive.data.id);
  });

  it("creates channel threads from channelData.channel.id without creating chats", async () => {
    const { app, store } = createMicrosoftTestApp({
      bots: [{ app_id: "thread-bot", app_secret: "thread-bot-secret", name: "ThreadBot" }],
    });
    const ms = getMicrosoftStore(store);
    const token = await botToken(app, "thread-bot");
    const chatsBefore = ms.chats.all().length;

    const created = await sendActivity(app, token, "Channel thread root");
    expect(created.status).toBe(201);
    expect(created.data.id).toBe(`${GENERAL_CHANNEL_ID};messageid=${created.data.activityId}`);
    expect(created.data.serviceUrl).toBe(BASE);
    expect(ms.chats.all()).toHaveLength(chatsBefore);

    const messages = await apiJson<{ value: GraphMessage[] }>(
      app,
      "GET",
      `${channelPath(DEFAULT_TEAM_ID, GENERAL_CHANNEL_ID)}/messages`,
      { token },
    );
    expect(messages.status).toBe(200);
    expect(messages.data.value.find((message) => message.id === created.data.activityId)?.body.content).toBe(
      "Channel thread root",
    );

    const members = await apiJson<Array<{ aadObjectId: string }>>(
      app,
      "GET",
      `${conversationPath(created.data.id)}/members`,
      { token },
    );
    expect(members.status).toBe(200);
    expect(members.data.length).toBeGreaterThan(0);

    const reply = await apiJson<{ id: string }>(app, "POST", `${conversationPath(created.data.id)}/activities`, {
      token,
      body: { type: "message", text: "Thread reply" },
    });
    expect(reply.status).toBe(200);

    const replies = await apiJson<{ value: Array<{ id: string; replyToId: string }> }>(
      app,
      "GET",
      `${channelPath(DEFAULT_TEAM_ID, GENERAL_CHANNEL_ID)}/messages/${created.data.activityId}/replies`,
      { token },
    );
    expect(replies.data.value.find((entry) => entry.id === reply.data.id)?.replyToId).toBe(created.data.activityId);

    const bare = await apiJson<{ id: string; activityId?: string }>(app, "POST", "/v3/conversations", {
      token,
      body: { channelData: { channel: { id: GENERAL_CHANNEL_ID } } },
    });
    expect(bare.status).toBe(201);
    expect(bare.data.id).toBe(GENERAL_CHANNEL_ID);
    expect(bare.data.activityId).toBeUndefined();

    await expectStatus(app, "POST", "/v3/conversations", 404, {
      token,
      body: { channelData: { channel: { id: "19:missing@thread.tacv2" } } },
    });
    await expectStatus(app, "POST", "/v3/conversations", 404, {
      token,
      body: { channelData: { team: { id: "missing-team" }, channel: { id: GENERAL_CHANNEL_ID } } },
    });
    expect(ms.chats.all()).toHaveLength(chatsBefore);
  });

  it("preserves empty text and existing bodies when the bot updates and deletes its own message", async () => {
    const { app, store } = createMicrosoftTestApp({
      bots: [{ app_id: "edit-bot", app_secret: "edit-bot-secret", name: "EditBot" }],
    });
    const user = getMicrosoftStore(store).users.findOneBy("email", "testuser@outlook.com")!;
    const token = await botToken(app, "edit-bot");

    const created = await apiJson<{ id: string; activityId: string }>(app, "POST", "/v3/conversations", {
      token,
      body: {
        isGroup: false,
        members: [{ aadObjectId: user.oid }],
        activity: { type: "message", text: "Initial text" },
      },
    });
    expect(created.status).toBe(201);
    const activityPath = `${conversationPath(created.data.id)}/activities/${created.data.activityId}`;

    const cleared = await api(app, "PUT", activityPath, { token, body: { text: "" } });
    expect(cleared.status).toBe(200);
    expect(getMicrosoftStore(store).teamsMessages.findOneBy("message_id", created.data.activityId)!.body.content).toBe(
      "",
    );

    await expectStatus(app, "PUT", activityPath, 200, { token, body: { text: "Updated text", textFormat: "xml" } });
    const attachmentsOnly = await api(app, "PUT", activityPath, {
      token,
      body: {
        attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content: { type: "AdaptiveCard" } }],
      },
    });
    expect(attachmentsOnly.status).toBe(200);
    const stored = getMicrosoftStore(store).teamsMessages.findOneBy("message_id", created.data.activityId)!;
    expect(stored.body.content).toBe("Updated text");
    expect(stored.body.contentType).toBe("html");
    expect(stored.attachments).toHaveLength(1);
    expect(stored.last_edited_at).toBeTruthy();

    await expectStatus(app, "DELETE", activityPath, 200, { token });
    expect(getMicrosoftStore(store).teamsMessages.findOneBy("message_id", created.data.activityId)!.deleted).toBe(true);
  });

  it("persists simulator invoke conversations and rejects unknown targets", async () => {
    const receiver = await startActivityReceiver();
    const { app, store } = createMicrosoftTestApp({
      allowed_callback_hosts: ["127.0.0.1"],
      users: [ALICE],
      bots: [
        {
          app_id: "invoke-bot",
          app_secret: "invoke-bot-secret",
          name: "InvokeBot",
          messaging_endpoint: `${receiver.url}/api/messages`,
        },
      ],
    });
    const token = await botToken(app, "invoke-bot");

    const invoke = await apiJson<{ conversation_id: string; delivery: { success: boolean } }>(
      app,
      "POST",
      "/_microsoft/simulate/invoke",
      {
        token,
        body: {
          bot: "invoke-bot",
          user: "alice@contoso.com",
          name: "adaptiveCard/action",
          value: { verb: "approve" },
        },
      },
    );
    expect(invoke.status).toBe(200);
    expect(invoke.data.delivery.success).toBe(true);
    expect(getMicrosoftStore(store).chats.findOneBy("chat_id", invoke.data.conversation_id)).toBeDefined();

    await expectStatus(app, "POST", `${conversationPath(invoke.data.conversation_id)}/activities`, 200, {
      token,
      body: { type: "message", text: "Invoke reply" },
    });
    await expectStatus(app, "GET", `${conversationPath(invoke.data.conversation_id)}/members`, 200, { token });

    for (const target of [
      { message_id: "999999999" },
      { chat_id: "19:missing@thread.v2" },
      { channel: "19:missing@thread.tacv2" },
    ]) {
      const res = await api(app, "POST", "/_microsoft/simulate/invoke", {
        token,
        body: { bot: "invoke-bot", ...target },
      });
      expect(res.status, JSON.stringify(target)).toBe(404);
    }
  });

  it("reports channel thread roots and group chats in simulator reactions", async () => {
    const received: Activity[] = [];
    const receiver = await startReceiver((req) => {
      received.push(JSON.parse(req.body) as Activity);
      return { status: 200, body: JSON.stringify({ ok: true }) };
    });
    const { app, store } = createMicrosoftTestApp({
      allowed_callback_hosts: ["127.0.0.1"],
      users: [ALICE, BOB],
      bots: [
        {
          app_id: "react-bot",
          app_secret: "react-bot-secret",
          name: "ReactBot",
          messaging_endpoint: `${receiver.url}/api/messages`,
        },
      ],
    });
    const ms = getMicrosoftStore(store);
    const alice = ms.users.findOneBy("email", "alice@contoso.com")!;
    const bob = ms.users.findOneBy("email", "bob@contoso.com")!;
    const token = await botToken(app, "react-bot");

    const root = await sendActivity(app, token, "Reaction root");
    expect(root.status).toBe(201);
    const reply = await apiJson<{ id: string }>(app, "POST", `${conversationPath(root.data.id)}/activities`, {
      token,
      body: { type: "message", text: "Reaction reply" },
    });
    expect(reply.status).toBe(200);

    const channelReaction = await apiJson<{ conversation_id: string }>(app, "POST", "/_microsoft/simulate/reaction", {
      token,
      body: { bot: "react-bot", message_id: reply.data.id, reaction_type: "like", action: "add" },
    });
    expect(channelReaction.status).toBe(200);
    expect(channelReaction.data.conversation_id).toBe(root.data.id);
    const channelActivity = received[received.length - 1]!;
    expect(channelActivity.conversation.id).toBe(`${GENERAL_CHANNEL_ID};messageid=${root.data.activityId}`);
    expect(channelActivity.conversation.conversationType).toBe("channel");
    expect(channelActivity.channelData.channel?.id).toBe(GENERAL_CHANNEL_ID);
    expect(channelActivity.channelData.team?.id).toBe(DEFAULT_TEAM_ID);

    const group = await apiJson<{ id: string; activityId: string }>(app, "POST", "/v3/conversations", {
      token,
      body: {
        isGroup: true,
        members: [{ aadObjectId: alice.oid }, { aadObjectId: bob.oid }],
        activity: { type: "message", text: "Group root" },
      },
    });
    expect(group.status).toBe(201);

    const groupReaction = await apiJson<{ conversation_id: string }>(app, "POST", "/_microsoft/simulate/reaction", {
      token,
      body: { bot: "react-bot", message_id: group.data.activityId, reaction_type: "heart", action: "add" },
    });
    expect(groupReaction.status).toBe(200);
    expect(groupReaction.data.conversation_id).toBe(group.data.id);
    const groupActivity = received[received.length - 1]!;
    expect(groupActivity.conversation.id).toBe(group.data.id);
    expect(groupActivity.conversation.isGroup).toBe(true);
    expect(groupActivity.conversation.conversationType).toBe("groupChat");
    expect(groupActivity.channelData.tenant?.id).toBeDefined();
    expect(groupActivity.channelData.channel).toBeUndefined();
  });

  it("does not contact an unallowlisted local messaging endpoint", async () => {
    const receiver = await startActivityReceiver();
    const { app } = createMicrosoftTestApp({
      bots: [
        {
          app_id: "local-bot",
          app_secret: "local-bot-secret",
          name: "LocalBot",
          messaging_endpoint: `${receiver.url}/api/messages`,
        },
      ],
    });
    const token = await issueUserToken(app, "testuser@outlook.com", "Chat.ReadWrite");

    const res = await apiJson<{
      delivery: { success: boolean; status_code: number | null; response_body: { error: string } };
    }>(app, "POST", "/_microsoft/simulate/message", {
      token,
      body: { bot: "local-bot", channel: GENERAL_CHANNEL_ID, text: "blocked" },
    });
    expect(res.status).toBe(200);
    expect(res.data.delivery.success).toBe(false);
    expect(res.data.delivery.status_code).toBeNull();
    expect(res.data.delivery.response_body.error).toContain("disallowed");
    expect(receiver.received).toHaveLength(0);
  });

  it("requires the Bot Framework default scope for Connector creation under strict scopes", async () => {
    const { app, store } = createMicrosoftTestApp({
      strict_scopes: true,
      users: [ALICE],
      bots: [{ app_id: "scope-bot", app_secret: "scope-bot-secret", name: "ScopeBot" }],
    });
    const alice = getMicrosoftStore(store).users.findOneBy("email", "alice@contoso.com")!;
    const graphToken = await issueClientCredentialsToken(app, "scope-bot", "scope-bot-secret", GRAPH_SCOPE);
    const bot = await issueClientCredentialsToken(app, "scope-bot", "scope-bot-secret", BOT_SCOPE);
    expect(bot.status).toBe(200);
    const payload = { isGroup: false, members: [{ aadObjectId: alice.oid }] };

    await expectStatus(app, "POST", "/v3/conversations", 403, { token: graphToken.access_token, body: payload });
    await expectStatus(app, "POST", "/v3/conversations", 201, { token: bot.access_token, body: payload });
  });

  it("restricts Bot Connector updates to the sending bot", async () => {
    const receiver = await startActivityReceiver();
    const { app, store } = createMicrosoftTestApp({
      allowed_callback_hosts: ["127.0.0.1"],
      users: [ALICE],
      bots: [
        { app_id: "bot-a", app_secret: "bot-a-secret", name: "BotA" },
        { app_id: "bot-b", app_secret: "bot-b-secret", name: "BotB" },
      ],
    });
    const tokenA = await botToken(app, "bot-a");
    const tokenB = await botToken(app, "bot-b");
    const userToken = await issueUserToken(app, "testuser@outlook.com", "ChannelMessage.Send");
    const userMessage = await apiJson<{ id: string }>(
      app,
      "POST",
      `${channelPath(DEFAULT_TEAM_ID, GENERAL_CHANNEL_ID)}/messages`,
      { token: userToken, body: { body: { contentType: "text", content: "User message" } } },
    );
    const messageB = await sendActivity(app, tokenB, "Bot B message");
    const messageA = await sendActivity(app, tokenA, "Bot A message");
    subscribeToChannelBaseline(store, `${receiver.url}/notify`);
    const ms = getMicrosoftStore(store);
    const conversation = conversationPath(GENERAL_CHANNEL_ID);
    const botBPath = `${conversation}/activities/${messageB.data.activityId}`;
    const userPath = `${conversation}/activities/${userMessage.data.id}`;
    const botAPath = `${conversation}/activities/${messageA.data.activityId}`;

    await expectStatus(app, "PUT", botBPath, 403, { token: tokenA, body: { text: "hijacked" } });
    await expectStatus(app, "DELETE", botBPath, 403, { token: tokenA });
    await expectStatus(app, "PUT", userPath, 403, { token: tokenA, body: { text: "hijacked" } });
    await expectStatus(app, "DELETE", userPath, 403, { token: tokenA });
    expect(ms.teamsMessages.findOneBy("message_id", messageB.data.activityId)!.body.content).toBe("Bot B message");
    expect(ms.teamsMessages.findOneBy("message_id", userMessage.data.id)!.body.content).toBe("User message");
    expect(receiver.received).toHaveLength(0);

    await expectStatus(app, "PUT", botAPath, 200, { token: tokenA, body: { text: "Bot A edit" } });
    await vi.waitFor(() => expect(receiver.received).toHaveLength(1));
    await expectStatus(app, "DELETE", botAPath, 200, { token: tokenA });
    await vi.waitFor(() => expect(receiver.received).toHaveLength(2));
  });

  it("rejects delegated send-scope tokens on simulator routes under strict scopes", async () => {
    const { app } = createMicrosoftTestApp({
      strict_scopes: true,
      oauth_clients: [seedClient("sim-app")],
      bots: [{ app_id: "sim-bot", app_secret: "sim-bot-secret", name: "SimBot" }],
    });
    const delegated = await issueUserToken(
      app,
      "testuser@outlook.com",
      "ChannelMessage.Send ChatMessage.Send",
      "sim-app",
      "sim-app-secret",
    );

    await expectStatus(app, "POST", "/_microsoft/simulate/invoke", 403, {
      token: delegated,
      body: { bot: "sim-bot", name: "adaptiveCard/action", value: {} },
    });
    await expectStatus(app, "POST", "/_microsoft/simulate/message", 403, {
      token: delegated,
      body: { bot: "sim-bot", channel: GENERAL_CHANNEL_ID, text: "hi" },
    });
    await expectStatus(app, "POST", "/_microsoft/simulate/message", 200, {
      token: await botToken(app, "sim-bot"),
      body: { bot: "sim-bot", channel: GENERAL_CHANNEL_ID, text: "hi" },
    });
  });

  it("rejects delegated simulator impersonation in permissive mode", async () => {
    const receiver = await startActivityReceiver();
    const { app } = createMicrosoftTestApp({
      allowed_callback_hosts: ["127.0.0.1"],
      users: [ALICE, BOB],
      bots: [
        {
          app_id: "imp-bot",
          app_secret: "imp-bot-secret",
          name: "ImpBot",
          messaging_endpoint: `${receiver.url}/api/messages`,
        },
      ],
    });
    const token = await issueUserToken(app, "alice@contoso.com", "Chat.ReadWrite");

    await expectStatus(app, "POST", "/_microsoft/simulate/invoke", 403, {
      token,
      body: { bot: "imp-bot", user: "bob@contoso.com", name: "adaptiveCard/action", value: {} },
    });
    expect(receiver.received).toHaveLength(0);

    await expectStatus(app, "POST", "/_microsoft/simulate/invoke", 200, {
      token,
      body: { bot: "imp-bot", user: "alice@contoso.com", name: "adaptiveCard/action", value: {} },
    });
    await vi.waitFor(() => expect(receiver.received).toHaveLength(1));
  });

  it("validates reaction targets before mutating the message", async () => {
    const botReceiver = await startActivityReceiver();
    const notificationReceiver = await startActivityReceiver();
    const { app, store } = createMicrosoftTestApp({
      allowed_callback_hosts: ["127.0.0.1"],
      users: [ALICE],
      bots: [
        {
          app_id: "react-bot",
          app_secret: "react-bot-secret",
          name: "ReactBot",
          messaging_endpoint: `${botReceiver.url}/api/messages`,
        },
      ],
    });
    const token = await issueUserToken(app, "testuser@outlook.com", "ChannelMessage.Send");
    const message = await apiJson<{ id: string }>(
      app,
      "POST",
      `${channelPath(DEFAULT_TEAM_ID, GENERAL_CHANNEL_ID)}/messages`,
      { token, body: { body: { contentType: "text", content: "React to me" } } },
    );
    expect(message.status).toBe(201);
    subscribeToChannelBaseline(store, `${notificationReceiver.url}/notify`);
    const ms = getMicrosoftStore(store);

    await expectStatus(app, "POST", "/_microsoft/simulate/reaction", 404, {
      token,
      body: {
        bot: "react-bot",
        message_id: message.data.id,
        reaction_type: "like",
        action: "add",
        channel: "19:missing@thread.tacv2",
      },
    });
    expect(ms.teamsMessages.findOneBy("message_id", message.data.id)!.reactions).toEqual([]);
    expect(notificationReceiver.received).toHaveLength(0);
    expect(botReceiver.received).toHaveLength(0);

    await expectStatus(app, "POST", "/_microsoft/simulate/reaction", 200, {
      token,
      body: { bot: "react-bot", message_id: message.data.id, reaction_type: "like", action: "add" },
    });
    expect(ms.teamsMessages.findOneBy("message_id", message.data.id)!.reactions).toHaveLength(1);
    await vi.waitFor(() => expect(notificationReceiver.received).toHaveLength(1));
  });

  it("rejects non-bot OAuth client tokens on Bot Connector routes", async () => {
    const receiver = await startActivityReceiver();
    const { app, store } = createMicrosoftTestApp({
      allowed_callback_hosts: ["127.0.0.1"],
      oauth_clients: [seedClient("oauth-bot-scope")],
      bots: [
        {
          app_id: "connector-bot",
          app_secret: "connector-bot-secret",
          name: "ConnectorBot",
          messaging_endpoint: `${receiver.url}/api/messages`,
        },
      ],
    });
    const issued = await issueClientCredentialsToken(app, "oauth-bot-scope", "oauth-bot-scope-secret", BOT_SCOPE);
    expect(issued.status).toBe(200);
    const ms = getMicrosoftStore(store);
    const messagesBefore = ms.teamsMessages.all().length;

    for (const path of ["/v3/conversations", `/v3/conversations/${GENERAL_CHANNEL_ID}/activities`]) {
      const res = await apiJson<{ error: { code: string } }>(app, "POST", path, {
        token: issued.access_token,
        body: {
          channelData: { channel: { id: GENERAL_CHANNEL_ID } },
          activity: { type: "message", text: "forged by an OAuth client" },
        },
      });
      expect(res.status, path).toBe(403);
      expect(res.data.error.code, path).toBe("Authorization_RequestDenied");
    }

    expect(ms.teamsMessages.all()).toHaveLength(messagesBefore);
    expect(receiver.received).toHaveLength(0);
  });

  it("rejects channel overrides when reacting to a private chat message", async () => {
    const { app, store } = createMicrosoftTestApp({
      users: [ALICE, BOB],
      teams: [
        {
          id: DEFAULT_TEAM_ID,
          display_name: "Engineering",
          members: ["testuser@outlook.com", "bob@contoso.com"],
        },
      ],
      chats: [{ id: "19:private-chat@thread.v2", members: ["alice@contoso.com", "testuser@outlook.com"] }],
    });
    const ms = getMicrosoftStore(store);
    const alice = ms.users.findOneBy("email", "alice@contoso.com")!;
    const bob = ms.users.findOneBy("email", "bob@contoso.com")!;
    const chatId = "19:private-chat@thread.v2";
    ms.teamsMessages.insert({
      message_id: "private-chat-message",
      scope_type: "chat",
      chat_id: chatId,
      reply_to_id: null,
      message_type: "message",
      subject: null,
      body: { contentType: "text", content: "Private message" },
      from_user_oid: alice.oid,
      from_display_name: alice.name,
      attachments: [],
      mentions: [],
      reactions: [],
      deleted: false,
      last_modified_at: null,
      last_edited_at: null,
      etag: '"private-chat-message"',
    });
    expect(ms.chatMembers.findBy("chat_id", chatId).some((member) => member.user_oid === bob.oid)).toBe(false);
    const token = await issueUserToken(app, "bob@contoso.com", "Chat.ReadWrite");

    const res = await apiJson<{ error: { code: string } }>(app, "POST", "/_microsoft/simulate/reaction", {
      token,
      body: {
        message_id: "private-chat-message",
        reaction_type: "like",
        action: "add",
        channel: GENERAL_CHANNEL_ID,
      },
    });
    expect([400, 404]).toContain(res.status);
    expect(ms.teamsMessages.findOneBy("message_id", "private-chat-message")!.reactions).toEqual([]);
    const serialized = JSON.stringify(res.data);
    expect(serialized).not.toContain(bob.oid);
    expect(serialized).not.toContain(alice.oid);
    expect(serialized).not.toContain("reactions");
  });

  it("binds simulator recipient bots to the authenticated bot token", async () => {
    const receiverA = await startActivityReceiver();
    const receiverB = await startActivityReceiver();
    const { app } = createMicrosoftTestApp({
      strict_scopes: true,
      allowed_callback_hosts: ["127.0.0.1"],
      bots: [
        {
          app_id: "forge-bot-a",
          app_secret: "forge-bot-a-secret",
          name: "ForgeBotA",
          messaging_endpoint: `${receiverA.url}/api/messages`,
        },
        {
          app_id: "forge-bot-b",
          app_secret: "forge-bot-b-secret",
          name: "ForgeBotB",
          messaging_endpoint: `${receiverB.url}/api/messages`,
        },
      ],
    });
    const tokenA = await botToken(app, "forge-bot-a");

    for (const path of ["/_microsoft/simulate/invoke", "/_microsoft/simulate/message"]) {
      const forged = await apiJson<{ error: { code: string } }>(app, "POST", path, {
        token: tokenA,
        body: {
          bot: "forge-bot-b",
          channel: GENERAL_CHANNEL_ID,
          text: "forged",
          name: "adaptiveCard/action",
          value: {},
        },
      });
      expect(forged.status, path).toBe(403);
      expect(forged.data.error.code, path).toBe("Authorization_RequestDenied");
    }
    expect(receiverB.received).toHaveLength(0);

    const ownMessage = await apiJson<{ delivery: { success: boolean } }>(app, "POST", "/_microsoft/simulate/message", {
      token: tokenA,
      body: { bot: "forge-bot-a", channel: GENERAL_CHANNEL_ID, text: "legit" },
    });
    expect(ownMessage.status).toBe(200);
    expect(ownMessage.data.delivery.success).toBe(true);

    const ownInvoke = await apiJson<{ delivery: { success: boolean } }>(app, "POST", "/_microsoft/simulate/invoke", {
      token: tokenA,
      body: { bot: "forge-bot-a", name: "adaptiveCard/action", value: {} },
    });
    expect(ownInvoke.status).toBe(200);
    expect(ownInvoke.data.delivery.success).toBe(true);
    expect(receiverB.received).toHaveLength(0);
    expect(receiverA.received.length).toBeGreaterThanOrEqual(2);
  });
});
