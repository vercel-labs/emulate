import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createHmac } from "crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  WebhookDispatcher,
  createCallbackEgressPolicy,
  parseCallbackHttpUrl,
  parseCallbackOriginUrl,
} from "../webhooks.js";

describe("WebhookDispatcher", () => {
  describe("register", () => {
    it("assigns auto-incrementing ids and returns the subscription", () => {
      const d = new WebhookDispatcher();
      const a = d.register({
        url: "https://a.example/hook",
        events: ["push"],
        active: true,
        owner: "o1",
      });
      const b = d.register({
        url: "https://b.example/hook",
        events: ["issues"],
        active: true,
        owner: "o2",
      });
      expect(a.id).toBe(1);
      expect(b.id).toBe(2);
      expect(a.url).toBe("https://a.example/hook");
    });

    it("accepts an explicit id and advances the internal counter", () => {
      const d = new WebhookDispatcher();
      const sub = d.register({
        id: 100,
        url: "https://x.example/hook",
        events: ["*"],
        active: true,
        owner: "o",
      });
      expect(sub.id).toBe(100);
      const next = d.register({
        url: "https://y.example/hook",
        events: ["push"],
        active: true,
        owner: "o",
      });
      expect(next.id).toBe(101);
    });
  });

  describe("unregister", () => {
    it("removes a subscription by id and returns false for missing ids", () => {
      const d = new WebhookDispatcher();
      const { id } = d.register({
        url: "https://a.example/hook",
        events: ["push"],
        active: true,
        owner: "o",
      });
      expect(d.unregister(id)).toBe(true);
      expect(d.getSubscription(id)).toBeUndefined();
      expect(d.unregister(id)).toBe(false);
      expect(d.unregister(999)).toBe(false);
    });
  });

  describe("getSubscription", () => {
    it("finds a subscription by id and returns undefined when missing", () => {
      const d = new WebhookDispatcher();
      const sub = d.register({
        url: "https://a.example/hook",
        events: ["push"],
        active: true,
        owner: "o",
      });
      expect(d.getSubscription(sub.id)).toEqual(sub);
      expect(d.getSubscription(404)).toBeUndefined();
    });
  });

  describe("getSubscriptions", () => {
    it("filters by owner", () => {
      const d = new WebhookDispatcher();
      d.register({
        url: "https://a.example/h1",
        events: ["push"],
        active: true,
        owner: "alice",
      });
      d.register({
        url: "https://b.example/h2",
        events: ["push"],
        active: true,
        owner: "bob",
      });

      const alice = d.getSubscriptions("alice");
      expect(alice).toHaveLength(1);
      expect(alice[0]!.owner).toBe("alice");
    });

    it("filters by owner and repo", () => {
      const d = new WebhookDispatcher();
      d.register({
        url: "https://a.example/r1",
        events: ["push"],
        active: true,
        owner: "org",
        repo: "r1",
      });
      d.register({
        url: "https://a.example/r2",
        events: ["push"],
        active: true,
        owner: "org",
        repo: "r2",
      });

      const r1 = d.getSubscriptions("org", "r1");
      expect(r1).toHaveLength(1);
      expect(r1[0]!.repo).toBe("r1");
    });
  });

  describe("updateSubscription", () => {
    it("updates allowed fields and returns undefined for missing ids", () => {
      const d = new WebhookDispatcher();
      const sub = d.register({
        url: "https://old.example/hook",
        events: ["push"],
        active: true,
        owner: "o",
      });

      const updated = d.updateSubscription(sub.id, {
        url: "https://new.example/hook",
        events: ["issues", "pull_request"],
        active: false,
        secret: "s",
      });
      expect(updated).toBeDefined();
      expect(updated!.url).toBe("https://new.example/hook");
      expect(updated!.events).toEqual(["issues", "pull_request"]);
      expect(updated!.active).toBe(false);
      expect(updated!.secret).toBe("s");

      expect(d.updateSubscription(999, { active: false })).toBeUndefined();
    });
  });

  describe("dispatch", () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });

    beforeEach(() => {
      mockFetch.mockClear();
      vi.stubGlobal("fetch", mockFetch);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("calls fetch for matching subscriptions", async () => {
      const d = new WebhookDispatcher();
      d.register({
        url: "https://hooks.example/1",
        events: ["push"],
        active: true,
        owner: "acme",
      });
      d.register({
        url: "https://hooks.example/2",
        events: ["push"],
        active: true,
        owner: "acme",
      });

      await d.dispatch("push", undefined, { ref: "main" }, "acme");

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockFetch.mock.calls.map((c) => c[0])).toEqual(["https://hooks.example/1", "https://hooks.example/2"]);
    });

    it("respects event filtering (and allows ping for any subscription)", async () => {
      const d = new WebhookDispatcher();
      d.register({
        url: "https://hooks.example/push-only",
        events: ["push"],
        active: true,
        owner: "o",
      });

      await d.dispatch("issues", "opened", {}, "o");
      expect(mockFetch).not.toHaveBeenCalled();

      await d.dispatch("push", undefined, {}, "o");
      expect(mockFetch).toHaveBeenCalledTimes(1);

      mockFetch.mockClear();
      d.register({
        url: "https://hooks.example/wildcard",
        events: ["*"],
        active: true,
        owner: "o2",
      });
      await d.dispatch("issues", "opened", {}, "o2");
      expect(mockFetch).toHaveBeenCalledTimes(1);

      mockFetch.mockClear();
      d.register({
        url: "https://hooks.example/ping",
        events: ["push"],
        active: true,
        owner: "o3",
      });
      await d.dispatch("ping", undefined, {}, "o3");
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("skips inactive subscriptions", async () => {
      const d = new WebhookDispatcher();
      d.register({
        url: "https://hooks.example/off",
        events: ["push"],
        active: false,
        owner: "o",
      });
      await d.dispatch("push", undefined, {}, "o");
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("follows redirects unless the subscription opts out", async () => {
      const d = new WebhookDispatcher();
      d.register({ url: "https://hooks.example/default", events: ["push"], active: true, owner: "o" });
      d.register({
        url: "https://hooks.example/strict",
        events: ["push"],
        active: true,
        owner: "o",
        redirect: "manual",
      });

      await d.dispatch("push", undefined, {}, "o");

      expect(mockFetch.mock.calls.map((c) => (c[1] as RequestInit).redirect)).toEqual(["follow", "manual"]);
    });

    it("records deliveries with status and success from the response", async () => {
      const d = new WebhookDispatcher();
      const sub = d.register({
        url: "https://hooks.example/ok",
        events: ["push"],
        active: true,
        owner: "o",
      });

      await d.dispatch("push", undefined, { x: 1 }, "o");

      const deliveries = d.getDeliveries();
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]!.hook_id).toBe(sub.id);
      expect(deliveries[0]!.event).toBe("push");
      expect(deliveries[0]!.payload).toEqual({ x: 1 });
      expect(deliveries[0]!.status_code).toBe(200);
      expect(deliveries[0]!.success).toBe(true);
      expect(deliveries[0]!.duration).not.toBeNull();
    });

    it("records a failed delivery when the header factory throws", async () => {
      const d = new WebhookDispatcher();
      const sub = d.register({
        url: "https://hooks.example/fail",
        events: ["push"],
        active: true,
        owner: "o",
      });
      d.setHeaderFactory(() => {
        throw new Error("signing failed");
      });

      await d.dispatch("push", undefined, { x: 1 }, "o");

      expect(mockFetch).not.toHaveBeenCalled();
      expect(d.getDeliveries()).toEqual([
        expect.objectContaining({
          hook_id: sub.id,
          status_code: null,
          duration: 0,
          success: false,
        }),
      ]);
    });

    it("sets X-Hub-Signature-256 from HMAC-SHA256 when secret is set", async () => {
      const d = new WebhookDispatcher();
      const secret = "my-secret";
      d.register({
        url: "https://hooks.example/signed",
        events: ["push"],
        active: true,
        owner: "o",
        secret,
      });

      const payload = { action: "opened", number: 1 };
      await d.dispatch("push", undefined, payload, "o");

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [, init] = mockFetch.mock.calls[0]!;
      const body = (init as RequestInit).body as string;
      const headers = (init as RequestInit).headers as Record<string, string>;
      const expectedHmac = createHmac("sha256", secret).update(JSON.stringify(payload)).digest("hex");
      expect(headers["X-Hub-Signature-256"]).toBe(`sha256=${expectedHmac}`);
      expect(body).toBe(JSON.stringify(payload));
    });

    it("matches repo only when owner and repo align with the dispatch call", async () => {
      const d = new WebhookDispatcher();
      d.register({
        url: "https://hooks.example/repo-specific",
        events: ["push"],
        active: true,
        owner: "org",
        repo: "app",
      });

      await d.dispatch("push", undefined, {}, "org", "other");
      expect(mockFetch).not.toHaveBeenCalled();

      await d.dispatch("push", undefined, {}, "org", "app");
      expect(mockFetch).toHaveBeenCalledTimes(1);

      mockFetch.mockClear();
      d.register({
        url: "https://hooks.example/no-repo-field",
        events: ["push"],
        active: true,
        owner: "org2",
      });
      await d.dispatch("push", undefined, {}, "org2");
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe("redeliver", () => {
    const mockFetch = vi.fn();

    beforeEach(() => {
      mockFetch.mockReset().mockResolvedValue({ ok: true, status: 200 });
      vi.stubGlobal("fetch", mockFetch);
    });
    afterEach(() => vi.unstubAllGlobals());

    function setup() {
      const dispatcher = new WebhookDispatcher();
      const subscription = dispatcher.register({
        url: "https://hooks.example/original",
        events: ["issues"],
        active: true,
        owner: "acme",
        secret: "secret",
      });
      return { dispatcher, subscription };
    }

    it("replays the recorded payload only to its subscription and signs a new delivery", async () => {
      const { dispatcher, subscription } = setup();
      const payload = { action: "opened", issue: { title: "Original" } };
      await dispatcher.dispatch("issues", "opened", payload, "acme");
      payload.issue.title = "Changed after dispatch";
      dispatcher.register({ url: "https://hooks.example/new", events: ["*"], active: true, owner: "acme" });
      dispatcher.updateSubscription(subscription.id, { events: [] });

      const retry = await dispatcher.redeliver(1, { headers: { "X-Retry": "1" } });
      expect(mockFetch).toHaveBeenCalledTimes(2);
      const [url, request] = mockFetch.mock.calls[1]!;
      expect(url).toBe(subscription.url);
      expect(request.body).toBe(mockFetch.mock.calls[0]![1].body);
      expect(request.headers).toMatchObject({
        "X-GitHub-Event": "issues",
        "X-GitHub-Delivery": "2",
        "X-Retry": "1",
        "X-Hub-Signature-256": `sha256=${createHmac("sha256", "secret").update(request.body).digest("hex")}`,
      });
      expect(retry).toMatchObject({
        id: 2,
        hook_id: subscription.id,
        event: "issues",
        action: "opened",
        redelivery_of: 1,
        redelivery_count: 1,
        success: true,
      });
      expect(dispatcher.getDeliveries()[0]).not.toHaveProperty("redelivery_of");
    });

    it("runs the current custom header factory for each retry", async () => {
      const { dispatcher } = setup();
      const factory = vi.fn(({ deliveryId }) => ({
        "Content-Type": "application/json",
        "X-Attempt": String(deliveryId),
      }));
      dispatcher.setHeaderFactory(factory);
      await dispatcher.dispatch("issues", "opened", {}, "acme");
      await dispatcher.redeliver(1);
      await dispatcher.redeliver(2);
      expect(factory).toHaveBeenCalledTimes(3);
      expect(mockFetch.mock.calls[2]![1].headers["X-Attempt"]).toBe("3");
      expect(dispatcher.getDeliveries()[2]).toMatchObject({ redelivery_of: 2, redelivery_count: 2 });
    });

    it("does not send for unknown deliveries or inactive or deleted subscriptions", async () => {
      const { dispatcher, subscription } = setup();
      expect(await dispatcher.redeliver(999)).toBeUndefined();
      await dispatcher.dispatch("issues", undefined, {}, "acme");
      dispatcher.updateSubscription(subscription.id, { active: false });
      expect(await dispatcher.redeliver(1)).toBeUndefined();
      dispatcher.unregister(subscription.id);
      expect(await dispatcher.redeliver(1)).toBeUndefined();
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(dispatcher.getDeliveries()).toHaveLength(1);
    });

    it("records HTTP and transport failures without changing the original", async () => {
      const { dispatcher } = setup();
      await dispatcher.dispatch("issues", undefined, {}, "acme");
      mockFetch.mockResolvedValueOnce({ ok: false, status: 503 });
      expect(await dispatcher.redeliver(1)).toMatchObject({ id: 2, success: false, status_code: 503 });
      mockFetch.mockRejectedValueOnce(new Error("offline"));
      expect(await dispatcher.redeliver(2)).toMatchObject({
        id: 3,
        success: false,
        status_code: null,
        redelivery_count: 2,
      });
      expect(dispatcher.getDeliveries()[0]).toMatchObject({ success: true, status_code: 200 });
    });

    it("exposes a reserved attempt while delivery is still pending", async () => {
      const { dispatcher } = setup();
      await dispatcher.dispatch("issues", undefined, {}, "acme");
      let finish!: (value: { ok: boolean; status: number }) => void;
      mockFetch.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const pending = dispatcher.redeliver(1);
      expect(dispatcher.getDeliveries()[1]).toMatchObject({ id: 2, redelivery_count: 1, status_code: null });
      finish({ ok: true, status: 200 });
      expect(await pending).toMatchObject({ id: 2, success: true });
    });

    it("bounds retry history without resetting the retry count", async () => {
      const { dispatcher } = setup();
      await dispatcher.dispatch("issues", undefined, {}, "acme");
      for (let id = 1; id <= 1001; id++) await dispatcher.redeliver(id);
      expect(dispatcher.getDeliveries()).toHaveLength(1000);
      expect(dispatcher.getDeliveries().at(-1)).toMatchObject({ id: 1002, redelivery_count: 1001 });
      expect(await dispatcher.redeliver(1)).toBeUndefined();
    });
  });

  describe("getDeliveries", () => {
    it("returns all deliveries or filters by hook id", async () => {
      const mockFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
      vi.stubGlobal("fetch", mockFetch);

      const d = new WebhookDispatcher();
      const a = d.register({
        url: "https://a.example/h",
        events: ["push"],
        active: true,
        owner: "o",
      });
      const b = d.register({
        url: "https://b.example/h",
        events: ["push"],
        active: true,
        owner: "o",
      });

      await d.dispatch("push", undefined, {}, "o");
      expect(d.getDeliveries()).toHaveLength(2);

      const forA = d.getDeliveries(a.id);
      expect(forA).toHaveLength(1);
      expect(forA[0]!.hook_id).toBe(a.id);

      const forB = d.getDeliveries(b.id);
      expect(forB).toHaveLength(1);
      expect(forB[0]!.hook_id).toBe(b.id);

      vi.unstubAllGlobals();
    });
  });

  describe("clear", () => {
    it("resets subscriptions, deliveries, and id counters", async () => {
      const mockFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
      vi.stubGlobal("fetch", mockFetch);

      const d = new WebhookDispatcher();
      d.register({
        url: "https://a.example/h",
        events: ["push"],
        active: true,
        owner: "o",
      });
      await d.dispatch("push", undefined, {}, "o");

      d.clear();
      expect(d.getSubscriptions()).toHaveLength(0);
      expect(d.getDeliveries()).toHaveLength(0);

      const sub = d.register({
        url: "https://new.example/h",
        events: ["push"],
        active: true,
        owner: "o",
      });
      expect(sub.id).toBe(1);

      vi.unstubAllGlobals();
    });
  });

  describe("instance-scoped counters", () => {
    it("keeps subscription and delivery counters independent per instance", () => {
      const a = new WebhookDispatcher();
      const b = new WebhookDispatcher();

      expect(
        a.register({
          url: "https://a.example",
          events: ["push"],
          active: true,
          owner: "o",
        }).id,
      ).toBe(1);
      expect(
        b.register({
          url: "https://b.example",
          events: ["push"],
          active: true,
          owner: "o",
        }).id,
      ).toBe(1);

      a.clear();
      expect(
        a.register({
          url: "https://a2.example",
          events: ["push"],
          active: true,
          owner: "o",
        }).id,
      ).toBe(1);

      expect(
        b.register({
          url: "https://b2.example",
          events: ["push"],
          active: true,
          owner: "o",
        }).id,
      ).toBe(2);
    });
  });
});

describe("WebhookDispatcher egress policies", () => {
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
    // A kept-alive socket would otherwise hold the server open until it times out.
    server.closeAllConnections();
    await closed;
  }

  it("connects to the resolved address while keeping the subscription host", async () => {
    const received: Array<{ host?: string; url?: string }> = [];
    const server = createServer((req, res) => {
      received.push({ host: req.headers.host, url: req.url });
      res.writeHead(200).end("ok");
    });
    const port = await listen(server);
    try {
      const dispatcher = new WebhookDispatcher({ resolver: async () => [{ address: "127.0.0.1", family: 4 }] });
      dispatcher.register({
        url: `http://rebind.example:${port}/hook?x=1`,
        events: ["push"],
        active: true,
        owner: "o",
        egress: { allowsAddress: () => true },
      });

      await dispatcher.dispatch("push", undefined, { ref: "main" }, "o");

      expect(received).toEqual([{ host: `rebind.example:${port}`, url: "/hook?x=1" }]);
      expect(dispatcher.getDeliveries()[0]).toMatchObject({ status_code: 200, success: true });
    } finally {
      await close(server);
    }
  });

  it("opens no connection when a resolved address is refused", async () => {
    let connections = 0;
    const server = createServer((_req, res) => {
      connections++;
      res.writeHead(200).end("ok");
    });
    const port = await listen(server);
    try {
      const dispatcher = new WebhookDispatcher({ resolver: async () => [{ address: "127.0.0.1", family: 4 }] });
      dispatcher.register({
        url: `http://receivers.example:${port}/hook`,
        events: ["push"],
        active: true,
        owner: "o",
        egress: { allowsAddress: (_url, address) => address !== "127.0.0.1" },
      });

      await dispatcher.dispatch("push", undefined, {}, "o");

      expect(connections).toBe(0);
      expect(dispatcher.getDeliveries()[0]).toMatchObject({ status_code: null, success: false });
    } finally {
      await close(server);
    }
  });

  it("revalidates a followed redirect hop", async () => {
    const received: string[] = [];
    const server = createServer((req, res) => {
      received.push(String(req.url));
      res.writeHead(302, { Location: "http://blocked.example/metadata" }).end();
    });
    const port = await listen(server);
    try {
      const dispatcher = new WebhookDispatcher({
        resolver: async (hostname) =>
          hostname === "blocked.example"
            ? [{ address: "169.254.169.254", family: 4 }]
            : [{ address: "127.0.0.1", family: 4 }],
      });
      dispatcher.register({
        url: `http://receivers.example:${port}/hook`,
        events: ["push"],
        active: true,
        owner: "o",
        egress: { allowsAddress: (_url, address) => address !== "169.254.169.254" },
      });

      await dispatcher.dispatch("push", undefined, {}, "o");

      expect(received).toEqual(["/hook"]);
      expect(dispatcher.getDeliveries()[0]).toMatchObject({ status_code: null, success: false });
    } finally {
      await close(server);
    }
  });

  it("opens a fresh connection for each delivery so the validated address is always used", async () => {
    let connections = 0;
    const received: string[] = [];
    const server = createServer((req, res) => {
      received.push(String(req.url));
      res.writeHead(200).end("ok");
    });
    server.on("connection", () => {
      connections++;
    });
    const port = await listen(server);
    try {
      const dispatcher = new WebhookDispatcher({ resolver: async () => [{ address: "127.0.0.1", family: 4 }] });
      dispatcher.register({
        url: `http://reuse.example:${port}/hook`,
        events: ["push"],
        active: true,
        owner: "o",
        egress: { allowsAddress: () => true },
      });

      await dispatcher.dispatch("push", undefined, {}, "o");
      await dispatcher.dispatch("push", undefined, {}, "o");

      expect(connections).toBe(2);
      expect(received).toEqual(["/hook", "/hook"]);
      expect(dispatcher.getDeliveries().map((delivery) => delivery.success)).toEqual([true, true]);
    } finally {
      await close(server);
    }
  });

  it("reaches an arbitrary .localhost receiver without system DNS", async () => {
    const received: string[] = [];
    const server = createServer((req, res) => {
      received.push(String(req.url));
      res.writeHead(200).end("ok");
    });
    const port = await listen(server);
    try {
      // RFC 6761 names are answered directly, because system resolvers report ENOTFOUND for them.
      const dispatcher = new WebhookDispatcher();
      dispatcher.register({
        url: `http://callback.localhost:${port}/hook`,
        events: ["push"],
        active: true,
        owner: "o",
        egress: { allowsAddress: () => true },
      });

      await dispatcher.dispatch("push", undefined, {}, "o");

      expect(received).toEqual(["/hook"]);
      expect(dispatcher.getDeliveries()[0]).toMatchObject({ status_code: 200, success: true });
    } finally {
      await close(server);
    }
  });

  it("falls back to the next validated address when the first family refuses the connection", async () => {
    const received: string[] = [];
    const server = createServer((req, res) => {
      received.push(String(req.url));
      res.writeHead(200).end("ok");
    });
    const port = await listen(server);
    try {
      // The receiver listens on IPv4 only, while the name answers with IPv6 first.
      const dispatcher = new WebhookDispatcher({
        resolver: async () => [
          { address: "::1", family: 6 },
          { address: "127.0.0.1", family: 4 },
        ],
      });
      dispatcher.register({
        url: `http://dualstack.example:${port}/hook`,
        events: ["push"],
        active: true,
        owner: "o",
        egress: { allowsAddress: () => true },
      });

      await dispatcher.dispatch("push", undefined, {}, "o");

      expect(received).toEqual(["/hook"]);
      expect(dispatcher.getDeliveries()[0]).toMatchObject({ status_code: 200, success: true });
    } finally {
      await close(server);
    }
  });
});

describe("callback egress policies", () => {
  it("accepts only absolute HTTP(S) URLs without credentials", () => {
    expect(parseCallbackHttpUrl("http://127.0.0.1:8080/hook")?.hostname).toBe("127.0.0.1");
    expect(parseCallbackHttpUrl(" https://callback.example/path ")?.origin).toBe("https://callback.example");
    expect(parseCallbackHttpUrl("file:///tmp/hook")).toBeUndefined();
    expect(parseCallbackHttpUrl("ftp://callback.example/hook")).toBeUndefined();
    expect(parseCallbackHttpUrl("http://user:pass@callback.example/hook")).toBeUndefined();
    expect(parseCallbackHttpUrl("not a url")).toBeUndefined();
    expect(parseCallbackHttpUrl(undefined)).toBeUndefined();
    expect(parseCallbackHttpUrl("")).toBeUndefined();
  });

  it("blocks loopback, metadata, private, link-local, unique-local, and mapped addresses by default", () => {
    const policy = createCallbackEgressPolicy();
    const target = new URL("http://receiver.example/hook");
    for (const address of [
      "127.0.0.1",
      "127.4.5.6",
      "::1",
      "::ffff:127.0.0.1",
      "localhost",
      "169.254.169.254",
      "metadata.google.internal",
      "0.0.0.0",
      "10.1.2.3",
      "172.20.0.1",
      "192.168.0.5",
      "100.64.0.1",
      "255.255.255.255",
      "224.0.0.1",
      "fe80::1",
      "fd00:ec2::254",
      "ff02::1",
      "::",
      "::ffff:10.1.2.3",
      "::ffff:169.254.169.254",
    ]) {
      expect(policy.allowsAddress(target, address), address).toBe(false);
    }
    expect(policy.allowsAddress(target, "203.0.113.10")).toBe(true);
    expect(policy.allowsAddress(target, "2001:db8::1")).toBe(true);
  });

  it("denies loopback callback origins unless the exact origin is allowlisted", () => {
    const policy = createCallbackEgressPolicy();
    for (const url of [
      "http://127.0.0.1:3000/hook",
      "https://127.0.0.1/hook",
      "http://localhost:3000/hook",
      "https://localhost/hook",
      "https://[::1]:3000/hook",
      "https://[::ffff:127.0.0.1]:3000/hook",
    ]) {
      const target = new URL(url);
      expect(policy.allowsAddress(target, "127.0.0.1"), url).toBe(false);
      expect(policy.allowsAddress(target, "::1"), url).toBe(false);
    }
  });

  it("permits only the allowlisted origin with its own scheme, host, and port", () => {
    const policy = createCallbackEgressPolicy(["HTTP://127.0.0.1:3000"]);
    expect(policy.allowsAddress(new URL("http://127.0.0.1:3000/hook"), "127.0.0.1")).toBe(true);
    expect(policy.allowsAddress(new URL("http://127.0.0.1:3001/hook"), "127.0.0.1")).toBe(false);
    expect(policy.allowsAddress(new URL("https://127.0.0.1:3000/hook"), "127.0.0.1")).toBe(false);
    expect(policy.allowsAddress(new URL("http://localhost:3000/hook"), "127.0.0.1")).toBe(false);
  });

  it("accepts only exact callback origins", () => {
    expect(parseCallbackOriginUrl("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
    expect(parseCallbackOriginUrl("HTTPS://Callback.Example")).toBe("https://callback.example");
    expect(parseCallbackOriginUrl("https://callback.example/")).toBe("https://callback.example");
    expect(parseCallbackOriginUrl("https://callback.example/hook")).toBeUndefined();
    expect(parseCallbackOriginUrl("https://callback.example?retry=1")).toBeUndefined();
    expect(parseCallbackOriginUrl("https://callback.example#fragment")).toBeUndefined();
    expect(parseCallbackOriginUrl("https://user:pass@callback.example")).toBeUndefined();
    expect(parseCallbackOriginUrl("ftp://callback.example")).toBeUndefined();
    expect(parseCallbackOriginUrl(undefined)).toBeUndefined();
  });

  it("lets an allowlisted origin reach a private address", () => {
    const policy = createCallbackEgressPolicy(["http://trusted.internal:8080"]);
    expect(policy.allowsAddress(new URL("http://trusted.internal:8080/hook"), "10.1.2.3")).toBe(true);
    expect(policy.allowsAddress(new URL("http://trusted.internal:9090/hook"), "10.1.2.3")).toBe(false);
  });
});

describe("WebhookDispatcher sendPinned", () => {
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

  it("delivers to the pinned address with the given headers and no GitHub headers", async () => {
    const received: Array<{ headers: IncomingHttpHeaders; body: string }> = [];
    const server = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        received.push({ headers: req.headers, body });
        res.writeHead(204).end();
      });
    });
    const port = await listen(server);
    try {
      const dispatcher = new WebhookDispatcher({ resolver: async () => [{ address: "127.0.0.1", family: 4 }] });
      const response = await dispatcher.sendPinned({
        url: new URL(`http://127.0.0.1:${port}/callback`),
        headers: { "X-Goog-Channel-ID": "channel-1" },
        policy: createCallbackEgressPolicy([`http://127.0.0.1:${port}`]),
        redirect: "manual",
        timeoutMs: 2000,
      });

      expect(response.status).toBe(204);
      expect(received).toHaveLength(1);
      expect(received[0]!.headers).toMatchObject({ "x-goog-channel-id": "channel-1" });
      expect(received[0]!.headers).not.toHaveProperty("x-github-event");
      expect(received[0]!.body).toBe("");
    } finally {
      await close(server);
    }
  });

  it("does not follow a redirect when the policy is manual", async () => {
    const received: string[] = [];
    const server = createServer((req, res) => {
      received.push(String(req.url));
      res.writeHead(302, { Location: "/elsewhere" }).end();
    });
    const port = await listen(server);
    try {
      const dispatcher = new WebhookDispatcher({ resolver: async () => [{ address: "127.0.0.1", family: 4 }] });
      const response = await dispatcher.sendPinned({
        url: new URL(`http://127.0.0.1:${port}/callback`),
        headers: {},
        policy: createCallbackEgressPolicy([`http://127.0.0.1:${port}`]),
        redirect: "manual",
      });

      expect(response).toMatchObject({ status: 302, ok: false });
      expect(received).toEqual(["/callback"]);
    } finally {
      await close(server);
    }
  });

  it("refuses a name that resolves to a metadata address", async () => {
    let connections = 0;
    const server = createServer((_req, res) => {
      connections++;
      res.writeHead(200).end("ok");
    });
    const port = await listen(server);
    try {
      const dispatcher = new WebhookDispatcher({
        resolver: async () => [{ address: "169.254.169.254", family: 4 }],
      });
      await expect(
        dispatcher.sendPinned({
          url: new URL(`http://metadata.google.internal:${port}/latest/meta-data`),
          headers: {},
          policy: createCallbackEgressPolicy(),
        }),
      ).rejects.toThrow(/blocked egress/);
      expect(connections).toBe(0);
    } finally {
      await close(server);
    }
  });

  it("refuses a public name that resolves to loopback", async () => {
    const dispatcher = new WebhookDispatcher({ resolver: async () => [{ address: "127.0.0.1", family: 4 }] });
    await expect(
      dispatcher.sendPinned({
        url: new URL("http://receiver.example/hook"),
        headers: {},
        policy: createCallbackEgressPolicy(),
      }),
    ).rejects.toThrow(/blocked egress/);
  });

  it("refuses a loopback origin unless it is allowlisted", async () => {
    let connections = 0;
    const server = createServer((_req, res) => {
      connections++;
      res.writeHead(200).end("ok");
    });
    const port = await listen(server);
    try {
      const dispatcher = new WebhookDispatcher();
      await expect(
        dispatcher.sendPinned({
          url: new URL(`http://127.0.0.1:${port}/callback`),
          headers: {},
          policy: createCallbackEgressPolicy(),
        }),
      ).rejects.toThrow(/blocked egress/);
      expect(connections).toBe(0);

      const allowed = await dispatcher.sendPinned({
        url: new URL(`http://127.0.0.1:${port}/callback`),
        headers: {},
        policy: createCallbackEgressPolicy([`http://127.0.0.1:${port}`]),
      });
      expect(allowed.status).toBe(200);
      expect(connections).toBe(1);
    } finally {
      await close(server);
    }
  });

  it("stops waiting for a stalled resolver when the timeout expires", async () => {
    const dispatcher = new WebhookDispatcher({ resolver: () => new Promise<never>(() => {}) });
    const started = Date.now();
    await expect(
      dispatcher.sendPinned({
        url: new URL("http://127.0.0.1:9/hook"),
        headers: {},
        policy: createCallbackEgressPolicy(),
        timeoutMs: 50,
      }),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("gives up on a stalled blocked-address lookup when the signal aborts", async () => {
    const dispatcher = new WebhookDispatcher({ resolver: () => new Promise<never>(() => {}) });
    const started = Date.now();
    await expect(
      dispatcher.findBlockedAddress(
        new URL("http://receiver.example/hook"),
        createCallbackEgressPolicy(),
        AbortSignal.timeout(50),
      ),
    ).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
