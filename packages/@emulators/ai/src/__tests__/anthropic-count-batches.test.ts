import Anthropic from "@anthropic-ai/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
});
