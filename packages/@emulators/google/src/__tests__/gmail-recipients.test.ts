import { describe, expect, it } from "vitest";
import { Hono, Store, WebhookDispatcher, authMiddleware, type AppEnv, type TokenMap } from "@emulators/core";
import { googlePlugin, seedFromConfig } from "../index.js";
import { buildRawMessage } from "../helpers.js";

const base = "http://localhost:4000";
const users = { alice: "alice@example.com", bob: "bob@example.com", carol: "carol@example.com" };

function fixture() {
  const app = new Hono<AppEnv>();
  const store = new Store();
  const tokens: TokenMap = new Map();
  for (const [name, email] of Object.entries(users)) tokens.set(`${name}-token`, { login: email, id: 1, scopes: [] });
  app.use("*", authMiddleware(tokens));
  googlePlugin.register(app, store, new WebhookDispatcher(), base, tokens);
  googlePlugin.seed?.(store, base);
  seedFromConfig(store, base, { users: Object.values(users).map((email) => ({ email })) });

  async function post(user: keyof typeof users, path: string, body: unknown) {
    return app.request(`${base}/gmail/v1/users/me${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${user}-token`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  async function get(user: keyof typeof users, path: string) {
    return app.request(`${base}/gmail/v1/users/me${path}`, {
      headers: { Authorization: `Bearer ${user}-token` },
    });
  }

  return { post, get };
}

const plain = { from: users.alice, to: users.bob, subject: "Note" };

describe("Gmail recipient parsing and limits", () => {
  it("parses valid recipient lists in linear time", async () => {
    const { post } = fixture();
    const res = await post("alice", "/messages/send", {
      raw: buildRawMessage({
        from: users.alice,
        to: `"Bob, the builder" <${users.bob}>, ${users.carol.toUpperCase()}`,
        cc: `Devs: ${users.alice}, ${users.carol};`,
        subject: "Recipients",
      }),
    });
    expect(res.status).toBe(200);
  });

  it("rejects a malformed recipient header quickly", async () => {
    const { post } = fixture();
    // The classic backtracking shape for an address regex: one unterminated quoted string whose pairs of
    // backslash-escaped quotes force the old `/"(?:[^"\\]|\\.)*"/` to retry at every split (64k chars took
    // about 7 s on the previous code and the request was accepted).
    const killer = '"' + '\\"'.repeat(32_000);
    const started = performance.now();
    const res = await post("alice", "/messages/send", { ...plain, to: killer });
    const elapsed = performance.now() - started;
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { status: string } }).error.status).toBe("INVALID_ARGUMENT");
    expect(elapsed).toBeLessThan(100);
  });

  it("rejects an oversized recipient field before parsing it", async () => {
    const { post } = fixture();
    const huge = Array.from({ length: 600 }, (_, i) => `user${i}@example.com`).join(", ");
    const res = await post("alice", "/messages/send", { ...plain, to: huge });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { message: string; status: string; errors: Array<{ reason: string }> } };
    expect(body.error.status).toBe("INVALID_ARGUMENT");
    expect(body.error.errors[0]?.reason).toBe("invalidArgument");
    expect(body.error.message).toContain("8192 characters");
  });

  it("rejects more recipients in one field than the limit", async () => {
    const { post } = fixture();
    const many = Array.from({ length: 101 }, (_, i) => `u${i}@example.com`).join(", ");
    const res = await post("alice", "/messages/send", { ...plain, to: many });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain("100 recipients");
  });

  it("applies the same limits to a raw MIME message's To header", async () => {
    const { post } = fixture();
    const raw = buildRawMessage({ from: users.alice, to: '"' + '\\"'.repeat(32_000), subject: "Raw" });
    const started = performance.now();
    const res = await post("alice", "/messages/send", { raw });
    expect(res.status).toBe(400);
    expect(performance.now() - started).toBeLessThan(100);
  });

  it("applies the limits to drafts and drafts.send", async () => {
    const { post } = fixture();
    const huge = '"' + '\\"'.repeat(32_000);
    const created = await post("alice", "/drafts", { message: { ...plain, to: huge } });
    expect(created.status).toBe(400);

    const draft = await post("alice", "/drafts", { message: plain });
    expect(draft.status).toBe(200);
    const { id } = (await draft.json()) as { id: string };
    const sent = await post("alice", "/drafts/send", { id });
    expect(sent.status).toBe(200);
  });
});
