import Anthropic from "@anthropic-ai/sdk";
import { createServer } from "@emulators/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { StoredMessageBatch } from "../anthropic-extra.js";
import { resetAiToSeed } from "../dispatch.js";
import { aiPlugin } from "../index.js";
import { getAiState } from "../state.js";
import type { CallRecord } from "../types.js";

vi.mock("@emulators/ai", async () => import("../index.js"));

interface EmulatorHandle {
  readonly url: string;
  close(): Promise<void>;
}

let emulator: EmulatorHandle;
let origin: string;
let client: Anthropic;

beforeAll(async () => {
  const entry = new URL("../../../../emulate/src/api.ts", import.meta.url).href;
  const { createEmulator } = (await import(entry)) as {
    createEmulator(options: { service: "ai"; port: number }): Promise<EmulatorHandle>;
  };
  emulator = await createEmulator({ service: "ai", port: 0 });
  origin = new URL(emulator.url).origin;
  client = new Anthropic({ apiKey: "test", baseURL: origin, maxRetries: 0 });
});

afterAll(async () => {
  await emulator.close();
});

beforeEach(async () => {
  const reset = await fetch(`${origin}/_ai/reset`, { method: "POST" });
  expect(reset.status).toBe(200);
});

async function setRules(rules: unknown[]): Promise<void> {
  const response = await fetch(`${origin}/_ai/rules`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ rules }),
  });
  expect(response.status).toBe(200);
}

async function calls(): Promise<CallRecord[]> {
  const response = await fetch(`${origin}/_ai/calls`);
  expect(response.status).toBe(200);
  return (await response.json()) as CallRecord[];
}

const hello = {
  model: "claude-sonnet-5-5",
  messages: [{ role: "user" as const, content: "hello" }],
};

describe("anthropic count_tokens", () => {
  it("returns the same input_tokens estimate a later messages.create reports", async () => {
    const counted = await client.messages.countTokens(hello);
    const created = await client.messages.create({ ...hello, max_tokens: 64 });

    expect(counted).toEqual({ input_tokens: created.usage.input_tokens });
    expect(counted.input_tokens).toBeGreaterThan(0);
  });

  it("records the count and lets a matching error rule fail it once", async () => {
    await setRules([
      { id: "busy", match: { textContains: "budget" }, times: 1, error: { status: 429, message: "Slow down." } },
      { id: "down", match: { textContains: "overload" }, error: { status: 529, message: "Overloaded." } },
    ]);

    const ok = await client.messages.countTokens(hello);
    expect(ok.input_tokens).toBeGreaterThan(0);
    const recorded = await calls();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      path: "/v1/messages/count_tokens",
      format: "anthropic-messages",
      model: hello.model,
      status: 200,
    });

    const rejected = await client.messages
      .countTokens({ model: hello.model, messages: [{ role: "user", content: "check budget" }] })
      .catch((error: { status: number; type: string; error: { error: { type: string; message: string } } }) => error);
    expect(rejected).toMatchObject({
      status: 429,
      type: "rate_limit_error",
      error: { error: { type: "rate_limit_error", message: "Slow down." } },
    });

    const spent = await client.messages.countTokens({
      model: hello.model,
      messages: [{ role: "user", content: "check budget again" }],
    });
    expect(spent.input_tokens).toBeGreaterThan(0);

    const overloaded = await client.messages
      .countTokens({ model: hello.model, messages: [{ role: "user", content: "overload now" }] })
      .catch((error: { status: number; type: string }) => error);
    expect(overloaded).toMatchObject({ status: 529, type: "overloaded_error" });
  });

  it("does not spend a reply rule, so the following messages.create still matches it", async () => {
    await setRules([
      { id: "scripted", match: { textContains: "hello" }, times: 1, reply: [{ type: "text", text: "scripted" }] },
    ]);

    await client.messages.countTokens(hello);
    const created = await client.messages.create({ ...hello, max_tokens: 16 });

    expect(created.content).toEqual([{ type: "text", text: "scripted" }]);
  });

  it("returns the error a rule's seeded variant selects and spends that variant", async () => {
    await setRules([
      {
        id: "toggler",
        match: { textContains: "toggle" },
        times: 2,
        variants: [
          { reply: [{ type: "text", text: "fine" }] },
          { error: { status: 429, message: "Variant slow down." } },
        ],
      },
    ]);

    const first = await client.messages.create({
      ...hello,
      max_tokens: 16,
      messages: [{ role: "user", content: "toggle one" }],
    });
    expect(first.content).toEqual([{ type: "text", text: "fine" }]);

    const rejected = await client.messages
      .countTokens({ ...hello, messages: [{ role: "user", content: "toggle two" }] })
      .catch((error: { status: number; type: string }) => error);
    expect(rejected).toMatchObject({ status: 429, type: "rate_limit_error" });

    const spent = await client.messages.countTokens({
      ...hello,
      messages: [{ role: "user", content: "toggle three" }],
    });
    expect(spent.input_tokens).toBeGreaterThan(0);
  });

  it("does not spend a reply variant, so the following messages.create still gets it", async () => {
    await setRules([
      {
        id: "reply-variant",
        match: { textContains: "variant" },
        variants: [{ reply: [{ type: "text", text: "from the variant" }] }],
      },
    ]);

    const counted = await client.messages.countTokens({
      ...hello,
      messages: [{ role: "user", content: "variant one" }],
    });
    expect(counted.input_tokens).toBeGreaterThan(0);

    const created = await client.messages.create({
      ...hello,
      max_tokens: 16,
      messages: [{ role: "user", content: "variant two" }],
    });
    expect(created.content).toEqual([{ type: "text", text: "from the variant" }]);
  });
});

