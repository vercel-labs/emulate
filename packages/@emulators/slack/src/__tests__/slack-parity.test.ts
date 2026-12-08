import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateSlackId } from "../helpers.js";
import { dispatchSlackEvent } from "../events.js";
import { getSlackStore, seedFromConfig } from "../index.js";
import {
  authHeaders,
  captureFetchRequests,
  createSlackTestApp,
  slackTestBaseUrl as base,
  slackTestToken,
  type SlackTestApp,
} from "./helpers.js";

const appId = "A_SCOPED_APP";
const botId = "B_SCOPED_APP";
const botUserId = "U_SCOPED_APP";
const requestUrl = "https://events.example/slack";

const actionBlocks = [
  { type: "actions", elements: [{ type: "button", action_id: "open", text: { type: "plain_text", text: "Open" } }] },
];

async function post(
  setup: SlackTestApp,
  method: string,
  payload: Record<string, unknown> = {},
  token = slackTestToken,
) {
  const response = await setup.app.request(`${base}/${method}`, {
    method: "POST",
    headers: { ...authHeaders(), Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  return (await response.json()) as Record<string, any>;
}

function seedEventApp(
  setup: SlackTestApp,
  eventSubscriptions?: { request_url: string; bot_events?: string[]; signing_secret?: string },
) {
  seedFromConfig(setup.store, base, {
    users: [{ name: "bob" }],
    // The control route only accepts tokens the emulator issued, so the shared test token needs a record.
    tokens: [{ token: slackTestToken, user_id: "U000000001" }],
    oauth_apps: [
      {
        app_id: appId,
        client_id: "scoped-app",
        client_secret: "scoped-secret",
        name: "Scoped App",
        redirect_uris: [],
        bot_id: botId,
        bot_user_id: botUserId,
        bot_name: "scoped-bot",
        ...(eventSubscriptions ? { event_subscriptions: eventSubscriptions } : {}),
      },
    ],
  });
}

function eventBodies(requests: Array<{ init: RequestInit }>) {
  return requests.map((request) => JSON.parse(String(request.init.body)) as Record<string, any>);
}

describe("Slack app event subscriptions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("routes message.channels and message.im to the matching app subscription", async () => {
    const setup = createSlackTestApp();
    seedEventApp(setup, { request_url: requestUrl, bot_events: ["message.channels"] });
    const capture = captureFetchRequests();
    const ss = getSlackStore(setup.store);
    const general = ss.channels.findOneBy("name", "general")!;
    const bob = ss.users.findOneBy("name", "bob")!;

    expect(
      await post(setup, "api/conversations.invite", { channel: general.channel_id, users: botUserId }),
    ).toMatchObject({ ok: true });
    expect(
      await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: "in channel" }),
    ).toMatchObject({ ok: true });
    expect(capture.requests).toHaveLength(1);
    expect(capture.requests[0]!.url).toBe(requestUrl);
    expect(eventBodies(capture.requests)[0]).toMatchObject({
      api_app_id: appId,
      authorizations: [expect.objectContaining({ user_id: botUserId, is_bot: true })],
      event: { type: "message", channel_type: "channel", text: "in channel" },
    });

    const dm = await post(setup, "api/conversations.open", { users: bob.user_id });
    expect(dm.ok).toBe(true);
    expect(
      await post(setup, "api/chat.postMessage", { channel: dm.channel.id, text: "channel-only app" }),
    ).toMatchObject({ ok: true });
    expect(capture.requests).toHaveLength(1);

    const updated = await post(setup, `_slack/apps/${appId}/event-subscriptions`, {
      request_url: requestUrl,
      bot_events: ["message.im"],
    });
    expect(updated).toMatchObject({ ok: true, event_subscriptions: { request_url: requestUrl } });

    const botDm = await post(setup, "api/conversations.open", { users: botUserId });
    expect(
      await post(setup, "api/chat.postMessage", { channel: botDm.channel.id, text: "direct message" }),
    ).toMatchObject({
      ok: true,
    });
    expect(capture.requests).toHaveLength(2);
    expect(eventBodies(capture.requests)[1]).toMatchObject({
      api_app_id: appId,
      event: { type: "message", channel_type: "im", text: "direct message" },
    });
  });

  it("does not deliver message.im for a DM between two people to an app that is not a member", async () => {
    const setup = createSlackTestApp();
    seedEventApp(setup, { request_url: requestUrl, bot_events: ["message.im"] });
    const capture = captureFetchRequests();
    const ss = getSlackStore(setup.store);
    const bob = ss.users.findOneBy("name", "bob")!;

    const humanDm = await post(setup, "api/conversations.open", { users: bob.user_id });
    expect(
      await post(setup, "api/chat.postMessage", { channel: humanDm.channel.id, text: "humans only" }),
    ).toMatchObject({
      ok: true,
    });
    expect(capture.requests).toHaveLength(0);

    const botDm = await post(setup, "api/conversations.open", { users: botUserId });
    expect(await post(setup, "api/chat.postMessage", { channel: botDm.channel.id, text: "bot present" })).toMatchObject(
      {
        ok: true,
      },
    );
    expect(capture.requests).toHaveLength(1);
    expect(eventBodies(capture.requests)[0]!.event).toMatchObject({ channel_type: "im", text: "bot present" });
  });

  it("matches app_mention by subscription name and prefixes it with the app id", async () => {
    const setup = createSlackTestApp();
    seedEventApp(setup, { request_url: requestUrl, bot_events: ["app_mention"] });
    const capture = captureFetchRequests();
    const ss = getSlackStore(setup.store);
    const general = ss.channels.findOneBy("name", "general")!;
    await post(setup, "api/conversations.invite", { channel: general.channel_id, users: botUserId });

    expect(
      await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: `hey <@${botUserId}>` }),
    ).toMatchObject({ ok: true });
    expect(capture.requests).toHaveLength(1);
    expect(eventBodies(capture.requests)[0]).toMatchObject({ api_app_id: appId, event: { type: "app_mention" } });
  });

  it("updates the request URL through the control route, validates schemes, and removes it", async () => {
    const setup = createSlackTestApp();
    seedEventApp(setup);
    const ss = getSlackStore(setup.store);
    const general = ss.channels.findOneBy("name", "general")!;
    const capture = captureFetchRequests();
    await post(setup, "api/conversations.invite", { channel: general.channel_id, users: botUserId });

    for (const invalid of [
      "javascript:alert(1)",
      "ftp://events.example/slack",
      "not a url",
      "https://user:pass@events.example",
    ]) {
      expect(await post(setup, `_slack/apps/${appId}/event-subscriptions`, { request_url: invalid })).toMatchObject({
        ok: false,
        error: "invalid_request_url",
      });
    }
    expect(await post(setup, "_slack/apps/A_UNKNOWN/event-subscriptions", { request_url: requestUrl })).toMatchObject({
      ok: false,
      error: "app_not_found",
    });

    expect(await post(setup, `_slack/apps/${appId}/event-subscriptions`, { request_url: requestUrl })).toMatchObject({
      ok: true,
    });
    expect(
      await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: "all events" }),
    ).toMatchObject({
      ok: true,
    });
    expect(capture.requests).toHaveLength(1);

    const response = await setup.app.request(`${base}/_slack/apps/${appId}/event-subscriptions`, {
      method: "DELETE",
      headers: authHeaders(),
    });
    expect((await response.json()) as Record<string, any>).toEqual({ ok: true });
    expect(await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: "removed" })).toMatchObject({
      ok: true,
    });
    expect(capture.requests).toHaveLength(1);
    expect(ss.oauthApps.findOneBy("app_id", appId)!.event_subscriptions).toBeUndefined();
  });

  it("signs each app callback with its own subscription secret", async () => {
    const setup = createSlackTestApp();
    const appSecret = "app-event-secret";
    seedEventApp(setup, { request_url: requestUrl, bot_events: ["message"], signing_secret: appSecret });
    const capture = captureFetchRequests();
    const ss = getSlackStore(setup.store);
    const general = ss.channels.findOneBy("name", "general")!;
    await post(setup, "api/conversations.invite", { channel: general.channel_id, users: botUserId });

    await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: "signed app event" });
    const request = capture.requests[0]!;
    const headers = request.init.headers as Record<string, string>;
    expect(headers["X-Slack-Signature"]).toBe(
      `v0=${createHmac("sha256", appSecret)
        .update(`v0:${headers["X-Slack-Request-Timestamp"]}:${request.init.body}`)
        .digest("hex")}`,
    );
  });

  it("rejects invalid request URLs in seed config and keeps legacy message subscriptions unfiltered", async () => {
    const setup = createSlackTestApp();
    seedFromConfig(setup.store, base, { users: [{ name: "bob" }] });
    expect(() =>
      seedFromConfig(setup.store, base, {
        oauth_apps: [
          {
            client_id: "bad-url",
            client_secret: "secret",
            name: "Bad URL",
            redirect_uris: [],
            event_subscriptions: { request_url: "file:///etc/passwd" },
          },
        ],
      }),
    ).toThrow(/absolute http/);
    expect(() => seedFromConfig(setup.store, base, { response_url_base: "ftp://hooks.example" })).toThrow(
      /absolute http/,
    );

    const capture = captureFetchRequests();
    setup.webhooks.register({ url: "https://legacy.example/slack", events: ["message"], active: true, owner: "slack" });
    const ss = getSlackStore(setup.store);
    const bob = ss.users.findOneBy("name", "bob")!;
    const dm = await post(setup, "api/conversations.open", { users: bob.user_id });
    await post(setup, "api/chat.postMessage", { channel: dm.channel.id, text: "legacy copy" });
    expect(capture.requests).toHaveLength(1);
  });

  it("requires an issued credential that may manage the app", async () => {
    const setup = createSlackTestApp();
    seedEventApp(setup, { request_url: requestUrl });
    const ss = getSlackStore(setup.store);
    const bob = ss.users.findOneBy("name", "bob")!;
    seedFromConfig(setup.store, base, {
      tokens: [
        { token: "xoxb-other-app", user_id: bob.user_id, app_id: "A_OTHER_APP", client_id: "other-app" },
        { token: "xoxb-scoped-app", user_id: botUserId, app_id: appId, client_id: "scoped-app", type: "bot" },
      ],
    });
    const set = async (token?: string, payload: Record<string, unknown> = { request_url: requestUrl }) => {
      const response = await setup.app.request(`${base}/_slack/apps/${appId}/event-subscriptions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(payload),
      });
      return response.json();
    };
    const remove = async (token?: string) => {
      const response = await setup.app.request(`${base}/_slack/apps/${appId}/event-subscriptions`, {
        method: "DELETE",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      return response.json();
    };

    expect(await set()).toEqual({ ok: false, error: "not_authed" });
    expect(await set("xoxb-unissued")).toEqual({ ok: false, error: "invalid_auth" });
    expect(await set("xoxb-other-app")).toEqual({ ok: false, error: "not_authorized" });
    expect(await set("xoxb-scoped-app")).toMatchObject({ ok: true });
    expect(await set(slackTestToken)).toMatchObject({ ok: true });

    setup.store.setData("slack.revoked_tokens", new Set([slackTestToken]));
    expect(await set(slackTestToken)).toEqual({ ok: false, error: "token_revoked" });
    setup.store.setData("slack.invalidated_tokens", new Set(["xoxb-scoped-app"]));
    expect(await set("xoxb-scoped-app")).toEqual({ ok: false, error: "invalid_auth" });

    expect(await remove()).toEqual({ ok: false, error: "not_authed" });
    expect(await remove("xoxb-unissued")).toEqual({ ok: false, error: "invalid_auth" });
    expect(await remove("xoxb-other-app")).toEqual({ ok: false, error: "not_authorized" });
    setup.store.setData("slack.revoked_tokens", new Set());
    setup.store.setData("slack.invalidated_tokens", new Set());
    expect(await remove(slackTestToken)).toEqual({ ok: true });
  });

  it("does not let the development fallback principal manage subscriptions", async () => {
    const setup = createSlackTestApp(base, { fallbackUser: { login: "U000000001", id: 1, scopes: [] } });
    seedEventApp(setup);
    expect(
      await post(setup, `_slack/apps/${appId}/event-subscriptions`, { request_url: requestUrl }, "xoxb-unissued"),
    ).toEqual({ ok: false, error: "invalid_auth" });
  });

  it("reports a signing secret without echoing it", async () => {
    const setup = createSlackTestApp();
    seedEventApp(setup);
    const response = await post(setup, `_slack/apps/${appId}/event-subscriptions`, {
      request_url: requestUrl,
      bot_events: ["message"],
      signing_secret: "app-signing-secret",
    });
    expect(response).toEqual({
      ok: true,
      event_subscriptions: {
        request_url: requestUrl,
        bot_events: ["message.channels", "message.groups", "message.im", "message.mpim"],
        has_signing_secret: true,
      },
    });
    expect(JSON.stringify(response)).not.toContain("app-signing-secret");
    expect(getSlackStore(setup.store).oauthApps.findOneBy("app_id", appId)!.event_subscriptions).toMatchObject({
      signing_secret: "app-signing-secret",
    });
  });

  it("rejects request URLs outside the allowed egress boundary", async () => {
    const setup = createSlackTestApp();
    seedEventApp(setup);
    const set = (request_url: string) => post(setup, `_slack/apps/${appId}/event-subscriptions`, { request_url });

    for (const invalid of [
      "http://0.0.0.0:3000/slack/events",
      "http://169.254.169.254/latest/meta-data",
      "http://[::ffff:169.254.169.254]/slack/events",
      "http://[::]/slack/events",
      "http://metadata.google.internal/computeMetadata/v1",
    ]) {
      expect(await set(invalid)).toEqual({ ok: false, error: "invalid_request_url" });
    }

    for (const valid of [
      "http://localhost:3000/slack/events",
      "http://127.0.0.1:3000/slack/events",
      "http://[::1]:3000/slack/events",
      "https://events.example/slack",
    ]) {
      expect(await set(valid)).toMatchObject({ ok: true });
    }

    seedFromConfig(setup.store, base, { event_subscription_allowed_origins: ["http://169.254.169.254"] });
    expect(await set("http://169.254.169.254/slack/events")).toMatchObject({ ok: true });
  });

  it("delivers conversation scoped events only to members of the conversation", async () => {
    const setup = createSlackTestApp();
    seedEventApp(setup, { request_url: requestUrl });
    const capture = captureFetchRequests();
    const created = await post(setup, "api/conversations.create", { name: "secret", is_private: true });
    const secretId = created.channel.id as string;
    const delivered = () => eventBodies(capture.requests);

    await post(setup, "api/chat.postMessage", { channel: secretId, text: "members only" });
    expect(delivered()).toEqual([]);

    await post(setup, "api/conversations.invite", { channel: secretId, users: botUserId });
    await post(setup, "api/chat.postMessage", { channel: secretId, text: "bot reads" });
    expect(delivered()).toEqual([
      expect.objectContaining({
        api_app_id: appId,
        event: expect.objectContaining({ type: "member_joined_channel", user: botUserId, channel: secretId }),
      }),
      expect.objectContaining({
        api_app_id: appId,
        event: expect.objectContaining({ type: "message", channel_type: "group", text: "bot reads" }),
      }),
    ]);

    await post(setup, "api/conversations.kick", { channel: secretId, user: botUserId });
    expect(delivered().map((body) => body.event.type)).toEqual([
      "member_joined_channel",
      "message",
      "member_left_channel",
      "group_left",
    ]);
    // The departing bot still learns about its own removal.
    expect(delivered()[2]!.event).toMatchObject({ type: "member_left_channel", user: botUserId, channel: secretId });
    expect(delivered()[3]!.event).toMatchObject({ type: "group_left", channel: secretId });

    await post(setup, "api/chat.postMessage", { channel: secretId, text: "after leaving" });
    expect(delivered()).toHaveLength(4);
  });

  it("delivers im_created to the app whose bot is in the new DM", async () => {
    const setup = createSlackTestApp();
    seedEventApp(setup, { request_url: requestUrl, bot_events: ["im_created"] });
    const capture = captureFetchRequests();
    const ss = getSlackStore(setup.store);
    const bob = ss.users.findOneBy("name", "bob")!;

    const humanDm = await post(setup, "api/conversations.open", { users: bob.user_id });
    expect(humanDm.ok).toBe(true);
    expect(capture.requests).toEqual([]);

    const botDm = await post(setup, "api/conversations.open", { users: botUserId });
    expect(capture.requests).toHaveLength(1);
    expect(eventBodies(capture.requests)[0]).toMatchObject({
      api_app_id: appId,
      event: { type: "im_created", channel: expect.objectContaining({ id: botDm.channel.id }) },
    });
  });

  it("redacts file shares the app cannot see", async () => {
    const setup = createSlackTestApp();
    seedEventApp(setup, { request_url: requestUrl, bot_events: ["file_shared"] });
    const capture = captureFetchRequests();
    const ss = getSlackStore(setup.store);
    const general = ss.channels.findOneBy("name", "general")!;
    const secret = (await post(setup, "api/conversations.create", { name: "private-files", is_private: true })).channel;
    const dm = await post(setup, "api/conversations.open", { users: ss.users.findOneBy("name", "bob")!.user_id });
    await post(setup, "api/conversations.invite", { channel: general.channel_id, users: botUserId });

    const sharedFile = {
      id: "F000000001",
      channels: [general.channel_id],
      groups: [secret.id],
      ims: [dm.channel.id],
      shares: {
        public: { [general.channel_id]: [{ ts: "1700000000.000001", channel_name: "general" }] },
        private: { [secret.id]: [{ ts: "1700000000.000002", channel_name: "private-files" }] },
      },
    };
    await dispatchSlackEvent(setup.store, setup.webhooks, "T000000001", {
      type: "file_shared",
      file_id: sharedFile.id,
      channel_id: general.channel_id,
      file: sharedFile,
    });

    expect(capture.requests).toHaveLength(1);
    expect(eventBodies(capture.requests)[0]).toMatchObject({
      api_app_id: appId,
      event: {
        type: "file_shared",
        channel_id: general.channel_id,
        file: {
          id: sharedFile.id,
          channels: [general.channel_id],
          groups: [],
          ims: [],
          shares: { public: { [general.channel_id]: [expect.objectContaining({ channel_name: "general" })] } },
        },
      },
    });

    // A share into a conversation without the bot is not delivered at all.
    await dispatchSlackEvent(setup.store, setup.webhooks, "T000000001", {
      type: "file_shared",
      file_id: sharedFile.id,
      channel_id: secret.id,
      file: { ...sharedFile, channels: [], groups: [secret.id] },
    });
    expect(capture.requests).toHaveLength(1);
  });

  it("withholds file activity for files the app cannot reach", async () => {
    const setup = createSlackTestApp();
    seedEventApp(setup, {
      request_url: requestUrl,
      bot_events: ["file_created", "file_shared", "file_deleted"],
    });
    const capture = captureFetchRequests();
    const secret = (await post(setup, "api/conversations.create", { name: "file-vault", is_private: true })).channel;

    const upload = async (filename: string, channelId?: string) => {
      const requested = await post(setup, "api/files.getUploadURLExternal", { filename, length: 5 });
      await setup.app.request(requested.upload_url, { method: "POST", body: "hello" });
      return post(setup, "api/files.completeUploadExternal", {
        files: [{ id: requested.file_id, title: filename }],
        ...(channelId ? { channel_id: channelId } : {}),
      });
    };

    // An upload nobody shared stays invisible, and so does its deletion.
    const unshared = await upload("notes.txt");
    expect(unshared).toMatchObject({ ok: true });
    expect(capture.requests).toEqual([]);
    expect(await post(setup, "api/files.delete", { file: unshared.files[0].id })).toMatchObject({ ok: true });
    expect(capture.requests).toEqual([]);

    // A file shared only into a private conversation without the bot is invisible as well.
    const hidden = await upload("secret.txt", secret.id);
    expect(hidden).toMatchObject({ ok: true });
    expect(await post(setup, "api/files.delete", { file: hidden.files[0].id })).toMatchObject({ ok: true });
    expect(capture.requests).toEqual([]);
  });

  it("delivers file activity for the app's channels with the other shares redacted", async () => {
    const setup = createSlackTestApp();
    seedEventApp(setup, {
      request_url: requestUrl,
      bot_events: ["file_created", "file_shared", "file_deleted"],
    });
    const capture = captureFetchRequests();
    const ss = getSlackStore(setup.store);
    const general = ss.channels.findOneBy("name", "general")!;
    const secret = (await post(setup, "api/conversations.create", { name: "file-vault", is_private: true })).channel;
    await post(setup, "api/conversations.invite", { channel: general.channel_id, users: botUserId });

    const requested = await post(setup, "api/files.getUploadURLExternal", { filename: "plan.txt", length: 5 });
    await setup.app.request(requested.upload_url, { method: "POST", body: "hello" });
    expect(
      await post(setup, "api/files.completeUploadExternal", {
        files: [{ id: requested.file_id, title: "Plan" }],
        channels: [general.channel_id, secret.id].join(","),
      }),
    ).toMatchObject({ ok: true });

    // The file really is shared into the private conversation, which the bot cannot see.
    expect(ss.files.findOneBy("file_id", requested.file_id)?.groups).toEqual([secret.id]);

    // The upload precedes the shares, so the app first learns about the file through the share it can see.
    const shared = eventBodies(capture.requests);
    expect(shared.map((body) => body.event.type)).toEqual(["file_shared"]);
    expect(shared[0]!.event).toMatchObject({
      channel_id: general.channel_id,
      file: { id: requested.file_id, channels: [general.channel_id], groups: [], ims: [] },
    });
    expect(JSON.stringify(shared)).not.toContain(secret.id);

    expect(await post(setup, "api/files.delete", { file: requested.file_id })).toMatchObject({ ok: true });
    const deleted = eventBodies(capture.requests).at(-1)!;
    expect(deleted.event).toMatchObject({
      type: "file_deleted",
      file: {
        id: requested.file_id,
        channels: [general.channel_id],
        groups: [],
        ims: [],
        shares: { public: { [general.channel_id]: [expect.objectContaining({ channel_name: "general" })] } },
      },
    });
    expect(JSON.stringify(deleted)).not.toContain(secret.id);
    expect(deleted.event.file.shares).toEqual({
      public: { [general.channel_id]: [expect.objectContaining({ channel_name: "general" })] },
    });
  });

  it("retires the previous subscription when the request URL changes", async () => {
    const setup = createSlackTestApp();
    seedEventApp(setup, { request_url: "https://events.example/one", bot_events: ["message.channels"] });
    const capture = captureFetchRequests();
    const ss = getSlackStore(setup.store);
    const general = ss.channels.findOneBy("name", "general")!;
    await post(setup, "api/conversations.invite", { channel: general.channel_id, users: botUserId });
    await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: "before the move" });
    const eventId = (setup.webhooks.getDeliveries().at(-1)!.payload as { event_id: string }).event_id;
    const [original] = setup.webhooks.getSubscriptions("slack", `slack-app:${appId}`);

    expect(
      await post(setup, `_slack/apps/${appId}/event-subscriptions`, {
        request_url: "https://events.example/two",
        bot_events: ["message.channels"],
      }),
    ).toMatchObject({ ok: true });

    const subscriptions = setup.webhooks.getSubscriptions("slack", `slack-app:${appId}`);
    expect(subscriptions).toHaveLength(2);
    const retired = subscriptions.find((subscription) => subscription.id === original!.id)!;
    const replacement = subscriptions.find((subscription) => subscription.id !== original!.id)!;
    expect(retired).toMatchObject({ active: false, url: "https://events.example/one" });
    expect(replacement).toMatchObject({ active: true, url: "https://events.example/two" });

    expect(await post(setup, "_slack/simulate/event-retry", { event_id: eventId })).toEqual({
      ok: false,
      error: "subscription_inactive",
    });
    expect(capture.requests.map((request) => request.url)).toEqual(["https://events.example/one"]);
  });

  it("does not follow a redirect from an app event receiver to a blocked destination", async () => {
    const received: string[] = [];
    const receiver = createServer((request, response) => {
      received.push(request.url ?? "");
      response.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
      response.end();
    });
    await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
    const { port } = receiver.address() as AddressInfo;
    const subscribed = `http://127.0.0.1:${port}/events`;
    const sent: string[] = [];
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      sent.push(String(input));
      return realFetch(input, init);
    });

    try {
      const setup = createSlackTestApp();
      seedEventApp(setup, { request_url: subscribed, bot_events: ["message.channels"] });
      const general = getSlackStore(setup.store).channels.findOneBy("name", "general")!;
      await post(setup, "api/conversations.invite", { channel: general.channel_id, users: botUserId });
      await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: "redirected" });

      expect(sent).toEqual([subscribed]);
      expect(received).toEqual(["/events"]);
      expect(setup.webhooks.getDeliveries().at(-1)).toMatchObject({ status_code: 302, success: false });
    } finally {
      await new Promise<void>((resolve, reject) => receiver.close((error) => (error ? reject(error) : resolve())));
    }
  });

  it("treats an explicit empty bot_events list as no subscriptions", async () => {
    const setup = createSlackTestApp();
    seedEventApp(setup, { request_url: requestUrl, bot_events: [] });
    const capture = captureFetchRequests();
    const ss = getSlackStore(setup.store);
    const general = ss.channels.findOneBy("name", "general")!;
    await post(setup, "api/conversations.invite", { channel: general.channel_id, users: botUserId });

    expect(ss.oauthApps.findOneBy("app_id", appId)!.event_subscriptions!.bot_events).toEqual([]);
    await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: "zero subscriptions" });
    expect(capture.requests).toEqual([]);

    expect(await post(setup, `_slack/apps/${appId}/event-subscriptions`, { request_url: requestUrl })).toMatchObject({
      ok: true,
      event_subscriptions: { bot_events: ["*"] },
    });
    await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: "every event" });
    expect(capture.requests).toHaveLength(1);

    for (const botEvents of [[""], ["  "], ["message.im", " "], [1], ""]) {
      expect(
        await post(setup, `_slack/apps/${appId}/event-subscriptions`, {
          request_url: requestUrl,
          bot_events: botEvents,
        }),
      ).toEqual({ ok: false, error: "invalid_arguments" });
    }
    expect(ss.oauthApps.findOneBy("app_id", appId)!.event_subscriptions!.bot_events).toEqual(["*"]);

    expect(
      await post(setup, `_slack/apps/${appId}/event-subscriptions`, { request_url: requestUrl, bot_events: [] }),
    ).toMatchObject({ ok: true, event_subscriptions: { bot_events: [] } });
    await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: "silent again" });
    expect(capture.requests).toHaveLength(1);
  });
});

