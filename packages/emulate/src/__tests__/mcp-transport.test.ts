import { PassThrough, type Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { McpSession } from "../mcp-session.js";
import {
  CANCELLED,
  createFrameReader,
  createProgressReporter,
  createWriter,
  idKey,
  InFlightRegistry,
  MAX_EXEMPT_IN_FLIGHT,
  MAX_FRAME_BYTES,
  MAX_IN_FLIGHT,
  serveStdio,
} from "../mcp-transport.js";

type Line = { jsonrpc: string; id: string | number | null; result?: any; error?: any; method?: string; params?: any };

function flush() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

function frameReader() {
  const frames: string[] = [];
  const oversize: number[] = [];
  const reader = createFrameReader({
    onFrame: (frame) => frames.push(frame),
    onOversize: () => oversize.push(oversize.length + 1),
  });
  return { frames, oversize, reader };
}

describe("createFrameReader", () => {
  it("assembles frames across chunks and strips one carriage return", () => {
    const { frames, reader } = frameReader();
    reader.push(Buffer.from('{"a":'));
    reader.push(Buffer.from('1}\r\n{"b":2}\n   \n\n'));
    expect(frames).toEqual(['{"a":1}', '{"b":2}']);
  });

  it("decodes UTF-8 only after the frame is complete", () => {
    const { frames, reader } = frameReader();
    const encoded = Buffer.from('{"emoji":"\u{1f600}"}\n');
    for (const byte of encoded) reader.push(Buffer.from([byte]));
    expect(frames).toEqual(['{"emoji":"\u{1f600}"}']);
  });

  it("accepts an exact maximum frame and rejects one byte more", () => {
    const { frames, oversize, reader } = frameReader();
    const exact = Buffer.alloc(MAX_FRAME_BYTES, 0x20);
    exact[0] = 0x7b;
    exact[exact.length - 1] = 0x7d;
    reader.push(exact);
    reader.push(Buffer.from("\n"));
    expect(oversize).toEqual([]);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.length).toBe(MAX_FRAME_BYTES);

    reader.push(Buffer.concat([Buffer.alloc(MAX_FRAME_BYTES + 1, 0x20), Buffer.from("\n")]));
    expect(oversize).toHaveLength(1);
    expect(frames).toHaveLength(1);

    reader.push(Buffer.from('{"ok":true}\n'));
    expect(frames).toEqual([frames[0], '{"ok":true}']);
  });

  it("reports an oversize frame once and discards until the next newline", () => {
    const { frames, oversize, reader } = frameReader();
    reader.push(Buffer.alloc(MAX_FRAME_BYTES, 0x61));
    reader.push(Buffer.from("more bytes"));
    expect(oversize).toHaveLength(1);
    reader.push(Buffer.from("\n"));
    reader.push(Buffer.from("recovered\n"));
    expect(oversize).toHaveLength(1);
    expect(frames).toEqual(["recovered"]);
  });

  it("drops an unterminated tail at end", () => {
    const { frames, reader } = frameReader();
    reader.push(Buffer.from("complete\npartial"));
    reader.end();
    expect(frames).toEqual(["complete"]);
  });
});

function captureOutput() {
  const chunks: string[] = [];
  const stdout = {
    write(chunk: string) {
      chunks.push(chunk);
      return true;
    },
  };
  return { chunks, stdout };
}

