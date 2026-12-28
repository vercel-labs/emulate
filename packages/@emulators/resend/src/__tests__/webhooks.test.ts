import { createHmac, timingSafeEqual } from "crypto";
import { createServer as createHttpServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer, Store, WebhookDispatcher } from "@emulators/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getResendStore, resendPlugin, seedFromConfig, type ResendSeedConfig } from "../index.js";
import { svixSignature } from "../webhooks.js";

const base = "http://localhost:4000";
// A made-up signing secret. The part after whsec_ is valid base64 for a 24-byte key.
const exampleSecret = "whsec_emulateTestSecretDoNotUseInProd0";

interface Received {
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

let receiver: Server;
let receiverUrl: string;
let received: Received[];

beforeEach(async () => {
  received = [];
  receiver = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      received.push({ path: req.url ?? "", headers: req.headers, body });
      res.writeHead(200).end();
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => receiver.close(() => resolve()));
});

// The local receivers listen on 127.0.0.1, so tests allow that host unless they pass their own config.
function setup(config: ResendSeedConfig = { webhook_hosts: ["127.0.0.1"] }) {
  const server = createServer(resendPlugin, { tokens: { re_test: { login: "test", id: 1 } } });
  seedFromConfig(server.store, base, config, server.webhooks);
  return server;
}

function request(server: ReturnType<typeof setup>, method: string, path: string, body?: unknown) {
  return server.app.request(`${base}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: "Bearer re_test" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function sendEmail(server: ReturnType<typeof setup>) {
  return request(server, "POST", "/emails", {
    from: "sender@example.com",
    to: "user@example.com",
    subject: "Hooked",
  });
}

// Independent of the emulator's signer, following https://docs.svix.com/receiving/verifying-payloads/how-manual.
function verifySvix(secret: string, delivery: Received): boolean {
  const id = String(delivery.headers["svix-id"]);
  const timestamp = String(delivery.headers["svix-timestamp"]);
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const key = Buffer.from(secret.split("_")[1], "base64");
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${delivery.body}`).digest();
  return String(delivery.headers["svix-signature"])
    .split(" ")
    .some((entry) => {
      const [version, signature] = entry.split(",");
      const actual = Buffer.from(signature ?? "", "base64");
      return version === "v1" && actual.length === expected.length && timingSafeEqual(actual, expected);
    });
}

describe("Resend webhook signatures", () => {
  it("signs with the Svix scheme", () => {
    // Expected value computed with the svix library's Webhook.sign for the same inputs.
    const signature = svixSignature(
      exampleSecret,
      "msg_emulateExampleDelivery",
      "1767225600",
      '{"event_type":"ping","data":{"success":true}}',
    );
    expect(signature).toBe("v1,eojTRJNaE5ax1s5imPnr3B/GTzgMVqPlB67pBOo03kA=");
  });
});

