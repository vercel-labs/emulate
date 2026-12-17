import { Store } from "@emulators/core";
import { describe, expect, it } from "vitest";
import type { CodecContext, Decoded } from "../codec.js";
import { deleteStoredResponse, getStoredResponse, responsesCodec } from "../codecs/openai-responses.js";
import { AiRequestError, defaultErrorType } from "../errors.js";
import { parseConfig } from "../rules.js";
import { resetAiState, STORED_RESPONSE_LIMIT } from "../state.js";
import type { SseFrame } from "../sse.js";
import { currentTurn } from "../turn.js";
import type { FinishReason, Reply, ReplyEvent, Usage } from "../types.js";

interface ResponseBody {
  id: string;
  object: string;
  status: string;
  model: string;
  output: { type: string; id?: string; phase?: string | null; content?: { type: string; text: string }[] }[];
  temperature: number | null;
  top_p: number | null;
  truncation: string;
  reasoning: { effort?: string | null; summary?: string | null; context?: string; mode?: string };
  previous_response_id: string | null;
  usage?: {
    total_tokens: number;
    input_tokens_details?: { cached_tokens: number; cache_write_tokens: number; cache_write_tokens_details?: unknown };
  };
  metadata?: Record<string, string>;
  text: { format?: { type: string }; verbosity?: string };
  background?: boolean;
  store?: boolean;
  image?: { context_compression: string };
  input_transformations?: unknown[];
  max_tool_calls?: number | null;
  moderation?: unknown;
  prompt_cache_key?: string | null;
  prompt_cache_retention?: string | null;
  safety_identifier?: string | null;
  service_tier?: string | null;
  tool_usage?: { image_gen: { total_tokens: number }; web_search: { num_requests: number } };
  top_logprobs?: number | null;
  user?: string | null;
  completed_at?: number | null;
}

const baseBody = { model: "gpt-x", input: "Hi" };
const usage: Usage = { input: 5, output: 2, reasoning: 1 };

function makeContext(): CodecContext {
  const store = new Store();
  const state = resetAiState(store, parseConfig({}));
  let next = 0;
  return {
    store,
    state,
    path: "/v1/responses",
    makeId: (prefix) => `${prefix}_${(next += 1)}`,
  };
}

function reply(events: ReplyEvent[], finish: FinishReason = "stop"): Reply {
  return { events, finish, usage };
}

function decodedOf(body: Record<string, unknown> = baseBody): { ctx: CodecContext; decoded: Decoded } {
  const ctx = makeContext();
  return { ctx, decoded: responsesCodec.decode(body, ctx) };
}

function decodeError(body: unknown): AiRequestError {
  try {
    responsesCodec.decode(body, makeContext());
  } catch (error) {
    if (error instanceof AiRequestError) return error;
    throw error;
  }
  throw new Error("expected decode to fail");
}

function encode(
  decoded: Decoded,
  ctx: CodecContext,
  events: ReplyEvent[],
  finish: FinishReason = "stop",
): ResponseBody {
  return responsesCodec.encodeJson(reply(events, finish), decoded, ctx) as ResponseBody;
}

function eventTypes(frames: SseFrame[]): (string | undefined)[] {
  return frames.map((frame) => frame.event);
}

function sequenceNumbers(frames: SseFrame[]): number[] {
  return frames.map((frame) => (frame.data as { sequence_number: number }).sequence_number);
}

function streamOf(
  events: ReplyEvent[],
  finish: FinishReason = "stop",
): { frames: SseFrame[]; types: (string | undefined)[]; numbers: number[] } {
  const { ctx, decoded } = decodedOf();
  const frames = responsesCodec.streamFrames(reply(events, finish), decoded, ctx);
  return { frames, types: eventTypes(frames), numbers: sequenceNumbers(frames) };
}

function messageTexts(decoded: Decoded): string[] {
  return decoded.request.messages.map((message) =>
    message.parts.map((part) => (part.type === "text" ? part.text : "")).join(""),
  );
}

function storeTurn(ctx: CodecContext, text: string, previousResponseId?: string): string {
  const decoded = responsesCodec.decode(
    {
      model: "gpt-x",
      input: text,
      ...(previousResponseId === undefined ? {} : { previous_response_id: previousResponseId }),
    },
    ctx,
  );
  const turnReply = reply([{ type: "text", text: `answer ${text}` }]);
  const body = responsesCodec.encodeJson(turnReply, decoded, ctx) as ResponseBody;
  responsesCodec.afterReply?.(turnReply, decoded, ctx);
  return body.id;
}

