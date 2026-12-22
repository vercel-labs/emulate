import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startMcpServer } from "../mcp.js";
import { createJsonRpcStream, type JsonRpcMessage } from "./mcp-protocol.js";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: mocks.spawn,
}));

type FakeChild = EventEmitter & {
  stdout: PassThrough;
  stderr: PassThrough;
  pid: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  connected: boolean;
  send: ReturnType<typeof vi.fn<(message: unknown, callback?: (error?: Error) => void) => void>>;
  kill: ReturnType<typeof vi.fn<(signal?: string) => boolean>>;
};

function createChild(pid: number): FakeChild {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    connected: false,
    send: vi.fn<(message: unknown, callback?: (error?: Error) => void) => void>((_message, callback) => callback?.()),
    kill: vi.fn<() => boolean>(() => {
      child.exitCode = 0;
      child.emit("close", 0, null);
      return true;
    }),
  });
  return child as FakeChild;
}

type ToolResult = {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: { stdout: string; stderr: string; exitCode: number | null };
  isError?: boolean;
};

function toolResult(response: JsonRpcMessage) {
  return response.result as ToolResult;
}

let children: FakeChild[] = [];

beforeEach(() => {
  children = [];
  mocks.spawn.mockReset();
  mocks.spawn.mockImplementation(() => {
    const child = createChild(1000 + children.length);
    children.push(child);
    return child;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

async function connect() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdin.resume();
  vi.spyOn(process, "stdin", "get").mockReturnValue(stdin as unknown as typeof process.stdin);
  vi.spyOn(process, "stdout", "get").mockReturnValue(stdout as unknown as typeof process.stdout);
  const client = createJsonRpcStream(stdout, stdin);
  const done = startMcpServer();
  return {
    client,
    async finish() {
      stdin.end();
      await done;
      client.close();
      stdout.destroy();
    },
  };
}

it("runs list tools while an exclusive start is still pending", async () => {
  const app = await connect();
  try {
    const start = app.client.request("tools/call", { name: "start", arguments: {} });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    const list = app.client.request("tools/call", { name: "list", arguments: {} });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
    children[1]!.kill();
    expect(toolResult(await list).structuredContent).toMatchObject({ exitCode: 0 });
    let startSettled = false;
    void start.then(
      () => (startSettled = true),
      () => (startSettled = true),
    );
    await settle();
    expect(startSettled).toBe(false);
    children[0]!.emit("message", { type: "emulate:ready", text: "http://localhost:4000/" });
    expect(toolResult(await start).structuredContent).toMatchObject({ exitCode: null });
  } finally {
    await app.finish();
  }
});

it("runs exclusive commands one at a time in dispatch order", async () => {
  const app = await connect();
  try {
    const first = app.client.request("tools/call", { name: "init", arguments: {} });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    const second = app.client.request("tools/call", { name: "init", arguments: {} });
    await settle();
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    children[0]!.kill();
    expect(toolResult(await first).structuredContent).toMatchObject({ exitCode: 0 });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
    children[1]!.kill();
    expect(toolResult(await second).structuredContent).toMatchObject({ exitCode: 0 });
  } finally {
    await app.finish();
  }
});

it("runs stop ahead of commands queued behind a pending start", async () => {
  const app = await connect();
  try {
    const start = app.client.request("tools/call", { name: "start", arguments: {} });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    const queued = app.client.request("tools/call", { name: "init", arguments: {} });
    await settle();
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    const stopped = toolResult(await app.client.request("tools/call", { name: "stop", arguments: {} }));
    expect(stopped.structuredContent).toMatchObject({ exitCode: 0 });
    expect(stopped.isError).toBe(false);
    expect(toolResult(await start).structuredContent?.stderr).toBe("Emulator startup stopped before readiness");
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
    children[1]!.kill();
    expect(toolResult(await queued).structuredContent).toMatchObject({ exitCode: 0 });
  } finally {
    await app.finish();
  }
});

it("cancels a queued call without spawning it and frees its in-flight slot", async () => {
  const app = await connect();
  try {
    const progress: Array<{ token: unknown; message: string }> = [];
    app.client.onNotification((message) => {
      if (message.method !== "notifications/progress") return;
      const params = message.params as { progressToken: unknown; message: string };
      progress.push({ token: params.progressToken, message: params.message });
    });
    const active = app.client.request("tools/call", {
      name: "start",
      arguments: {},
      _meta: { progressToken: "active" },
    });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    app.client.writeRaw(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 77,
        method: "tools/call",
        params: { name: "start", arguments: {}, _meta: { progressToken: "queued" } },
      })}\n`,
    );
    await vi.waitFor(() =>
      expect(progress.some((entry) => entry.token === "queued" && entry.message === "Waiting to run start")).toBe(true),
    );

    app.client.notification("notifications/cancelled", { requestId: 77 });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(progress.filter((entry) => entry.token === "queued")).toHaveLength(1);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);

    const reused = await app.client.requestMessage({ jsonrpc: "2.0", id: 77, method: "ping" });
    expect(reused.result).toEqual({});
    let settled = false;
    void active.then(
      () => (settled = true),
      () => (settled = true),
    );
    await settle();
    expect(settled).toBe(false);

    children[0]!.emit("message", { type: "emulate:ready", text: "http://localhost:4000/" });
    expect(toolResult(await active).structuredContent).toMatchObject({ exitCode: null });
  } finally {
    await app.finish();
  }
});

it("starts a run dispatched right after stop once teardown completes", async () => {
  const app = await connect();
  try {
    const first = app.client.request("tools/call", { name: "start", arguments: {} });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    children[0]!.emit("message", { type: "emulate:ready", text: "http://localhost:4000/" });
    expect(toolResult(await first).structuredContent).toMatchObject({ exitCode: null });

    children[0]!.kill.mockImplementation(() => true);
    const stopping = app.client.request("tools/call", { name: "stop", arguments: {} });
    const starting = app.client.request("tools/call", { name: "start", arguments: {} });
    let early: ToolResult | undefined;
    void starting.then((message) => (early = toolResult(message)));
    await settle();
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    children[0]!.emit("close", 0, null);
    expect(early?.structuredContent?.stderr ?? "").not.toContain("already active");
    expect(toolResult(await stopping).structuredContent).toMatchObject({ exitCode: 0 });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
    children[1]!.emit("message", { type: "emulate:ready", text: "http://localhost:4000/" });
    const restarted = toolResult(await starting);
    expect(restarted.isError).toBe(false);
    expect(restarted.structuredContent).toMatchObject({ exitCode: null });
  } finally {
    await app.finish();
  }
});

it("rejects a start queued before stop and keeps the run slot free", async () => {
  const app = await connect();
  try {
    const first = app.client.request("tools/call", { name: "start", arguments: {} });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    const second = app.client.request("tools/call", { name: "start", arguments: {} });
    await settle();
    const stopped = toolResult(await app.client.request("tools/call", { name: "stop", arguments: {} }));
    expect(stopped.structuredContent).toMatchObject({ stdout: "Stopped the owned emulator run.", exitCode: 0 });
    expect(toolResult(await first).isError).toBe(true);
    const queued = toolResult(await second);
    expect(queued.isError).toBe(true);
    expect(queued.structuredContent?.stderr).toBe("Emulator startup stopped");
    expect(mocks.spawn).toHaveBeenCalledTimes(1);

    const restarted = app.client.request("tools/call", { name: "start", arguments: {} });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
    children[1]!.emit("message", { type: "emulate:ready", text: "http://localhost:4000/" });
    expect(toolResult(await restarted).structuredContent).toMatchObject({ exitCode: null });
  } finally {
    await app.finish();
  }
});
