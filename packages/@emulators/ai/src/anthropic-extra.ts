import type { AppEnv, Context, Store } from "@emulators/core";
import { CREATED_AT } from "./codec.js";
import type { CodecContext, Decoded } from "./codec.js";
import { decodeMessages, messagesCodec } from "./codecs/anthropic-messages.js";
import { estimateUsage, strictMissFailure } from "./defaults.js";
import { decide } from "./engine.js";
import { AiRequestError } from "./errors.js";
import { takeCountingError } from "./rules.js";
import {
  beginRequest,
  isCurrentGeneration,
  nextId,
  recordCall,
  takeCallSeq,
  type AiState,
  type CallStamp,
} from "./state.js";
import type { AIRequest, CallRecord, HttpFailure, Json, Reply } from "./types.js";

/** How many message batches one instance keeps. The oldest are dropped first. */
const BATCH_LIMIT = 1000;

/** The most result bytes one instance keeps across stored batches, and the most its in-flight batches may hold. */
const BATCH_RESULT_BYTES_LIMIT = 64 * 1024 * 1024;

/** Anthropic's create limit. A larger body is rejected before any request is answered. */
const MAX_BATCH_REQUESTS = 100_000;

/**
 * Wall-clock budget for answering one batch create call. A batch runs inline before the create
 * response is sent, so this caps how long one request can occupy the event loop. Items left when
 * the budget runs out are recorded as errored instead of evaluated.
 */
const BATCH_BUDGET_MS = 5_000;

/** How many batch items are answered between yields back to the event loop. */
const BATCH_CHUNK_SIZE = 25;

/** An item that takes at least this long is followed by a yield, so a slow schema cannot starve the loop. */
const BATCH_SLOW_ITEM_MS = 50;

const CUSTOM_ID = /^[a-zA-Z0-9_-]{1,64}$/;

const DAY_SECONDS = 24 * 60 * 60;

/** One finished Message Batch. Processing ends before the create response is sent. */
export interface StoredMessageBatch {
  id: string;
  createdAt: string;
  expiresAt: string;
  endedAt: string;
  counts: {
    processing: number;
    succeeded: number;
    errored: number;
    canceled: number;
    expired: number;
  };
  resultsUrl: string;
  lines: string[];
  resultBytes?: number;
}

export type AnthropicExtra =
  | { kind: "count" }
  | { kind: "batch-create" }
  | { kind: "batch-retrieve"; id: string }
  | { kind: "batch-results"; id: string };

/** Selects count_tokens and Message Batches from the end of the path, the same way other AI routes do. */
export function anthropicExtraRoute(method: string, path: string): AnthropicExtra | undefined {
  if (method === "POST" && hasSuffix(path, "/messages/count_tokens")) return { kind: "count" };
  if (method === "POST" && hasSuffix(path, "/messages/batches")) return { kind: "batch-create" };
  const results = /\/messages\/batches\/([^/]+)\/results$/.exec(path);
  if (method === "GET" && results?.[1]) return { kind: "batch-results", id: results[1] };
  const item = /\/messages\/batches\/([^/]+)$/.exec(path);
  if (method === "GET" && item?.[1]) return { kind: "batch-retrieve", id: item[1] };
  return undefined;
}

/** Answers count_tokens, batch create, retrieve, and results. Other Anthropic paths stay unsupported. */
export async function handleAnthropicExtra(
  c: Context<AppEnv>,
  store: Store,
  state: AiState,
  route: AnthropicExtra,
  path: string,
  origin: string,
): Promise<Response> {
  if (route.kind === "batch-retrieve") return retrieveBatch(state, route.id);
  if (route.kind === "batch-results") return batchResults(state, route.id);
  const scope = beginRequest(state, c.req.raw.signal);
  const stamp: CallStamp = { generation: scope.generation, callsGeneration: scope.callsGeneration };
  try {
    if (route.kind === "count") return await countTokens(c, state, path, stamp);
    return await createBatch(c, store, state, path, origin, stamp, scope.signal);
  } finally {
    scope.dispose();
  }
}

