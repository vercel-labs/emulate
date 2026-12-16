import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, serve } from "@emulators/core";
import type ExpoClass from "expo-server-sdk";
import { expoPlugin, resetExpo } from "../index.js";

const ALICE = "ExponentPushToken[alice-phone]";
const BOB = "ExponentPushToken[bob-phone]";

let listener: Server;
let origin: string;
let reset: () => void;
let Expo: typeof ExpoClass;

async function control(path: string, init?: RequestInit) {
  const response = await fetch(`${origin}${path}`, {
    headers: { "content-type": "application/json" },
    ...init,
  });
  expect(response.status).toBeLessThan(300);
  return response.json() as Promise<{ data: unknown }>;
}

beforeAll(async () => {
  const server = createServer(expoPlugin, { port: 0 });
  server.store.reset();
  expoPlugin.seed?.(server.store, "http://127.0.0.1");
  reset = () => resetExpo(server.store);

  listener = serve({ fetch: server.app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const address = listener.address();
  if (address === null || typeof address === "string") throw new Error("Expected a TCP address");
  origin = `http://127.0.0.1:${address.port}`;

  // expo-server-sdk reads EXPO_BASE_URL once, when the module is first imported.
  process.env.EXPO_BASE_URL = origin;
  ({ default: Expo } = await import("expo-server-sdk"));
});

afterAll(async () => {
  delete process.env.EXPO_BASE_URL;
  await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
});

beforeEach(() => {
  reset();
});

describe("expo-server-sdk against the emulator", () => {
  it("sends a message and reads its receipt", async () => {
    const expo = new Expo();
    const [ticket] = await expo.sendPushNotificationsAsync([
      { to: ALICE, title: "Reminder", body: "Haircut at 10:00" },
    ]);
    expect(ticket.status).toBe("ok");
    const id = (ticket as { id: string }).id;

    expect(await expo.getPushNotificationReceiptsAsync([id])).toEqual({ [id]: { status: "ok" } });

    const messages = (await control(`/_expo/messages?token=${encodeURIComponent(ALICE)}`)).data as Array<{
      message: { title: string };
    }>;
    expect(messages.map((record) => record.message.title)).toEqual(["Reminder"]);
  });

  it("sends 250 recipients through chunkPushNotifications, over the gzip threshold", async () => {
    const expo = new Expo();
    const messages = Array.from({ length: 250 }, (_, index) => ({
      to: `ExponentPushToken[device-${index}]`,
      body: `Appointment ${index}`,
      data: { appointmentId: index },
    }));

    const chunks = expo.chunkPushNotifications(messages);
    expect(chunks.map((chunk) => chunk.length)).toEqual([100, 100, 50]);

    const tickets = (await Promise.all(chunks.map((chunk) => expo.sendPushNotificationsAsync(chunk)))).flat();
    expect(tickets).toHaveLength(250);
    expect(tickets.every((ticket) => ticket.status === "ok")).toBe(true);
    expect(new Set(tickets.map((ticket) => (ticket as { id: string }).id)).size).toBe(250);

    const ids = tickets.map((ticket) => (ticket as { id: string }).id);
    const receipts = await expo.getPushNotificationReceiptsAsync(ids);
    expect(Object.keys(receipts)).toHaveLength(250);
  });

  it("returns an error ticket for a malformed token and keeps the ticket order", async () => {
    const expo = new Expo();
    const tickets = await expo.sendPushNotificationsAsync([
      { to: ALICE, body: "a" },
      { to: "garbage", body: "b" },
      { to: [BOB], body: "c" },
    ]);
    expect(tickets.map((ticket) => ticket.status)).toEqual(["ok", "error", "ok"]);
    expect(tickets[1]).toMatchObject({ details: { error: "DeviceNotRegistered" } });
  });

  it("surfaces DeviceNotRegistered on the receipt once a device is marked unregistered", async () => {
    await control("/_expo/devices", {
      method: "POST",
      body: JSON.stringify({ token: ALICE, registered: false }),
    });
    const expo = new Expo();
    const [ticket] = await expo.sendPushNotificationsAsync([{ to: ALICE, body: "hello" }]);
    expect(ticket.status).toBe("ok");
    const id = (ticket as { id: string }).id;
    const receipts = await expo.getPushNotificationReceiptsAsync([id]);
    expect(receipts[id]).toMatchObject({ status: "error", details: { error: "DeviceNotRegistered" } });
  });

  it("retries a 429 the way the SDK does and records every attempt", async () => {
    await control("/_expo/rules", {
      method: "PUT",
      body: JSON.stringify({ failures: [{ times: 2, fail: { at: "request" } }] }),
    });
    const expo = new Expo({ retryMinTimeout: 1 });
    const [ticket] = await expo.sendPushNotificationsAsync([{ to: ALICE, body: "flaky" }]);
    expect(ticket.status).toBe("ok");

    const requests = (await control("/_expo/requests")).data as Array<{ status: number }>;
    expect(requests.map((request) => request.status)).toEqual([429, 429, 200]);
  });

  it("throws the request error with its code when retries are exhausted", async () => {
    await control("/_expo/rules", {
      method: "PUT",
      body: JSON.stringify({ failures: [{ fail: { at: "request", status: 503, code: "SERVICE_UNAVAILABLE" } }] }),
    });
    const expo = new Expo();
    await expect(expo.sendPushNotificationsAsync([{ to: ALICE, body: "x" }])).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      statusCode: 503,
    });
  });

  it("throws VALIDATION_ERROR for a message the service rejects", async () => {
    const expo = new Expo();
    await expect(expo.sendPushNotificationsAsync([{ to: ALICE, priority: "urgent" as "high" }])).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      statusCode: 400,
    });
  });

  it("honours accessToken the same way Expo's enhanced push security does", async () => {
    const secured = createServer(expoPlugin, { port: 0 });
    secured.store.reset();
    expoPlugin.seed?.(secured.store, "http://127.0.0.1");
    const { seedFromConfig } = await import("../index.js");
    seedFromConfig(secured.store, "http://127.0.0.1", { accessToken: "expo-access" });

    const securedListener = serve({ fetch: secured.app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise<void>((resolve) => securedListener.once("listening", resolve));
    const address = securedListener.address();
    if (address === null || typeof address === "string") throw new Error("Expected a TCP address");
    const securedOrigin = `http://127.0.0.1:${address.port}`;

    const send = (token?: string) =>
      fetch(`${securedOrigin}/--/api/v2/push/send`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify([{ to: ALICE }]),
      });

    try {
      expect((await send()).status).toBe(401);
      expect((await send("expo-access")).status).toBe(200);
    } finally {
      await new Promise<void>((resolve, reject) =>
        securedListener.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