describe("anthropic message batches", () => {
  it("creates, retrieves, and returns each request with the same rules as messages.create", async () => {
    await setRules([
      { id: "scripted", match: { textContains: "batch-hello" }, reply: [{ type: "text", text: "from the rule" }] },
      { id: "busy", match: { textContains: "batch-busy" }, error: { status: 529, message: "Overloaded." } },
    ]);

    const created = await client.messages.batches.create({
      requests: [
        {
          custom_id: "one",
          params: { model: "claude-sonnet-5-5", max_tokens: 32, messages: [{ role: "user", content: "batch-hello" }] },
        },
        {
          custom_id: "two",
          params: { model: "claude-sonnet-5-5", max_tokens: 32, messages: [{ role: "user", content: "batch-busy" }] },
        },
      ],
    });

    expect(created).toMatchObject({
      type: "message_batch",
      processing_status: "ended",
      request_counts: { processing: 0, succeeded: 1, errored: 1, canceled: 0, expired: 0 },
      cancel_initiated_at: null,
      archived_at: null,
    });
    expect(created.results_url).toBe(`${origin}/v1/messages/batches/${created.id}/results`);

    const retrieved = await client.messages.batches.retrieve(created.id);
    expect(retrieved).toEqual(created);

    const direct = await client.messages.create({
      model: "claude-sonnet-5-5",
      max_tokens: 32,
      messages: [{ role: "user", content: "batch-hello" }],
    });
    const results = [];
    for await (const item of await client.messages.batches.results(created.id)) results.push(item);

    expect(results).toEqual([
      {
        custom_id: "one",
        result: {
          type: "succeeded",
          message: expect.objectContaining({
            type: "message",
            content: [{ type: "text", text: "from the rule" }],
            usage: { input_tokens: direct.usage.input_tokens, output_tokens: direct.usage.output_tokens },
          }),
        },
      },
      {
        custom_id: "two",
        result: {
          type: "errored",
          error: {
            type: "error",
            error: { type: "overloaded_error", message: "Overloaded." },
            request_id: expect.stringMatching(/^req_/),
          },
        },
      },
    ]);

    const recorded = await calls();
    expect(recorded.filter((call) => call.path === "/v1/messages/batches").map((call) => call.status)).toEqual([
      200, 529,
    ]);
  });

  it("returns not_found_error for an unknown batch and rejects a duplicate custom_id", async () => {
    const missing = await client.messages.batches
      .retrieve("msgbatch_missing")
      .catch((error: { status: number; type: string }) => error);
    expect(missing).toMatchObject({ status: 404, type: "not_found_error" });

    const duplicate = await client.messages.batches
      .create({
        requests: [
          { custom_id: "same", params: { model: "m", max_tokens: 8, messages: [{ role: "user", content: "a" }] } },
          { custom_id: "same", params: { model: "m", max_tokens: 8, messages: [{ role: "user", content: "b" }] } },
        ],
      })
      .catch((error: { status: number; type: string }) => error);
    expect(duplicate).toMatchObject({ status: 400, type: "invalid_request_error" });
  });

  it("records an item with invalid params as errored and answers its valid siblings", async () => {
    await setRules([
      { id: "scripted", match: { textContains: "batch-valid" }, reply: [{ type: "text", text: "from the rule" }] },
    ]);

    const response = await fetch(`${origin}/v1/messages/batches`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        requests: [
          {
            custom_id: "invalid",
            params: { model: "claude-sonnet-5-5", messages: [{ role: "user", content: "batch-valid" }] },
          },
          {
            custom_id: "valid",
            params: {
              model: "claude-sonnet-5-5",
              max_tokens: 32,
              messages: [{ role: "user", content: "batch-valid" }],
            },
          },
        ],
      }),
    });
    expect(response.status).toBe(200);
    const created = (await response.json()) as { id: string; request_counts: Record<string, number> };
    expect(created.request_counts).toEqual({ processing: 0, succeeded: 1, errored: 1, canceled: 0, expired: 0 });

    const results = await fetch(`${origin}/v1/messages/batches/${created.id}/results`);
    const items = (await results.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { custom_id: string; result: Record<string, unknown> });

    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      custom_id: "invalid",
      result: {
        type: "errored",
        error: {
          type: "error",
          error: { type: "invalid_request_error", message: "requests.0.params.max_tokens: Expected a number." },
        },
      },
    });
    expect(items[1]).toMatchObject({
      custom_id: "valid",
      result: { type: "succeeded", message: { content: [{ type: "text", text: "from the rule" }] } },
    });
  });

  it("records an item that sets stream as errored and answers its valid siblings", async () => {
    await setRules([
      { id: "scripted", match: { textContains: "batch-valid" }, reply: [{ type: "text", text: "from the rule" }] },
    ]);

    const response = await fetch(`${origin}/v1/messages/batches`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        requests: [
          {
            custom_id: "streaming",
            params: {
              model: "claude-sonnet-5-5",
              max_tokens: 32,
              stream: true,
              messages: [{ role: "user", content: "batch-valid" }],
            },
          },
          {
            custom_id: "valid",
            params: {
              model: "claude-sonnet-5-5",
              max_tokens: 32,
              messages: [{ role: "user", content: "batch-valid" }],
            },
          },
        ],
      }),
    });
    expect(response.status).toBe(200);
    const created = (await response.json()) as { id: string; request_counts: Record<string, number> };
    expect(created.request_counts).toEqual({ processing: 0, succeeded: 1, errored: 1, canceled: 0, expired: 0 });

    const results = await fetch(`${origin}/v1/messages/batches/${created.id}/results`);
    const items = (await results.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { custom_id: string; result: Record<string, unknown> });

    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      custom_id: "streaming",
      result: {
        type: "errored",
        error: {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "requests.0.params.stream: Batches do not support streaming.",
          },
          request_id: expect.stringMatching(/^req_/),
        },
      },
    });
    expect(items[1]).toMatchObject({
      custom_id: "valid",
      result: { type: "succeeded", message: { content: [{ type: "text", text: "from the rule" }] } },
    });
  });
});