async function countTokens(c: Context<AppEnv>, state: AiState, path: string, stamp: CallStamp): Promise<Response> {
  let body: unknown;
  try {
    body = await readJson(c);
  } catch (error) {
    return recordedFailure(state, path, body, error, stamp);
  }
  if (!isCurrentGeneration(state, stamp)) throw staleStateError();

  let decoded;
  try {
    decoded = decodeMessages(body, { requireMaxTokens: false });
  } catch (error) {
    return recordedFailure(state, path, body, error, stamp);
  }
  decoded.request.stream = false;
  rememberModel(state, decoded.request.model);

  const injected = takeCountingError(state.config, state.budgets, state.variantHits, decoded.request);
  const call = openCall(state, path, decoded.request);
  if (injected.kind === "error") {
    call.matched = injected.matched;
    call.status = injected.failure.status;
    recordCall(state, call, stamp);
    return errorResponse(injected.failure, call.seq);
  }
  if (injected.kind === "none" && state.config.strict) {
    const failure = strictMissFailure(
      decoded.request,
      injected.exhausted,
      state.config.rules.map((rule) => rule.id),
    );
    call.status = failure.status;
    recordCall(state, call, stamp);
    return errorResponse(failure, call.seq);
  }

  const input = estimateUsage(decoded.request, []).input;
  call.reply = { finish: "stop", summary: `${input} input tokens` };
  recordCall(state, call, stamp);
  return jsonResponse({ input_tokens: input }, 200, call.seq);
}

async function createBatch(
  c: Context<AppEnv>,
  store: Store,
  state: AiState,
  path: string,
  origin: string,
  stamp: CallStamp,
  signal: AbortSignal,
): Promise<Response> {
  let body: unknown;
  try {
    body = await readJson(c);
  } catch (error) {
    return recordedFailure(state, path, body, error, stamp);
  }
  if (!isCurrentGeneration(state, stamp)) throw staleStateError();

  let prepared: PreparedRequest[];
  try {
    prepared = prepareBatch(body);
  } catch (error) {
    return recordedFailure(state, path, body, error, stamp);
  }

  const results = openBatchResultLines(state);
  try {
    return await answerBatch(store, state, path, origin, stamp, signal, prepared, results);
  } catch (error) {
    if (error instanceof AiRequestError && error.status === 413 && error.code === "request_too_large") {
      return recordedFailure(state, path, body, error, stamp);
    }
    throw error;
  } finally {
    results.release();
  }
}

async function answerBatch(
  store: Store,
  state: AiState,
  path: string,
  origin: string,
  stamp: CallStamp,
  signal: AbortSignal,
  prepared: PreparedRequest[],
  results: BatchResultLines,
): Promise<Response> {
  const ctx = context(store, state, path, origin);
  const id = ctx.makeId("msgbatch");
  let succeeded = 0;
  let errored = 0;
  const deadline = performance.now() + BATCH_BUDGET_MS;
  let stopped: HttpFailure | undefined;
  for (let index = 0; index < prepared.length; ) {
    if (!isCurrentGeneration(state, stamp)) throw staleStateError();
    if (stopped === undefined) {
      if (signal.aborted) stopped = abortedFailure();
      else if (performance.now() >= deadline) stopped = budgetFailure();
    }
    if (stopped !== undefined) {
      const failure = stopped;
      const end = Math.min(prepared.length, index + BATCH_CHUNK_SIZE);
      for (; index < end; index += 1) {
        const item = prepared[index] as PreparedRequest;
        errored += 1;
        const result = failedBatchItem(state, path, item, failure, stamp);
        results.push(JSON.stringify({ custom_id: item.customId, result }));
      }
      if (index < prepared.length) await yieldToEventLoop();
      continue;
    }
    const item = prepared[index] as PreparedRequest;
    const startedAt = performance.now();
    const outcome = await answerBatchItem(store, state, path, item, ctx, stamp);
    if (outcome.kind === "succeeded") succeeded += 1;
    else errored += 1;
    results.push(JSON.stringify({ custom_id: item.customId, result: outcome.result }));
    index += 1;
    const slow = performance.now() - startedAt >= BATCH_SLOW_ITEM_MS;
    if (index < prepared.length && (slow || index % BATCH_CHUNK_SIZE === 0)) {
      await yieldToEventLoop();
    }
  }

  // The loop checks the generation before it answers each item, but its yields are where a reset can run, and a
  // reset clears batches and rewinds ids. Reconfirm before this batch takes a slot in state and a response id, so a
  // reset during the final chunk cannot leave it in fresh state under an id a newer batch already owns.
  if (!isCurrentGeneration(state, stamp)) throw staleStateError();

  const createdAt = iso(CREATED_AT);
  const batch: StoredMessageBatch = {
    id,
    createdAt,
    expiresAt: iso(CREATED_AT + DAY_SECONDS),
    endedAt: createdAt,
    counts: { processing: 0, succeeded, errored, canceled: 0, expired: 0 },
    resultsUrl: `${origin}${path}/${id}/results`,
    lines: results.lines,
    resultBytes: results.bytes,
  };
  state.batches.set(id, batch);
  trimStoredBatches(state.batches);
  return jsonResponse(wireBatch(batch), 200, takeCallSeq(state));
}

