import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Store } from "@emulators/core";
import { seedFromConfig, type MicrosoftSeedConfig } from "../index.js";
import { getMicrosoftStore } from "../store.js";
import {
  dispatchBotActivity,
  dispatchGraphChangeNotifications,
  MAX_CALLBACK_RESPONSE_BYTES,
  postValidatedCallback,
} from "../notifications.js";
import { insertTeamMember } from "../helpers.js";
import { BASE, closeActiveServers, startRawServer, startReceiver } from "./test-helpers.js";

const dnsLookupMock = vi.hoisted(() => vi.fn());

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return {
    ...actual,
    lookup: (...args: Parameters<typeof actual.lookup>) =>
      dnsLookupMock.getMockImplementation() ? dnsLookupMock(...args) : actual.lookup(...args),
  };
});

const TENANT_ID = "9188040d-6c67-4c5b-b112-36a304b66dad";

afterEach(async () => {
  dnsLookupMock.mockReset();
  await closeActiveServers();
});

function createStore(seedConfig?: MicrosoftSeedConfig) {
  const store = new Store();
  seedFromConfig(store, BASE, seedConfig ?? {});
  return store;
}

describe("Microsoft Graph notifications", () => {
  it("rejects private, metadata, and rebinding callback destinations", async () => {
    const privateStore = createStore({
      allowed_callback_hosts: ["10.0.0.5", "169.254.169.254"],
    });
    const privateResult = await postValidatedCallback(privateStore, "http://10.0.0.5:8080/hook", {
      headers: {},
      timeoutMs: 50,
    });
    expect(privateResult.ok).toBe(false);
    if (!privateResult.ok) {
      expect(privateResult.kind).toBe("request");
    }

    const metadataResult = await postValidatedCallback(privateStore, "http://169.254.169.254/latest/meta-data", {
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
    const unallowlisted = createStore();
    dnsLookupMock
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
    const rebindResult = await postValidatedCallback(unallowlisted, `http://rebind.test:${rebindTrap.port}/hook`, {
      headers: {},
      timeoutMs: 100,
    });
    expect(rebindResult.ok).toBe(false);
    expect(dnsLookupMock).toHaveBeenCalledTimes(1);
    expect(rebindTrap.received).toHaveLength(0);
  });

  it("rejects redirects from callback receivers", async () => {
    const redirectServer = await startReceiver(() => ({
      status: 302,
      headers: { Location: "http://127.0.0.1:1/private" },
      body: "",
    }));
    const store = createStore({ allowed_callback_hosts: ["127.0.0.1"] });
    const result = await postValidatedCallback(store, `${redirectServer.url}/redir`, {
      headers: {},
      timeoutMs: 500,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe("request");
      expect(result.error).toBe("Redirects are not allowed.");
    }
  });

  it("allows allowlisted IPv6 callback destinations", async () => {
    const receiver = await startReceiver((req) => {
      const vt = new URL(req.url, "http://[::1]").searchParams.get("validationToken");
      return vt
        ? {
            status: 200,
            headers: { "Content-Type": "text/plain" },
            body: vt,
          }
        : { status: 202, body: "" };
    }, "::1");

    const blocked = await postValidatedCallback(createStore(), `${receiver.url}/hook`, {
      headers: {},
      timeoutMs: 500,
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.kind).toBe("validation");
    }

    const store = createStore({
      allowed_callback_hosts: [`[::1]:${receiver.port}`],
    });
    const allowed = await postValidatedCallback(store, `${receiver.url}/hook`, {
      headers: {},
      timeoutMs: 500,
    });
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.status).toBe(202);
    }
  });

  it.each(["fec0::1", "64:ff9b::127.0.0.1", "2001:db8::1", "2002:7f00:1::1"])(
    "rejects the non-global IPv6 callback destination %s by default",
    async (address) => {
      const result = await postValidatedCallback(createStore(), `http://[${address}]/hook`, {
        headers: {},
        timeoutMs: 50,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe("validation");
      }
    },
  );

  it("delivers Graph change notifications for matching subscriptions", async () => {
    const receiver = await startReceiver(() => ({ status: 202, body: "" }));
    const store = createStore({
      allowed_callback_hosts: [`127.0.0.1:${receiver.port}`],
    });
    const ms = getMicrosoftStore(store);
    ms.subscriptions.insert({
      subscription_id: "sub-1",
      resource: "teams/team-1/channels/19:general@thread.tacv2/messages",
      change_type: "created",
      notification_url: `${receiver.url}/notify`,
      client_state: "secret-state",
      expiration_date_time: new Date(Date.now() + 3600_000).toISOString(),
      tenant_id: TENANT_ID,
    });
    const message = ms.teamsMessages.insert({
      message_id: "msg-1",
      scope_type: "channel",
      team_id: "team-1",
      channel_id: "19:general@thread.tacv2",
      reply_to_id: null,
      message_type: "message",
      subject: null,
      body: { contentType: "text", content: "Notify me" },
      from_user_oid: "user-1",
      from_display_name: "Alice",
      attachments: [],
      mentions: [],
      reactions: [],
      deleted: false,
      last_modified_at: null,
      last_edited_at: null,
      etag: '"msg-1"',
    });

    dispatchGraphChangeNotifications(store, message, "created");

    await vi.waitFor(() => {
      expect(ms.deliveries.all()).toHaveLength(1);
    });
    expect(receiver.received).toHaveLength(1);
    const payload = JSON.parse(receiver.received[0]!.body) as {
      value: Array<{
        subscriptionId: string;
        changeType: string;
        clientState: string;
        resource: string;
        resourceData: { "@odata.id": string; id: string };
      }>;
    };
    expect(payload.value[0]!.subscriptionId).toBe("sub-1");
    expect(payload.value[0]!.changeType).toBe("created");
    expect(payload.value[0]!.clientState).toBe("secret-state");
    expect(payload.value[0]!.resource).toBe("teams('team-1')/channels('19:general@thread.tacv2')/messages('msg-1')");
    expect(payload.value[0]!.resourceData["@odata.id"]).toBe(payload.value[0]!.resource);
    expect(payload.value[0]!.resourceData.id).toBe("msg-1");

    const delivery = ms.deliveries.all()[0]!;
    expect(delivery.kind).toBe("graph_notification");
    expect(delivery.success).toBe(true);
    expect(delivery.status_code).toBe(202);
  });

  it("delivers user chat subscriptions for the user's chats inside the subscribed tenant", async () => {
    const receiver = await startReceiver(() => ({ status: 202, body: "" }));
    const store = createStore({
      allowed_callback_hosts: [`127.0.0.1:${receiver.port}`],
      users: [
        { email: "alice@contoso.com", name: "Alice" },
        { email: "bob@contoso.com", name: "Bob" },
      ],
    });
    const ms = getMicrosoftStore(store);
    const alice = ms.users.findOneBy("email", "alice@contoso.com")!;
    const bob = ms.users.findOneBy("email", "bob@contoso.com")!;
    const notificationUrl = `${receiver.url}/notify`;
    const expires = new Date(Date.now() + 3600_000).toISOString();
    const aliceChat = "19:alice-chat@thread.v2";
    const bobChat = "19:bob-chat@thread.v2";
    const foreignChat = "19:foreign-chat@thread.v2";

    const insertChat = (chatId: string, tenantId: string) =>
      ms.chats.insert({
        chat_id: chatId,
        chat_type: "group",
        topic: null,
        tenant_id: tenantId,
        last_updated_at: new Date().toISOString(),
      });
    const insertMember = (chatId: string, user: typeof alice) =>
      ms.chatMembers.insert({
        member_id: `${chatId}-${user.oid}`,
        chat_id: chatId,
        user_oid: user.oid,
        display_name: user.name,
        email: user.email,
        roles: ["owner"],
      });

    insertChat(aliceChat, TENANT_ID);
    insertChat(bobChat, TENANT_ID);
    insertChat(foreignChat, "tenant-b");
    insertMember(aliceChat, alice);
    insertMember(bobChat, bob);
    insertMember(foreignChat, alice);

    for (const [subscriptionId, userId, creatorOid] of [
      ["sub-alice-chats", alice.oid, alice.oid],
      ["sub-bob-chats", bob.oid, alice.oid],
    ] as const) {
      ms.subscriptions.insert({
        subscription_id: subscriptionId,
        resource: `users/${userId}/chats/getAllMessages`,
        change_type: "created",
        notification_url: notificationUrl,
        expiration_date_time: expires,
        creator_oid: creatorOid,
        tenant_id: TENANT_ID,
      });
    }

    const insertMessage = (messageId: string, chatId: string) =>
      ms.teamsMessages.insert({
        message_id: messageId,
        scope_type: "chat",
        chat_id: chatId,
        reply_to_id: null,
        message_type: "message",
        subject: null,
        body: { contentType: "text", content: messageId },
        from_user_oid: alice.oid,
        from_display_name: "Alice",
        attachments: [],
        mentions: [],
        reactions: [],
        deleted: false,
        last_modified_at: null,
        last_edited_at: null,
        etag: `"${messageId}"`,
      });
    const deliveredIds = () =>
      receiver.received.map(
        (entry) => (JSON.parse(entry.body) as { value: Array<{ subscriptionId: string }> }).value[0]!.subscriptionId,
      );

    dispatchGraphChangeNotifications(store, insertMessage("msg-alice-chat", aliceChat), "created");

    await vi.waitFor(() => {
      expect(receiver.received).toHaveLength(1);
    });
    expect(deliveredIds()).toEqual(["sub-alice-chats"]);

    dispatchGraphChangeNotifications(store, insertMessage("msg-bob-chat", bobChat), "created");
    dispatchGraphChangeNotifications(store, insertMessage("msg-foreign-chat", foreignChat), "created");

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(receiver.received).toHaveLength(1);
    expect(ms.deliveries.all()).toHaveLength(1);
  });

  it("delivers channel message subscriptions for roots and replies", async () => {
    const receiver = await startReceiver(() => ({ status: 202, body: "" }));
    const store = createStore({
      allowed_callback_hosts: [`127.0.0.1:${receiver.port}`],
    });
    const ms = getMicrosoftStore(store);
    const channelId = "19:general@thread.tacv2";
    ms.teams.insert({
      team_id: "team-1",
      display_name: "Team One",
      description: "",
      visibility: "private",
      tenant_id: TENANT_ID,
      is_archived: false,
    });
    ms.subscriptions.insert({
      subscription_id: "sub-channel-messages",
      resource: `teams/team-1/channels/${channelId}/messages`,
      change_type: "created",
      notification_url: `${receiver.url}/notify`,
      expiration_date_time: new Date(Date.now() + 3600_000).toISOString(),
      tenant_id: TENANT_ID,
    });

    const insertMessage = (messageId: string, replyToId: string | null) =>
      ms.teamsMessages.insert({
        message_id: messageId,
        scope_type: "channel",
        team_id: "team-1",
        channel_id: channelId,
        reply_to_id: replyToId,
        message_type: "message",
        subject: null,
        body: { contentType: "text", content: messageId },
        from_user_oid: "user-1",
        from_display_name: "Alice",
        attachments: [],
        mentions: [],
        reactions: [],
        deleted: false,
        last_modified_at: null,
        last_edited_at: null,
        etag: `"${messageId}"`,
      });

    dispatchGraphChangeNotifications(store, insertMessage("root-1", null), "created");
    await vi.waitFor(() => {
      expect(receiver.received).toHaveLength(1);
    });

    dispatchGraphChangeNotifications(store, insertMessage("reply-1", "root-1"), "created");
    await vi.waitFor(() => {
      expect(receiver.received).toHaveLength(2);
    });

    const odataIds = receiver.received.map(
      (entry) =>
        (JSON.parse(entry.body) as { value: Array<{ resourceData: { "@odata.id": string } }> }).value[0]!.resourceData[
          "@odata.id"
        ],
    );
    expect(odataIds).toEqual([
      `teams('team-1')/channels('${channelId}')/messages('root-1')`,
      `teams('team-1')/channels('${channelId}')/messages('root-1')/replies('reply-1')`,
    ]);
  });

  it("ignores subscription resources outside the five Graph chatMessage scopes", async () => {
    const receiver = await startReceiver(() => ({ status: 202, body: "" }));
    const store = createStore({
      allowed_callback_hosts: [`127.0.0.1:${receiver.port}`],
    });
    const ms = getMicrosoftStore(store);
    const channelId = "19:general@thread.tacv2";
    const expires = new Date(Date.now() + 3600_000).toISOString();

    for (const [subscriptionId, resource] of [
      ["sub-team-aggregate", "teams/team-1/channels/getAllMessages"],
      ["sub-replies", `teams/team-1/channels/${channelId}/messages/root-1/replies`],
    ] as const) {
      ms.subscriptions.insert({
        subscription_id: subscriptionId,
        resource,
        change_type: "created",
        notification_url: `${receiver.url}/notify`,
        expiration_date_time: expires,
        tenant_id: TENANT_ID,
      });
    }

    const insertMessage = (messageId: string, replyToId: string | null) =>
      ms.teamsMessages.insert({
        message_id: messageId,
        scope_type: "channel",
        team_id: "team-1",
        channel_id: channelId,
        reply_to_id: replyToId,
        message_type: "message",
        subject: null,
        body: { contentType: "text", content: messageId },
        from_user_oid: "user-1",
        from_display_name: "Alice",
        attachments: [],
        mentions: [],
        reactions: [],
        deleted: false,
        last_modified_at: null,
        last_edited_at: null,
        etag: `"${messageId}"`,
      });

    dispatchGraphChangeNotifications(store, insertMessage("root-1", null), "created");
    dispatchGraphChangeNotifications(store, insertMessage("reply-1", "root-1"), "created");

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(receiver.received).toHaveLength(0);
    expect(ms.deliveries.all()).toHaveLength(0);
  });

  it("filters delegated subscriptions to the creator's chat membership", async () => {
    const receiver = await startReceiver(() => ({ status: 202, body: "" }));
    const store = createStore({
      allowed_callback_hosts: [`127.0.0.1:${receiver.port}`],
      users: [
        { email: "alice@contoso.com", name: "Alice" },
        { email: "bob@contoso.com", name: "Bob" },
      ],
    });
    const ms = getMicrosoftStore(store);
    const alice = ms.users.findOneBy("email", "alice@contoso.com")!;
    const bob = ms.users.findOneBy("email", "bob@contoso.com")!;
    const memberChatId = "19:member-chat@thread.v2";
    const expires = new Date(Date.now() + 3600_000).toISOString();

    ms.chats.insert({
      chat_id: memberChatId,
      chat_type: "oneOnOne",
      topic: null,
      tenant_id: TENANT_ID,
      last_updated_at: new Date().toISOString(),
    });
    ms.chatMembers.insert({
      member_id: "member-bob",
      chat_id: memberChatId,
      user_oid: bob.oid,
      display_name: bob.name,
      email: bob.email,
      roles: ["owner"],
    });

    const subscribe = (subscription_id: string, resource: string, creator_oid: string) =>
      ms.subscriptions.insert({
        subscription_id,
        resource,
        change_type: "created",
        notification_url: `${receiver.url}/notify`,
        expiration_date_time: expires,
        creator_oid,
        tenant_id: TENANT_ID,
      });

    subscribe("sub-nonmember-chat", `chats/${memberChatId}/messages`, alice.oid);
    subscribe("sub-nonmember-all-chats", "chats/getAllMessages", alice.oid);
    subscribe("sub-nonmember-other-chat", "chats/19:other-chat@thread.v2/messages", alice.oid);
    subscribe("sub-member-chat", `chats/${memberChatId}/messages`, bob.oid);

    const message = ms.teamsMessages.insert({
      message_id: "msg-chat-1",
      scope_type: "chat",
      chat_id: memberChatId,
      reply_to_id: null,
      message_type: "message",
      subject: null,
      body: { contentType: "text", content: "Member only" },
      from_user_oid: bob.oid,
      from_display_name: "Bob",
      attachments: [],
      mentions: [],
      reactions: [],
      deleted: false,
      last_modified_at: null,
      last_edited_at: null,
      etag: '"msg-chat-1"',
    });

    dispatchGraphChangeNotifications(store, message, "created");

    await vi.waitFor(() => {
      expect(ms.deliveries.all()).toHaveLength(1);
    });
    expect(receiver.received).toHaveLength(1);
    const payload = JSON.parse(receiver.received[0]!.body) as {
      value: Array<{ subscriptionId: string }>;
    };
    expect(payload.value[0]!.subscriptionId).toBe("sub-member-chat");
    const deliveries = ms.deliveries.all();
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.success).toBe(true);
    expect(deliveries[0]!.target_url).toBe(`${receiver.url}/notify`);

    const channelId = "19:general@thread.tacv2";
    ms.channels.insert({
      channel_id: channelId,
      team_id: "team-1",
      display_name: "General",
      description: "",
      membership_type: "standard",
      is_archived: false,
    });
    insertTeamMember(ms, "team-1", alice, []);
    subscribe("sub-nonmember-team-wide", "teams/team-1/channels/getAllMessages", alice.oid);

    const channelMessage = ms.teamsMessages.insert({
      ...message,
      message_id: "msg-channel-1",
      scope_type: "channel",
      chat_id: undefined,
      team_id: "team-1",
      channel_id: channelId,
      etag: '"msg-channel-1"',
    });
    dispatchGraphChangeNotifications(store, channelMessage, "created");

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(receiver.received).toHaveLength(1);
    expect(ms.deliveries.all()).toHaveLength(1);
  });

  it("keeps notifications inside the tenant that owns the message", async () => {
    const receiver = await startReceiver(() => ({ status: 202, body: "" }));
    const store = createStore({
      allowed_callback_hosts: [`127.0.0.1:${receiver.port}`],
    });
    const ms = getMicrosoftStore(store);
    const expires = new Date(Date.now() + 3600_000).toISOString();
    const notificationUrl = `${receiver.url}/notify`;
    const teamId = "team-tenant-b";
    const channelId = "19:tenant-b@thread.tacv2";
    const chatId = "19:tenant-b-chat@thread.v2";

    ms.teams.insert({
      team_id: teamId,
      display_name: "Tenant B Team",
      description: "",
      visibility: "private",
      tenant_id: "tenant-b",
      is_archived: false,
    });
    ms.chats.insert({
      chat_id: chatId,
      chat_type: "group",
      topic: null,
      tenant_id: "tenant-b",
      last_updated_at: new Date().toISOString(),
    });

    for (const [subscriptionId, resource, tenantId] of [
      ["sub-a-teams", "teams/getAllMessages", "tenant-a"],
      ["sub-a-chats", "chats/getAllMessages", "tenant-a"],
      ["sub-b-teams", "teams/getAllMessages", "tenant-b"],
      ["sub-b-chats", "chats/getAllMessages", "tenant-b"],
    ] as const) {
      ms.subscriptions.insert({
        subscription_id: subscriptionId,
        resource,
        change_type: "created",
        notification_url: notificationUrl,
        expiration_date_time: expires,
        tenant_id: tenantId,
      });
    }

    const messageFields = {
      message_type: "message" as const,
      subject: null,
      from_user_oid: "user-1",
      from_display_name: "Bob",
      attachments: [],
      mentions: [],
      reactions: [],
      deleted: false,
      last_modified_at: null,
      last_edited_at: null,
    };

    dispatchGraphChangeNotifications(
      store,
      ms.teamsMessages.insert({
        ...messageFields,
        message_id: "msg-tenant-b-channel",
        scope_type: "channel",
        team_id: teamId,
        channel_id: channelId,
        reply_to_id: null,
        body: { contentType: "text", content: "tenant b channel" },
        etag: '"msg-tenant-b-channel"',
      }),
      "created",
    );
    dispatchGraphChangeNotifications(
      store,
      ms.teamsMessages.insert({
        ...messageFields,
        message_id: "msg-tenant-b-chat",
        scope_type: "chat",
        chat_id: chatId,
        reply_to_id: null,
        body: { contentType: "text", content: "tenant b chat" },
        etag: '"msg-tenant-b-chat"',
      }),
      "created",
    );

    await vi.waitFor(() => {
      expect(receiver.received).toHaveLength(2);
    });
    const subscriptionIds = receiver.received
      .map((entry) => (JSON.parse(entry.body) as { value: Array<{ subscriptionId: string }> }).value[0]!.subscriptionId)
      .sort();
    expect(subscriptionIds).toEqual(["sub-b-chats", "sub-b-teams"]);
  });

  it("accepts a callback response body exactly at the size cap", async () => {
    const store = createStore({ allowed_callback_hosts: ["127.0.0.1"] });
    const exact = await startReceiver(() => ({ status: 200, body: "12345678" }));
    const exactResult = await postValidatedCallback(store, `${exact.url}/hook`, {
      headers: {},
      timeoutMs: 500,
      maxResponseBytes: 8,
    });
    expect(exactResult.ok).toBe(true);
    if (exactResult.ok) expect(exactResult.text).toBe("12345678");
  });

  it.each([
    {
      transport: "chunked",
      respond: (res: ServerResponse) => {
        res.writeHead(200, { "Content-Type": "text/plain", "Transfer-Encoding": "chunked" });
        res.write("1234");
        res.write("56789");
        res.end();
      },
    },
    {
      transport: "Content-Length",
      respond: (res: ServerResponse) => {
        res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": "9" });
        res.end("123456789");
      },
    },
  ])("rejects a $transport callback response body that exceeds the byte cap", async ({ respond }) => {
    const store = createStore({ allowed_callback_hosts: ["127.0.0.1"] });
    const server = await startRawServer(respond);
    const result = await postValidatedCallback(store, `${server.url}/hook`, {
      headers: {},
      timeoutMs: 500,
      maxResponseBytes: 8,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe("request");
      expect(result.error).toContain("8-byte limit");
    }
  });
});

describe("Microsoft bot activity delivery", () => {
  const activity = { type: "message", text: "hello" };

  function seedBot(store: Store, endpoint: string) {
    return getMicrosoftStore(store).bots.insert({
      app_id: "delivery-bot",
      app_secret: "delivery-secret",
      bot_id: "28:delivery-bot",
      name: "Delivery Bot",
      messaging_endpoint: endpoint,
      tenant_id: TENANT_ID,
    });
  }

  it("blocks a bot messaging endpoint that is not allowlisted", async () => {
    const receiver = await startReceiver(() => ({ status: 200, body: JSON.stringify({ ok: true }) }));
    const store = createStore();
    const bot = seedBot(store, `${receiver.url}/api/messages`);

    const result = await dispatchBotActivity(store, BASE, bot, activity);

    expect(result.success).toBe(false);
    expect(result.status_code).toBeNull();
    expect(receiver.received).toHaveLength(0);
    const deliveries = getMicrosoftStore(store).deliveries.all();
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.kind).toBe("bot_activity");
    expect(deliveries[0]!.success).toBe(false);
    expect(JSON.stringify(deliveries[0]!.response_body)).toContain("messaging_endpoint");
  });

  it("delivers a signed bot activity to an allowlisted messaging endpoint", async () => {
    const receiver = await startReceiver(() => ({ status: 200, body: JSON.stringify({ ok: true }) }));
    const store = createStore({ allowed_callback_hosts: ["127.0.0.1"] });
    const bot = seedBot(store, `${receiver.url}/api/messages`);

    const result = await dispatchBotActivity(store, BASE, bot, activity);

    expect(result.success).toBe(true);
    expect(result.status_code).toBe(200);
    expect(result.response_body).toEqual({ ok: true });
    expect(receiver.received).toHaveLength(1);
    const authorization = String(receiver.received[0]!.headers.authorization ?? "");
    expect(authorization.startsWith("Bearer ")).toBe(true);
  });

  it("fails a bot delivery whose response exceeds the size cap", async () => {
    const payload = "x".repeat(MAX_CALLBACK_RESPONSE_BYTES + 1);
    const receiver = await startRawServer((res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.write(payload.slice(0, 32768));
      res.write(payload.slice(32768));
      res.end();
    });
    const store = createStore({ allowed_callback_hosts: ["127.0.0.1"] });
    const bot = seedBot(store, `${receiver.url}/api/messages`);

    const result = await dispatchBotActivity(store, BASE, bot, activity);

    expect(result.success).toBe(false);
    expect(JSON.stringify(result.response_body)).toContain("65536-byte limit");
    const deliveries = getMicrosoftStore(store).deliveries.all();
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.kind).toBe("bot_activity");
    expect(deliveries[0]!.success).toBe(false);
  });
});
