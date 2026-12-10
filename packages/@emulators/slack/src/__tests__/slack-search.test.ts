import { describe, expect, it } from "vitest";
import type { Store } from "@emulators/core";
import { getSlackStore } from "../index.js";
import { parseSlackSearchQuery } from "../routes/search.js";
import {
  authHeaders,
  createSlackTestApp,
  slackTestBaseUrl as base,
  slackTestToken,
  type SlackTestApp,
} from "./helpers.js";

const SEP1 = 1788220800;
const SEP2 = 1788307200;
const AUG31_END = "1788134399.999999";

const GENERAL = "C000000001";
const RANDOM = "C000000002";
const PUBLIC = "C000000901";
const PRIVATE = "G000000902";
const ARCHIVED = "C000000904";
const CAROL_PRIVATE = "G000000905";
const DM = "D000000906";
const OTHER_DM = "D000000903";
const MPIM = "G000000907";

const CAROL = "U000000002";
const DAVE = "U000000003";
const USER_TOKEN = "xoxp-admin-user-token";
const CAROL_TOKEN = "xoxp-carol-token";

function addUser(store: Store, userId: string, name: string) {
  getSlackStore(store).users.insert({
    user_id: userId,
    team_id: "T000000001",
    name,
    real_name: name,
    email: `${name}@emulate.dev`,
    is_admin: false,
    is_bot: false,
    deleted: false,
    profile: { display_name: name, real_name: name, email: `${name}@emulate.dev`, image_48: "", image_192: "" },
  });
}

function addChannel(
  store: Store,
  channel: {
    channel_id: string;
    name: string;
    members: string[];
    is_private?: boolean;
    is_channel?: boolean;
    is_im?: boolean;
    is_mpim?: boolean;
    is_archived?: boolean;
    user?: string;
  },
) {
  getSlackStore(store).channels.insert({
    team_id: "T000000001",
    is_channel: true,
    is_private: false,
    is_archived: false,
    topic: { value: "", creator: "U000000001", last_set: SEP1 },
    purpose: { value: "", creator: "U000000001", last_set: SEP1 },
    creator: "U000000001",
    num_members: channel.members.length,
    ...channel,
  });
}

function addMessage(store: Store, channelId: string, ts: string, user: string, text: string, extra = {}) {
  getSlackStore(store).messages.insert({
    ts,
    channel_id: channelId,
    user,
    text,
    type: "message",
    reply_count: 0,
    reply_users: [],
    reactions: [],
    ...extra,
  });
}

function seedSearchWorkspace(store: Store) {
  addUser(store, CAROL, "carol");
  addUser(store, DAVE, "dave");

  addChannel(store, { channel_id: PUBLIC, name: "search-public", members: ["U000000001", CAROL] });
  addChannel(store, { channel_id: PRIVATE, name: "search-private", members: ["U000000001", CAROL], is_private: true });
  addChannel(store, { channel_id: ARCHIVED, name: "search-archived", members: ["U000000001"], is_archived: true });
  addChannel(store, { channel_id: CAROL_PRIVATE, name: "carol-private", members: [CAROL], is_private: true });
  addChannel(store, {
    channel_id: DM,
    name: "carol",
    members: ["U000000001", CAROL],
    is_channel: false,
    is_private: true,
    is_im: true,
    user: CAROL,
  });
  addChannel(store, {
    channel_id: OTHER_DM,
    name: "dave",
    members: [CAROL, DAVE],
    is_channel: false,
    is_private: true,
    is_im: true,
    user: DAVE,
  });
  addChannel(store, {
    channel_id: MPIM,
    name: "mpdm-admin-carol-1",
    members: ["U000000001", CAROL],
    is_channel: false,
    is_private: true,
    is_mpim: true,
  });

  addMessage(store, GENERAL, `${SEP1}.000010`, "U000000001", "Refunds over $500 fail with a 502");
  addMessage(store, GENERAL, `${SEP1}.000080`, "U000000001", "report ready");
  addMessage(store, GENERAL, `${SEP1}.000090`, "U000000001", "reply ready");
  addMessage(store, GENERAL, `${SEP1}.000100`, "U000000001", "prepared plan");
  addMessage(store, PUBLIC, `${SEP1}.000020`, CAROL, "refund policy question");
  addMessage(store, PUBLIC, `${SEP1}.000030`, CAROL, "", {
    blocks: [{ type: "section", text: { type: "mrkdwn", text: "Deploy of shipping-v2 is done" } }],
  });
  addMessage(store, PUBLIC, `${SEP2}.000000`, "U000000001", "refund after the deadline");
  addMessage(store, PUBLIC, AUG31_END, "U000000001", "refund boundary");
  addMessage(store, PRIVATE, `${SEP1}.000040`, "U000000001", "refund private room");
  addMessage(store, CAROL_PRIVATE, `${SEP1}.000060`, CAROL, "refund carol secret");
  addMessage(store, OTHER_DM, `${SEP1}.000050`, CAROL, "refund other dm");
  addMessage(store, DM, `${SEP1}.000070`, CAROL, "refund direct");
}