describe("Slack bots.info metadata", () => {
  it("returns app_id, user_id, updated, and icons for an installed app bot", async () => {
    const setup = createSlackTestApp();
    seedEventApp(setup);
    const result = await post(setup, "api/bots.info", { bot: botId });
    expect(result).toMatchObject({
      ok: true,
      bot: { id: botId, name: "scoped-bot", app_id: appId, user_id: botUserId, deleted: false },
    });
    expect(result.bot.updated).toBeGreaterThan(0);
    expect(Number.isInteger(result.bot.updated)).toBe(true);
    expect(result.bot.icons).toEqual({ image_48: "" });
  });

  it("keeps same-name apps on separate bots", async () => {
    const setup = createSlackTestApp();
    const apps = [
      { app_id: "A_FIRST", client_id: "first", client_secret: "secret", name: "Support App", redirect_uris: [] },
      { app_id: "A_SECOND", client_id: "second", client_secret: "secret", name: "Support App", redirect_uris: [] },
    ];
    seedFromConfig(setup.store, base, { oauth_apps: apps });
    const ss = getSlackStore(setup.store);
    const bots = () => ss.bots.all().filter((bot) => bot.app_id === "A_FIRST" || bot.app_id === "A_SECOND");
    const [first, second] = bots();

    expect(bots()).toHaveLength(2);
    expect(first!.bot_id).not.toBe(second!.bot_id);
    expect(first!.user_id).not.toBe(second!.user_id);
    expect(first!.name).toBe(second!.name);
    expect(await post(setup, "api/bots.info", { bot: first!.bot_id })).toMatchObject({
      ok: true,
      bot: { id: first!.bot_id, app_id: "A_FIRST", user_id: first!.user_id },
    });
    expect(await post(setup, "api/bots.info", { bot: second!.bot_id })).toMatchObject({
      ok: true,
      bot: { id: second!.bot_id, app_id: "A_SECOND", user_id: second!.user_id },
    });

    seedFromConfig(setup.store, base, { oauth_apps: apps });
    expect(bots()).toHaveLength(2);
    expect(ss.bots.findOneBy("bot_id", first!.bot_id)!.app_id).toBe("A_FIRST");
    expect(ss.bots.findOneBy("bot_id", second!.bot_id)!.app_id).toBe("A_SECOND");
  });

  it("rejects reusing another app's bot identity", () => {
    const setup = createSlackTestApp();
    seedFromConfig(setup.store, base, {
      oauth_apps: [
        {
          app_id: "A_OWNER",
          client_id: "owner",
          client_secret: "secret",
          name: "Owner App",
          redirect_uris: [],
          bot_id: "B_OWNER",
          bot_user_id: "U_OWNER",
        },
      ],
    });

    expect(() =>
      seedFromConfig(setup.store, base, {
        oauth_apps: [
          {
            app_id: "A_THIEF",
            client_id: "thief",
            client_secret: "secret",
            name: "Thief",
            redirect_uris: [],
            bot_id: "B_OWNER",
          },
        ],
      }),
    ).toThrow(/already belongs to app A_OWNER/);

    expect(() =>
      seedFromConfig(setup.store, base, {
        oauth_apps: [
          {
            app_id: "A_THIEF",
            client_id: "thief",
            client_secret: "secret",
            name: "Thief",
            redirect_uris: [],
            bot_user_id: "U_OWNER",
          },
        ],
      }),
    ).toThrow(/already belongs to app A_OWNER/);
  });
});