describe("responsesCodec.decode validation", () => {
  it("rejects temperature and top_p outside their range", () => {
    const high = decodeError({ ...baseBody, temperature: 99 });
    expect(high.param).toBe("temperature");
    expect(high.code).toBe("decimal_above_max_value");

    const low = decodeError({ ...baseBody, temperature: -1 });
    expect(low.param).toBe("temperature");
    expect(low.code).toBe("decimal_below_min_value");

    const topP = decodeError({ ...baseBody, top_p: 3 });
    expect(topP.param).toBe("top_p");
    expect(topP.code).toBe("decimal_above_max_value");
  });

  it("rejects unknown reasoning efforts and summaries", () => {
    const effort = decodeError({ ...baseBody, reasoning: { effort: "bogus" } });
    expect(effort.param).toBe("reasoning.effort");
    expect(effort.code).toBe("invalid_value");
    expect(effort.message).toContain("'bogus'");
    expect(effort.message).toContain("'none'");
    expect(effort.message).toContain("'max'");

    const summary = decodeError({ ...baseBody, reasoning: { summary: "loud" } });
    expect(summary.param).toBe("reasoning.summary");
    expect(summary.code).toBe("invalid_value");
  });

  it("accepts and echoes boundary sampling values and known reasoning fields", () => {
    const upper = decodedOf({ ...baseBody, temperature: 2, top_p: 1, reasoning: { effort: "max", summary: "auto" } });
    const upperBody = encode(upper.decoded, upper.ctx, [{ type: "text", text: "hi" }]);
    expect(upperBody.temperature).toBe(2);
    expect(upperBody.top_p).toBe(1);
    expect(upperBody.reasoning).toEqual({ context: "current_turn", effort: "max", mode: "standard", summary: "auto" });

    const lower = decodedOf({ ...baseBody, temperature: 0, top_p: 0 });
    const lowerBody = encode(lower.decoded, lower.ctx, [{ type: "text", text: "hi" }]);
    expect(lowerBody.temperature).toBe(0);
    expect(lowerBody.top_p).toBe(0);
  });

  it("rejects an unknown truncation value with the native message", () => {
    const error = decodeError({ ...baseBody, truncation: "sometimes" });
    expect(error.message).toBe("Invalid value: 'sometimes'. Supported values are: 'auto' and 'disabled'.");
    expect(error.param).toBe("truncation");
    expect(error.code).toBe("invalid_value");
  });

  it("enforces the metadata limits", () => {
    const pairs = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, n) => [`k${n}`, "v"]));
    const ok = { [`k`.repeat(64)]: "v".repeat(512), ...pairs(15) };
    const { ctx, decoded } = decodedOf({ ...baseBody, metadata: ok });
    expect(encode(decoded, ctx, [{ type: "text", text: "hi" }]).metadata).toEqual(ok);
    for (const metadata of [pairs(17), { ["k".repeat(65)]: "v" }, { a: "v".repeat(513) }, { a: 1 }]) {
      expect(decodeError({ ...baseBody, metadata }).param).toMatch(/^metadata/);
    }
  });

  it("warns when a tool call receives two outputs", () => {
    const call = { type: "function_call", call_id: "call_a", name: "f", arguments: "{}" };
    const output = { type: "function_call_output", call_id: "call_a", output: "x" };
    const { decoded } = decodedOf({ ...baseBody, input: [call, output, output] });
    expect(decoded.request.warnings).toEqual(['Duplicate tool output for "call_a"; keeping both outputs.']);
  });

  it("echoes only validated text options", () => {
    const { ctx, decoded } = decodedOf({
      ...baseBody,
      text: { bogus: { a: 1 }, verbosity: "low", format: { type: "text", bogus: 1 } },
    });

    expect(encode(decoded, ctx, [{ type: "text", text: "ok" }]).text).toEqual({
      verbosity: "low",
      format: { type: "text" },
    });
  });

  it("always returns a text format, even when the request sets only verbosity or nothing", () => {
    const low = decodedOf({ ...baseBody, text: { verbosity: "low" } });
    expect(encode(low.decoded, low.ctx, [{ type: "text", text: "ok" }]).text).toEqual({
      verbosity: "low",
      format: { type: "text" },
    });

    const empty = decodedOf({ ...baseBody, text: {} });
    expect(encode(empty.decoded, empty.ctx, [{ type: "text", text: "ok" }]).text).toEqual({
      format: { type: "text" },
      verbosity: "medium",
    });
  });

  it("echoes a json_schema text format without unknown keys", () => {
    const schema = { type: "object", additionalProperties: false };
    const { ctx, decoded } = decodedOf({
      ...baseBody,
      text: { format: { type: "json_schema", name: "n", description: "d", strict: true, schema, bogus: 1 } },
    });

    expect(encode(decoded, ctx, [{ type: "text", text: "{}" }]).text).toEqual({
      format: { type: "json_schema", name: "n", description: "d", schema, strict: true },
      verbosity: "medium",
    });
  });

  it("rejects provider-incompatible strict tool and structured output schemas", () => {
    const loose = { type: "object", properties: { city: { type: "string" } } };

    const tool = decodeError({
      ...baseBody,
      tools: [{ type: "function", name: "lookup", parameters: loose, strict: true }],
    });
    expect(tool.param).toBe("tools[0].parameters");
    expect(tool.code).toBe("invalid_function_parameters");

    const output = decodeError({
      ...baseBody,
      text: { format: { type: "json_schema", name: "answer", schema: loose, strict: true } },
    });
    expect(output.param).toBe("text.format");
  });

  it("wraps a failure in the native error envelope", () => {
    expect(
      responsesCodec.errorBody(
        {
          status: 400,
          type: "invalid_request_error",
          message: "Bad.",
          param: "input",
          code: "x",
        },
        "req_1",
      ),
    ).toEqual({
      error: { message: "Bad.", type: "invalid_request_error", param: "input", code: "x" },
    });
    expect(responsesCodec.errorBody({ status: 500, message: "Boom." }, "req_2")).toEqual({
      error: { message: "Boom.", type: defaultErrorType(500), param: null, code: null },
    });
  });

  it("names an unsupported feature with the unsupported_feature code", () => {
    const error = decodeError({ ...baseBody, background: true });
    expect(error.code).toBe("unsupported_feature");
    expect(error.param).toBe("background");
  });

  it("accepts a Codex namespace tool and calls its nested function by name", () => {
    const parameters = {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    };
    const { ctx, decoded } = decodedOf({
      model: "gpt-x",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }],
      tools: [
        {
          type: "function",
          name: "lookup",
          description: "Top-level lookup",
          parameters: { type: "object", properties: { city: { type: "string" } } },
          strict: false,
        },
        {
          type: "namespace",
          name: "mcp__vh",
          description: "Tools in the mcp__vh namespace.",
          tools: [
            {
              type: "function",
              name: "lookup_order",
              description: "Look up an order",
              strict: false,
              parameters,
            },
          ],
        },
      ],
    });

    expect(decoded.request.tools).toEqual([
      {
        name: "lookup",
        description: "Top-level lookup",
        parameters: { type: "object", properties: { city: { type: "string" } } },
      },
      {
        name: "lookup_order",
        description: "Look up an order",
        parameters,
      },
    ]);

    const body = encode(
      decoded,
      ctx,
      [
        { type: "tool_call", id: "call_top", name: "lookup", arguments: '{"city":"Paris"}' },
        { type: "tool_call", id: "call_order", name: "lookup_order", arguments: '{"id":"ord_1"}' },
      ],
      "tool_calls",
    ) as ResponseBody & { tools: unknown; output: Array<Record<string, unknown>> };

    expect(body.tools).toEqual([
      {
        type: "function",
        name: "lookup",
        description: "Top-level lookup",
        parameters: { type: "object", properties: { city: { type: "string" } } },
        strict: false,
      },
      {
        type: "namespace",
        name: "mcp__vh",
        description: "Tools in the mcp__vh namespace.",
        tools: [
          {
            type: "function",
            name: "lookup_order",
            description: "Look up an order",
            parameters,
            strict: false,
          },
        ],
      },
    ]);
    expect(body.output[0]).toMatchObject({
      type: "function_call",
      name: "lookup",
      call_id: "call_top",
      arguments: '{"city":"Paris"}',
    });
    expect(body.output[0]).not.toHaveProperty("namespace");
    expect(body.output[1]).toMatchObject({
      type: "function_call",
      name: "lookup_order",
      namespace: "mcp__vh",
      call_id: "call_order",
      arguments: '{"id":"ord_1"}',
    });
  });

  it("keeps a top-level function and a namespace member with the same name apart", () => {
    const parameters = { type: "object", properties: { id: { type: "string" } } };
    const { ctx, decoded } = decodedOf({
      model: "gpt-x",
      input: "find it",
      tools: [
        { type: "function", name: "search", description: "Top-level search", parameters },
        {
          type: "namespace",
          name: "crm",
          description: "Tools in the crm namespace.",
          tools: [{ type: "function", name: "search", description: "Search customers", parameters }],
        },
      ],
    });

    expect(decoded.request.tools.map((tool) => tool.name)).toEqual(["search", "crm.search"]);

    const body = encode(
      decoded,
      ctx,
      [
        { type: "tool_call", id: "call_top", name: "search", arguments: '{"id":"top"}' },
        { type: "tool_call", id: "call_member", name: "crm.search", arguments: '{"id":"member"}' },
      ],
      "tool_calls",
    ) as ResponseBody & { output: Array<Record<string, unknown>> };

    expect(body.output[0]).toMatchObject({ type: "function_call", name: "search", call_id: "call_top" });
    expect(body.output[0]).not.toHaveProperty("namespace");
    expect(body.output[1]).toMatchObject({
      type: "function_call",
      name: "search",
      namespace: "crm",
      call_id: "call_member",
    });
  });

  it("keeps members with the same name in two namespaces apart", () => {
    const parameters = { type: "object", properties: { id: { type: "string" } } };
    const namespace = (name: string) => ({
      type: "namespace",
      name,
      description: `Tools in the ${name} namespace.`,
      tools: [{ type: "function", name: "search", description: "Find records", parameters }],
    });
    const { ctx, decoded } = decodedOf({
      model: "gpt-x",
      input: "find it",
      tools: [namespace("crm"), namespace("billing")],
    });

    expect(decoded.request.tools.map((tool) => tool.name)).toEqual(["crm.search", "billing.search"]);

    const body = encode(
      decoded,
      ctx,
      [
        { type: "tool_call", id: "call_crm", name: "crm.search", arguments: "{}" },
        { type: "tool_call", id: "call_billing", name: "billing.search", arguments: "{}" },
        { type: "tool_call", id: "call_bare", name: "search", arguments: "{}" },
      ],
      "tool_calls",
    ) as ResponseBody & {
      tools: Array<{ name: string; tools: Array<{ name: string }> }>;
      output: Array<Record<string, unknown>>;
    };

    expect(body.tools.map((tool) => [tool.name, tool.tools.map((member) => member.name)])).toEqual([
      ["crm", ["search"]],
      ["billing", ["search"]],
    ]);
    expect(body.output[0]).toMatchObject({ name: "search", namespace: "crm", call_id: "call_crm" });
    expect(body.output[1]).toMatchObject({ name: "search", namespace: "billing", call_id: "call_billing" });
    expect(body.output[2]).toMatchObject({ name: "search", namespace: "crm", call_id: "call_bare" });
  });

  it("resolves a qualified tool choice to the namespace member it names", () => {
    const parameters = { type: "object", properties: { id: { type: "string" } } };
    const { decoded } = decodedOf({
      model: "gpt-x",
      input: "find it",
      tool_choice: { type: "function", name: "billing.search" },
      tools: [
        { type: "namespace", name: "crm", tools: [{ type: "function", name: "search", parameters }] },
        { type: "namespace", name: "billing", tools: [{ type: "function", name: "search", parameters }] },
      ],
    });

    expect(decoded.request.toolChoice).toEqual({ name: "billing.search" });
    expect(currentTurn(decoded.request).forcedTool?.name).toBe("billing.search");
  });

  it("keeps the namespace on a replayed function call", () => {
    const { decoded } = decodedOf({
      model: "gpt-x",
      input: [
        { type: "function_call", call_id: "call_1", name: "search", namespace: "billing", arguments: "{}" },
        { type: "function_call_output", call_id: "call_1", output: "ok" },
      ],
    });

    const parts = decoded.request.messages.flatMap((message) => message.parts);
    expect(parts.find((part) => part.type === "tool_call")).toMatchObject({ name: "billing.search" });
    expect(parts.find((part) => part.type === "tool_result")).toMatchObject({ name: "billing.search" });
  });

  it("validates text.verbosity", () => {
    const error = decodeError({ ...baseBody, text: { verbosity: "loud" } });
    expect(error.message).toBe("Invalid value: 'loud'. Supported values are: 'low', 'medium', and 'high'.");
    expect(error.param).toBe("text.verbosity");
    for (const verbosity of ["low", "medium", "high"]) {
      expect(() => decodedOf({ ...baseBody, text: { verbosity } })).not.toThrow();
    }
  });

  it("marks a refusal item incomplete when the reply finishes with length", () => {
    const { ctx, decoded } = decodedOf();
    const body = encode(decoded, ctx, [{ type: "refusal", text: "no" }], "length");
    expect(body.status).toBe("incomplete");
    expect(body.output[0]).toMatchObject({ type: "message", status: "incomplete" });
  });
});

