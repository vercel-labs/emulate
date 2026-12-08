import { isIP } from "node:net";
import type { WebhookAddressResolver, WebhookTransport, WebhookTransportRequest } from "@emulators/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getSlackStore, seedFromConfig } from "../index.js";
import { syncSlackEventSubscriptions } from "../events.js";
import {
  authHeaders,
  createSlackTestApp,
  slackTestBaseUrl as base,
  slackTestToken,
  testSlackAddresses,
  type SlackTestApp,
} from "./helpers.js";

const appId = "A_EGRESS_APP";
const botId = "B_EGRESS_BOT";
const botUserId = "U_EGRESS_BOT";

function seedEventApp(setup: SlackTestApp, eventSubscriptions?: { request_url: string; bot_events?: string[] }): void {
  seedFromConfig(setup.store, base, {
    tokens: [{ token: slackTestToken, user_id: "U000000001" }],
    oauth_apps: [
      {
        app_id: appId,
        client_id: "egress-client",
        client_secret: "egress-secret",
        name: "Egress App",
        redirect_uris: [],
        bot_id: botId,
        bot_user_id: botUserId,
        bot_name: "egress-bot",
        ...(eventSubscriptions ? { event_subscriptions: eventSubscriptions } : {}),
      },
    ],
  });
}

/** Names listed here answer with the given addresses; every other name keeps the default test answer. */
function resolverFor(answers: Record<string, string[]>): WebhookAddressResolver {
  return async (hostname) => {
    const addresses = answers[hostname];
    if (!addresses) return testSlackAddresses(hostname);
    return addresses.map((address) => ({ address, family: isIP(address) === 6 ? 6 : 4 }));
  };
}

function captureTransport() {
  const requests: WebhookTransportRequest[] = [];
  const transport: WebhookTransport = async (request) => {
    requests.push(request);
    return { status: 200, ok: true };
  };
  return { requests, transport };
}

/**
 * A resolver that can hold a lookup open. With `all`, every lookup waits for `release`; otherwise only the first
 * one does, so a later sync resolves while an earlier one is still suspended.
 */
function deferredResolver(options: { all?: boolean } = {}) {
  let entered!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const resolver: WebhookAddressResolver = async (hostname) => {
    calls++;
    if (calls === 1) entered();
    if (options.all || calls === 1) await gate;
    return testSlackAddresses(hostname);
  };
  return { resolver, reached, release };
}

async function post(setup: SlackTestApp, method: string, payload: Record<string, unknown>) {
  const response = await setup.app.request(`${base}/${method}`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(payload),
  });
  return (await response.json()) as Record<string, any>;
}

function setRequestUrl(setup: SlackTestApp, requestUrl: string) {
  return post(setup, `_slack/apps/${appId}/event-subscriptions`, { request_url: requestUrl });
}

