import { afterEach, describe, expect, it, vi } from "vitest";
import { importJWK, jwtVerify } from "jose";
import type { Store } from "@emulators/core";
import { getMicrosoftStore } from "../index.js";
import { SIMULATOR_ADMIN_ROLE } from "../auth.js";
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
  issueClientCredentialsToken,
  issueUserToken,
  patchMessage,
  startReceiver,
} from "./test-helpers.js";
type TestApp = ReturnType<typeof createMicrosoftTestApp>["app"];
type AppConfig = Parameters<typeof createMicrosoftTestApp>[0];
type AppFallback = Parameters<typeof createMicrosoftTestApp>[1];
interface GraphMessage {
  id: string;
  etag: string;
  body: { contentType: string; content: string };
  from: {
    application: { id: string; displayName?: string; applicationIdentityType?: string } | null;
    user: { id: string } | null;
  };
}
interface Activity {
  conversation: { id: string; isGroup: boolean; conversationType: string };
  channelData: { tenant?: { id: string }; team?: { id: string }; channel?: { id: string } };
}
interface ActivityRef {
  id: string;
  activityId: string;
  serviceUrl?: string;
}

const BOT_SCOPE = "https://api.botframework.com/.default";
const GRAPH_SCOPE = "https://graph.microsoft.com/.default";
const ALICE = { email: "alice@contoso.com", name: "Alice" };
const BOB = { email: "bob@contoso.com", name: "Bob" };
const FALLBACK = { login: "testuser@outlook.com", id: 1, scopes: ["User.Read"] };
const TEAM = DEFAULT_TEAM_ID;
const GENERAL = GENERAL_CHANNEL_ID;
const GENERAL_MESSAGES = `${channelPath(TEAM, GENERAL)}/messages`;
const GENERAL_CONVERSATION = conversationPath(GENERAL);
const seedClient = (clientId: string) => ({
  client_id: clientId,
  client_secret: `${clientId}-secret`,
  name: clientId,
  redirect_uris: [REDIRECT_URI],
});
const botRecord = (appId: string, endpoint?: string) => ({
  app_id: appId,
  app_secret: `${appId}-secret`,
  name: appId,
  ...(endpoint ? { messaging_endpoint: endpoint } : {}),
});
const twoBots = (endpointA?: string, endpointB?: string) => [
  botRecord("bot-a", endpointA),
  botRecord("bot-b", endpointB),
];
const channelSeed = (id: string, displayName: string, extra: Record<string, unknown> = {}) => ({
  id,
  display_name: displayName,
  ...extra,
});
const makeApp = (config: AppConfig = {}, fallback?: AppFallback) =>
  createMicrosoftTestApp({ users: [ALICE, BOB], ...config }, fallback);
const startInvokeReceiver = () =>
  startReceiver((req) => {
    const payload = JSON.parse(req.body) as { type: string; value?: unknown };
    return payload.type === "invoke"
      ? { status: 200, body: JSON.stringify({ status: 200, body: { acknowledged: true, action: payload.value } }) }
      : { status: 200, body: JSON.stringify({ ok: true }) };
  });
async function credentialToken(app: TestApp, clientId: string, scope: string) {
  const issued = await issueClientCredentialsToken(app, clientId, `${clientId}-secret`, scope);
  expect(issued.status).toBe(200);
  return issued.access_token;
}
const botToken = (app: TestApp, appId: string) => credentialToken(app, appId, BOT_SCOPE);
const clientToken = (app: TestApp, clientId: string, scope = GRAPH_SCOPE) => credentialToken(app, clientId, scope);
const post = <T>(app: TestApp, token: string, path: string, body: unknown) =>
  apiJson<T>(app, "POST", path, { token, body });
const simulate = (app: TestApp, token: string, kind: "message" | "invoke" | "reaction", body: unknown) =>
  api(app, "POST", `/_microsoft/simulate/${kind}`, { token, body });
const createBotDm = (app: TestApp, token: string, bot: string, user = "alice@contoso.com", text = "Hello bot") =>
  post<{ conversation_id: string; message_id: string }>(app, token, "/_microsoft/simulate/message", {
    bot,
    user,
    text,
  });