/** One batch item: either a decoded request or the client error its params failed validation with. */
type PreparedRequest = { customId: string; request: AIRequest } & (
  | { decoded: Decoded; failure?: undefined }
  | { decoded?: undefined; failure: HttpFailure }
);

function prepareBatch(body: unknown): PreparedRequest[] {
  if (!isRecord(body)) throw new AiRequestError("Expected a JSON object body.");
  const raw = body.requests;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new AiRequestError("Expected a non-empty array of requests.", "requests");
  }
  if (raw.length > MAX_BATCH_REQUESTS) {
    throw new AiRequestError(`Expected at most ${MAX_BATCH_REQUESTS} requests.`, "requests");
  }
  const seen = new Set<string>();
  return raw.map((item, index) => {
    const itemPath = `requests.${index}`;
    if (!isRecord(item)) throw new AiRequestError("Expected a request object.", itemPath);
    const customId = item.custom_id;
    if (typeof customId !== "string" || !CUSTOM_ID.test(customId)) {
      throw new AiRequestError(
        "Expected a custom_id of 1 to 64 letters, numbers, underscores, or hyphens.",
        `${itemPath}.custom_id`,
      );
    }
    if (seen.has(customId)) throw new AiRequestError("Expected a unique custom_id.", `${itemPath}.custom_id`);
    seen.add(customId);
    let decoded: Decoded;
    try {
      decoded = decodeMessages(item.params);
    } catch (error) {
      return {
        customId,
        request: placeholderRequest(item.params),
        failure: prefixedFailure(error, `${itemPath}.params`),
      };
    }
    // Anthropic validates each item's params on its own, so an item that asks for streaming is reported as an
    // errored result and its siblings still run instead of failing the whole batch create call.
    if (decoded.request.stream) {
      return {
        customId,
        request: decoded.request,
        failure: prefixedFailure(
          new AiRequestError("Batches do not support streaming.", "stream"),
          `${itemPath}.params`,
        ),
      };
    }
    return { customId, request: decoded.request, decoded };
  });
}

async function answerBatchItem(
  store: Store,
  state: AiState,
  path: string,
  item: PreparedRequest,
  ctx: CodecContext,
  stamp: CallStamp,
): Promise<{ kind: "succeeded" | "errored"; result: unknown }> {
  if (item.failure) return { kind: "errored", result: failedBatchItem(state, path, item, item.failure, stamp) };
  const call = openCall(state, path, item.request);
  rememberModel(state, item.request.model);
  try {
    const outcome = decide(store, item.request);
    call.matched = outcome.matched;
    if (outcome.kind === "error") {
      call.status = outcome.failure.status;
      recordCall(state, call, stamp);
      return {
        kind: "errored",
        result: { type: "errored", error: messagesCodec.errorBody(outcome.failure, `req_${call.seq}`) },
      };
    }
    call.reply = { finish: outcome.reply.finish, summary: `${item.customId}: ${summaryOf(outcome.reply)}` };
    recordCall(state, call, stamp);
    return {
      kind: "succeeded",
      result: { type: "succeeded", message: messagesCodec.encodeJson(outcome.reply, item.decoded, ctx) },
    };
  } catch (error) {
    const failure = error instanceof AiRequestError ? failureOf(error) : internalFailure(error);
    call.status = failure.status;
    recordCall(state, call, stamp);
    return { kind: "errored", result: { type: "errored", error: messagesCodec.errorBody(failure, `req_${call.seq}`) } };
  }
}

