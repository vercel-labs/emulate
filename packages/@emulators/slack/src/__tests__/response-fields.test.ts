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
  let app: SlackTestApp["app"];
  let botId: string;
  let userIds: string[];

  beforeEach(() => {
    const setup = createSlackTestApp();
    app = setup.app;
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
    const res = await app.request(`${base}/api/${method}`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(payload),
    });
    return (await res.json()) as Record<string, any>;
  }

  it("gives a bot without icons Slack's default icon URLs", async () => {
    const posted = await call("chat.postMessage", { channel, text: "hello" });

    for (const url of Object.values(posted.message.bot_profile.icons)) {
      expect(url).toMatch(/^https:\/\/a\.slack-edge\.com\//);
    }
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
});
