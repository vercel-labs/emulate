import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { board as sdk } from "@vercel/board";
import { vb } from "@vercel/board/cli";
import { createServer, serve } from "@emulators/core";
import { vercelPlugin, seedFromConfig } from "../index.js";

const TOKENS = [
  ["test_token_admin", "admin"],
  ["test_token_dev", "developer"],
] as const;

let server: Server;
let api: string;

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
});
