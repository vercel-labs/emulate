import { afterEach, describe, expect, it, vi } from "vitest";
import { getMicrosoftStore, seedFromConfig, type MicrosoftSeedTeam } from "../index.js";
import { MAX_REQUEST_BODY_BYTES } from "../mail.js";
import { MAX_VALIDATION_RESPONSE_BYTES } from "../notifications.js";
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
  createMicrosoftTestApp,
  createPatchTargets,
  expectEmptyPatch,
  expectNullJsonBodyRejected,
  issueClientCredentialsToken,
  issueDelegatedTokens,
  issueUserToken,
  patchMessage,
  revokeAccessToken,
  seedBot,
  startRawServer,
  startReceiver,
} from "./test-helpers.js";

type TestApp = ReturnType<typeof createMicrosoftTestApp>["app"];
type MicrosoftStore = ReturnType<typeof getMicrosoftStore>;

interface GraphMessage {
  id: string;
  etag: string;
  replyToId: string | null;
  body: { contentType: string; content: string };
  lastEditedDateTime: string | null;
  from?: {
    application: { id: string; displayName: string; applicationIdentityType: string } | null;
    user: { id: string } | null;
  };
}

interface GraphCollection<T> {
  value: T[];
  "@odata.count"?: number;
  "@odata.nextLink"?: string;
}

interface GraphTeam {
  id: string;
  displayName: string;
}

const TENANT = "9188040d-6c67-4c5b-b112-36a304b66dad";
const GRAPH_SCOPE = "https://graph.microsoft.com/.default";
const BOT_SCOPE = "https://api.botframework.com/.default";
const ALICE = { email: "alice@contoso.com", name: "Alice" };
const BOB = { email: "bob@contoso.com", name: "Bob" };

const future = () => new Date(Date.now() + 3_600_000).toISOString();

const seedClient = (clientId: string) => ({
  client_id: clientId,
  client_secret: `${clientId}-secret`,
  name: clientId,
  redirect_uris: [REDIRECT_URI],
});

const delegatedToken = (app: TestApp, email: string, scope: string, clientId: string) =>
  issueUserToken(app, email, scope, clientId, `${clientId}-secret`);

async function clientToken(app: TestApp, clientId: string, scope = GRAPH_SCOPE) {
  const result = await issueClientCredentialsToken(app, clientId, `${clientId}-secret`, scope);
  expect(result.status).toBe(200);
  return result.access_token;
}

const teamSeed = (id: string, members: MicrosoftSeedTeam["members"], channels?: MicrosoftSeedTeam["channels"]) => ({
  id,
  display_name: id,
  members,
  channels,
});

type SeedChannel = NonNullable<MicrosoftSeedTeam["channels"]>[number];

const channelSeed = (id: string, displayName: string, extra: Partial<SeedChannel> = {}): SeedChannel => ({
  id,
  display_name: displayName,
  ...extra,
});

async function getJson<T>(app: TestApp, token: string, path: string) {
  return (await apiJson<T>(app, "GET", path, { token })).data;
}

const renewSubscription = (app: TestApp, token: string, id: string) =>
  api(app, "PATCH", `/v1.0/subscriptions/${id}`, { token, body: { expirationDateTime: future() } });

const startValidationReceiver = (host = "127.0.0.1") =>
  startReceiver((req) => {
    const validationToken = new URL(req.url, "http://127.0.0.1").searchParams.get("validationToken");
    return validationToken
      ? { status: 200, headers: { "Content-Type": "text/plain" }, body: validationToken }
      : { status: 202, body: "" };
  }, host);

function subscribe(app: TestApp, token: string, resource: string, notificationUrl: string, clientState?: string) {
  return apiJson<{ id?: string; clientState?: string; error?: { code: string; message: string } }>(
    app,
    "POST",
    "/v1.0/subscriptions",
    {
      token,
      body: {
        changeType: "created",
        notificationUrl,
        resource,
        expirationDateTime: future(),
        ...(clientState ? { clientState } : {}),
      },
    },
  );
}

async function refreshAccessToken(app: TestApp, refreshToken: string, clientId: string, clientSecret: string) {
  const res = await api(app, "POST", "/oauth2/v2.0/token", {
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
    }).toString(),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { access_token: string }).access_token;
}

async function status(app: TestApp, method: string, path: string, opts?: Parameters<typeof api>[3]) {
  return (await api(app, method, path, opts)).status;
}

function createMessage(app: TestApp, path: string, token: string, content: string) {
  return apiJson<GraphMessage>(app, "POST", path, { token, body: { body: { contentType: "text", content } } });
}

async function editMessage(app: TestApp, path: string, token: string, content: string) {
  return (await patchMessage(app, path, token, content)).status;
}

async function deleteMessage(app: TestApp, path: string, token: string) {
  return (await api(app, "POST", `${path}/softDelete`, { token })).status;
}

const memberBody = (oid: string, roles: string[] = []) => ({
  "@odata.type": "#microsoft.graph.aadUserConversationMember",
  roles,
  "user@odata.bind": `https://graph.microsoft.com/v1.0/users('${oid}')`,
});

const addMember = (app: TestApp, path: string, token: string, userId: string) =>
  api(app, "POST", path, { token, body: { userId } });

const userOid = (ms: MicrosoftStore, email: string) => ms.users.findOneBy("email", email)!.oid;

async function expectStatuses(
  app: TestApp,
  token: string,
  cases: Array<{ method: string; path: string; status: number; body?: unknown }>,
) {
  for (const entry of cases) {
    const opts = { token, ...(entry.body ? { body: entry.body } : {}) };
    expect(await status(app, entry.method, entry.path, opts), `${entry.method} ${entry.path}`).toBe(entry.status);
  }
}

async function expectResults(app: TestApp, cases: Array<[string, string, string, number]>) {
  for (const [token, method, path, expected] of cases) {
    expect(await status(app, method, path, { token }), `${method} ${path}`).toBe(expected);
  }
}

async function createTeam(app: TestApp, token: string, body: unknown) {
  const created = await api(app, "POST", "/v1.0/teams", { token, body });
  expect(created.status).toBe(202);
  const location = created.headers.get("location")!;
  expect(location.startsWith(BASE)).toBe(true);
  expect(location).toContain("/v1.0/teams(");
  const operation = await apiJson<{ status: string; targetResourceId: string }>(app, "GET", location, { token });
  expect(operation.status).toBe(200);
  expect(operation.data.status).toBe("succeeded");
  return operation.data.targetResourceId;
}

const patchTeamConfig = {
  users: [ALICE, BOB],
  teams: [{ id: DEFAULT_TEAM_ID, display_name: "Engineering", members: ["testuser@outlook.com", "alice@contoso.com"] }],
  oauth_clients: [seedClient("patch-app")],
};

afterEach(async () => {
  await closeActiveServers();
});