describe("anthropic batch results_url", () => {
  it("links results at the configured public base URL", async () => {
    const publicBase = "https://ai.example.test";
    const { app } = createServer(aiPlugin, { baseUrl: publicBase });

    const response = await app.request("http://localhost:4000/v1/messages/batches", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        requests: [
          { custom_id: "one", params: { model: "m", max_tokens: 8, messages: [{ role: "user", content: "hi" }] } },
        ],
      }),
    });
    expect(response.status).toBe(200);
    const created = (await response.json()) as { id: string; results_url: string };
    expect(created.results_url).toBe(`${publicBase}/v1/messages/batches/${created.id}/results`);
  });
});

describe("anthropic batch processing bounds", () => {
  const origin = "http://localhost:4000";

  function items(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      custom_id: `item_${index}`,
      params: { model: "m", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
    }));
  }

  function create(app: ReturnType<typeof createServer>["app"], signal?: AbortSignal): Promise<Response> {
    return app.request(`${origin}/v1/messages/batches`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requests: items(40) }),
      ...(signal === undefined ? {} : { signal }),
    });
  }

  async function results(app: ReturnType<typeof createServer>["app"], id: string): Promise<Record<string, unknown>[]> {
    const response = await app.request(`${origin}/v1/messages/batches/${id}/results`);
    return (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  it("stops when the time budget runs out and marks the remaining items errored", async () => {
    const { app } = createServer(aiPlugin, { baseUrl: origin });
    const now = vi.spyOn(performance, "now");
    let clock = 0;
    now.mockImplementation(() => (clock += 4000));

    let response: Response;
    try {
      response = await create(app);
    } finally {
      now.mockRestore();
    }

    expect(response.status).toBe(200);
    const created = (await response.json()) as { id: string; request_counts: Record<string, number> };
    expect(created.request_counts).toMatchObject({ succeeded: 1, errored: 39 });

    const lines = await results(app, created.id);
    expect(lines).toHaveLength(40);
    expect(lines[0]).toMatchObject({ custom_id: "item_0", result: { type: "succeeded" } });
    expect(lines[1]).toMatchObject({
      custom_id: "item_1",
      result: {
        type: "errored",
        error: {
          type: "error",
          error: { type: "overloaded_error", message: expect.stringContaining("processing budget") },
        },
      },
    });
  });

  it("stops when the request is aborted and marks the remaining items errored", async () => {
    const { app } = createServer(aiPlugin, { baseUrl: origin });
    const controller = new AbortController();
    controller.abort();

    const response = await create(app, controller.signal);
    expect(response.status).toBe(200);
    const created = (await response.json()) as { id: string; request_counts: Record<string, number> };
    expect(created.request_counts).toEqual({ processing: 0, succeeded: 0, errored: 40, canceled: 0, expired: 0 });

    const lines = await results(app, created.id);
    expect(lines[0]).toMatchObject({
      custom_id: "item_0",
      result: {
        type: "errored",
        error: { type: "error", error: { type: "api_error", message: expect.stringContaining("aborted") } },
      },
    });
  });
});