function setupWorkspace(): SlackTestApp {
  const app = createSlackTestApp();
  seedSearchWorkspace(app.store);
  app.tokenMap.set(USER_TOKEN, {
    login: "U000000001",
    id: 1,
    scopes: ["channels:read", "groups:read", "search:read"],
  });
  app.tokenMap.set(CAROL_TOKEN, { login: CAROL, id: 2, scopes: ["channels:read", "groups:read"] });
  return app;
}

async function call(app: SlackTestApp["app"], method: string, body: Record<string, unknown> = {}, token = USER_TOKEN) {
  const response = await app.request(`${base}/api/${method}`, {
    method: "POST",
    headers: { ...authHeaders(), Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as any;
}

async function getCall(app: SlackTestApp["app"], method: string, query: Record<string, string>, token = USER_TOKEN) {
  const response = await app.request(`${base}/api/${method}?${new URLSearchParams(query).toString()}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(response.status).toBe(200);
  return (await response.json()) as any;
}

const channelIds = (body: any) => (Array.isArray(body.channels) ? body.channels.map((ch: any) => ch.id).sort() : []);
const texts = (body: any) =>
  Array.isArray(body.messages?.matches) ? body.messages.matches.map((m: any) => m.text) : [];

describe("Slack plugin - users.conversations", () => {
  it("lists the caller's public conversations and omits membership fields", async () => {
    const { app } = setupWorkspace();
    const body = await call(app, "users.conversations");

    expect(body.ok).toBe(true);
    expect(channelIds(body)).toEqual([GENERAL, RANDOM, PUBLIC, ARCHIVED].sort());
    expect(body.channels[0]).not.toHaveProperty("is_member");
    expect(body.channels[0]).not.toHaveProperty("num_members");
    expect(body.response_metadata.next_cursor).toBe("");
  });

  it("filters by type, archive state, and the requested user's shared membership", async () => {
    const { app } = setupWorkspace();

    const withPrivate = await call(app, "users.conversations", { types: "public_channel,private_channel" });
    expect(channelIds(withPrivate)).toEqual([GENERAL, RANDOM, PUBLIC, ARCHIVED, PRIVATE].sort());

    const withoutArchived = await call(app, "users.conversations", { exclude_archived: true });
    expect(channelIds(withoutArchived)).toEqual([GENERAL, RANDOM, PUBLIC].sort());

    const directOnly = await call(app, "users.conversations", { types: "im" });
    expect(channelIds(directOnly)).toEqual([DM]);

    const otherUser = await call(app, "users.conversations", {
      user: CAROL,
      types: "public_channel,private_channel",
    });
    expect(channelIds(otherUser)).toEqual([PUBLIC, PRIVATE].sort());
  });

  it("reports MPIMs as groups", async () => {
    const { app } = setupWorkspace();
    const body = await call(app, "users.conversations", { types: "mpim" });

    expect(channelIds(body)).toEqual([MPIM]);
    expect(body.channels[0]).toMatchObject({ id: MPIM, is_mpim: true, is_group: true, is_private: true });
  });

  it("rejects unknown conversation types", async () => {
    const { app } = setupWorkspace();
    const body = await call(app, "users.conversations", { types: "public_channel,mpdm" });
    expect(body).toMatchObject({ ok: false, error: "invalid_types" });
  });

  it("returns user_not_found for an unknown user", async () => {
    const { app } = setupWorkspace();
    const body = await call(app, "users.conversations", { user: "U999999999" });
    expect(body).toMatchObject({ ok: false, error: "user_not_found" });
  });

  it("paginates with a cursor and rejects an unknown cursor", async () => {
    const { app } = setupWorkspace();
    const first = await call(app, "users.conversations", { limit: 2 });
    expect(channelIds(first)).toEqual([GENERAL, RANDOM].sort());
    expect(first.response_metadata.next_cursor).toBe(PUBLIC);

    const second = await call(app, "users.conversations", { limit: 2, cursor: first.response_metadata.next_cursor });
    expect(channelIds(second)).toEqual([PUBLIC, ARCHIVED].sort());
    expect(second.response_metadata.next_cursor).toBe("");

    const invalid = await call(app, "users.conversations", { cursor: "not-a-channel" });
    expect(invalid).toMatchObject({ ok: false, error: "invalid_cursor" });
  });

  it("accepts GET query arguments", async () => {
    const { app } = setupWorkspace();
    const body = await getCall(app, "users.conversations", { types: "public_channel", exclude_archived: "true" });
    expect(channelIds(body)).toEqual([GENERAL, RANDOM, PUBLIC].sort());
  });
});

describe("Slack plugin - search.messages and search.all", () => {
  it("matches every term case-insensitively across readable conversations", async () => {
    const { app } = setupWorkspace();
    const body = await call(app, "search.messages", { query: "REFUNDS 502" });

    expect(body.ok).toBe(true);
    expect(body.query).toBe("REFUNDS 502");
    expect(body.messages.total).toBe(1);
    expect(texts(body)).toEqual(["Refunds over $500 fail with a 502"]);

    const all = await call(app, "search.messages", { query: "refund" });
    expect(all.messages.total).toBe(6);
  });

  it("finds text that only exists in blocks", async () => {
    const { app } = setupWorkspace();
    const body = await call(app, "search.messages", { query: "shipping-v2" });

    expect(body.messages.total).toBe(1);
    expect(body.messages.matches[0].blocks[0].text.text).toBe("Deploy of shipping-v2 is done");
  });

  it("applies quoted phrases and the in: and from: modifiers", async () => {
    const { app } = setupWorkspace();

    const phrase = await call(app, "search.messages", { query: '"refund policy"' });
    expect(phrase.messages.total).toBe(1);

    const inChannel = await call(app, "search.messages", { query: "refund in:#search-public" });
    expect(inChannel.messages.total).toBe(3);
    expect(inChannel.messages.matches.every((match: any) => match.channel.name === "search-public")).toBe(true);

    const fromUser = await call(app, "search.messages", { query: "refund in:#search-public from:@carol" });
    expect(fromUser.messages.total).toBe(1);
    expect(fromUser.messages.matches[0].user).toBe(CAROL);

    const fromId = await call(app, "search.messages", { query: "from:<@U000000002>" });
    expect(fromId.messages.total).toBe(3);
  });

  it("applies before:, after:, and on: at microsecond precision", async () => {
    const { app } = setupWorkspace();

    const on = await call(app, "search.messages", { query: "refund on:2026-09-01" });
    expect(on.messages.total).toBe(4);

    const before = await call(app, "search.messages", { query: "refund before:2026-09-01" });
    expect(before.messages.total).toBe(1);
    expect(texts(before)).toEqual(["refund boundary"]);

    const after = await call(app, "search.messages", { query: "refund after:2026-09-01" });
    expect(after.messages.total).toBe(1);
    expect(texts(after)).toEqual(["refund after the deadline"]);
  });

  it("excludes private conversations and DMs the caller cannot read", async () => {
    const { app } = setupWorkspace();

    const secret = await call(app, "search.messages", { query: "carol secret" });
    expect(secret.messages.total).toBe(0);

    const otherDm = await call(app, "search.messages", { query: "other dm" });
    expect(otherDm.messages.total).toBe(0);
  });

  it("reports the Slack type and channel for private groups and DMs", async () => {
    const { app } = setupWorkspace();

    const group = await call(app, "search.messages", { query: "private room" });
    expect(group.messages.matches[0]).toMatchObject({ type: "group", channel: { name: "search-private" } });

    const direct = await call(app, "search.messages", { query: "direct" });
    expect(direct.messages.matches[0]).toMatchObject({ type: "im", channel: { name: CAROL, is_im: true } });

    const directAsCarol = await call(app, "search.messages", { query: "direct" }, CAROL_TOKEN);
    expect(directAsCarol.messages.matches[0]).toMatchObject({
      type: "im",
      channel: { name: "U000000001", is_im: true },
    });
  });

  it("sorts by timestamp in both directions", async () => {
    const { app } = setupWorkspace();
    const descending = await call(app, "search.messages", { query: "refund", sort: "timestamp" });
    const ascending = await call(app, "search.messages", { query: "refund", sort: "timestamp", sort_dir: "asc" });

    const descendingTs = descending.messages.matches.map((match: any) => match.ts);
    const ascendingTs = ascending.messages.matches.map((match: any) => match.ts);
    expect([...ascendingTs].reverse()).toEqual(descendingTs);
    expect(ascendingTs[0]).toBe(AUG31_END);
  });

  it("returns Slack's paging shape and caps count and page", async () => {
    const { app } = setupWorkspace();
    const body = await call(app, "search.messages", { query: "refund", count: 2, page: 2, sort: "timestamp" });

    expect(body.messages.paging).toEqual({ count: 2, total: 6, page: 2, pages: 3 });
    expect(body.messages.pagination).toEqual({
      total_count: 6,
      page: 2,
      per_page: 2,
      page_count: 3,
      first: 3,
      last: 4,
    });
    expect(body.messages.matches).toHaveLength(2);
    expect(body.messages.matches[0].permalink).toMatch(/\/archives\/[CGD][A-Z0-9]+\/p\d+/);

    const capped = await call(app, "search.messages", { query: "refund", count: 500, page: 500 });
    expect(capped.messages.paging.count).toBe(100);
    expect(capped.messages.paging.page).toBe(100);
    expect(capped.messages.matches).toHaveLength(0);
  });

  it("resolves in: references to a direct message with that user", async () => {
    const { app } = setupWorkspace();

    const byId = await call(app, "search.messages", { query: "in:<@U000000002>" });
    expect(byId.messages.total).toBe(1);
    expect(byId.messages.matches[0].channel).toMatchObject({ id: DM, name: CAROL, is_im: true });

    const byName = await call(app, "search.messages", { query: "direct in:@carol" });
    expect(byName.messages.total).toBe(1);
  });

  it("supports prefix wildcards and word boundaries", async () => {
    const { app } = setupWorkspace();

    const wildcard = await call(app, "search.messages", { query: "rep*" });
    expect(wildcard.messages.total).toBe(2);

    const stemmed = await call(app, "search.messages", { query: "rep" });
    expect(stemmed.messages.total).toBe(2);

    const midWord = await call(app, "search.messages", { query: "port" });
    expect(midWord.messages.total).toBe(0);
  });

  it("rejects bot tokens even when they carry search:read", async () => {
    const setup = createSlackTestApp();
    seedSearchWorkspace(setup.store);
    getSlackStore(setup.store).tokens.insert({
      token: slackTestToken,
      token_type: "bot",
      team_id: "T000000001",
      user_id: "U000000001",
      scopes: ["search:read"],
    });

    const messages = await call(setup.app, "search.messages", { query: "refund" }, slackTestToken);
    expect(messages).toEqual({ ok: false, error: "not_allowed_token_type" });

    const all = await call(setup.app, "search.all", { query: "refund" }, slackTestToken);
    expect(all).toEqual({ ok: false, error: "not_allowed_token_type" });
  });

  it("rejects a missing query", async () => {
    const { app } = setupWorkspace();
    const body = await call(app, "search.messages", { query: "   " });
    expect(body).toMatchObject({ ok: false, error: "no_query" });
  });

  it("accepts GET query arguments", async () => {
    const { app } = setupWorkspace();
    const body = await getCall(app, "search.messages", { query: "refund", sort: "timestamp" });
    expect(body.messages.total).toBe(6);
  });

  it("returns message matches with empty files and posts for search.all", async () => {
    const { app } = setupWorkspace();
    const body = await call(app, "search.all", { query: "refund" });

    expect(body.ok).toBe(true);
    expect(body.messages.total).toBe(6);
    expect(body.files).toMatchObject({ total: 0, matches: [] });
    expect(body.posts).toEqual({ total: 0, matches: [] });

    const getBody = await getCall(app, "search.all", { query: "refund" });
    expect(getBody.messages.total).toBe(6);
  });

  it("requires search:read in strict mode", async () => {
    const setup = createSlackTestApp();
    seedSearchWorkspace(setup.store);
    setup.store.setData("slack.strict_scopes", true);
    getSlackStore(setup.store).tokens.insert({
      token: USER_TOKEN,
      token_type: "user",
      team_id: "T000000001",
      user_id: "U000000001",
      scopes: ["channels:read"],
    });

    const denied = await call(setup.app, "search.messages", { query: "refund" }, USER_TOKEN);
    expect(denied).toMatchObject({ ok: false, error: "missing_scope", needed: "search:read" });

    const conversations = await call(setup.app, "users.conversations", { types: "public_channel" }, USER_TOKEN);
    expect(conversations.ok).toBe(true);
  });
});

describe("parseSlackSearchQuery", () => {
  it("separates terms, quoted phrases, and modifiers", () => {
    const parsed = parseSlackSearchQuery('"refund policy" in:#support from:<@U123|bob> 502');
    expect(parsed.terms).toEqual(["refund policy", "502"]);
    expect(parsed.channels).toEqual(["support"]);
    expect(parsed.users).toEqual(["U123"]);
  });

  it("reads date modifiers into microsecond bounds", () => {
    const sep1 = BigInt(Date.parse("2026-09-01T00:00:00Z")) * 1000n;
    const sep2 = BigInt(Date.parse("2026-09-02T00:00:00Z")) * 1000n;
    const parsed = parseSlackSearchQuery("after:2026-09-01 before:2026-09-02 on:2026-09-01");

    expect(parsed.after).toBe(sep2);
    expect(parsed.before).toBe(sep2);
    expect(parsed.on).toEqual([sep1, sep2]);
  });

  it("keeps an invalid date as a term", () => {
    const parsed = parseSlackSearchQuery("on:2026-02-30");
    expect(parsed.terms).toEqual(["on:2026-02-30"]);
    expect(parsed.on).toBeUndefined();
  });
});