describe("createWriter", () => {
  it("uses the captured write function and appends a newline", () => {
    const { chunks, stdout } = captureOutput();
    const onError = vi.fn();
    const writer = createWriter(stdout as unknown as Writable, onError);
    stdout.write = () => {
      throw new Error("replaced");
    };
    writer.write({ a: 1 });
    expect(chunks).toEqual(['{"a":1}\n']);
    expect(onError).not.toHaveBeenCalled();
  });

  it("drops writes after close and after a write error", () => {
    const { chunks, stdout } = captureOutput();
    const onError = vi.fn();
    const writer = createWriter(stdout as unknown as Writable, onError);
    writer.write({ a: 1 });
    writer.close();
    writer.write({ a: 2 });
    expect(chunks).toEqual(['{"a":1}\n']);

    const failing = {
      write() {
        throw new Error("boom");
      },
    };
    const failingWriter = createWriter(failing as unknown as Writable, onError);
    failingWriter.write({ a: 1 });
    failingWriter.write({ a: 2 });
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe("idKey", () => {
  it("keeps ids of different types distinct", () => {
    expect(idKey(1)).toBe("number:1");
    expect(idKey("1")).toBe("string:1");
    expect(idKey(0)).toBe("number:0");
    expect(idKey("")).toBe("string:");
    expect(idKey(1)).not.toBe(idKey("1"));
  });
});

describe("InFlightRegistry", () => {
  it("reserves unique ids and reports duplicates", () => {
    const registry = new InFlightRegistry();
    const entry = registry.reserve(1, "tools/call")!;
    expect(entry.controller.signal.aborted).toBe(false);
    expect(registry.size).toBe(1);
    expect(registry.reserve(1, "tools/call")).toBeUndefined();
    expect(registry.reserve("1", "tools/call")).toBeDefined();
    registry.release(entry);
    expect(registry.size).toBe(1);
    expect(registry.reserve(1, "tools/call")).toBeDefined();
  });

  it("cancels only unsettled entries", () => {
    const registry = new InFlightRegistry();
    const first = registry.reserve(1, "tools/call")!;
    const second = registry.reserve(2, "tools/call")!;
    second.responded = true;
    registry.cancel(1);
    registry.cancel("missing");
    registry.cancel({});
    expect(first.controller.signal.aborted).toBe(true);
    expect(second.controller.signal.aborted).toBe(false);
    registry.cancelAll();
    expect(second.controller.signal.aborted).toBe(false);
  });
});

describe("createProgressReporter", () => {
  it("reports queue and run phases with fixed templates", () => {
    vi.useFakeTimers();
    try {
      const messages: Array<[string, number]> = [];
      let now = 0;
      const reporter = createProgressReporter({
        name: "start",
        notify: (message, progress) => messages.push([message, progress]),
        now: () => now,
      });
      expect(messages).toEqual([["Waiting to run start", 1]]);
      vi.advanceTimersByTime(2000);
      expect(messages.at(-1)).toEqual(["Waiting to run start", 3]);
      reporter.running();
      now = 1000;
      vi.advanceTimersByTime(1000);
      expect(messages.at(-1)).toEqual(["Running start (1s)", 4]);
      now = 3000;
      vi.advanceTimersByTime(1000);
      expect(messages.at(-1)).toEqual(["Running start (3s)", 5]);
      reporter.stop();
      vi.advanceTimersByTime(5000);
      expect(messages).toHaveLength(5);
    } finally {
      vi.useRealTimers();
    }
  });
});

function harness(
  options: {
    callTool?: (name: string, args: Record<string, unknown>, context: any) => Promise<unknown>;
    onShutdown?: () => unknown;
    tools?: () => unknown[];
    isExemptFromLimit?: (name: string) => boolean;
  } = {},
) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const lines: Line[] = [];
  let buffer = "";
  stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      lines.push(JSON.parse(buffer.slice(0, index)));
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
    }
  });
  const done = serveStdio({
    stdin,
    stdout,
    session: new McpSession(),
    instructions: "instructions",
    tools: options.tools ?? (() => [{ name: "list" }, { name: "stop" }]),
    isExemptFromLimit: options.isExemptFromLimit ?? ((name) => name === "stop"),
    callTool: options.callTool ?? (async () => ({ ok: true })),
    onShutdown: options.onShutdown ?? (() => {}),
  });
  return {
    stdin,
    stdout,
    lines,
    done,
    write(message: unknown) {
      stdin.write(typeof message === "string" ? message : `${JSON.stringify(message)}\n`);
    },
    async finish() {
      stdin.end();
      await done;
      stdout.destroy();
    },
  };
}