describe("responsesCodec.streamFrames", () => {
  it("orders text reply events and ends with response.completed", () => {
    const { types, numbers } = streamOf([{ type: "text", text: "Hello brave world" }]);

    expect(types).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
      "response.output_text.delta",
      "response.output_text.delta",
      "response.output_text.done",
      "response.content_part.done",
      "response.output_item.done",
      "response.completed",
    ]);
    expect(numbers).toEqual(numbers.map((_value, index) => numbers[0] + index));
    expect(types.at(-1)).toBe("response.completed");
  });

  it("orders tool call reply events and ends with response.completed", () => {
    const { types, numbers } = streamOf(
      [{ type: "tool_call", id: "call_a", name: "lookup", arguments: '{"city":"Paris"}' }],
      "tool_calls",
    );

    expect(types).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.completed",
    ]);
    expect(numbers).toEqual(numbers.map((_value, index) => numbers[0] + index));
    expect(types.at(-1)).toBe("response.completed");
  });

  it("orders reasoning before text events and ends with response.completed", () => {
    const { types, numbers } = streamOf([
      { type: "reasoning", text: "thinking hard" },
      { type: "text", text: "Answer" },
    ]);

    expect(types).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.reasoning_summary_part.added",
      "response.reasoning_summary_text.delta",
      "response.reasoning_summary_text.delta",
      "response.reasoning_summary_text.done",
      "response.reasoning_summary_part.done",
      "response.output_item.done",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
      "response.output_text.done",
      "response.content_part.done",
      "response.output_item.done",
      "response.completed",
    ]);
    expect(numbers).toEqual(numbers.map((_value, index) => numbers[0] + index));
    expect(types.at(-1)).toBe("response.completed");
  });

  it("counts only text and tool argument deltas toward a stream fault", () => {
    const { frames } = streamOf([
      { type: "reasoning", text: "thinking hard about it" },
      { type: "text", text: "Answer" },
      { type: "tool_call", id: "call_a", name: "lookup", arguments: '{"city":"Paris"}' },
    ]);
    const counted = frames
      .filter((frame) => frame.content !== undefined)
      .map((frame) => (frame.data as { type: string }).type);

    expect(new Set(counted)).toEqual(new Set(["response.output_text.delta", "response.function_call_arguments.delta"]));
  });

  it("never splits streamed tool arguments inside a JSON string", () => {
    const args = '{"city":"San Francisco, California"}';
    const { frames } = streamOf([{ type: "tool_call", id: "call_a", name: "lookup", arguments: args }], "tool_calls");
    const deltas = frames
      .map((frame) => frame.data as { type: string; delta?: string })
      .filter((data) => data.type === "response.function_call_arguments.delta")
      .map((data) => data.delta ?? "");

    expect(deltas.join("")).toBe(args);
    expect(deltas.some((delta) => delta.includes('"San Francisco, California"'))).toBe(true);
  });
});