async function getJson<T>(app: TestApp, token: string, path: string) {
  return (await apiJson<T>(app, "GET", path, { token })).data;
}
async function expectStatuses(
  app: TestApp,
  cases: Array<[token: string, method: string, path: string, expected: number, body?: unknown]>,
) {
  for (const [token, method, path, expected, body] of cases) {
    const res = await api(app, method, path, body === undefined ? { token } : { token, body });
    expect(res.status, `${method} ${path}`).toBe(expected);
  }
}
async function sendActivity(app: TestApp, token: string, text: string) {
  return post<ActivityRef>(app, token, "/v3/conversations", {
    channelData: { channel: { id: GENERAL } },
    activity: { type: "message", text },
  });
}
function subscribeToChannelBaseline(store: Store, notificationUrl: string) {
  getMicrosoftStore(store).subscriptions.insert({
    subscription_id: "sub-bot-connector",
    resource: `teams/${TEAM}/channels/${GENERAL}/messages`,
    change_type: "created,updated,deleted",
    notification_url: notificationUrl,
    expiration_date_time: new Date(Date.now() + 3_600_000).toISOString(),
    tenant_id: "9188040d-6c67-4c5b-b112-36a304b66dad",
  });
}
afterEach(async () => {
  await closeActiveServers();
});
describe("Microsoft Teams Bot Framework and incoming webhooks", () => {
  it("serves incoming webhooks and drops them with their channel", async () => {
    const { app } = makeApp({
      incoming_webhooks: [{ id: "wh_deploy", channel: GENERAL, name: "Deploy Hook" }],
      teams: [
        {
          id: "custom-team-id",
          display_name: "custom-team-id",
          channels: [
            channelSeed("19:custom-general@thread.tacv2", "General", {
              incoming_webhooks: [{ id: "wh_custom", name: "Custom Hook" }],
            }),
            channelSeed("19:ephemeral@thread.tacv2", "Ephemeral", {
              incoming_webhooks: [{ id: "wh_ephemeral", name: "Temp Hook" }],
            }),
          ],
        },
      ],
    });
    const token = await issueUserToken(
      app,
      "testuser@outlook.com",
      "openid User.Read Team.ReadBasic.All ChannelMember.ReadWrite.All Channel.Delete.All Chat.ReadWrite",
    );
    const missing = await api(app, "POST", "/webhooks/teams/wh_default", { body: { text: "No default hook" } });
    expect(missing.status).toBe(404);
    const hook = await api(app, "POST", "/webhooks/teams/wh_deploy", {
      body: { title: "Deploy", text: "Build succeeded" },
    });
    expect([hook.status, await hook.text()]).toEqual([200, "1"]);
    const messages = await getJson<{ value: Array<{ subject: string; body: { content: string } }> }>(
      app,
      token,
      GENERAL_MESSAGES,
    );
    expect(messages.value.map((message) => [message.subject, message.body.content])).toEqual([
      ["Deploy", "Build succeeded"],
    ]);
    const live = await api(app, "POST", "/webhooks/teams/wh_ephemeral", { body: { text: "before delete" } });
    expect([live.status, await live.text()]).toEqual([200, "1"]);
    await expectNullJsonBodyRejected(app, token, [
      { method: "POST", path: "/v3/conversations" },
      { method: "POST", path: "/webhooks/teams/wh_deploy" },
    ]);
    await expectStatuses(app, [[token, "GET", "/v3/conversations/%25/members", 404]]);
    await expectStatuses(app, [
      [token, "DELETE", channelPath("custom-team-id", "19:ephemeral@thread.tacv2"), 204],
      [token, "POST", "/webhooks/teams/wh_ephemeral", 404, { text: "should fail" }],
    ]);
  });
  it("keeps incoming webhooks opt-in with high-entropy capability ids", async () => {
    const strict = createMicrosoftTestApp({ strict_scopes: true });
    const strictMs = getMicrosoftStore(strict.store);
    expect(strictMs.incomingWebhooks.all()).toEqual([]);
    const before = strictMs.teamsMessages.all().length;
    const strictRejected = await api(strict.app, "POST", "/webhooks/teams/wh_default", { body: { text: "No hook" } });
    expect(strictRejected.status).toBe(404);
    expect(strictMs.teamsMessages.all()).toHaveLength(before);

    const permissive = makeApp();
    const permissiveMs = getMicrosoftStore(permissive.store);
    const permissiveRejected = await api(permissive.app, "POST", "/webhooks/teams/wh_default", {
      body: { text: "No hook" },
    });
    expect(permissiveRejected.status).toBe(404);
    expect(permissiveMs.teamsMessages.all()).toHaveLength(0);

    const configured = createMicrosoftTestApp({
      strict_scopes: true,
      incoming_webhooks: [{ channel: GENERAL, name: "Bound Hook" }],
    });
    const configuredMs = getMicrosoftStore(configured.store);
    const hooks = configuredMs.incomingWebhooks.all();
    expect(hooks).toHaveLength(1);
    const webhookId = hooks[0]!.webhook_id;
    expect(webhookId).toMatch(/^wh_[0-9a-f]{32}$/);
    expect(hooks[0]!.channel_id).toBe(GENERAL);
    const configuredRejected = await api(configured.app, "POST", "/webhooks/teams/wh_default", {
      body: { text: "No hook" },
    });
    expect(configuredRejected.status).toBe(404);
    expect(configuredMs.teamsMessages.all()).toHaveLength(0);
    const accepted = await api(configured.app, "POST", `/webhooks/teams/${webhookId}`, { body: { text: "Bound" } });
    expect([accepted.status, await accepted.text()]).toEqual([200, "1"]);
    const senderId = hooks[0]!.sender_id;
    expect(senderId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(senderId).not.toBe(webhookId);
    expect(
      configuredMs.teamsMessages
        .all()
        .map((message) => [message.channel_id, message.from_connector_id, message.from_bot_id]),
    ).toEqual([[GENERAL, senderId, undefined]]);
  });
  it("does not expose incoming webhook capability ids to read-only Graph clients in strict mode", async () => {
    const { app, store } = createMicrosoftTestApp({
      strict_scopes: true,
      oauth_clients: [
        {
          client_id: "readonly-client",
          client_secret: "readonly-secret",
          name: "Read-only App",
          redirect_uris: [REDIRECT_URI],
          app_roles: ["ChannelMessage.Read.All"],
        },
      ],
      bots: [botRecord("observer-bot")],
      incoming_webhooks: [
        { channel: GENERAL, name: "Generated Secret Hook" },
        { id: "wh_explicit_secret_cap", channel: GENERAL, name: "Explicit Secret Hook" },
      ],
    });
    const ms = getMicrosoftStore(store);
    const hooks = ms.incomingWebhooks.all();
    expect(hooks).toHaveLength(2);

    const appReadToken = (await issueClientCredentialsToken(app, "readonly-client", "readonly-secret", GRAPH_SCOPE))
      .access_token;
    const delegatedReadToken = await issueUserToken(
      app,
      "testuser@outlook.com",
      "ChannelMessage.Read.All",
      "readonly-client",
      "readonly-secret",
    );
    const botAuthToken = await botToken(app, "observer-bot");

    for (const hook of hooks) {
      const firstPost = await api(app, "POST", `/webhooks/teams/${hook.webhook_id}`, {
        body: { text: `First from ${hook.name}` },
      });
      const secondPost = await api(app, "POST", `/webhooks/teams/${hook.webhook_id}`, {
        body: { text: `Second from ${hook.name}` },
      });
      expect([firstPost.status, secondPost.status]).toEqual([200, 200]);

      const stored = ms.teamsMessages.all().filter((message) => message.body.content.endsWith(hook.name));
      expect(stored).toHaveLength(2);
      expect(stored.map((message) => message.from_connector_id)).toEqual([hook.sender_id, hook.sender_id]);
      expect(stored.every((message) => message.from_bot_id === undefined)).toBe(true);

      for (const readToken of [appReadToken, delegatedReadToken]) {
        const listRes = await apiJson<{ value: GraphMessage[] }>(app, "GET", GENERAL_MESSAGES, { token: readToken });
        expect(listRes.status).toBe(200);
        expect(JSON.stringify(listRes.data)).not.toContain(hook.webhook_id);
        expect(JSON.stringify(listRes.data)).not.toContain("webhook:");

        const matching = listRes.data.value.filter((message) => message.body.content.endsWith(hook.name));
        expect(matching).toHaveLength(2);
        for (const item of matching) {
          expect(item.from).toEqual({
            application: {
              id: hook.sender_id,
              displayName: hook.name,
              applicationIdentityType: "office365Connector",
            },
            user: null,
          });
          const singleRes = await apiJson<GraphMessage>(app, "GET", `${GENERAL_MESSAGES}/${item.id}`, {
            token: readToken,
          });
          expect(singleRes.status).toBe(200);
          expect(JSON.stringify(singleRes.data)).not.toContain(hook.webhook_id);
          expect(singleRes.data.from).toEqual(item.from);
        }
      }

      const countBeforeSpoof = ms.teamsMessages.all().length;
      const spoofed = await api(app, "POST", `/webhooks/teams/${hook.sender_id}`, {
        body: { text: "Unauthorized spoof" },
      });
      expect(spoofed.status).toBe(404);
      expect(ms.teamsMessages.all()).toHaveLength(countBeforeSpoof);

      const activityPath = `${GENERAL_CONVERSATION}/activities/${stored[0]!.message_id}`;
      const botEdit = await apiJson<{ error: { code: string } }>(app, "PUT", activityPath, {
        token: botAuthToken,
        body: { text: "Bot overwrite attempt" },
      });
      const botDelete = await apiJson<{ error: { code: string } }>(app, "DELETE", activityPath, {
        token: botAuthToken,
      });
      expect([botEdit.status, botEdit.data.error.code]).toEqual([403, "Authorization_RequestDenied"]);
      expect([botDelete.status, botDelete.data.error.code]).toEqual([403, "Authorization_RequestDenied"]);
    }
  });

  it("redacts legacy webhook sender ids from restored snapshots in strict mode", async () => {
    const legacyWebhookId = "wh_legacy_snapshot_secret";
    const readonlyClient = {
      client_id: "readonly-client",
      client_secret: "readonly-secret",
      name: "Read-only App",
      redirect_uris: [REDIRECT_URI],
      app_roles: ["ChannelMessage.Read.All"],
    };
    const source = createMicrosoftTestApp({
      strict_scopes: true,
      oauth_clients: [readonlyClient],
      incoming_webhooks: [{ id: legacyWebhookId, channel: GENERAL, name: "Legacy Hook" }],
    });
    const sourceMs = getMicrosoftStore(source.store);
    const legacyHook = sourceMs.incomingWebhooks.findOneBy("webhook_id", legacyWebhookId)!;
    sourceMs.incomingWebhooks.update(legacyHook.id, { sender_id: legacyWebhookId });
    sourceMs.teamsMessages.insert({
      message_id: "msg-legacy-webhook",
      scope_type: "channel",
      team_id: DEFAULT_TEAM_ID,
      channel_id: GENERAL,
      reply_to_id: null,
      message_type: "message",
      subject: null,
      body: { contentType: "text", content: "Restored webhook alert" },
      from_bot_id: `webhook:${legacyWebhookId}`,
      from_display_name: "Legacy Hook",
      attachments: [],
      mentions: [],
      reactions: [],
      etag: "etag-legacy",
      deleted: false,
      last_modified_at: null,
      last_edited_at: null,
    });

    const restored = createMicrosoftTestApp({
      strict_scopes: true,
      oauth_clients: [readonlyClient],
    });
    restored.store.restore(source.store.snapshot());

    const appReadToken = (
      await issueClientCredentialsToken(restored.app, "readonly-client", "readonly-secret", GRAPH_SCOPE)
    ).access_token;
    const delegatedReadToken = await issueUserToken(
      restored.app,
      "testuser@outlook.com",
      "ChannelMessage.Read.All",
      "readonly-client",
      "readonly-secret",
    );

    for (const readToken of [appReadToken, delegatedReadToken]) {
      const listRes = await apiJson<{ value: GraphMessage[] }>(restored.app, "GET", GENERAL_MESSAGES, {
        token: readToken,
      });
      expect(listRes.status).toBe(200);
      expect(JSON.stringify(listRes.data)).not.toContain(legacyWebhookId);
      expect(JSON.stringify(listRes.data)).not.toContain("webhook:");

      const singleRes = await apiJson<GraphMessage>(restored.app, "GET", `${GENERAL_MESSAGES}/msg-legacy-webhook`, {
        token: readToken,
      });
      expect(singleRes.status).toBe(200);
      expect(JSON.stringify(singleRes.data)).not.toContain(legacyWebhookId);
      expect(singleRes.data.from).toEqual({
        application: {
          id: "",
          displayName: "Legacy Hook",
          applicationIdentityType: "office365Connector",
        },
        user: null,
      });
    }

    const posted = await api(restored.app, "POST", `/webhooks/teams/${legacyWebhookId}`, {
      body: { text: "Post-restore webhook alert" },
    });
    expect(posted.status).toBe(200);
    const updatedHook = getMicrosoftStore(restored.store).incomingWebhooks.findOneBy("webhook_id", legacyWebhookId)!;
    expect(updatedHook.sender_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(updatedHook.sender_id).not.toBe(legacyWebhookId);

    const afterPost = await apiJson<{ value: GraphMessage[] }>(restored.app, "GET", GENERAL_MESSAGES, {
      token: appReadToken,
    });
    expect(afterPost.status).toBe(200);
    expect(JSON.stringify(afterPost.data)).not.toContain(legacyWebhookId);
  });
  it("delivers signed bot activities, adaptive card invokes, reactions, and proactive DMs", async () => {
    const receiver = await startInvokeReceiver();
    const { app, store } = makeApp({
      allowed_callback_hosts: ["127.0.0.1"],
      bots: [botRecord("bot-app-1", `${receiver.url}/api/messages`)],
    });
    const token = await botToken(app, "bot-app-1");
    const reader = await issueUserToken(app, "testuser@outlook.com", "ChannelMessage.Read.All");
    const simulated = await post<{ message_id: string; conversation_id: string; delivery: { success: boolean } }>(
      app,
      token,
      "/_microsoft/simulate/message",
      {
        bot: "bot-app-1",
        channel: GENERAL,
        text: "deploy status",
        mention_bot: true,
      },
    );
    expect([simulated.status, simulated.data.delivery.success]).toEqual([200, true]);
    const sim = simulated.data;
    expect(sim.conversation_id).toBe(`${GENERAL};messageid=${sim.message_id}`);
    const authorization = String(receiver.received[0]!.headers.authorization ?? "");
    expect(authorization.startsWith("Bearer ")).toBe(true);
    const jwks = await apiJson<{ keys: Array<Record<string, unknown>> }>(app, "GET", "/v1/.well-known/keys");
    const { payload: claims } = await jwtVerify(authorization.slice(7), await importJWK(jwks.data.keys[0]!, "RS256"), {
      issuer: "https://api.botframework.com",
      audience: "bot-app-1",
    });
    expect(claims.serviceurl).toBe(BASE);
    const replyConversation = conversationPath(sim.conversation_id);
    const reply = await post<{ id: string }>(app, token, `${replyConversation}/activities`, {
      type: "message",
      text: "All systems green",
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: { type: "AdaptiveCard", body: [{ type: "TextBlock", text: "Healthy" }] },
        },
      ],
    });
    expect(reply.status).toBe(200);
    await expectStatuses(app, [[token, "GET", `${GENERAL_MESSAGES}/${sim.message_id}/replies`, 403]]);
    const replies = await getJson<{ value: GraphMessage[] }>(
      app,
      reader,
      `${GENERAL_MESSAGES}/${sim.message_id}/replies`,
    );
    expect(replies.value.map((message) => [message.id, message.body.content, message.from.application?.id])).toEqual([
      [reply.data.id, "All systems green", "bot-app-1"],
    ]);
    const invoke = await post<{ delivery: { response_body: { body: { acknowledged: boolean } } } }>(
      app,
      token,
      "/_microsoft/simulate/invoke",
      {
        bot: "bot-app-1",
        message_id: reply.data.id,
        name: "adaptiveCard/action",
        value: { action: { verb: "approve" } },
      },
    );
    expect([invoke.status, invoke.data.delivery.response_body.body.acknowledged]).toEqual([200, true]);
    const reaction = await simulate(app, token, "reaction", {
      bot: "bot-app-1",
      message_id: reply.data.id,
      reaction_type: "like",
      action: "add",
    });
    expect([
      reaction.status,
      getMicrosoftStore(store).teamsMessages.findOneBy("message_id", reply.data.id)!.reactions.length,
    ]).toEqual([200, 1]);
    const members = await getJson<{ members: Array<{ aadObjectId: string }> }>(
      app,
      token,
      `${conversationPath(sim.conversation_id)}/pagedmembers`,
    );
    expect(members.members.length).toBeGreaterThan(0);
    const dm = await post<ActivityRef>(app, token, "/v3/conversations", {
      isGroup: false,
      members: [{ aadObjectId: members.members[0]!.aadObjectId }],
      activity: { type: "message", text: "Proactive DM" },
    });
    expect([dm.status, dm.data.serviceUrl, typeof dm.data.activityId]).toEqual([201, BASE, "string"]);
  });
  it("isolates bot DMs from human chats, unknown targets, and reuses the DM in permissive mode", async () => {
    const receiver = await startReceiver();
    const { app, store } = makeApp(
      { bots: [botRecord("bot-1"), botRecord("local-bot", `${receiver.url}/api/messages`)] },
      FALLBACK,
    );
    const ms = getMicrosoftStore(store);
    const alice = ms.users.findOneBy("email", "alice@contoso.com")!;
    const bob = ms.users.findOneBy("email", "bob@contoso.com")!;
    const userToken = await issueUserToken(app, "alice@contoso.com", "Chat.ReadWrite");
    const token = await botToken(app, "bot-1");
    const humanChat = await post<{ id: string }>(app, userToken, "/v1.0/chats", {
      chatType: "oneOnOne",
      members: [{ userId: alice.oid }, { userId: bob.oid }],
    });
    await expectStatuses(app, [
      [
        token,
        "POST",
        "/_microsoft/simulate/message",
        404,
        { bot: "bot-1", user: "alice@contoso.com", chat_id: "19:does-not-exist@thread.v2", text: "hi" },
      ],
    ]);
    const dm = await createBotDm(app, token, "bot-1");
    expect(dm.status).toBe(200);
    expect(dm.data.conversation_id).not.toBe(humanChat.data.id);
    const humanMessages = await getJson<{ value: unknown[] }>(
      app,
      userToken,
      `${chatPath(humanChat.data.id)}/messages`,
    );
    expect(humanMessages.value).toHaveLength(0);
    const user = ms.users.findOneBy("email", "testuser@outlook.com")!;
    const proactive = await post<{ id: string }>(app, "arbitrary-dev-token", "/v3/conversations", {
      isGroup: false,
      members: [{ aadObjectId: user.oid }],
      activity: { type: "message", text: "Hello proactively" },
    });
    expect(proactive.status).toBe(201);
    const simulated = await post<{ conversation_id: string }>(
      app,
      "arbitrary-dev-token",
      "/_microsoft/simulate/message",
      { user: user.email, text: "Reply back" },
    );
    expect(simulated.status).toBe(200);
    expect(simulated.data.conversation_id).toBe(proactive.data.id);
    const blocked = await post<{
      delivery: { success: boolean; status_code: number | null; response_body: { error: string } };
    }>(app, await issueUserToken(app, "testuser@outlook.com", "Chat.ReadWrite"), "/_microsoft/simulate/message", {
      bot: "local-bot",
      channel: GENERAL,
      text: "blocked",
    });
    expect([blocked.status, blocked.data.delivery.success, blocked.data.delivery.status_code]).toEqual([
      200,
      false,
      null,
    ]);
    expect(blocked.data.delivery.response_body.error).toContain("disallowed");
    expect(receiver.received).toHaveLength(0);
  });
  it.each([
    ["permissive", false, "patch-app"],
    ["strict", true, "strict-app"],
  ] as const)(
    "rejects bot credentials and limits Graph application edits when strict_scopes is %s",
    async (_name, strict, client) => {
      const botApp = `${client}-bot`;
      const { app } = makeApp({
        strict_scopes: strict,
        teams: [
          {
            id: TEAM,
            display_name: TEAM,
            members: ["testuser@outlook.com", "alice@contoso.com"],
          },
        ],
        oauth_clients: [
          {
            ...seedClient(client),
            app_roles: ["ChannelMessage.UpdatePolicyViolation.All", "Chat.UpdatePolicyViolation.All"],
          },
        ],
        bots: [botRecord(botApp)],
      });
      const setup = await issueUserToken(
        app,
        "alice@contoso.com",
        "User.ReadBasic.All ChannelMessage.Send ChannelMessage.Read.All Chat.Create Chat.ReadWrite",
        client,
        `${client}-secret`,
      );
      const bot = await botToken(app, botApp);
      const graph = await clientToken(app, client);
      for (const target of await createPatchTargets(app, setup)) {
        const before = await apiJson<GraphMessage>(app, "GET", target.path, { token: setup });
        expect((await patchMessage(app, target.path, bot, "Edited by bot token")).status, target.path).toBe(403);
        const bodyEdit = await apiJson<{ error: { code: string } }>(app, "PATCH", target.path, {
          token: graph,
          body: { body: { contentType: "text", content: "Edited by Graph application" } },
        });
        expect(bodyEdit.status, target.path).toBe(403);
        expect(bodyEdit.data.error.code, target.path).toBe("ErrorAccessDenied");
        const policyEdit = await apiJson<{
          body: { content: string };
          policyViolation: Record<string, unknown> | null;
        }>(app, "PATCH", target.path, { token: graph, body: { policyViolation: { reason: "spam" } } });
        expect(policyEdit.status, target.path).toBe(200);
        expect(policyEdit.data.policyViolation, target.path).toEqual({ reason: "spam" });
        expect(policyEdit.data.body.content, target.path).toBe(before.data.body.content);
      }
    },
  );
  it("rejects delegated tokens on Bot Framework routes", async () => {
    const { app } = makeApp({
      strict_scopes: true,
      oauth_clients: [seedClient("principal-app")],
      bots: [botRecord("principal-bot")],
    });
    const token = await issueUserToken(
      app,
      "alice@contoso.com",
      "Team.ReadBasic.All ChannelMessage.Send Chat.ReadWrite",
      "principal-app",
      "principal-app-secret",
    );
    await expectStatuses(app, [[token, "POST", "/v3/conversations", 403, { isGroup: false, members: [] }]]);
  });
  it("creates channel threads, reports thread reactions, and avoids chats", async () => {
    const received: Activity[] = [];
    const receiver = await startReceiver((req) => {
      received.push(JSON.parse(req.body) as Activity);
      return { status: 200, body: JSON.stringify({ ok: true }) };
    });
    const { app, store } = makeApp({
      allowed_callback_hosts: ["127.0.0.1"],
      bots: [botRecord("thread-bot", `${receiver.url}/api/messages`)],
      chats: [
        {
          id: "19:thread-chat@thread.v2",
          chat_type: "group",
          members: ["alice@contoso.com", "bob@contoso.com"],
          bot_app_id: "thread-bot",
        },
      ],
    });
    const ms = getMicrosoftStore(store);
    const alice = ms.users.findOneBy("email", "alice@contoso.com")!;
    const bob = ms.users.findOneBy("email", "bob@contoso.com")!;
    const token = await botToken(app, "thread-bot");
    const reader = await issueUserToken(app, "testuser@outlook.com", "ChannelMessage.Read.All");
    const chatsBefore = ms.chats.all().length;
    const root = await sendActivity(app, token, "Channel thread root");
    expect([root.status, root.data.id, root.data.serviceUrl]).toEqual([
      201,
      `${GENERAL};messageid=${root.data.activityId}`,
      BASE,
    ]);
    expect(ms.chats.all()).toHaveLength(chatsBefore);
    const threadMembers = `${conversationPath(root.data.id)}/members`;
    await expectStatuses(app, [
      [reader, "GET", GENERAL_MESSAGES, 200],
      [token, "GET", GENERAL_MESSAGES, 403],
      [token, "GET", threadMembers, 200],
    ]);
    const messages = await getJson<{ value: GraphMessage[] }>(app, reader, GENERAL_MESSAGES);
    const rootMessage = messages.value.find((message) => message.id === root.data.activityId);
    expect(rootMessage?.body.content).toBe("Channel thread root");
    const members = await getJson<Array<{ aadObjectId: string }>>(app, token, threadMembers);
    expect(members.length).toBeGreaterThan(0);
    const reply = await post<{ id: string }>(app, token, `${conversationPath(root.data.id)}/activities`, {
      type: "message",
      text: "Thread reply",
    });
    expect(reply.status).toBe(200);
    const replies = await getJson<{ value: Array<{ id: string; replyToId: string }> }>(
      app,
      reader,
      `${GENERAL_MESSAGES}/${root.data.activityId}/replies`,
    );
    expect(replies.value.find((entry) => entry.id === reply.data.id)?.replyToId).toBe(root.data.activityId);
    const channelReaction = await post<{ conversation_id: string }>(app, token, "/_microsoft/simulate/reaction", {
      bot: "thread-bot",
      message_id: reply.data.id,
      reaction_type: "like",
      action: "add",
    });
    expect([channelReaction.status, channelReaction.data.conversation_id]).toEqual([200, root.data.id]);
    const channelActivity = received[received.length - 1]!;
    expect([
      channelActivity.conversation.id,
      channelActivity.conversation.conversationType,
      channelActivity.channelData.channel?.id,
      channelActivity.channelData.team?.id,
    ]).toEqual([`${GENERAL};messageid=${root.data.activityId}`, "channel", GENERAL, TEAM]);
    const bare = await post<{ id: string; activityId?: string }>(app, token, "/v3/conversations", {
      channelData: { channel: { id: GENERAL } },
    });
    expect([bare.status, bare.data.id, bare.data.activityId]).toEqual([201, GENERAL, undefined]);
    await expectStatuses(app, [
      [token, "POST", "/v3/conversations", 404, { channelData: { channel: { id: "19:missing@thread.tacv2" } } }],
      [
        token,
        "POST",
        "/v3/conversations",
        404,
        { channelData: { team: { id: "missing-team" }, channel: { id: GENERAL } } },
      ],
    ]);
    expect(ms.chats.all()).toHaveLength(chatsBefore);
    for (const body of [
      { isGroup: true, members: [{ aadObjectId: alice.oid }, { aadObjectId: bob.oid }] },
      { members: [{ aadObjectId: alice.oid }, { aadObjectId: bob.oid }] },
    ]) {
      const rejected = await post<{ error: { code: string } }>(app, token, "/v3/conversations", {
        ...body,
        activity: { type: "message", text: "Group root" },
      });
      expect(rejected.status, JSON.stringify(body)).toBe(400);
      expect(rejected.data.error.code, JSON.stringify(body)).toBe("BadRequest");
    }
    expect(ms.chats.all()).toHaveLength(chatsBefore);
    const seededGroup = "19:thread-chat@thread.v2";
    const groupRoot = await post<{ id: string }>(app, token, `${conversationPath(seededGroup)}/activities`, {
      type: "message",
      text: "Group root",
    });
    expect(groupRoot.status).toBe(200);
    expect((await api(app, "GET", `${conversationPath(seededGroup)}/members`, { token })).status).toBe(200);
    const groupReaction = await post<{ conversation_id: string }>(app, token, "/_microsoft/simulate/reaction", {
      bot: "thread-bot",
      message_id: groupRoot.data.id,
      reaction_type: "heart",
      action: "add",
    });
    expect([groupReaction.status, groupReaction.data.conversation_id]).toEqual([200, seededGroup]);
    const groupActivity = received[received.length - 1]!;
    expect([
      groupActivity.conversation.id,
      groupActivity.conversation.isGroup,
      groupActivity.conversation.conversationType,
      groupActivity.channelData.channel,
    ]).toEqual([seededGroup, true, "groupChat", undefined]);
    expect(groupActivity.channelData.tenant?.id).toBeDefined();
  });
  it("binds simulator application tokens to their own tenant when bot is omitted or blank", async () => {
    const tenantA = await startReceiver();
    const tenantB = await startReceiver();
    const { app, store } = makeApp({
      strict_scopes: true,
      allowed_callback_hosts: ["127.0.0.1"],
      users: [ALICE, { email: "tenant-b-user@example.com", name: "Tenant B User", tenant_id: "tenant-b" }],
      oauth_clients: [{ ...seedClient("tenant-b-app"), tenant_id: "tenant-b", app_roles: [SIMULATOR_ADMIN_ROLE] }],
      teams: [
        {
          id: "tenant-a-team",
          display_name: "tenant-a-team",
          tenant_id: "tenant-a",
          members: [{ email: "alice@contoso.com", roles: ["owner"] }],
          channels: [channelSeed("19:tenant-a@thread.tacv2", "Tenant A")],
        },
      ],
      bots: [{ ...botRecord("tenant-a-bot", `${tenantA.url}/api/messages`), tenant_id: "tenant-a" }],
    });
    const ms = getMicrosoftStore(store);
    const appToken = await clientToken(app, "tenant-b-app");
    const botTokenA = await botToken(app, "tenant-a-bot");
    const root = await post<ActivityRef>(app, botTokenA, "/v3/conversations", {
      channelData: { channel: { id: "19:tenant-a@thread.tacv2" } },
      activity: { type: "message", text: "Tenant A root" },
    });
    expect(root.status).toBe(201);
    const messagesBefore = ms.teamsMessages.all().length;
    const bodies = {
      message: { text: "cross-tenant message" },
      invoke: { name: "adaptiveCard/action", value: {} },
      reaction: { message_id: root.data.activityId, reaction_type: "like" },
    };
    for (const kind of ["message", "invoke", "reaction"] as const) {
      for (const bot of [undefined, "", "   "]) {
        const res = await simulate(app, appToken, kind, { ...bodies[kind], ...(bot === undefined ? {} : { bot }) });
        expect(res.status, `${kind} bot=${JSON.stringify(bot)}`).toBe(403);
      }
    }
    expect(ms.teamsMessages.all()).toHaveLength(messagesBefore);
    expect(tenantA.received).toHaveLength(0);

    ms.bots.insert({
      app_id: "tenant-b-bot",
      app_secret: "tenant-b-bot-secret",
      bot_id: "28:tenant-b-bot",
      name: "tenant-b-bot",
      messaging_endpoint: `${tenantB.url}/api/messages`,
      tenant_id: "tenant-b",
    });
    const delivered = await post<{ delivery: { success: boolean } }>(app, appToken, "/_microsoft/simulate/message", {
      text: "in-tenant message",
    });
    expect([delivered.status, delivered.data.delivery.success]).toEqual([200, true]);
    expect(tenantB.received).toHaveLength(1);
    expect(tenantA.received).toHaveLength(0);
  });
  it("appends bot replies to existing channel thread replies", async () => {
    const { app, store } = makeApp({ bots: [botRecord("nested-reply-bot")] });
    const ms = getMicrosoftStore(store);
    const token = await botToken(app, "nested-reply-bot");
    const reader = await issueUserToken(app, "testuser@outlook.com", "ChannelMessage.Read.All");
    const root = await sendActivity(app, token, "Thread root");
    const rootId = root.data.activityId;
    const thread = conversationPath(root.data.id);
    const reply1 = await post<{ id: string }>(app, token, `${thread}/activities`, {
      type: "message",
      text: "First reply",
    });
    expect(reply1.status).toBe(200);
    const nested = await post<{ id: string }>(app, token, `${thread}/activities/${reply1.data.id}`, {
      type: "message",
      text: "Reply to a reply",
    });
    expect(nested.status).toBe(200);
    const replies = await getJson<{ value: Array<{ id: string; replyToId: string; body: { content: string } }> }>(
      app,
      reader,
      `${GENERAL_MESSAGES}/${rootId}/replies`,
    );
    const stored = replies.value.find((entry) => entry.id === nested.data.id);
    expect([stored?.replyToId, stored?.body.content]).toEqual([rootId, "Reply to a reply"]);

    const simulated = await post<{ message_id: string; conversation_id: string }>(
      app,
      token,
      "/_microsoft/simulate/message",
      {
        bot: "nested-reply-bot",
        team: TEAM,
        channel: GENERAL,
        reply_to_id: reply1.data.id,
        text: "Simulated reply",
      },
    );
    expect([simulated.status, simulated.data.conversation_id]).toEqual([200, `${GENERAL};messageid=${rootId}`]);
    expect(ms.teamsMessages.findOneBy("message_id", simulated.data.message_id)?.reply_to_id).toBe(rootId);

    const unknown = await post<{ id: string }>(app, token, `${thread}/activities/999999999`, {
      type: "message",
      text: "Unknown parent",
    });
    expect(unknown.status).toBe(404);
    const otherRoot = await sendActivity(app, token, "Other thread root");
    const otherReply = await post<{ id: string }>(app, token, `${conversationPath(otherRoot.data.id)}/activities`, {
      type: "message",
      text: "Other thread reply",
    });
    expect(otherReply.status).toBe(200);
    const crossThread = await post<{ id: string }>(app, token, `${thread}/activities/${otherReply.data.id}`, {
      type: "message",
      text: "Cross thread reply",
    });
    expect(crossThread.status).toBe(404);
  });
  it("updates its own message and persists simulator invokes", async () => {
    const receiver = await startReceiver();
    const { app, store } = makeApp({
      allowed_callback_hosts: ["127.0.0.1"],
      bots: [botRecord("edit-bot"), botRecord("invoke-bot", `${receiver.url}/api/messages`)],
    });
    const ms = getMicrosoftStore(store);
    const user = ms.users.findOneBy("email", "testuser@outlook.com")!;
    const editToken = await botToken(app, "edit-bot");
    const created = await post<ActivityRef>(app, editToken, "/v3/conversations", {
      isGroup: false,
      members: [{ aadObjectId: user.oid }],
      activity: { type: "message", text: "Initial text" },
    });
    expect(created.status).toBe(201);
    const stored = () => ms.teamsMessages.findOneBy("message_id", created.data.activityId)!;
    const activityPath = `${conversationPath(created.data.id)}/activities/${created.data.activityId}`;
    const cleared = await api(app, "PUT", activityPath, { token: editToken, body: { text: "" } });
    expect(cleared.status).toBe(200);
    expect(stored().body.content).toBe("");
    await expectStatuses(app, [[editToken, "PUT", activityPath, 200, { text: "Updated text", textFormat: "xml" }]]);
    const attachmentsOnly = await api(app, "PUT", activityPath, {
      token: editToken,
      body: {
        attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content: { type: "AdaptiveCard" } }],
      },
    });
    expect(attachmentsOnly.status).toBe(200);
    expect(stored().body).toMatchObject({ content: "Updated text", contentType: "html" });
    expect([stored().attachments.length, Boolean(stored().last_edited_at)]).toEqual([1, true]);
    await expectStatuses(app, [[editToken, "DELETE", activityPath, 200]]);
    expect(stored().deleted).toBe(true);
    const token = await botToken(app, "invoke-bot");
    const invoke = await post<{ conversation_id: string; delivery: { success: boolean } }>(
      app,
      token,
      "/_microsoft/simulate/invoke",
      { bot: "invoke-bot", user: "alice@contoso.com", name: "adaptiveCard/action", value: { verb: "approve" } },
    );
    expect(invoke.status).toBe(200);
    expect(invoke.data.delivery.success).toBe(true);
    expect(ms.chats.findOneBy("chat_id", invoke.data.conversation_id)).toBeDefined();
    const conversation = conversationPath(invoke.data.conversation_id);
    await expectStatuses(app, [
      [token, "POST", `${conversation}/activities`, 200, { type: "message", text: "Invoke reply" }],
      [token, "GET", `${conversation}/members`, 200],
    ]);
    for (const target of [
      { message_id: "999999999" },
      { chat_id: "19:missing@thread.v2" },
      { channel: "19:missing@thread.tacv2" },
    ]) {
      const res = await simulate(app, token, "invoke", { bot: "invoke-bot", ...target });
      expect(res.status, JSON.stringify(target)).toBe(404);
    }
  });
  it("enforces Connector and simulator token scopes under strict scopes", async () => {
    const receiver = await startReceiver();
    const { app, store } = makeApp({
      strict_scopes: true,
      allowed_callback_hosts: ["127.0.0.1"],
      oauth_clients: [seedClient("scope-app"), seedClient("sim-app")],
      bots: [botRecord("scope-bot", `${receiver.url}/api/messages`), botRecord("sim-bot")],
    });
    const ms = getMicrosoftStore(store);
    const alice = ms.users.findOneBy("email", "alice@contoso.com")!;
    const payload = { isGroup: false, members: [{ aadObjectId: alice.oid }] };
    const graph = await clientToken(app, "scope-app", GRAPH_SCOPE);
    const bot = await clientToken(app, "scope-bot", BOT_SCOPE);
    await expectStatuses(app, [
      [graph, "POST", "/v3/conversations", 403, payload],
      [bot, "POST", "/v3/conversations", 201, payload],
    ]);
    const messagesBefore = ms.teamsMessages.all().length;
    const appToken = await clientToken(app, "scope-app", BOT_SCOPE);
    for (const path of ["/v3/conversations", `/v3/conversations/${GENERAL}/activities`]) {
      const res = await post<{ error: { code: string } }>(app, appToken, path, {
        channelData: { channel: { id: GENERAL } },
        activity: { type: "message", text: "forged by an OAuth client" },
      });
      expect(res.status, path).toBe(403);
      expect(res.data.error.code, path).toBe("Authorization_RequestDenied");
    }
    expect(ms.teamsMessages.all()).toHaveLength(messagesBefore);
    expect(receiver.received).toHaveLength(0);
    const delegated = await issueUserToken(
      app,
      "testuser@outlook.com",
      "ChannelMessage.Send ChatMessage.Send",
      "sim-app",
      "sim-app-secret",
    );
    await expectStatuses(app, [
      [
        delegated,
        "POST",
        "/_microsoft/simulate/invoke",
        403,
        { bot: "sim-bot", name: "adaptiveCard/action", value: {} },
      ],
      [delegated, "POST", "/_microsoft/simulate/message", 403, { bot: "sim-bot", channel: GENERAL, text: "hi" }],
      [
        await botToken(app, "sim-bot"),
        "POST",
        "/_microsoft/simulate/message",
        200,
        { bot: "sim-bot", channel: GENERAL, text: "hi" },
      ],
      ["fabricated-token", "POST", "/_microsoft/simulate/message", 401, { text: "spoofed" }],
    ]);
  });
  it("requires an explicit simulator admin role for client and delegated tokens", async () => {
    const receiverA = await startReceiver();
    const receiverB = await startReceiver();
    const { app, store } = makeApp({
      strict_scopes: true,
      allowed_callback_hosts: ["127.0.0.1"],
      bots: twoBots(`${receiverA.url}/api/messages`, `${receiverB.url}/api/messages`),
      oauth_clients: [
        seedClient("roleless-app"),
        { ...seedClient("mail-chat-app"), app_roles: ["Mail.Read", "Chat.ReadWrite.All"] },
        { ...seedClient("sim-admin-app"), app_roles: [SIMULATOR_ADMIN_ROLE] },
      ],
    });
    const ms = getMicrosoftStore(store);
    const rolelessGraph = await clientToken(app, "roleless-app", GRAPH_SCOPE);
    const rolelessBot = await clientToken(app, "roleless-app", BOT_SCOPE);
    const mailChatGraph = await clientToken(app, "mail-chat-app", GRAPH_SCOPE);
    const messagesBefore = ms.teamsMessages.all().length;
    const bodies = {
      message: { bot: "bot-a", channel: GENERAL, text: "Simulated by an unauthorized client" },
      invoke: { bot: "bot-a", name: "adaptiveCard/action", value: {} },
      reaction: { bot: "bot-a", message_id: "missing", reaction_type: "like", action: "add" },
    };
    for (const token of [rolelessGraph, rolelessBot, mailChatGraph]) {
      for (const kind of ["message", "invoke", "reaction"] as const) {
        const res = await simulate(app, token, kind, bodies[kind]);
        expect(res.status, kind).toBe(403);
        expect(((await res.json()) as { error: { code: string } }).error.code, kind).toBe(
          "Authorization_RequestDenied",
        );
      }
    }
    expect(ms.teamsMessages.all()).toHaveLength(messagesBefore);
    expect(receiverA.received).toHaveLength(0);
    expect(receiverB.received).toHaveLength(0);

    const delegated = await issueUserToken(
      app,
      "alice@contoso.com",
      GRAPH_SCOPE,
      "sim-admin-app",
      "sim-admin-app-secret",
    );
    const delegatedInvoke = await simulate(app, delegated, "invoke", bodies.invoke);
    expect(delegatedInvoke.status).toBe(403);
    expect(((await delegatedInvoke.json()) as { error: { code: string } }).error.code).toBe(
      "Authorization_RequestDenied",
    );
    expect(receiverA.received).toHaveLength(0);

    const adminToken = await clientToken(app, "sim-admin-app", GRAPH_SCOPE);
    const adminSimulation = await post<{ delivery: { success: boolean } }>(
      app,
      adminToken,
      "/_microsoft/simulate/message",
      { bot: "bot-a", user: "alice@contoso.com", channel: GENERAL, text: "Simulated by an admin client" },
    );
    expect([adminSimulation.status, adminSimulation.data.delivery.success]).toEqual([200, true]);
    expect(receiverA.received).toHaveLength(1);
    expect(receiverB.received).toHaveLength(0);

    const botA = await botToken(app, "bot-a");
    const ownSimulation = await post<{ delivery: { success: boolean } }>(app, botA, "/_microsoft/simulate/message", {
      bot: "bot-a",
      user: "alice@contoso.com",
      channel: GENERAL,
      text: "Simulated by its own bot",
    });
    expect([ownSimulation.status, ownSimulation.data.delivery.success]).toEqual([200, true]);
    const foreignBot = await simulate(app, botA, "message", { bot: "bot-b", channel: GENERAL, text: "Foreign bot" });
    expect(foreignBot.status).toBe(403);
    expect(receiverB.received).toHaveLength(0);

    const permissive = makeApp({
      oauth_clients: [seedClient("permissive-app")],
      bots: [botRecord("permissive-bot")],
    });
    const permissiveToken = await clientToken(permissive.app, "permissive-app", GRAPH_SCOPE);
    const permissiveAttempt = await simulate(permissive.app, permissiveToken, "invoke", {
      bot: "permissive-bot",
      name: "adaptiveCard/action",
      value: {},
    });
    expect(permissiveAttempt.status).toBe(403);
    const permissiveError = (await permissiveAttempt.json()) as { error: { code: string; message: string } };
    expect(permissiveError.error.code).toBe("Authorization_RequestDenied");
    expect(permissiveError.error.message).toContain(SIMULATOR_ADMIN_ROLE);
  });
  it("restricts Bot Connector updates to the sending bot", async () => {
    const receiver = await startReceiver();
    const { app, store } = makeApp({ allowed_callback_hosts: ["127.0.0.1"], bots: twoBots() });
    const tokenA = await botToken(app, "bot-a");
    const tokenB = await botToken(app, "bot-b");
    const userToken = await issueUserToken(app, "testuser@outlook.com", "ChannelMessage.Send");
    const userMessage = await post<{ id: string }>(app, userToken, GENERAL_MESSAGES, {
      body: { contentType: "text", content: "User message" },
    });
    const messageB = await sendActivity(app, tokenB, "Bot B message");
    const messageA = await sendActivity(app, tokenA, "Bot A message");
    subscribeToChannelBaseline(store, `${receiver.url}/notify`);
    const ms = getMicrosoftStore(store);
    const at = (id: string) => `${GENERAL_CONVERSATION}/activities/${id}`;
    await expectStatuses(app, [
      [tokenA, "PUT", at(messageB.data.activityId), 403, { text: "hijacked" }],
      [tokenA, "DELETE", at(messageB.data.activityId), 403],
      [tokenA, "PUT", at(userMessage.data.id), 403, { text: "hijacked" }],
      [tokenA, "DELETE", at(userMessage.data.id), 403],
    ]);
    expect(ms.teamsMessages.findOneBy("message_id", messageB.data.activityId)!.body.content).toBe("Bot B message");
    expect(ms.teamsMessages.findOneBy("message_id", userMessage.data.id)!.body.content).toBe("User message");
    expect(receiver.received).toHaveLength(0);
    await expectStatuses(app, [[tokenA, "PUT", at(messageA.data.activityId), 200, { text: "Bot A edit" }]]);
    await vi.waitFor(() => expect(receiver.received).toHaveLength(1));
    await expectStatuses(app, [[tokenA, "DELETE", at(messageA.data.activityId), 200]]);
    await vi.waitFor(() => expect(receiver.received).toHaveLength(2));
  });
  it("rejects delegated simulator impersonation in permissive mode", async () => {
    const receiver = await startReceiver();
    const { app } = makeApp({
      allowed_callback_hosts: ["127.0.0.1"],
      bots: [botRecord("imp-bot", `${receiver.url}/api/messages`)],
    });
    const token = await issueUserToken(app, "alice@contoso.com", "Chat.ReadWrite");
    await expectStatuses(app, [
      [
        token,
        "POST",
        "/_microsoft/simulate/invoke",
        403,
        { bot: "imp-bot", user: "bob@contoso.com", name: "adaptiveCard/action", value: {} },
      ],
    ]);
    expect(receiver.received).toHaveLength(0);
    await expectStatuses(app, [
      [
        token,
        "POST",
        "/_microsoft/simulate/invoke",
        200,
        { bot: "imp-bot", user: "alice@contoso.com", name: "adaptiveCard/action", value: {} },
      ],
    ]);
    await vi.waitFor(() => expect(receiver.received).toHaveLength(1));
  });
  it("validates reaction targets before mutating the message", async () => {
    const botReceiver = await startReceiver();
    const notificationReceiver = await startReceiver();
    const { app, store } = makeApp({
      allowed_callback_hosts: ["127.0.0.1"],
      chats: [{ id: "19:private-chat@thread.v2", members: ["alice@contoso.com", "testuser@outlook.com"] }],
      bots: [botRecord("react-bot", `${botReceiver.url}/api/messages`)],
    });
    const token = await issueUserToken(app, "testuser@outlook.com", "ChannelMessage.Send");
    const message = await post<{ id: string }>(app, token, GENERAL_MESSAGES, {
      body: { contentType: "text", content: "React to me" },
    });
    expect(message.status).toBe(201);
    subscribeToChannelBaseline(store, `${notificationReceiver.url}/notify`);
    const ms = getMicrosoftStore(store);
    const reactions = () => ms.teamsMessages.findOneBy("message_id", message.data.id)!.reactions;
    await expectStatuses(app, [
      [
        token,
        "POST",
        "/_microsoft/simulate/reaction",
        404,
        {
          bot: "react-bot",
          message_id: message.data.id,
          reaction_type: "like",
          action: "add",
          channel: "19:missing@thread.tacv2",
        },
      ],
    ]);
    expect(reactions()).toEqual([]);
    expect(notificationReceiver.received).toHaveLength(0);
    expect(botReceiver.received).toHaveLength(0);
    await expectStatuses(app, [
      [
        token,
        "POST",
        "/_microsoft/simulate/reaction",
        200,
        { bot: "react-bot", message_id: message.data.id, reaction_type: "like", action: "add" },
      ],
    ]);
    expect(reactions()).toHaveLength(1);
    await vi.waitFor(() => expect(notificationReceiver.received).toHaveLength(1));
    const alice = ms.users.findOneBy("email", "alice@contoso.com")!;
    const bob = ms.users.findOneBy("email", "bob@contoso.com")!;
    const chatId = "19:private-chat@thread.v2";
    const aliceToken = await issueUserToken(app, "alice@contoso.com", "Chat.ReadWrite");
    const privateMessage = await post<{ id: string }>(app, aliceToken, `${chatPath(chatId)}/messages`, {
      body: { contentType: "text", content: "Private message" },
    });
    expect(privateMessage.status).toBe(201);
    expect(ms.chatMembers.findBy("chat_id", chatId).some((member) => member.user_oid === bob.oid)).toBe(false);
    const bobToken = await issueUserToken(app, "bob@contoso.com", "Chat.ReadWrite");
    const denied = await post<{ error: { code: string } }>(app, bobToken, "/_microsoft/simulate/reaction", {
      message_id: privateMessage.data.id,
      reaction_type: "like",
      action: "add",
      channel: GENERAL,
    });
    expect([400, 404]).toContain(denied.status);
    expect(ms.teamsMessages.findOneBy("message_id", privateMessage.data.id)!.reactions).toEqual([]);
    const serialized = JSON.stringify(denied.data);
    expect(serialized).not.toContain(bob.oid);
    expect(serialized).not.toContain(alice.oid);
    expect(serialized).not.toContain("reactions");
  });
  it("binds simulator recipient bots to the authenticated bot token", async () => {
    const receiverA = await startReceiver();
    const receiverB = await startReceiver();
    const { app } = makeApp({
      strict_scopes: true,
      allowed_callback_hosts: ["127.0.0.1"],
      bots: twoBots(`${receiverA.url}/api/messages`, `${receiverB.url}/api/messages`),
    });
    const tokenA = await botToken(app, "bot-a");
    for (const path of ["/_microsoft/simulate/invoke", "/_microsoft/simulate/message"]) {
      const forged = await post<{ error: { code: string } }>(app, tokenA, path, {
        bot: "bot-b",
        channel: GENERAL,
        text: "forged",
        name: "adaptiveCard/action",
        value: {},
      });
      expect(forged.status, path).toBe(403);
      expect(forged.data.error.code, path).toBe("Authorization_RequestDenied");
    }
    expect(receiverB.received).toHaveLength(0);
    const ownMessage = await post<{ delivery: { success: boolean } }>(app, tokenA, "/_microsoft/simulate/message", {
      bot: "bot-a",
      channel: GENERAL,
      text: "legit",
    });
    expect([ownMessage.status, ownMessage.data.delivery.success]).toEqual([200, true]);
    const ownInvoke = await post<{ delivery: { success: boolean } }>(app, tokenA, "/_microsoft/simulate/invoke", {
      bot: "bot-a",
      name: "adaptiveCard/action",
      value: {},
    });
    expect([ownInvoke.status, ownInvoke.data.delivery.success]).toEqual([200, true]);
    expect(receiverB.received).toHaveLength(0);
    expect(receiverA.received.length).toBeGreaterThanOrEqual(2);
  });
  it("keeps bot DMs isolated across Connector members and simulator routes", async () => {
    const receiverA = await startReceiver();
    const receiverB = await startReceiver();
    const { app, store } = makeApp({
      strict_scopes: true,
      allowed_callback_hosts: ["127.0.0.1"],
      bots: twoBots(`${receiverA.url}/api/messages`, `${receiverB.url}/api/messages`),
    });
    const tokenA = await botToken(app, "bot-a");
    const tokenB = await botToken(app, "bot-b");
    const dm = await createBotDm(app, tokenB, "bot-b", "alice@contoso.com", "Bot B private");
    expect(dm.status).toBe(200);
    const receivedB = receiverB.received.length;
    const conversation = conversationPath(dm.data.conversation_id);
    await expectStatuses(app, [
      [tokenA, "GET", `${conversation}/members`, 403],
      [tokenA, "GET", `${conversation}/pagedmembers`, 403],
      [tokenA, "GET", `${conversation}/activities/${dm.data.message_id}/members`, 403],
      [tokenA, "GET", `${conversation}/activities/missing/members`, 404],
      [tokenB, "GET", `${conversation}/members`, 200],
      [tokenB, "GET", `${conversation}/pagedmembers`, 200],
      [tokenB, "GET", `${conversation}/activities/${dm.data.message_id}/members`, 200],
      [tokenA, "POST", "/_microsoft/simulate/message", 403, { chat_id: dm.data.conversation_id, text: "intrude" }],
      [
        tokenA,
        "POST",
        "/_microsoft/simulate/invoke",
        403,
        { chat_id: dm.data.conversation_id, name: "adaptiveCard/action", value: {} },
      ],
      [
        tokenA,
        "POST",
        "/_microsoft/simulate/invoke",
        403,
        { message_id: dm.data.message_id, name: "adaptiveCard/action", value: {} },
      ],
      [
        tokenA,
        "POST",
        "/_microsoft/simulate/reaction",
        403,
        { message_id: dm.data.message_id, reaction_type: "like", action: "add" },
      ],
    ]);
    const ms = getMicrosoftStore(store);
    const dmMessages = () => ms.teamsMessages.findBy("chat_id", dm.data.conversation_id);
    expect(dmMessages()).toHaveLength(1);
    expect(dmMessages().map((message) => [message.body.content, message.reactions])).toEqual([["Bot B private", []]]);
    expect(receiverA.received).toHaveLength(0);
    expect(receiverB.received).toHaveLength(receivedB);
  });
  it("rejects unknown reply parents, simulator users, and bots", async () => {
    const receiver = await startReceiver();
    const { app, store } = makeApp({
      allowed_callback_hosts: ["127.0.0.1"],
      oauth_clients: [{ ...seedClient("plain-app"), app_roles: [SIMULATOR_ADMIN_ROLE] }],
      bots: [botRecord("bot-a", `${receiver.url}/api/messages`)],
    });
    const bot = await botToken(app, "bot-a");
    const appToken = await clientToken(app, "plain-app");
    const ms = getMicrosoftStore(store);
    const before = ms.teamsMessages.all().length;
    await expectStatuses(app, [
      [bot, "POST", `${GENERAL_CONVERSATION}/activities/missing`, 404, { type: "message", text: "orphan" }],
      [
        bot,
        "POST",
        `${conversationPath(`${GENERAL};messageid=missing`)}/activities`,
        404,
        { type: "message", text: "orphan" },
      ],
      [bot, "POST", "/_microsoft/simulate/message", 404, { channel: GENERAL, reply_to_id: "nope", text: "orphan" }],
      [appToken, "POST", "/_microsoft/simulate/message", 404, { user: "nobody@contoso.com", text: "hi" }],
      [
        appToken,
        "POST",
        "/_microsoft/simulate/message",
        404,
        { bot: "missing", user: "alice@contoso.com", text: "hi" },
      ],
    ]);
    expect(ms.teamsMessages.all()).toHaveLength(before);
    expect(receiver.received).toHaveLength(0);
  });
  it("rejects human chats and foreign tenants on Connector and simulator routes", async () => {
    const receiver = await startReceiver();
    const { app, store } = makeApp({
      strict_scopes: true,
      allowed_callback_hosts: ["127.0.0.1"],
      users: [
        { email: "alice@tenant-a.example", name: "Alice", tenant_id: "tenant-a" },
        { email: "bob@tenant-a.example", name: "Bob", tenant_id: "tenant-a" },
        { email: "carol@tenant-b.example", name: "Carol", tenant_id: "tenant-b" },
        { email: "dave@tenant-b.example", name: "Dave", tenant_id: "tenant-b" },
      ],
      oauth_clients: [
        { ...seedClient("tenant-a-app"), tenant_id: "tenant-a" },
        { ...seedClient("tenant-b-app"), tenant_id: "tenant-b" },
      ],
      bots: [{ ...botRecord("bot-a", `${receiver.url}/api/messages`), tenant_id: "tenant-a" }],
      teams: [
        {
          id: "team-b",
          display_name: "team-b",
          tenant_id: "tenant-b",
          members: [{ email: "carol@tenant-b.example", roles: ["owner"] }],
          channels: [channelSeed("19:chan-b@thread.tacv2", "chan-b")],
        },
      ],
    });
    const ms = getMicrosoftStore(store);
    const alice = ms.users.findOneBy("email", "alice@tenant-a.example")!;
    const bob = ms.users.findOneBy("email", "bob@tenant-a.example")!;
    const carol = ms.users.findOneBy("email", "carol@tenant-b.example")!;
    const dave = ms.users.findOneBy("email", "dave@tenant-b.example")!;
    const humanToken = (email: string) =>
      issueUserToken(
        app,
        email,
        "Chat.Create Chat.ReadWrite ChatMessage.Send Chat.Read",
        "tenant-a-app",
        "tenant-a-app-secret",
      );
    const createHumanChat = async (token: string, first: typeof alice, second: typeof alice) => {
      const created = await post<{ id: string }>(app, token, "/v1.0/chats", {
        chatType: "group",
        members: [{ userId: first.oid }, { userId: second.oid }],
      });
      expect(created.status).toBe(201);
      const message = await post<{ id: string }>(app, token, `${chatPath(created.data.id)}/messages`, {
        body: { contentType: "text", content: "Human message" },
      });
      expect(message.status).toBe(201);
      return { chatId: created.data.id, messageId: message.data.id };
    };
    const chatA = await createHumanChat(await humanToken("alice@tenant-a.example"), alice, bob);
    const chatB = await createHumanChat(await humanToken("carol@tenant-b.example"), carol, dave);
    expect(ms.chats.findOneBy("chat_id", chatA.chatId)!.bot_app_id).toBeUndefined();
    expect(ms.chats.findOneBy("chat_id", chatB.chatId)!.tenant_id).toBe("tenant-b");
    const botA = await botToken(app, "bot-a");

    for (const target of [chatA, chatB]) {
      const conversation = conversationPath(target.chatId);
      for (const path of [
        `${conversation}/members`,
        `${conversation}/pagedmembers`,
        `${conversation}/activities/${target.messageId}/members`,
      ]) {
        const denied = await apiJson<{ error: { code: string } }>(app, "GET", path, { token: botA });
        expect(denied.status, path).toBe(403);
        expect(denied.data.error.code, path).toBe("Authorization_RequestDenied");
        const serialized = JSON.stringify(denied.data);
        for (const user of [alice, bob, carol, dave]) {
          expect(serialized, path).not.toContain(user.oid);
          expect(serialized, path).not.toContain(user.email);
        }
      }
      const injected = await post<{ error: { code: string } }>(app, botA, `${conversation}/activities`, {
        type: "message",
        text: "Injected",
      });
      expect(injected.status, conversation).toBe(403);
      expect(injected.data.error.code, conversation).toBe("Authorization_RequestDenied");
      for (const [kind, body] of [
        ["message", { chat_id: target.chatId, text: "Injected" }],
        ["invoke", { chat_id: target.chatId, name: "adaptiveCard/action", value: {} }],
        ["reaction", { message_id: target.messageId, reaction_type: "like", action: "add" }],
      ] as const) {
        const res = await simulate(app, botA, kind, { bot: "bot-a", ...body });
        expect(res.status, `${kind} ${target.chatId}`).toBe(403);
        expect(((await res.json()) as { error: { code: string } }).error.code, `${kind} ${target.chatId}`).toBe(
          "Authorization_RequestDenied",
        );
      }
    }
    expect(ms.teamsMessages.findBy("chat_id", chatA.chatId)).toHaveLength(1);
    expect(ms.teamsMessages.findBy("chat_id", chatB.chatId)).toHaveLength(1);
    expect(ms.teamsMessages.findOneBy("message_id", chatA.messageId)!.reactions).toEqual([]);
    expect(ms.teamsMessages.findOneBy("message_id", chatB.messageId)!.reactions).toEqual([]);
    expect(receiver.received).toHaveLength(0);

    for (const body of [
      { channelData: { channel: { id: "19:chan-b@thread.tacv2" } }, activity: { type: "message", text: "Foreign" } },
      {
        channelData: { team: { id: "team-b" }, channel: { id: "19:chan-b@thread.tacv2" } },
        activity: { type: "message", text: "Foreign" },
      },
      { isGroup: false, members: [{ aadObjectId: carol.oid }], activity: { type: "message", text: "Foreign" } },
    ]) {
      const denied = await post<{ error: { code: string } }>(app, botA, "/v3/conversations", body);
      expect(denied.status, JSON.stringify(body)).toBe(403);
      expect(denied.data.error.code, JSON.stringify(body)).toBe("Authorization_RequestDenied");
    }
    const foreignMembers = await apiJson<{ error: { code: string } }>(
      app,
      "GET",
      `${conversationPath("19:chan-b@thread.tacv2")}/members`,
      { token: botA },
    );
    expect(foreignMembers.status).toBe(403);
    expect(foreignMembers.data.error.code).toBe("Authorization_RequestDenied");
    expect(ms.teamsMessages.findBy("channel_id", "19:chan-b@thread.tacv2")).toHaveLength(0);

    const dm = await post<ActivityRef>(app, botA, "/v3/conversations", {
      isGroup: false,
      members: [{ aadObjectId: alice.oid }],
      activity: { type: "message", text: "Bot A DM" },
    });
    expect(dm.status).toBe(201);
    const dmConversation = conversationPath(dm.data.id);
    expect((await api(app, "GET", `${dmConversation}/members`, { token: botA })).status).toBe(200);
    expect((await post(app, botA, `${dmConversation}/activities`, { type: "message", text: "DM reply" })).status).toBe(
      200,
    );

    const group = await post<{ error: { code: string } }>(app, botA, "/v3/conversations", {
      isGroup: true,
      members: [{ aadObjectId: alice.oid }, { aadObjectId: bob.oid }],
      activity: { type: "message", text: "Bot A group" },
    });
    expect(group.status).toBe(400);
    expect(group.data.error.code).toBe("BadRequest");
    expect(ms.chats.all().filter((chat) => chat.bot_app_id === "bot-a" && chat.chat_type === "group")).toHaveLength(0);
  });
  it("rejects proactive group chat creation and leaves human chats untouched", async () => {
    const { app, store } = createMicrosoftTestApp({
      strict_scopes: true,
      users: [ALICE, BOB],
      oauth_clients: [seedClient("human-app")],
      bots: [botRecord("bot-a")],
    });
    const ms = getMicrosoftStore(store);
    const alice = ms.users.findOneBy("email", "alice@contoso.com")!;
    const bob = ms.users.findOneBy("email", "bob@contoso.com")!;
    const humanToken = await issueUserToken(
      app,
      "alice@contoso.com",
      "Chat.Create Chat.ReadWrite ChatMessage.Send",
      "human-app",
      "human-app-secret",
    );
    const humanChat = await post<{ id: string }>(app, humanToken, "/v1.0/chats", {
      chatType: "oneOnOne",
      members: [{ userId: alice.oid }, { userId: bob.oid }],
    });
    expect(humanChat.status).toBe(201);
    const humanMessage = await post<{ id: string }>(app, humanToken, `${chatPath(humanChat.data.id)}/messages`, {
      body: { contentType: "text", content: "Human message" },
    });
    expect(humanMessage.status).toBe(201);
    const botConv = await post<{ error: { code: string } }>(app, await botToken(app, "bot-a"), "/v3/conversations", {
      members: [{ aadObjectId: alice.oid }, { aadObjectId: bob.oid }],
      activity: { type: "message", text: "Bot message" },
    });
    expect(botConv.status).toBe(400);
    expect(botConv.data.error.code).toBe("BadRequest");
    expect(ms.chats.all()).toHaveLength(1);
    expect(ms.chats.findOneBy("chat_id", humanChat.data.id)!.bot_app_id).toBeUndefined();
    const humanMessages = await getJson<{ value: Array<{ body: { content: string } }> }>(
      app,
      humanToken,
      `${chatPath(humanChat.data.id)}/messages`,
    );
    expect(humanMessages.value.map((message) => message.body.content)).toEqual(["Human message"]);
  });
  it("rejects simulator senders outside the token tenant before touching state", async () => {
    const receiver = await startReceiver();
    const { app, store } = createMicrosoftTestApp({
      strict_scopes: true,
      allowed_callback_hosts: ["127.0.0.1"],
      users: [
        { email: "alice@tenant-a.example", name: "Alice", tenant_id: "tenant-a" },
        { email: "carol@tenant-b.example", name: "Carol", tenant_id: "tenant-b" },
      ],
      oauth_clients: [{ ...seedClient("tenant-a-app"), tenant_id: "tenant-a" }],
      bots: [{ ...botRecord("bot-a", `${receiver.url}/api/messages`), tenant_id: "tenant-a" }],
      teams: [
        {
          id: "team-a",
          display_name: "team-a",
          tenant_id: "tenant-a",
          members: [{ email: "alice@tenant-a.example", roles: ["owner"] }],
          channels: [channelSeed("19:chan-a@thread.tacv2", "chan-a")],
        },
      ],
      messages: [
        { team: "team-a", channel: "19:chan-a@thread.tacv2", from: "alice@tenant-a.example", content: "Seed" },
      ],
    });
    const ms = getMicrosoftStore(store);
    const carol = ms.users.findOneBy("email", "carol@tenant-b.example")!;
    const seeded = ms.teamsMessages.all()[0]!;
    const botA = await botToken(app, "bot-a");
    const bodies = {
      message: { bot: "bot-a", user: "carol@tenant-b.example", channel: "19:chan-a@thread.tacv2", text: "Foreign" },
      invoke: {
        bot: "bot-a",
        user: "carol@tenant-b.example",
        message_id: seeded.message_id,
        name: "adaptiveCard/action",
        value: {},
      },
      reaction: {
        bot: "bot-a",
        user: "carol@tenant-b.example",
        message_id: seeded.message_id,
        reaction_type: "like",
        action: "add",
      },
    };
    const messagesBefore = ms.teamsMessages.all().length;
    for (const kind of ["message", "invoke", "reaction"] as const) {
      const res = await simulate(app, botA, kind, bodies[kind]);
      expect(res.status, kind).toBe(403);
      const data = (await res.json()) as { error: { code: string } };
      expect(data.error.code, kind).toBe("Authorization_RequestDenied");
      expect(JSON.stringify(data), kind).not.toContain(carol.oid);
    }
    expect(ms.teamsMessages.all()).toHaveLength(messagesBefore);
    expect(ms.teamsMessages.findOneBy("message_id", seeded.message_id)!.reactions).toEqual([]);
    expect(receiver.received).toHaveLength(0);

    const emptyTenant = createMicrosoftTestApp({
      strict_scopes: true,
      users: [{ email: "carol@tenant-b.example", name: "Carol", tenant_id: "tenant-b" }],
      oauth_clients: [{ ...seedClient("tenant-a-app"), tenant_id: "tenant-a" }],
      bots: [{ ...botRecord("bot-a"), tenant_id: "tenant-a" }],
    });
    const emptyStore = getMicrosoftStore(emptyTenant.store);
    const missingUser = await simulate(emptyTenant.app, await botToken(emptyTenant.app, "bot-a"), "message", {
      text: "No user in the token tenant",
    });
    expect(missingUser.status).toBe(403);
    expect(((await missingUser.json()) as { error: { code: string } }).error.code).toBe("Authorization_RequestDenied");
    expect(emptyStore.chats.all()).toHaveLength(0);
  });
  it("rejects simulator bots outside the token tenant without creating chats", async () => {
    const receiver = await startReceiver();
    const { app, store } = createMicrosoftTestApp({
      strict_scopes: true,
      allowed_callback_hosts: ["127.0.0.1"],
      users: [{ email: "alice@tenant-a.example", name: "Alice", tenant_id: "tenant-a" }],
      oauth_clients: [{ ...seedClient("client-a"), tenant_id: "tenant-a" }],
      bots: [{ ...botRecord("bot-b", `${receiver.url}/api/messages`), tenant_id: "tenant-b" }],
      teams: [
        {
          id: "team-a",
          display_name: "team-a",
          tenant_id: "tenant-a",
          members: [{ email: "alice@tenant-a.example", roles: ["owner"] }],
          channels: [channelSeed("19:chan-a@thread.tacv2", "chan-a")],
        },
      ],
      messages: [
        { team: "team-a", channel: "19:chan-a@thread.tacv2", from: "alice@tenant-a.example", content: "Seed" },
      ],
    });
    const ms = getMicrosoftStore(store);
    const seeded = ms.teamsMessages.all()[0]!;
    const token = await issueUserToken(
      app,
      "alice@tenant-a.example",
      SIMULATOR_ADMIN_ROLE,
      "client-a",
      "client-a-secret",
    );
    const chatCountBefore = ms.chats.all().length;
    const attempts = [
      ["message", { bot: "bot-b", text: "Foreign bot" }],
      ["invoke", { bot: "bot-b", name: "adaptiveCard/action", value: {} }],
      ["reaction", { bot: "bot-b", message_id: seeded.message_id, reaction_type: "like", action: "add" }],
      ["message", { text: "No bot" }],
      ["invoke", { name: "adaptiveCard/action", value: {} }],
      ["reaction", { message_id: seeded.message_id, reaction_type: "like", action: "add" }],
    ] as const;
    for (const [kind, body] of attempts) {
      const res = await simulate(app, token, kind, body);
      expect(res.status, `${kind} ${JSON.stringify(body)}`).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("Authorization_RequestDenied");
    }
    expect(ms.chats.all()).toHaveLength(chatCountBefore);
    expect(ms.teamsMessages.findOneBy("message_id", seeded.message_id)!.reactions).toEqual([]);
    expect(receiver.received).toHaveLength(0);

    const humanReceiver = await startReceiver();
    const humanApp = createMicrosoftTestApp({
      strict_scopes: true,
      allowed_callback_hosts: ["127.0.0.1"],
      users: [
        { email: "alice@tenant-a.example", name: "Alice", tenant_id: "tenant-a" },
        { email: "bob@tenant-a.example", name: "Bob", tenant_id: "tenant-a" },
      ],
      oauth_clients: [{ ...seedClient("client-a"), tenant_id: "tenant-a" }],
      bots: [{ ...botRecord("bot-a", `${humanReceiver.url}/api/messages`), tenant_id: "tenant-a" }],
    });
    const humanStore = getMicrosoftStore(humanApp.store);
    const alice = humanStore.users.findOneBy("email", "alice@tenant-a.example")!;
    const bob = humanStore.users.findOneBy("email", "bob@tenant-a.example")!;
    const graphToken = await issueUserToken(
      humanApp.app,
      "alice@tenant-a.example",
      "Chat.Create Chat.ReadWrite",
      "client-a",
      "client-a-secret",
    );
    const chat = await post<{ id: string }>(humanApp.app, graphToken, "/v1.0/chats", {
      chatType: "oneOnOne",
      members: [{ userId: alice.oid }, { userId: bob.oid }],
    });
    expect(chat.status).toBe(201);
    const simulateToken = await issueUserToken(
      humanApp.app,
      "alice@tenant-a.example",
      SIMULATOR_ADMIN_ROLE,
      "client-a",
      "client-a-secret",
    );
    const humanChatAttempt = await simulate(humanApp.app, simulateToken, "message", {
      bot: "bot-a",
      chat_id: chat.data.id,
      text: "Into a human chat",
    });
    expect(humanChatAttempt.status).toBe(403);
    expect(((await humanChatAttempt.json()) as { error: { code: string } }).error.code).toBe(
      "Authorization_RequestDenied",
    );
    expect(humanStore.teamsMessages.all()).toHaveLength(0);
    expect(humanReceiver.received).toHaveLength(0);
  });
  it("accepts the token authorization scheme on Connector and simulator routes", async () => {
    const { app, store } = createMicrosoftTestApp({
      users: [ALICE, BOB],
      oauth_clients: [seedClient("token-app")],
      teams: [
        {
          id: TEAM,
          display_name: TEAM,
          members: [{ email: "alice@contoso.com", roles: ["owner"] }, "bob@contoso.com"],
        },
      ],
      bots: twoBots(),
    });
    const ms = getMicrosoftStore(store);
    const aliceToken = await issueUserToken(
      app,
      "alice@contoso.com",
      "ChannelMessage.Send",
      "token-app",
      "token-app-secret",
    );
    const aliceMessage = await post<{ id: string }>(app, aliceToken, GENERAL_MESSAGES, {
      body: { contentType: "text", content: "Alice message" },
    });
    expect(aliceMessage.status).toBe(201);
    const botAToken = await botToken(app, "bot-a");
    const botAMessage = await sendActivity(app, botAToken, "Bot A message");
    expect(botAMessage.status).toBe(201);
    const bobToken = await issueUserToken(
      app,
      "bob@contoso.com",
      "ChannelMessage.Send",
      "token-app",
      "token-app-secret",
    );
    const botBToken = await botToken(app, "bot-b");
    const withAuth = (prefix: string, jwt: string, body?: unknown) => ({
      headers: { Authorization: `${prefix}${jwt}` },
      ...(body === undefined ? {} : { body }),
    });
    const activityPath = (id: string) => `${GENERAL_CONVERSATION}/activities/${id}`;

    const messagesBefore = ms.teamsMessages.all().length;
    for (const prefix of ["token ", ""]) {
      for (const jwt of [bobToken, botBToken]) {
        for (const id of [aliceMessage.data.id, botAMessage.data.activityId]) {
          const edited = await apiJson<{ error?: { code: string } }>(
            app,
            "PUT",
            activityPath(id),
            withAuth(prefix, jwt, { text: "Hijacked" }),
          );
          expect(edited.status, `${prefix}${id} put`).toBe(403);
          expect(edited.data.error?.code, `${prefix}${id} put`).toBe("Authorization_RequestDenied");
          const deleted = await apiJson<{ error?: { code: string } }>(
            app,
            "DELETE",
            activityPath(id),
            withAuth(prefix, jwt),
          );
          expect(deleted.status, `${prefix}${id} delete`).toBe(403);
          expect(deleted.data.error?.code, `${prefix}${id} delete`).toBe("Authorization_RequestDenied");
        }
      }
      const impersonation = await apiJson<{ error?: { code: string } }>(
        app,
        "POST",
        "/_microsoft/simulate/message",
        withAuth(prefix, bobToken, { user: "alice@contoso.com", text: "Impersonated" }),
      );
      expect(impersonation.status, `${prefix}simulate`).toBe(403);
      expect(impersonation.data.error?.code, `${prefix}simulate`).toBe("Authorization_RequestDenied");
    }

    expect(ms.teamsMessages.all()).toHaveLength(messagesBefore);
    const aliceRecord = ms.teamsMessages.findOneBy("message_id", aliceMessage.data.id)!;
    expect([aliceRecord.body.content, aliceRecord.deleted]).toEqual(["Alice message", false]);
    const botARecord = ms.teamsMessages.findOneBy("message_id", botAMessage.data.activityId)!;
    expect([botARecord.body.content, botARecord.deleted]).toEqual(["Bot A message", false]);

    const ownUpdate = await apiJson<{ id: string }>(
      app,
      "PUT",
      activityPath(botAMessage.data.activityId),
      withAuth("token ", botAToken, { text: "Bot A edit" }),
    );
    expect(ownUpdate.status).toBe(200);
    expect(ms.teamsMessages.findOneBy("message_id", botAMessage.data.activityId)!.body.content).toBe("Bot A edit");
    const bareOwnUpdate = await apiJson<{ id: string }>(
      app,
      "PUT",
      activityPath(botAMessage.data.activityId),
      withAuth("", botAToken, { text: "Bot A bare edit" }),
    );
    expect(bareOwnUpdate.status).toBe(200);
    expect(ms.teamsMessages.findOneBy("message_id", botAMessage.data.activityId)!.body.content).toBe("Bot A bare edit");
  });

  it("rejects expired delegated tokens and preserves Connector message ownership in permissive mode", async () => {
    const { app, store, tokenMap } = createMicrosoftTestApp({
      users: [ALICE, BOB],
      oauth_clients: [seedClient("expiry-conn-app")],
      teams: [
        {
          id: TEAM,
          display_name: TEAM,
          members: [{ email: "alice@contoso.com", roles: ["owner"] }, "bob@contoso.com"],
        },
      ],
    });
    const ms = getMicrosoftStore(store);
    const aliceToken = await issueUserToken(
      app,
      "alice@contoso.com",
      "ChannelMessage.Send",
      "expiry-conn-app",
      "expiry-conn-app-secret",
    );
    const aliceMessage = await post<{ id: string }>(app, aliceToken, GENERAL_MESSAGES, {
      body: { contentType: "text", content: "Protected Alice message" },
    });
    expect(aliceMessage.status).toBe(201);
    const bobToken = await issueUserToken(
      app,
      "bob@contoso.com",
      "ChannelMessage.Send",
      "expiry-conn-app",
      "expiry-conn-app-secret",
    );
    const accessTokens = store.getData<Map<string, { expiresAt: number }>>("microsoft.oauth.accessTokens")!;
    accessTokens.get(bobToken)!.expiresAt = Date.now() - 1000;
    expect(tokenMap.has(bobToken)).toBe(true);

    const activityPath = `${GENERAL_CONVERSATION}/activities/${aliceMessage.data.id}`;
    const expiredPut = await apiJson<{ error?: { code: string } }>(app, "PUT", activityPath, {
      token: bobToken,
      body: { text: "Overwritten by expired token" },
    });
    expect(expiredPut.status).toBe(401);
    expect(expiredPut.data.error?.code).toBe("InvalidAuthenticationToken");
    expect(tokenMap.has(bobToken)).toBe(false);

    const expiredDel = await apiJson<{ error?: { code: string } }>(app, "DELETE", activityPath, { token: bobToken });
    expect(expiredDel.status).toBe(401);

    const { app: fallbackApp, store: fallbackStore } = createMicrosoftTestApp(
      {
        users: [ALICE],
        oauth_clients: [seedClient("fallback-conn-app")],
        teams: [{ id: TEAM, display_name: TEAM, members: [{ email: "alice@contoso.com", roles: ["owner"] }] }],
      },
      { login: "alice@contoso.com", id: 1, scopes: ["ChannelMessage.Send"] },
    );
    const fbAliceToken = await issueUserToken(
      fallbackApp,
      "alice@contoso.com",
      "ChannelMessage.Send",
      "fallback-conn-app",
      "fallback-conn-app-secret",
    );
    const fbMsg = await post<{ id: string }>(fallbackApp, fbAliceToken, GENERAL_MESSAGES, {
      body: { contentType: "text", content: "Human message" },
    });
    expect(fbMsg.status).toBe(201);
    const devEdit = await apiJson<{ error?: { code: string } }>(
      fallbackApp,
      "PUT",
      `${GENERAL_CONVERSATION}/activities/${fbMsg.data.id}`,
      { token: "dev-fallback", body: { text: "Hijacked" } },
    );
    expect(devEdit.status).toBe(403);
    expect(devEdit.data.error?.code).toBe("Authorization_RequestDenied");
    expect(getMicrosoftStore(fallbackStore).teamsMessages.findOneBy("message_id", fbMsg.data.id)!.body.content).toBe(
      "Human message",
    );
    expect(ms.teamsMessages.findOneBy("message_id", aliceMessage.data.id)!.body.content).toBe(
      "Protected Alice message",
    );
  });

  it("rejects unresolvable explicit members on proactive conversations", async () => {
    const { app, store } = makeApp({ bots: [botRecord("member-bot")] });
    const ms = getMicrosoftStore(store);
    const token = await botToken(app, "member-bot");
    const chatsBefore = ms.chats.all().length;
    const messagesBefore = ms.teamsMessages.count();

    const res = await post<{ error: { code: string; message: string } }>(app, token, "/v3/conversations", {
      isGroup: false,
      members: [{ id: "nonexistent-user-id" }],
      activity: { type: "message", text: "Should not be delivered" },
    });
    expect(res.status).toBe(404);
    expect(res.data.error.code).toBe("NotFound");
    expect(res.data.error.message).toBe("Conversation member not found.");
    expect(ms.chats.all()).toHaveLength(chatsBefore);
    expect(ms.teamsMessages.count()).toBe(messagesBefore);
    for (const user of ms.users.all()) {
      expect(ms.teamsMessages.findBy("from_user_oid", user.oid), user.email).toHaveLength(0);
    }
  });

  it("roots simulated channel messages in a thread so Connector replies stay in the thread", async () => {
    const receiver = await startReceiver();
    const { app } = makeApp({
      allowed_callback_hosts: ["127.0.0.1"],
      bots: [botRecord("threaded-bot", `${receiver.url}/api/messages`)],
    });
    const token = await botToken(app, "threaded-bot");
    const reader = await issueUserToken(app, "testuser@outlook.com", "ChannelMessage.Read.All");

    const simulated = await post<{ message_id: string; conversation_id: string; delivery: { success: boolean } }>(
      app,
      token,
      "/_microsoft/simulate/message",
      { bot: "threaded-bot", team: TEAM, channel: GENERAL, text: "Threaded root" },
    );
    expect(simulated.status).toBe(200);
    const expectedConversation = `${GENERAL};messageid=${simulated.data.message_id}`;
    expect(simulated.data.conversation_id).toBe(expectedConversation);
    expect(receiver.received).toHaveLength(1);
    const activity = JSON.parse(receiver.received[0]!.body) as Activity & { id: string };
    expect(activity.conversation.id).toBe(expectedConversation);

    const reply = await post<{ id: string }>(
      app,
      token,
      `/v3/conversations/${encodeURIComponent(activity.conversation.id)}/activities/${activity.id}`,
      { type: "message", text: "Bot thread reply" },
    );
    expect(reply.status).toBe(200);

    const replies = await getJson<{ value: Array<{ id: string; replyToId: string; body: { content: string } }> }>(
      app,
      reader,
      `${GENERAL_MESSAGES}/${simulated.data.message_id}/replies`,
    );
    expect(replies.value.map((entry) => [entry.id, entry.replyToId, entry.body.content])).toEqual([
      [reply.data.id, simulated.data.message_id, "Bot thread reply"],
    ]);
    const roots = await getJson<{ value: Array<{ id: string }> }>(app, reader, GENERAL_MESSAGES);
    expect(roots.value.some((entry) => entry.id === reply.data.id)).toBe(false);
  });

  it("rejects Connector writes to soft-deleted activities and replies", async () => {
    const { app, store } = makeApp({ bots: [botRecord("deleted-bot")] });
    const ms = getMicrosoftStore(store);
    const token = await botToken(app, "deleted-bot");
    const user = ms.users.findOneBy("email", "testuser@outlook.com")!;
    const created = await post<ActivityRef>(app, token, "/v3/conversations", {
      isGroup: false,
      members: [{ aadObjectId: user.oid }],
      activity: { type: "message", text: "Delete me" },
    });
    expect(created.status).toBe(201);
    const stored = () => ms.teamsMessages.findOneBy("message_id", created.data.activityId)!;
    const activityPath = `${conversationPath(created.data.id)}/activities/${created.data.activityId}`;
    expect((await api(app, "DELETE", activityPath, { token })).status).toBe(200);
    expect(stored().deleted).toBe(true);
    const deletedBody = stored().body;

    const resurrect = await api(app, "PUT", activityPath, { token, body: { text: "Resurrected" } });
    expect(resurrect.status).toBe(400);
    expect(stored().deleted).toBe(true);
    expect(stored().body).toEqual(deletedBody);

    const root = await sendActivity(app, token, "Deleted thread root");
    expect(root.status).toBe(201);
    const rootConversation = conversationPath(root.data.id);
    expect((await api(app, "DELETE", `${rootConversation}/activities/${root.data.activityId}`, { token })).status).toBe(
      200,
    );

    const connectorReply = await post<{ error: { code: string } }>(app, token, `${rootConversation}/activities`, {
      type: "message",
      text: "Reply after delete",
    });
    expect(connectorReply.status).toBe(404);
    const simulatedReply = await simulate(app, token, "message", {
      bot: "deleted-bot",
      channel: GENERAL,
      reply_to_id: root.data.activityId,
      text: "Simulated after delete",
    });
    expect(simulatedReply.status).toBe(404);
  });

  it("rejects a missing reply parent without creating a bot DM chat", async () => {
    const receiver = await startReceiver();
    const { app, store } = makeApp({
      allowed_callback_hosts: ["127.0.0.1"],
      bots: [botRecord("dm-guard-bot", `${receiver.url}/api/messages`)],
    });
    const ms = getMicrosoftStore(store);
    const token = await botToken(app, "dm-guard-bot");
    const rejected = await post<{ error: { code: string; message: string } }>(
      app,
      token,
      "/_microsoft/simulate/message",
      { user: "alice@contoso.com", reply_to_id: "missing-parent", text: "Orphan reply" },
    );
    expect(rejected.status).toBe(404);
    expect(rejected.data.error.message).toBe("Message 'missing-parent' not found.");
    expect(ms.chats.count()).toBe(0);
    expect(ms.teamsMessages.count()).toBe(0);
    expect(receiver.received).toHaveLength(0);
  });

  it("rejects reactions on soft-deleted messages without notifying bots or subscriptions", async () => {
    const botReceiver = await startReceiver();
    const notificationReceiver = await startReceiver();
    const { app, store } = makeApp({
      allowed_callback_hosts: ["127.0.0.1"],
      bots: [botRecord("reaction-bot", `${botReceiver.url}/api/messages`)],
    });
    const ms = getMicrosoftStore(store);
    const userToken = await issueUserToken(app, "alice@contoso.com", "Chat.ReadWrite");
    const created = await post<{ message_id: string; conversation_id: string }>(
      app,
      userToken,
      "/_microsoft/simulate/message",
      { bot: "reaction-bot", user: "alice@contoso.com", text: "React to me" },
    );
    expect(created.status).toBe(200);
    const chatId = created.data.conversation_id;
    const messageId = created.data.message_id;
    const deleted = await api(app, "POST", `/v1.0/chats/${chatId}/messages/${messageId}/softDelete`, {
      token: userToken,
    });
    expect(deleted.status).toBe(204);
    ms.subscriptions.insert({
      subscription_id: "sub-chat-reaction",
      resource: `chats/${chatId}/messages`,
      change_type: "created,updated,deleted",
      notification_url: `${notificationReceiver.url}/notify`,
      expiration_date_time: new Date(Date.now() + 3_600_000).toISOString(),
      tenant_id: ms.chats.findOneBy("chat_id", chatId)!.tenant_id,
    });
    const deliveredBefore = botReceiver.received.length;
    const recordedBefore = ms.deliveries.all().length;

    const rejected = await post<{ error: { code: string; message: string } }>(
      app,
      userToken,
      "/_microsoft/simulate/reaction",
      { message_id: messageId, reaction_type: "like", action: "add" },
    );
    expect(rejected.status).toBe(400);
    expect(rejected.data.error.code).toBe("BadRequest");
    expect(rejected.data.error.message).toBe("Cannot react to a deleted message.");
    expect(ms.teamsMessages.findOneBy("message_id", messageId)?.reactions).toEqual([]);
    expect(botReceiver.received).toHaveLength(deliveredBefore);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(notificationReceiver.received).toHaveLength(0);
    expect(ms.deliveries.all()).toHaveLength(recordedBefore);
  });

  it("rejects invokes on soft-deleted messages without dispatching bot activities", async () => {
    const receiver = await startReceiver();
    const { app, store } = makeApp({
      allowed_callback_hosts: ["127.0.0.1"],
      bots: [botRecord("invoke-deleted-bot", `${receiver.url}/api/messages`)],
    });
    const ms = getMicrosoftStore(store);
    const userToken = await issueUserToken(app, "alice@contoso.com", "Chat.ReadWrite");
    const created = await post<{ message_id: string; conversation_id: string }>(
      app,
      userToken,
      "/_microsoft/simulate/message",
      { bot: "invoke-deleted-bot", user: "alice@contoso.com", text: "Invoke me" },
    );
    expect(created.status).toBe(200);
    const chatId = created.data.conversation_id;
    const messageId = created.data.message_id;
    const deleted = await api(app, "POST", `/v1.0/chats/${chatId}/messages/${messageId}/softDelete`, {
      token: userToken,
    });
    expect(deleted.status).toBe(204);
    const deliveredBefore = receiver.received.length;

    const rejected = await post<{ error: { code: string; message: string } }>(
      app,
      userToken,
      "/_microsoft/simulate/invoke",
      { bot: "invoke-deleted-bot", message_id: messageId, name: "adaptiveCard/action", value: { verb: "approve" } },
    );
    expect(rejected.status).toBe(400);
    expect(rejected.data.error.code).toBe("BadRequest");
    expect(rejected.data.error.message).toBe("Cannot invoke an action on a deleted message.");
    expect(receiver.received).toHaveLength(deliveredBefore);
    expect(ms.teamsMessages.findOneBy("message_id", messageId)?.deleted).toBe(true);
  });

  it("denies Connector mutation of webhook messages when no bot is configured", async () => {
    const { app, store } = makeApp(
      { incoming_webhooks: [{ id: "wh_test_hook", channel: GENERAL, name: "Test Hook" }] },
      FALLBACK,
    );
    const ms = getMicrosoftStore(store);
    const posted = await api(app, "POST", "/webhooks/teams/wh_test_hook", { body: { text: "Webhook message" } });
    expect(posted.status).toBe(200);
    const webhook = ms.incomingWebhooks.findOneBy("webhook_id", "wh_test_hook")!;
    const message = ms.teamsMessages.all().find((entry) => entry.body.content === "Webhook message")!;
    expect(message.from_bot_id).toBeUndefined();
    expect(message.from_connector_id).toBe(webhook.sender_id);
    expect(message.from_connector_id).not.toContain("wh_test_hook");
    const activityPath = `${GENERAL_CONVERSATION}/activities/${message.message_id}`;

    const put = await apiJson<{ error: { code: string } }>(app, "PUT", activityPath, {
      token: "dev-fallback",
      body: { text: "Hijacked by Connector" },
    });
    expect([put.status, put.data.error.code]).toEqual([403, "Authorization_RequestDenied"]);
    const deleted = await apiJson<{ error: { code: string } }>(app, "DELETE", activityPath, {
      token: "dev-fallback",
    });
    expect([deleted.status, deleted.data.error.code]).toEqual([403, "Authorization_RequestDenied"]);
    const stored = ms.teamsMessages.findOneBy("message_id", message.message_id)!;
    expect(stored.body).toEqual({ contentType: "text", content: "Webhook message" });
    expect(stored.deleted).toBe(false);

    const graphEdit = await apiJson<{ error: { code: string } }>(
      app,
      "PATCH",
      `${GENERAL_MESSAGES}/${message.message_id}`,
      { token: "dev-fallback", body: { body: { contentType: "text", content: "Hijacked by Graph" } } },
    );
    expect([graphEdit.status, graphEdit.data.error.code]).toEqual([403, "ErrorAccessDenied"]);

    const chat = await post<{ id: string }>(app, "dev-fallback", "/v1.0/chats", {
      chatType: "group",
      topic: "Regular chat",
      members: [{ email: "alice@contoso.com" }, { email: "testuser@outlook.com" }],
    });
    expect(chat.status).toBe(201);
    const members = await apiJson<{ error: { code: string } }>(
      app,
      "GET",
      `${conversationPath(chat.data.id)}/members`,
      {
        token: "dev-fallback",
      },
    );
    expect([members.status, members.data.error.code]).toEqual([403, "Authorization_RequestDenied"]);
  });

  it("keeps textFormat on stored messages and delivered activities", async () => {
    const receiver = await startReceiver();
    const { app, store } = makeApp(
      {
        allowed_callback_hosts: ["127.0.0.1"],
        bots: [botRecord("format-bot", `${receiver.url}/api/messages`)],
      },
      FALLBACK,
    );
    const ms = getMicrosoftStore(store);
    const cases: Array<{ textFormat?: string; stored: "text" | "html"; delivered: string; text: string }> = [
      { textFormat: "xml", stored: "html", delivered: "xml", text: "<b>bold</b>" },
      { textFormat: "markdown", stored: "text", delivered: "markdown", text: "**bold**" },
      { textFormat: "plain", stored: "text", delivered: "plain", text: "plain text" },
      { stored: "text", delivered: "plain", text: "default text" },
    ];

    for (const entry of cases) {
      const receivedBefore = receiver.received.length;
      const simulated = await post<{ message_id: string; delivery: { success: boolean } }>(
        app,
        "dev-fallback",
        "/_microsoft/simulate/message",
        {
          bot: "format-bot",
          user: "alice@contoso.com",
          channel: GENERAL,
          text: entry.text,
          ...(entry.textFormat === undefined ? {} : { textFormat: entry.textFormat }),
        },
      );
      expect(simulated.status, JSON.stringify(entry)).toBe(200);
      expect(simulated.data.delivery.success, JSON.stringify(entry)).toBe(true);
      const stored = ms.teamsMessages.findOneBy("message_id", simulated.data.message_id)!;
      expect(stored.body, JSON.stringify(entry)).toEqual({ contentType: entry.stored, content: entry.text });
      const graph = await apiJson<{ body: { contentType: string; content: string } }>(
        app,
        "GET",
        `${GENERAL_MESSAGES}/${simulated.data.message_id}`,
        { token: "dev-fallback" },
      );
      expect(graph.data.body, JSON.stringify(entry)).toEqual({ contentType: entry.stored, content: entry.text });
      expect(receiver.received, JSON.stringify(entry)).toHaveLength(receivedBefore + 1);
      const activity = JSON.parse(receiver.received[receiver.received.length - 1]!.body) as {
        text: string;
        textFormat: string;
      };
      expect([activity.text, activity.textFormat], JSON.stringify(entry)).toEqual([entry.text, entry.delivered]);
    }
  });
});