/** Records one item the batch stopped before answering as an errored result, so counts and the call log cover it. */
function failedBatchItem(
  state: AiState,
  path: string,
  item: PreparedRequest,
  failure: HttpFailure,
  stamp: CallStamp,
): unknown {
  const call = openCall(state, path, item.request);
  call.status = failure.status;
  recordCall(state, call, stamp);
  return { type: "errored", error: messagesCodec.errorBody(failure, `req_${call.seq}`) };
}

/** One batch's result lines, charged to the instance's in-flight result byte budget as they are kept. */
interface BatchResultLines {
  readonly lines: string[];
  readonly bytes: number;
  push(line: string): void;
  release(): void;
}

/**
 * Collects result lines for one batch, reserving each line's UTF-8 bytes before keeping it.
 * release returns whatever the batch reserved, so every exit path must call it once.
 */
function openBatchResultLines(state: AiState): BatchResultLines {
  const lines: string[] = [];
  let bytes = 0;
  let released = false;
  return {
    lines,
    get bytes() {
      return bytes;
    },
    push(line: string): void {
      const lineBytes = Buffer.byteLength(line, "utf8");
      if (state.batchBytesInFlight + lineBytes > BATCH_RESULT_BYTES_LIMIT) throw batchTooLargeError();
      state.batchBytesInFlight += lineBytes;
      bytes += lineBytes;
      lines.push(line);
    },
    release(): void {
      if (released) return;
      released = true;
      state.batchBytesInFlight -= bytes;
    },
  };
}

function batchTooLargeError(): AiRequestError {
  return new AiRequestError(
    `Batch results being answered exceed the ${BATCH_RESULT_BYTES_LIMIT / (1024 * 1024)} MiB limit. Send a smaller batch, or wait for running batches to finish.`,
    undefined,
    "request_too_large",
    413,
  );
}

/** A stored batch's result bytes, recomputed only for records from snapshots taken before the field existed. */
function storedBatchResultBytes(batch: StoredMessageBatch): number {
  if (typeof batch.resultBytes === "number" && Number.isFinite(batch.resultBytes)) return batch.resultBytes;
  let bytes = 0;
  for (const line of batch.lines) bytes += Buffer.byteLength(line, "utf8");
  return bytes;
}

/** Drops the oldest stored batches until both the count limit and the result byte limit hold. */
function trimStoredBatches(batches: Map<string, StoredMessageBatch>): void {
  let bytes = 0;
  for (const batch of batches.values()) bytes += storedBatchResultBytes(batch);
  while (batches.size > BATCH_LIMIT || bytes > BATCH_RESULT_BYTES_LIMIT) {
    const oldest = batches.keys().next().value;
    if (oldest === undefined) break;
    const batch = batches.get(oldest);
    batches.delete(oldest);
    if (batch !== undefined) bytes -= storedBatchResultBytes(batch);
  }
}

/** Lets the event loop run timers, aborts, and other requests between bounded chunks of batch items. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** The failure recorded for items left when a batch's processing budget ran out. */
function budgetFailure(): HttpFailure {
  return {
    status: 529,
    message: `The batch exceeded its ${BATCH_BUDGET_MS}ms processing budget before this request ran. Send the remaining requests in a smaller batch.`,
  };
}

/** The failure recorded for items left when the client disconnected or the state reset mid-batch. */
function abortedFailure(): HttpFailure {
  return { status: 500, message: "The batch request was aborted before this request ran." };
}

function retrieveBatch(state: AiState, rawId: string): Response {
  const batch = lookup(state, rawId);
  return jsonResponse(wireBatch(batch), 200, takeCallSeq(state));
}

function batchResults(state: AiState, rawId: string): Response {
  const batch = lookup(state, rawId);
  const seq = takeCallSeq(state);
  return new Response(batch.lines.join("\n") + "\n", {
    status: 200,
    headers: {
      "content-type": "application/jsonl; charset=utf-8",
      "request-id": `req_${seq}`,
    },
  });
}

function lookup(state: AiState, rawId: string): StoredMessageBatch {
  const id = batchId(rawId);
  const batch = state.batches.get(id);
  if (!batch) {
    throw new AiRequestError(`Message Batch with id '${id}' not found.`, "message_batch_id", undefined, 404);
  }
  return batch;
}

