import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import twilio from "twilio";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getTwilioStore,
  seedFromConfig,
  twilioPlugin,
  DEFAULT_ACCOUNT_SID,
  DEFAULT_API_KEY_SID,
  DEFAULT_AUTH_TOKEN,
  DEFAULT_MESSAGING_SERVICE_SID,
  DEFAULT_PHONE_NUMBER,
  DEFAULT_VERIFY_SERVICE_SID,
} from "../index.js";
import { Hono, Store, WebhookDispatcher, type AppEnv } from "@emulators/core";
import { closeTwilioWebhooks, waitForTwilioWebhooks, watchTwilioStoreResets } from "../helpers.js";
import { basicAuth, createTwilioTestApp, formBody, formHeaders } from "./helpers.js";

describe("Twilio emulator", () => {
  let setup: ReturnType<typeof createTwilioTestApp>;

  beforeEach(() => {
    setup = createTwilioTestApp();
    vi.restoreAllMocks();
  });

  afterEach(async () => {
    await closeTwilioWebhooks(getTwilioStore(setup.store));
    vi.unstubAllGlobals();
  });

  it("requires Basic auth and fetches the seeded account", async () => {
    const missingAuth = await setup.app.request(`http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}.json`);
    expect(missingAuth.status).toBe(401);

    const res = await setup.app.request(`http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}.json`, {
      headers: { Authorization: basicAuth() },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.sid).toBe(DEFAULT_ACCOUNT_SID);
    expect(body.friendly_name).toBe("Local Twilio Account");
  });

  it("applies seed config to default resources without duplicating them", () => {
    seedFromConfig(setup.store, "http://localhost:4301", {
      account: {
        sid: DEFAULT_ACCOUNT_SID,
        auth_token: "custom_auth_token",
        friendly_name: "Custom Twilio Account",
      },
      api_keys: [{ sid: DEFAULT_API_KEY_SID, secret: "custom_api_secret", friendly_name: "Custom API Key" }],
      phone_numbers: [
        {
          phone_number: DEFAULT_PHONE_NUMBER,
          friendly_name: "Custom SMS Number",
          sms_url: "http://app.local/twilio/sms",
          sms_method: "GET",
          voice_url: "http://app.local/twilio/voice",
        },
      ],
      messaging_services: [
        {
          friendly_name: "Local Messaging Service",
          phone_numbers: [DEFAULT_PHONE_NUMBER],
          inbound_request_url: "http://app.local/twilio/messaging-service-inbound",
          status_callback: "http://app.local/twilio/status",
        },
      ],
      verify_services: [{ friendly_name: "Local Verify Service", code: "654321", default_channel: "call" }],
      conversations: { services: [{ friendly_name: "Local Conversations" }] },
    });

    const ts = getTwilioStore(setup.store);
    expect(ts.accounts.findOneBy("sid", DEFAULT_ACCOUNT_SID)?.friendly_name).toBe("Custom Twilio Account");
    expect(ts.apiKeys.all()).toHaveLength(1);
    expect(ts.apiKeys.findOneBy("sid", DEFAULT_API_KEY_SID)?.secret).toBe("custom_api_secret");
    expect(ts.phoneNumbers.all()).toHaveLength(1);
    expect(ts.phoneNumbers.findOneBy("phone_number", DEFAULT_PHONE_NUMBER)?.sms_url).toBe(
      "http://app.local/twilio/sms",
    );
    expect(ts.phoneNumbers.findOneBy("phone_number", DEFAULT_PHONE_NUMBER)?.sms_method).toBe("GET");
    expect(ts.messagingServices.all()).toHaveLength(1);
    expect(ts.messagingServices.findOneBy("sid", DEFAULT_MESSAGING_SERVICE_SID)?.inbound_request_url).toBe(
      "http://app.local/twilio/messaging-service-inbound",
    );
    expect(ts.messagingServicePhoneNumbers.all()).toHaveLength(1);
    expect(ts.verifyServices.all()).toHaveLength(1);
    expect(ts.verifyServices.findOneBy("sid", DEFAULT_VERIFY_SERVICE_SID)?.code).toBe("654321");
    expect(ts.conversationServices.all()).toHaveLength(1);
  });

  it("creates, reads, updates, and deletes messages", async () => {
    const create = await setup.app.request(
      `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages.json`,
      {
        method: "POST",
        headers: formHeaders(),
        body: formBody({ To: "+15550001111", From: DEFAULT_PHONE_NUMBER, Body: "Ahoy" }),
      },
    );
    expect(create.status).toBe(201);
    const created = (await create.json()) as any;
    expect(created.sid).toMatch(/^SM/);
    expect(created.status).toBe("queued");

    const list = await setup.app.request(`http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages.json`, {
      headers: { Authorization: basicAuth() },
    });
    const listed = (await list.json()) as any;
    expect(listed.messages).toHaveLength(1);

    const update = await setup.app.request(
      `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages/${created.sid}.json`,
      {
        method: "POST",
        headers: formHeaders(),
        body: formBody({ Status: "delivered" }),
      },
    );
    const updated = (await update.json()) as any;
    expect(updated.status).toBe("delivered");

    const del = await setup.app.request(
      `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages/${created.sid}.json`,
      {
        method: "DELETE",
        headers: { Authorization: basicAuth() },
      },
    );
    expect(del.status).toBe(204);
  });

  it("validates MessagingServiceSid even when From is supplied", async () => {
    const create = await setup.app.request(
      `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages.json`,
      {
        method: "POST",
        headers: formHeaders(),
        body: formBody({
          To: "+15550001111",
          From: DEFAULT_PHONE_NUMBER,
          MessagingServiceSid: "MG11111111111111111111111111111111",
          Body: "Invalid service",
        }),
      },
    );
    expect(create.status).toBe(400);
    const error = (await create.json()) as any;
    expect(error.code).toBe(20404);
    expect(getTwilioStore(setup.store).messages.all()).toHaveLength(0);
  });

  it("removes Messaging Service sender assignments when phone numbers are deleted", async () => {
    const ts = getTwilioStore(setup.store);
    const number = ts.phoneNumbers.findOneBy("phone_number", DEFAULT_PHONE_NUMBER)!;
    expect(ts.messagingServicePhoneNumbers.findBy("phone_number_sid", number.sid)).toHaveLength(1);

    const del = await setup.app.request(
      `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/IncomingPhoneNumbers/${number.sid}.json`,
      {
        method: "DELETE",
        headers: { Authorization: basicAuth() },
      },
    );
    expect(del.status).toBe(204);
    expect(ts.messagingServicePhoneNumbers.findBy("phone_number_sid", number.sid)).toHaveLength(0);

    const create = await setup.app.request(
      `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages.json`,
      {
        method: "POST",
        headers: formHeaders(),
        body: formBody({
          To: "+15550001111",
          MessagingServiceSid: DEFAULT_MESSAGING_SERVICE_SID,
          Body: "No sender",
        }),
      },
    );
    expect(create.status).toBe(400);
    const error = (await create.json()) as any;
    expect(error.code).toBe(21712);
    expect(ts.messages.all()).toHaveLength(0);
  });

  it("dispatches signed message callbacks and captures deliveries", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("ok", { status: 200 })),
    );
    const number = getTwilioStore(setup.store).phoneNumbers.findOneBy("phone_number", DEFAULT_PHONE_NUMBER)!;
    getTwilioStore(setup.store).phoneNumbers.update(number.id, {
      status_callback: "http://app.local/twilio/status",
    });

    await setup.app.request(`http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages.json`, {
      method: "POST",
      headers: formHeaders(),
      body: formBody({ To: "+15550001111", From: DEFAULT_PHONE_NUMBER, Body: "Callback" }),
    });
    await waitForTwilioWebhooks(getTwilioStore(setup.store));

    const delivery = getTwilioStore(setup.store).webhookDeliveries.all()[0];
    expect(delivery.event).toBe("message.queued");
    expect(delivery.request_headers["X-Twilio-Signature"]).toBeTruthy();
    expect(delivery.request_body.MessageStatus).toBe("queued");
  });

  it("signs StatusCallback URLs without their fragment", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("ok", { status: 200 })),
    );
    const ts = getTwilioStore(setup.store);
    const createMessage = (statusCallback: string) =>
      setup.app.request(`http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages.json`, {
        method: "POST",
        headers: formHeaders(),
        body: formBody({
          To: "+15550001111",
          From: DEFAULT_PHONE_NUMBER,
          Body: "Fragment",
          StatusCallback: statusCallback,
        }),
      });

    expect((await createMessage("https://example.test/hook#rp=5xx")).status).toBe(201);
    expect((await createMessage("https://example.test/hook?query=1#frag")).status).toBe(201);
    await waitForTwilioWebhooks(ts);

    const deliveries = ts.webhookDeliveries.all();
    // The fragment is never sent, so it is neither recorded nor signed.
    expect(deliveries.map((delivery) => delivery.url)).toEqual([
      "https://example.test/hook",
      "https://example.test/hook?query=1",
    ]);
    for (const [index, url] of ["https://example.test/hook", "https://example.test/hook?query=1"].entries()) {
      const delivery = deliveries[index];
      expect(
        twilio.validateRequest(
          DEFAULT_AUTH_TOKEN,
          delivery.request_headers["X-Twilio-Signature"],
          url,
          delivery.request_body,
        ),
      ).toBe(true);
    }
    // Signing the fragment URL would not match what a receiver validates against.
    expect(
      twilio.validateRequest(
        DEFAULT_AUTH_TOKEN,
        deliveries[0].request_headers["X-Twilio-Signature"],
        "https://example.test/hook#rp=5xx",
        deliveries[0].request_body,
      ),
    ).toBe(false);
  });

  it("returns messages.create before a slow StatusCallback settles", async () => {
    const ts = getTwilioStore(setup.store);
    const received: Array<{ url: string; body: string }> = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        received.push({ url: req.url ?? "", body });
        setTimeout(() => {
          res.statusCode = 200;
          res.end("ok");
        }, 500);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const port = (server.address() as AddressInfo).port;
      const callbackUrl = `http://127.0.0.1:${port}/hook`;
      const started = performance.now();
      const create = await setup.app.request(
        `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages.json`,
        {
          method: "POST",
          headers: formHeaders(),
          body: formBody({
            To: "+15550001111",
            From: DEFAULT_PHONE_NUMBER,
            Body: "Slow callback",
            StatusCallback: callbackUrl,
          }),
        },
      );
      const elapsed = performance.now() - started;

      expect(create.status).toBe(201);
      // The receiver holds the callback for 500ms; create must not wait for it.
      expect(elapsed).toBeLessThan(250);

      await waitForTwilioWebhooks(ts);
      expect(received).toHaveLength(1);
      expect(received[0].url).toBe("/hook");

      const delivery = ts.webhookDeliveries.all()[0];
      expect(delivery.event).toBe("message.queued");
      expect(delivery.url).toBe(callbackUrl);
      expect(delivery.success).toBe(true);
      const params = Object.fromEntries(new URLSearchParams(received[0].body));
      expect(
        twilio.validateRequest(DEFAULT_AUTH_TOKEN, delivery.request_headers["X-Twilio-Signature"], callbackUrl, params),
      ).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });

  it("records a failed background callback without an unhandled rejection", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("callback boom");
      }),
    );
    const ts = getTwilioStore(setup.store);

    const create = await setup.app.request(
      `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages.json`,
      {
        method: "POST",
        headers: formHeaders(),
        body: formBody({
          To: "+15550001111",
          From: DEFAULT_PHONE_NUMBER,
          Body: "Broken callback",
          StatusCallback: "https://example.test/hook",
        }),
      },
    );
    expect(create.status).toBe(201);

    await waitForTwilioWebhooks(ts);
    const delivery = ts.webhookDeliveries.all()[0];
    expect(delivery.event).toBe("message.queued");
    expect(delivery.success).toBe(false);
    expect(delivery.error).toContain("callback boom");
  });

  it("aborts pending background callbacks when the emulator closes", async () => {
    let callbackSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            callbackSignal = init?.signal ?? undefined;
            callbackSignal?.addEventListener("abort", () => reject(new Error("callback aborted")));
          }),
      ),
    );
    const ts = getTwilioStore(setup.store);

    const create = await setup.app.request(
      `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages.json`,
      {
        method: "POST",
        headers: formHeaders(),
        body: formBody({
          To: "+15550001111",
          From: DEFAULT_PHONE_NUMBER,
          Body: "Pending callback",
          StatusCallback: "https://example.test/hook",
        }),
      },
    );
    expect(create.status).toBe(201);

    await closeTwilioWebhooks(ts);
    expect(callbackSignal?.aborted).toBe(true);
    const delivery = ts.webhookDeliveries.all()[0];
    expect(delivery.event).toBe("message.queued");
    expect(delivery.success).toBe(false);
    expect(delivery.error).toContain("callback aborted");
  });

  it("drops pre-reset status callbacks and keeps delivering new ones after reset", async () => {
    const oldSignals: Array<AbortSignal | undefined> = [];
    let firstStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://example.test/old") {
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal ?? undefined;
          oldSignals.push(signal);
          firstStarted?.();
          // Settle a tick after the abort, so the error handler runs once the store is already reset.
          signal?.addEventListener("abort", () => setTimeout(() => reject(new Error("callback aborted")), 20));
        });
      }
      return Promise.resolve(new Response("ok", { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const send = (body: string, statusCallback: string) =>
      setup.app.request(`http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages.json`, {
        method: "POST",
        headers: formHeaders(),
        body: formBody({ To: "+15550001111", From: DEFAULT_PHONE_NUMBER, Body: body, StatusCallback: statusCallback }),
      });

    // One callback in flight on a stalled receiver, and a later status callback for the same message
    // queued behind it.
    const create = await send("In flight", "https://example.test/old");
    expect(create.status).toBe(201);
    const { sid } = (await create.json()) as { sid: string };
    await started;
    const messageUrl = `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages/${sid}.json`;
    const update = setup.app.request(messageUrl, {
      method: "POST",
      headers: formHeaders(),
      body: formBody({ Status: "sent" }),
    });
    // Wait until the update has stored its status, which means its callback is queued.
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const current = await setup.app.request(messageUrl, { headers: formHeaders() });
      if (((await current.json()) as { status: string }).status === "sent") break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    setup.store.reset();
    twilioPlugin.seed?.(setup.store, "http://localhost:4301");
    const ts = getTwilioStore(setup.store);

    expect(oldSignals).toHaveLength(1);
    expect(oldSignals[0]?.aborted).toBe(true);
    // The update whose callback was dropped still answers.
    expect((await update).status).toBe(200);

    // The emulator stays usable: a message sent after reset still delivers its callback.
    expect((await send("After reset", "https://example.test/new")).status).toBe(201);
    await waitForTwilioWebhooks(ts);

    // The queued pre-reset callback never reached the receiver.
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
      "https://example.test/old",
      "https://example.test/new",
    ]);
    // Neither the aborted nor the dropped callback wrote into the reset store.
    const deliveries = ts.webhookDeliveries.all();
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].url).toBe("https://example.test/new");
    expect(deliveries[0].success).toBe(true);
    expect(deliveries[0].request_body.Body).toBe("After reset");
  });

  it("keeps one callback queue across a restore whose snapshot omits twilio.accounts", async () => {
    let oldSignal: AbortSignal | undefined;
    let oldSettled = false;
    let oldStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      oldStarted = resolve;
    });
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://example.test/stalled") {
        return new Promise<Response>((_resolve, reject) => {
          oldSignal = init?.signal ?? undefined;
          oldStarted?.();
          oldSignal?.addEventListener("abort", () =>
            setTimeout(() => {
              oldSettled = true;
              reject(new Error("callback aborted"));
            }, 20),
          );
        });
      }
      return Promise.resolve(new Response("ok", { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const send = (body: string, statusCallback: string) =>
      setup.app.request(`http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages.json`, {
        method: "POST",
        headers: formHeaders(),
        body: formBody({ To: "+15550001111", From: DEFAULT_PHONE_NUMBER, Body: body, StatusCallback: statusCallback }),
      });

    // A snapshot that keeps the delivery log but drops the accounts collection.
    expect((await send("Delivered", "https://example.test/ok")).status).toBe(201);
    await waitForTwilioWebhooks(getTwilioStore(setup.store));
    const snap = setup.store.snapshot();
    expect(snap.collections["twilio.webhook_deliveries"]).toBeDefined();
    delete snap.collections["twilio.accounts"];

    expect((await send("In flight", "https://example.test/stalled")).status).toBe(201);
    await started;
    setup.store.restore(snap);

    // The reset listener found the queue holding the in-flight callback, not a fresh one.
    expect(oldSignal?.aborted).toBe(true);
    // A wrapper built after the restore sees new collections but waits on the same queue.
    const ts = getTwilioStore(setup.store);
    await waitForTwilioWebhooks(ts);
    expect(oldSettled).toBe(true);
    expect(ts.webhookDeliveries.all().map((d) => d.url)).toEqual(["https://example.test/ok"]);

    // Close also reaches that queue, so callbacks scheduled afterwards are skipped.
    twilioPlugin.seed?.(setup.store, "http://localhost:4301");
    await twilioPlugin.close?.(setup.store);
    expect((await send("After close", "https://example.test/ok")).status).toBe(201);
    await waitForTwilioWebhooks(getTwilioStore(setup.store));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("registers the reset listener once per store and removes it on close", async () => {
    const store = new Store();
    const unsubscribes: Array<ReturnType<typeof vi.fn>> = [];
    const onReset = store.onReset.bind(store);
    const spy = vi.spyOn(store, "onReset").mockImplementation((listener) => {
      const unsubscribe = vi.fn(onReset(listener));
      unsubscribes.push(unsubscribe);
      return unsubscribe;
    });

    twilioPlugin.register(new Hono<AppEnv>(), store, new WebhookDispatcher(), "http://localhost:4301");
    watchTwilioStoreResets(store);
    twilioPlugin.register(new Hono<AppEnv>(), store, new WebhookDispatcher(), "http://localhost:4301");
    expect(spy).toHaveBeenCalledTimes(1);

    await twilioPlugin.close?.(store);
    expect(unsubscribes).toHaveLength(1);
    expect(unsubscribes[0]).toHaveBeenCalledTimes(1);
    // Closing twice is harmless, and a closed store is never watched again.
    await closeTwilioWebhooks(getTwilioStore(store));
    watchTwilioStoreResets(store);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(unsubscribes[0]).toHaveBeenCalledTimes(1);
    expect(() => store.reset()).not.toThrow();
  });

  it("re-registers the reset listener after its unsubscribe is called", () => {
    const store = new Store();
    const spy = vi.spyOn(store, "onReset");
    const unwatch = watchTwilioStoreResets(store);
    watchTwilioStoreResets(store);
    expect(spy).toHaveBeenCalledTimes(1);
    unwatch();
    unwatch();
    watchTwilioStoreResets(store);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("keeps the replacement reset listener when a stale unwatch handle is called", async () => {
    let oldSignal: AbortSignal | undefined;
    let oldStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      oldStarted = resolve;
    });
    const fetchMock = vi.fn(
      (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          oldSignal = init?.signal ?? undefined;
          oldStarted?.();
          oldSignal?.addEventListener("abort", () => reject(new Error("callback aborted")));
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    // Drop the plugin's registration, register a replacement, then call the stale handle again.
    const stop = watchTwilioStoreResets(setup.store);
    stop();
    const stopReplacement = watchTwilioStoreResets(setup.store);
    stop();
    expect(stopReplacement).not.toBe(stop);

    const res = await setup.app.request(`http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages.json`, {
      method: "POST",
      headers: formHeaders(),
      body: formBody({
        To: "+15550001111",
        From: DEFAULT_PHONE_NUMBER,
        Body: "In flight",
        StatusCallback: "https://example.test/stalled",
      }),
    });
    expect(res.status).toBe(201);
    await started;

    // The replacement listener is still registered, so the reset aborts the in-flight callback.
    setup.store.reset();
    expect(oldSignal?.aborted).toBe(true);
    await waitForTwilioWebhooks(getTwilioStore(setup.store));
    stopReplacement();
  });

  describe("callbacks scheduled during or after close", () => {
    const sendWithCallback = (body: string) =>
      setup.app.request(`http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages.json`, {
        method: "POST",
        headers: formHeaders(),
        body: formBody({
          To: "+15550001111",
          From: DEFAULT_PHONE_NUMBER,
          Body: body,
          StatusCallback: "https://example.test/hook",
        }),
      });

    it("skips callbacks scheduled after close when a queue already existed", async () => {
      const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const ts = getTwilioStore(setup.store);

      expect((await sendWithCallback("Before close")).status).toBe(201);
      await waitForTwilioWebhooks(ts);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await closeTwilioWebhooks(ts);
      expect((await sendWithCallback("After close")).status).toBe(201);
      await waitForTwilioWebhooks(ts);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(ts.webhookDeliveries.all()).toHaveLength(1);
    });

    it("skips callbacks scheduled after close when no queue existed yet", async () => {
      const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const ts = getTwilioStore(setup.store);

      await closeTwilioWebhooks(ts);
      expect((await sendWithCallback("After close")).status).toBe(201);
      await waitForTwilioWebhooks(ts);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(ts.webhookDeliveries.all()).toHaveLength(0);
    });

    it("skips callbacks scheduled while close is draining", async () => {
      const signals: Array<AbortSignal | undefined> = [];
      let firstStarted: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        firstStarted = resolve;
      });
      const fetchMock = vi.fn(
        (_url: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal ?? undefined;
            signals.push(signal);
            firstStarted?.();
            // Settle a tick after the abort so close is still draining when the next send arrives.
            signal?.addEventListener("abort", () => setTimeout(() => reject(new Error("callback aborted")), 20));
          }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const ts = getTwilioStore(setup.store);

      expect((await sendWithCallback("Pending")).status).toBe(201);
      await started;

      const closing = closeTwilioWebhooks(ts);
      expect((await sendWithCallback("During close")).status).toBe(201);
      await closing;
      await waitForTwilioWebhooks(ts);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(signals.every((signal) => signal?.aborted)).toBe(true);
      expect(ts.webhookDeliveries.all()).toHaveLength(1);
    });
  });

  it("keeps message status callbacks in FIFO order behind a blocked queued callback", async () => {
    const received: Array<string | undefined> = [];
    let releaseQueued: (() => void) | undefined;
    let queuedArrived: (() => void) | undefined;
    const queuedStarted = new Promise<void>((resolve) => {
      queuedArrived = resolve;
    });
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const params = Object.fromEntries(new URLSearchParams(body));
        received.push(params.MessageStatus);
        if (received.length === 1) {
          // Hold the first (queued) callback open so a later sent callback would overtake it
          // unless both deliveries share one FIFO queue.
          releaseQueued = () => {
            res.statusCode = 200;
            res.end("ok");
          };
          queuedArrived?.();
          return;
        }
        res.statusCode = 200;
        res.end("ok");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const port = (server.address() as AddressInfo).port;
      const callbackUrl = `http://127.0.0.1:${port}/status`;
      const create = await setup.app.request(
        `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages.json`,
        {
          method: "POST",
          headers: formHeaders(),
          body: formBody({
            To: "+15550001111",
            From: DEFAULT_PHONE_NUMBER,
            Body: "Ordering",
            StatusCallback: callbackUrl,
          }),
        },
      );
      expect(create.status).toBe(201);
      const { sid } = (await create.json()) as { sid: string };

      await queuedStarted;
      expect(received).toEqual(["queued"]);

      const update = setup.app.request(
        `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages/${sid}.json`,
        {
          method: "POST",
          headers: formHeaders(),
          body: formBody({ Status: "sent" }),
        },
      );
      // The update answers without waiting for the blocked callback, but its own callback stays
      // queued behind the one the receiver is still holding.
      expect((await update).status).toBe(200);
      const current = await setup.app.request(
        `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages/${sid}.json`,
        { headers: formHeaders() },
      );
      expect(((await current.json()) as { status: string }).status).toBe("sent");
      expect(received).toEqual(["queued"]);

      releaseQueued?.();

      await waitForTwilioWebhooks(getTwilioStore(setup.store));
      // The later sent callback arrived only after the blocked queued callback finished.
      expect(received).toEqual(["queued", "sent"]);
    } finally {
      // Release the held callback so a failed assertion cannot hang the server close.
      releaseQueued?.();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });

  it("does not hold other messages' callbacks behind a hung StatusCallback receiver", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://example.test/hung") {
        // Never answers on its own; only closing the store's callbacks aborts it.
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal ?? undefined;
          signals.push(signal);
          if (signal?.aborted) reject(new Error("callback aborted"));
          signal?.addEventListener("abort", () => reject(new Error("callback aborted")));
        });
      }
      return Promise.resolve(new Response("ok", { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const ts = getTwilioStore(setup.store);
    const send = async (body: string, statusCallback: string) => {
      const res = await setup.app.request(`http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages.json`, {
        method: "POST",
        headers: formHeaders(),
        body: formBody({ To: "+15550001111", From: DEFAULT_PHONE_NUMBER, Body: body, StatusCallback: statusCallback }),
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { sid: string }).sid;
    };
    const updateStatus = (sid: string, status: string) =>
      setup.app.request(`http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages/${sid}.json`, {
        method: "POST",
        headers: formHeaders(),
        body: formBody({ Status: status }),
      });
    const deliveredFor = (sid: string) =>
      ts.webhookDeliveries
        .all()
        .filter((delivery) => delivery.request_body.MessageSid === sid)
        .map((delivery) => delivery.event);

    // Message A's receiver hangs on its queued callback, and A's sent callback waits behind it.
    const sidA = await send("Message A", "https://example.test/hung");
    const updateStarted = performance.now();
    const updateA = updateStatus(sidA, "sent");
    for (let attempt = 0; attempt < 200 && signals.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(signals).toHaveLength(1);
    // A's update answers although its callback is still blocked behind the hung queued one.
    expect((await updateA).status).toBe(200);
    expect(performance.now() - updateStarted).toBeLessThan(1_000);

    // Message B delivers its queued and sent callbacks while A is still hung, well before the 10s timeout.
    const started = performance.now();
    const sidB = await send("Message B", "https://example.test/ok");
    const updateB = await updateStatus(sidB, "sent");
    expect(updateB.status).toBe(200);
    for (let attempt = 0; attempt < 200 && deliveredFor(sidB).length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(deliveredFor(sidB)).toEqual(["message.queued", "message.sent"]);

    // A's own callbacks stay in order: its sent callback has not overtaken the hung queued one.
    expect(deliveredFor(sidA)).toEqual([]);
    expect(fetchMock.mock.calls.filter(([input]) => String(input) === "https://example.test/hung")).toHaveLength(1);

    // Closing aborts A's hung chain and drains every message's chain.
    await closeTwilioWebhooks(ts);
    expect(signals[0]?.aborted).toBe(true);
    expect(deliveredFor(sidA)).toEqual(["message.queued"]);
    // A's sent callback was still waiting when the store closed, so it never started a request.
    expect(fetchMock.mock.calls.filter(([input]) => String(input) === "https://example.test/hung")).toHaveLength(1);
  });

  it("answers a status change requested from inside the message's own status callback", async () => {
    const received: string[] = [];
    const nestedStatuses: number[] = [];
    const nestedDurations: number[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        void (async () => {
          const params = Object.fromEntries(new URLSearchParams(body));
          received.push(params.MessageStatus);
          // Advance the same message once more from inside its own callback: first through the
          // simulator route, then through the Messages API. Both are how a receiver auto-advances
          // delivery, and waiting for the queued delivery there would block the callback it is
          // still answering until the fetch timeout.
          const nested =
            params.MessageStatus === "queued"
              ? {
                  url: "http://localhost/_twilio/simulate/message-status",
                  body: formBody({ MessageSid: params.MessageSid, Status: "sent" }),
                }
              : params.MessageStatus === "sent"
                ? {
                    url: `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages/${params.MessageSid}.json`,
                    body: formBody({ Status: "delivered" }),
                  }
                : undefined;
          if (nested) {
            const started = performance.now();
            const response = await setup.app.request(nested.url, {
              method: "POST",
              headers: formHeaders(),
              body: nested.body,
            });
            nestedDurations.push(performance.now() - started);
            nestedStatuses.push(response.status);
          }
          res.statusCode = 200;
          res.end("ok");
        })();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const port = (server.address() as AddressInfo).port;
      const create = await setup.app.request(
        `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages.json`,
        {
          method: "POST",
          headers: formHeaders(),
          body: formBody({
            To: "+15550001111",
            From: DEFAULT_PHONE_NUMBER,
            Body: "Nested",
            StatusCallback: `http://127.0.0.1:${port}/status`,
          }),
        },
      );
      expect(create.status).toBe(201);

      await waitForTwilioWebhooks(getTwilioStore(setup.store));
      // The nested calls answered, and the callbacks they queued still arrived in order.
      expect(nestedStatuses).toEqual([200, 200]);
      expect(received).toEqual(["queued", "sent", "delivered"]);
      expect(Math.max(...nestedDurations)).toBeLessThan(1_000);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });

  it("simulates inbound SMS webhooks", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("ok", { status: 200 })),
    );
    const number = getTwilioStore(setup.store).phoneNumbers.findOneBy("phone_number", DEFAULT_PHONE_NUMBER)!;
    getTwilioStore(setup.store).phoneNumbers.update(number.id, {
      sms_url: "http://app.local/twilio/inbound",
      sms_method: "POST",
    });

    const inbound = await setup.app.request("http://localhost/_twilio/simulate/inbound-message", {
      method: "POST",
      headers: formHeaders(),
      body: formBody({ To: DEFAULT_PHONE_NUMBER, From: "+15550009999", Body: "hello from user" }),
    });
    expect(inbound.status).toBe(201);
    const message = (await inbound.json()) as any;
    expect(message.direction).toBe("inbound");
    expect(message.status).toBe("received");

    const delivery = getTwilioStore(setup.store).webhookDeliveries.all()[0];
    expect(delivery.event).toBe("message.inbound");
    expect(delivery.url).toBe("http://app.local/twilio/inbound");
    expect(delivery.request_headers["X-Twilio-Signature"]).toBeTruthy();
    expect(delivery.request_body.Body).toBe("hello from user");
    expect(delivery.request_body.From).toBe("+15550009999");
  });

  it("sends inbound webhook params in the query string for GET callbacks", async () => {
    let requestedUrl = "";
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      requestedUrl = String(url);
      return new Response("ok", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const number = getTwilioStore(setup.store).phoneNumbers.findOneBy("phone_number", DEFAULT_PHONE_NUMBER)!;
    getTwilioStore(setup.store).phoneNumbers.update(number.id, {
      sms_url: "http://app.local/twilio/inbound",
      sms_method: "GET",
    });

    const inbound = await setup.app.request("http://localhost/_twilio/simulate/inbound-message", {
      method: "POST",
      headers: formHeaders(),
      body: formBody({ To: DEFAULT_PHONE_NUMBER, From: "+15550009999", Body: "hello over get" }),
    });
    expect(inbound.status).toBe(201);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const callbackUrl = new URL(requestedUrl);
    expect(`${callbackUrl.origin}${callbackUrl.pathname}`).toBe("http://app.local/twilio/inbound");
    expect(callbackUrl.searchParams.get("To")).toBe(DEFAULT_PHONE_NUMBER);
    expect(callbackUrl.searchParams.get("From")).toBe("+15550009999");
    expect(callbackUrl.searchParams.get("Body")).toBe("hello over get");

    const delivery = getTwilioStore(setup.store).webhookDeliveries.all()[0];
    expect(delivery.method).toBe("GET");
    expect(new URL(delivery.url).searchParams.get("MessageSid")).toBe(delivery.request_body.MessageSid);
  });

  it("routes inbound SMS through assigned Messaging Service inbound URLs", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("ok", { status: 200 })),
    );
    const service = getTwilioStore(setup.store).messagingServices.findOneBy("sid", DEFAULT_MESSAGING_SERVICE_SID)!;
    getTwilioStore(setup.store).messagingServices.update(service.id, {
      inbound_request_url: "http://app.local/twilio/messaging-service-inbound",
    });

    const inbound = await setup.app.request("http://localhost/_twilio/simulate/inbound-message", {
      method: "POST",
      headers: formHeaders(),
      body: formBody({ To: DEFAULT_PHONE_NUMBER, From: "+15550008888", Body: "service inbound" }),
    });
    expect(inbound.status).toBe(201);
    const message = (await inbound.json()) as any;
    expect(message.messaging_service_sid).toBe(DEFAULT_MESSAGING_SERVICE_SID);

    const delivery = getTwilioStore(setup.store).webhookDeliveries.all()[0];
    expect(delivery.event).toBe("message.inbound");
    expect(delivery.url).toBe("http://app.local/twilio/messaging-service-inbound");
    expect(delivery.request_body.MessagingServiceSid).toBe(DEFAULT_MESSAGING_SERVICE_SID);
    expect(delivery.request_body.Body).toBe("service inbound");
  });

  it("runs Verify start and check flows", async () => {
    const start = await setup.app.request(
      `http://localhost/verify/v2/Services/${DEFAULT_VERIFY_SERVICE_SID}/Verifications`,
      {
        method: "POST",
        headers: formHeaders(),
        body: formBody({ To: "+15550002222", Channel: "sms" }),
      },
    );
    expect(start.status).toBe(201);
    const verification = (await start.json()) as any;
    expect(verification.status).toBe("pending");

    const codeRes = await setup.app.request(
      `http://localhost/_twilio/simulate/verification-code?To=${encodeURIComponent("+15550002222")}`,
      {
        headers: { Authorization: basicAuth() },
      },
    );
    expect(codeRes.status).toBe(200);
    const code = (await codeRes.json()) as any;
    expect(code.code).toBe("123456");
    expect(code.verification_sid).toBe(verification.sid);

    const check = await setup.app.request(
      `http://localhost/verify/v2/Services/${DEFAULT_VERIFY_SERVICE_SID}/VerificationCheck`,
      {
        method: "POST",
        headers: formHeaders(),
        body: formBody({ To: "+15550002222", Code: "123456" }),
      },
    );
    const checked = (await check.json()) as any;
    expect(checked.status).toBe("approved");
    expect(checked.valid).toBe(true);

    const inspector = await setup.app.request("http://localhost/?tab=verify");
    const html = await inspector.text();
    expect(html).toContain("123456");
    expect(html).toContain(verification.sid);
  });

  it("supports custom OTP codes and local verification status controls", async () => {
    const start = await setup.app.request(
      `http://localhost/verify/v2/Services/${DEFAULT_VERIFY_SERVICE_SID}/Verifications`,
      {
        method: "POST",
        headers: formHeaders(),
        body: formBody({ To: "+15550004444", Channel: "sms", CustomCode: "654321" }),
      },
    );
    expect(start.status).toBe(201);
    const verification = (await start.json()) as any;

    const lookup = await setup.app.request(
      `http://localhost/_twilio/simulate/verification-code?ServiceSid=${DEFAULT_VERIFY_SERVICE_SID}&To=${encodeURIComponent("+15550004444")}`,
      {
        headers: { Authorization: basicAuth() },
      },
    );
    expect(lookup.status).toBe(200);
    const localCode = (await lookup.json()) as any;
    expect(localCode.code).toBe("654321");
    expect(localCode.verification_sid).toBe(verification.sid);

    const force = await setup.app.request("http://localhost/_twilio/simulate/verification-status", {
      method: "POST",
      headers: formHeaders(),
      body: formBody({ To: "+15550004444", ServiceSid: DEFAULT_VERIFY_SERVICE_SID, Status: "approved" }),
    });
    expect(force.status).toBe(200);
    const forced = (await force.json()) as any;
    expect(forced.status).toBe("approved");
    expect(forced.valid).toBe(true);
  });

  it("creates and completes calls", async () => {
    const create = await setup.app.request(`http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Calls.json`, {
      method: "POST",
      headers: formHeaders(),
      body: formBody({ To: "+15550003333", From: DEFAULT_PHONE_NUMBER, Twiml: "<Response><Say>Hi</Say></Response>" }),
    });
    expect(create.status).toBe(201);
    const call = (await create.json()) as any;
    expect(call.sid).toMatch(/^CA/);
    expect(call.status).toBe("ringing");

    const complete = await setup.app.request(
      `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Calls/${call.sid}.json`,
      {
        method: "POST",
        headers: formHeaders(),
        body: formBody({ Status: "completed" }),
      },
    );
    const completed = (await complete.json()) as any;
    expect(completed.status).toBe("completed");
  });

  it("rejects invalid simulator status values without mutating resources", async () => {
    const messageRes = await setup.app.request(
      `http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Messages.json`,
      {
        method: "POST",
        headers: formHeaders(),
        body: formBody({ To: "+15550001111", From: DEFAULT_PHONE_NUMBER, Body: "Status check" }),
      },
    );
    const message = (await messageRes.json()) as any;

    const invalidMessageStatus = await setup.app.request("http://localhost/_twilio/simulate/message-status", {
      method: "POST",
      headers: formHeaders(),
      body: formBody({ MessageSid: message.sid, Status: "totally-done" }),
    });
    expect(invalidMessageStatus.status).toBe(400);
    expect(getTwilioStore(setup.store).messages.findOneBy("sid", message.sid)?.status).toBe("queued");

    const callRes = await setup.app.request(`http://localhost/2010-04-01/Accounts/${DEFAULT_ACCOUNT_SID}/Calls.json`, {
      method: "POST",
      headers: formHeaders(),
      body: formBody({ To: "+15550003333", From: DEFAULT_PHONE_NUMBER, Twiml: "<Response><Say>Hi</Say></Response>" }),
    });
    const call = (await callRes.json()) as any;

    const invalidCallStatus = await setup.app.request("http://localhost/_twilio/simulate/call-status", {
      method: "POST",
      headers: formHeaders(),
      body: formBody({ CallSid: call.sid, Status: "totally-done" }),
    });
    expect(invalidCallStatus.status).toBe(400);
    expect(getTwilioStore(setup.store).calls.findOneBy("sid", call.sid)?.status).toBe("ringing");
  });

  it("creates Conversations resources", async () => {
    const serviceRes = await setup.app.request("http://localhost/conversations/v1/Services", {
      method: "POST",
      headers: formHeaders(),
      body: formBody({ FriendlyName: "Support" }),
    });
    expect(serviceRes.status).toBe(201);
    const service = (await serviceRes.json()) as any;
    expect(service.sid).toMatch(/^IS/);

    const conversationRes = await setup.app.request(
      `http://localhost/conversations/v1/Services/${service.sid}/Conversations`,
      {
        method: "POST",
        headers: formHeaders(),
        body: formBody({ FriendlyName: "Ticket 1", UniqueName: "ticket-1" }),
      },
    );
    const conversation = (await conversationRes.json()) as any;
    expect(conversation.sid).toMatch(/^CH/);

    const participantRes = await setup.app.request(
      `http://localhost/conversations/v1/Services/${service.sid}/Conversations/${conversation.sid}/Participants`,
      {
        method: "POST",
        headers: formHeaders(),
        body: formBody({ Identity: "agent@example.com" }),
      },
    );
    const participant = (await participantRes.json()) as any;
    expect(participant.sid).toMatch(/^MB/);

    const messageRes = await setup.app.request(
      `http://localhost/conversations/v1/Services/${service.sid}/Conversations/${conversation.sid}/Messages`,
      {
        method: "POST",
        headers: formHeaders(),
        body: formBody({ Author: "agent@example.com", Body: "Hello" }),
      },
    );
    const message = (await messageRes.json()) as any;
    expect(message.sid).toMatch(/^IM/);
    expect(message.index).toBe(0);
  });
});
