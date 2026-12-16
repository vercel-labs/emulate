import { afterEach, describe, expect, it, vi } from "vitest";
import { getSlackStore, seedFromConfig } from "../index.js";
import {
  authHeaders,
  captureFetchRequests,
  createSlackTestApp,
  slackTestBaseUrl as base,
  type SlackTestApp,
} from "./helpers.js";

const appId = "A_FILE_APP";
const botId = "B_FILE_BOT";
const botUserId = "U_FILE_BOT";

function seedEventApp(setup: SlackTestApp): void {
  seedFromConfig(setup.store, base, {
    oauth_apps: [
      {
        app_id: appId,
        client_id: "file-client",
        client_secret: "file-secret",
        name: "File App",
        redirect_uris: [],
        bot_id: botId,
        bot_user_id: botUserId,
        bot_name: "file-bot",
        event_subscriptions: { request_url: "https://events.example/slack", bot_events: ["*"] },
      },
    ],
  });
}

async function call(setup: SlackTestApp, method: string, payload: Record<string, unknown>) {
  const response = await setup.app.request(`${base}/api/${method}`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(payload),
  });
  const body = (await response.json()) as Record<string, any>;
  expect(body.ok).toBe(true);
  return body;
}

async function uploadFileTo(setup: SlackTestApp, channels: string[]) {
  const created = await call(setup, "files.getUploadURLExternal", { filename: "shared.txt", length: 6 });
  await setup.app.request(created.upload_url, { method: "POST", body: "shared" });
  const completed = await call(setup, "files.completeUploadExternal", {
    files: [{ id: created.file_id, title: "Shared" }],
    channels: channels.join(","),
  });
  return completed.files[0] as { id: string };
}

describe("Slack app message file shares", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("redacts private conversation shares from nested files in message events", async () => {
    const setup = createSlackTestApp();
    seedEventApp(setup);
    const ss = getSlackStore(setup.store);
    const general = ss.channels.findOneBy("name", "general")!;
    await call(setup, "conversations.invite", { channel: general.channel_id, users: botUserId });
    const privateChannel = await call(setup, "conversations.create", { name: "secret-files", is_private: true });
    const privateId = privateChannel.channel.id as string;

    const capture = captureFetchRequests();
    // The file is shared into the private conversation first, then into the channel the bot belongs to.
    const file = await uploadFileTo(setup, [privateId, general.channel_id]);
    const message = ss.messages.findBy("channel_id", general.channel_id).find((item) => item.subtype === "file_share")!;
    await call(setup, "chat.update", { channel: general.channel_id, ts: message.ts, text: "edited share" });
    await call(setup, "pins.add", { channel: general.channel_id, timestamp: message.ts });
    await call(setup, "chat.delete", { channel: general.channel_id, ts: message.ts });

    const envelopes = capture.jsonBodies() as Array<{ event: Record<string, any> }>;
    const serialized = JSON.stringify(envelopes);
    // Neither the share in the private conversation nor its name reaches the installed app.
    expect(envelopes.length).toBeGreaterThan(0);
    expect(serialized).not.toContain(privateId);
    expect(serialized).not.toContain("secret-files");

    const find = (predicate: (event: Record<string, any>) => boolean) =>
      envelopes.find((envelope) => predicate(envelope.event))!.event;
    const publicShare = {
      channels: [general.channel_id],
      groups: [],
      ims: [],
      shares: { public: { [general.channel_id]: [expect.objectContaining({ channel_name: "general" })] } },
    };

    const fileShare = find((event) => event.type === "message" && event.subtype === "file_share");
    expect(fileShare.files[0]).toMatchObject({ id: file.id, ...publicShare });

    const changed = find((event) => event.subtype === "message_changed");
    expect(changed.message.files[0]).toMatchObject({ id: file.id, ...publicShare });
    expect(changed.previous_message.files[0]).toMatchObject({ id: file.id, ...publicShare });

    const pinned = find((event) => event.type === "pin_added");
    expect(pinned.item.message.files[0]).toMatchObject({ id: file.id, ...publicShare });

    const deleted = find((event) => event.subtype === "message_deleted");
    expect(deleted.previous_message.files[0]).toMatchObject({ id: file.id, ...publicShare });
  });
});