describe("Slack response_url base", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function configure(setup: SlackTestApp, responseUrlBase?: string) {
    seedFromConfig(setup.store, base, {
      signing_secret: "local-secret",
      ...(responseUrlBase ? { response_url_base: responseUrlBase } : {}),
      oauth_apps: [
        {
          app_id: appId,
          client_id: "interactive",
          client_secret: "secret",
          name: "Interactive",
          redirect_uris: [],
          bot_id: botId,
          bot_user_id: botUserId,
          interactivity_url: "https://app.example/interactions",
        },
      ],
    });
  }

  function receiver() {
    const payloads: Array<Record<string, any>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init: RequestInit) => {
        payloads.push(JSON.parse(new URLSearchParams(String(init.body)).get("payload")!));
        return new Response("", { status: 200 });
      }),
    );
    return payloads;
  }

  async function click(setup: SlackTestApp) {
    const posted = await post(setup, "api/chat.postMessage", {
      channel: "general",
      text: "Choose",
      blocks: actionBlocks,
    });
    return post(setup, "_slack/simulate/block-actions", {
      channel: posted.channel,
      message_ts: posted.ts,
      action_id: "open",
      user: "admin",
    });
  }

  it("uses hooks.slack.com/actions ids and serves them on the emulator", async () => {
    const setup = createSlackTestApp();
    configure(setup, "https://hooks.slack.com");
    const payloads = receiver();
    const clicked = await click(setup);
    expect(clicked.ok).toBe(true);
    expect(payloads[0]!.response_url).toMatch(/^https:\/\/hooks\.slack\.com\/actions\/[0-9a-f-]{36}$/);

    const path = new URL(payloads[0]!.response_url).pathname;
    expect(await post(setup, path.slice(1), { text: "From hooks" }, "")).toEqual({ ok: true });
    expect(getSlackStore(setup.store).ephemeralMessages.all()[0]).toMatchObject({ text: "From hooks" });

    const responseId = path.split("/").pop();
    expect(await post(setup, `_slack/response/${responseId}`, { text: "Both routes" }, "")).toEqual({ ok: true });
  });

  it("keeps the local response path when no base is configured", async () => {
    const setup = createSlackTestApp();
    configure(setup);
    const payloads = receiver();
    await click(setup);
    expect(payloads[0]!.response_url).toMatch(new RegExp(`^${base}/_slack/response/[0-9a-f-]{36}$`));
  });

  it("keeps a reverse-proxy path prefix when no base is configured", async () => {
    for (const proxyBase of ["https://proxy.example.com/slack", "https://proxy.example.com/slack/"]) {
      const setup = createSlackTestApp(proxyBase);
      configure(setup);
      const payloads = receiver();
      await click(setup);
      expect(payloads[0]!.response_url).toMatch(
        /^https:\/\/proxy\.example\.com\/slack\/_slack\/response\/[0-9a-f-]{36}$/,
      );
    }
  });

  it("rejects a response_url_base that is not an origin", () => {
    for (const invalid of [
      "https://hooks.slack.com/actions",
      "https://hooks.slack.com/base/",
      "https://hooks.slack.com?workspace=1",
      "https://hooks.slack.com#fragment",
      "https://user:pass@hooks.slack.com",
      "hooks.slack.com",
    ]) {
      expect(() => seedFromConfig(createSlackTestApp().store, base, { response_url_base: invalid })).toThrow(/origin/);
    }

    const setup = createSlackTestApp();
    seedFromConfig(setup.store, base, { response_url_base: "https://hooks.slack.com/" });
    expect(setup.store.getData("slack.response_url_base")).toBe("https://hooks.slack.com");
  });
});

describe("Slack generated IDs", () => {
  it("produces 11 character Slack IDs", () => {
    for (const prefix of ["C", "D", "G", "U", "B", "A"]) {
      const id = generateSlackId(prefix);
      expect(id).toHaveLength(11);
      expect(id).toMatch(new RegExp(`^${prefix}[0-9A-F]{10}$`));
    }
  });

  it("creates channels with 11 character ids", async () => {
    const setup = createSlackTestApp();
    const created = await post(setup, "api/conversations.create", { name: "parity" });
    expect(created.ok).toBe(true);
    expect(created.channel.id).toHaveLength(11);
    expect(created.channel.id).toMatch(/^C[0-9A-F]{10}$/);
  });
});