describe("responsesCodec response shape", () => {
  it("returns every field the Responses API documents, at its defaults", () => {
    const { ctx, decoded } = decodedOf(baseBody);
    const body = encode(decoded, ctx, [{ type: "text", text: "hi" }]);

    expect(body).toMatchObject({
      background: false,
      image: { context_compression: "disabled" },
      input_transformations: [],
      max_tool_calls: null,
      moderation: null,
      prompt_cache_key: null,
      prompt_cache_retention: "24h",
      safety_identifier: null,
      service_tier: "default",
      store: true,
      top_logprobs: 0,
      user: null,
      output: [expect.objectContaining({ type: "message", phase: "final_answer" })],
    });
    expect(body.reasoning).toEqual({ context: "current_turn", effort: null, mode: "standard", summary: null });
    expect(body.text).toEqual({ format: { type: "text" }, verbosity: "medium" });
    expect(body.tool_usage).toEqual({
      image_gen: {
        input_tokens: 0,
        input_tokens_details: { image_tokens: 0, text_tokens: 0 },
        output_tokens: 0,
        output_tokens_details: { image_tokens: 0, text_tokens: 0 },
        total_tokens: 0,
      },
      web_search: { num_requests: 0 },
    });
    expect(body.usage?.input_tokens_details).toEqual({
      cached_tokens: 0,
      cache_write_tokens: 0,
      cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 0 },
    });
    expect(body.completed_at).toEqual(expect.any(Number));
    expect(body).not.toHaveProperty("billing");
    expect(body).not.toHaveProperty("frequency_penalty");
    expect(body).not.toHaveProperty("presence_penalty");
  });

  it("opens a stream in progress and completes with the same field set", () => {
    const events = streamOf([{ type: "text", text: "Hello there" }]).frames.map(
      (frame) => frame.data as Record<string, unknown>,
    );
    const responseOf = (type: string) =>
      events.find((event) => event.type === type)?.response as Record<string, unknown>;
    const created = responseOf("response.created");
    const inProgress = responseOf("response.in_progress");
    const completed = responseOf("response.completed");

    for (const response of [created, inProgress]) {
      expect(response).toMatchObject({
        status: "in_progress",
        usage: null,
        completed_at: null,
        service_tier: "auto",
        store: true,
        background: false,
        image: { context_compression: "disabled" },
        input_transformations: [],
        max_tool_calls: null,
        moderation: null,
        prompt_cache_key: null,
        prompt_cache_retention: "24h",
        safety_identifier: null,
        top_logprobs: 0,
        user: null,
        text: { format: { type: "text" }, verbosity: "medium" },
        tool_usage: { image_gen: { total_tokens: 0 }, web_search: { num_requests: 0 } },
      });
    }

    expect(completed).toMatchObject({ status: "completed", service_tier: "default", store: true, user: null });
    expect(completed.usage).toEqual({
      input_tokens: 5,
      input_tokens_details: {
        cached_tokens: 0,
        cache_write_tokens: 0,
        cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 0 },
      },
      output_tokens: 2,
      output_tokens_details: { reasoning_tokens: 1 },
      total_tokens: 7,
    });
    expect(completed.completed_at).toEqual(expect.any(Number));
  });

  it("serves phase on messages and deterministic encrypted reasoning items", () => {
    const { frames } = streamOf([
      { type: "reasoning", text: "Think." },
      { type: "text", text: "Hello" },
    ]);
    const items = frames
      .map((frame) => frame.data as Record<string, unknown>)
      .filter((event) => event.type === "response.output_item.done")
      .map((event) => event.item as Record<string, unknown>);
    const reasoningItem = items.find((item) => item.type === "reasoning");
    const messageItem = items.find((item) => item.type === "message");

    expect(reasoningItem).toMatchObject({ content: [], encrypted_content: expect.any(String) });
    expect(reasoningItem?.encrypted_content).toBe(
      Buffer.from(`emulate:${String(reasoningItem?.id)}`).toString("base64"),
    );
    expect(messageItem).toMatchObject({ type: "message", phase: "final_answer" });

    const again = streamOf([
      { type: "reasoning", text: "Think." },
      { type: "text", text: "Hello" },
    ]);
    expect(again.frames).toEqual(frames);
  });

  it("labels text before a tool call as commentary and trailing text as the final answer", () => {
    const events = [
      { type: "text" as const, text: "Checking." },
      { type: "tool_call" as const, id: "call_1", name: "find", arguments: "{}" },
      { type: "text" as const, text: "Done." },
    ];
    const { ctx, decoded } = decodedOf(baseBody);
    const body = encode(decoded, ctx, events);
    expect(body.output.filter((item) => item.type === "message").map((item) => item.phase)).toEqual([
      "commentary",
      "final_answer",
    ]);

    const streamed = streamOf(events)
      .frames.map((frame) => frame.data as Record<string, unknown>)
      .filter((event) => event.type === "response.output_item.done")
      .map((event) => event.item as Record<string, unknown>)
      .filter((item) => item.type === "message");
    expect(streamed.map((item) => item.phase)).toEqual(["commentary", "final_answer"]);
  });

  it("sizes the pad so a delta and its pad fill a 16-code-unit boundary", () => {
    const cases = [
      { text: "Hi", codePoints: 2 },
      { text: "b".repeat(16), codePoints: 16 },
      { text: "a".repeat(24), codePoints: 24 },
      { text: "🙂".repeat(9), codePoints: 9 },
    ];

    for (const entry of cases) {
      const deltas = streamOf([{ type: "text", text: entry.text }])
        .frames.map((frame) => frame.data as { type: string; delta?: string; obfuscation?: string })
        .filter((event) => event.type === "response.output_text.delta");

      expect(deltas).toHaveLength(1);
      const [delta] = deltas;
      expect(delta.delta).toBe(entry.text);
      expect(delta.delta?.length).toBe(entry.text.length);
      expect([...entry.text]).toHaveLength(entry.codePoints);
      expect(delta.obfuscation).toMatch(/^[A-Za-z0-9]+$/);
      expect(delta.obfuscation).toHaveLength(16 - (entry.text.length % 16));
      expect((entry.text.length + (delta.obfuscation?.length ?? 0)) % 16).toBe(0);
    }
  });

  it("pads deltas deterministically and omits the pad on request", () => {
    const first = streamOf([{ type: "text", text: "Hello there" }]);
    const second = streamOf([{ type: "text", text: "Hello there" }]);
    expect(second.frames).toEqual(first.frames);

    const deltas = first.frames
      .map((frame) => frame.data as { type: string; obfuscation?: string })
      .filter((event) => event.type === "response.output_text.delta");
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.every((event) => typeof event.obfuscation === "string" && event.obfuscation !== "")).toBe(true);
    expect(new Set(deltas.map((event) => event.obfuscation)).size).toBe(deltas.length);

    const toolDeltas = streamOf([{ type: "tool_call", id: "call_1", name: "find", arguments: "{}" }])
      .frames.map((frame) => frame.data as { type: string; obfuscation?: string })
      .filter((event) => event.type === "response.function_call_arguments.delta");
    expect(toolDeltas.length).toBeGreaterThan(0);
    expect(toolDeltas.every((event) => typeof event.obfuscation === "string" && event.obfuscation !== "")).toBe(true);

    const ctx = makeContext();
    const optedOut = responsesCodec.decode(
      { ...baseBody, stream: true, stream_options: { include_obfuscation: false } },
      ctx,
    );
    const plain = responsesCodec
      .streamFrames(reply([{ type: "text", text: "Hello there" }]), optedOut, ctx)
      .map((frame) => frame.data as Record<string, unknown>)
      .filter((event) => event.type === "response.output_text.delta");
    expect(plain.length).toBeGreaterThan(0);
    expect(plain.some((event) => "obfuscation" in event)).toBe(false);
  });

  it("keeps the reasoning the request set and fills the model's context default", () => {
    const explicit = decodedOf({
      ...baseBody,
      reasoning: { context: "all_turns", effort: "high", mode: "pro", summary: "auto" },
    });
    expect(encode(explicit.decoded, explicit.ctx, [{ type: "text", text: "hi" }]).reasoning).toEqual({
      context: "all_turns",
      effort: "high",
      mode: "pro",
      summary: "auto",
    });

    const auto = decodedOf({ ...baseBody, reasoning: { context: "auto" } });
    expect(encode(auto.decoded, auto.ctx, [{ type: "text", text: "hi" }]).reasoning?.context).toBe("current_turn");

    for (const model of ["gpt-5.6-luna", "gpt-6-luna"]) {
      const modern = decodedOf({ model, input: "Hi" });
      expect(encode(modern.decoded, modern.ctx, [{ type: "text", text: "hi" }]).reasoning?.context).toBe("all_turns");
    }

    for (const model of ["gpt-4o", "gpt-5.4-nano"]) {
      const older = decodedOf({ model, input: "Hi" });
      expect(encode(older.decoded, older.ctx, [{ type: "text", text: "hi" }]).reasoning?.context).toBe("current_turn");
    }
  });

  it("stores the same object that the reply returns", async () => {
    const ctx = makeContext();
    const stored = storeBody(ctx, baseBody, [{ type: "text", text: "hi" }]);
    expect(stored).toMatchObject({ background: false, store: true, service_tier: "default", user: null });

    const fetched = await getStoredResponse({ store: ctx.store, state: ctx.state }, stored.id).json();
    expect(fetched).toEqual(JSON.parse(JSON.stringify(stored)));
  });
});

