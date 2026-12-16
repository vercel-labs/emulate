import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
  Hono,
  Store,
  WebhookDispatcher,
  authMiddleware,
  createApiErrorHandler,
  createErrorHandler,
  type TokenMap,
} from "@emulators/core";
import { getGoogleStore, googlePlugin, seedFromConfig } from "../index.js";

const base = "http://localhost:4000";
const eventsPath = "/calendar/v3/calendars/room/events";
const calendarReadScope = "https://www.googleapis.com/auth/calendar.readonly";
const freeBusyScope = "https://www.googleapis.com/auth/calendar.events.freebusy";
const gmailReadScope = "https://www.googleapis.com/auth/gmail.readonly";

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return (server.address() as AddressInfo).port;
}

async function close(server: Server): Promise<void> {
  if (!server.listening) return;
  const closed = new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  server.closeAllConnections();
  await closed;
}

interface ReceivedNotification {
  headers: IncomingHttpHeaders;
  body: string;
}

async function startReceiver() {
  const messages: ReceivedNotification[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      messages.push({ headers: req.headers, body });
      res.writeHead(204).end();
    });
  });
  const port = await listen(server);
  return {
    messages,
    port,
    origin: `http://127.0.0.1:${port}`,
    address: `http://127.0.0.1:${port}/callback`,
    close: () => close(server),
  };
}

interface TestAppOptions {
  strict?: boolean;
  accessTokens?: Array<[string, { email: string; scopes: string[] }]>;
  allowedOrigins?: string[];
}

function createTestApp(options: TestAppOptions = {}) {
  const store = new Store();
  const tokenMap: TokenMap = new Map([
    ["owner-token", { login: "owner@example.com", id: 1, scopes: [] }],
    ["other-token", { login: "other@example.com", id: 2, scopes: [] }],
  ]);
  const app = new Hono();
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use("*", authMiddleware(tokenMap));
  const webhooks = new WebhookDispatcher();
  googlePlugin.register(app as any, store, webhooks, base, tokenMap);
  seedFromConfig(store, base, {
    ...(options.strict ? { strict_scopes: true } : {}),
    ...(options.allowedOrigins ? { calendar_watch_allowed_origins: options.allowedOrigins } : {}),
    users: [
      { email: "owner@example.com", name: "Owner" },
      { email: "other@example.com", name: "Other" },
    ],
    calendars: [
      { id: "room", summary: "Room" },
      { id: "other-calendar", summary: "Other calendar", user_email: "other@example.com" },
    ],
  });

  for (const [token, record] of options.accessTokens ?? []) {
    tokenMap.set(token, { login: record.email, id: 9, scopes: record.scopes });
  }
  if (options.accessTokens?.length) {
    store.setData(
      "google.oauth.accessTokens",
      new Map(
        options.accessTokens.map(([token, record]) => [
          token,
          { ...record, expiresAt: Date.now() + 3_600_000, refreshToken: "refresh-token" },
        ]),
      ),
    );
  }

  const request = (path: string, init: { method?: string; body?: unknown; token?: string | null } = {}) => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (init.token !== null) headers.Authorization = `Bearer ${init.token ?? "owner-token"}`;
    return app.request(`${base}${path}`, {
      method: init.method ?? "GET",
      headers,
      ...(init.body === undefined
        ? {}
        : { body: typeof init.body === "string" ? init.body : JSON.stringify(init.body) }),
    });
  };

  return { app, store, webhooks, gs: getGoogleStore(store), request };
}