describe("Microsoft Teams emulation", () => {
  it("seeds the default Engineering team and General/Random channels", async () => {
    const { app } = createMicrosoftTestApp();
    const token = await issueUserToken(app, "testuser@outlook.com", "openid User.Read Team.ReadBasic.All");
    const teams = await apiJson<GraphCollection<GraphTeam>>(app, "GET", "/v1.0/me/joinedTeams", { token });
    expect(teams.status).toBe(200);
    expect(teams.data.value.map((team) => [team.id, team.displayName])).toEqual([[DEFAULT_TEAM_ID, "Engineering"]]);
    const channels = await apiJson<GraphCollection<{ displayName: string }>>(
      app,
      "GET",
      `/v1.0/teams/${DEFAULT_TEAM_ID}/channels`,
      { token },
    );
    expect(channels.status).toBe(200);
    expect(channels.data.value.map((channel) => channel.displayName)).toEqual(["General", "Random"]);
  });
  it("supports teams, channels, members, messages, replies, softDelete, and newest-first pagination", async () => {
    const { app } = createMicrosoftTestApp({ users: [ALICE, BOB] });
    const token = await issueUserToken(app, "alice@contoso.com", "Team.Create Channel.Create ChannelMessage.Send");
    const teamId = await createTeam(app, token, {
      displayName: "Platform",
      description: "Core platform",
      visibility: "private",
    });
    expect((await getJson<{ displayName: string }>(app, token, `/v1.0/teams/${teamId}`)).displayName).toBe("Platform");
    const users = await getJson<GraphCollection<{ id: string; mail: string }>>(app, token, "/v1.0/users");
    const bob = users.value.find((user) => user.mail === "bob@contoso.com")!.id;
    expect((await addMember(app, `/v1.0/teams/${teamId}/members`, token, bob)).status).toBe(201);
    const channel = await apiJson<{ id: string }>(app, "POST", `/v1.0/teams/${teamId}/channels`, {
      token,
      body: { displayName: "Alerts", description: "Prod alerts" },
    });
    expect(channel.status).toBe(201);
    const messages = `${channelPath(teamId, channel.data.id)}/messages`;
    for (const index of [1, 2, 3]) {
      expect((await createMessage(app, messages, token, `Message ${index}`)).status).toBe(201);
    }
    const page1 = await getJson<GraphCollection<GraphMessage>>(app, token, `${messages}?$top=2`);
    expect(page1.value.map((message) => message.body.content)).toEqual(["Message 3", "Message 2"]);
    expect(new URL(page1["@odata.nextLink"]!).searchParams.get("$skiptoken")).toBe("2");
    const page2 = await getJson<GraphCollection<GraphMessage>>(app, token, page1["@odata.nextLink"]!);
    expect(page2.value.map((message) => message.body.content)).toEqual(["Message 1"]);
    const oldestId = page2.value[0]!.id;
    const replies = `${messages}/${oldestId}/replies`;
    const reply = await apiJson<GraphMessage>(app, "POST", replies, {
      token,
      body: { body: { contentType: "html", content: "<b>Ack 1</b>" } },
    });
    expect(reply.status).toBe(201);
    expect(reply.data.replyToId).toBe(oldestId);
    expect((await createMessage(app, replies, token, "Ack 2")).status).toBe(201);
    const latestReplies = await getJson<GraphCollection<GraphMessage>>(app, token, `${replies}?$top=1`);
    expect(latestReplies.value.map((message) => message.body.content)).toEqual(["Ack 2"]);
    const patch = await api(app, "PATCH", `${messages}/${oldestId}`, {
      token,
      body: { body: { contentType: "text", content: "Message 1 (edited)" } },
    });
    expect(patch.status).toBe(204);
    const patched = await getJson<GraphMessage>(app, token, `${messages}/${oldestId}`);
    expect(patched.body.content).toBe("Message 1 (edited)");
    expect(patched.lastEditedDateTime).toBeTruthy();
    const afterEdit = await getJson<GraphCollection<GraphMessage>>(app, token, `${messages}?$top=1`);
    expect(afterEdit.value[0]!.body.content).toBe("Message 1 (edited)");
    expect(await deleteMessage(app, `${replies}/${reply.data.id}`, token)).toBe(204);
    expect(await deleteMessage(app, `${messages}/${oldestId}`, token)).toBe(204);
  });
  it("supports 1:1 and group chats and deduplicates oneOnOne chats", async () => {
    const { app, store } = createMicrosoftTestApp({ users: [ALICE, BOB] });
    const ms = getMicrosoftStore(store);
    const token = await issueUserToken(app, "alice@contoso.com", "Chat.ReadWrite");
    const payload = {
      chatType: "oneOnOne",
      members: [{ userId: userOid(ms, "alice@contoso.com") }, { userId: userOid(ms, "bob@contoso.com") }],
    };
    const first = await apiJson<{ id: string }>(app, "POST", "/v1.0/chats", { token, body: payload });
    const second = await apiJson<{ id: string }>(app, "POST", "/v1.0/chats", { token, body: payload });
    expect(first.data.id).toBe(second.data.id);
    const chatMessages = `${chatPath(first.data.id)}/messages`;
    const firstMessage = await createMessage(app, chatMessages, token, "Hey Bob");
    expect(firstMessage.status).toBe(201);
    expect((await createMessage(app, chatMessages, token, "Second ping")).status).toBe(201);
    const latest = await apiJson<GraphCollection<GraphMessage>>(app, "GET", `${chatMessages}?$top=1`, { token });
    expect(latest.data.value.map((message) => message.body.content)).toEqual(["Second ping"]);
    const patch = await api(app, "PATCH", `${chatMessages}/${firstMessage.data.id}`, {
      token,
      body: { body: { contentType: "text", content: "Hey Bob (edited)" } },
    });
    expect(patch.status).toBe(204);
    const edited = await apiJson<GraphCollection<GraphMessage>>(app, "GET", `${chatMessages}?$top=1`, { token });
    expect(edited.data.value.map((message) => message.body.content)).toEqual(["Hey Bob (edited)"]);
    const myChats = await apiJson<GraphCollection<{ id: string }>>(app, "GET", "/v1.0/me/chats", { token });
    expect(myChats.data.value.some((chat) => chat.id === first.data.id)).toBe(true);
  });
  it("scopes delegated chat listings and chat resources to chat membership", async () => {
    const { app, store } = createMicrosoftTestApp({
      strict_scopes: true,
      users: [ALICE, BOB],
      oauth_clients: [{ ...seedClient("chat-app"), app_roles: ["Chat.Read.All"] }],
      chats: [{ members: ["bob@contoso.com", "testuser@outlook.com"] }],
    });
    const ms = getMicrosoftStore(store);
    const alice = userOid(ms, "alice@contoso.com");
    const bob = userOid(ms, "bob@contoso.com");
    const seededChat = ms.chats.all()[0]!;
    const aliceToken = await delegatedToken(app, "alice@contoso.com", "Chat.ReadWrite Chat.Create", "chat-app");
    const appToken = await clientToken(app, "chat-app");
    const chatIds = async (token: string, path: string) =>
      (await getJson<GraphCollection<{ id: string }>>(app, token, path)).value.map((chat) => chat.id);
    const created = await apiJson<{ id: string }>(app, "POST", "/v1.0/chats", {
      token: aliceToken,
      body: { chatType: "oneOnOne", members: [{ userId: alice }, { userId: bob }] },
    });
    expect(created.status).toBe(201);
    expect(await status(app, "GET", "/v1.0/chats", { token: aliceToken })).toBe(200);
    expect(await chatIds(aliceToken, "/v1.0/chats")).toEqual([created.data.id]);
    expect(await status(app, "GET", `/v1.0/users/${bob}/chats`, { token: aliceToken })).toBe(403);
    expect(await chatIds(aliceToken, `/v1.0/users/${alice}/chats`)).toEqual([created.data.id]);
    const expectedIds = [created.data.id, seededChat.chat_id].sort();
    expect((await chatIds(appToken, "/v1.0/chats")).sort()).toEqual(expectedIds);
    expect((await chatIds(appToken, `/v1.0/users/${bob}/chats`)).sort()).toEqual(expectedIds);
    await expectResults(app, [
      [aliceToken, "GET", `${chatPath(created.data.id)}/messages`, 200],
      [aliceToken, "GET", `${chatPath(seededChat.chat_id)}/messages`, 403],
      [appToken, "GET", "/v1.0/me/chats", 403],
      ["not-issued", "GET", "/v1.0/chats", 401],
    ]);
  });
  it("validates subscriptions and delivers change notifications", async () => {
    const receiver = await startValidationReceiver();
    const { app } = createMicrosoftTestApp({ allowed_callback_hosts: ["127.0.0.1"] });
    const token = await issueUserToken(app, "testuser@outlook.com", "ChannelMessage.Read.All ChannelMessage.Send");
    const resource = `teams/${DEFAULT_TEAM_ID}/channels/${GENERAL_CHANNEL_ID}/messages`;
    expect((await subscribe(app, token, resource, "http://127.0.0.1:1/unreachable")).status).toBe(400);
    const sub = await subscribe(app, token, resource, `${receiver.url}/notify`, "secret-state");
    expect(sub.status).toBe(201);
    const messages = `${channelPath(DEFAULT_TEAM_ID, GENERAL_CHANNEL_ID)}/messages`;
    expect((await createMessage(app, messages, token, "Notify me")).status).toBe(201);
    await vi.waitFor(() => {
      expect(receiver.received.filter((request) => !request.url.includes("validationToken"))).toHaveLength(1);
    });
    const notifications = receiver.received.filter((request) => !request.url.includes("validationToken"));
    const payload = JSON.parse(notifications[0]!.body) as {
      value: Array<{
        subscriptionId: string;
        changeType: string;
        clientState: string | null;
        resource: string;
        resourceData: { "@odata.id": string };
      }>;
    };
    expect(payload.value[0]!.subscriptionId).toBe(sub.data.id);
    expect(payload.value[0]!.changeType).toBe("created");
    expect(payload.value[0]!.clientState).toBe("secret-state");
    expect(payload.value[0]!.resource).toContain("messages");
    const notified = await api(app, "GET", `/v1.0/${payload.value[0]!.resource}`, { token });
    expect(notified.status).toBe(200);
    expect(((await notified.json()) as GraphMessage).body.content).toBe("Notify me");
    expect((await api(app, "GET", `/v1.0/${payload.value[0]!.resourceData["@odata.id"]}`, { token })).status).toBe(200);
  });
  it.each(["delegated", "refreshed"] as const)("supports %s message edits", async (kind) => {
    const { app } = createMicrosoftTestApp(patchTeamConfig);
    const delegated = await issueDelegatedTokens(
      app,
      "alice@contoso.com",
      "ChannelMessage.Send Chat.ReadWrite",
      "patch-app",
      "patch-app-secret",
    );
    const token =
      kind === "delegated"
        ? delegated.access_token
        : await refreshAccessToken(app, delegated.refresh_token, "patch-app", "patch-app-secret");
    for (const target of await createPatchTargets(app, delegated.access_token)) {
      await expectEmptyPatch(await patchMessage(app, target.path, token, `Edited with ${kind} token`));
    }
  });
  it("lets application tokens update only the policyViolation property", async () => {
    const { app } = createMicrosoftTestApp(patchTeamConfig);
    const delegated = await issueDelegatedTokens(
      app,
      "alice@contoso.com",
      "ChannelMessage.Send Chat.ReadWrite",
      "patch-app",
      "patch-app-secret",
    );
    const appToken = await clientToken(app, "patch-app");
    for (const target of await createPatchTargets(app, delegated.access_token)) {
      const before = await apiJson<{ body: { content: string }; etag: string }>(app, "GET", target.path, {
        token: delegated.access_token,
      });
      const edited = await apiJson<{
        body: { content: string };
        policyViolation: Record<string, unknown> | null;
        etag: string;
      }>(app, "PATCH", target.path, { token: appToken, body: { policyViolation: { reason: "spam" } } });
      expect(edited.status).toBe(200);
      expect(edited.data.policyViolation).toEqual({ reason: "spam" });
      expect(edited.data.body.content).toBe(before.data.body.content);
      expect(edited.data.etag).not.toBe(before.data.etag);

      for (const body of [
        {},
        { body: { content: "Hijacked" } },
        { policyViolation: null, subject: "Hijacked" },
        { policyViolation: "spam" },
      ]) {
        const denied = await apiJson<{ error: { code: string } }>(app, "PATCH", target.path, { token: appToken, body });
        expect(denied.status, JSON.stringify(body)).toBe(403);
        expect(denied.data.error.code, JSON.stringify(body)).toBe("ErrorAccessDenied");
      }

      const delegatedPolicy = await apiJson<{ error: { code: string } }>(app, "PATCH", target.path, {
        token: delegated.access_token,
        body: { policyViolation: null },
      });
      expect(delegatedPolicy.status).toBe(403);
      expect(delegatedPolicy.data.error.code).toBe("ErrorAccessDenied");
      await expectEmptyPatch(
        await patchMessage(app, target.path, delegated.access_token, "Delegated edit after policy"),
      );
    }
  });
  it("revokes a delegated token across Teams endpoints", async () => {
    const { app } = createMicrosoftTestApp({
      strict_scopes: true,
      oauth_clients: [seedClient("principal-app")],
    });
    const delegated = await issueDelegatedTokens(
      app,
      "testuser@outlook.com",
      "Team.ReadBasic.All",
      "principal-app",
      "principal-app-secret",
    );
    expect((await api(app, "GET", "/v1.0/teams", { token: delegated.access_token })).status).toBe(200);
    expect((await revokeAccessToken(app, delegated.access_token)).status).toBe(200);
    expect((await api(app, "GET", "/v1.0/teams", { token: delegated.access_token })).status).toBe(401);
  });
  it("delivers change notifications without blocking committed writes", async () => {
    const completed: number[] = [];
    const slow = await startRawServer((res) => {
      setTimeout(() => {
        completed.push(Date.now());
        res.writeHead(202);
        res.end();
      }, 200);
    });
    const { app, store } = createMicrosoftTestApp({ allowed_callback_hosts: ["127.0.0.1"] });
    const ms = getMicrosoftStore(store);
    const token = await issueUserToken(app, "testuser@outlook.com", "ChannelMessage.Send ChannelMessage.Read.All");
    for (const suffix of ["sub1", "sub2"]) {
      ms.subscriptions.insert({
        subscription_id: `sub-async-${suffix}`,
        resource: `teams/${DEFAULT_TEAM_ID}/channels/${GENERAL_CHANNEL_ID}/messages`,
        change_type: "created",
        notification_url: `${slow.url}/${suffix}`,
        expiration_date_time: future(),
        tenant_id: TENANT,
      });
    }
    const messages = `${channelPath(DEFAULT_TEAM_ID, GENERAL_CHANNEL_ID)}/messages`;
    expect((await createMessage(app, messages, token, "Fast write")).status).toBe(201);
    expect(ms.deliveries.all()).toHaveLength(0);
    await vi.waitFor(() => {
      expect(ms.deliveries.all()).toHaveLength(2);
    });
    expect(completed).toHaveLength(2);
    expect(ms.deliveries.all().every((delivery) => delivery.success)).toBe(true);
  });
  it("enforces standard-channel, oneOnOne, seed-ID, expiry, and redirect rules", async () => {
    const { app, store } = createMicrosoftTestApp({
      allowed_callback_hosts: ["127.0.0.1"],
      users: [ALICE, BOB],
      teams: [
        teamSeed(
          "custom-team-id",
          [{ email: "testuser@outlook.com", roles: ["owner"] }, "alice@contoso.com", "bob@contoso.com"],
          [
            channelSeed("19:custom-general@thread.tacv2", "General", {
              incoming_webhooks: [{ id: "wh_custom", name: "Custom Hook" }],
            }),
            channelSeed("19:ephemeral@thread.tacv2", "Ephemeral", {
              incoming_webhooks: [{ id: "wh_ephemeral", name: "Temp Hook" }],
            }),
          ],
        ),
      ],
    });
    const ms = getMicrosoftStore(store);
    expect(ms.teams.findOneBy("team_id", "custom-team-id")).toBeDefined();
    expect(ms.channels.findOneBy("channel_id", "19:custom-general@thread.tacv2")).toBeDefined();
    const me = userOid(ms, "testuser@outlook.com");
    const bob = userOid(ms, "bob@contoso.com");
    const token = await issueUserToken(
      app,
      "testuser@outlook.com",
      "ChannelMember.ReadWrite.All Channel.Delete.All Chat.ReadWrite",
    );
    const general = channelPath("custom-team-id", "19:custom-general@thread.tacv2");
    expect((await api(app, "POST", `${general}/members`, { token, body: { userId: bob } })).status).toBe(400);
    const chat = await apiJson<{ id: string }>(app, "POST", "/v1.0/chats", {
      token,
      body: { chatType: "oneOnOne", members: [{ userId: me }, { userId: bob }] },
    });
    expect((await api(app, "POST", `${chatPath(chat.data.id)}/members`, { token, body: { userId: bob } })).status).toBe(
      400,
    );
    expect(
      (await api(app, "DELETE", channelPath("custom-team-id", "19:ephemeral@thread.tacv2"), { token })).status,
    ).toBe(204);
    const badExpiry = await api(app, "POST", "/v1.0/subscriptions", {
      token,
      body: {
        changeType: "created",
        notificationUrl: "http://127.0.0.1:9999/notify",
        resource: "teams/custom-team-id/channels/19:custom-general@thread.tacv2/messages",
        expirationDateTime: "2020-01-01T00:00:00.000Z",
      },
    });
    expect(badExpiry.status).toBe(400);
    const redirect = await startReceiver(() => ({
      status: 302,
      headers: { Location: "http://127.0.0.1:1/private" },
      body: "",
    }));
    const redirectSub = await subscribe(
      app,
      token,
      "teams/custom-team-id/channels/19:custom-general@thread.tacv2/messages",
      `${redirect.url}/redir`,
    );
    expect(redirectSub.status).toBe(400);
  });
  it("cascades channel deletion and removes channel-scoped records", async () => {
    const { app, store } = createMicrosoftTestApp({
      allowed_callback_hosts: ["127.0.0.1"],
      users: [ALICE, BOB],
      teams: [
        teamSeed(
          "cascade-team",
          [{ email: "testuser@outlook.com", roles: ["owner"] }, "alice@contoso.com", "bob@contoso.com"],
          [
            channelSeed("19:cascade-general@thread.tacv2", "General"),
            channelSeed("19:cascade-doomed@thread.tacv2", "Doomed", {
              membership_type: "private",
              incoming_webhooks: [{ id: "wh_doomed", name: "Doomed Hook" }],
            }),
            channelSeed("19:cascade-members@thread.tacv2", "Members", { membership_type: "private" }),
          ],
        ),
      ],
    });
    const ms = getMicrosoftStore(store);
    const bob = userOid(ms, "bob@contoso.com");
    const token = await issueUserToken(
      app,
      "testuser@outlook.com",
      "Channel.Delete.All ChannelMessage.Send ChannelMessage.Read ChannelMessage.ReadWrite ChannelMember.ReadWrite.All",
    );
    const doomedId = "19:cascade-doomed@thread.tacv2";
    const generalId = "19:cascade-general@thread.tacv2";
    const doomed = channelPath("cascade-team", doomedId);
    const message = await createMessage(app, `${doomed}/messages`, token, "Root");
    expect(message.status).toBe(201);
    const reply = await createMessage(app, `${doomed}/messages/${message.data.id}/replies`, token, "Reply");
    expect(reply.status).toBe(201);
    expect((await addMember(app, `${doomed}/members`, token, bob)).status).toBe(201);
    expect(
      (await addMember(app, `${channelPath("cascade-team", "19:cascade-members@thread.tacv2")}/members`, token, bob))
        .status,
    ).toBe(201);
    const receiver = await startValidationReceiver();
    const doomedSubscriptions = [
      `teams/cascade-team/channels/${doomedId}/messages`,
      `teams('cascade-team')/channels('${doomedId}')/messages`,
    ];
    for (const resource of [
      `teams/cascade-team/channels/${doomedId}/messages`,
      `teams/cascade-team/channels/${generalId}/messages`,
    ]) {
      expect((await subscribe(app, token, resource, `${receiver.url}/hook`)).status).toBe(201);
    }
    const duplicateForm = await subscribe(
      app,
      token,
      `teams('cascade-team')/channels('${doomedId}')/messages`,
      `${receiver.url}/hook`,
    );
    expect(duplicateForm.status).toBe(409);
    expect(duplicateForm.data.error?.code).toBe("Conflict");
    expect((await api(app, "DELETE", doomed, { token })).status).toBe(204);
    const messagePath = `${doomed}/messages/${message.data.id}`;
    const replyPath = `${messagePath}/replies/${reply.data.id}`;
    await expectStatuses(app, token, [
      { method: "GET", path: doomed, status: 404 },
      { method: "GET", path: `${doomed}/messages`, status: 404 },
      { method: "GET", path: messagePath, status: 404 },
      { method: "PATCH", path: messagePath, status: 404, body: { body: { content: "Edited" } } },
      { method: "POST", path: `${messagePath}/softDelete`, status: 404 },
      { method: "GET", path: `${messagePath}/replies`, status: 404 },
      { method: "POST", path: `${messagePath}/replies`, status: 404, body: { body: { content: "Another reply" } } },
      { method: "GET", path: replyPath, status: 404 },
      { method: "PATCH", path: replyPath, status: 404, body: { body: { content: "Edited reply" } } },
      { method: "POST", path: `${replyPath}/softDelete`, status: 404 },
      { method: "GET", path: `${doomed}/members`, status: 404 },
    ]);
    expect(ms.teamsMessages.findBy("channel_id", doomedId)).toHaveLength(0);
    expect(ms.channelMembers.findBy("channel_id", doomedId)).toHaveLength(0);
    expect(ms.incomingWebhooks.findOneBy("webhook_id", "wh_doomed")).toBeUndefined();
    expect(ms.channels.findOneBy("channel_id", doomedId)).toBeUndefined();
    const remaining = ms.subscriptions.all().map((subscription) => subscription.resource);
    expect(remaining).toContain(`teams/cascade-team/channels/${generalId}/messages`);
    for (const resource of doomedSubscriptions) {
      expect(remaining).not.toContain(resource);
    }
    const bobMember = ms.teamMembers.findBy("team_id", "cascade-team").find((member) => member.user_oid === bob)!;
    expect(
      (await api(app, "DELETE", `/v1.0/teams/cascade-team/members/${bobMember.member_id}`, { token })).status,
    ).toBe(204);
    expect(
      ms.channelMembers.findBy("user_oid", bob).filter((member) => member.team_id === "cascade-team"),
    ).toHaveLength(0);
  });
  it("creates teams with explicit members and preserves the acting-user fallback", async () => {
    const { app, store } = createMicrosoftTestApp({ users: [ALICE, BOB] });
    const ms = getMicrosoftStore(store);
    const alice = userOid(ms, "alice@contoso.com");
    const bob = userOid(ms, "bob@contoso.com");
    const testuser = userOid(ms, "testuser@outlook.com");
    const token = await issueUserToken(app, "bob@contoso.com", "Team.Create");
    const teamId = await createTeam(app, token, {
      displayName: "Explicit Team",
      members: [memberBody(alice, ["owner"]), { userId: bob, roles: [] }],
    });
    const membersPath = `/v1.0/teams/${teamId}/members`;
    expect(await status(app, "GET", membersPath, { token })).toBe(200);
    const members = await getJson<GraphCollection<{ userId: string; roles: string[] }>>(app, token, membersPath);
    expect(members.value).toHaveLength(2);
    expect(members.value.find((member) => member.userId === alice)?.roles).toEqual(["owner"]);
    expect(members.value.find((member) => member.userId === bob)?.roles).toEqual([]);
    expect(members.value.some((member) => member.userId === testuser)).toBe(false);
    expect(
      ms.channelMembers
        .findBy("team_id", teamId)
        .map((member) => member.user_oid)
        .sort(),
    ).toEqual([alice, bob].sort());
    const promotedId = await createTeam(app, token, {
      displayName: "Promoted Team",
      members: [{ userId: alice, roles: [] }],
    });
    const promoted = ms.teamMembers.findBy("team_id", promotedId);
    expect(promoted).toHaveLength(1);
    expect(promoted[0]!.user_oid).toBe(alice);
    expect(promoted[0]!.roles).toEqual(["owner"]);
    const fallbackId = await createTeam(app, token, { displayName: "Fallback Team" });
    const fallback = ms.teamMembers.findBy("team_id", fallbackId);
    expect(fallback).toHaveLength(1);
    expect(fallback[0]!.user_oid).toBe(bob);
    expect(fallback[0]!.roles).toEqual(["owner"]);
    const unknown = await api(app, "POST", "/v1.0/teams", {
      token,
      body: { displayName: "Ghost Team", members: [{ userId: "missing@contoso.com" }] },
    });
    expect(unknown.status).toBe(404);
    expect(ms.teams.all().some((team) => team.display_name === "Ghost Team")).toBe(false);
  });
  it("rejects oversized subscription validation responses", async () => {
    const { app } = createMicrosoftTestApp({ allowed_callback_hosts: ["127.0.0.1"] });
    const token = await issueUserToken(app, "testuser@outlook.com", "ChannelMessage.Read.All");
    const receiver = await startReceiver((req) => {
      const validationToken = new URL(req.url, "http://127.0.0.1").searchParams.get("validationToken");
      return {
        status: 200,
        headers: { "Content-Type": "text/plain" },
        body: validationToken ? validationToken.padEnd(MAX_VALIDATION_RESPONSE_BYTES + 1, "x") : "",
      };
    });
    const res = await subscribe(
      app,
      token,
      `teams/${DEFAULT_TEAM_ID}/channels/${GENERAL_CHANNEL_ID}/messages`,
      `${receiver.url}/hook`,
    );
    expect(res.status).toBe(400);
    expect(res.data.error?.code).toBe("ValidationError");
    expect(res.data.error?.message).toContain("exceeded");
  });
  it("blocks private, loopback, and metadata callbacks unless allowlisted", async () => {
    const { app } = createMicrosoftTestApp();
    const token = await issueUserToken(app, "testuser@outlook.com", "ChannelMessage.Read.All");
    const resource = `teams/${DEFAULT_TEAM_ID}/channels/${GENERAL_CHANNEL_ID}/messages`;
    for (const blocked of [
      "http://127.0.0.1:8080/internal",
      "http://localhost:3000/webhook",
      "http://10.0.0.5/internal",
      "http://172.16.0.1/internal",
      "http://192.168.1.1/internal",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]:8080/internal",
      "http://[::ffff:127.0.0.1]:8080/internal",
    ]) {
      expect((await subscribe(app, token, resource, blocked)).status, blocked).toBe(400);
    }
    const receiver = await startValidationReceiver();
    const scoped = createMicrosoftTestApp({ allowed_callback_hosts: [`127.0.0.1:${receiver.port}`] });
    const scopedToken = await issueUserToken(scoped.app, "testuser@outlook.com", "ChannelMessage.Read.All");
    expect((await subscribe(scoped.app, scopedToken, resource, "http://127.0.0.1:9999/other")).status).toBe(400);
    expect((await subscribe(scoped.app, scopedToken, resource, `${receiver.url}/hook`)).status).toBe(201);
    const ipv6Receiver = await startValidationReceiver("::1");
    const ipv6 = createMicrosoftTestApp({ allowed_callback_hosts: ["::1"] });
    const ipv6Token = await issueUserToken(ipv6.app, "testuser@outlook.com", "ChannelMessage.Read.All");
    expect((await subscribe(ipv6.app, ipv6Token, resource, `${ipv6Receiver.url}/hook`)).status).toBe(201);
    const ipv6Port = createMicrosoftTestApp({ allowed_callback_hosts: [`[::1]:${ipv6Receiver.port}`] });
    const ipv6PortToken = await issueUserToken(ipv6Port.app, "testuser@outlook.com", "ChannelMessage.Read.All");
    expect((await subscribe(ipv6Port.app, ipv6PortToken, resource, `${ipv6Receiver.url}/hook`)).status).toBe(201);
  });
  it("returns 4xx rather than 500 for null JSON bodies and encoded percent route parameters", async () => {
    const { app } = createMicrosoftTestApp();
    const token = await issueUserToken(app, "testuser@outlook.com", "Team.Create Chat.ReadWrite");
    await expectNullJsonBodyRejected(app, token, [
      { method: "POST", path: "/v1.0/teams" },
      { method: "PATCH", path: `/v1.0/teams/${DEFAULT_TEAM_ID}` },
      { method: "POST", path: "/v1.0/chats" },
    ]);
    expect((await api(app, "GET", "/v1.0/chats/%25", { token })).status).toBe(404);
  });
  it("enforces operation scopes for Teams create and poll under strict scopes", async () => {
    const { app } = createMicrosoftTestApp({ strict_scopes: true });
    const token = await issueUserToken(app, "testuser@outlook.com", "TeamSettings.ReadWrite.All");
    await createTeam(app, token, { displayName: "SettingsCreated" });
  });
  it("returns 204 No Content when updating teams and channels", async () => {
    const { app } = createMicrosoftTestApp();
    const token = await issueUserToken(
      app,
      "testuser@outlook.com",
      "TeamSettings.ReadWrite.All ChannelSettings.ReadWrite.All",
    );
    const cases = [
      {
        path: `/v1.0/teams/${DEFAULT_TEAM_ID}`,
        body: { displayName: "Platform", description: "Platform engineering" },
        expected: { displayName: "Platform", description: "Platform engineering" },
      },
      {
        path: channelPath(DEFAULT_TEAM_ID, GENERAL_CHANNEL_ID),
        body: { displayName: "Announcements", description: "Team announcements" },
        expected: { displayName: "Announcements", description: "Team announcements" },
      },
    ];
    for (const entry of cases) {
      const patch = await api(app, "PATCH", entry.path, { token, body: entry.body });
      expect(patch.status).toBe(204);
      expect(await patch.text()).toBe("");
      const fetched = await apiJson<{ displayName: string; description: string }>(app, "GET", entry.path, { token });
      expect(fetched.data.displayName).toBe(entry.expected.displayName);
      expect(fetched.data.description).toBe(entry.expected.description);
    }
  });
  it("caps oversized OData-keyed mail bodies with 413", async () => {
    const { app } = createMicrosoftTestApp({ oauth_clients: [seedClient("mail-app")] });
    const token = await delegatedToken(app, "testuser@outlook.com", "Mail.ReadWrite", "mail-app");
    const post = (path: string, body: unknown) => api(app, "POST", path, { token, body });
    expect(
      (await post("/v1.0/users('testuser@outlook.com')/messages", "x".repeat(MAX_REQUEST_BODY_BYTES + 1))).status,
    ).toBe(413);
    expect((await post("/v1.0/users('nobody@contoso.com')/messages", { subject: "x" })).status).toBe(404);
  });
  it("scopes subscription ownership to the creating caller", async () => {
    const receiver = await startValidationReceiver();
    const { app, store } = createMicrosoftTestApp({
      allowed_callback_hosts: ["127.0.0.1"],
      users: [ALICE, BOB],
      oauth_clients: [seedClient("client-a"), seedClient("client-b")],
      chats: [{ members: ["testuser@outlook.com", "bob@contoso.com"] }],
    });
    const chatId = getMicrosoftStore(store).chats.all()[0]!.chat_id;
    const tokenA = await delegatedToken(app, "testuser@outlook.com", "Chat.ReadWrite", "client-a");
    const tokenB = await delegatedToken(app, "alice@contoso.com", "Chat.ReadWrite", "client-b");
    type SubscriptionList = GraphCollection<{ id: string; clientState?: string }>;
    const subscriptions = (token: string) => apiJson<SubscriptionList>(app, "GET", "/v1.0/subscriptions", { token });
    const created = await subscribe(
      app,
      tokenA,
      `chats/${chatId}/messages`,
      `${receiver.url}/notify`,
      "client-a-state",
    );
    expect(created.status).toBe(201);
    const subscriptionId = created.data.id!;
    const listB = await subscriptions(tokenB);
    expect(listB.status).toBe(200);
    expect(listB.data.value).toHaveLength(0);
    expect(JSON.stringify(listB.data)).not.toContain("client-a-state");
    expect(JSON.stringify(listB.data)).not.toContain(receiver.url);
    expect((await renewSubscription(app, tokenB, subscriptionId)).status).toBe(403);
    expect((await api(app, "DELETE", `/v1.0/subscriptions/${subscriptionId}`, { token: tokenB })).status).toBe(403);
    const listA = await subscriptions(tokenA);
    expect(listA.data.value.map((subscription) => subscription.id)).toEqual([subscriptionId]);
    expect(listA.data.value[0]!.clientState).toBe("client-a-state");
    expect((await renewSubscription(app, tokenA, subscriptionId)).status).toBe(200);
    expect((await api(app, "DELETE", `/v1.0/subscriptions/${subscriptionId}`, { token: tokenA })).status).toBe(204);
  });
  it("enforces channel membership for delegated users", async () => {
    const { app } = createMicrosoftTestApp({
      users: [ALICE, BOB],
      teams: [
        teamSeed(
          "team-sec",
          [{ email: "alice@contoso.com", roles: ["owner"] }],
          [
            channelSeed("19:sec-public@thread.tacv2", "Public", { membership_type: "standard" }),
            channelSeed("19:sec-private@thread.tacv2", "Private", { membership_type: "private" }),
          ],
        ),
      ],
      oauth_clients: [seedClient("alice-app"), seedClient("bob-app"), seedClient("sec-app")],
    });
    const aliceToken = await delegatedToken(
      app,
      "alice@contoso.com",
      "ChannelMessage.Send ChannelMessage.Read.All",
      "alice-app",
    );
    const bobToken = await delegatedToken(
      app,
      "bob@contoso.com",
      "ChannelMessage.Send ChannelMessage.Read.All",
      "bob-app",
    );
    const appToken = await clientToken(app, "sec-app");
    for (const channelId of ["19:sec-public@thread.tacv2", "19:sec-private@thread.tacv2"]) {
      const base = channelPath("team-sec", channelId);
      const root = await createMessage(app, `${base}/messages`, aliceToken, "Member root");
      expect(root.status).toBe(201);
      expect((await createMessage(app, `${base}/messages`, bobToken, "Intruder")).status).toBe(403);
      expect(
        (await createMessage(app, `${base}/messages/${root.data.id}/replies`, bobToken, "Intruder reply")).status,
      ).toBe(403);
      await expectResults(app, [
        [bobToken, "GET", `${base}/messages`, 403],
        [aliceToken, "GET", `${base}/messages`, 200],
      ]);
      const appRoot = await apiJson<{ error: { code: string } }>(app, "POST", `${base}/messages`, {
        token: appToken,
        body: { body: { contentType: "text", content: "Application root" } },
      });
      expect(appRoot.status).toBe(403);
      expect(appRoot.data.error.code).toBe("ErrorAccessDenied");
    }
  });
  it("restricts message edits to the author", async () => {
    const { app, store } = createMicrosoftTestApp({
      users: [ALICE, BOB],
      teams: [teamSeed("team-shared", ["testuser@outlook.com", "alice@contoso.com"])],
      oauth_clients: [seedClient("shared-app")],
      chats: [{ members: ["testuser@outlook.com", "alice@contoso.com"] }],
    });
    const ms = getMicrosoftStore(store);
    const channelId = ms.channels.findBy("team_id", "team-shared")[0]!.channel_id;
    const chatId = ms.chats.all()[0]!.chat_id;
    const scopes = "Chat.ReadWrite ChannelMessage.Send ChannelMessage.ReadWrite";
    const authorToken = await delegatedToken(app, "testuser@outlook.com", scopes, "shared-app");
    const participantToken = await delegatedToken(app, "alice@contoso.com", scopes, "shared-app");
    const appToken = await clientToken(app, "shared-app");
    const chatBase = chatPath(chatId);
    const chatMessage = await createMessage(app, `${chatBase}/messages`, authorToken, "Author message");
    expect(chatMessage.status).toBe(201);
    const chatMessagePath = `${chatBase}/messages/${chatMessage.data.id}`;
    expect(await editMessage(app, chatMessagePath, participantToken, "Hijacked")).toBe(403);
    expect(await deleteMessage(app, chatMessagePath, participantToken)).toBe(403);
    expect((await getJson<GraphMessage>(app, authorToken, chatMessagePath)).body.content).toBe("Author message");
    expect(await editMessage(app, chatMessagePath, authorToken, "Author edit")).toBe(204);
    const afterAuthorEdit = await getJson<GraphMessage>(app, authorToken, chatMessagePath);
    expect(await editMessage(app, chatMessagePath, appToken, "Application edit")).toBe(403);
    const policyEdit = await apiJson<{ policyViolation: Record<string, unknown> | null }>(
      app,
      "PATCH",
      chatMessagePath,
      { token: appToken, body: { policyViolation: null } },
    );
    expect(policyEdit.status).toBe(200);
    const afterPolicyEdit = await getJson<GraphMessage>(app, authorToken, chatMessagePath);
    expect(afterPolicyEdit.body.content).toBe("Author edit");
    expect(afterPolicyEdit.etag).not.toBe(afterAuthorEdit.etag);
    expect(await deleteMessage(app, chatMessagePath, authorToken)).toBe(204);
    const channelBase = channelPath("team-shared", channelId);
    const channelMessage = await createMessage(app, `${channelBase}/messages`, authorToken, "Channel author");
    expect(channelMessage.status).toBe(201);
    const channelMessagePath = `${channelBase}/messages/${channelMessage.data.id}`;
    const reply = await createMessage(app, `${channelMessagePath}/replies`, authorToken, "Author reply");
    expect(reply.status).toBe(201);
    const replyPath = `${channelMessagePath}/replies/${reply.data.id}`;
    expect(await editMessage(app, channelMessagePath, participantToken, "Hijacked")).toBe(403);
    expect(await deleteMessage(app, channelMessagePath, participantToken)).toBe(403);
    expect(await editMessage(app, replyPath, participantToken, "Hijacked reply")).toBe(403);
    expect(await deleteMessage(app, replyPath, participantToken)).toBe(403);
    expect((await getJson<GraphMessage>(app, authorToken, channelMessagePath)).body.content).toBe("Channel author");
    expect(await editMessage(app, channelMessagePath, authorToken, "Author channel edit")).toBe(204);
    expect(await editMessage(app, replyPath, authorToken, "Author reply edit")).toBe(204);
  });
  it("restricts delegated subscriptions to resources the caller can access", async () => {
    const receiver = await startValidationReceiver();
    const { app, store } = createMicrosoftTestApp({
      allowed_callback_hosts: ["127.0.0.1"],
      users: [ALICE, BOB],
      oauth_clients: [seedClient("caller-app"), seedClient("app-client")],
      chats: [
        { members: ["testuser@outlook.com", "bob@contoso.com"] },
        { members: ["alice@contoso.com", "bob@contoso.com"] },
      ],
      teams: [
        teamSeed(
          "team-other",
          ["alice@contoso.com"],
          [channelSeed("19:other-private@thread.tacv2", "Private", { membership_type: "private" })],
        ),
      ],
    });
    const ms = getMicrosoftStore(store);
    const me = userOid(ms, "testuser@outlook.com");
    const ownChat = ms.chats
      .all()
      .find((chat) => ms.chatMembers.findBy("chat_id", chat.chat_id).some((member) => member.user_oid === me))!;
    const foreignChat = ms.chats
      .all()
      .find((chat) => !ms.chatMembers.findBy("chat_id", chat.chat_id).some((member) => member.user_oid === me))!;
    const token = await delegatedToken(
      app,
      "testuser@outlook.com",
      "Chat.ReadWrite ChannelMessage.Read.All",
      "caller-app",
    );
    for (const resource of [
      "chats/getAllMessages",
      "teams/getAllMessages",
      `chats/${foreignChat.chat_id}/messages`,
      "teams/team-other/channels/19:other-private@thread.tacv2/messages",
    ]) {
      expect((await subscribe(app, token, resource, `${receiver.url}/notify`)).status, resource).toBe(403);
    }
    expect(receiver.received).toHaveLength(0);
    expect((await subscribe(app, token, `chats/${ownChat.chat_id}/messages`, `${receiver.url}/notify`)).status).toBe(
      201,
    );
    expect(receiver.received).toHaveLength(1);
    const appToken = await clientToken(app, "app-client");
    expect((await subscribe(app, appToken, "chats/getAllMessages", `${receiver.url}/notify`)).status).toBe(201);
    expect(receiver.received.length).toBeGreaterThanOrEqual(2);
  });
  it("does not treat replies as root messages", async () => {
    const { app } = createMicrosoftTestApp();
    const token = await issueUserToken(app, "testuser@outlook.com", "ChannelMessage.Send ChannelMessage.ReadWrite");
    const messages = `${channelPath(DEFAULT_TEAM_ID, GENERAL_CHANNEL_ID)}/messages`;
    const root = await createMessage(app, messages, token, "Root message");
    expect(root.status).toBe(201);
    const reply = await createMessage(app, `${messages}/${root.data.id}/replies`, token, "Reply message");
    expect(reply.status).toBe(201);
    const replyPath = `${messages}/${reply.data.id}`;
    await expectStatuses(app, token, [
      { method: "GET", path: replyPath, status: 404 },
      { method: "PATCH", path: replyPath, status: 404, body: { body: { content: "Edited reply" } } },
      { method: "POST", path: `${replyPath}/softDelete`, status: 404 },
      { method: "POST", path: `${replyPath}/replies`, status: 404, body: { body: { content: "Nested reply" } } },
      { method: "GET", path: `${messages}/${root.data.id}`, status: 200 },
      { method: "GET", path: `${messages}/${root.data.id}/replies/${reply.data.id}`, status: 200 },
    ]);
  });
  it("orders channel messages by the last modification of their reply chain", async () => {
    const { app } = createMicrosoftTestApp();
    const token = await issueUserToken(app, "testuser@outlook.com", "ChannelMessage.Send ChannelMessage.ReadWrite");
    const messages = `${channelPath(DEFAULT_TEAM_ID, GENERAL_CHANNEL_ID)}/messages`;
    const rootContents = async () =>
      (await getJson<GraphCollection<GraphMessage>>(app, token, messages)).value.map((message) => message.body.content);
    const snapshot = (id: string) =>
      apiJson<{ lastModifiedDateTime: string; etag: string }>(app, "GET", `${messages}/${id}`, { token });

    const root1 = await createMessage(app, messages, token, "Root one");
    expect(root1.status).toBe(201);
    const root2 = await createMessage(app, messages, token, "Root two");
    expect(root2.status).toBe(201);
    expect(await rootContents()).toEqual(["Root two", "Root one"]);

    const root1Before = (await snapshot(root1.data.id)).data;
    const root1Reply = await createMessage(app, `${messages}/${root1.data.id}/replies`, token, "Reply to one");
    expect(root1Reply.status).toBe(201);
    expect(await rootContents()).toEqual(["Root one", "Root two"]);
    const root1After = (await snapshot(root1.data.id)).data;
    expect(root1After.lastModifiedDateTime).toBe(root1Before.lastModifiedDateTime);
    expect(root1After.etag).toBe(root1Before.etag);

    const root2Reply = await createMessage(app, `${messages}/${root2.data.id}/replies`, token, "Reply to two");
    expect(root2Reply.status).toBe(201);
    expect(await rootContents()).toEqual(["Root two", "Root one"]);

    const edited = await editMessage(
      app,
      `${messages}/${root1.data.id}/replies/${root1Reply.data.id}`,
      token,
      "Reply to one, edited",
    );
    expect(edited).toBe(204);
    expect(await rootContents()).toEqual(["Root one", "Root two"]);

    expect(await deleteMessage(app, `${messages}/${root2.data.id}/replies/${root2Reply.data.id}`, token)).toBe(204);
    expect(await rootContents()).toEqual(["Root two", "Root one"]);
  });
  it("keeps the default General channel immutable but allows deleting a custom General channel", async () => {
    const { app } = createMicrosoftTestApp();
    const token = await issueUserToken(
      app,
      "testuser@outlook.com",
      "ChannelSettings.ReadWrite.All Channel.Delete.All Channel.Create",
    );
    const general = channelPath(DEFAULT_TEAM_ID, GENERAL_CHANNEL_ID);
    const renamed = await api(app, "PATCH", general, { token, body: { displayName: "Announcements" } });
    expect(renamed.status).toBe(204);
    const afterRename = await apiJson<{ displayName: string }>(app, "GET", general, { token });
    expect(afterRename.data.displayName).toBe("Announcements");
    expect(await status(app, "DELETE", general, { token })).toBe(400);
    const custom = await apiJson<{ id: string }>(app, "POST", `/v1.0/teams/${DEFAULT_TEAM_ID}/channels`, {
      token,
      body: { displayName: "General", description: "Custom channel named General" },
    });
    expect(custom.status).toBe(201);
    expect(await status(app, "DELETE", channelPath(DEFAULT_TEAM_ID, custom.data.id), { token })).toBe(204);
  });
  it("requires team and channel owner roles for membership management", async () => {
    const { app, store } = createMicrosoftTestApp({
      strict_scopes: true,
      users: [ALICE, BOB],
      oauth_clients: [seedClient("enroll-app")],
      teams: [
        {
          ...teamSeed("enroll-team", [{ email: "testuser@outlook.com", roles: ["owner"] }, "alice@contoso.com"]),
          visibility: "private",
        },
      ],
    });
    const ms = getMicrosoftStore(store);
    const alice = userOid(ms, "alice@contoso.com");
    const bob = userOid(ms, "bob@contoso.com");
    const scopes = "TeamMember.ReadWrite.All TeamSettings.ReadWrite.All ChannelMessage.Read.All ChannelMessage.Send";
    const ownerToken = await delegatedToken(app, "testuser@outlook.com", scopes, "enroll-app");
    const memberToken = await delegatedToken(app, "alice@contoso.com", scopes, "enroll-app");
    const outsiderToken = await delegatedToken(app, "bob@contoso.com", scopes, "enroll-app");
    const teamMembers = () => ms.teamMembers.findBy("team_id", "enroll-team");
    const general = channelPath("enroll-team", ms.channels.findBy("team_id", "enroll-team")[0]!.channel_id);
    const root = await createMessage(app, `${general}/messages`, ownerToken, "Owner root");
    expect(root.status).toBe(201);
    const membersBefore = JSON.stringify(teamMembers());
    const aliceMember = teamMembers().find((entry) => entry.user_oid === alice)!;
    expect(teamMembers().some((entry) => entry.user_oid === bob)).toBe(false);
    for (const attempt of [
      { token: outsiderToken, userId: bob, label: "nonmember" },
      { token: memberToken, userId: alice, label: "non-owner member" },
    ]) {
      for (const roles of [[], ["owner"]]) {
        const res = await api(app, "POST", "/v1.0/teams/enroll-team/members", {
          token: attempt.token,
          body: { userId: attempt.userId, roles },
        });
        expect(res.status, `${attempt.label} ${roles.join(",")}`).toBe(403);
      }
      expect(
        (await api(app, "DELETE", `/v1.0/teams/enroll-team/members/${aliceMember.member_id}`, { token: attempt.token }))
          .status,
        attempt.label,
      ).toBe(403);
    }
    expect(JSON.stringify(teamMembers())).toBe(membersBefore);
    await expectResults(app, [
      [outsiderToken, "GET", `${general}/messages`, 403],
      [memberToken, "GET", `${general}/messages`, 200],
      [memberToken, "PATCH", "/v1.0/teams/enroll-team", 403],
    ]);
    const enrolled = await api(app, "POST", "/v1.0/teams/enroll-team/members", {
      token: ownerToken,
      body: { userId: bob, roles: [] },
    });
    expect(enrolled.status).toBe(201);
    const bobMember = teamMembers().find((entry) => entry.user_oid === bob)!;
    expect(bobMember).toBeDefined();
    expect(
      (await api(app, "DELETE", `/v1.0/teams/enroll-team/members/${bobMember.member_id}`, { token: ownerToken }))
        .status,
    ).toBe(204);
    expect(
      (await api(app, "PATCH", "/v1.0/teams/enroll-team", { token: ownerToken, body: { displayName: "Renamed" } }))
        .status,
    ).toBe(204);
  });
  it("requires resource-specific scopes for subscriptions and delivers reply notifications", async () => {
    const receiver = await startValidationReceiver();
    const { app, store } = createMicrosoftTestApp({
      strict_scopes: true,
      allowed_callback_hosts: ["127.0.0.1"],
      users: [ALICE, BOB],
      oauth_clients: [seedClient("mix-app")],
      chats: [{ members: ["bob@contoso.com", "testuser@outlook.com"] }],
      teams: [
        teamSeed(
          "scope-team",
          [{ email: "testuser@outlook.com", roles: ["owner"] }, "alice@contoso.com"],
          [channelSeed("19:scope@thread.tacv2", "Scope")],
        ),
      ],
    });
    const chatId = getMicrosoftStore(store).chats.all()[0]!.chat_id;
    const channelId = "19:scope@thread.tacv2";
    const base = channelPath("scope-team", channelId);
    const channelMessages = `teams/scope-team/channels/${channelId}/messages`;
    const channelReader = await delegatedToken(
      app,
      "testuser@outlook.com",
      "ChannelMessage.Read.All ChannelMessage.Send",
      "mix-app",
    );
    const root = await createMessage(app, `${base}/messages`, channelReader, "Scope root");
    expect(root.status).toBe(201);
    const chatOnly = await delegatedToken(app, "alice@contoso.com", "Chat.Read", "mix-app");
    const channelDenied = await subscribe(app, chatOnly, channelMessages, `${receiver.url}/notify`);
    expect(channelDenied.status).toBe(403);
    expect(channelDenied.data.error?.code).toBe("Authorization_RequestDenied");
    const repliesDenied = await subscribe(
      app,
      chatOnly,
      `${channelMessages}/${root.data.id}/replies`,
      `${receiver.url}/notify`,
    );
    expect(repliesDenied.status).toBe(400);
    expect(repliesDenied.data.error?.code).toBe("InvalidRequest");
    const channelOnly = await delegatedToken(app, "bob@contoso.com", "ChannelMessage.Read.All", "mix-app");
    const chatDenied = await subscribe(app, channelOnly, `chats/${chatId}/messages`, `${receiver.url}/notify`);
    expect(chatDenied.status).toBe(403);
    expect(chatDenied.data.error?.code).toBe("Authorization_RequestDenied");
    expect(receiver.received).toHaveLength(0);
    const subscribed = await subscribe(app, channelReader, channelMessages, `${receiver.url}/notify`);
    expect(subscribed.status).toBe(201);
    expect(receiver.received).toHaveLength(1);
    const reply = await createMessage(app, `${base}/messages/${root.data.id}/replies`, channelReader, "Reply to root");
    expect(reply.status).toBe(201);
    await vi.waitFor(() => {
      expect(receiver.received.filter((request) => !request.url.includes("validationToken"))).toHaveLength(1);
    });
    const notification = receiver.received.find((request) => !request.url.includes("validationToken"))!;
    const payload = JSON.parse(notification.body) as { value: Array<{ resourceData: { "@odata.id": string } }> };
    expect(payload.value[0]!.resourceData["@odata.id"]).toContain(`/replies('${reply.data.id}')`);
  });
  it("enforces subscription duplicates, encryption details, and user chat feeds", async () => {
    const receiver = await startValidationReceiver();
    const { app, store } = createMicrosoftTestApp({
      allowed_callback_hosts: ["127.0.0.1"],
      users: [ALICE, BOB],
      oauth_clients: [
        seedClient("sub-app"),
        { ...seedClient("chat-sub-app"), app_roles: ["Chat.Read.All"] },
        { ...seedClient("mail-sub-app"), app_roles: ["Mail.Read"] },
      ],
      chats: [{ members: ["testuser@outlook.com", "alice@contoso.com"] }],
    });
    const ms = getMicrosoftStore(store);
    const me = ms.users.findOneBy("email", "testuser@outlook.com")!;
    const alice = ms.users.findOneBy("email", "alice@contoso.com")!;
    const chatId = ms.chats.all()[0]!.chat_id;
    const notificationUrl = `${receiver.url}/notify`;
    const delegated = await delegatedToken(app, "testuser@outlook.com", "Chat.ReadWrite", "sub-app");
    const appToken = await clientToken(app, "sub-app");

    const created = await subscribe(app, delegated, `chats/${chatId}/messages`, notificationUrl);
    expect(created.status).toBe(201);
    const duplicate = await subscribe(app, delegated, `chats/${chatId}/messages`, notificationUrl);
    expect(duplicate.status).toBe(409);
    expect(duplicate.data.error?.code).toBe("Conflict");
    expect(duplicate.data.error?.message).toContain(created.data.id!);

    const encryptedWithoutCerts = await apiJson<{ error?: { code: string } }>(app, "POST", "/v1.0/subscriptions", {
      token: delegated,
      body: {
        changeType: "created",
        notificationUrl,
        resource: "chats/getAllMessages",
        expirationDateTime: future(),
        includeResourceData: true,
      },
    });
    expect(encryptedWithoutCerts.status).toBe(400);
    expect(encryptedWithoutCerts.data.error?.code).toBe("InvalidRequest");

    expect((await subscribe(app, delegated, `users/${me.oid}/chats/getAllMessages`, notificationUrl)).status).toBe(201);
    expect((await subscribe(app, delegated, `users/${alice.oid}/chats/getAllMessages`, notificationUrl)).status).toBe(
      403,
    );
    expect((await subscribe(app, appToken, `users/${alice.oid}/chats/getAllMessages`, notificationUrl)).status).toBe(
      201,
    );
    const chatRoleToken = await clientToken(app, "chat-sub-app");
    expect((await subscribe(app, chatRoleToken, "chats/getAllMessages", notificationUrl)).status).toBe(201);
    const mailRoleToken = await clientToken(app, "mail-sub-app");
    const wrongRole = await subscribe(app, mailRoleToken, "chats/getAllMessages", notificationUrl);
    expect(wrongRole.status).toBe(403);
    expect(wrongRole.data.error?.code).toBe("Authorization_RequestDenied");
    const unsupported = await subscribe(app, appToken, "teams/team-1/channels/getAllMessages", notificationUrl);
    expect(unsupported.status).toBe(400);
    expect(unsupported.data.error?.code).toBe("InvalidRequest");
  });
  it.each([true, false])("keeps Bot Framework tokens out of private chats when strict_scopes is %s", async (strict) => {
    const { app, store } = createMicrosoftTestApp({
      strict_scopes: strict,
      users: [ALICE],
      oauth_clients: [{ ...seedClient("shared-audience-app"), app_roles: ["Chat.ReadWrite.All"] }],
      chats: [{ members: ["testuser@outlook.com", "alice@contoso.com"] }],
    });
    const ms = getMicrosoftStore(store);
    seedBot(store, "shared-audience-app", "shared-audience-bot-secret", "Shared Audience Bot");
    const graphToken = await clientToken(app, "shared-audience-app");
    const botToken = await issueClientCredentialsToken(
      app,
      "shared-audience-app",
      "shared-audience-bot-secret",
      BOT_SCOPE,
    );
    expect(botToken.status).toBe(200);

    const messagesPath = `${chatPath(ms.chats.all()[0]!.chat_id)}/messages`;
    const authorToken = await delegatedToken(app, "testuser@outlook.com", "Chat.ReadWrite", "shared-audience-app");
    const created = await createMessage(app, messagesPath, authorToken, "Private chat message");
    expect(created.status).toBe(201);
    const messagePath = `${messagesPath}/${created.data.id}`;

    for (const path of ["/v1.0/chats", messagesPath]) {
      expect(await status(app, "GET", path, { token: botToken.access_token }), path).toBe(403);
      expect(await status(app, "GET", path, { token: graphToken }), path).toBe(200);
    }
    expect(await editMessage(app, messagePath, botToken.access_token, "Bot edit")).toBe(403);
    const policyEdit = await apiJson<{ policyViolation: Record<string, unknown> | null }>(app, "PATCH", messagePath, {
      token: graphToken,
      body: { policyViolation: { reason: "spam" } },
    });
    expect(policyEdit.status).toBe(200);
    expect(policyEdit.data.policyViolation).toEqual({ reason: "spam" });
  });
  it("fails closed on unsupported and delegated team-wide subscription resources", async () => {
    const receiver = await startValidationReceiver();
    const { app } = createMicrosoftTestApp({
      strict_scopes: true,
      allowed_callback_hosts: ["127.0.0.1"],
      users: [ALICE],
      oauth_clients: [{ ...seedClient("feed-app"), app_roles: ["ChannelMessage.Read.All"] }],
      teams: [
        teamSeed(
          "feed-team",
          [{ email: "testuser@outlook.com", roles: ["owner"] }, "alice@contoso.com"],
          [channelSeed("19:feed@thread.tacv2", "Feed")],
        ),
      ],
    });
    const notificationUrl = `${receiver.url}/notify`;
    const teamWide = (token: string) =>
      subscribe(app, token, "teams/feed-team/channels/getAllMessages", notificationUrl);
    const chatOnly = await delegatedToken(app, "testuser@outlook.com", "Chat.Read", "feed-app");
    const chatScopeDenied = await teamWide(chatOnly);
    expect(chatScopeDenied.status).toBe(400);
    expect(chatScopeDenied.data.error?.code).toBe("InvalidRequest");
    const channelReader = await delegatedToken(
      app,
      "testuser@outlook.com",
      "Chat.Read ChannelMessage.Read.All",
      "feed-app",
    );
    const delegatedDenied = await subscribe(app, channelReader, "teams/getAllMessages", notificationUrl);
    expect(delegatedDenied.status).toBe(403);
    expect(delegatedDenied.data.error?.code).toBe("ErrorAccessDenied");
    const unsupported = await subscribe(app, chatOnly, "users/me/unknown", notificationUrl);
    expect(unsupported.status).toBe(400);
    expect(unsupported.data.error?.code).toBe("InvalidRequest");
    expect(receiver.received).toHaveLength(0);

    const appToken = await clientToken(app, "feed-app");
    expect((await subscribe(app, appToken, "teams/getAllMessages", notificationUrl)).status).toBe(201);
    const authorToken = await delegatedToken(
      app,
      "testuser@outlook.com",
      "ChannelMessage.Send ChannelMessage.Read.All",
      "feed-app",
    );
    const messages = `${channelPath("feed-team", "19:feed@thread.tacv2")}/messages`;
    expect((await createMessage(app, messages, authorToken, "Feed message")).status).toBe(201);
    await vi.waitFor(() => {
      expect(receiver.received.filter((request) => !request.url.includes("validationToken"))).toHaveLength(1);
    });
  });
  it("denies ChannelMessage.Send callers on channel message reads under strict scopes", async () => {
    const { app, store } = createMicrosoftTestApp({
      strict_scopes: true,
      users: [ALICE, BOB],
      teams: [{ id: "read-team", display_name: "Read", members: ["alice@contoso.com", "bob@contoso.com"] }],
    });
    const ms = getMicrosoftStore(store);
    const base = channelPath("read-team", ms.channels.findBy("team_id", "read-team")[0]!.channel_id);
    const writer = await issueUserToken(app, "alice@contoso.com", "ChannelMessage.Send");
    const reader = await issueUserToken(app, "alice@contoso.com", "ChannelMessage.Read.All");
    const sender = await issueUserToken(app, "bob@contoso.com", "ChannelMessage.Send");
    const root = await createMessage(app, `${base}/messages`, writer, "Read root");
    expect(root.status).toBe(201);
    const reply = await createMessage(app, `${base}/messages/${root.data.id}/replies`, writer, "Read reply");
    expect(reply.status).toBe(201);
    for (const path of [
      `${base}/messages`,
      `${base}/messages/${root.data.id}`,
      `${base}/messages/${root.data.id}/replies`,
      `${base}/messages/${root.data.id}/replies/${reply.data.id}`,
    ]) {
      const denied = await apiJson<{ error: { code: string } }>(app, "GET", path, { token: sender });
      expect(denied.status, path).toBe(403);
      expect(denied.data.error.code, path).toBe("Authorization_RequestDenied");
      expect((await api(app, "GET", path, { token: reader })).status, path).toBe(200);
    }
  });
  it("honors explicit private channel members and the creator fallback", async () => {
    const { app, store } = createMicrosoftTestApp({
      users: [ALICE, BOB],
      teams: [teamSeed("owner-team", ["testuser@outlook.com", "alice@contoso.com", "bob@contoso.com"])],
    });
    const ms = getMicrosoftStore(store);
    const alice = userOid(ms, "alice@contoso.com");
    const bob = userOid(ms, "bob@contoso.com");
    const creator = await issueUserToken(
      app,
      "testuser@outlook.com",
      "Channel.Create ChannelMessage.Send ChannelMember.ReadWrite.All",
    );
    const owner = await issueUserToken(app, "alice@contoso.com", "ChannelMessage.Send ChannelMember.ReadWrite.All");
    const created = await apiJson<{ id: string }>(app, "POST", "/v1.0/teams/owner-team/channels", {
      token: creator,
      body: { displayName: "Secret", membershipType: "private", members: [memberBody(alice, ["owner"])] },
    });
    expect(created.status).toBe(201);
    const base = channelPath("owner-team", created.data.id);
    const members = await getJson<GraphCollection<{ userId: string; roles: string[] }>>(app, owner, `${base}/members`);
    expect(members.value.map((member) => [member.userId, member.roles])).toEqual([[alice, ["owner"]]]);
    expect((await createMessage(app, `${base}/messages`, owner, "Owner post")).status).toBe(201);
    expect((await api(app, "POST", `${base}/members`, { token: owner, body: { userId: bob } })).status).toBe(201);
    await expectResults(app, [
      [owner, "GET", base, 200],
      [creator, "GET", base, 403],
      [creator, "POST", `${base}/messages`, 403],
    ]);
    const before = ms.channels.findBy("team_id", "owner-team").length;
    const unknown = await api(app, "POST", "/v1.0/teams/owner-team/channels", {
      token: creator,
      body: {
        displayName: "Ghost",
        membershipType: "private",
        members: [{ userId: "missing@contoso.com", roles: ["owner"] }],
      },
    });
    expect(unknown.status).toBe(404);
    expect(ms.channels.findBy("team_id", "owner-team")).toHaveLength(before);
    const fallback = await apiJson<{ id: string }>(app, "POST", "/v1.0/teams/owner-team/channels", {
      token: creator,
      body: { displayName: "Solo", membershipType: "private" },
    });
    expect(fallback.status).toBe(201);
    const fallbackMembers = await getJson<GraphCollection<{ userId: string; roles: string[] }>>(
      app,
      creator,
      `${channelPath("owner-team", fallback.data.id)}/members`,
    );
    expect(fallbackMembers.value.map((member) => [member.userId, member.roles])).toEqual([
      [userOid(ms, "testuser@outlook.com"), ["owner"]],
    ]);
  });
  it("grants seeded private and shared channel owners and explicit members access", async () => {
    const { app, store } = createMicrosoftTestApp({
      users: [ALICE, BOB],
      teams: [
        teamSeed(
          "seed-channel-team",
          [{ email: "testuser@outlook.com", roles: ["owner"] }, "alice@contoso.com", "bob@contoso.com"],
          [
            channelSeed("19:seed-owner@thread.tacv2", "OwnerOnly", { membership_type: "private" }),
            channelSeed("19:seed-shared@thread.tacv2", "SharedOnly", { membership_type: "shared" }),
            channelSeed("19:seed-explicit@thread.tacv2", "Explicit", {
              membership_type: "private",
              members: ["bob@contoso.com"],
            }),
          ],
        ),
      ],
    });
    const ms = getMicrosoftStore(store);
    const alice = userOid(ms, "alice@contoso.com");
    const owner = await issueUserToken(app, "testuser@outlook.com", "ChannelMessage.Send ChannelMember.ReadWrite.All");
    const memberToken = await issueUserToken(
      app,
      "alice@contoso.com",
      "ChannelMessage.Send ChannelMember.ReadWrite.All",
    );
    const bobToken = await issueUserToken(app, "bob@contoso.com", "ChannelMessage.Send");
    for (const channelId of ["19:seed-owner@thread.tacv2", "19:seed-shared@thread.tacv2"]) {
      const base = channelPath("seed-channel-team", channelId);
      await expectResults(app, [
        [owner, "GET", base, 200],
        [owner, "GET", `${base}/messages`, 200],
        [memberToken, "GET", base, 403],
        [memberToken, "GET", `${base}/messages`, 403],
        [memberToken, "POST", `${base}/members`, 403],
      ]);
    }
    const explicit = channelPath("seed-channel-team", "19:seed-explicit@thread.tacv2");
    await expectResults(app, [
      [bobToken, "GET", explicit, 200],
      [bobToken, "GET", `${explicit}/messages`, 200],
      [memberToken, "GET", explicit, 403],
      [memberToken, "GET", `${explicit}/messages`, 403],
    ]);
    const ownerBase = channelPath("seed-channel-team", "19:seed-owner@thread.tacv2");
    expect((await api(app, "POST", `${ownerBase}/members`, { token: owner, body: { userId: alice } })).status).toBe(
      201,
    );
  });
  it("keeps Teams and chat resources inside the caller's tenant", async () => {
    const receiver = await startValidationReceiver();
    const { app } = createMicrosoftTestApp({
      strict_scopes: true,
      allowed_callback_hosts: ["127.0.0.1"],
      users: [
        { email: "alice@tenant-a.example", name: "Alice", tenant_id: "tenant-a" },
        { email: "carol@tenant-a.example", name: "Carol", tenant_id: "tenant-a" },
        { email: "bob@tenant-b.example", name: "Bob", tenant_id: "tenant-b" },
        { email: "dave@tenant-b.example", name: "Dave", tenant_id: "tenant-b" },
      ],
      oauth_clients: [
        {
          ...seedClient("tenant-a-app"),
          tenant_id: "tenant-a",
          app_roles: ["Team.ReadBasic.All", "ChannelMessage.Read.All", "Chat.Read.All"],
        },
        {
          ...seedClient("tenant-b-app"),
          tenant_id: "tenant-b",
          app_roles: ["Team.ReadBasic.All", "ChannelMessage.Read.All", "Chat.Read.All"],
        },
      ],
      teams: [
        {
          id: "team-a",
          display_name: "Tenant A Team",
          tenant_id: "tenant-a",
          members: [{ email: "alice@tenant-a.example", roles: ["owner"] }],
          channels: [channelSeed("19:tenant-a@thread.tacv2", "Tenant A Channel")],
        },
        {
          id: "team-b",
          display_name: "Tenant B Team",
          tenant_id: "tenant-b",
          members: [{ email: "bob@tenant-b.example", roles: ["owner"] }],
          channels: [channelSeed("19:tenant-b@thread.tacv2", "Tenant B Channel")],
        },
      ],
      chats: [
        {
          id: "19:tenant-a-chat@thread.v2",
          chat_type: "group",
          members: ["alice@tenant-a.example", "carol@tenant-a.example"],
        },
        {
          id: "19:tenant-b-chat@thread.v2",
          chat_type: "group",
          members: ["bob@tenant-b.example", "dave@tenant-b.example"],
        },
      ],
    });
    const tokenA = await clientToken(app, "tenant-a-app");
    const tokenB = await clientToken(app, "tenant-b-app");
    const delegatedA = await issueUserToken(
      app,
      "alice@tenant-a.example",
      "Chat.ReadWrite ChannelMessage.Send ChannelMessage.Read.All",
      "tenant-a-app",
      "tenant-a-app-secret",
    );
    const delegatedB = await issueUserToken(
      app,
      "bob@tenant-b.example",
      "Chat.ReadWrite ChannelMessage.Send ChannelMessage.Read.All",
      "tenant-b-app",
      "tenant-b-app-secret",
    );

    const channelB = channelPath("team-b", "19:tenant-b@thread.tacv2");
    const chatB = chatPath("19:tenant-b-chat@thread.v2");
    const chatBMessage = await createMessage(app, `${chatB}/messages`, delegatedB, "Tenant B chat");
    expect(chatBMessage.status).toBe(201);

    for (const path of [
      chatB,
      `${chatB}/messages`,
      `${chatB}/messages/${chatBMessage.data.id}`,
      "/v1.0/teams/team-b",
      `${channelB}/messages`,
      "/v1.0/users/bob@tenant-b.example/chats",
    ]) {
      const denied = await apiJson<{ error: { code: string } }>(app, "GET", path, { token: tokenA });
      expect(denied.status, path).toBe(403);
      expect(denied.data.error.code, path).toBe("ErrorAccessDenied");
    }

    const notificationUrl = `${receiver.url}/notify`;
    for (const resource of [
      "chats/19:tenant-b-chat@thread.v2/messages",
      "teams/team-b/channels/19:tenant-b@thread.tacv2/messages",
    ]) {
      const denied = await subscribe(app, tokenA, resource, notificationUrl);
      expect(denied.status, resource).toBe(403);
      expect(denied.data.error?.code, resource).toBe("ErrorAccessDenied");
    }
    const unsupported = await subscribe(app, tokenA, "teams/team-b/channels/getAllMessages", notificationUrl);
    expect(unsupported.status).toBe(400);
    expect(unsupported.data.error?.code).toBe("InvalidRequest");

    const teams = await apiJson<GraphCollection<GraphTeam>>(app, "GET", "/v1.0/teams", { token: tokenA });
    expect(teams.data.value.map((team) => team.id)).toEqual(["team-a"]);
    const chats = await apiJson<GraphCollection<{ id: string }>>(app, "GET", "/v1.0/chats", { token: tokenA });
    expect(chats.data.value.map((chat) => chat.id)).toEqual(["19:tenant-a-chat@thread.v2"]);

    const subscriptions = [];
    for (const [token, resource] of [
      [tokenA, "teams/getAllMessages"],
      [tokenA, "chats/getAllMessages"],
      [tokenB, "teams/getAllMessages"],
      [tokenB, "chats/getAllMessages"],
    ] as const) {
      const subscription = await subscribe(app, token, resource, notificationUrl);
      expect(subscription.status, resource).toBe(201);
      subscriptions.push(subscription.data);
    }

    const channelA = channelPath("team-a", "19:tenant-a@thread.tacv2");
    for (const [path, token] of [
      [`${channelB}/messages`, delegatedB],
      [`${chatB}/messages`, delegatedB],
      [`${channelA}/messages`, delegatedA],
      [`${chatPath("19:tenant-a-chat@thread.v2")}/messages`, delegatedA],
    ] as const) {
      const created = await createMessage(app, path, token, "Tenant message");
      expect(created.status, path).toBe(201);
    }

    await vi.waitFor(() => {
      expect(receiver.received.filter((request) => !request.url.includes("validationToken"))).toHaveLength(4);
    });
    const counts = new Map<string, number>();
    for (const request of receiver.received) {
      if (request.url.includes("validationToken")) continue;
      const payload = JSON.parse(request.body) as { value: Array<{ subscriptionId: string }> };
      const id = payload.value[0]!.subscriptionId;
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    expect(subscriptions).toHaveLength(4);
    for (const subscription of subscriptions) {
      expect(counts.get(subscription.id!), subscription.id).toBe(1);
    }
  });
  it("rejects application message sends and softDeletes without storing messages", async () => {
    const { app, store } = createMicrosoftTestApp({
      users: [ALICE],
      oauth_clients: [seedClient("send-app")],
      teams: [
        teamSeed(
          "send-team",
          [{ email: "testuser@outlook.com", roles: ["owner"] }],
          [channelSeed("19:send@thread.tacv2", "Send")],
        ),
      ],
      chats: [{ members: ["testuser@outlook.com", "alice@contoso.com"] }],
    });
    const ms = getMicrosoftStore(store);
    const channel = channelPath("send-team", "19:send@thread.tacv2");
    const chat = chatPath(ms.chats.all()[0]!.chat_id);
    const delegated = await delegatedToken(
      app,
      "testuser@outlook.com",
      "ChannelMessage.Send Chat.ReadWrite",
      "send-app",
    );
    const root = await createMessage(app, `${channel}/messages`, delegated, "Delegated root");
    expect(root.status).toBe(201);
    const reply = await createMessage(app, `${channel}/messages/${root.data.id}/replies`, delegated, "Delegated reply");
    expect(reply.status).toBe(201);
    const chatMessage = await createMessage(app, `${chat}/messages`, delegated, "Delegated chat");
    expect(chatMessage.status).toBe(201);
    const before = ms.teamsMessages.count();
    const appToken = await clientToken(app, "send-app");

    for (const path of [`${channel}/messages`, `${channel}/messages/${root.data.id}/replies`, `${chat}/messages`]) {
      const denied = await apiJson<{ error: { code: string } }>(app, "POST", path, {
        token: appToken,
        body: { body: { contentType: "text", content: "App send" } },
      });
      expect(denied.status, path).toBe(403);
      expect(denied.data.error.code, path).toBe("ErrorAccessDenied");
    }
    expect(ms.teamsMessages.count()).toBe(before);

    for (const path of [
      `${channel}/messages/${root.data.id}`,
      `${channel}/messages/${root.data.id}/replies/${reply.data.id}`,
      `${chat}/messages/${chatMessage.data.id}`,
    ]) {
      const editDenied = await apiJson<{ error: { code: string } }>(app, "PATCH", path, {
        token: appToken,
        body: { body: { content: "Hijacked" } },
      });
      expect(editDenied.status, path).toBe(403);
      expect(editDenied.data.error.code, path).toBe("ErrorAccessDenied");
      const deleteDenied = await apiJson<{ error: { code: string } }>(app, "POST", `${path}/softDelete`, {
        token: appToken,
      });
      expect(deleteDenied.status, path).toBe(403);
      expect(deleteDenied.data.error.code, path).toBe("ErrorAccessDenied");
    }
  });

  it("enforces application policyViolation edit roles", async () => {
    const { app, store } = createMicrosoftTestApp({
      strict_scopes: true,
      users: [ALICE],
      oauth_clients: [
        { ...seedClient("channel-policy-app"), app_roles: ["ChannelMessage.UpdatePolicyViolation.All"] },
        { ...seedClient("chat-policy-app"), app_roles: ["Chat.UpdatePolicyViolation.All"] },
        { ...seedClient("mail-role-app"), app_roles: ["Mail.Read"] },
      ],
      teams: [
        teamSeed(
          "policy-team",
          [{ email: "testuser@outlook.com", roles: ["owner"] }],
          [channelSeed("19:policy@thread.tacv2", "Policy")],
        ),
      ],
      chats: [{ members: ["testuser@outlook.com", "alice@contoso.com"] }],
    });
    const ms = getMicrosoftStore(store);
    const channel = channelPath("policy-team", "19:policy@thread.tacv2");
    const chat = chatPath(ms.chats.all()[0]!.chat_id);
    const delegated = await delegatedToken(
      app,
      "testuser@outlook.com",
      "ChannelMessage.Send Chat.ReadWrite",
      "channel-policy-app",
    );
    const root = await createMessage(app, `${channel}/messages`, delegated, "Policy root");
    expect(root.status).toBe(201);
    const chatMessage = await createMessage(app, `${chat}/messages`, delegated, "Policy chat");
    expect(chatMessage.status).toBe(201);

    const channelToken = await clientToken(app, "channel-policy-app");
    const chatToken = await clientToken(app, "chat-policy-app");
    const mailToken = await clientToken(app, "mail-role-app");
    const policy = { reason: "spam" };
    const channelMessagePath = `${channel}/messages/${root.data.id}`;
    const chatMessagePath = `${chat}/messages/${chatMessage.data.id}`;

    const edited = await apiJson<{ body: { content: string }; policyViolation: Record<string, unknown> | null }>(
      app,
      "PATCH",
      channelMessagePath,
      { token: channelToken, body: { policyViolation: policy } },
    );
    expect(edited.status).toBe(200);
    expect(edited.data.policyViolation).toEqual(policy);
    expect(edited.data.body.content).toBe("Policy root");
    const editedChat = await apiJson<{ policyViolation: Record<string, unknown> | null }>(
      app,
      "PATCH",
      chatMessagePath,
      {
        token: chatToken,
        body: { policyViolation: policy },
      },
    );
    expect(editedChat.status).toBe(200);
    expect(editedChat.data.policyViolation).toEqual(policy);

    for (const [token, path] of [
      [channelToken, chatMessagePath],
      [chatToken, channelMessagePath],
      [mailToken, channelMessagePath],
    ] as const) {
      const denied = await apiJson<{ error: { code: string } }>(app, "PATCH", path, {
        token,
        body: { policyViolation: policy },
      });
      expect(denied.status, path).toBe(403);
      expect(denied.data.error.code, path).toBe("Authorization_RequestDenied");
    }
  });

  it("soft deletes chat messages through user and me routes", async () => {
    const { app, store } = createMicrosoftTestApp({
      users: [ALICE, BOB],
      oauth_clients: [seedClient("soft-app")],
      chats: [{ members: ["alice@contoso.com", "bob@contoso.com"] }],
    });
    const ms = getMicrosoftStore(store);
    const alice = ms.users.findOneBy("email", "alice@contoso.com")!;
    const bob = ms.users.findOneBy("email", "bob@contoso.com")!;
    const chatId = ms.chats.all()[0]!.chat_id;
    const messages = `${chatPath(chatId)}/messages`;
    const token = await delegatedToken(app, "alice@contoso.com", "Chat.ReadWrite", "soft-app");
    const appToken = await clientToken(app, "soft-app");

    const first = await createMessage(app, messages, token, "First");
    const second = await createMessage(app, messages, token, "Second");
    const foreign = await createMessage(app, messages, token, "Foreign");
    const direct = await createMessage(app, messages, token, "Direct");
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(foreign.status).toBe(201);
    expect(direct.status).toBe(201);

    expect(
      await status(app, "POST", `/v1.0/users/${alice.oid}/chats/${chatId}/messages/${first.data.id}/softDelete`, {
        token,
      }),
    ).toBe(204);
    const deletedFirst = await getJson<{ deletedDateTime: string | null }>(app, token, `${messages}/${first.data.id}`);
    expect(deletedFirst.deletedDateTime).toBeTruthy();

    expect(await status(app, "POST", `/v1.0/me/chats/${chatId}/messages/${second.data.id}/softDelete`, { token })).toBe(
      204,
    );
    expect(await status(app, "POST", `/v1.0/chats/${chatId}/messages/${direct.data.id}/softDelete`, { token })).toBe(
      204,
    );

    expect(
      await status(app, "POST", `/v1.0/users/${bob.oid}/chats/${chatId}/messages/${foreign.data.id}/softDelete`, {
        token,
      }),
    ).toBe(403);
    expect(
      await status(app, "POST", `/v1.0/users/${alice.oid}/chats/${chatId}/messages/${foreign.data.id}/softDelete`, {
        token: appToken,
      }),
    ).toBe(403);
    const stillThere = await getJson<{ deletedDateTime: string | null }>(app, token, `${messages}/${foreign.data.id}`);
    expect(stillThere.deletedDateTime).toBeNull();
  });

  it("rejects foreign-tenant members before creating a private channel", async () => {
    const { app, store } = createMicrosoftTestApp({
      strict_scopes: true,
      users: [
        { email: "alice@tenant-a.example", name: "Alice", tenant_id: "tenant-a" },
        { email: "carol@tenant-b.example", name: "Carol", tenant_id: "tenant-b" },
      ],
      oauth_clients: [{ ...seedClient("team-a-app"), tenant_id: "tenant-a" }],
      teams: [
        {
          id: "team-a",
          display_name: "team-a",
          tenant_id: "tenant-a",
          members: [{ email: "alice@tenant-a.example", roles: ["owner"] }],
          channels: [channelSeed("19:team-a-general@thread.tacv2", "General")],
        },
      ],
    });
    const ms = getMicrosoftStore(store);
    const carol = ms.users.findOneBy("email", "carol@tenant-b.example")!;
    const token = await delegatedToken(app, "alice@tenant-a.example", "Channel.Create", "team-a-app");
    const before = ms.channels.findBy("team_id", "team-a").length;
    const denied = await apiJson<{ error: { code: string; message: string } }>(
      app,
      "POST",
      "/v1.0/teams/team-a/channels",
      {
        token,
        body: { displayName: "Foreign", membershipType: "private", members: [memberBody(carol.oid, ["owner"])] },
      },
    );
    expect(denied.status).toBe(403);
    expect(denied.data.error.code).toBe("ErrorAccessDenied");
    const serialized = JSON.stringify(denied.data);
    expect(serialized).not.toContain(carol.oid);
    expect(serialized).not.toContain(carol.email);
    expect(ms.channels.findBy("team_id", "team-a")).toHaveLength(before);
    expect(ms.channelMembers.findBy("team_id", "team-a").some((member) => member.user_oid === carol.oid)).toBe(false);
  });
  it("hides cross-tenant teams from joinedTeams listings", async () => {
    const { app } = createMicrosoftTestApp({
      strict_scopes: true,
      users: [
        { email: "alice@tenant-a.example", name: "Alice", tenant_id: "tenant-a" },
        { email: "carol@tenant-b.example", name: "Carol", tenant_id: "tenant-b" },
      ],
      oauth_clients: [seedClient("listing-app")],
      teams: [
        {
          id: "team-a",
          display_name: "team-a",
          tenant_id: "tenant-a",
          members: [{ email: "alice@tenant-a.example", roles: ["owner"] }],
        },
        {
          id: "team-b",
          display_name: "team-b",
          tenant_id: "tenant-b",
          members: [{ email: "carol@tenant-b.example", roles: ["owner"] }, "alice@tenant-a.example"],
        },
      ],
    });
    const token = await issueUserToken(
      app,
      "alice@tenant-a.example",
      "Team.ReadBasic.All",
      "listing-app",
      "listing-app-secret",
    );
    const forUser = await apiJson<GraphCollection<GraphTeam>>(
      app,
      "GET",
      "/v1.0/users/alice@tenant-a.example/joinedTeams",
      { token },
    );
    expect(forUser.status).toBe(200);
    expect(forUser.data.value.map((team) => team.id)).toEqual(["team-a"]);
    const mine = await apiJson<GraphCollection<GraphTeam>>(app, "GET", "/v1.0/me/joinedTeams", { token });
    expect(mine.data.value.map((team) => team.id)).toEqual(["team-a"]);
    const all = await apiJson<GraphCollection<GraphTeam>>(app, "GET", "/v1.0/teams", { token });
    expect(all.data.value.map((team) => team.id)).toEqual(["team-a"]);
  });
  it("requires the delegated caller to be a chat member before deduping or creating", async () => {
    const { app, store } = createMicrosoftTestApp({
      strict_scopes: true,
      users: [ALICE, BOB, { email: "charlie@contoso.com", name: "Charlie" }],
      oauth_clients: [{ ...seedClient("chat-app"), app_roles: ["Chat.ReadWrite.All"] }],
    });
    const ms = getMicrosoftStore(store);
    const alice = ms.users.findOneBy("email", "alice@contoso.com")!;
    const bob = ms.users.findOneBy("email", "bob@contoso.com")!;
    const aliceToken = await delegatedToken(app, "alice@contoso.com", "Chat.Create", "chat-app");
    const members = [{ userId: alice.oid }, { userId: bob.oid }];
    const existing = await apiJson<{ id: string; createdDateTime: string; lastUpdatedDateTime: string }>(
      app,
      "POST",
      "/v1.0/chats",
      { token: aliceToken, body: { chatType: "oneOnOne", members } },
    );
    expect(existing.status).toBe(201);

    const charlieToken = await delegatedToken(app, "charlie@contoso.com", "Chat.Create", "chat-app");
    for (const chatType of ["oneOnOne", "group"] as const) {
      const denied = await apiJson<{ error: { code: string; message: string } }>(app, "POST", "/v1.0/chats", {
        token: charlieToken,
        body: { chatType, members },
      });
      expect(denied.status, chatType).toBe(403);
      expect(denied.data.error.code, chatType).toBe("ErrorAccessDenied");
      const serialized = JSON.stringify(denied.data);
      expect(serialized, chatType).not.toContain(existing.data.id);
      expect(serialized, chatType).not.toContain(existing.data.createdDateTime);
      expect(serialized, chatType).not.toContain(existing.data.lastUpdatedDateTime);
    }
    expect(ms.chats.all()).toHaveLength(1);

    const memberRetry = await apiJson<{ id: string }>(app, "POST", "/v1.0/chats", {
      token: aliceToken,
      body: { chatType: "oneOnOne", members },
    });
    expect(memberRetry.status).toBe(201);
    expect(memberRetry.data.id).toBe(existing.data.id);
    expect(ms.chats.all()).toHaveLength(1);

    const applicationRetry = await apiJson<{ id: string }>(app, "POST", "/v1.0/chats", {
      token: await clientToken(app, "chat-app"),
      body: { chatType: "oneOnOne", members },
    });
    expect(applicationRetry.status).toBe(201);
    expect(applicationRetry.data.id).toBe(existing.data.id);
    expect(ms.chats.all()).toHaveLength(1);
  });

  it("rejects edits and replies on soft-deleted messages", async () => {
    const { app, store } = createMicrosoftTestApp({
      users: [ALICE, BOB],
      oauth_clients: [seedClient("deleted-app")],
      chats: [{ members: ["testuser@outlook.com", "alice@contoso.com"] }],
    });
    const ms = getMicrosoftStore(store);
    const token = await delegatedToken(
      app,
      "testuser@outlook.com",
      "ChannelMessage.Send ChannelMessage.ReadWrite Chat.ReadWrite",
      "deleted-app",
    );
    const base = channelPath(DEFAULT_TEAM_ID, GENERAL_CHANNEL_ID);
    const root = await createMessage(app, `${base}/messages`, token, "Deleted root");
    expect(root.status).toBe(201);
    const reply = await createMessage(app, `${base}/messages/${root.data.id}/replies`, token, "Deleted reply");
    expect(reply.status).toBe(201);
    const chatBase = chatPath(ms.chats.all()[0]!.chat_id);
    const chatMessage = await createMessage(app, `${chatBase}/messages`, token, "Deleted chat message");
    expect(chatMessage.status).toBe(201);

    const rootPath = `${base}/messages/${root.data.id}`;
    const replyPath = `${rootPath}/replies/${reply.data.id}`;
    const chatMessagePath = `${chatBase}/messages/${chatMessage.data.id}`;
    for (const path of [rootPath, replyPath, chatMessagePath]) {
      expect(await deleteMessage(app, path, token), path).toBe(204);
    }

    const messagesBefore = ms.teamsMessages.count();
    for (const path of [rootPath, replyPath, chatMessagePath]) {
      const edited = await apiJson<{ error: { code: string; message: string } }>(app, "PATCH", path, {
        token,
        body: { body: { contentType: "text", content: "Resurrected" } },
      });
      expect(edited.status, path).toBe(400);
      expect(edited.data.error.code, path).toBe("BadRequest");
      expect(edited.data.error.message, path).toBe("Cannot update a deleted message.");
    }
    const replyToDeleted = await apiJson<{ error: { code: string; message: string } }>(
      app,
      "POST",
      `${rootPath}/replies`,
      { token, body: { body: { contentType: "text", content: "Late reply" } } },
    );
    expect(replyToDeleted.status).toBe(400);
    expect(replyToDeleted.data.error.code).toBe("BadRequest");
    expect(replyToDeleted.data.error.message).toBe("Cannot reply to a deleted message.");
    expect(ms.teamsMessages.count()).toBe(messagesBefore);

    const rootAfter = await apiJson<GraphMessage & { deletedDateTime: string | null }>(app, "GET", rootPath, {
      token,
    });
    expect(rootAfter.status).toBe(200);
    expect(rootAfter.data.body.content).toBe("");
    expect(rootAfter.data.deletedDateTime).toBeTruthy();

    const appEdit = await apiJson<{ error: { code: string; message: string } }>(app, "PATCH", rootPath, {
      token: await clientToken(app, "deleted-app"),
      body: { policyViolation: { reason: "spam" } },
    });
    expect(appEdit.status).toBe(400);
    expect(appEdit.data.error.message).toBe("Cannot update a deleted message.");
  });

  it("serializes concurrent subscription creation for the same caller and resource", async () => {
    const callback = await startRawServer((res) => {
      const validationToken = new URL(res.req.url ?? "/", "http://127.0.0.1").searchParams.get("validationToken");
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(validationToken ?? "");
      }, 60);
    });
    const { app, store } = createMicrosoftTestApp({
      allowed_callback_hosts: ["127.0.0.1"],
      users: [ALICE],
      oauth_clients: [seedClient("race-app")],
      chats: [{ members: ["testuser@outlook.com", "alice@contoso.com"] }],
    });
    const ms = getMicrosoftStore(store);
    const token = await delegatedToken(app, "testuser@outlook.com", "Chat.ReadWrite", "race-app");
    const resource = `chats/${ms.chats.all()[0]!.chat_id}/messages`;
    const results = await Promise.all([
      subscribe(app, token, resource, `${callback.url}/notify`),
      subscribe(app, token, resource, `${callback.url}/notify`),
    ]);

    expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
    const conflict = results.find((result) => result.status === 409)!;
    expect(conflict.data.error?.code).toBe("Conflict");
    expect(ms.subscriptions.all().filter((subscription) => subscription.resource === resource)).toHaveLength(1);
  });

  it("accepts RSC application roles on channel subscriptions under strict scopes", async () => {
    const receiver = await startValidationReceiver();
    const { app, store } = createMicrosoftTestApp({
      strict_scopes: true,
      allowed_callback_hosts: ["127.0.0.1"],
      users: [ALICE],
      oauth_clients: [{ ...seedClient("rsc-app"), app_roles: ["ChannelMessage.Read.Group"] }],
      teams: [
        teamSeed(
          "rsc-team",
          [{ email: "testuser@outlook.com", roles: ["owner"] }],
          [channelSeed("19:rsc@thread.tacv2", "RSC")],
        ),
      ],
      chats: [{ members: ["testuser@outlook.com", "alice@contoso.com"] }],
    });
    const token = await clientToken(app, "rsc-app");
    const notificationUrl = `${receiver.url}/notify`;
    const channelFeed = await subscribe(
      app,
      token,
      "teams/rsc-team/channels/19:rsc@thread.tacv2/messages",
      notificationUrl,
    );
    expect(channelFeed.status).toBe(201);

    const chatResource = `chats/${getMicrosoftStore(store).chats.all()[0]!.chat_id}/messages`;
    for (const resource of ["teams/getAllMessages", chatResource]) {
      const denied = await subscribe(app, token, resource, notificationUrl);
      expect(denied.status, resource).toBe(403);
      expect(denied.data.error?.code, resource).toBe("Authorization_RequestDenied");
    }
  });

  it("requires team or channel ownership to delete a channel in permissive and strict modes", async () => {
    const seedChannels = (prefix: string) => [
      channelSeed(`19:${prefix}-standard@thread.tacv2`, "Standard"),
      channelSeed(`19:${prefix}-private@thread.tacv2`, "Private", {
        membership_type: "private",
        members: [
          { user: "alice@contoso.com", roles: ["owner"] },
          { user: "bob@contoso.com", roles: [] },
        ],
      }),
    ];

    const permissive = createMicrosoftTestApp({
      users: [ALICE, BOB],
      oauth_clients: [seedClient("perm-delete-app")],
      teams: [
        teamSeed(
          "perm-delete-team",
          [{ email: "alice@contoso.com", roles: ["owner"] }, { email: "bob@contoso.com" }],
          seedChannels("perm"),
        ),
      ],
    });
    const strict = createMicrosoftTestApp({
      strict_scopes: true,
      users: [ALICE, BOB],
      oauth_clients: [seedClient("strict-delete-app")],
      teams: [
        teamSeed(
          "strict-delete-team",
          [{ email: "alice@contoso.com", roles: ["owner"] }, { email: "bob@contoso.com" }],
          seedChannels("strict"),
        ),
      ],
    });

    for (const { app, team, prefix } of [
      { app: permissive.app, team: "perm-delete-team", prefix: "perm" },
      { app: strict.app, team: "strict-delete-team", prefix: "strict" },
    ]) {
      const client = prefix === "perm" ? "perm-delete-app" : "strict-delete-app";
      const scopes = "Channel.Delete.All";
      const memberToken = await delegatedToken(app, "bob@contoso.com", scopes, client);
      const ownerToken = await delegatedToken(app, "alice@contoso.com", scopes, client);
      const standard = channelPath(team, `19:${prefix}-standard@thread.tacv2`);
      const privateChannel = channelPath(team, `19:${prefix}-private@thread.tacv2`);

      const memberStandard = await apiJson<{ error: { code: string; message: string } }>(app, "DELETE", standard, {
        token: memberToken,
      });
      expect(memberStandard.status, team).toBe(403);
      expect(memberStandard.data.error.code).toBe("ErrorAccessDenied");
      expect(memberStandard.data.error.message).toBe("Only owners can delete a channel.");

      const memberPrivate = await apiJson<{ error: { code: string; message: string } }>(app, "DELETE", privateChannel, {
        token: memberToken,
      });
      expect(memberPrivate.status, team).toBe(403);
      expect(memberPrivate.data.error.code).toBe("ErrorAccessDenied");
      expect(memberPrivate.data.error.message).toBe("Only owners can delete a channel.");

      expect((await api(app, "DELETE", standard, { token: ownerToken })).status, team).toBe(204);
      expect((await api(app, "DELETE", privateChannel, { token: ownerToken })).status, team).toBe(204);
    }
  });

  it("prevents removing the last owner of a team or private channel", async () => {
    const { app, store } = createMicrosoftTestApp({
      users: [ALICE, BOB],
      oauth_clients: [seedClient("owner-guard-app")],
      teams: [
        teamSeed(
          "guard-team",
          [{ email: "testuser@outlook.com", roles: ["owner"] }, { email: "alice@contoso.com" }],
          [
            channelSeed("19:guard-private@thread.tacv2", "Private", {
              membership_type: "private",
              members: [{ user: "testuser@outlook.com", roles: ["owner"] }],
            }),
          ],
        ),
      ],
    });
    const ms = getMicrosoftStore(store);
    const token = await delegatedToken(
      app,
      "testuser@outlook.com",
      "TeamMember.ReadWrite.All ChannelMember.ReadWrite.All TeamSettings.ReadWrite.All",
      "owner-guard-app",
    );
    const teamMembers = () => ms.teamMembers.findBy("team_id", "guard-team");
    const teamOwner = teamMembers().find((member) => member.roles.includes("owner"))!;

    const removedLastOwner = await apiJson<{ error: { code: string; message: string } }>(
      app,
      "DELETE",
      `/v1.0/teams/guard-team/members/${teamOwner.member_id}`,
      { token },
    );
    expect(removedLastOwner.status).toBe(400);
    expect(removedLastOwner.data.error.code).toBe("BadRequest");
    expect(removedLastOwner.data.error.message).toBe("Cannot remove the last owner.");
    expect(teamMembers().filter((member) => member.roles.includes("owner"))).toHaveLength(1);
    expect(
      (await api(app, "PATCH", "/v1.0/teams/guard-team", { token, body: { displayName: "Guard Renamed" } })).status,
    ).toBe(204);

    const channelMembers = () => ms.channelMembers.findBy("channel_id", "19:guard-private@thread.tacv2");
    const channelOwner = channelMembers().find((member) => member.roles.includes("owner"))!;
    const removedChannelOwner = await apiJson<{ error: { code: string; message: string } }>(
      app,
      "DELETE",
      `/v1.0/teams/guard-team/channels/19:guard-private@thread.tacv2/members/${channelOwner.member_id}`,
      { token },
    );
    expect(removedChannelOwner.status).toBe(400);
    expect(removedChannelOwner.data.error.message).toBe("Cannot remove the last owner.");
    expect(channelMembers().filter((member) => member.roles.includes("owner"))).toHaveLength(1);

    const added = await api(app, "POST", "/v1.0/teams/guard-team/members", {
      token,
      body: { userId: userOid(ms, "bob@contoso.com"), roles: ["owner"] },
    });
    expect(added.status).toBe(201);
    const bob = userOid(ms, "bob@contoso.com");
    const blockedRemoval = await apiJson<{ error: { code: string; message: string } }>(
      app,
      "DELETE",
      `/v1.0/teams/guard-team/members/${teamOwner.member_id}`,
      { token },
    );
    expect(blockedRemoval.status).toBe(400);
    expect(blockedRemoval.data.error.message).toBe(
      "Cannot remove a team member who is the last owner of a private channel.",
    );
    expect(teamMembers().some((member) => member.member_id === teamOwner.member_id)).toBe(true);
    expect(channelMembers().some((member) => member.roles.includes("owner"))).toBe(true);

    expect(
      (
        await api(app, "POST", "/v1.0/teams/guard-team/channels/19:guard-private@thread.tacv2/members", {
          token,
          body: { userId: bob, roles: ["owner"] },
        })
      ).status,
    ).toBe(201);
    expect((await api(app, "DELETE", `/v1.0/teams/guard-team/members/${teamOwner.member_id}`, { token })).status).toBe(
      204,
    );
  });

  it("requires private channel members to belong to the parent team", async () => {
    const { app, store } = createMicrosoftTestApp({
      users: [ALICE, BOB],
      teams: [
        teamSeed("scoped-channel-team", [{ email: "testuser@outlook.com", roles: ["owner"] }, "alice@contoso.com"]),
      ],
    });
    const ms = getMicrosoftStore(store);
    const alice = userOid(ms, "alice@contoso.com");
    const bob = userOid(ms, "bob@contoso.com");
    const token = await issueUserToken(app, "alice@contoso.com", "Channel.Create ChannelMember.ReadWrite.All");
    const channelsBefore = ms.channels.findBy("team_id", "scoped-channel-team").length;

    const rejected = await apiJson<{ error: { code: string; message: string } }>(
      app,
      "POST",
      "/v1.0/teams/scoped-channel-team/channels",
      {
        token,
        body: { displayName: "Outsider", membershipType: "private", members: [memberBody(bob, ["owner"])] },
      },
    );
    expect(rejected.status).toBe(400);
    expect(rejected.data.error.code).toBe("BadRequest");
    expect(rejected.data.error.message).toBe("Private channel members must be members of the parent team.");
    expect(ms.channels.findBy("team_id", "scoped-channel-team")).toHaveLength(channelsBefore);
    expect(ms.channelMembers.findBy("user_oid", bob)).toHaveLength(0);

    const created = await apiJson<{ id: string }>(app, "POST", "/v1.0/teams/scoped-channel-team/channels", {
      token,
      body: { displayName: "Insiders", membershipType: "private", members: [memberBody(alice, ["owner"])] },
    });
    expect(created.status).toBe(201);
    const membersPath = `${channelPath("scoped-channel-team", created.data.id)}/members`;
    const deniedAdd = await apiJson<{ error: { code: string; message: string } }>(app, "POST", membersPath, {
      token,
      body: { userId: bob },
    });
    expect(deniedAdd.status).toBe(400);
    expect(deniedAdd.data.error.message).toBe("Private channel members must be members of the parent team.");
    expect(ms.channelMembers.findBy("channel_id", created.data.id).some((member) => member.user_oid === bob)).toBe(
      false,
    );
    expect(
      (
        await api(app, "POST", membersPath, {
          token,
          body: { userId: userOid(ms, "testuser@outlook.com") },
        })
      ).status,
    ).toBe(201);

    const shared = await apiJson<{ id: string }>(app, "POST", "/v1.0/teams/scoped-channel-team/channels", {
      token,
      body: { displayName: "Shared", membershipType: "shared", members: [memberBody(bob, ["owner"])] },
    });
    expect(shared.status).toBe(201);
    expect(ms.channelMembers.findBy("channel_id", shared.data.id).some((member) => member.user_oid === bob)).toBe(true);
  });

  it("lets team owners delete private channels they do not belong to but blocks non-owners", async () => {
    const privateId = "19:owner-delete-private@thread.tacv2";
    const { app, store } = createMicrosoftTestApp({
      users: [ALICE, BOB],
      teams: [
        teamSeed(
          "owner-delete-team",
          [
            { email: "testuser@outlook.com", roles: ["owner"] },
            { email: "alice@contoso.com", roles: ["owner"] },
            "bob@contoso.com",
          ],
          [
            channelSeed(privateId, "Private", {
              membership_type: "private",
              members: [{ user: "testuser@outlook.com", roles: ["owner"] }],
            }),
          ],
        ),
      ],
    });
    const ms = getMicrosoftStore(store);
    const ownerToken = await issueUserToken(app, "alice@contoso.com", "Channel.Delete.All");
    const memberToken = await issueUserToken(app, "bob@contoso.com", "Channel.Delete.All");
    const privateChannel = channelPath("owner-delete-team", privateId);
    expect(ms.channelMembers.findBy("channel_id", privateId).map((member) => member.user_oid)).toEqual([
      userOid(ms, "testuser@outlook.com"),
    ]);

    const denied = await apiJson<{ error: { code: string; message: string } }>(app, "DELETE", privateChannel, {
      token: memberToken,
    });
    expect(denied.status).toBe(403);
    expect(denied.data.error.code).toBe("ErrorAccessDenied");
    expect(denied.data.error.message).toBe("Only owners can delete a channel.");
    expect(ms.channels.findBy("team_id", "owner-delete-team")).toHaveLength(1);

    expect((await api(app, "DELETE", privateChannel, { token: ownerToken })).status).toBe(204);
    expect(ms.channels.findBy("team_id", "owner-delete-team")).toHaveLength(0);
  });

  it("guards chat member removal by owner role and last-owner protection", async () => {
    const { app, store } = createMicrosoftTestApp({
      users: [ALICE, BOB],
      oauth_clients: [seedClient("chat-guard-app")],
    });
    const ms = getMicrosoftStore(store);
    const alice = userOid(ms, "alice@contoso.com");
    const bob = userOid(ms, "bob@contoso.com");
    const testuser = userOid(ms, "testuser@outlook.com");
    const token = await delegatedToken(app, "alice@contoso.com", "Chat.ReadWrite", "chat-guard-app");
    const created = await apiJson<{ id: string }>(app, "POST", "/v1.0/chats", {
      token,
      body: {
        chatType: "group",
        members: [memberBody(testuser, ["owner"]), memberBody(alice, ["owner"]), memberBody(bob, [])],
      },
    });
    expect(created.status).toBe(201);
    const membersPath = `${chatPath(created.data.id)}/members`;
    const chatMembers = () => ms.chatMembers.findBy("chat_id", created.data.id);
    const membershipId = (oid: string) => chatMembers().find((member) => member.user_oid === oid)!.member_id;

    const bobToken = await delegatedToken(app, "bob@contoso.com", "Chat.ReadWrite", "chat-guard-app");
    for (const target of [alice, testuser]) {
      const denied = await apiJson<{ error: { code: string; message: string } }>(
        app,
        "DELETE",
        `${membersPath}/${membershipId(target)}`,
        { token: bobToken },
      );
      expect(denied.status).toBe(403);
      expect(denied.data.error.code).toBe("ErrorAccessDenied");
      expect(denied.data.error.message).toBe("Only chat owners can remove other chat members.");
    }
    expect(chatMembers()).toHaveLength(3);

    expect((await api(app, "DELETE", `${membersPath}/${membershipId(testuser)}`, { token })).status).toBe(204);
    expect(
      chatMembers()
        .map((member) => member.user_oid)
        .sort(),
    ).toEqual([alice, bob].sort());

    const lastOwner = await apiJson<{ error: { code: string; message: string } }>(
      app,
      "DELETE",
      `${membersPath}/${membershipId(alice)}`,
      { token },
    );
    expect(lastOwner.status).toBe(400);
    expect(lastOwner.data.error.code).toBe("BadRequest");
    expect(lastOwner.data.error.message).toBe("Cannot remove the last owner.");
    expect(chatMembers().some((member) => member.user_oid === alice)).toBe(true);

    const appToken = await clientToken(app, "chat-guard-app");
    expect((await api(app, "DELETE", `${membersPath}/${membershipId(alice)}`, { token: appToken })).status).toBe(400);
    expect(chatMembers().some((member) => member.user_oid === alice)).toBe(true);
  });

  it("rejects duplicate seeded channel and user ids", async () => {
    const privateId = "19:cross-team-private@thread.tacv2";
    const { app, store } = createMicrosoftTestApp({
      users: [ALICE, BOB],
      teams: [
        teamSeed(
          "dup-team-a",
          ["alice@contoso.com"],
          [
            channelSeed(privateId, "Secret", {
              membership_type: "private",
              members: [{ user: "alice@contoso.com", roles: ["owner"] }],
            }),
          ],
        ),
      ],
      messages: [{ team: "dup-team-a", channel: "Secret", from: "alice@contoso.com", content: "alpha only" }],
    });
    const ms = getMicrosoftStore(store);
    const channelMembers = () => ms.channelMembers.findBy("channel_id", privateId);
    const channelMessages = () => ms.teamsMessages.findBy("channel_id", privateId);
    expect(channelMembers().map((member) => member.email)).toEqual(["alice@contoso.com"]);
    expect(channelMessages()).toHaveLength(1);

    expect(() =>
      seedFromConfig(store, BASE, {
        teams: [
          teamSeed(
            "dup-team-b",
            ["bob@contoso.com"],
            [
              channelSeed(privateId, "Secret", {
                membership_type: "private",
                members: [{ user: "bob@contoso.com", roles: ["owner"] }],
              }),
            ],
          ),
        ],
      }),
    ).toThrow(
      `Duplicate Microsoft channel id "${privateId}" cannot be seeded in team "dup-team-b"; it already belongs to team "dup-team-a".`,
    );
    expect(ms.teams.findOneBy("team_id", "dup-team-b")).toBeUndefined();
    expect(channelMembers().map((member) => member.email)).toEqual(["alice@contoso.com"]);
    expect(channelMessages()).toHaveLength(1);

    const bobToken = await issueUserToken(app, "bob@contoso.com", "ChannelMessage.Read.All");
    expect(
      (await api(app, "GET", `${channelPath("dup-team-a", privateId)}/messages`, { token: bobToken })).status,
    ).toBe(403);

    expect(() =>
      createMicrosoftTestApp({
        users: [ALICE, BOB],
        teams: [
          teamSeed(
            "dup-team-x",
            ["alice@contoso.com"],
            [
              channelSeed(privateId, "Secret", {
                membership_type: "private",
                members: [{ user: "alice@contoso.com", roles: ["owner"] }],
              }),
            ],
          ),
          teamSeed(
            "dup-team-y",
            ["bob@contoso.com"],
            [
              channelSeed(privateId, "Secret", {
                membership_type: "private",
                members: [{ user: "bob@contoso.com", roles: ["owner"] }],
              }),
            ],
          ),
        ],
      }),
    ).toThrow(
      `Duplicate Microsoft channel id "${privateId}" cannot be seeded in team "dup-team-y"; it already belongs to team "dup-team-x".`,
    );

    const reseed = () =>
      seedFromConfig(store, BASE, {
        teams: [
          teamSeed(
            "dup-team-a",
            ["alice@contoso.com"],
            [
              channelSeed(privateId, "Secret", {
                membership_type: "private",
                members: [{ user: "alice@contoso.com", roles: ["owner"] }],
              }),
            ],
          ),
        ],
      });
    expect(reseed).not.toThrow();
    expect(reseed).not.toThrow();
    expect(ms.channels.findBy("team_id", "dup-team-a")).toHaveLength(1);
    expect(channelMembers().map((member) => member.email)).toEqual(["alice@contoso.com"]);
    expect(channelMessages()).toHaveLength(1);

    expect(() =>
      seedFromConfig(store, BASE, {
        users: [
          { oid: "00000000-0000-4000-8000-0000000000aa", email: "bob@contoso.com" },
          { oid: "00000000-0000-4000-8000-0000000000aa", email: "carol@contoso.com" },
        ],
      }),
    ).toThrow(
      'Duplicate Microsoft user oid "00000000-0000-4000-8000-0000000000aa" for "carol@contoso.com"; it already belongs to "bob@contoso.com".',
    );
    expect(ms.users.findOneBy("email", "carol@contoso.com")).toBeUndefined();
  });

  it("guards the last owner of a shared channel when a team member is removed", async () => {
    const sharedId = "19:guard-shared@thread.tacv2";
    const deletableId = "19:owner-delete-shared@thread.tacv2";
    const carolSeed = { email: "carol@contoso.com", name: "Carol" };
    const { app, store } = createMicrosoftTestApp({
      users: [ALICE, BOB, carolSeed],
      oauth_clients: [seedClient("shared-guard-app")],
      teams: [
        teamSeed(
          "shared-guard-team",
          [{ email: "alice@contoso.com", roles: ["owner"] }, "bob@contoso.com", "carol@contoso.com"],
          [
            channelSeed(sharedId, "Shared", {
              membership_type: "shared",
              members: [{ user: "bob@contoso.com", roles: ["owner"] }],
            }),
            channelSeed(deletableId, "Deletable", {
              membership_type: "shared",
              members: [{ user: "carol@contoso.com", roles: ["owner"] }],
            }),
          ],
        ),
      ],
    });
    const ms = getMicrosoftStore(store);
    const scopes = "TeamMember.ReadWrite.All ChannelMember.ReadWrite.All Channel.Delete.All";
    const aliceToken = await delegatedToken(app, "alice@contoso.com", scopes, "shared-guard-app");
    const bobToken = await delegatedToken(app, "bob@contoso.com", scopes, "shared-guard-app");
    const carolToken = await delegatedToken(app, "carol@contoso.com", scopes, "shared-guard-app");
    const teamMembers = () => ms.teamMembers.findBy("team_id", "shared-guard-team");
    const bobMembership = teamMembers().find((member) => member.email === "bob@contoso.com")!;
    const sharedMembers = () => ms.channelMembers.findBy("channel_id", sharedId);
    const bobChannelMember = () => sharedMembers().find((member) => member.email === "bob@contoso.com");
    const removeBob = () =>
      api(app, "DELETE", `/v1.0/teams/shared-guard-team/members/${bobMembership.member_id}`, {
        token: aliceToken,
      });

    const denied = await removeBob();
    expect(denied.status).toBe(400);
    const deniedBody = (await denied.json()) as { error: { code: string; message: string } };
    expect(deniedBody.error.code).toBe("BadRequest");
    expect(deniedBody.error.message).toBe("Cannot remove a team member who is the last owner of a shared channel.");
    expect(teamMembers().some((member) => member.member_id === bobMembership.member_id)).toBe(true);
    expect(bobChannelMember()?.roles).toEqual(["owner"]);

    const alice = userOid(ms, "alice@contoso.com");
    expect(
      (
        await api(app, "POST", `${channelPath("shared-guard-team", sharedId)}/members`, {
          token: bobToken,
          body: memberBody(alice, ["owner"]),
        })
      ).status,
    ).toBe(201);

    expect((await removeBob()).status).toBe(204);
    expect(teamMembers().some((member) => member.member_id === bobMembership.member_id)).toBe(false);
    expect(bobChannelMember()).toBeUndefined();
    expect(
      sharedMembers()
        .filter((member) => member.roles.includes("owner"))
        .map((member) => member.email),
    ).toEqual(["alice@contoso.com"]);

    expect(
      (await api(app, "DELETE", channelPath("shared-guard-team", deletableId), { token: carolToken })).status,
    ).toBe(204);
    expect(ms.channels.findOneBy("channel_id", deletableId)).toBeUndefined();
  });

  it("restricts privileged chat role assignment to chat owners", async () => {
    const carolSeed = { email: "carol@contoso.com", name: "Carol" };
    const daveSeed = { email: "dave@contoso.com", name: "Dave" };
    const { app, store } = createMicrosoftTestApp({
      users: [ALICE, BOB, carolSeed, daveSeed],
      oauth_clients: [seedClient("chat-role-app")],
    });
    const ms = getMicrosoftStore(store);
    const alice = userOid(ms, "alice@contoso.com");
    const bob = userOid(ms, "bob@contoso.com");
    const carol = userOid(ms, "carol@contoso.com");
    const dave = userOid(ms, "dave@contoso.com");
    const testuser = userOid(ms, "testuser@outlook.com");
    const aliceToken = await delegatedToken(app, "alice@contoso.com", "Chat.ReadWrite", "chat-role-app");
    const created = await apiJson<{ id: string }>(app, "POST", "/v1.0/chats", {
      token: aliceToken,
      body: { chatType: "group", members: [memberBody(alice, ["owner"]), memberBody(bob, [])] },
    });
    expect(created.status).toBe(201);
    const membersPath = `${chatPath(created.data.id)}/members`;
    const chatMembers = () => ms.chatMembers.findBy("chat_id", created.data.id);
    const bobToken = await delegatedToken(app, "bob@contoso.com", "Chat.ReadWrite", "chat-role-app");

    for (const roles of [["owner"], ["Owner"], ["admin"]]) {
      const denied = await apiJson<{ error: { code: string; message: string } }>(app, "POST", membersPath, {
        token: bobToken,
        body: { userId: carol, roles },
      });
      expect(denied.status).toBe(403);
      expect(denied.data.error.code).toBe("ErrorAccessDenied");
      expect(denied.data.error.message).toBe("Only chat owners can assign owner or privileged roles.");
      expect(chatMembers().some((member) => member.user_oid === carol)).toBe(false);
    }

    const guest = await apiJson<{ roles: string[] }>(app, "POST", membersPath, {
      token: bobToken,
      body: { userId: carol, roles: ["Guest"] },
    });
    expect(guest.status).toBe(201);
    expect(guest.data.roles).toEqual(["guest"]);

    const plain = await apiJson<{ roles: string[] }>(app, "POST", membersPath, {
      token: bobToken,
      body: { userId: testuser, roles: [] },
    });
    expect(plain.status).toBe(201);
    expect(plain.data.roles).toEqual([]);

    const carolToken = await delegatedToken(app, "carol@contoso.com", "Chat.ReadWrite", "chat-role-app");
    const aliceMembership = chatMembers().find((member) => member.user_oid === alice)!;
    const deniedRemoval = await apiJson<{ error: { code: string; message: string } }>(
      app,
      "DELETE",
      `${membersPath}/${aliceMembership.member_id}`,
      { token: carolToken },
    );
    expect(deniedRemoval.status).toBe(403);
    expect(deniedRemoval.data.error.code).toBe("ErrorAccessDenied");
    expect(deniedRemoval.data.error.message).toBe("Only chat owners can remove other chat members.");

    const ownerAdded = await apiJson<{ roles: string[]; userId: string }>(app, "POST", membersPath, {
      token: aliceToken,
      body: { userId: dave, roles: ["owner"] },
    });
    expect(ownerAdded.status).toBe(201);
    expect(ownerAdded.data.roles).toEqual(["owner"]);
    expect(ownerAdded.data.userId).toBe(dave);
    expect(
      chatMembers()
        .filter((member) => member.roles.includes("owner"))
        .map((member) => member.user_oid)
        .sort(),
    ).toEqual([alice, dave].sort());
    expect(chatMembers().some((member) => member.user_oid === bob)).toBe(true);
  });
});