function storeBody(ctx: CodecContext, body: Record<string, unknown>, events: ReplyEvent[]): ResponseBody {
  const decoded = responsesCodec.decode(body, ctx);
  const turnReply = reply(events, "tool_calls");
  const encoded = responsesCodec.encodeJson(turnReply, decoded, ctx) as ResponseBody & {
    output: { type: string; id: string }[];
  };
  responsesCodec.afterReply?.(turnReply, decoded, ctx);
  return encoded;
}

describe("responsesCodec stored responses", () => {
  it("replays the previous turn when previous_response_id is set", () => {
    const ctx = makeContext();
    const id = storeTurn(ctx, "First question");

    const decoded = responsesCodec.decode({ model: "gpt-x", input: "Second question", previous_response_id: id }, ctx);

    expect(messageTexts(decoded)).toEqual(["First question", "answer First question", "Second question"]);
    expect(decoded.request.references).toEqual([{ id, kind: "previous_response", resolved: true }]);
    expect(decoded.request.warnings).toEqual([]);
  });

  it("shares replayed message objects between requests", () => {
    const ctx = makeContext();
    const id = storeTurn(ctx, "First question");

    const first = responsesCodec.decode({ model: "gpt-x", input: "a", previous_response_id: id }, ctx);
    const second = responsesCodec.decode({ model: "gpt-x", input: "b", previous_response_id: id }, ctx);

    expect(second.request.messages[0]).toBe(first.request.messages[0]);
    expect(second.request.messages[1]).toBe(first.request.messages[1]);
  });

  it("keeps the whole conversation after the oldest stored responses are evicted", () => {
    const ctx = makeContext();
    let last = "";
    for (let index = 0; index <= STORED_RESPONSE_LIMIT; index += 1) {
      last = storeTurn(ctx, `turn ${index}`, index === 0 ? undefined : last);
    }

    expect(ctx.state.responses.size).toBe(STORED_RESPONSE_LIMIT);
    expect(ctx.state.responses.has("resp_1")).toBe(false);

    const decoded = responsesCodec.decode({ model: "gpt-x", input: "final", previous_response_id: last }, ctx);
    const texts = messageTexts(decoded);

    expect(texts).toHaveLength(STORED_RESPONSE_LIMIT * 2 + 3);
    expect(texts.slice(0, 4)).toEqual(["turn 0", "answer turn 0", "turn 1", "answer turn 1"]);
    expect(texts.at(-1)).toBe("final");
    expect(decoded.request.references).toEqual([{ id: last, kind: "previous_response", resolved: true }]);
    expect(decoded.request.warnings).toEqual([]);
  }, 60_000);

  it("still rejects an unanswered function call after an earlier unknown item_reference", () => {
    const ctx = makeContext();
    const first = storeBody(ctx, { model: "gpt-x", input: [{ type: "item_reference", id: "fc_missing" }] }, [
      { type: "text", text: "ok" },
    ]);
    const call = storeBody(ctx, { model: "gpt-x", input: "go", previous_response_id: first.id }, [
      { type: "tool_call", id: "call_a", name: "lookup", arguments: "{}" },
    ]);

    expect(() => responsesCodec.decode({ model: "gpt-x", input: "next", previous_response_id: call.id }, ctx)).toThrow(
      AiRequestError,
    );
  });

  it("rejects unpaired tool items after an unknown item_reference", () => {
    const missing = { type: "item_reference", id: "fc_missing" };

    const orphanOutput = decodeError({
      model: "gpt-x",
      input: [missing, { type: "function_call_output", call_id: "call_gone", output: "x" }],
    });
    expect(orphanOutput.message).toBe('No function call found for tool output "call_gone".');
    expect(orphanOutput.param).toBe("input");

    const unanswered = decodeError({
      model: "gpt-x",
      input: [missing, { type: "function_call", call_id: "call_a", name: "lookup", arguments: "{}" }],
    });
    expect(unanswered.message).toBe("No tool output found for function call call_a.");
  });

  it("keeps an unknown item_reference as a dropped reference with a warning", () => {
    const { decoded } = decodedOf({
      model: "gpt-x",
      input: [
        { type: "item_reference", id: "fc_missing" },
        { role: "user", content: "hi" },
      ],
    });

    expect(decoded.request.warnings).toEqual(['Unknown item_reference "fc_missing"; dropping it.']);
    expect(decoded.request.references).toEqual([{ id: "fc_missing", kind: "item", resolved: false }]);
  });

  it("still relaxes tool pairing after an unknown previous_response_id", () => {
    const { decoded } = decodedOf({
      model: "gpt-x",
      previous_response_id: "resp_missing",
      input: [{ type: "function_call_output", call_id: "call_gone", output: "x" }],
    });

    expect(decoded.request.warnings).toContain(
      'Tool result "call_gone" does not match a known call; accepting it because referenced history is missing.',
    );
  });

  it("adds a referenced item once when previous_response_id already replays it", () => {
    const ctx = makeContext();
    const call = storeBody(ctx, { model: "gpt-x", input: "go" }, [
      { type: "tool_call", id: "call_a", name: "lookup", arguments: "{}" },
    ]);
    const itemId = (call as unknown as { output: { id: string }[] }).output[0].id;
    const reference = { type: "item_reference", id: itemId };

    const decoded = responsesCodec.decode(
      {
        model: "gpt-x",
        previous_response_id: call.id,
        input: [reference, reference, { type: "function_call_output", call_id: "call_a", output: "x" }],
      },
      ctx,
    );

    const calls = decoded.request.messages.flatMap((message) =>
      message.parts.filter((part) => part.type === "tool_call"),
    );
    expect(calls).toHaveLength(1);
    expect(decoded.request.references.filter((entry) => entry.kind === "item")).toHaveLength(2);
  });

  it("keeps a removed response's item resolvable through the child that folded it", () => {
    const ctx = makeContext();
    const first = storeBody(ctx, { model: "gpt-x", input: "first" }, [{ type: "text", text: "one" }]);
    const itemId = (first as unknown as { output: { id: string }[] }).output[0].id;
    const second = storeBody(ctx, { model: "gpt-x", input: "second", previous_response_id: first.id }, [
      { type: "text", text: "two" },
    ]);
    deleteStoredResponse(ctx, first.id);

    const decoded = responsesCodec.decode(
      { model: "gpt-x", previous_response_id: second.id, input: [{ type: "item_reference", id: itemId }, "third"] },
      ctx,
    );

    expect(messageTexts(decoded)).toEqual(["first", "one", "second", "two", "third"]);
    expect(decoded.request.references).toContainEqual({ id: itemId, kind: "item", resolved: true });
    expect(decoded.request.warnings).toEqual([]);
  });

  it("keeps item ids through two folds", () => {
    const ctx = makeContext();
    const first = storeBody(ctx, { model: "gpt-x", input: "first" }, [{ type: "text", text: "one" }]);
    const itemId = (first as unknown as { output: { id: string }[] }).output[0].id;
    const second = storeBody(ctx, { model: "gpt-x", input: "second", previous_response_id: first.id }, [
      { type: "text", text: "two" },
    ]);
    const third = storeBody(ctx, { model: "gpt-x", input: "third", previous_response_id: second.id }, [
      { type: "text", text: "four" },
    ]);
    deleteStoredResponse(ctx, first.id);
    deleteStoredResponse(ctx, second.id);

    const decoded = responsesCodec.decode(
      { model: "gpt-x", previous_response_id: third.id, input: [{ type: "item_reference", id: itemId }] },
      ctx,
    );

    expect(messageTexts(decoded)).toEqual(["first", "one", "second", "two", "third", "four"]);
    expect(decoded.request.references).toContainEqual({ id: itemId, kind: "item", resolved: true });
    expect(decoded.request.warnings).toEqual([]);
  });

  it("resolves an item from an unrelated stored response only until that response is deleted", () => {
    const ctx = makeContext();
    const first = storeBody(ctx, { model: "gpt-x", input: "first" }, [{ type: "text", text: "one" }]);
    const itemId = (first as unknown as { output: { id: string }[] }).output[0].id;
    const request = { model: "gpt-x", input: [{ type: "item_reference", id: itemId }, "third"] };

    const stored = responsesCodec.decode(request, ctx);
    expect(messageTexts(stored)).toEqual(["one", "third"]);
    expect(stored.request.references).toEqual([{ id: itemId, kind: "item", resolved: true }]);

    deleteStoredResponse(ctx, first.id);
    const deleted = responsesCodec.decode(request, ctx);
    expect(messageTexts(deleted)).toEqual(["third"]);
    expect(deleted.request.references).toEqual([{ id: itemId, kind: "item", resolved: false }]);
    expect(deleted.request.warnings).toEqual([`Unknown item_reference "${itemId}"; dropping it.`]);
  });
});