describe("Resend Webhooks API", () => {
  it("creates, retrieves, lists, updates, and deletes a webhook", async () => {
    const server = setup();
    const createRes = await request(server, "POST", "/webhooks", {
      endpoint: `${receiverUrl}/hook`,
      events: ["email.sent"],
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { object: string; id: string; signing_secret: string };
    expect(created.object).toBe("webhook");
    expect(created.signing_secret).toMatch(/^whsec_[A-Za-z0-9+/]{32}$/);

    const getRes = await request(server, "GET", `/webhooks/${created.id}`);
    expect(await getRes.json()).toEqual({
      object: "webhook",
      id: created.id,
      created_at: expect.any(String),
      status: "enabled",
      endpoint: `${receiverUrl}/hook`,
      events: ["email.sent"],
      signing_secret: created.signing_secret,
    });

    const listed = (await (await request(server, "GET", "/webhooks")).json()) as {
      object: string;
      has_more: boolean;
      data: Array<Record<string, unknown>>;
    };
    expect(listed.object).toBe("list");
    expect(listed.has_more).toBe(false);
    expect(listed.data).toHaveLength(1);
    expect(listed.data[0].id).toBe(created.id);
    expect(listed.data[0]).not.toHaveProperty("signing_secret");

    const updateRes = await request(server, "PATCH", `/webhooks/${created.id}`, {
      events: ["email.sent", "email.delivered"],
      status: "disabled",
    });
    expect(await updateRes.json()).toEqual({ object: "webhook", id: created.id });
    const updated = (await (await request(server, "GET", `/webhooks/${created.id}`)).json()) as Record<string, unknown>;
    expect(updated.status).toBe("disabled");
    expect(updated.events).toEqual(["email.sent", "email.delivered"]);

    const deleteRes = await request(server, "DELETE", `/webhooks/${created.id}`);
    expect(await deleteRes.json()).toEqual({ object: "webhook", id: created.id, deleted: true });
    expect((await request(server, "GET", `/webhooks/${created.id}`)).status).toBe(404);
  });

  it("validates the endpoint, events, and status", async () => {
    const server = setup();
    expect((await request(server, "POST", "/webhooks", { events: ["email.sent"] })).status).toBe(422);
    expect((await request(server, "POST", "/webhooks", { endpoint: receiverUrl, events: [] })).status).toBe(422);
    const created = (await (
      await request(server, "POST", "/webhooks", { endpoint: receiverUrl, events: ["email.sent"] })
    ).json()) as { id: string };
    const res = await request(server, "PATCH", `/webhooks/${created.id}`, { status: "paused" });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { name: string }).name).toBe("validation_error");
    expect((await request(server, "PATCH", "/webhooks/missing", { status: "enabled" })).status).toBe(404);
  });

  it("answers 404 when the webhook is deleted while the patch body is read", async () => {
    const server = setup();
    const created = (await (
      await request(server, "POST", "/webhooks", { endpoint: `${receiverUrl}/hook`, events: ["email.sent"] })
    ).json()) as { id: string };

    // The handler looks the row up before it awaits the body, so the delete below lands between the two:
    // pull runs only when the handler reads the body.
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const rs = getResendStore(server.store);
        const row = rs.webhooks.findOneBy("uuid", created.id);
        expect(row).toBeDefined();
        rs.webhooks.delete(row!.id);
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ status: "disabled" })));
        controller.close();
      },
    });
    const res = await server.app.request(`${base}/webhooks/${created.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: "Bearer re_test" },
      body,
      duplex: "half",
    } as RequestInit & { duplex: "half" });

    expect(res.status).toBe(404);
    expect(((await res.json()) as { name: string }).name).toBe("not_found");
  });
});

describe("Resend webhook delivery", () => {
  it("delivers subscribed events with Svix headers that verify against the signing secret", async () => {
    const server = setup();
    const created = (await (
      await request(server, "POST", "/webhooks", { endpoint: `${receiverUrl}/hook`, events: ["email.delivered"] })
    ).json()) as { signing_secret: string };

    expect((await sendEmail(server)).status).toBe(200);

    expect(received).toHaveLength(1);
    const [delivery] = received;
    expect(delivery.path).toBe("/hook");
    expect(JSON.parse(delivery.body).type).toBe("email.delivered");
    expect(delivery.headers["content-type"]).toBe("application/json");
    expect(delivery.headers["svix-id"]).toMatch(/^msg_[0-9A-Za-z]+$/);
    expect(delivery.headers["svix-timestamp"]).toMatch(/^\d{10}$/);
    expect(delivery.headers["svix-signature"]).toMatch(/^v1,[A-Za-z0-9+/]+=*$/);
    expect(delivery.headers).not.toHaveProperty("x-hub-signature-256");
    expect(verifySvix(created.signing_secret, delivery)).toBe(true);
    expect(verifySvix("whsec_" + Buffer.alloc(24).toString("base64"), delivery)).toBe(false);
  });

  it("gives each delivery its own svix-id", async () => {
    const server = setup();
    await request(server, "POST", "/webhooks", { endpoint: receiverUrl, events: ["email.sent", "email.delivered"] });
    await sendEmail(server);
    expect(received.map((delivery) => JSON.parse(delivery.body).type)).toEqual(["email.sent", "email.delivered"]);
    expect(new Set(received.map((delivery) => delivery.headers["svix-id"])).size).toBe(2);
  });

  it("stops delivering to disabled and deleted webhooks", async () => {
    const server = setup();
    const { id } = (await (
      await request(server, "POST", "/webhooks", { endpoint: receiverUrl, events: ["email.sent"] })
    ).json()) as { id: string };

    await request(server, "PATCH", `/webhooks/${id}`, { status: "disabled" });
    await sendEmail(server);
    expect(received).toHaveLength(0);

    await request(server, "PATCH", `/webhooks/${id}`, { status: "enabled" });
    await sendEmail(server);
    expect(received).toHaveLength(1);

    await request(server, "DELETE", `/webhooks/${id}`);
    await sendEmail(server);
    expect(received).toHaveLength(1);
  });
});

describe("Resend seeded webhooks", () => {
  it("registers seeded webhooks with an explicit signing secret", async () => {
    const server = setup({
      webhooks: [{ endpoint: receiverUrl, events: ["email.sent"], signing_secret: exampleSecret }],
    });
    await sendEmail(server);
    expect(received).toHaveLength(1);
    expect(verifySvix(exampleSecret, received[0])).toBe(true);
  });

  it("subscribes to every emitted event and derives a stable secret when the seed leaves them out", async () => {
    const config: ResendSeedConfig = { webhooks: [{ endpoint: receiverUrl }] };
    const server = setup(config);
    const [webhook] = getResendStore(server.store).webhooks.all();
    expect(webhook.events).toContain("email.delivered");
    expect(webhook.events).toContain("domain.created");
    expect(webhook.signing_secret).toMatch(/^whsec_/);

    const other = new Store();
    seedFromConfig(other, base, config, new WebhookDispatcher());
    expect(getResendStore(other).webhooks.all()[0].signing_secret).toBe(webhook.signing_secret);

    await request(server, "POST", "/domains", { name: "example.com" });
    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0].body).type).toBe("domain.created");
    expect(verifySvix(webhook.signing_secret, received[0])).toBe(true);
  });

  it("does not duplicate a seeded webhook when the seed runs again", () => {
    const store = new Store();
    const webhooks = new WebhookDispatcher();
    const config: ResendSeedConfig = { webhooks: [{ endpoint: receiverUrl }] };
    seedFromConfig(store, base, config, webhooks);
    seedFromConfig(store, base, config, webhooks);
    expect(getResendStore(store).webhooks.all()).toHaveLength(1);
    expect(webhooks.getSubscriptions("resend")).toHaveLength(1);
  });
});

describe("Resend webhook destinations", () => {
  async function create(server: ReturnType<typeof setup>, endpoint: string) {
    return request(server, "POST", "/webhooks", { endpoint, events: ["domain.created"] });
  }

  it("registers no endpoint through the API unless resend.webhook_hosts lists its host", async () => {
    const server = setup({});
    for (const endpoint of ["http://localhost:3000/hook", `${receiverUrl}/hook`, "http://169.254.169.254/latest/"]) {
      const res = await create(server, endpoint);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { name: string }).name).toBe("validation_error");
    }
    expect(await (await create(server, "http://localhost:3000/hook")).json()).toEqual({
      statusCode: 403,
      name: "validation_error",
      message: "Webhook registration through the API is off. List localhost in resend.webhook_hosts to allow it.",
    });
    expect(getResendStore(server.store).webhooks.all()).toHaveLength(0);

    await request(server, "POST", "/domains", { name: "example.com" });
    expect(received).toEqual([]);
  });

  it("checks API endpoints against resend.webhook_hosts", async () => {
    const server = setup({ webhook_hosts: ["localhost", "::1"] });
    for (const endpoint of ["http://localhost:3000/hook", "http://LOCALHOST:3000/hook", "http://[::1]:3000/hook"]) {
      expect((await create(server, endpoint)).status).toBe(200);
    }

    const internal = await create(server, "http://169.254.169.254/latest/meta-data/");
    expect(internal.status).toBe(403);
    expect(await internal.json()).toEqual({
      statusCode: 403,
      name: "validation_error",
      message: "169.254.169.254 is not in resend.webhook_hosts: localhost, ::1.",
    });
    expect((await create(server, "http://0.0.0.0:3000/hook")).status).toBe(403);
    expect((await create(server, "file:///etc/passwd")).status).toBe(422);
    expect((await create(server, "not a url")).status).toBe(422);
    expect(getResendStore(server.store).webhooks.all()).toHaveLength(3);
  });

  it("refuses to move a webhook to a host that is not allowed", async () => {
    const server = setup();
    const created = (await (await create(server, `${receiverUrl}/hook`)).json()) as { id: string };
    const res = await request(server, "PATCH", `/webhooks/${created.id}`, { endpoint: "http://10.0.0.5/hook" });
    expect(res.status).toBe(403);

    await request(server, "POST", "/domains", { name: "example.com" });
    expect(received.map((delivery) => delivery.path)).toEqual(["/hook"]);
  });

  it("matches resend.webhook_hosts entries by exact name", async () => {
    const server = setup({ webhook_hosts: ["app", " Hooks.Example.Test "] });
    expect((await create(server, "http://app:3000/hook")).status).toBe(200);
    expect((await create(server, "https://hooks.example.test/hook")).status).toBe(200);
    expect((await create(server, "http://localhost:3000/hook")).status).toBe(403);

    const closed = setup({ webhook_hosts: [] });
    expect((await create(closed, "http://localhost:3000/hook")).status).toBe(403);
    expect(() => setup({ webhook_hosts: [""] })).toThrow("Resend webhook_hosts");
  });

  it("records a redirect as a failed delivery without following it", async () => {
    const server = setup();
    const created = (await (await create(server, `${receiverUrl}/moved`)).json()) as { id: string };
    const redirector = createHttpServer((_req, res) => {
      res.writeHead(307, { Location: `${receiverUrl}/elsewhere` }).end();
    });
    await new Promise<void>((resolve) => redirector.listen(0, "127.0.0.1", resolve));
    try {
      const port = (redirector.address() as AddressInfo).port;
      await request(server, "PATCH", `/webhooks/${created.id}`, { endpoint: `http://127.0.0.1:${port}/hook` });
      await request(server, "POST", "/domains", { name: "example.com" });
    } finally {
      await new Promise<void>((resolve) => redirector.close(() => resolve()));
    }

    expect(received).toEqual([]);
    const [delivery] = server.webhooks.getDeliveries();
    expect(delivery.status_code).toBe(307);
    expect(delivery.success).toBe(false);
  });

  it("delivers to seeded endpoints without checking them", async () => {
    const server = setup({ webhook_hosts: [], webhooks: [{ endpoint: `${receiverUrl}/seeded` }] });
    await request(server, "POST", "/domains", { name: "example.com" });
    expect(received.map((delivery) => delivery.path)).toEqual(["/seeded"]);
  });
});
