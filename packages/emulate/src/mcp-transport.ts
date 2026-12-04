import type { Readable, Writable } from "node:stream";
import {
  discoverResult,
  ERROR_TOO_MANY_REQUESTS,
  initializeResult,
  isObject,
  LIST_TTL_MS,
  McpSession,
  ProtocolError,
  type RequestContext,
} from "./mcp-session.js";

export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const MAX_IN_FLIGHT = 32;
export const MAX_EXEMPT_IN_FLIGHT = 4;
export const PROGRESS_INTERVAL_MS = 1000;

export const CANCELLED = Symbol("cancelled");

export type RequestId = string | number;
export type JsonRpcError = { code: number; message: string; data?: unknown };
export type ToolCallContext = {
  id: RequestId;
  signal: AbortSignal;
  setPhase: (phase: "queued" | "running") => void;
};

export function idKey(id: unknown): string {
  return `${typeof id}:${String(id)}`;
}

function isRequestId(value: unknown): value is RequestId {
  return typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value));
}

export type FrameReader = {
  push(chunk: Buffer): void;
  end(): void;
};

export function createFrameReader(handlers: {
  onFrame: (frame: string) => void;
  onOversize: () => void;
  onInvalid?: () => void;
}): FrameReader {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let chunks: Buffer[] = [];
  let size = 0;
  let discarding = false;

  function flush() {
    const frame = Buffer.concat(chunks, size);
    chunks = [];
    size = 0;
    const end = frame.length > 0 && frame[frame.length - 1] === 0x0d ? frame.length - 1 : frame.length;
    let line: string;
    try {
      line = decoder.decode(frame.subarray(0, end));
    } catch {
      handlers.onInvalid?.();
      return;
    }
    if (!line.trim()) return;
    handlers.onFrame(line);
  }

  return {
    push(chunk) {
      let offset = 0;
      while (offset < chunk.length) {
        if (discarding) {
          const newline = chunk.indexOf(0x0a, offset);
          if (newline === -1) return;
          discarding = false;
          offset = newline + 1;
          continue;
        }
        const newline = chunk.indexOf(0x0a, offset);
        const end = newline === -1 ? chunk.length : newline;
        if (end > offset) {
          const piece = chunk.subarray(offset, end);
          chunks.push(piece);
          size += piece.length;
          if (size > MAX_FRAME_BYTES) {
            chunks = [];
            size = 0;
            handlers.onOversize();
            if (newline === -1) {
              discarding = true;
              return;
            }
            offset = newline + 1;
            continue;
          }
        }
        if (newline === -1) return;
        flush();
        offset = newline + 1;
      }
    },
    end() {
      chunks = [];
      size = 0;
      discarding = false;
    },
  };
}

export type Writer = {
  write(message: unknown): void;
  close(): void;
};

export function createWriter(stdout: Writable, onError: () => void): Writer {
  const write = stdout.write;
  let closed = false;
  return {
    write(message) {
      if (closed) return;
      try {
        write.call(stdout, `${JSON.stringify(message)}\n`, "utf8");
      } catch {
        closed = true;
        onError();
      }
    },
    close() {
      closed = true;
    },
  };
}

export type InFlight = {
  readonly id: RequestId;
  readonly method: string;
  readonly controller: AbortController;
  responded: boolean;
  exempt: boolean;
};

export class InFlightRegistry {
  readonly #entries = new Map<string, InFlight>();

  get size(): number {
    return this.#entries.size;
  }

