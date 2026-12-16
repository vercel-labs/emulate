import { deflateSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { createServer } from "@emulators/core";
import {
  addFailure,
  expoPlugin,
  resetExpo,
  seedFromConfig,
  sentMessages,
  sentTo,
  setDeviceRegistered,
} from "../index.js";
import type { ExpoSeedConfig } from "../index.js";
import { MAX_BODY_BYTES, MAX_DECODED_BODY_BYTES } from "../helpers.js";
import { MAX_EXPO_MESSAGES, MAX_EXPO_REQUESTS } from "../store.js";

const base = "http://localhost:4000";
const ALICE = "ExponentPushToken[alice-phone]";
const BOB = "ExpoPushToken[bob-phone]";

type Server = ReturnType<typeof setup>;

function setup(config?: ExpoSeedConfig) {
  const server = createServer(expoPlugin, { baseUrl: base });
  expoPlugin.seed?.(server.store, base);
  if (config) seedFromConfig(server.store, base, config);
  return server;
}

function send(server: Server, body: unknown, headers: Record<string, string> = {}) {
  return server.app.request(`${base}/--/api/v2/push/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });
}

function receipts(server: Server, ids: string[]) {
  return server.app.request(`${base}/--/api/v2/push/getReceipts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids }),
  });
}

interface Ticket {
  status: "ok" | "error";
  id?: string;
  message?: string;
  details?: { error: string };
}

async function ticketsOf(response: Response): Promise<Ticket[]> {
  const body = (await response.json()) as { data: Ticket | Ticket[] };
  return Array.isArray(body.data) ? body.data : [body.data];
}

async function receiptsOf(
  response: Response,
): Promise<Record<string, { status: string; details?: { error: string } }>> {
  const body = (await response.json()) as { data: Record<string, { status: string; details?: { error: string } }> };
  return body.data;
}

