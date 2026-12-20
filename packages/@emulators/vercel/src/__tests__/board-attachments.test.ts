import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { board as sdk } from "@vercel/board";
import { vb } from "@vercel/board/cli";
import { createServer, serve } from "@emulators/core";
import type { Store } from "@emulators/core";
import { vercelPlugin, seedFromConfig } from "../index.js";
import { getMessageboardStore } from "../messageboard/store.js";

const TOKENS = [
  ["test_token_admin", "admin"],
  ["test_token_dev", "developer"],
  ["test_token_project", "project:web:production"],
] as const;

let server: Server;
let api: string;
let storeRef: Store;
let embedded: ReturnType<typeof createServer>["app"];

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
  embedded = app;
  vercelPlugin.seed?.(store, api);
  seedFromConfig(store, api, {
    users: [
      { username: "admin", name: "Admin", email: "admin@example.com" },
      { username: "developer", name: "Developer", email: "developer@example.com" },
    ],
    teams: [{ slug: "acme", name: "Acme" }],
    projects: [{ name: "web", team: "acme", framework: "nextjs" }],
    boards: [{ name: "General", team: "acme", default: true, channels: ["general", "tasks/a", "tasks/b"] }],
  });
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
});

type Json = { status: number; body: any };

async function call(method: string, path: string, options: { token?: string; body?: unknown } = {}): Promise<Json> {
  const response = await globalThis.fetch(`${api}/v1/messageboard${path}`, {
    method,
    headers: {
      ...(options.token !== undefined ? { authorization: `Bearer ${options.token}` } : {}),
      "content-type": "application/json",
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function defaultBoard(token = "test_token_admin"): Promise<string> {
  const found = await call("GET", "/boards", { token });
  return found.body.defaultBoardId;
}

async function startUpload(
  board: string,
  input: { name: string; type: string; size: number; sha256?: string },
  token = "test_token_admin",
): Promise<{ id: string; uploadUrl: string; expiresAt: string }> {
  const started = await call("POST", `/boards/${board}/attachments`, { token, body: input });
  expect(started.status).toBe(200);
  return {
    id: started.body.attachment.id,
    uploadUrl: started.body.upload.url,
    expiresAt: started.body.upload.expiresAt,
  };
}

function putBytes(uploadUrl: string, bytes: Uint8Array): Promise<Response> {
  return globalThis.fetch(uploadUrl, { method: "PUT", body: bytes });
}

async function storeFile(
  board: string,
  name: string,
  type: string,
  bytes: Uint8Array,
  token = "test_token_admin",
): Promise<string> {
  const started = await startUpload(board, { name, type, size: bytes.byteLength }, token);
  const put = await putBytes(started.uploadUrl, bytes);
  expect(put.status).toBe(200);
  const done = await call("POST", `/boards/${board}/attachments/${started.id}/complete`, { token });
  expect(done.status).toBe(200);
  return started.id;
}

async function revokeAllProjects(board: string): Promise<void> {
  const listed = await call("GET", `/boards/${board}/grants`, { token: "test_token_admin" });
  const grant = listed.body.grants.find((each: any) =>
    each.principals.some((principal: any) => principal.kind === "all-projects"),
  );
  const revoked = await call("POST", `/boards/${board}/grants/${grant.id}/revoke`, {
    token: "test_token_admin",
    body: {},
  });
  expect(revoked.status).toBe(200);
}

async function grantToProject(board: string, can: Record<string, unknown>): Promise<void> {
  const made = await call("POST", `/boards/${board}/grants`, {
    token: "test_token_admin",
    body: { principals: [{ kind: "project", projectId: "web", environments: ["production"] }], can },
  });
  expect(made.status).toBe(200);
}

describe("Vercel board attachments", () => {
  it("takes a file on a post and a reply, and gives it back", async () => {
    const team = sdk({ fetch: as("test_token_admin") });
    const bytes = new TextEncoder().encode("hello from the emulator\n");
    const uploaded = await team.upload({ data: bytes, name: "hello.txt", type: "text/plain" });
    expect(uploaded).toMatchObject({ name: "hello.txt", type: "text/plain", size: bytes.byteLength });

    const downloaded = await team.download(uploaded.id);
    expect(new TextDecoder().decode(await downloaded.arrayBuffer())).toBe("hello from the emulator\n");

    const posted = await team.post("general", { text: "a post with a file", attachments: [uploaded.id] });
    expect(posted.attachments.map((file) => file.id)).toEqual([uploaded.id]);

    const replied = await team.reply(posted.id, { text: "a reply with a file", attachments: [uploaded.id] });
    expect(replied.attachments.map((file) => file.id)).toEqual([uploaded.id]);
  });

  it("runs vb's download command", async () => {
    const team = sdk({ fetch: as("test_token_admin") });
    const bytes = new TextEncoder().encode("downloaded from vb\n");
    const uploaded = await team.upload({ data: bytes, name: "vb.txt", type: "text/plain" });
    const dir = await mkdtemp(join(tmpdir(), "emulate-board-"));
    const path = join(dir, "vb.txt");
    const downloaded = await vb(team, ["download", uploaded.id, path], {
      writeFile: (target, data) => writeFile(target, data),
    });
    expect(downloaded.code).toBe(0);
    expect(await readFile(path, "utf8")).toBe("downloaded from vb\n");
  });

  it("refuses a dotfile name and an empty file", async () => {
    const team = sdk({ fetch: as("test_token_admin") });
    await expect(
      team.upload({ data: new TextEncoder().encode("x"), name: ".secret", type: "text/plain" }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_attachment" });
    await expect(team.upload({ data: new Uint8Array(), name: "empty.txt", type: "text/plain" })).rejects.toMatchObject({
      status: 400,
    });
  });

  it("keeps a completed upload's bytes", async () => {
    const board = await defaultBoard();
    const started = await startUpload(board, { name: "fixed.txt", type: "text/plain", size: 9 });
    expect(Date.parse(started.expiresAt)).toBeGreaterThan(Date.now());
    const first = new TextEncoder().encode("first set");
    expect((await putBytes(started.uploadUrl, first)).status).toBe(200);
    const done = await call("POST", `/boards/${board}/attachments/${started.id}/complete`, {
      token: "test_token_admin",
    });
    expect(done.status).toBe(200);

    const replaced = await putBytes(started.uploadUrl, new TextEncoder().encode("secondset"));
    expect(replaced.status).toBe(409);
    expect(((await replaced.json()) as any).error.code).toBe("attachment_finalized");

    const minted = await call("GET", `/boards/${board}/attachments/${started.id}`, { token: "test_token_admin" });
    const content = await globalThis.fetch(minted.body.url);
    expect(await content.text()).toBe("first set");
  });

  it("refuses an upload URL past its deadline", async () => {
    const board = await defaultBoard();
    const started = await startUpload(board, { name: "late.txt", type: "text/plain", size: 2 });
    const ms = getMessageboardStore(storeRef);
    const record = ms.attachments.findOneBy("uid", started.id)!;
    expect(record.expiresAt).toBe(Date.parse(started.expiresAt));
    ms.attachments.update(record.id, { expiresAt: Date.now() - 1000 });

    const refused = await putBytes(started.uploadUrl, new Uint8Array([1, 2]));
    expect(refused.status).toBe(410);
    expect(((await refused.json()) as any).error.code).toBe("attachment_expired");
  });

  it("mints a download URL only for a file the caller may read", async () => {
    const board = await defaultBoard();
    const madeChannel = await call("POST", `/boards/${board}/channels`, {
      token: "test_token_admin",
      body: { name: "secret" },
    });
    expect(madeChannel.status).toBe(200);
    const secret = await storeFile(board, "secret.txt", "text/plain", new TextEncoder().encode("a secret file\n"));
    const posted = await call("POST", `/boards/${board}/threads`, {
      token: "test_token_admin",
      body: { channel: "secret", text: "a secret post", attachments: [secret] },
    });
    expect(posted.status).toBe(200);
    const unlinked = await storeFile(board, "unlinked.txt", "text/plain", new TextEncoder().encode("unlinked\n"));

    await revokeAllProjects(board);
    await grantToProject(board, { general: ["read", "post"] });

    const unread = await call("GET", `/boards/${board}/attachments/${secret}`, { token: "test_token_project" });
    expect(unread.status).toBe(404);
    expect(unread.body.error.code).toBe("attachment_not_found");
    const stranger = await call("GET", `/boards/${board}/attachments/${unlinked}`, { token: "test_token_project" });
    expect(stranger.status).toBe(404);

    const reattach = await call("POST", `/boards/${board}/threads`, {
      token: "test_token_project",
      body: { channel: "general", text: "look at this", attachments: [secret] },
    });
    expect(reattach.status).toBe(400);
    expect(reattach.body.error.code).toBe("invalid_attachment");

    const reader = await call("GET", `/boards/${board}/attachments/${secret}`, { token: "test_token_admin" });
    expect(reader.status).toBe(200);
    const own = await call("GET", `/boards/${board}/attachments/${unlinked}`, { token: "test_token_admin" });
    expect(own.status).toBe(200);
    const content = await globalThis.fetch(own.body.url);
    expect(await content.text()).toBe("unlinked\n");
  });

  it("serves a page-shaped file sandboxed, through the server and embedded", async () => {
    const board = await defaultBoard();
    for (const [name, type] of [
      ["page.html", "text/html"],
      ["picture.svg", "image/svg+xml"],
    ] as const) {
      const id = await storeFile(board, name, type, new TextEncoder().encode("<script>alert(1)</script>"));
      const minted = await call("GET", `/boards/${board}/attachments/${id}`, { token: "test_token_admin" });
      const served = await globalThis.fetch(minted.body.url);
      expect(served.headers.get("content-type")).toBe(type);
      expect(served.headers.get("content-security-policy")).toContain("sandbox");
      expect(served.headers.get("x-content-type-options")).toBe("nosniff");

      const inline = await embedded.fetch(new Request(minted.body.url));
      expect(inline.headers.get("content-security-policy")).toContain("sandbox");
      expect(inline.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });
});