  get exemptSize(): number {
    let count = 0;
    for (const entry of this.#entries.values()) if (entry.exempt) count += 1;
    return count;
  }

  get generalSize(): number {
    let count = 0;
    for (const entry of this.#entries.values()) if (!entry.exempt) count += 1;
    return count;
  }

  reserve(id: RequestId, method: string): InFlight | undefined {
    const key = idKey(id);
    if (this.#entries.has(key)) return undefined;
    const entry: InFlight = { id, method, controller: new AbortController(), responded: false, exempt: false };
    this.#entries.set(key, entry);
    return entry;
  }

  get(id: unknown): InFlight | undefined {
    return isRequestId(id) ? this.#entries.get(idKey(id)) : undefined;
  }

  release(entry: InFlight): void {
    const key = idKey(entry.id);
    if (this.#entries.get(key) === entry) this.#entries.delete(key);
  }

  cancel(id: unknown): void {
    const entry = this.get(id);
    if (entry && !entry.responded) entry.controller.abort();
  }

  cancelAll(): void {
    for (const entry of this.#entries.values()) if (!entry.responded) entry.controller.abort();
  }
}

export type ProgressReporter = {
  running(): void;
  stop(): void;
};

export function createProgressReporter(options: {
  name: string;
  notify: (message: string, progress: number) => void;
  intervalMs?: number;
  now?: () => number;
}): ProgressReporter {
  const now = options.now ?? Date.now;
  let phase: "queued" | "running" = "queued";
  let startedAt = 0;
  let progress = 0;
  const report = () => {
    progress += 1;
    const message =
      phase === "queued"
        ? `Waiting to run ${options.name}`
        : `Running ${options.name} (${Math.floor((now() - startedAt) / 1000)}s)`;
    options.notify(message, progress);
  };
  report();
  const timer = setInterval(report, options.intervalMs ?? PROGRESS_INTERVAL_MS);
  timer.unref?.();
  return {
    running() {
      phase = "running";
      startedAt = now();
    },
    stop() {
      clearInterval(timer);
    },
  };
}

export type ServeStdioOptions = {
  stdin: Readable;
  stdout: Writable;
  session: McpSession;
  instructions: string;
  tools: () => unknown[];
  isExemptFromLimit: (name: string) => boolean;
  callTool: (name: string, args: Record<string, unknown>, context: ToolCallContext) => Promise<unknown>;
  onShutdown: () => Promise<unknown> | unknown;
};

export function serveStdio(options: ServeStdioOptions): Promise<void> {
  const { session, stdin, stdout } = options;
  const registry = new InFlightRegistry();
  let closed = false;
  let shutdown = () => {};
  const writer = createWriter(stdout, () => shutdown());

  function send(id: RequestId | null, payload: { result: unknown } | { error: JsonRpcError }) {
    writer.write({ jsonrpc: "2.0", id, ...payload });
  }

  function fail(id: RequestId | null, error: unknown) {
    if (!(error instanceof ProtocolError)) {
      send(id, { error: { code: -32603, message: "Internal error" } });
      return;
    }
    send(id, {
      error: {
        code: error.code,
        message: error.message,
        ...(error.data === undefined ? {} : { data: error.data }),
      },
    });
  }

  function duplicate(id: RequestId) {
    send(null, {
      error: {
        code: -32600,
        message: `Duplicate request id ${JSON.stringify(id)} is already in flight`,
        data: { requestId: id },
      },
    });
  }

  function handleCall(request: InFlight, params: Record<string, unknown>, context: RequestContext) {
    if (typeof params.name !== "string" || (params.arguments !== undefined && !isObject(params.arguments))) {
      registry.release(request);
      fail(request.id, new ProtocolError(-32602, "tools/call requires a name and optional object arguments"));
      return;
    }
    const name = params.name;
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    if (options.isExemptFromLimit(name)) {
      if (registry.exemptSize >= MAX_EXEMPT_IN_FLIGHT) {
        registry.release(request);
        fail(
          request.id,
          new ProtocolError(ERROR_TOO_MANY_REQUESTS, "Too many requests in flight", {
            limit: MAX_EXEMPT_IN_FLIGHT,
          }),
        );
        return;
      }
      request.exempt = true;
    } else if (registry.generalSize > MAX_IN_FLIGHT) {
      registry.release(request);
      fail(
        request.id,
        new ProtocolError(ERROR_TOO_MANY_REQUESTS, "Too many requests in flight", { limit: MAX_IN_FLIGHT }),
      );
      return;
    }
    const token = context.progressToken;
    const reporter =
      token === undefined
        ? undefined
        : createProgressReporter({
            name,
            notify: (message, progress) =>
              writer.write({
                jsonrpc: "2.0",
                method: "notifications/progress",
                params: { progressToken: token, progress, message },
              }),
          });
    if (reporter) request.controller.signal.addEventListener("abort", () => reporter.stop(), { once: true });
    void options
      .callTool(name, args, {
        id: request.id,
        signal: request.controller.signal,
        setPhase: (phase) => {
          if (phase === "running") reporter?.running();
        },
      })
      .then(
        (result) => {
          reporter?.stop();
          if (result === CANCELLED || request.controller.signal.aborted) {
            registry.release(request);
            return;
          }
          request.responded = true;
          registry.release(request);
          send(request.id, { result: session.wrapResult(context, result as Record<string, unknown>) });
        },
        () => {
          reporter?.stop();
          registry.release(request);
          if (!request.controller.signal.aborted) fail(request.id, new ProtocolError(-32603, "Internal error"));
        },
      );
  }

  function handleLine(line: string) {
    if (closed) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      fail(null, new ProtocolError(-32700, "Parse error"));
      return;
    }
    if (!isObject(message)) {
      fail(null, new ProtocolError(-32600, "Invalid request"));
      return;
    }
    const { id, method, params } = message;
    const validId = isRequestId(id);
    const named = typeof method === "string";
    if (!named && validId && ("result" in message || "error" in message)) return;
    if (validId && registry.get(id)) {
      duplicate(id);
      return;
    }
    if (!named || message.jsonrpc !== "2.0" || ("id" in message && !validId)) {
      fail(validId ? id : null, new ProtocolError(-32600, "Invalid request"));
      return;
    }
    if (!("id" in message)) {
      if (method === "notifications/cancelled") registry.cancel(isObject(params) ? params.requestId : undefined);
      else if (method === "notifications/initialized") session.markReady();
      return;
    }
    const requestId = id as RequestId;
    if (params !== undefined && (!isObject(params) || (params._meta !== undefined && !isObject(params._meta)))) {
      fail(requestId, new ProtocolError(-32602, "params must be an object with object metadata"));
      return;
    }
    const request = registry.reserve(requestId, method);
    if (!request) {
      duplicate(requestId);
      return;
    }
    const values = isObject(params) ? params : {};
    try {
      const context = session.resolve(method, params);
      switch (method) {
        case "initialize":
          registry.release(request);
          send(requestId, { result: initializeResult(context, options.instructions) });
          return;
        case "server/discover":
          registry.release(request);
          send(requestId, { result: discoverResult(options.instructions) });
          return;
        case "ping":
          registry.release(request);
          send(requestId, { result: session.wrapResult(context, {}) });
          return;
        case "tools/list": {
          if (values.cursor !== undefined && typeof values.cursor !== "string") {
            registry.release(request);
            fail(requestId, new ProtocolError(-32602, "cursor must be a string"));
            return;
          }
          const list = {
            tools: options.tools(),
            ...(context.era === "modern" ? { ttlMs: LIST_TTL_MS, cacheScope: "public" } : {}),
          };
          registry.release(request);
          send(requestId, { result: session.wrapResult(context, list) });
          return;
        }
        case "tools/call":
          handleCall(request, values, context);
          return;
        default:
          registry.release(request);
          fail(requestId, new ProtocolError(-32601, `Method not found: ${method}`));
      }
    } catch (error) {
      registry.release(request);
      fail(requestId, error);
    }
  }

  const reader = createFrameReader({
    onFrame: handleLine,
    onOversize: () => send(null, { error: { code: -32600, message: `Request exceeds ${MAX_FRAME_BYTES} bytes` } }),
    onInvalid: () => fail(null, new ProtocolError(-32700, "Parse error")),
  });

  return new Promise<void>((resolve) => {
    const onData = (chunk: Buffer | string) => {
      if (closed) return;
      reader.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    };
    const cleanup = () => {
      stdin.off("data", onData);
      stdin.off("end", stop);
      stdin.off("close", stop);
      stdin.off("error", stop);
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      stdout.off("error", stop);
    };
    const stop = () => {
      if (closed) return;
      closed = true;
      writer.close();
      registry.cancelAll();
      reader.end();
      void Promise.allSettled([options.onShutdown()]).then(() => {
        cleanup();
        stdin.pause();
        resolve();
      });
    };
    shutdown = stop;
    stdin.on("data", onData);
    stdin.once("end", stop);
    stdin.once("close", stop);
    stdin.once("error", stop);
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    stdout.once("error", stop);
    if (stdin.readableEnded || stdin.destroyed) stop();
  });
}