describe("Expo push send", () => {
  it("answers one ticket per recipient in request order", async () => {
    const server = setup();
    const response = await send(server, [
      { to: ALICE, title: "Reminder", body: "Haircut at 10:00" },
      { to: BOB, title: "Promo" },
    ]);
    expect(response.status).toBe(200);
    const data = await ticketsOf(response);
    expect(data.map((ticket) => ticket.status)).toEqual(["ok", "ok"]);
    expect(data[0].id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("answers a bare ticket object for one message object to one recipient", async () => {
    const server = setup();
    const body = (await (await send(server, { to: ALICE, title: "Reminder" })).json()) as { data: Ticket };
    expect(Array.isArray(body.data)).toBe(false);
    expect(body.data.status).toBe("ok");
  });

  it("keeps an array for one message object sent to several recipients", async () => {
    const server = setup();
    const data = await ticketsOf(await send(server, { to: [ALICE, BOB], title: "Reminder" }));
    expect(data).toHaveLength(2);
  });

  it("expands to arrays and records the message as sent to each token", async () => {
    const server = setup();
    const response = await send(server, [
      { to: ALICE, body: "one" },
      { to: [BOB, ALICE], body: "two" },
    ]);
    expect((await ticketsOf(response)).map((ticket) => ticket.status)).toEqual(["ok", "ok", "ok"]);
    expect(sentMessages(server.store).map((record) => [record.token, record.message.body])).toEqual([
      [ALICE, "one"],
      [BOB, "two"],
      [ALICE, "two"],
    ]);
  });

  it("accepts a gzip body, as expo-server-sdk sends over 1 KiB", async () => {
    const server = setup();
    const response = await send(server, gzipSync(Buffer.from(JSON.stringify([{ to: ALICE, body: "zipped" }]))), {
      "Content-Encoding": "gzip",
    });
    expect(response.status).toBe(200);
    expect(sentTo(server.store, ALICE)[0].message.body).toBe("zipped");
  });

  it("accepts a deflate body", async () => {
    const server = setup();
    const response = await send(server, deflateSync(Buffer.from(JSON.stringify([{ to: ALICE, body: "deflated" }]))), {
      "Content-Encoding": "deflate",
    });
    expect(response.status).toBe(200);
    expect(sentTo(server.store, ALICE)[0].message.body).toBe("deflated");
  });

  it("rejects an unsupported content-encoding", async () => {
    const server = setup();
    const response = await send(server, Buffer.from("{}"), { "Content-Encoding": "br" });
    expect(response.status).toBe(400);
  });

  it("answers a malformed token with a DeviceNotRegistered error ticket and no receipt", async () => {
    const server = setup();
    const [ticket] = await ticketsOf(await send(server, [{ to: "not-a-token", body: "x" }]));
    expect(ticket).toEqual({
      status: "error",
      message: '"not-a-token" is not a registered push notification recipient',
      details: { error: "DeviceNotRegistered" },
    });
    expect(sentMessages(server.store)[0].receipt).toBeNull();
  });

  it("answers MessageTooBig over 4096 bytes and delivers its neighbours", async () => {
    const server = setup();
    const data = await ticketsOf(
      await send(server, [
        { to: ALICE, data: { blob: "x".repeat(5000) } },
        { to: BOB, body: "small" },
      ]),
    );
    expect(data[0].details?.error).toBe("MessageTooBig");
    expect(data[1].status).toBe("ok");
  });

  it("accepts the critical sound object expo-server-sdk allows", async () => {
    const server = setup();
    for (const sound of [{ critical: true, name: "default", volume: 0.5 }, { name: null }, {}, "default", null]) {
      expect((await send(server, [{ to: ALICE, title: "Alarm", sound }])).status).toBe(200);
    }
    expect(sentTo(server.store, ALICE)[0].message.sound).toEqual({ critical: true, name: "default", volume: 0.5 });
  });

  it("validates message fields with a VALIDATION_ERROR request error", async () => {
    const server = setup();
    const cases: Array<[unknown, string]> = [
      [{ body: "no recipient" }, '"to" is required'],
      [{ to: ALICE, priority: "urgent" }, '"priority" must be one of [default, normal, high]'],
      [{ to: ALICE, data: "str" }, '"data" must be an object'],
      [{ to: ALICE, badge: "1" }, '"badge" must be a number'],
      [{ to: ALICE, sound: 5 }, '"sound" must be a string, null, or an object'],
      [{ to: ALICE, sound: { critical: "yes" } }, '"sound.critical" must be a boolean'],
      [{ to: ALICE, sound: { name: 3 } }, '"sound.name" must be a string or null'],
      [{ to: ALICE, sound: { volume: "loud" } }, '"sound.volume" must be a number'],
      [{ to: [], body: "empty" }, '"to" must be a string or a non-empty array of strings'],
    ];
    for (const [message, expected] of cases) {
      const response = await send(server, message);
      expect(response.status).toBe(400);
      const body = (await response.json()) as { errors: Array<{ code: string; message: string }> };
      expect(body.errors[0]).toEqual({ code: "VALIDATION_ERROR", message: expected });
    }
    expect(sentMessages(server.store)).toHaveLength(0);
  });

  it("rejects bodies that are not JSON", async () => {
    const server = setup();
    const response = await send(server, "{nope");
    expect(response.status).toBe(400);
    expect(((await response.json()) as { errors: Array<{ code: string }> }).errors[0].code).toBe("VALIDATION_ERROR");
  });

  it("rejects more than 100 recipients with PUSH_TOO_MANY_NOTIFICATIONS", async () => {
    const server = setup();
    const response = await send(
      server,
      Array.from({ length: 101 }, (_, index) => ({ to: `ExponentPushToken[t${index}]` })),
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as { errors: Array<{ code: string }> }).errors[0].code).toBe(
      "PUSH_TOO_MANY_NOTIFICATIONS",
    );
    expect(sentMessages(server.store)).toHaveLength(0);
  });

  it("refuses an over-limit request before expanding its many properties per recipient", async () => {
    const server = setup();
    const to = Array.from({ length: 101 }, (_, index) => `ExponentPushToken[t${index}]`);
    const message = {
      to,
      title: "Broadcast",
      body: "x".repeat(2000),
      subtitle: "Weekly summary",
      channelId: "promotions",
      categoryId: "marketing",
      icon: "icon",
      targetContentId: "target",
      filterCriteria: "criteria",
      ttl: 3600,
      expiration: 1_800_000_000,
      badge: 1,
      relevanceScore: 0.5,
      mutableContent: true,
      contentAvailable: true,
      priority: "high",
      interruptionLevel: "active",
      sound: { critical: true, name: "default", volume: 0.5 },
      richContent: { image: "https://example.test/image.png" },
      data: Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`key-${index}`, `value-${index}`])),
    };

    const response = await send(server, message);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      errors: [
        {
          code: "PUSH_TOO_MANY_NOTIFICATIONS",
          message: "You are trying to send 101 push notifications in one request. Send 100 or fewer.",
        },
      ],
    });
    expect(sentMessages(server.store)).toHaveLength(0);

    const log = (await (await server.app.request(`${base}/_expo/requests`)).json()) as {
      data: Array<{ path: string; status: number; recipients: number; error_code: string | null }>;
    };
    expect(log.data.map((record) => [record.path, record.status, record.error_code, record.recipients])).toEqual([
      ["/--/api/v2/push/send", 400, "PUSH_TOO_MANY_NOTIFICATIONS", 101],
    ]);
  });

  it("counts recipients across all messages before the limit check", async () => {
    const server = setup();
    const response = await send(
      server,
      Array.from({ length: 40 }, (_, index) => ({
        to: Array.from({ length: 3 }, (_, slot) => `ExponentPushToken[m${index}-${slot}]`),
        title: "Broadcast",
      })),
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as { errors: Array<{ code: string; message: string }> }).errors[0]).toEqual({
      code: "PUSH_TOO_MANY_NOTIFICATIONS",
      message: "You are trying to send 120 push notifications in one request. Send 100 or fewer.",
    });
    expect(sentMessages(server.store)).toHaveLength(0);
  });

  it("fans out to exactly 100 recipients", async () => {
    const server = setup();
    const to = Array.from({ length: 100 }, (_, index) => `ExponentPushToken[t${index}]`);
    const response = await send(server, { to, title: "Broadcast" });
    expect(response.status).toBe(200);
    const data = await ticketsOf(response);
    expect(data).toHaveLength(100);
    expect(data.every((ticket) => ticket.status === "ok")).toBe(true);

    const records = sentMessages(server.store);
    expect(records.map((record) => record.token)).toEqual(to);
    expect(records[99].message.to).toBe(to[99]);
  });

  it("applies a shared payload budget to every recipient of one message", async () => {
    const server = setup();
    const data = await ticketsOf(await send(server, { to: [ALICE, BOB], data: { blob: "x".repeat(5000) } }));
    expect(data.map((ticket) => ticket.details?.error)).toEqual(["MessageTooBig", "MessageTooBig"]);
    expect(sentMessages(server.store)).toHaveLength(2);
  });

  it("rejects tokens from two projects with PUSH_TOO_MANY_EXPERIENCE_IDS", async () => {
    const server = setup({
      devices: [
        { token: ALICE, project: "@acme/blink" },
        { token: BOB, project: "@acme/crowdia" },
      ],
    });
    const response = await send(server, [{ to: ALICE }, { to: BOB }]);
    expect(response.status).toBe(400);
    const body = (await response.json()) as { errors: Array<{ code: string; details: Record<string, string[]> }> };
    expect(body.errors[0].code).toBe("PUSH_TOO_MANY_EXPERIENCE_IDS");
    expect(body.errors[0].details).toEqual({ "@acme/blink": [ALICE], "@acme/crowdia": [BOB] });
  });

  it("requires the access token when one is configured", async () => {
    const server = setup({ accessToken: "secret-token" });
    expect((await send(server, { to: ALICE })).status).toBe(401);
    expect((await send(server, { to: ALICE }, { Authorization: "Bearer wrong" })).status).toBe(401);
    expect((await send(server, { to: ALICE }, { Authorization: "Bearer secret-token" })).status).toBe(200);
    expect((await receipts(server, [])).status).toBe(401);
  });

  it("records an unauthorized send and receipt call without the bearer token", async () => {
    const server = setup({ accessToken: "secret-token" });
    expect((await send(server, { to: ALICE })).status).toBe(401);
    expect((await receipts(server, [])).status).toBe(401);
    const response = await server.app.request(`${base}/_expo/requests`);
    const raw = await response.text();
    expect(raw).not.toContain("secret-token");
    const log = JSON.parse(raw) as {
      data: Array<{ path: string; status: number; error_code: string | null; recipients: number }>;
    };
    expect(log.data.map((record) => [record.path, record.status, record.error_code, record.recipients])).toEqual([
      ["/--/api/v2/push/send", 401, "UNAUTHORIZED", 0],
      ["/--/api/v2/push/getReceipts", 401, "UNAUTHORIZED", 0],
    ]);
  });

  it("records a wrong bearer credential without leaking either token", async () => {
    const server = setup({ accessToken: "secret-token" });
    const wrong = "wrong-secret-token";
    const denied = await send(server, { to: ALICE }, { Authorization: `Bearer ${wrong}` });
    expect(denied.status).toBe(401);
    const deniedReceipts = await server.app.request(`${base}/--/api/v2/push/getReceipts`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${wrong}` },
      body: JSON.stringify({ ids: [] }),
    });
    expect(deniedReceipts.status).toBe(401);

    const raw = await (await server.app.request(`${base}/_expo/requests`)).text();
    expect(raw).not.toContain("secret-token");
    expect(raw).not.toContain(wrong);
    const log = JSON.parse(raw) as {
      data: Array<{ path: string; status: number; error_code: string | null; recipients: number }>;
    };
    expect(log.data.map((record) => [record.path, record.status, record.error_code, record.recipients])).toEqual([
      ["/--/api/v2/push/send", 401, "UNAUTHORIZED", 0],
      ["/--/api/v2/push/getReceipts", 401, "UNAUTHORIZED", 0],
    ]);
  });

  it("refuses a bare or padded access token and accepts the exact Bearer credential", async () => {
    const server = setup({ accessToken: "secret-token" });
    const bare = await send(server, { to: ALICE }, { Authorization: "secret-token" });
    expect(bare.status).toBe(401);
    expect(((await bare.json()) as { errors: Array<{ code: string }> }).errors[0].code).toBe("UNAUTHORIZED");

    const bareReceipts = await server.app.request(`${base}/--/api/v2/push/getReceipts`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "secret-token" },
      body: JSON.stringify({ ids: [] }),
    });
    expect(bareReceipts.status).toBe(401);
    expect(sentMessages(server.store)).toHaveLength(0);

    const padded = await send(server, { to: ALICE }, { Authorization: `Bearer secret-token\u00a0` });
    expect(padded.status).toBe(401);
    expect(((await padded.json()) as { errors: Array<{ code: string }> }).errors[0].code).toBe("UNAUTHORIZED");

    const paddedReceipts = await server.app.request(`${base}/--/api/v2/push/getReceipts`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer secret-token\u00a0` },
      body: JSON.stringify({ ids: [] }),
    });
    expect(paddedReceipts.status).toBe(401);
    expect(((await paddedReceipts.json()) as { errors: Array<{ code: string }> }).errors[0].code).toBe("UNAUTHORIZED");

    const extra = await send(server, { to: ALICE }, { Authorization: "Bearer secret-token stale" });
    expect(extra.status).toBe(401);
    expect(sentMessages(server.store)).toHaveLength(0);

    const bearer = await send(server, { to: ALICE }, { Authorization: "Bearer secret-token" });
    expect(bearer.status).toBe(200);
    expect(sentMessages(server.store)).toHaveLength(1);
  });

  it("answers an Expo shaped body for an unknown route", async () => {
    const server = setup();
    const response = await server.app.request(`${base}/--/api/v2/push/nope`, { method: "POST" });
    expect(response.status).toBe(404);
    expect(((await response.json()) as { errors: Array<{ code: string }> }).errors[0].code).toBe("NOT_FOUND");
  });
});

