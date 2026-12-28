import { beforeEach, describe, expect, it } from "vitest";
import { getSlackStore, seedFromConfig } from "../index.js";
import {
  authHeaders,
  createSlackTestApp,
  slackTestBaseUrl as base,
  slackTestToken,
  type SlackTestApp,
} from "./helpers.js";

const channel = "C000000001";

describe("Slack plugin - response fields", () => {
  let setup: SlackTestApp;
  let botId: string;
  let userIds: string[];

  beforeEach(() => {
    setup = createSlackTestApp();
    seedFromConfig(setup.store, base, { bots: [{ name: "deploy-bot" }], users: [{ name: "bob" }, { name: "carol" }] });
    const ss = getSlackStore(setup.store);
    botId = ss.bots.all().find((bot) => bot.name === "deploy-bot")!.bot_id;
    userIds = ss.users
      .all()
      .filter((user) => ["bob", "carol"].includes(user.name))
      .map((user) => user.user_id);
    seedFromConfig(setup.store, base, { tokens: [{ token: slackTestToken, type: "bot", bot_id: botId }] });
  });

  async function call(method: string, payload: Record<string, unknown>) {
    const res = await setup.app.request(`${base}/api/${method}`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(payload),
    });
    return (await res.json()) as Record<string, any>;
  }

  it("gives a bot without icons Slack's default icon URLs", async () => {
    const posted = await call("chat.postMessage", { channel, text: "hello" });

    expect(posted.message.bot_profile.icons).toEqual({
      image_36: "https://a.slack-edge.com/80588/img/plugins/app/bot_36.png",
      image_48: "https://a.slack-edge.com/80588/img/plugins/app/bot_48.png",
      image_72: "https://a.slack-edge.com/80588/img/plugins/app/service_72.png",
    });
  });

  it("keeps a bot icon that the workspace configured", async () => {
    const ss = getSlackStore(setup.store);
    const bot = ss.bots.findOneBy("bot_id", botId)!;
    ss.bots.update(bot.id, { icons: { image_48: "https://cdn.example/bot.png" } });

    const posted = await call("chat.postMessage", { channel, text: "hello" });

    expect(posted.message.bot_profile.icons).toEqual({
      image_36: "https://cdn.example/bot.png",
      image_48: "https://cdn.example/bot.png",
      image_72: "https://cdn.example/bot.png",
    });
  });

  it("returns the scheduled message with its user, team and bot_id", async () => {
    const postAt = Math.floor(Date.now() / 1000) + 3600;

    const scheduled = await call("chat.scheduleMessage", { channel, text: "later", post_at: postAt });

    expect(scheduled.message).toMatchObject({ user: "U000000001", team: "T000000001", bot_id: botId });
  });

  it("returns conversations.history with its pin and channel action counts", async () => {
    const posted = await call("chat.postMessage", { channel, text: "pin me" });
    await call("pins.add", { channel, timestamp: posted.ts });

    const history = await call("conversations.history", { channel });

    expect(history).toMatchObject({ pin_count: 1, channel_actions_ts: null, channel_actions_count: 0 });
  });

  it("pages conversations.members by limit and cursor", async () => {
    const invited = await call("conversations.invite", { channel, users: userIds.join(",") });
    expect(invited.ok).toBe(true);
    const { members } = await call("conversations.members", { channel });
    const paged: string[] = [];
    let cursor = "";
    do {
      const page = await call("conversations.members", { channel, limit: 1, ...(cursor ? { cursor } : {}) });
      expect(page.members.length).toBeLessThanOrEqual(1);
      paged.push(...page.members);
      cursor = page.response_metadata.next_cursor;
    } while (cursor);

    expect(members).toHaveLength(3);
    expect(paged).toEqual(members);
  });

  it("rejects an unknown conversations.members cursor instead of repeating the first page", async () => {
    const page = await call("conversations.members", { channel, cursor: "U000000404" });

    expect(page).toMatchObject({ ok: false, error: "invalid_cursor" });
  });

  it("rejects a non-string conversations.members cursor instead of restarting from page one", async () => {
    const page = await call("conversations.members", { channel, limit: 1, cursor: 42 });

    expect(page).toMatchObject({ ok: false, error: "invalid_cursor" });
  });

  it("clamps conversations.members limits to the Slack bounds", async () => {
    const invited = await call("conversations.invite", { channel, users: userIds.join(",") });
    expect(invited.ok).toBe(true);

    const zero = await call("conversations.members", { channel, limit: 0 });
    expect(zero.members).toHaveLength(3);

    const negative = await call("conversations.members", { channel, limit: -5 });
    expect(negative.members).toHaveLength(1);
    expect(negative.response_metadata.next_cursor).not.toBe("");
  });

  it("rejects unknown, deleted, non-string, and null cursors in conversations.history", async () => {
    for (const text of ["one", "two", "three", "four"]) {
      await call("chat.postMessage", { channel, text });
    }

    const firstPage = await call("conversations.history", { channel, limit: 2 });
    expect(firstPage.ok).toBe(true);
    const cursor = firstPage.response_metadata.next_cursor;
    expect(cursor).not.toBe("");

    await call("chat.delete", { channel, ts: cursor });

    expect(await call("conversations.history", { channel, limit: 2, cursor })).toMatchObject({
      ok: false,
      error: "invalid_cursor",
    });
    expect(await call("conversations.history", { channel, cursor: "nope" })).toMatchObject({
      ok: false,
      error: "invalid_cursor",
    });
    expect(await call("conversations.history", { channel, cursor: 42 })).toMatchObject({
      ok: false,
      error: "invalid_cursor",
    });
    expect(await call("conversations.history", { channel, cursor: null })).toMatchObject({
      ok: false,
      error: "invalid_cursor",
    });
  });

  it("clamps conversations.history limits instead of throwing on negative values", async () => {
    for (const text of ["one", "two", "three"]) {
      await call("chat.postMessage", { channel, text });
    }

    const negative = await call("conversations.history", { channel, limit: -1 });
    expect(negative.ok).toBe(true);
    expect(negative.messages).toHaveLength(1);
    expect(negative.has_more).toBe(true);
    expect(negative.response_metadata.next_cursor).not.toBe("");

    const zero = await call("conversations.history", { channel, limit: 0 });
    expect(zero.ok).toBe(true);
    expect(zero.messages).toHaveLength(3);
  });

  it("rejects unknown, non-string, and null cursors and clamps limits in conversations.list", async () => {
    await call("conversations.create", { name: "second-channel" });

    expect(await call("conversations.list", { cursor: "C000000404" })).toMatchObject({
      ok: false,
      error: "invalid_cursor",
    });
    expect(await call("conversations.list", { cursor: 42 })).toMatchObject({
      ok: false,
      error: "invalid_cursor",
    });
    expect(await call("conversations.list", { cursor: null })).toMatchObject({
      ok: false,
      error: "invalid_cursor",
    });

    const negative = await call("conversations.list", { limit: -1 });
    expect(negative.ok).toBe(true);
    expect(negative.channels).toHaveLength(1);
    expect(negative.response_metadata.next_cursor).not.toBe("");

    const zero = await call("conversations.list", { limit: 0 });
    expect(zero.ok).toBe(true);
    expect(zero.channels.length).toBeGreaterThanOrEqual(2);
  });

  it("rejects unknown, non-string, and null cursors and clamps limits in users.list", async () => {
    expect(await call("users.list", { cursor: "U000000404" })).toMatchObject({
      ok: false,
      error: "invalid_cursor",
    });
    expect(await call("users.list", { cursor: 42 })).toMatchObject({
      ok: false,
      error: "invalid_cursor",
    });
    expect(await call("users.list", { cursor: null })).toMatchObject({
      ok: false,
      error: "invalid_cursor",
    });

    const negative = await call("users.list", { limit: -1 });
    expect(negative.ok).toBe(true);
    expect(negative.members).toHaveLength(1);
    expect(negative.response_metadata.next_cursor).not.toBe("");

    const zero = await call("users.list", { limit: 0 });
    expect(zero.ok).toBe(true);
    expect(zero.members.length).toBeGreaterThanOrEqual(3);
  });
});