describe("responsesCodec Codex tool types", () => {
  const parameters = {
    type: "object",
    properties: { cmd: { type: "string" } },
    required: ["cmd"],
    additionalProperties: false,
  };
  const codexTools = [
    { type: "function", name: "exec_command", description: "Runs a command.", parameters, strict: false },
    {
      type: "custom",
      name: "apply_patch",
      description: "Edit files. This is a FREEFORM tool, so do not wrap the patch in JSON.",
      format: { type: "grammar", syntax: "lark", definition: "start: end" },
    },
    { type: "web_search", external_web_access: false, search_content_types: ["text", "image"] },
    { type: "tool_search", execution: "client", description: "Searches deferred tools." },
  ];

  it("declares function and custom tools as scriptable, and echoes every declared tool", () => {
    const { ctx, decoded } = decodedOf({ model: "gpt-5.5", input: "fix it", tools: codexTools });

    expect(decoded.request.tools).toEqual([
      { name: "exec_command", description: "Runs a command.", parameters },
      {
        name: "apply_patch",
        description: "Edit files. This is a FREEFORM tool, so do not wrap the patch in JSON.",
        parameters: {
          type: "object",
          properties: { input: { type: "string", description: "The tool input as plain text." } },
          required: ["input"],
          additionalProperties: false,
        },
      },
    ]);

    const body = encode(decoded, ctx, [{ type: "text", text: "hi" }]) as ResponseBody & { tools: unknown };
    expect(body.tools).toEqual(codexTools);
  });

  it("sends a custom tool call as the call item with its input text", () => {
    const { ctx, decoded } = decodedOf({ model: "gpt-5.5", input: "fix it", tools: codexTools });
    const patch = "*** Begin Patch\n*** End Patch";

    const frames = responsesCodec.streamFrames(
      reply(
        [{ type: "tool_call", id: "call_patch", name: "apply_patch", arguments: JSON.stringify({ input: patch }) }],
        "tool_calls",
      ),
      decoded,
      ctx,
    );

    const types = eventTypes(frames);
    expect(types[0]).toBe("response.created");
    expect(types[1]).toBe("response.in_progress");
    expect(types[2]).toBe("response.output_item.added");
    expect(types.at(-1)).toBe("response.completed");
    const inputEvents = types.filter((type) => type?.startsWith("response.custom_tool_call_input."));
    expect(inputEvents.at(0)).toBe("response.custom_tool_call_input.delta");
    expect(inputEvents.at(-1)).toBe("response.custom_tool_call_input.done");
    expect(inputEvents.filter((type) => type === "response.custom_tool_call_input.done")).toHaveLength(1);

    const deltas = frames.filter((frame) => frame.event === "response.custom_tool_call_input.delta");
    expect(deltas.map((frame) => (frame.data as { delta: string }).delta).join("")).toBe(patch);
    expect(deltas.map((frame) => frame.content).join("")).toBe(patch);

    const done = frames.find((frame) => frame.event === "response.custom_tool_call_input.done");
    const item = (
      frames.find((frame) => frame.event === "response.output_item.done")?.data as {
        item: Record<string, unknown>;
      }
    ).item;
    expect(done?.data).toMatchObject({ item_id: item.id, output_index: 0, input: patch });
    expect(item).toEqual({
      id: expect.stringMatching(/^ctc_/) as unknown as string,
      type: "custom_tool_call",
      status: "completed",
      call_id: "call_patch",
      name: "apply_patch",
      input: patch,
    });
  });

  it("keeps a custom tool call's argument text when the reply wrote something else", () => {
    const { ctx, decoded } = decodedOf({ model: "gpt-5.5", input: "fix it", tools: codexTools });
    const body = encode(
      decoded,
      ctx,
      [{ type: "tool_call", id: "call_patch", name: "apply_patch", arguments: '{"patch":"x"}' }],
      "tool_calls",
    ) as ResponseBody & { output: Array<Record<string, unknown>> };

    expect(body.output[0]).toMatchObject({ type: "custom_tool_call", input: '{"patch":"x"}' });
  });

  it("reads a replayed custom tool call and its output", () => {
    const { decoded } = decodedOf({
      model: "gpt-5.5",
      input: [
        { type: "custom_tool_call", call_id: "call_patch", name: "apply_patch", input: "*** Begin Patch" },
        { type: "custom_tool_call_output", call_id: "call_patch", output: "Done." },
      ],
      tools: codexTools,
    });

    expect(decoded.request.messages).toEqual([
      {
        role: "assistant",
        parts: [{ type: "tool_call", id: "call_patch", name: "apply_patch", arguments: '{"input":"*** Begin Patch"}' }],
      },
      { role: "tool", parts: [{ type: "tool_result", id: "call_patch", name: "apply_patch", output: "Done." }] },
    ]);
    expect(decoded.request.warnings).toEqual([]);
  });

  it("declares the tools an additional_tools item carries", () => {
    const lookup = { type: "function", name: "lookup", description: "Look up a record.", parameters };
    const patchTool = { type: "custom", name: "apply_patch", description: "Edit files." };
    const { ctx, decoded } = decodedOf({
      model: "gpt-5.5",
      input: [
        { type: "additional_tools", role: "user", tools: [lookup, patchTool] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "fix it" }] },
      ],
    });

    expect(decoded.request.tools).toEqual([
      { name: "lookup", description: "Look up a record.", parameters },
      {
        name: "apply_patch",
        description: "Edit files.",
        parameters: {
          type: "object",
          properties: { input: { type: "string", description: "The tool input as plain text." } },
          required: ["input"],
          additionalProperties: false,
        },
      },
    ]);
    expect(messageTexts(decoded)).toEqual(["fix it"]);

    const body = encode(
      decoded,
      ctx,
      [
        { type: "tool_call", id: "call_lookup", name: "lookup", arguments: '{"cmd":"ls"}' },
        { type: "tool_call", id: "call_patch", name: "apply_patch", arguments: '{"input":"*** Begin Patch"}' },
      ],
      "tool_calls",
    ) as ResponseBody & { tools: unknown; output: Array<Record<string, unknown>> };

    expect(body.tools).toEqual([]);
    expect(body.output[0]).toMatchObject({ type: "function_call", name: "lookup", arguments: '{"cmd":"ls"}' });
    expect(body.output[1]).toMatchObject({ type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch" });
  });

  it("keeps a declared tool ahead of an additional_tools repeat of it", () => {
    const { decoded } = decodedOf({
      model: "gpt-5.5",
      input: [{ type: "additional_tools", role: "user", tools: [{ type: "function", name: "lookup", parameters }] }],
      tools: [{ type: "function", name: "lookup", description: "Declared first.", parameters }],
    });

    expect(decoded.request.tools).toEqual([{ name: "lookup", description: "Declared first.", parameters }]);
  });

  it("resolves a custom tool choice to the tool it names", () => {
    const { decoded } = decodedOf({
      model: "gpt-5.5",
      input: "fix it",
      tool_choice: { type: "custom", name: "apply_patch" },
      tools: codexTools,
    });

    expect(decoded.request.toolChoice).toEqual({ name: "apply_patch" });
    expect(currentTurn(decoded.request).forcedTool?.name).toBe("apply_patch");
  });

  it("declares a namespace's custom member and calls it under the namespace", () => {
    const namespace = {
      type: "namespace",
      name: "functions",
      description: "",
      tools: [
        { type: "custom", name: "exec", description: "Run JavaScript code to orchestrate tool calls." },
        { type: "function", name: "wait", description: "Wait for a command.", parameters },
      ],
    };
    const { ctx, decoded } = decodedOf({
      model: "gpt-6.3-astra",
      input: [{ type: "additional_tools", role: "developer", tools: [namespace] }, "run it"],
    });

    expect(decoded.request.tools.map((tool) => tool.name)).toEqual(["exec", "wait"]);

    const body = encode(
      decoded,
      ctx,
      [
        {
          type: "tool_call",
          id: "call_exec",
          name: "exec",
          arguments: JSON.stringify({ input: "await tools.wait({})" }),
        },
      ],
      "tool_calls",
    ) as ResponseBody & { output: Array<Record<string, unknown>> };

    expect(body.output[0]).toMatchObject({
      type: "custom_tool_call",
      name: "exec",
      namespace: "functions",
      call_id: "call_exec",
      input: "await tools.wait({})",
    });
  });

  it("rejects an additional_tools item whose tools field is not an array", () => {
    const error = decodeError({
      model: "gpt-5.5",
      input: [{ type: "additional_tools", role: "user", tools: "lookup" }],
    });
    expect(error.param).toBe("input[0].tools");
  });
});