describe("Expo push receipts", () => {
  it("returns an ok receipt per ticket id and omits unknown ids", async () => {
    const server = setup();
    const sent = await ticketsOf(await send(server, [{ to: ALICE }, { to: BOB }]));
    const ids = sent.map((ticket) => ticket.id as string);
    const data = await receiptsOf(await receipts(server, [...ids, "00000000-0000-4000-8000-000000000000"]));
    expect(data).toEqual({ [ids[0]]: { status: "ok" }, [ids[1]]: { status: "ok" } });
  });

  it("reports DeviceNotRegistered on the receipt of an unregistered device, not on the ticket", async () => {
    const server = setup({ devices: [{ token: ALICE, registered: false }] });
    const [ticket] = await ticketsOf(await send(server, [{ to: ALICE }]));
    expect(ticket.status).toBe("ok");
    const data = await receiptsOf(await receipts(server, [ticket.id as string]));
    expect(data[ticket.id as string].details?.error).toBe("DeviceNotRegistered");

    setDeviceRegistered(server.store, BOB, false);
    const [second] = await ticketsOf(await send(server, [{ to: BOB }]));
    const again = await receiptsOf(await receipts(server, [second.id as string]));
    expect(again[second.id as string].status).toBe("error");
  });

  it("rejects more than 1000 ids with PUSH_TOO_MANY_RECEIPTS", async () => {
    const server = setup();
    const response = await receipts(
      server,
      Array.from({ length: 1001 }, (_, index) => String(index)),
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as { errors: Array<{ code: string }> }).errors[0].code).toBe(
      "PUSH_TOO_MANY_RECEIPTS",
    );
  });

  it("requires ids to be an array of strings", async () => {
    const server = setup();
    const response = await server.app.request(`${base}/--/api/v2/push/getReceipts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: "abc" }),
    });
    expect(response.status).toBe(400);
  });
});

describe("Expo push failure rules", () => {
  it("fails a matching token at the ticket stage and leaves other tokens alone", async () => {
    const server = setup({
      failures: [{ match: { token: ALICE }, fail: { at: "ticket", error: "MessageRateExceeded" } }],
    });
    const data = await ticketsOf(await send(server, [{ to: ALICE }, { to: BOB }]));
    expect(data[0]).toMatchObject({ status: "error", details: { error: "MessageRateExceeded" } });
    expect(data[1].status).toBe("ok");
  });

  it("fails at the receipt stage and matches on title, body, channelId, and data", async () => {
    const server = setup({
      failures: [
        {
          match: { title: "Reminder", body: "10:00", channelId: "reminders", data: { appointmentId: 7 } },
          fail: { at: "receipt", error: "MismatchSenderId", message: "sender mismatch" },
        },
      ],
    });
    const [hit] = await ticketsOf(
      await send(server, {
        to: ALICE,
        title: "Reminder for you",
        body: "Haircut at 10:00",
        channelId: "reminders",
        data: { appointmentId: 7, extra: true },
      }),
    );
    const [miss] = await ticketsOf(
      await send(server, { to: ALICE, title: "Reminder", body: "10:00", data: { appointmentId: 8 } }),
    );
    const data = await receiptsOf(await receipts(server, [hit.id as string, miss.id as string]));
    expect(data[hit.id as string]).toMatchObject({ status: "error", message: "sender mismatch" });
    expect(data[miss.id as string]).toEqual({ status: "ok" });
  });

  it("matches data by value, not by JSON key order", async () => {
    const server = setup({
      failures: [{ match: { data: { meta: { a: 1, b: 2 } } }, fail: { at: "ticket", error: "MessageRateExceeded" } }],
    });
    const [reordered, different] = await ticketsOf(
      await send(server, [
        { to: ALICE, data: { meta: { b: 2, a: 1 } } },
        { to: ALICE, data: { meta: { b: 2, a: 3 } } },
      ]),
    );

    expect(reordered).toMatchObject({ status: "error", details: { error: "MessageRateExceeded" } });
    expect(different).toMatchObject({ status: "ok" });
  });

  it("matches nested data across key order and keeps arrays order sensitive", async () => {
    const server = setup({
      failures: [
        {
          match: { data: { meta: { list: [{ x: 1, y: 2 }], flag: true } } },
          fail: { at: "ticket", error: "MessageRateExceeded" },
        },
      ],
    });
    const [reordered, shorterList, differentFlag] = await ticketsOf(
      await send(server, [
        { to: ALICE, data: { meta: { flag: true, list: [{ y: 2, x: 1 }] } } },
        { to: ALICE, data: { meta: { flag: true, list: [{ x: 1 }, { y: 2 }] } } },
        { to: ALICE, data: { meta: { flag: false, list: [{ y: 2, x: 1 }] } } },
      ]),
    );

    expect(reordered).toMatchObject({ status: "error", details: { error: "MessageRateExceeded" } });
    expect(shorterList).toMatchObject({ status: "ok" });
    expect(differentFlag).toMatchObject({ status: "ok" });
  });

  it("fails the whole request with a request-level error and records no messages", async () => {
    const server = setup({ failures: [{ match: { token: ALICE }, times: 1, fail: { at: "request" } }] });
    const first = await send(server, [{ to: BOB }, { to: ALICE }]);
    expect(first.status).toBe(429);
    expect(((await first.json()) as { errors: Array<{ code: string }> }).errors[0].code).toBe("TOO_MANY_REQUESTS");
    expect(sentMessages(server.store)).toHaveLength(0);
    // times: 1 is spent, so a retry of the same request goes through.
    expect((await send(server, [{ to: BOB }, { to: ALICE }])).status).toBe(200);
    expect(sentMessages(server.store)).toHaveLength(2);
  });

  it("supports a custom request-level status, code, and message", async () => {
    const server = setup({
      failures: [{ fail: { at: "request", status: 503, code: "SERVICE_UNAVAILABLE", message: "try later" } }],
    });
    const response = await send(server, { to: ALICE });
    expect(response.status).toBe(503);
    expect(((await response.json()) as { errors: unknown[] }).errors[0]).toEqual({
      code: "SERVICE_UNAVAILABLE",
      message: "try later",
    });
  });

  it("applies the first matching rule with budget left, in order", async () => {
    const server = setup({
      failures: [
        { id: "first-two", times: 2, fail: { at: "ticket", error: "MessageRateExceeded" } },
        { id: "after", fail: { at: "ticket", error: "InvalidCredentials" } },
      ],
    });
    const data = await ticketsOf(await send(server, [{ to: ALICE }, { to: ALICE }, { to: ALICE }]));
    expect(data.map((ticket) => ticket.details?.error)).toEqual([
      "MessageRateExceeded",
      "MessageRateExceeded",
      "InvalidCredentials",
    ]);
  });

  it("does not spend rule hits on malformed tokens or oversized payloads", async () => {
    const server = setup({ failures: [{ times: 1, fail: { at: "ticket", error: "MessageRateExceeded" } }] });
    const data = await ticketsOf(
      await send(server, [{ to: "bad" }, { to: ALICE, data: { blob: "x".repeat(5000) } }, { to: ALICE }]),
    );
    expect(data[0].details?.error).toBe("DeviceNotRegistered");
    expect(data[1].details?.error).toBe("MessageTooBig");
    expect(data[2].details?.error).toBe("MessageRateExceeded");
  });

  it("rejects an invalid seed with the path of the problem", () => {
    expect(() => setup({ failures: [{ fail: { at: "ticket", error: "Nope" as never } }] })).toThrow(
      /failures\[0\]\.fail\.error/,
    );
    expect(() => setup({ failures: [{ match: { color: "red" } as never, fail: { at: "ok" } }] })).toThrow(
      /failures\[0\]\.match\.color: unknown key/,
    );
    expect(() => setup({ nope: 1 } as never)).toThrow(/config\.nope: unknown key/);
    expect(() =>
      setup({
        failures: [
          { id: "a", fail: { at: "ok" } },
          { id: "a", fail: { at: "ok" } },
        ],
      }),
    ).toThrow(/duplicate rule id/);
    expect(() => setup({ failures: [{ times: 0, fail: { at: "ok" } }] })).toThrow(/times/);
  });
});

describe("Expo push seeded variants", () => {
  const variants = [
    { at: "ok" } as const,
    { at: "ticket", error: "MessageRateExceeded" } as const,
    { at: "receipt", error: "DeviceNotRegistered" } as const,
  ];

  async function outcomes(seed: number, count: number): Promise<string[]> {
    const server = setup({ seed, failures: [{ id: "flaky", fail: [...variants] }] });
    const out: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const [ticket] = await ticketsOf(await send(server, [{ to: ALICE }]));
      if (ticket.status === "error") {
        out.push(`ticket:${ticket.details?.error}`);
        continue;
      }
      const data = await receiptsOf(await receipts(server, [ticket.id as string]));
      out.push(`receipt:${data[ticket.id as string].status}`);
    }
    return out;
  }

  it("replays the same order for the same seed and covers every variant each cycle", async () => {
    const first = await outcomes(7, 6);
    const second = await outcomes(7, 6);
    expect(first).toEqual(second);
    expect(first.slice(0, 3)).toEqual(first.slice(3, 6));
    expect(new Set(first.slice(0, 3)).size).toBe(3);
  });

  it("changes the order for a different seed", async () => {
    const orders = new Set<string>();
    for (let seed = 0; seed < 12; seed += 1) orders.add((await outcomes(seed, 3)).join("|"));
    expect(orders.size).toBeGreaterThan(1);
  });

  it("gives the same ticket ids to the same seed and different ids to a different seed", async () => {
    const ids = async (seed: number) => {
      const server = setup({ seed });
      return (await ticketsOf(await send(server, [{ to: ALICE }, { to: BOB }]))).map((ticket) => ticket.id);
    };
    expect(await ids(5)).toEqual(await ids(5));
    expect(await ids(5)).not.toEqual(await ids(6));
    expect(new Set(await ids(5)).size).toBe(2);
  });
});

describe("Expo push assertions and control routes", () => {
  it("records what each token was sent, with the original fields", async () => {
    const server = setup();
    await send(server, [
      { to: ALICE, title: "A", data: { appointmentId: 1 }, sound: "default" },
      { to: BOB, title: "B" },
    ]);
    const [record] = sentTo(server.store, ALICE);
    expect(record.message).toEqual({ to: ALICE, title: "A", data: { appointmentId: 1 }, sound: "default" });
    expect(sentTo(server.store, BOB)).toHaveLength(1);
    expect(sentTo(server.store, "ExponentPushToken[nobody]")).toHaveLength(0);
  });

  it("lists messages at /_expo/messages with filters", async () => {
    const server = setup();
    await send(server, [{ to: ALICE, title: "Reminder" }, { to: BOB, title: "Promo" }, { to: "bad" }]);
    const get = async (query: string) =>
      (
        (await (await server.app.request(`${base}/_expo/messages${query}`)).json()) as {
          data: Array<{ token: string }>;
        }
      ).data;
    expect(await get("")).toHaveLength(3);
    expect((await get(`?token=${encodeURIComponent(ALICE)}`)).map((message) => message.token)).toEqual([ALICE]);
    expect(await get("?title=Promo")).toHaveLength(1);
    expect(await get("?status=error")).toHaveLength(1);
  });

  it("records failed requests too", async () => {
    const server = setup();
    await send(server, { body: "no to" });
    await send(server, { to: ALICE });
    const body = (await (await server.app.request(`${base}/_expo/requests`)).json()) as {
      data: Array<{ status: number; error_code: string | null; recipients: number }>;
    };
    expect(body.data.map((record) => [record.status, record.error_code, record.recipients])).toEqual([
      [400, "VALIDATION_ERROR", 0],
      [200, null, 1],
    ]);
  });

  it("replaces rules with PUT /_expo/rules and zeroes their hit counts", async () => {
    const server = setup();
    const put = (failures: unknown) =>
      server.app.request(`${base}/_expo/rules`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ failures }),
      });
    expect((await put([{ times: 1, fail: { at: "ticket", error: "MessageRateExceeded" } }])).status).toBe(200);
    expect((await ticketsOf(await send(server, [{ to: ALICE }])))[0].status).toBe("error");
    expect((await ticketsOf(await send(server, [{ to: ALICE }])))[0].status).toBe("ok");
    await put([{ times: 1, fail: { at: "ticket", error: "MessageRateExceeded" } }]);
    expect((await ticketsOf(await send(server, [{ to: ALICE }])))[0].status).toBe("error");
    expect((await put([{ fail: { at: "ticket", error: "Nope" } }])).status).toBe(400);
  });

  it("registers a device with POST /_expo/devices", async () => {
    const server = setup();
    const post = (body: unknown) =>
      server.app.request(`${base}/_expo/devices`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await post({ token: ALICE, registered: false })).status).toBe(201);
    expect((await post({ token: ALICE, registered: true })).status).toBe(200);
    expect((await post({ registered: true })).status).toBe(400);
  });

  it("keeps the stored project and platform of a device updated without them", async () => {
    const server = setup({
      devices: [
        { token: ALICE, project: "@acme/blink", platform: "ios" },
        { token: BOB, project: "@acme/crowdia" },
      ],
    });
    const response = await server.app.request(`${base}/_expo/devices`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: ALICE, registered: false }),
    });
    expect(response.status).toBe(200);
    const saved = (await response.json()) as { data: { project: string; platform: string; registered: boolean } };
    expect(saved.data).toMatchObject({ project: "@acme/blink", platform: "ios", registered: false });

    const again = await server.app.request(`${base}/_expo/devices`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: ALICE }),
    });
    const kept = (await again.json()) as { data: { project: string; platform: string; registered: boolean } };
    expect(kept.data).toMatchObject({ project: "@acme/blink", platform: "ios", registered: false });

    const rejected = await send(server, [{ to: ALICE }, { to: BOB }]);
    expect(rejected.status).toBe(400);
    const body = (await rejected.json()) as { errors: Array<{ code: string }> };
    expect(body.errors[0].code).toBe("PUSH_TOO_MANY_EXPERIENCE_IDS");
  });

  it("rejects an empty project without touching the stored device", async () => {
    const server = setup({
      devices: [
        { token: ALICE, project: "@acme/blink" },
        { token: BOB, project: "@acme/crowdia" },
      ],
    });
    const post = (body: unknown) =>
      server.app.request(`${base}/_expo/devices`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    for (const project of ["", "   ", null]) {
      const response = await post({ token: ALICE, project });
      expect(response.status).toBe(400);
      const body = (await response.json()) as { errors: Array<{ code: string; message: string }> };
      expect(body.errors[0].code).toBe("VALIDATION_ERROR");
      expect(body.errors[0].message).toContain("devices[0].project");
    }

    const keptResponse = await post({ token: ALICE });
    expect(keptResponse.status).toBe(200);
    const kept = (await keptResponse.json()) as { data: { project: string } };
    expect(kept.data.project).toBe("@acme/blink");

    const rejected = await send(server, [{ to: ALICE }, { to: BOB }]);
    expect(rejected.status).toBe(400);
    const body = (await rejected.json()) as { errors: Array<{ code: string }> };
    expect(body.errors[0].code).toBe("PUSH_TOO_MANY_EXPERIENCE_IDS");
  });

  it("resets the call record and rules to the seed", async () => {
    const server = setup({
      failures: [{ id: "seeded", times: 1, fail: { at: "ticket", error: "MessageRateExceeded" } }],
    });
    await send(server, { to: ALICE });
    addFailure(server.store, { id: "extra", fail: { at: "ticket", error: "InvalidCredentials" } });
    expect(sentMessages(server.store)).toHaveLength(1);
    const reset = await server.app.request(`${base}/_expo/reset`, { method: "POST" });
    expect(reset.status).toBe(200);
    expect(sentMessages(server.store)).toHaveLength(0);
    // The seeded rule has its budget back and the runtime rule is gone.
    const data = await ticketsOf(await send(server, [{ to: ALICE }, { to: ALICE }]));
    expect(data.map((ticket) => ticket.status)).toEqual(["error", "ok"]);
    resetExpo(server.store);
    expect(sentMessages(server.store)).toHaveLength(0);
  });

  it("refuses control calls that come from another site", async () => {
    const server = setup();
    const foreign = await server.app.request(`${base}/_expo/reset`, {
      method: "POST",
      headers: { Origin: "https://evil.example", Host: "localhost:4000" },
    });
    expect(foreign.status).toBe(403);
    const same = await server.app.request(`${base}/_expo/reset`, {
      method: "POST",
      headers: { Origin: "http://localhost:4000", Host: "localhost:4000" },
    });
    expect(same.status).toBe(200);
    const loopback = await server.app.request(`${base}/_expo/reset`, {
      method: "POST",
      headers: { Origin: "http://127.0.0.1:4000", Host: "localhost:4000" },
    });
    expect(loopback.status).toBe(200);
  });

  it("renders sent notifications at /inbox", async () => {
    const server = setup();
    expect(await (await server.app.request(`${base}/inbox`)).text()).toContain("No notifications sent yet");
    await send(server, { to: ALICE, title: "Haircut <b>today</b>" });
    const html = await (await server.app.request(`${base}/inbox`)).text();
    expect(html).toContain("Haircut &lt;b&gt;today&lt;/b&gt;");
    expect(html).toContain("1 notification sent");
  });
});

describe("Expo origin checks", () => {
  const EVIL = "https://evil.example";

  interface Route {
    method: string;
    path: string;
    body?: unknown;
    /** Status for a caller the service answers. */
    ok: number;
  }

  const routes: Route[] = [
    { method: "GET", path: "/inbox", ok: 200 },
    { method: "GET", path: "/_expo/messages", ok: 200 },
    { method: "GET", path: "/_expo/requests", ok: 200 },
    { method: "GET", path: "/_expo/rules", ok: 200 },
    { method: "PUT", path: "/_expo/rules", body: { failures: [] }, ok: 200 },
    { method: "POST", path: "/_expo/devices", body: { token: ALICE }, ok: 201 },
    { method: "POST", path: "/_expo/reset", ok: 200 },
    { method: "OPTIONS", path: "/_expo/messages", ok: 204 },
    { method: "POST", path: "/--/api/v2/push/send", body: { to: ALICE }, ok: 200 },
    { method: "POST", path: "/--/api/v2/push/getReceipts", body: { ids: [] }, ok: 200 },
  ];

  function call(server: Server, route: Route, origin?: string, host?: string): Promise<Response> {
    return server.app.request(`${base}${route.path}`, {
      method: route.method,
      headers: {
        ...(route.body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(origin === undefined ? {} : { Origin: origin }),
        ...(host === undefined ? {} : { Host: host }),
      },
      body: route.body === undefined ? undefined : JSON.stringify(route.body),
    });
  }

  it.each(routes)("refuses $method $path from another site, preflight included", async (route) => {
    const server = setup();
    await send(server, { to: ALICE, title: "kept" });
    const response = await call(server, route, EVIL);

    expect(response.status).toBe(403);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(await response.text()).not.toContain("kept");
    expect(sentMessages(server.store)).toHaveLength(1);
  });

  it.each(routes)("answers $method $path for a caller that is not a browser page", async (route) => {
    const server = setup();
    const response = await call(server, route);

    expect(response.status).toBe(route.ok);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  it.each([`${base}`, "http://127.0.0.1:4000", "http://[::1]:4000"])(
    "answers every route for the emulator's own page at %s",
    async (origin) => {
      for (const route of routes) {
        const server = setup();
        const response = await call(server, route, origin);

        expect(response.status).toBe(route.ok);
        expect(response.headers.get("access-control-allow-origin")).toBe(origin);
        expect(response.headers.get("vary")).toContain("Origin");
      }
    },
  );

  it.each(routes)("answers $method $path for a page on another local port", async (route) => {
    const server = setup();
    const origin = "http://localhost:8081";
    const response = await call(server, route, origin);
    const control = route.path.startsWith("/_expo");

    expect(response.status).toBe(control ? 403 : route.ok);
    expect(response.headers.get("access-control-allow-origin")).toBe(control ? null : origin);
  });

  it.each(routes)("never answers $method $path with a wildcard allowed origin", async (route) => {
    for (const origin of [EVIL, "http://localhost:8081", base, undefined]) {
      const server = setup();
      const response = await call(server, route, origin);
      expect(response.headers.get("access-control-allow-origin")).not.toBe("*");
    }
  });

  it("refuses a preflight from another site and allows one from its own page", async () => {
    const server = setup();
    const preflight = (origin: string) =>
      server.app.request(`${base}/_expo/messages`, {
        method: "OPTIONS",
        headers: {
          Origin: origin,
          "Access-Control-Request-Method": "GET",
          "Access-Control-Request-Headers": "content-type",
        },
      });

    const foreign = await preflight(EVIL);
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get("access-control-allow-origin")).toBeNull();

    const own = await preflight(base);
    expect(own.status).toBe(204);
    expect(own.headers.get("access-control-allow-origin")).toBe(base);
    expect(own.headers.get("access-control-allow-methods")).toContain("GET");
    expect(own.headers.get("access-control-allow-headers")).toBe("content-type");
  });

  it("refuses a page that reaches the emulator under another host name", async () => {
    const server = setup();
    const response = await call(
      server,
      { method: "GET", path: "/_expo/messages", ok: 200 },
      "http://evil.example:4000",
      "evil.example:4000",
    );

    expect(response.status).toBe(403);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("judges the host of a caller that is not a browser page", async () => {
    const server = setup();
    for (const host of ["localhost:4000", "127.0.0.1:4000", "[::1]:4000", "192.168.1.20:4000"]) {
      const response = await server.app.request(`${base}/_expo/messages`, { headers: { Host: host } });

      expect(response.status).toBe(200);
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
    }
  });

  it("refuses a caller without an Origin header that reaches the emulator under another host name", async () => {
    const server = setup();
    await send(server, { to: ALICE, title: "kept" });
    const response = await server.app.request(`${base}/inbox`, { headers: { Host: "evil.example:4015" } });

    expect(response.status).toBe(403);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(await response.text()).not.toContain("kept");
  });

  it("answers a page served from the configured base URL", async () => {
    const configured = "https://expo.test.example";
    const server = createServer(expoPlugin, { baseUrl: configured });
    const response = await server.app.request(`${base}/_expo/messages`, { headers: { Origin: configured } });

    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe(configured);
  });

  it("does not trust a base URL the runtime derived from a request", async () => {
    const derived = createServer(expoPlugin, { baseUrl: "http://evil.example:4015", baseUrlDerived: true });
    for (const origin of [undefined, "http://evil.example:4015"]) {
      const response = await derived.app.request(`${base}/inbox`, {
        headers: { Host: "evil.example:4015", ...(origin === undefined ? {} : { Origin: origin }) },
      });

      expect(response.status).toBe(403);
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
    }
  });

  it("trusts an explicitly configured base URL", async () => {
    const explicit = createServer(expoPlugin, { baseUrl: "http://evil.example:4015", baseUrlDerived: false });

    const direct = await explicit.app.request(`${base}/inbox`, { headers: { Host: "evil.example:4015" } });
    expect(direct.status).toBe(200);

    const own = await explicit.app.request(`${base}/inbox`, {
      headers: { Host: "evil.example:4015", Origin: "http://evil.example:4015" },
    });
    expect(own.status).toBe(200);
    expect(own.headers.get("access-control-allow-origin")).toBe("http://evil.example:4015");
  });

  it("refuses an opaque origin", async () => {
    const server = setup();
    const response = await call(server, { method: "GET", path: "/inbox", ok: 200 }, "null");

    expect(response.status).toBe(403);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("Expo push request size caps", () => {
  it("answers 413 for a wire body over the limit and records the rejected call", async () => {
    const server = setup();
    const response = await send(server, JSON.stringify({ to: ALICE, body: "x".repeat(MAX_BODY_BYTES) }));
    expect(response.status).toBe(413);
    const body = (await response.json()) as { errors: Array<{ code: string; message: string }> };
    expect(body.errors[0].code).toBe("PAYLOAD_TOO_LARGE");
    // The body was not read to the end, so the connection cannot be reused.
    expect(response.headers.get("connection")).toBe("close");
    expect(sentMessages(server.store)).toHaveLength(0);
    const log = (await (await server.app.request(`${base}/_expo/requests`)).json()) as {
      data: Array<{ status: number; error_code: string | null }>;
    };
    expect(log.data.map((record) => [record.status, record.error_code])).toEqual([[413, "PAYLOAD_TOO_LARGE"]]);
  });

  it("answers 413 for a gzip body that inflates past the decompressed limit", async () => {
    const server = setup();
    const payload = JSON.stringify({ to: ALICE, data: { blob: "x".repeat(MAX_DECODED_BODY_BYTES) } });
    const compressed = gzipSync(Buffer.from(payload, "utf8"));
    // The compressed body passes the wire cap, so only the decoded cap can reject it.
    expect(compressed.byteLength).toBeLessThan(MAX_BODY_BYTES);
    const response = await send(server, compressed, { "Content-Encoding": "gzip" });
    expect(response.status).toBe(413);
    const body = (await response.json()) as { errors: Array<{ code: string }> };
    expect(body.errors[0].code).toBe("PAYLOAD_TOO_LARGE");
    expect(sentMessages(server.store)).toHaveLength(0);
  });

  it("answers 413 for a control body over the wire limit", async () => {
    const server = setup();
    const response = await server.app.request(`${base}/_expo/rules`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ failures: [{ match: { title: "x".repeat(MAX_BODY_BYTES) }, fail: { at: "ok" } }] }),
    });
    expect(response.status).toBe(413);
    const body = (await response.json()) as { errors: Array<{ code: string }> };
    expect(body.errors[0].code).toBe("PAYLOAD_TOO_LARGE");
    expect(((await (await server.app.request(`${base}/_expo/rules`)).json()) as { data: unknown[] }).data).toEqual([]);
  });

  it("keeps the newest messages and drops the oldest once the cap is reached", async () => {
    const server = setup();
    const batches = MAX_EXPO_MESSAGES / 100 + 1;
    for (let batch = 0; batch < batches; batch += 1) {
      const messages = Array.from({ length: 100 }, (_, index) => ({ to: ALICE, data: { n: batch * 100 + index } }));
      expect((await send(server, messages)).status).toBe(200);
    }
    const kept = sentMessages(server.store);
    expect(kept).toHaveLength(MAX_EXPO_MESSAGES);
    expect(kept[0].message.data).toEqual({ n: batches * 100 - MAX_EXPO_MESSAGES });
    expect(kept[kept.length - 1].message.data).toEqual({ n: batches * 100 - 1 });
  }, 20000);

  it("keeps the newest request log entries and drops the oldest once the cap is reached", async () => {
    const server = setup();
    const total = MAX_EXPO_REQUESTS + 5;
    for (let index = 0; index < total; index += 1) await send(server, { to: ALICE });
    const log = (await (await server.app.request(`${base}/_expo/requests`)).json()) as {
      data: Array<{ id: number; status: number }>;
    };
    expect(log.data).toHaveLength(MAX_EXPO_REQUESTS);
    expect(log.data[0].id).toBe(total - MAX_EXPO_REQUESTS + 1);
    expect(log.data[log.data.length - 1].id).toBe(total);
    expect(sentMessages(server.store)).toHaveLength(total);
  }, 20000);
});