describe("anthropic batch result bytes", () => {
  const origin = "http://localhost:4000";

  beforeEach(() => {
    vi.spyOn(performance, "now").mockReturnValue(0);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function setRules(app: ReturnType<typeof createServer>["app"], text: string): Promise<void> {
    const response = await app.request(`${origin}/_ai/rules`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rules: [{ id: "big", match: {}, reply: [{ type: "text", text }] }] }),
    });
    expect(response.status).toBe(200);
  }

  function items(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      custom_id: `item_${index}`,
      params: { model: "m", max_tokens: 10_000_000, messages: [{ role: "user", content: "hi" }] },
    }));
  }

  function create(app: ReturnType<typeof createServer>["app"], count: number): Promise<Response> {
    return app.request(`${origin}/v1/messages/batches`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requests: items(count) }),
    });
  }

  function storedResultBytes(store: ReturnType<typeof createServer>["store"]): number {
    let bytes = 0;
    for (const batch of getAiState(store).batches.values()) {
      for (const line of batch.lines) bytes += Buffer.byteLength(line, "utf8");
    }
    return bytes;
  }

  it("drops the oldest stored batches to keep result bytes within the limit", async () => {
    const { app, store } = createServer(aiPlugin, { baseUrl: origin });
    await setRules(app, "x".repeat(600 * 1024));

    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const response = await create(app, 40);
      expect(response.status).toBe(200);
      ids.push(((await response.json()) as { id: string }).id);
    }

    expect(storedResultBytes(store)).toBeLessThanOrEqual(64 * 1024 * 1024);
    const oldest = await app.request(`${origin}/v1/messages/batches/${ids[0]}`);
    expect(oldest.status).toBe(404);
    const newest = await app.request(`${origin}/v1/messages/batches/${ids[2]}/results`);
    expect(newest.status).toBe(200);
    expect((await newest.text()).trim().split("\n")).toHaveLength(40);
  });

  it("fails a create whose results exceed the limit with 413, stores nothing, and frees its budget", async () => {
    const { app, store } = createServer(aiPlugin, { baseUrl: origin });
    await setRules(app, "x".repeat(1024 * 1024));

    const oversized = await create(app, 70);
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toMatchObject({
      type: "error",
      error: {
        type: "request_too_large",
        message: expect.stringContaining("Send a smaller batch, or wait for running batches to finish"),
      },
    });
    expect(getAiState(store).batches.size).toBe(0);
    expect(getAiState(store).calls.at(-1)).toMatchObject({ path: "/v1/messages/batches", status: 413 });

    const normal = await create(app, 1);
    expect(normal.status).toBe(200);
  });

  it("shares the in-flight result byte budget across concurrent creates", async () => {
    const { app, store } = createServer(aiPlugin, { baseUrl: origin });
    await setRules(app, "x".repeat(2 * 1024 * 1024));

    let second: Promise<Response> | undefined;
    let bytesInFlight = 0;
    const real = globalThis.setImmediate;
    let fired = false;
    const spy = vi.spyOn(globalThis, "setImmediate").mockImplementation(((
      callback: (...args: unknown[]) => void,
      ...args: unknown[]
    ) => {
      if (fired) return real(callback, ...args);
      return real(() => {
        fired = true;
        bytesInFlight = getAiState(store).batchBytesInFlight;
        second = create(app, 30);
        const resume = () => callback(...args);
        void second.then(resume, resume);
      });
    }) as typeof setImmediate);

    let first: Response;
    try {
      first = await create(app, 30);
    } finally {
      spy.mockRestore();
    }

    expect(fired).toBe(true);
    expect(bytesInFlight).toBeGreaterThanOrEqual(25 * 2 * 1024 * 1024);
    expect(first.status).toBe(200);
    expect((await second)?.status).toBe(413);
  });
});