describe("Slack app event egress", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("rejects a request URL whose hostname answers with a blocked address", async () => {
    const setup = createSlackTestApp(base, {
      resolver: resolverFor({
        "metadata.example": ["169.254.169.254"],
        "private.example": ["10.1.2.3"],
        "mixed.example": ["203.0.113.10", "10.1.2.3"],
        "local-alias.example": ["127.0.0.1"],
      }),
    });
    seedEventApp(setup);

    for (const blocked of [
      "https://metadata.example/slack/events",
      "https://private.example/slack/events",
      "https://mixed.example/slack/events",
      // A public name cannot stand in for a local receiver.
      "https://local-alias.example/slack/events",
    ]) {
      expect(await setRequestUrl(setup, blocked)).toEqual({ ok: false, error: "invalid_request_url" });
    }
    // A refused registration leaves no subscription behind for the synced app.
    expect(setup.webhooks.getSubscriptions("slack")).toEqual([]);

    for (const allowed of [
      "https://events.example/slack/events",
      "http://localhost:3000/slack/events",
      "http://127.0.0.1:3000/slack/events",
      "http://[::1]:3000/slack/events",
    ]) {
      expect(await setRequestUrl(setup, allowed)).toMatchObject({ ok: true });
    }
  });

  it("keeps an allowlisted origin reachable when it answers with a blocked address", async () => {
    const setup = createSlackTestApp(base, { resolver: resolverFor({ "metadata.example": ["169.254.169.254"] }) });
    seedEventApp(setup);
    seedFromConfig(setup.store, base, { event_subscription_allowed_origins: ["https://metadata.example"] });

    expect(await setRequestUrl(setup, "https://metadata.example/slack/events")).toMatchObject({ ok: true });
    expect(setup.webhooks.getSubscriptions("slack")).toHaveLength(1);
  });

  it("leaves a blocked subscription unregistered when a dispatch syncs the app config", async () => {
    const capture = captureTransport();
    const setup = createSlackTestApp(base, {
      resolver: resolverFor({ "metadata.example": ["169.254.169.254"] }),
      transport: capture.transport,
    });
    seedEventApp(setup, { request_url: "https://metadata.example/slack", bot_events: ["message.channels"] });
    const general = getSlackStore(setup.store).channels.findOneBy("name", "general")!;
    await post(setup, "api/conversations.invite", { channel: general.channel_id, users: botUserId });

    expect(setup.webhooks.getSubscriptions("slack")).toEqual([]);
    await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: "never delivered" });
    expect(capture.requests).toEqual([]);
    expect(setup.webhooks.getDeliveries()).toEqual([]);
  });

  it("refuses the delivery and the retry when the hostname starts answering with a loopback address", async () => {
    const capture = captureTransport();
    let rebound = false;
    const setup = createSlackTestApp(base, {
      resolver: async (hostname) =>
        hostname === "rebind.example"
          ? [{ address: rebound ? "127.0.0.1" : "203.0.113.10", family: 4 }]
          : testSlackAddresses(hostname),
      transport: capture.transport,
    });
    seedEventApp(setup, { request_url: "https://rebind.example/slack", bot_events: ["message.channels"] });
    const general = getSlackStore(setup.store).channels.findOneBy("name", "general")!;
    await post(setup, "api/conversations.invite", { channel: general.channel_id, users: botUserId });
    expect(setup.webhooks.getSubscriptions("slack")).toHaveLength(1);

    // The same name now answers with a loopback address, so the next attempt resolves and refuses it.
    rebound = true;
    await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: "rebound delivery" });

    expect(capture.requests).toEqual([]);
    const delivery = setup.webhooks.getDeliveries().at(-1)!;
    expect(delivery).toMatchObject({ status_code: null, success: false });

    const eventId = (delivery.payload as { event_id: string }).event_id;
    expect(await post(setup, "_slack/simulate/event-retry", { event_id: eventId })).toMatchObject({
      ok: true,
      success: false,
      status_code: null,
    });
    expect(capture.requests).toEqual([]);
  });

  it("connects to the validated address for public, loopback, and allowlisted receivers", async () => {
    const capture = captureTransport();
    const setup = createSlackTestApp(base, {
      resolver: resolverFor({ "metadata.example": ["169.254.169.254"], localhost: ["127.0.0.1"] }),
      transport: capture.transport,
    });
    seedEventApp(setup, { request_url: "https://events.example/slack", bot_events: ["message.channels"] });
    seedFromConfig(setup.store, base, { event_subscription_allowed_origins: ["https://metadata.example"] });
    const general = getSlackStore(setup.store).channels.findOneBy("name", "general")!;
    await post(setup, "api/conversations.invite", { channel: general.channel_id, users: botUserId });

    await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: "public receiver" });
    expect(capture.requests.at(-1)).toMatchObject({ address: { address: "203.0.113.10", family: 4 } });
    expect(capture.requests.at(-1)!.url.toString()).toBe("https://events.example/slack");

    const receivers = [
      { requestUrl: "http://127.0.0.1:4321/slack", address: "127.0.0.1" },
      { requestUrl: "http://localhost:4321/slack", address: "127.0.0.1" },
      { requestUrl: "https://metadata.example/slack", address: "169.254.169.254" },
    ];
    for (const receiver of receivers) {
      expect(await setRequestUrl(setup, receiver.requestUrl)).toMatchObject({ ok: true });
      await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: `pinned ${receiver.address}` });
      expect(capture.requests.at(-1)).toMatchObject({ address: { address: receiver.address, family: 4 } });
      expect(capture.requests.at(-1)!.url.toString()).toBe(receiver.requestUrl);
    }
    expect(setup.webhooks.getDeliveries().every((delivery) => delivery.success)).toBe(true);
  });

  it("registers one active subscription when first syncs run in parallel", async () => {
    const gate = deferredResolver({ all: true });
    const setup = createSlackTestApp(base, { resolver: gate.resolver });
    seedEventApp(setup, { request_url: "https://events.example/slack", bot_events: ["message.channels"] });

    const syncs = [
      syncSlackEventSubscriptions(setup.store, setup.webhooks),
      syncSlackEventSubscriptions(setup.store, setup.webhooks),
    ];
    await gate.reached;
    gate.release();
    await Promise.all(syncs);

    const registered = setup.webhooks.getSubscriptions("slack");
    expect(registered).toHaveLength(1);
    expect(registered[0]!.active).toBe(true);
    expect(registered[0]!.url).toBe("https://events.example/slack");
  });

  it("does not register a pending sync after a concurrent delete", async () => {
    const gate = deferredResolver({ all: true });
    const setup = createSlackTestApp(base, { resolver: gate.resolver });
    seedEventApp(setup, { request_url: "https://events.example/slack", bot_events: ["message.channels"] });
    const oauthApps = getSlackStore(setup.store).oauthApps;
    const app = oauthApps.findOneBy("app_id", appId)!;

    const pending = syncSlackEventSubscriptions(setup.store, setup.webhooks);
    await gate.reached;

    oauthApps.update(app.id, { event_subscriptions: undefined });
    const afterDelete = syncSlackEventSubscriptions(setup.store, setup.webhooks);
    gate.release();
    await Promise.all([pending, afterDelete]);

    expect(setup.webhooks.getSubscriptions("slack")).toEqual([]);
  });

  it("drops a pending sync whose endpoint was replaced during resolution", async () => {
    const gate = deferredResolver();
    const setup = createSlackTestApp(base, { resolver: gate.resolver });
    seedEventApp(setup, { request_url: "https://first.example/slack", bot_events: ["message.channels"] });
    const oauthApps = getSlackStore(setup.store).oauthApps;
    const app = oauthApps.findOneBy("app_id", appId)!;

    const pending = syncSlackEventSubscriptions(setup.store, setup.webhooks);
    await gate.reached;

    oauthApps.update(app.id, {
      event_subscriptions: { request_url: "https://second.example/slack", bot_events: ["message.channels"] },
    });
    const replacement = syncSlackEventSubscriptions(setup.store, setup.webhooks);
    gate.release();
    await Promise.all([pending, replacement]);

    const active = setup.webhooks.getSubscriptions("slack").filter((subscription) => subscription.active);
    expect(active).toHaveLength(1);
    expect(active[0]!.url).toBe("https://second.example/slack");
  });

  it("accepts an explicitly allowlisted private IPv6 origin", async () => {
    const setup = createSlackTestApp(base);
    seedEventApp(setup);
    seedFromConfig(setup.store, base, { event_subscription_allowed_origins: ["https://[fd00::1]:8443"] });

    expect(await setRequestUrl(setup, "https://[fd00::1]:8443/slack")).toMatchObject({ ok: true });
    expect(setup.webhooks.getSubscriptions("slack")).toHaveLength(1);
  });

  it("matches an allowlist entry only at its exact origin", async () => {
    const setup = createSlackTestApp(base, { resolver: resolverFor({ "receiver.internal": ["10.1.2.3"] }) });
    seedEventApp(setup);
    seedFromConfig(setup.store, base, { event_subscription_allowed_origins: ["https://receiver.internal"] });

    for (const blocked of ["http://receiver.internal/slack", "https://receiver.internal:8443/slack"]) {
      expect(await setRequestUrl(setup, blocked)).toEqual({ ok: false, error: "invalid_request_url" });
    }
    expect(await setRequestUrl(setup, "https://receiver.internal/slack")).toMatchObject({ ok: true });
  });
});
