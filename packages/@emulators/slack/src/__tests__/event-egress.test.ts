import { isIP } from "node:net";
import type { WebhookAddressResolver, WebhookTransport, WebhookTransportRequest } from "@emulators/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getSlackStore, seedFromConfig } from "../index.js";
import { syncSlackEventSubscriptions } from "../events.js";
import { slackEventEgressPolicy } from "../helpers.js";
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

/** Records every hostname the dispatcher resolves, so a test can count the lookups a sequence of events causes. */
function countingResolver(answers: Record<string, string[]>) {
  const calls: string[] = [];
  const resolver: WebhookAddressResolver = async (hostname) => {
    calls.push(hostname);
    const addresses = answers[hostname];
    if (!addresses) return testSlackAddresses(hostname);
    return addresses.map((address) => ({ address, family: isIP(address) === 6 ? 6 : 4 }));
  };
  return { calls, resolver };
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
    // A dispatch reconciles the subscription of an app that subscribes to the emitted event.
    await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: "first delivery" });
    expect(setup.webhooks.getSubscriptions("slack")).toHaveLength(1);
    expect(capture.requests).toHaveLength(1);

    // The same name now answers with a loopback address, so the next attempt resolves and refuses it.
    rebound = true;
    await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: "rebound delivery" });

    expect(capture.requests).toHaveLength(1);
    const delivery = setup.webhooks.getDeliveries().at(-1)!;
    expect(delivery).toMatchObject({ status_code: null, success: false });

    const eventId = (delivery.payload as { event_id: string }).event_id;
    expect(eventId).toMatch(/^Ev[0-9A-F]{32}$/);
    expect(await post(setup, "_slack/simulate/event-retry", { event_id: eventId })).toMatchObject({
      ok: true,
      success: false,
      status_code: null,
    });
    expect(capture.requests).toHaveLength(1);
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

  it("parses dotted and hex IPv4-mapped addresses the same way", () => {
    const policy = slackEventEgressPolicy();
    const publicUrl = new URL("https://events.example/slack");
    const localUrl = new URL("http://localhost:3000/slack");
    const namedLocalUrl = new URL("http://receiver.localhost.:3000/slack");

    for (const loopback of ["::ffff:127.0.0.1", "::ffff:7f00:1"]) {
      expect(policy.allowsAddress(publicUrl, loopback)).toBe(false);
      expect(policy.allowsAddress(localUrl, loopback)).toBe(true);
      expect(policy.allowsAddress(namedLocalUrl, loopback)).toBe(true);
    }
    for (const blocked of ["::ffff:10.0.0.1", "::ffff:a00:1", "::ffff:169.254.169.254", "::ffff:a9fe:a9fe"]) {
      expect(policy.allowsAddress(publicUrl, blocked)).toBe(false);
      expect(policy.allowsAddress(localUrl, blocked)).toBe(false);
      expect(policy.allowsAddress(namedLocalUrl, blocked)).toBe(false);
    }
    for (const publicAddress of ["::ffff:8.8.8.8", "::ffff:808:808"]) {
      expect(policy.allowsAddress(publicUrl, publicAddress)).toBe(true);
    }
  });

  it("refuses a public name that answers with an IPv4-mapped loopback address in either spelling", async () => {
    const capture = captureTransport();
    const setup = createSlackTestApp(base, {
      resolver: resolverFor({
        "local-alias.example": ["::ffff:127.0.0.1"],
        "local-alias-hex.example": ["::ffff:7f00:1"],
        "metadata-v6.example": ["::ffff:169.254.169.254"],
        "private-v6.example": ["::ffff:10.0.0.1"],
        localhost: ["::ffff:127.0.0.1"],
        "receiver.localhost.": ["::ffff:7f00:1"],
      }),
      transport: capture.transport,
    });
    seedEventApp(setup);

    for (const blocked of [
      "https://local-alias.example/slack",
      "https://local-alias-hex.example/slack",
      "https://metadata-v6.example/slack",
      "https://private-v6.example/slack",
    ]) {
      expect(await setRequestUrl(setup, blocked)).toEqual({ ok: false, error: "invalid_request_url" });
    }
    expect(setup.webhooks.getSubscriptions("slack")).toEqual([]);

    const general = getSlackStore(setup.store).channels.findOneBy("name", "general")!;
    await post(setup, "api/conversations.invite", { channel: general.channel_id, users: botUserId });

    for (const receiver of [
      { requestUrl: "http://localhost:4321/slack", address: "::ffff:127.0.0.1" },
      { requestUrl: "http://receiver.localhost.:4321/slack", address: "::ffff:7f00:1" },
    ]) {
      expect(await setRequestUrl(setup, receiver.requestUrl)).toMatchObject({ ok: true });
      await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: "mapped loopback" });
      expect(capture.requests.at(-1)).toMatchObject({ address: { address: receiver.address, family: 6 } });
    }
  });

  it("retires the previous receiver when the replacement resolves to a blocked address", async () => {
    const capture = captureTransport();
    let replacementBlocked = false;
    const setup = createSlackTestApp(base, {
      resolver: async (hostname) =>
        hostname === "replacement.example" && replacementBlocked
          ? [{ address: "169.254.169.254", family: 4 }]
          : testSlackAddresses(hostname),
      transport: capture.transport,
    });
    seedEventApp(setup, { request_url: "https://events.example/slack", bot_events: ["message.channels"] });
    const ss = getSlackStore(setup.store);
    const general = ss.channels.findOneBy("name", "general")!;
    await post(setup, "api/conversations.invite", { channel: general.channel_id, users: botUserId });
    await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: "before the move" });
    expect(capture.requests.map((request) => request.url.toString())).toEqual(["https://events.example/slack"]);
    expect(setup.webhooks.getSubscriptions("slack", `slack-app:${appId}`)).toHaveLength(1);

    replacementBlocked = true;
    const app = ss.oauthApps.findOneBy("app_id", appId)!;
    ss.oauthApps.update(app.id, {
      event_subscriptions: { request_url: "https://replacement.example/slack", bot_events: ["message.channels"] },
    });
    await syncSlackEventSubscriptions(setup.store, setup.webhooks);

    // The rejected replacement removes the receiver that was active for the previous configuration.
    expect(setup.webhooks.getSubscriptions("slack", `slack-app:${appId}`)).toEqual([]);
    await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: "after the move" });
    expect(capture.requests).toHaveLength(1);
    expect(setup.webhooks.getDeliveries()).toHaveLength(1);
  });

  it("does not repeat the address lookup for a rejected configuration", async () => {
    const counted = countingResolver({ "blocked.example": ["169.254.169.254"] });
    const setup = createSlackTestApp(base, { resolver: counted.resolver });
    seedEventApp(setup, { request_url: "https://blocked.example/slack", bot_events: ["message.channels"] });
    const ss = getSlackStore(setup.store);
    const general = ss.channels.findOneBy("name", "general")!;
    await post(setup, "api/conversations.invite", { channel: general.channel_id, users: botUserId });
    expect(counted.calls).toEqual([]);

    for (const text of ["first", "second", "third"]) {
      await post(setup, "api/chat.postMessage", { channel: general.channel_id, text });
    }
    expect(counted.calls).toEqual(["blocked.example"]);

    const app = ss.oauthApps.findOneBy("app_id", appId)!;
    ss.oauthApps.update(app.id, {
      event_subscriptions: { request_url: "https://blocked.example/v2", bot_events: ["message.channels"] },
    });
    await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: "after the change" });
    expect(counted.calls).toEqual(["blocked.example", "blocked.example"]);
  });

  it("registers a re-saved subscription once its hostname answers publicly", async () => {
    const answers: Record<string, string[]> = { "moved.example": ["169.254.169.254"] };
    const counted = countingResolver(answers);
    const capture = captureTransport();
    const setup = createSlackTestApp(base, { resolver: counted.resolver, transport: capture.transport });
    seedEventApp(setup, { request_url: "https://moved.example/slack", bot_events: ["message.channels"] });
    const ss = getSlackStore(setup.store);
    const general = ss.channels.findOneBy("name", "general")!;
    await post(setup, "api/conversations.invite", { channel: general.channel_id, users: botUserId });

    // The rejected endpoint settles once, so the events that follow repeat no lookup.
    for (const text of ["first", "second"]) {
      await post(setup, "api/chat.postMessage", { channel: general.channel_id, text });
    }
    expect(counted.calls).toEqual(["moved.example"]);
    expect(setup.webhooks.getSubscriptions("slack")).toEqual([]);
    expect(setup.webhooks.getDeliveries()).toEqual([]);

    // The same hostname now answers with a public address, and saving the identical subscription reconciles it.
    answers["moved.example"] = ["203.0.113.10"];
    const saved = await post(setup, `_slack/apps/${appId}/event-subscriptions`, {
      request_url: "https://moved.example/slack",
      bot_events: ["message.channels"],
    });
    expect(saved).toMatchObject({ ok: true });

    const registered = setup.webhooks.getSubscriptions("slack");
    expect(registered).toHaveLength(1);
    expect(registered[0]!.active).toBe(true);
    expect(registered[0]!.url).toBe("https://moved.example/slack");

    await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: "delivered" });
    expect(capture.requests.map((request) => request.url.toString())).toEqual(["https://moved.example/slack"]);
    expect(setup.webhooks.getDeliveries()).toMatchObject([{ success: true }]);
  });

  it("registers a re-saved subscription while an earlier reconciliation still awaits its lookup", async () => {
    let entered!: () => void;
    let savedLookup!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const savedPreflight = new Promise<void>((resolve) => {
      savedLookup = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[] = [];
    // The reconciliation that started first keeps its refused answer; every later lookup sees the public one.
    const resolver: WebhookAddressResolver = async (hostname) => {
      calls.push(hostname);
      if (calls.length === 1) {
        entered();
        await gate;
        return [{ address: "169.254.169.254", family: 4 }];
      }
      if (calls.length === 2) savedLookup();
      return [{ address: "203.0.113.10", family: 4 }];
    };
    const setup = createSlackTestApp(base, { resolver });
    seedEventApp(setup, { request_url: "https://race.example/slack", bot_events: ["message.channels"] });

    const passive = syncSlackEventSubscriptions(setup.store, setup.webhooks);
    await started;

    // Saving the identical subscription passes its own check and queues behind the suspended reconciliation.
    const posted = post(setup, `_slack/apps/${appId}/event-subscriptions`, {
      request_url: "https://race.example/slack",
      bot_events: ["message.channels"],
    });
    await savedPreflight;
    // Run the save through its stored update and its queued sync before the earlier lookup answers.
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    const [saved] = await Promise.all([posted, passive]);

    expect(saved).toMatchObject({ ok: true });
    const registered = setup.webhooks.getSubscriptions("slack").filter((subscription) => subscription.active);
    expect(registered).toHaveLength(1);
    expect(registered[0]!.url).toBe("https://race.example/slack");
    // The save looked the endpoint up itself instead of reusing the refused result of the earlier reconciliation.
    expect(calls).toEqual(["race.example", "race.example", "race.example"]);
  });

  it("does not look up addresses for an app that is not subscribed to the emitted event", async () => {
    const counted = countingResolver({ "events.example": ["203.0.113.10"] });
    const capture = captureTransport();
    const setup = createSlackTestApp(base, { resolver: counted.resolver, transport: capture.transport });
    seedEventApp(setup, { request_url: "https://events.example/slack", bot_events: ["app_mention"] });
    const ss = getSlackStore(setup.store);
    const general = ss.channels.findOneBy("name", "general")!;
    await post(setup, "api/conversations.invite", { channel: general.channel_id, users: botUserId });
    await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: "no mention" });

    expect(counted.calls).toEqual([]);
    expect(setup.webhooks.getSubscriptions("slack")).toEqual([]);

    await post(setup, "api/chat.postMessage", { channel: general.channel_id, text: `<@${botUserId}> hello` });
    // The first lookup validates the newly subscribed receiver, the second one delivers to it.
    expect(counted.calls).toEqual(["events.example", "events.example"]);
    expect(capture.requests).toHaveLength(1);
  });

  it("does not look up addresses for an app with no subscribed events", async () => {
    const counted = countingResolver({ "events.example": ["203.0.113.10"] });
    const capture = captureTransport();
    const setup = createSlackTestApp(base, { resolver: counted.resolver, transport: capture.transport });
    seedEventApp(setup, { request_url: "https://events.example/slack", bot_events: [] });
    const general = getSlackStore(setup.store).channels.findOneBy("name", "general")!;
    await post(setup, "api/conversations.invite", { channel: general.channel_id, users: botUserId });
    for (const text of ["first", "second"]) {
      await post(setup, "api/chat.postMessage", { channel: general.channel_id, text });
    }

    expect(counted.calls).toEqual([]);
    expect(capture.requests).toEqual([]);
    expect(setup.webhooks.getSubscriptions("slack")).toEqual([]);
  });
});