function wireBatch(batch: StoredMessageBatch): Json {
  return {
    id: batch.id,
    type: "message_batch",
    processing_status: "ended",
    request_counts: batch.counts,
    ended_at: batch.endedAt,
    created_at: batch.createdAt,
    expires_at: batch.expiresAt,
    archived_at: null,
    cancel_initiated_at: null,
    results_url: batch.resultsUrl,
  };
}

function context(store: Store, state: AiState, path: string, origin: string): CodecContext {
  return {
    store,
    state,
    path,
    origin,
    makeId(prefix: string): string {
      return `${prefix}_${nextId(state)}`;
    },
  };
}

function openCall(state: AiState, path: string, request: AIRequest): CallRecord {
  const call: CallRecord = {
    seq: takeCallSeq(state),
    time: new Date().toISOString(),
    format: "anthropic-messages",
    path,
    model: request.model,
    stream: false,
    messages: request.messages,
    tools: request.tools.map((tool) => tool.name),
    toolChoice: request.toolChoice,
    references: request.references,
    store: false,
    matched: null,
    status: 200,
    fault: "none",
    delivery: "completed",
    warnings: request.warnings,
  };
  if (request.output) {
    call.outputSchema = request.output.kind === "json_schema" ? (request.output.name ?? "schema") : "json_object";
  }
  return call;
}

function recordedFailure(state: AiState, path: string, body: unknown, error: unknown, stamp: CallStamp): Response {
  const failure = error instanceof AiRequestError ? failureOf(error) : internalFailure(error);
  const call = openCall(state, path, placeholderRequest(body));
  call.status = failure.status;
  recordCall(state, call, stamp);
  return errorResponse(failure, call.seq);
}

function placeholderRequest(body: unknown): AIRequest {
  const model = isRecord(body) && typeof body.model === "string" ? body.model : "";
  return {
    format: "anthropic-messages",
    model,
    messages: [],
    tools: [],
    toolChoice: "auto",
    parallelToolCalls: true,
    stream: false,
    reasoning: false,
    store: false,
    references: [],
    warnings: [],
  };
}

function errorResponse(failure: HttpFailure, seq: number): Response {
  const headers = new Headers(failure.headers);
  const requestId = headers.get("request-id") ?? `req_${seq}`;
  headers.set("request-id", requestId);
  return Response.json(messagesCodec.errorBody(failure, requestId), { status: failure.status, headers });
}

function jsonResponse(value: unknown, status: number, seq: number): Response {
  return Response.json(value, { status, headers: { "request-id": `req_${seq}` } });
}

function failureOf(error: AiRequestError): HttpFailure {
  return {
    status: error.status,
    message: error.message,
    ...(error.param === undefined ? {} : { param: error.param }),
    ...(error.code === undefined ? {} : { code: error.code }),
  };
}

function internalFailure(error: unknown): HttpFailure {
  console.error("[ai]", error);
  return { status: 500, message: error instanceof Error ? error.message : "Internal Server Error" };
}

function staleStateError(): AiRequestError {
  return new AiRequestError(
    "The emulator state was reset while this request was in progress.",
    undefined,
    "state_reset",
    409,
  );
}

function prefixedFailure(error: unknown, prefix: string): HttpFailure {
  const failure = error instanceof AiRequestError ? failureOf(error) : internalFailure(error);
  return { ...failure, param: failure.param === undefined ? prefix : `${prefix}.${failure.param}` };
}

function summaryOf(reply: Reply): string {
  const text = reply.events
    .map((event) => {
      if (event.type === "text" || event.type === "reasoning" || event.type === "refusal") return event.text;
      if (event.type === "object") return JSON.stringify(event.value);
      return `${event.name}(${event.arguments})`;
    })
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 180 ? `${text.slice(0, 177)}...` : text;
}

function rememberModel(state: AiState, model: string): void {
  state.seenModels.add(model);
  while (state.seenModels.size > 1000) {
    const oldest = state.seenModels.values().next().value;
    if (oldest === undefined) break;
    state.seenModels.delete(oldest);
  }
}

function batchId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new AiRequestError("Malformed message batch id.", "message_batch_id", "invalid_id");
  }
}

function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

function hasSuffix(path: string, suffix: string): boolean {
  return path === suffix || path.endsWith(suffix);
}

async function readJson(c: Context<AppEnv>): Promise<unknown> {
  const text = await c.req.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AiRequestError("Request body must be valid JSON.", undefined, "invalid_json");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