describe("anthropic batch writes across a state reset", () => {
  const origin = "http://localhost:4000";

  beforeEach(() => {
    vi.spyOn(performance, "now").mockReturnValue(0);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The batch a reset leaves behind, distinguishable by its single result line. */
  const keptLine = '{"custom_id":"kept","result":{"type":"succeeded"}}';

  function keptBatch(): StoredMessageBatch {
    return {
      id: "msgbatch_1",
      createdAt: "2024-11-21T00:00:00.000Z",
      expiresAt: "2024-11-22T00:00:00.000Z",
      endedAt: "2024-11-21T00:00:00.000Z",
      counts: { processing: 0, succeeded: 1, errored: 0, canceled: 0, expired: 0 },
      resultsUrl: `${origin}/v1/messages/batches/msgbatch_1/results`,
      lines: [keptLine],
    };
  }

  function items(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      custom_id: `item_${index}`,
      params: { model: "m", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
    }));
  }

  function create(app: ReturnType<typeof createServer>["app"], count: number): Promise<Response> {
    return app.request(`${origin}/v1/messages/batches`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requests: items(count) }),
    });
  }

  /**
   * Runs `tick` in the first `setImmediate` the batch loop schedules, which is the only place the loop gives the
   * event loop up while it answers items. Today that is the yield between chunks, never one after the final item.
   */
  function onFirstYield(tick: () => void): { readonly fired: boolean; restore(): void } {
    const real = globalThis.setImmediate;
    let fired = false;
    const spy = vi.spyOn(globalThis, "setImmediate").mockImplementation(((
      callback: (...args: unknown[]) => void,
      ...args: unknown[]
    ) => {
      if (fired) return real(callback, ...args);
      return real(() => {
        fired = true;
        tick();
        callback(...args);
      });
    }) as typeof setImmediate);
    return {
      get fired() {
        return fired;
      },
      restore: () => spy.mockRestore(),
    };
  }

  it("does not let a batch overwrite the batches of state that a reset replaced", async () => {
    const { app, store } = createServer(aiPlugin, { baseUrl: origin });
    expect(getAiState(store).nextId).toBe(1);

    // 25 answered items are a chunk boundary, so the loop used to yield once more after the last item.
    const reset = () => {
      resetAiToSeed(store);
      getAiState(store).batches.set("msgbatch_1", keptBatch());
    };
    const yieldTick = onFirstYield(reset);
    let response: Response;
    try {
      response = await create(app, 25);
    } finally {
      yieldTick.restore();
    }
    // With no yield after the final item, the reset has no gap to land in, so apply it once the response settled.
    if (!yieldTick.fired) reset();

    expect(response.status).toBe(200);
    const batches = [...getAiState(store).batches.values()];
    expect(batches).toHaveLength(1);
    expect(batches[0]?.lines).toEqual([keptLine]);
  });

  it("fails an in-flight batch with a 409 state reset error and persists nothing", async () => {
    const { app, store } = createServer(aiPlugin, { baseUrl: origin });
    const yieldTick = onFirstYield(() => resetAiToSeed(store));
    let response: Response;
    try {
      response = await create(app, 50);
    } finally {
      yieldTick.restore();
    }

    expect(yieldTick.fired).toBe(true);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      type: "error",
      error: { type: "api_error", message: "The emulator state was reset while this request was in progress." },
    });
    expect(getAiState(store).batches.size).toBe(0);

    // A batch created after the reset owns its id and counts, with no stale request able to replace it.
    const after = await create(app, 1);
    expect(after.status).toBe(200);
    const created = (await after.json()) as { id: string };
    expect(created).toMatchObject({ id: "msgbatch_1", request_counts: { processing: 0, succeeded: 1, errored: 0 } });
    expect(getAiState(store).batches.size).toBe(1);
  });
});