describe("Calendar watch channels", () => {
  it("delivers sync on registration and exists for committed writes", async () => {
    const receiver = await startReceiver();
    try {
      const { request, gs } = createTestApp({ allowedOrigins: [receiver.origin] });
      const watch = await request(`${eventsPath}/watch`, {
        method: "POST",
        body: {
          id: "room-channel",
          type: "web_hook",
          address: receiver.address,
          token: "callback-token",
        },
      });
      expect(watch.status).toBe(200);
      const channel = (await watch.json()) as {
        kind: string;
        id: string;
        resourceId: string;
        resourceUri: string;
        expiration: string;
        token: string;
      };
      expect(channel).toMatchObject({
        kind: "api#channel",
        id: "room-channel",
        resourceUri: `${base}/calendar/v3/calendars/room/events`,
        token: "callback-token",
      });
      expect(channel.resourceId).toEqual(expect.any(String));
      expect(Number(channel.expiration)).toBeGreaterThan(Date.now());
      expect(Number(channel.expiration)).toBeLessThanOrEqual(Date.now() + 7 * 24 * 60 * 60 * 1000);

      expect(receiver.messages).toHaveLength(1);
      expect(receiver.messages[0]!.headers).toMatchObject({
        "x-goog-channel-id": "room-channel",
        "x-goog-message-number": "1",
        "x-goog-resource-id": channel.resourceId,
        "x-goog-resource-state": "sync",
        "x-goog-resource-uri": channel.resourceUri,
        "x-goog-channel-token": "callback-token",
      });
      expect(Date.parse(String(receiver.messages[0]!.headers["x-goog-channel-expiration"]))).toBeGreaterThan(
        Date.now(),
      );
      expect(receiver.messages[0]!.body).toBe("");
      expect(receiver.messages[0]!.headers).not.toHaveProperty("x-github-event");

      const created = await request(eventsPath, {
        method: "POST",
        body: { summary: "Booking", start: { date: "2026-09-07" }, end: { date: "2026-09-08" } },
      });
      expect(created.status).toBe(200);
      const event = (await created.json()) as { id: string };
      expect(receiver.messages).toHaveLength(2);
      expect(receiver.messages[1]!.headers).toMatchObject({
        "x-goog-message-number": "2",
        "x-goog-resource-state": "exists",
      });

      expect((await request(`${eventsPath}/${event.id}`, { method: "PATCH", body: { summary: "Moved" } })).status).toBe(
        200,
      );
      expect((await request(`${eventsPath}/${event.id}`, { method: "DELETE" })).status).toBe(204);
      expect(receiver.messages.map((message) => message.headers["x-goog-message-number"])).toEqual([
        "1",
        "2",
        "3",
        "4",
      ]);
      expect(receiver.messages.map((message) => message.headers["x-goog-resource-state"])).toEqual([
        "sync",
        "exists",
        "exists",
        "exists",
      ]);
      expect(gs.calendarChannels.all()[0]).toMatchObject({ last_delivery_status: 204, message_number: 4 });
    } finally {
      await receiver.close();
    }
  });

  it("sends nothing for reads and failed writes", async () => {
    const receiver = await startReceiver();
    try {
      const { request } = createTestApp({ allowedOrigins: [receiver.origin] });
      expect(
        (
          await request(`${eventsPath}/watch`, {
            method: "POST",
            body: { id: "quiet-channel", type: "web_hook", address: receiver.address },
          })
        ).status,
      ).toBe(200);
      expect(receiver.messages).toHaveLength(1);

      expect((await request(eventsPath)).status).toBe(200);
      expect((await request(eventsPath, { method: "POST", body: {} })).status).toBe(400);
      expect((await request(`${eventsPath}/missing`, { method: "PATCH", body: { summary: "x" } })).status).toBe(404);
      expect((await request(`${eventsPath}/missing`, { method: "DELETE" })).status).toBe(404);
      expect(receiver.messages).toHaveLength(1);
    } finally {
      await receiver.close();
    }
  });

  it("requires the matching channel and resource ids to stop", async () => {
    const receiver = await startReceiver();
    try {
      const { request, gs } = createTestApp({ allowedOrigins: [receiver.origin] });
      const watch = await request(`${eventsPath}/watch`, {
        method: "POST",
        body: { id: "stop-channel", type: "webhook", address: receiver.address },
      });
      const channel = (await watch.json()) as { id: string; resourceId: string };

      expect((await request("/calendar/v3/channels/stop", { method: "POST", body: { id: channel.id } })).status).toBe(
        400,
      );
      expect(
        (
          await request("/calendar/v3/channels/stop", {
            method: "POST",
            body: { id: channel.id, resourceId: "wrong-resource" },
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await request("/calendar/v3/channels/stop", {
            method: "POST",
            token: "other-token",
            body: { id: channel.id, resourceId: channel.resourceId },
          })
        ).status,
      ).toBe(404);

      const stopped = await request("/calendar/v3/channels/stop", {
        method: "POST",
        body: { id: channel.id, resourceId: channel.resourceId },
      });
      expect(stopped.status).toBe(204);
      expect(await stopped.text()).toBe("");
      expect(gs.calendarChannels.all()).toHaveLength(0);

      await request(eventsPath, {
        method: "POST",
        body: { summary: "After stop", start: { date: "2026-09-07" }, end: { date: "2026-09-08" } },
      });
      expect(receiver.messages).toHaveLength(1);
      expect(
        (
          await request("/calendar/v3/channels/stop", {
            method: "POST",
            body: { id: channel.id, resourceId: channel.resourceId },
          })
        ).status,
      ).toBe(404);
    } finally {
      await receiver.close();
    }
  });

  it("validates channel input and callback addresses", async () => {
    const receiver = await startReceiver();
    try {
      const { request, gs } = createTestApp({ allowedOrigins: [receiver.origin] });
      const valid = { id: "channel-a", type: "web_hook", address: receiver.address };
      expect((await request(`${eventsPath}/watch`, { method: "POST", body: valid })).status).toBe(200);

      const duplicate = await request(`${eventsPath}/watch`, { method: "POST", body: valid });
      expect(duplicate.status).toBe(400);
      expect(await duplicate.json()).toMatchObject({ error: { errors: [{ reason: "channelIdNotUnique" }] } });

      for (const body of [
        { ...valid, id: "" },
        { ...valid, id: "c".repeat(65) },
        { ...valid, id: "long-token", token: "t".repeat(257) },
        { ...valid, id: "bad-type", type: "socket" },
        { ...valid, id: "file-url", address: "file:///tmp/callback" },
        { ...valid, id: "credentials", address: "http://user:pass@127.0.0.1/callback" },
        { ...valid, id: "metadata", address: "https://169.254.169.254/latest/meta-data" },
        { ...valid, id: "private", address: "https://10.0.0.5/hook" },
        { ...valid, id: "ula", address: "https://[fd00::1]/hook" },
        { ...valid, id: "remote-http", address: "http://example.com/hook" },
        { ...valid, id: "past-expiration", expiration: 1 },
      ]) {
        const response = await request(`${eventsPath}/watch`, { method: "POST", body });
        expect(response.status, JSON.stringify(body)).toBe(400);
      }
      expect(gs.calendarChannels.all()).toHaveLength(1);

      expect((await request(`${eventsPath}/watch`, { method: "POST", body: "{not json" })).status).toBe(400);
      expect(
        (
          await request("/calendar/v3/calendars/missing/events/watch", {
            method: "POST",
            body: { ...valid, id: "missing-calendar" },
          })
        ).status,
      ).toBe(404);
    } finally {
      await receiver.close();
    }
  });

  it("caps the requested lifetime at seven days", async () => {
    const receiver = await startReceiver();
    try {
      const { request } = createTestApp({ allowedOrigins: [receiver.origin] });
      const requested = Date.now() + 30 * 24 * 60 * 60 * 1000;
      const watch = await request(`${eventsPath}/watch`, {
        method: "POST",
        body: { id: "long-lived", type: "web_hook", address: receiver.address, expiration: requested },
      });
      expect(watch.status).toBe(200);
      const channel = (await watch.json()) as { expiration: string };
      expect(Number(channel.expiration)).toBeLessThanOrEqual(Date.now() + 7 * 24 * 60 * 60 * 1000);
    } finally {
      await receiver.close();
    }
  });

  it("accepts params.ttl in seconds", async () => {
    const receiver = await startReceiver();
    try {
      const { request } = createTestApp({ allowedOrigins: [receiver.origin] });
      const watch = await request(`${eventsPath}/watch`, {
        method: "POST",
        body: { id: "ttl-channel", type: "web_hook", address: receiver.address, params: { ttl: "60" } },
      });
      expect(watch.status).toBe(200);
      const channel = (await watch.json()) as { expiration: string };
      expect(Number(channel.expiration)).toBeLessThanOrEqual(Date.now() + 60_000);
      expect(Number(channel.expiration)).toBeGreaterThan(Date.now());
    } finally {
      await receiver.close();
    }
  });

  it("shares one resourceId across overlapping watches and stops them independently", async () => {
    const receiver = await startReceiver();
    try {
      const { request } = createTestApp({ allowedOrigins: [receiver.origin] });
      const first = await request(`${eventsPath}/watch`, {
        method: "POST",
        body: { id: "watch-a", type: "web_hook", address: receiver.address },
      });
      const second = await request(`${eventsPath}/watch`, {
        method: "POST",
        body: { id: "watch-b", type: "web_hook", address: receiver.address },
      });
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      const firstChannel = (await first.json()) as { id: string; resourceId: string };
      const secondChannel = (await second.json()) as { id: string; resourceId: string };
      expect(firstChannel.resourceId).toBe(secondChannel.resourceId);
      expect(firstChannel.resourceId).toMatch(/^[0-9a-f]{16}$/);

      expect(
        (
          await request("/calendar/v3/channels/stop", {
            method: "POST",
            body: { id: firstChannel.id, resourceId: firstChannel.resourceId },
          })
        ).status,
      ).toBe(204);
      const before = receiver.messages.length;
      expect(
        (
          await request(eventsPath, {
            method: "POST",
            body: { summary: "After one stop", start: { date: "2026-09-07" }, end: { date: "2026-09-08" } },
          })
        ).status,
      ).toBe(200);
      expect(receiver.messages).toHaveLength(before + 1);
      expect(receiver.messages.at(-1)!.headers).toMatchObject({
        "x-goog-channel-id": "watch-b",
        "x-goog-message-number": "2",
        "x-goog-resource-state": "exists",
      });
    } finally {
      await receiver.close();
    }
  });

  it("scopes channels to the authenticated user and calendar", async () => {
    const receiver = await startReceiver();
    try {
      const { request } = createTestApp({ allowedOrigins: [receiver.origin] });
      expect(
        (
          await request(`${eventsPath}/watch`, {
            method: "POST",
            body: { id: "owner-channel", type: "web_hook", address: receiver.address },
          })
        ).status,
      ).toBe(200);
      expect(receiver.messages).toHaveLength(1);

      expect(
        (
          await request("/calendar/v3/calendars/other-calendar/events/watch", {
            method: "POST",
            body: { id: "foreign-channel", type: "web_hook", address: receiver.address },
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await request("/calendar/v3/calendars/other-calendar/events", {
            method: "POST",
            token: "other-token",
            body: { summary: "Other booking", start: { date: "2026-09-07" }, end: { date: "2026-09-08" } },
          })
        ).status,
      ).toBe(200);
      expect(receiver.messages).toHaveLength(1);
    } finally {
      await receiver.close();
    }
  });

  it("keeps committed writes when a callback fails", async () => {
    let disconnect = false;
    const server = createServer((req, res) => {
      if (disconnect) {
        req.socket.destroy();
        return;
      }
      req.resume();
      res.writeHead(503).end();
    });
    const port = await listen(server);
    try {
      const { request, gs } = createTestApp({ allowedOrigins: [`http://127.0.0.1:${port}`] });
      expect(
        (
          await request(`${eventsPath}/watch`, {
            method: "POST",
            body: { id: "failing", type: "web_hook", address: `http://127.0.0.1:${port}/callback` },
          })
        ).status,
      ).toBe(200);
      expect(gs.calendarChannels.all()[0]).toMatchObject({ last_delivery_status: 503 });

      const created = await request(eventsPath, {
        method: "POST",
        body: { summary: "Saved", start: { date: "2026-09-07" }, end: { date: "2026-09-08" } },
      });
      expect(created.status).toBe(200);
      const saved = (await created.json()) as { id: string };
      expect(gs.calendarEvents.all().some((entry) => entry.google_id === saved.id)).toBe(true);

      disconnect = true;
      expect((await request(`${eventsPath}/${saved.id}`, { method: "DELETE" })).status).toBe(204);
      expect(gs.calendarChannels.all()[0]).toMatchObject({ last_delivery_status: null, message_number: 3 });
      expect(gs.calendarEvents.all().some((entry) => entry.google_id === saved.id)).toBe(false);
    } finally {
      await close(server);
    }
  });

  it("applies strict scopes to watch and stop", async () => {
    const receiver = await startReceiver();
    try {
      const { request } = createTestApp({
        strict: true,
        allowedOrigins: [receiver.origin],
        accessTokens: [
          ["readonly-token", { email: "owner@example.com", scopes: [calendarReadScope] }],
          ["gmail-token", { email: "owner@example.com", scopes: [gmailReadScope] }],
          ["freebusy-token", { email: "owner@example.com", scopes: [freeBusyScope] }],
        ],
      });
      const body = { id: "strict-channel", type: "web_hook", address: receiver.address };
      expect((await request(`${eventsPath}/watch`, { method: "POST", body, token: null })).status).toBe(401);
      const wrongScope = await request(`${eventsPath}/watch`, { method: "POST", body, token: "gmail-token" });
      expect(wrongScope.status).toBe(403);
      expect(await wrongScope.json()).toMatchObject({ error: { errors: [{ reason: "insufficientPermissions" }] } });

      const watch = await request(`${eventsPath}/watch`, { method: "POST", body, token: "readonly-token" });
      expect(watch.status).toBe(200);
      const channel = (await watch.json()) as { id: string; resourceId: string };
      expect(
        (await request("/calendar/v3/channels/stop", { method: "POST", body: channel, token: "gmail-token" })).status,
      ).toBe(403);
      expect(
        (await request("/calendar/v3/channels/stop", { method: "POST", body: channel, token: "readonly-token" }))
          .status,
      ).toBe(204);

      const freeBusyWatch = await request(`${eventsPath}/watch`, {
        method: "POST",
        body: { id: "freebusy-channel", type: "web_hook", address: receiver.address },
        token: "freebusy-token",
      });
      expect(freeBusyWatch.status).toBe(200);
      const freeBusyChannel = (await freeBusyWatch.json()) as { id: string; resourceId: string };
      expect(
        (
          await request("/calendar/v3/channels/stop", {
            method: "POST",
            body: freeBusyChannel,
            token: "freebusy-token",
          })
        ).status,
      ).toBe(204);
      expect((await request(eventsPath, { token: "freebusy-token" })).status).toBe(403);
    } finally {
      await receiver.close();
    }
  });

  it("prunes an expired channel when its id is reused so stop halts the replacement", async () => {
    const receiver = await startReceiver();
    try {
      const { store, request } = createTestApp({ allowedOrigins: [receiver.origin] });
      const first = await request(`${eventsPath}/watch`, {
        method: "POST",
        body: { id: "reused-after-expiry", type: "web_hook", address: receiver.address },
      });
      expect(first.status).toBe(200);
      const gs = getGoogleStore(store);
      const expired = gs.calendarChannels.findOneBy("channel_id", "reused-after-expiry")!;
      gs.calendarChannels.update(expired.id, { expiration: Date.now() - 1000 });

      const replacement = await request(`${eventsPath}/watch`, {
        method: "POST",
        body: { id: "reused-after-expiry", type: "web_hook", address: receiver.address },
      });
      expect(replacement.status).toBe(200);
      const channel = (await replacement.json()) as { id: string; resourceId: string };
      expect(gs.calendarChannels.findBy("channel_id", "reused-after-expiry")).toHaveLength(1);

      expect((await request("/calendar/v3/channels/stop", { method: "POST", body: channel })).status).toBe(204);
      const deliveredBefore = receiver.messages.length;
      expect(
        (
          await request(eventsPath, {
            method: "POST",
            body: { summary: "Silent", start: { date: "2026-09-09" }, end: { date: "2026-09-10" } },
          })
        ).status,
      ).toBe(200);
      expect(receiver.messages.length).toBe(deliveredBefore);
    } finally {
      await receiver.close();
    }
  });
});

describe("Calendar watch channel callback isolation", () => {
  it("refuses loopback callback addresses by default", async () => {
    const receiver = await startReceiver();
    try {
      const { request, gs } = createTestApp();
      for (const [index, address] of [
        `http://127.0.0.1:${receiver.port}/hook`,
        `https://127.0.0.1:${receiver.port}/hook`,
        `http://localhost:${receiver.port}/hook`,
        `https://localhost:${receiver.port}/hook`,
        `https://[::1]:${receiver.port}/hook`,
      ].entries()) {
        const response = await request(`${eventsPath}/watch`, {
          method: "POST",
          body: { id: `blocked-${index}`, type: "web_hook", address },
        });
        expect(response.status, address).toBe(400);
        expect(await response.json(), address).toMatchObject({ error: { errors: [{ reason: "invalidArgument" }] } });
      }
      expect(receiver.messages).toHaveLength(0);
      expect(gs.calendarChannels.all()).toHaveLength(0);
    } finally {
      await receiver.close();
    }
  });

  it("delivers to an allowlisted local origin and refuses other loopback origins", async () => {
    const receiver = await startReceiver();
    try {
      const { request, gs } = createTestApp({ allowedOrigins: [receiver.origin] });
      expect(
        (
          await request(`${eventsPath}/watch`, {
            method: "POST",
            body: { id: "allowed-channel", type: "web_hook", address: receiver.address },
          })
        ).status,
      ).toBe(200);
      expect(receiver.messages).toHaveLength(1);

      for (const [index, address] of [
        `http://127.0.0.1:${receiver.port + 1}/hook`,
        `http://localhost:${receiver.port}/hook`,
      ].entries()) {
        const response = await request(`${eventsPath}/watch`, {
          method: "POST",
          body: { id: `refused-${index}`, type: "web_hook", address },
        });
        expect(response.status, address).toBe(400);
      }
      expect(receiver.messages).toHaveLength(1);
      expect(gs.calendarChannels.all()).toHaveLength(1);
    } finally {
      await receiver.close();
    }
  });

  it("rejects an allowlist entry that is not an exact origin", () => {
    expect(() =>
      seedFromConfig(new Store(), base, { calendar_watch_allowed_origins: ["http://127.0.0.1:8080/path"] }),
    ).toThrow(/absolute http\(s\) origins/);
  });

  it("stops delivering once the operator revokes the allowed origin", async () => {
    const receiver = await startReceiver();
    try {
      const { store, request, gs } = createTestApp({ allowedOrigins: [receiver.origin] });
      expect(
        (
          await request(`${eventsPath}/watch`, {
            method: "POST",
            body: { id: "revoked-channel", type: "web_hook", address: receiver.address },
          })
        ).status,
      ).toBe(200);
      expect(receiver.messages).toHaveLength(1);

      store.setData("google.calendar_watch_allowed_origins", []);
      expect(
        (
          await request(eventsPath, {
            method: "POST",
            body: { summary: "After revoke", start: { date: "2026-09-07" }, end: { date: "2026-09-08" } },
          })
        ).status,
      ).toBe(200);
      expect(receiver.messages).toHaveLength(1);
      expect(gs.calendarChannels.all()[0]).toMatchObject({ last_delivery_status: null, message_number: 2 });
    } finally {
      await receiver.close();
    }
  });
});