describe("serveStdio dispatch", () => {
  it("replies to malformed frames in order", async () => {
    const app = harness();
    app.write("{broken json\n");
    app.write("[1,2]\n");
    app.write({ jsonrpc: "1.0", id: 3, method: "ping" });
    app.write({ jsonrpc: "2.0", id: "named-only" });
    await flush();
    expect(app.lines.map((line) => [line.id, line.error?.code])).toEqual([
      [null, -32700],
      [null, -32600],
      [3, -32600],
      ["named-only", -32600],
    ]);
    await app.finish();
  });

  it("drops client responses and notifications", async () => {
    const app = harness();
    app.write({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    app.write({ jsonrpc: "2.0", id: 2, error: { code: -1, message: "client" } });
    app.write({ jsonrpc: "2.0", method: "notifications/other", params: {} });
    app.write({ jsonrpc: "2.0", id: 4, method: "ping" });
    await flush();
    expect(app.lines).toEqual([{ jsonrpc: "2.0", id: 4, result: {} }]);
    await app.finish();
  });

  it("rejects duplicate in-flight ids without clobbering the original reply", async () => {
    let release!: () => void;
    const app = harness({
      callTool: () =>
        new Promise((resolve) => {
          release = () => resolve({ value: 1 });
        }),
    });
    app.write({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "list" } });
    app.write({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "list" } });
    await flush();
    expect(app.lines).toEqual([
      {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32600,
          message: "Duplicate request id 7 is already in flight",
          data: { requestId: 7 },
        },
      },
    ]);
    release();
    await flush();
    expect(app.lines.at(-1)).toEqual({ jsonrpc: "2.0", id: 7, result: { value: 1 } });
    await app.finish();
  });

  it("reports invalid UTF-8 as a parse error and keeps parsing", async () => {
    const app = harness();
    app.stdin.write(
      Buffer.concat([
        Buffer.from('{"jsonrpc":"2.0","id":1,"method":"ping","params":{"x":"'),
        Buffer.from([0xff]),
        Buffer.from('"}}\n'),
      ]),
    );
    app.write({ jsonrpc: "2.0", id: 2, method: "ping" });
    await flush();
    expect(app.lines).toEqual([
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
      { jsonrpc: "2.0", id: 2, result: {} },
    ]);
    await app.finish();
  });

  it("rejects malformed duplicates with id null instead of echoing the in-flight id", async () => {
    let release!: () => void;
    const app = harness({
      callTool: () =>
        new Promise((resolve) => {
          release = () => resolve({ value: 1 });
        }),
    });
    app.write({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "start" } });
    await flush();
    app.write({ jsonrpc: "2.0", id: 7 });
    app.write({ jsonrpc: "1.0", id: 7, method: "ping" });
    app.write({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "start", _meta: [] } });
    await flush();
    expect(app.lines).toHaveLength(3);
    for (const line of app.lines)
      expect(line).toEqual({
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32600,
          message: "Duplicate request id 7 is already in flight",
          data: { requestId: 7 },
        },
      });
    release();
    await flush();
    expect(app.lines.at(-1)).toEqual({ jsonrpc: "2.0", id: 7, result: { value: 1 } });
    await app.finish();
  });

  it("rejects non-object params and metadata", async () => {
    const app = harness();
    app.write({ jsonrpc: "2.0", id: 1, method: "tools/call", params: [] });
    app.write({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list", _meta: [] } });
    app.write({ jsonrpc: "2.0", id: 3, method: "tools/list", params: { cursor: 1 } });
    app.write({ jsonrpc: "2.0", id: 4, method: "absent/method" });
    await flush();
    expect(app.lines.map((line) => [line.id, line.error?.code])).toEqual([
      [1, -32602],
      [2, -32602],
      [3, -32602],
      [4, -32601],
    ]);
    await app.finish();
  });

  it("limits in-flight calls while exempting stop", async () => {
    const pending: Array<() => void> = [];
    const app = harness({
      callTool: (name) =>
        name === "stop"
          ? Promise.resolve({ stopped: true })
          : new Promise((resolve) => pending.push(() => resolve({ name }))),
    });
    for (let id = 1; id <= MAX_IN_FLIGHT + 1; id += 1)
      app.write({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "init" } });
    app.write({ jsonrpc: "2.0", id: 100, method: "tools/call", params: { name: "stop" } });
    await flush();
    const rejected = app.lines.filter((line) => line.error);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toEqual({
      jsonrpc: "2.0",
      id: MAX_IN_FLIGHT + 1,
      error: { code: -32000, message: "Too many requests in flight", data: { limit: MAX_IN_FLIGHT } },
    });
    expect(app.lines.find((line) => line.id === 100)?.result).toEqual({ stopped: true });
    for (const resolve of pending) resolve();
    await flush();
    expect(app.lines.filter((line) => line.result)).toHaveLength(MAX_IN_FLIGHT + 1);
    await app.finish();
  });

  it("accepts stop at the general limit and caps concurrent stops", async () => {
    const pending: Array<() => void> = [];
    const app = harness({
      callTool: (name) => new Promise((resolve) => pending.push(() => resolve({ name }))),
    });
    for (let id = 1; id <= MAX_IN_FLIGHT; id += 1)
      app.write({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "init" } });
    await flush();
    expect(app.lines).toHaveLength(0);
    for (let id = 100; id < 100 + MAX_EXEMPT_IN_FLIGHT; id += 1)
      app.write({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "stop" } });
    await flush();
    expect(app.lines).toHaveLength(0);
    app.write({ jsonrpc: "2.0", id: 200, method: "tools/call", params: { name: "stop" } });
    await flush();
    expect(app.lines).toEqual([
      {
        jsonrpc: "2.0",
        id: 200,
        error: { code: -32000, message: "Too many requests in flight", data: { limit: MAX_EXEMPT_IN_FLIGHT } },
      },
    ]);
    for (const resolve of pending) resolve();
    await flush();
    expect(app.lines.filter((line) => line.result)).toHaveLength(MAX_IN_FLIGHT + MAX_EXEMPT_IN_FLIGHT);
    await app.finish();
  });

  it.each([1, MAX_EXEMPT_IN_FLIGHT])(
    "keeps all general slots available while %i exempt stop calls are pending",
    async (stops) => {
      const pending: Array<() => void> = [];
      const app = harness({
        callTool: () => new Promise((resolve) => pending.push(() => resolve({ ok: true }))),
      });
      for (let id = 1; id <= stops; id += 1)
        app.write({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "stop" } });
      await flush();
      expect(app.lines).toEqual([]);
      for (let id = 100; id < 100 + MAX_IN_FLIGHT; id += 1)
        app.write({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "list" } });
      await flush();
      expect(app.lines).toEqual([]);
      app.write({ jsonrpc: "2.0", id: 200, method: "tools/call", params: { name: "list" } });
      await flush();
      expect(app.lines).toEqual([
        {
          jsonrpc: "2.0",
          id: 200,
          error: { code: -32000, message: "Too many requests in flight", data: { limit: MAX_IN_FLIGHT } },
        },
      ]);
      expect(pending).toHaveLength(stops + MAX_IN_FLIGHT);
      for (const resolve of pending) resolve();
      await flush();
      expect(app.lines.filter((line) => line.result)).toHaveLength(stops + MAX_IN_FLIGHT);
      await app.finish();
    },
  );

  it("stops progress immediately when a call is cancelled", async () => {
    const app = harness({ callTool: () => new Promise(() => {}) });
    app.write({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "start", _meta: { progressToken: "t" } },
    });
    await flush();
    expect(app.lines.filter((line) => line.method === "notifications/progress")).toHaveLength(1);
    app.write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
    await flush();
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(app.lines.filter((line) => line.method === "notifications/progress")).toHaveLength(1);
    expect(app.lines.filter((line) => line.id === 1)).toHaveLength(0);
    await app.finish();
  });

  it("cancels in-flight calls and frees the id once the handler settles", async () => {
    const signals: AbortSignal[] = [];
    let settle!: () => void;
    const app = harness({
      callTool: (_name, _args, context) => {
        signals.push(context.signal);
        return new Promise((resolve) => {
          context.signal.addEventListener("abort", () => {
            settle = () => resolve({ cancelled: true });
          });
        });
      },
    });
    app.write({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "start" } });
    await flush();
    app.write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 9 } });
    await flush();
    expect(signals[0]!.aborted).toBe(true);
    settle();
    await flush();
    expect(app.lines).toEqual([]);
    app.write({ jsonrpc: "2.0", id: 9, method: "ping" });
    await flush();
    expect(app.lines).toEqual([{ jsonrpc: "2.0", id: 9, result: {} }]);
    await app.finish();
  });

  it("drops replies when a handler reports cancellation", async () => {
    const app = harness({ callTool: async () => CANCELLED });
    app.write({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "start" } });
    await flush();
    expect(app.lines).toEqual([]);
    app.write({ jsonrpc: "2.0", id: 5, method: "ping" });
    await flush();
    expect(app.lines).toEqual([{ jsonrpc: "2.0", id: 5, result: {} }]);
    await app.finish();
  });

  it("reports progress for calls with a progress token", async () => {
    let running!: () => void;
    const app = harness({
      callTool: (_name, _args, context) =>
        new Promise((resolve) => {
          running = () => {
            context.setPhase("running");
            resolve({ ok: true });
          };
        }),
    });
    app.write({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "start", _meta: { progressToken: "token" } },
    });
    await flush();
    expect(app.lines).toContainEqual({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: { progressToken: "token", progress: 1, message: "Waiting to run start" },
    });
    running();
    await flush();
    expect(app.lines.at(-1)).toEqual({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    await app.finish();
  });

  it("closes the writer and awaits shutdown when input ends", async () => {
    let resolveCall!: () => void;
    const onShutdown = vi.fn(async () => {
      resolveCall();
    });
    const app = harness({
      callTool: () => new Promise((resolve) => (resolveCall = () => resolve({ late: true }))),
      onShutdown,
    });
    app.write({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "start" } });
    await flush();
    await app.finish();
    expect(onShutdown).toHaveBeenCalledTimes(1);
    await flush();
    expect(app.lines).toEqual([]);
  });
});
