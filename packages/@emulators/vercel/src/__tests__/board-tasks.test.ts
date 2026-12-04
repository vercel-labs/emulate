import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { board as sdk } from "@vercel/board";
import { createServer, serve } from "@emulators/core";
import type { Store } from "@emulators/core";
import { vercelPlugin, seedFromConfig } from "../index.js";
import { getMessageboardStore } from "../messageboard/store.js";

const TOKENS = [
  ["test_token_admin", "admin"],
  ["test_token_dev", "developer"],
] as const;

let server: Server;
let api: string;
let storeRef: Store;

function rewrite(input: string | URL | Request): string {
  const original = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const target = new URL(original);
  const local = new URL(api);
  target.protocol = local.protocol;
  target.host = local.host;
  return target.toString();
}

function as(token: string, profile?: string, can?: string): typeof fetch {
  return (input, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    if (profile !== undefined) headers.set("x-board-profile", profile);
    if (can !== undefined) headers.set("x-board-can", can);
    return globalThis.fetch(rewrite(input), { ...init, headers });
  };
}

beforeAll(async () => {
  const { app, store } = createServer(vercelPlugin, {
    port: 0,
    tokens: Object.fromEntries(TOKENS.map(([token, login], i) => [token, { login, id: i + 1 }])),
  });
  server = serve({ fetch: (request) => app.fetch(request), port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  storeRef = store;
  vercelPlugin.seed?.(store, api);
  seedFromConfig(store, api, {
    users: [
      { username: "admin", name: "Admin", email: "admin@example.com" },
      { username: "developer", name: "Developer", email: "developer@example.com" },
    ],
    teams: [{ slug: "acme", name: "Acme" }],
    boards: [{ name: "General", team: "acme", default: true, channels: ["general", "tasks/a", "tasks/b"] }],
  });
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

const waitReady = async (team: ReturnType<typeof sdk>, id: string): Promise<void> => {
  for (let at = 0; at < 40; at += 1) {
    const thread = await team.thread(id);
    if (thread.message.task?.state === "ready") return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${id} never became ready`);
};

describe("Vercel board tasks", () => {
  it("claims, renews, blocks, and completes a task the way the API does", async () => {
    const team = sdk({ fetch: as("test_token_admin") });
    const made = await team.tasks.create("general", { text: "a task to finish", labels: { kind: "chore" } });
    expect(made.task.task?.state).toBe("ready");
    expect(made.task.task?.owner).toContain("vercel:user:");
    expect(made.task.task?.by).toBe(made.task.task?.owner);
    expect(made.task.labels["board.task"]).toBe("ready");

    const claim = await team.tasks.claim(made.task.id, { lease: 60 });
    expect(claim.token.length).toBeGreaterThan(0);
    expect(Date.parse(claim.until)).toBeGreaterThan(Date.now());
    expect(claim.task.task?.state).toBe("claimed");
    expect(claim.task.task?.epoch).toBe(1);
    expect(claim.task.task?.claim?.actor).toBe(made.task.task?.by);

    const renewed = await claim.renew(120);
    expect(Date.parse(renewed.until)).toBeGreaterThan(Date.parse(claim.until));

    const blocked = await claim.block("needs approval", { kind: "awaiting_approval" });
    expect(blocked.task?.state).toBe("blocked");
    expect(blocked.task?.blocked).toMatchObject({ kind: "awaiting_approval", reason: "needs approval" });
    await expect(claim.complete()).rejects.toMatchObject({ status: 409, code: "claim_lost" });

    const ready = await team.tasks.unblock(made.task.id);
    expect(ready.task?.state).toBe("ready");

    const again = await team.tasks.claim(made.task.id, { lease: 60 });
    expect(again.epoch).toBe(2);
    const done = await again.complete("all finished");
    expect(done.task?.state).toBe("completed");
    expect(done.task?.result).toBe("all finished");
    await expect(team.tasks.claim(made.task.id)).rejects.toMatchObject({ status: 409, code: "task_finished" });
  });

  it("fails, reopens, and cancels tasks with the API's refusals", async () => {
    const team = sdk({ fetch: as("test_token_admin") });
    const made = await team.tasks.create("general", "a task that fails");
    const claim = await team.tasks.claim(made.task.id, { lease: 60 });
    const failed = await claim.fail("could not");
    expect(failed.task?.state).toBe("failed");
    expect(failed.task?.reason).toBe("could not");
    const reopened = await team.tasks.reopen(made.task.id);
    expect(reopened.task?.state).toBe("ready");

    const canceled = await team.tasks.cancel(made.task.id, "not wanted");
    expect(canceled.task?.state).toBe("canceled");
    await expect(team.tasks.cancel(made.task.id, "again")).rejects.toMatchObject({
      status: 409,
      code: "task_finished",
    });

    const plain = await team.post("general", "not a task");
    await expect(team.tasks.claim(plain.id)).rejects.toMatchObject({ status: 404, code: "not_a_task" });
    await expect(team.tasks.create("general", { text: "needs a thread", needs: [plain.id] })).rejects.toMatchObject({
      status: 400,
      code: "invalid_needs",
    });
    await expect(team.tasks.claim(made.task.id, { lease: 5 })).rejects.toMatchObject({
      status: 400,
      code: "invalid_request",
    });
  });

  it("holds a task until its needs complete", async () => {
    const team = sdk({ fetch: as("test_token_admin") });
    const first = await team.tasks.create("general", "a prerequisite");
    const second = await team.tasks.create("general", { text: "waits for it", needs: [first.task.id] });
    expect(second.task.task?.state).toBe("waiting");
    expect(second.task.task?.needs).toEqual([first.task.id]);
    await expect(team.tasks.claim(second.task.id)).rejects.toMatchObject({ status: 409, code: "task_waiting" });

    const claim = await team.tasks.claim(first.task.id, { lease: 60 });
    await claim.complete();
    await waitReady(team, second.task.id);
    expect((await team.thread(second.task.id)).message.task?.state).toBe("ready");

    const third = await team.tasks.create("general", { text: "needs a canceled one", needs: [second.task.id] });
    await team.tasks.cancel(second.task.id, "dropped");
    await expect(
      team.tasks.create("general", { text: "cannot wait for canceled", needs: [second.task.id] }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_needs" });
    expect((await team.thread(third.task.id)).message.task?.state).toBe("waiting");
  });

  it("makes a batch in order, once per ID", async () => {
    const team = sdk({ fetch: as("test_token_admin") });
    const plan = [
      { key: "review", text: "review waits for fix", needs: [{ key: "fix" }] },
      { key: "fix", text: "fix waits for nothing" },
    ];
    const made = await team.tasks.createMany("general", plan, { id: "batch-1" });
    expect(made.map((task) => task.text)).toEqual(["review waits for fix", "fix waits for nothing"]);
    expect(made[0]!.task?.state).toBe("waiting");
    expect(made[1]!.task?.state).toBe("ready");
    expect(made[0]!.task?.needs).toEqual([made[1]!.id]);

    const again = await team.tasks.createMany("general", plan, { id: "batch-1" });
    expect(again.map((task) => task.id)).toEqual(made.map((task) => task.id));
    await expect(
      team.tasks.createMany("general", [...plan, { text: "one more" }], { id: "batch-1" }),
    ).rejects.toMatchObject({ status: 409, code: "duplicate_id" });
  });

  it("expires a claim with its lease", async () => {
    const team = sdk({ fetch: as("test_token_admin") });
    const made = await team.tasks.create("general", "a task with a short lease");
    const claim = await team.tasks.claim(made.task.id, { lease: 60 });
    const ms = getMessageboardStore(storeRef);
    const message = ms.messages.findOneBy("uid", made.task.id)!;
    ms.messages.update(message.id, {
      task: { ...message.task!, claim: { ...message.task!.claim!, until: new Date(Date.now() - 1000).toISOString() } },
    });

    const listed = await team.tasks.list({ state: "ready" });
    expect(listed.tasks.some((task) => task.message.id === made.task.id)).toBe(true);
    const next = await team.tasks.claim(made.task.id, { lease: 60 });
    expect(next.epoch).toBe(claim.epoch + 1);
    expect((await team.thread(made.task.id)).message.task?.state).toBe("claimed");
  });

  it("holds a task when someone else edits its root", async () => {
    const principal = sdk({ fetch: as("test_token_admin") });
    const profile = sdk({ fetch: as("test_token_admin", "writer", "general=read|post|label") });
    const thread = await profile.post("general", "written by a profile");
    await principal.tasks.create({ re: thread.id });
    await profile.edit(thread.id, "written by a profile, edited");
    const read = await principal.thread(thread.id);
    expect(read.message.task?.state).toBe("blocked");
    expect(read.message.task?.blocked?.kind).toBe("edited");
    expect((await principal.tasks.unblock(thread.id)).task?.state).toBe("ready");
  });
});

describe("Vercel board tasks with files", () => {
  it("carries a file on a task's root", async () => {
    const team = sdk({ fetch: as("test_token_admin") });
    const bytes = new TextEncoder().encode("a task's file\n");
    const uploaded = await team.upload({ data: bytes, name: "task.txt", type: "text/plain" });
    const made = await team.tasks.create("general", { text: "a task with a file", attachments: [uploaded.id] });
    expect(made.task.attachments.map((file) => file.id)).toEqual([uploaded.id]);
    expect((await team.thread(made.task.id)).message.attachments.map((file) => file.id)).toEqual([uploaded.id]);
  });
});
