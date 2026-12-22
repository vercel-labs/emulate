import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { zstdDecompressSync } from "node:zlib";
import type { AppEnv, Context, Hono, Store, WebSocketConnection, WebSocketUpgrade } from "@emulators/core";
import type { Codec, CodecContext, Decoded } from "./codec.js";
import { anthropicExtraRoute, handleAnthropicExtra } from "./anthropic-extra.js";
import { messagesCodec } from "./codecs/anthropic-messages.js";
import { gatewayCodec } from "./codecs/gateway.js";
import { geminiCodec } from "./codecs/gemini.js";
import { chatCodec } from "./codecs/openai-chat.js";
import { deleteStoredResponse, getStoredResponse, responsesCodec } from "./codecs/openai-responses.js";
import { decide, decideMedia } from "./engine.js";
import { elevenLabsRoutes } from "./media/elevenlabs.js";
import { openaiAudioRoutes } from "./media/openai-audio.js";
import { imageRoutes } from "./media/openai-images.js";
import type { MediaBody, MediaResult, MediaRoute, StateRoute, UploadedFile } from "./media/route.js";
import { decisionRoutes } from "./media/decisions.js";
import { chatImageRoutes } from "./media/chat-images.js";
import { gatewayMediaRoutes, gatewayStateRoutes } from "./media/gateway.js";
import { geminiMediaRoutes } from "./media/gemini.js";
import { apiKeyStateRoutes } from "./media/keys.js";
import { videoCreateRoutes, videoStateRoutes } from "./media/videos.js";
import { AiConfigError, AiRequestError, defaultErrorType } from "./errors.js";
import { parseConfig, rulesView, type RuleView } from "./rules.js";
import { renderAiInspector } from "./routes/inspector.js";
import {
  beginRequest,
  clearCalls,
  getAiState,
  getSeedConfig,
  isCurrentGeneration,
  nextId,
  recordCall,
  resetAiState,
  setAiConfig,
  setSeedConfig,
  settleCall,
  takeCallSeq,
  type AiState,
  type CallStamp,
  type RequestScope,
} from "./state.js";
import { delay, frameDelay, sseResponse, type SseFrame, type SseOptions } from "./sse.js";
import type {
  AIRequest,
  AiConfig,
  AiFormat,
  CallRecord,
  Delivery,
  HttpFailure,
  Json,
  Reply,
  Rule,
  StreamFault,
  Timing,
} from "./types.js";

/** The data paths the service answers; the native 404 and startup output name them. */
export const SUPPORTED_DATA_PATHS =
  "POST .../chat/completions, POST .../responses, POST .../messages, POST .../messages/count_tokens, POST .../messages/batches, GET .../messages/batches/{id}, GET .../messages/batches/{id}/results, GET .../models, GET or DELETE .../responses/{id}, POST .../images/generations, POST .../images/edits, POST .../audio/speech, POST .../audio/transcriptions, POST .../audio/translations, POST /v1/text-to-speech/{voice_id}, POST /v1/speech-to-text, POST .../videos, GET .../videos, GET or DELETE .../videos/{id}, GET .../videos/{id}/content, POST .../videos/{id}/remix, POST .../videos/edits, POST .../videos/extensions, POST .../videos/generations, POST .../models/{model}:predictLongRunning, GET .../operations/{id}, GET .../files/{id}:download, POST .../models/{model}:fetchPredictOperation, POST .../decisions, POST .../systemone, POST .../alpha/decisions, POST .../models/{model}:generateContent, POST .../models/{model}:streamGenerateContent, POST .../language-model, POST .../image-model, POST .../speech-model, POST .../transcription-model, POST .../video-model, POST .../video-model/start, POST .../video-model/status, POST .../decision-model, POST .../keys, GET .../key, GET .../keys, GET, PATCH or DELETE .../keys/{hash}";

const MEDIA_ROUTES: readonly MediaRoute[] = [
  ...imageRoutes,
  ...openaiAudioRoutes,
  ...elevenLabsRoutes,
  ...videoCreateRoutes,
  ...decisionRoutes,
  ...geminiMediaRoutes,
  ...gatewayMediaRoutes,
  ...chatImageRoutes,
];

const STATE_ROUTES: readonly StateRoute[] = [...videoStateRoutes, ...gatewayStateRoutes, ...apiKeyStateRoutes];

/** The OpenAI error envelope both V1 formats share. */
export function aiErrorBody(
  status: number,
  message: string,
  param?: string | null,
  code?: string | null,
): { error: { message: string; type: string; param: string | null; code: string | null } } {
  return {
    error: {
      message,
      type: defaultErrorType(status),
      param: param ?? null,
      code: code ?? null,
    },
  };
}

export interface AiRoutesOptions {
  app: Hono<AppEnv>;
  store: Store;
  baseUrl: string;
  baseUrlDerived?: boolean;
}

const CODECS: ReadonlyArray<{ suffix: string; codec: Codec }> = [
  { suffix: "/chat/completions", codec: chatCodec },
  { suffix: "/responses", codec: responsesCodec },
  { suffix: "/messages", codec: messagesCodec },
  { suffix: ":generateContent", codec: geminiCodec },
  { suffix: ":streamGenerateContent", codec: geminiCodec },
  { suffix: "/language-model", codec: gatewayCodec },
];

const MESSAGES_FAMILY = /(?:^|\/)messages(?:\/|$)/;

/** The codec whose error shape a request outside the generation routes gets: the Messages route family, or any request carrying `anthropic-version`. */
function errorCodecOf(path: string, anthropicVersion: string | undefined): Codec | undefined {
  if (path === "/_ai" || path.startsWith("/_ai/")) return undefined;
  return MESSAGES_FAMILY.test(path) || anthropicVersion !== undefined ? messagesCodec : undefined;
}

function internalFailure(error: unknown): HttpFailure {
  const status =
    typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : 500;
  if (status >= 500) console.error("[ai]", error);
  return { status, message: error instanceof Error ? error.message : "Internal Server Error" };
}

/** Renders an error that no call record owns in the codec's shape, taking a new sequence number so the response still carries a request id. */
function unrecordedError(store: Store, codec: Codec, error: unknown): Response {
  const failure = error instanceof AiRequestError ? failureOf(error) : internalFailure(error);
  return errorResponse(codec, failure, takeCallSeq(getAiState(store)));
}

const MAX_SEEN_MODELS = 1000;

/** The largest body a zstd-encoded request may decompress to. */
const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;

const RESPONSE_ID = /(?:^|\/)responses\/([^/]+)$/;

/** Installs the anchored data router and the control routes; control routes are checked first. */
export function registerAiRoutes({ app, store, baseUrl, baseUrlDerived }: AiRoutesOptions): void {
  const configured = baseUrlDerived ? undefined : parseUrl(baseUrl);

  app.use("*", async (c, next) => {
    if (c.req.path.startsWith("/_emulate/")) {
      await next();
      return;
    }
    try {
      return await handleRequest(c, store, configured);
    } catch (error) {
      const codec = errorCodecOf(c.req.path, c.req.header("anthropic-version"));
      if (!codec) throw error;
      return unrecordedError(store, codec, error);
    }
  });
}

/** Replaces the seeded configuration; core replays this on every startup and programmatic reset. */
export function setAiSeed(store: Store, config: AiConfig): void {
  setSeedConfig(store, config);
  resetAiState(store, config);
}

/** Restores the seeded rules, budgets, ids, call record, and stored responses. */
export function resetAiToSeed(store: Store): void {
  resetAiState(store, getSeedConfig(store));
}

async function handleRequest(c: Context<AppEnv>, store: Store, configured: URL | undefined): Promise<Response> {
  const url = new URL(c.req.url);
  const path = url.pathname;
  const requested = c.req.method.toUpperCase();
  const method = requested === "HEAD" ? "GET" : requested;
  const state = getAiState(store);

  const authority = c.req.header("host") ?? url.host;
  const addressed = parseUrl(`${url.protocol}//${authority}`);
  const origin = (configured ?? url).origin;
  const caller = callerOf(c.req.header("origin"), addressed, configured);

  if (caller === "untrusted-host") {
    const refusal = untrustedHostMessage(authority);
    if (errorCodecOf(path, c.req.header("anthropic-version")))
      throw new AiRequestError(refusal, undefined, undefined, 403);
    return c.json(aiErrorBody(403, refusal), 403);
  }

  if (path === "/_ai" || path.startsWith("/_ai/") || (method === "GET" && path === "/")) {
    if (caller !== "direct" && caller !== "same-origin") {
      return c.json(aiErrorBody(403, "Cross-origin requests are not allowed on AI control routes."), 403);
    }
    return handleControl(c, method, path, store, state);
  }

  if (caller === "foreign") {
    const foreign =
      "Requests from other websites are not allowed on AI data routes. Call the emulator from a server, from its own origin, or from a page served on this machine.";
    if (errorCodecOf(path, c.req.header("anthropic-version")))
      throw new AiRequestError(foreign, undefined, undefined, 403);
    return c.json(aiErrorBody(403, foreign), 403);
  }

  const codec = method === "POST" ? CODECS.find(({ suffix }) => hasSuffix(path, suffix))?.codec : undefined;
  const candidates = MEDIA_ROUTES.filter((route) => route.matches(method, path));
  let preread: Promise<MediaBody> | undefined;
  let scope: RequestScope | undefined;
  if (candidates.length > 0) {
    scope = beginRequest(state, c.req.raw.signal);
    const shared = candidates.some((route) => route.accepts !== undefined);
    const body = shared ? readMediaBody(c) : undefined;
    preread = body;
    const settled = body
      ? await body.then(
          (value) => value,
          () => undefined,
        )
      : undefined;
    let accepted: MediaRoute | undefined;
    try {
      accepted = settled && candidates.find((route) => !route.accepts || route.accepts(settled));
    } catch (error) {
      scope.dispose();
      throw error;
    }
    const mediaRoute = accepted || (codec ? undefined : candidates[0]);
    if (mediaRoute) {
      try {
        return await handleMedia(c, store, state, scope, mediaRoute, path, url, origin, body);
      } catch (error) {
        const failure = error instanceof AiRequestError ? failureOf(error) : internalFailure(error);
        return mediaErrorResponse(mediaRoute, failure, takeCallSeq(state));
      }
    }
  }

  if (codec) {
    try {
      return await handleGeneration(
        c,
        store,
        state,
        scope ?? beginRequest(state, c.req.raw.signal),
        codec,
        path,
        preread,
      );
    } catch (error) {
      return unrecordedError(store, codec, error);
    }
  }

  const stateRoute = STATE_ROUTES.find((route) => route.matches(method, path));
  if (stateRoute) {
    const seq = takeCallSeq(state);
    const generation = state.generation;
    try {
      const body = await readMediaBody(c);
      // Reading the body yields, so a reset can replace the job map this handler is about to read and write.
      if (!isCurrentGeneration(state, { generation })) throw staleStateError();
      const result = stateRoute.handle(
        { method, path, body, query: url.searchParams },
        context(store, state, path, origin, c.req.raw.headers),
      );
      const headers = new Headers(result.kind === "text" ? {} : result.headers);
      headers.set("x-request-id", `req_${seq}`);
      if (result.kind === "json") return Response.json(result.value, { status: result.status ?? 200, headers });
      headers.set("Content-Type", result.contentType);
      return new Response(result.kind === "bytes" ? result.data : result.text, { status: 200, headers });
    } catch (error) {
      const failure = error instanceof AiRequestError ? failureOf(error) : internalFailure(error);
      return mediaErrorResponse({ errorBody: stateRoute.errorBody }, failure, seq);
    }
  }

  if (method === "GET" || method === "DELETE") {
    const id = responseId(path);
    if (id !== null) {
      const ctx = context(store, state, path);
      return method === "GET" ? getStoredResponse(ctx, id) : deleteStoredResponse(ctx, id);
    }
    if (method === "GET" && hasSuffix(path, "/models")) return listModels(c, state);
  }

  const extra = anthropicExtraRoute(method, path);
  if (extra) return handleAnthropicExtra(c, store, state, extra, path, origin);

  throw unsupportedPath(path);
}

async function handleControl(
  c: Context<AppEnv>,
  method: string,
  path: string,
  store: Store,
  state: AiState,
): Promise<Response> {
  if (path === "/_ai/calls") {
    if (method === "GET") return c.json(state.calls);
    if (method === "DELETE") {
      const deleted = state.calls.length;
      clearCalls(state);
      return c.json({ deleted });
    }
  }

  if (path === "/_ai/rules") {
    if (method === "GET") return c.json(configView(state));
    if (method === "PUT") return replaceRules(c, state);
  }

  if (path === "/_ai/reset" && method === "POST") {
    resetAiToSeed(store);
    return c.json({ reset: true });
  }

  if (path === "/" && method === "GET") {
    const requested = c.req.query("tab");
    const tab = requested === "rules" ? "rules" : "calls";
    const rawSelected = c.req.query("call");
    const selected = rawSelected !== undefined && /^\d+$/.test(rawSelected) ? Number(rawSelected) : undefined;
    return c.html(renderAiInspector({ tab, calls: state.calls, rules: ruleStatuses(state), selected }));
  }

  throw unsupportedPath(path);
}

async function replaceRules(c: Context<AppEnv>, state: AiState): Promise<Response> {
  const generation = state.generation;
  const generationSignal = state.controller.signal;
  const body = await readJson(c);
  if (generationSignal.aborted || !isCurrentGeneration(state, { generation })) throw staleStateError();
  if (!isRecord(body)) {
    throw new AiRequestError("Expected a JSON object rules body.", "config", "invalid_config");
  }
  let config: AiConfig;
  try {
    config = parseConfig(stripRuleBody(body));
  } catch (error) {
    if (error instanceof AiConfigError) {
      throw new AiRequestError(error.message, error.path, "invalid_config");
    }
    throw error;
  }
  setAiConfig(state, keepSecrets(state.config, config));
  return c.json(configView(state));
}

function keepSecrets(current: AiConfig, replacement: AiConfig): AiConfig {
  const { managementKey, keys } = current;
  return {
    ...replacement,
    ...(managementKey === undefined ? {} : { managementKey }),
    ...(keys === undefined ? {} : { keys }),
  };
}

function configView(state: AiState) {
  const { strict, timing, random, models, harness } = state.config;
  return { rules: ruleViews(state), strict, timing, random, models, harness };
}

function ruleViews(state: AiState): RuleView[] {
  return rulesView(state.config, state.budgets);
}

function ruleStatuses(state: AiState): Array<{ rule: Rule; remaining: number | null }> {
  return ruleViews(state).map(({ remaining, ...rule }) => ({ rule, remaining }));
}

function listModels(c: Context<AppEnv>, state: AiState): Response {
  const ids = [...new Set([...state.config.models, ...state.seenModels])];
  return c.json({
    object: "list",
    data: ids.map((id) => ({ id, object: "model", created: 0, owned_by: "emulate" })),
  });
}

/**
 * A generation the HTTP request and the WebSocket request both reach: the format's own context, the reply, and the
 * record the inspector lists. `refused` carries the failure the format renders in its error envelope.
 */
type GenerationOutcome =
  | { kind: "refused"; failure: HttpFailure; seq: number }
  | {
      kind: "ready";
      codec: Codec;
      ctx: CodecContext;
      decoded: Decoded;
      reply: Reply;
      timing: Timing;
      fault?: StreamFault;
      call: CallRecord;
    };

/**
 * Decodes one request body, matches it against the rules, and records the call. A rejection records the refused call
 * too, so the inspector lists every request the emulator answered. The caller renders the result in its own transport.
 */
function runGeneration(
  store: Store,
  state: AiState,
  codec: Codec,
  path: string,
  headers: Headers,
  body: unknown,
  stamp: CallStamp,
  seam: GenerationSeam = {},
): GenerationOutcome {
  const ctx = context(store, state, path, undefined, headers, seam);
  let decoded: Decoded;
  try {
    decoded = codec.decode(body, ctx);
  } catch (error) {
    const status = error instanceof AiRequestError ? error.status : 500;
    const call = rejectedCall(state, codec.format, path, body, status);
    recordCall(state, call, stamp);
    if (error instanceof AiRequestError) return { kind: "refused", failure: failureOf(error), seq: call.seq };
    throw error;
  }

  const request = decoded.request;
  state.seenModels.add(request.model);
  while (state.seenModels.size > MAX_SEEN_MODELS) {
    state.seenModels.delete(state.seenModels.values().next().value as string);
  }

  let outcome;
  try {
    outcome = decide(store, request);
  } catch (error) {
    const status = error instanceof AiRequestError ? error.status : 500;
    const call = rejectedCall(state, codec.format, path, body, status);
    fillCall(call, request);
    recordCall(state, call, stamp);
    if (error instanceof AiRequestError) return { kind: "refused", failure: failureOf(error), seq: call.seq };
    throw error;
  }

  const call = freshCall(state, codec.format, path);
  fillCall(call, request);
  call.matched = outcome.matched;

  if (outcome.kind === "error") {
    call.status = outcome.failure.status;
    call.delivery = "completed";
    recordCall(state, call, stamp);
    return { kind: "refused", failure: outcome.failure, seq: call.seq };
  }

  return {
    kind: "ready",
    codec,
    ctx,
    decoded,
    reply: outcome.reply,
    timing: outcome.timing,
    ...(outcome.fault === undefined ? {} : { fault: outcome.fault }),
    call,
  };
}

/** Records a reply the format has produced: stores it for replay, then lists the call in the inspector. */
function completeGeneration(state: AiState, stamp: CallStamp, ready: GenerationOutcome & { kind: "ready" }): void {
  ready.call.status = 200;
  ready.call.reply = { finish: ready.reply.finish, summary: summarize(ready.reply) };
  ready.codec.afterReply?.(ready.reply, ready.decoded, ready.ctx);
  recordCall(state, ready.call, stamp);
}

/** What a transport adds to the seam both transports share, such as opaque ids and the connection's replay scope. */
interface GenerationSeam {
  retain?: boolean;
  session?: string;
  makeId?: (prefix: string) => string;
}

/** The error frame the Responses WebSocket carries, which is the HTTP error body with its status alongside. */
function socketError(failure: HttpFailure): Json {
  return {
    type: "error",
    status: failure.status,
    error: {
      type: failure.type ?? defaultErrorType(failure.status),
      message: failure.message,
      param: failure.param ?? null,
      code: failure.code ?? null,
    },
  };
}

/** The state a Responses WebSocket keeps across the turns it carries. */
interface SocketSession {
  /** Names this connection, so the responses it keeps for replay stay bound to it. */
  id: string;
  /** Ids of the warmup responses it answered, which carry no content for a later turn to replay. */
  warmups: Set<string>;
  /**
   * The responses it kept for `previous_response_id` although the request did not ask to store them, mapped to the
   * instance generation that made them so a later reset cannot hand their ids to another connection.
   */
  retained: Map<string, number>;
}

/**
 * Answers one `response.create` frame: the same decode, rule match, and call record an HTTP request gets, sent as the
 * event objects a server-sent event stream would carry in its `data` lines.
 */
async function socketTurn(
  connection: WebSocketConnection,
  store: Store,
  session: SocketSession,
  path: string,
  headers: Headers,
  text: string,
  signal: AbortSignal,
): Promise<void> {
  const send = (value: unknown): void => connection.send(JSON.stringify(value));
  let frame: unknown;
  try {
    frame = JSON.parse(text);
  } catch {
    send(socketError({ status: 400, message: "Expected a JSON request frame." }));
    return;
  }
  if (!isRecord(frame)) {
    send(socketError({ status: 400, message: "Expected a JSON object for the request frame." }));
    return;
  }
  const type = typeof frame.type === "string" ? frame.type : "";
  if (type === "response.interrupt") {
    send({
      type: "response.interrupt.accepted",
      response_id: typeof frame.response_id === "string" ? frame.response_id : null,
    });
    return;
  }
  if (type !== "response.create") {
    send(socketError({ status: 400, message: `Unsupported websocket frame type "${type}".` }));
    return;
  }

  const { type: _type, ...body } = frame;
  // A warmup asks for the connection, not a reply: it validates the request, answers with an empty response, and
  // leaves the rules and their budgets for the turns that follow.
  const warmup = body.generate === false;
  delete body.generate;
  if (typeof body.previous_response_id === "string" && session.warmups.has(body.previous_response_id)) {
    delete body.previous_response_id;
  }
  body.stream = true;

  const state = getAiState(store);
  if (warmup) {
    const ctx = context(store, state, path, undefined, headers);
    let decoded: Decoded;
    try {
      decoded = responsesCodec.decode(body, ctx);
    } catch (error) {
      send(socketError(error instanceof AiRequestError ? failureOf(error) : internalFailure(error)));
      return;
    }
    const frames = responsesCodec.streamFrames(
      { events: [], finish: "stop", usage: { input: 0, output: 0, reasoning: 0 } },
      decoded,
      ctx,
    );
    const created = frames[0]?.data as { response?: { id?: unknown } } | undefined;
    if (typeof created?.response?.id === "string") session.warmups.add(created.response.id);
    for (const frameOut of frames) send(frameOut.data);
    return;
  }
  const scope = beginRequest(state, signal);
  const stamp: CallStamp = { generation: scope.generation, callsGeneration: scope.callsGeneration };
  let result: GenerationOutcome;
  try {
    // A turn after a tool call sends only the tool output with `previous_response_id`, so the connection keeps every
    // reply for replay even though Codex asks for `store: false`. Its ids are opaque, and a kept reply replays for
    // this connection alone.
    result = runGeneration(store, state, responsesCodec, path, headers, body, stamp, {
      retain: true,
      session: session.id,
      makeId: (prefix) => `${prefix}_${randomUUID().replaceAll("-", "")}`,
    });
  } catch (error) {
    scope.dispose();
    throw error;
  }
  if (result.kind === "refused") {
    scope.dispose();
    send(socketError(result.failure));
    return;
  }

  const ready = result;
  completeGeneration(state, stamp, ready);
  let frames: SseFrame[];
  try {
    frames = ready.codec.streamFrames(ready.reply, ready.decoded, ready.ctx);
  } catch (error) {
    settleCall(state, ready.call, stamp, "error");
    scope.dispose();
    throw error;
  }
  // Only a reply the request did not ask to store exists for this connection alone. A stored one stays for retrieval
  // and for a later reconnection to chain to.
  const created = frames[0]?.data as { response?: { id?: unknown } } | undefined;
  if (typeof created?.response?.id === "string" && !ready.decoded.request.store) {
    session.retained.set(created.response.id, stamp.generation);
  }

  /** Ends a turn the emulator reset or the client left, before a later frame reaches the client. */
  const stop = (): void => {
    settleCall(state, ready.call, stamp, "client_aborted");
    scope.dispose();
  };
  const interrupted = (): boolean => {
    if (!scope.signal.aborted && isCurrentGeneration(state, stamp)) return false;
    stop();
    return true;
  };

  const fault = ready.fault;
  let contentChunks = 0;
  let faultApplied = false;
  for (const [index, frameOut] of frames.entries()) {
    if (fault !== undefined && !faultApplied && contentChunks >= fault.afterChunks) {
      faultApplied = true;
      ready.call.fault = fault.kind;
      // A disconnect drops the connection where an HTTP reply would error its body, and a stall holds the frames back.
      if (fault.kind === "disconnect") {
        settleCall(state, ready.call, stamp, "error");
        scope.dispose();
        connection.close(1011, "The emulator dropped the stream.");
        return;
      }
      if (!(await delay(fault.stallMs ?? 0, scope.signal)) && interrupted()) return;
      if (interrupted()) return;
    }
    const wait = frameDelay(ready.timing, index);
    if (wait > 0) {
      await delay(wait, scope.signal);
      if (interrupted()) return;
    }
    if (!connection.open) {
      stop();
      return;
    }
    send(frameOut.data);
    if (typeof frameOut.content === "string") contentChunks += 1;
  }
  if (interrupted()) return;
  settleCall(state, ready.call, stamp, "completed");
  scope.dispose();
}

/**
 * Serves the Responses WebSocket: one connection carries a session's turns, each frame answered in order. A browser
 * sends no preflight for a WebSocket, so the route applies the same origin and host rule as the HTTP data routes.
 */
export function registerAiSocket(upgrade: WebSocketUpgrade, store: Store, baseUrl: string): void {
  if (!hasSuffix(upgrade.path, "/responses")) {
    upgrade.refuse(404);
    return;
  }
  const configured = parseUrl(baseUrl);
  const host = headerOf(upgrade.headers, "host");
  const origin = headerOf(upgrade.headers, "origin");
  const caller = callerOf(origin, host === undefined ? undefined : parseUrl(`http://${host}`), configured);
  if (caller === "untrusted-host" || caller === "foreign") {
    upgrade.refuse(403);
    return;
  }
  const connection = upgrade.accept();
  if (connection === undefined) return;
  const headers = new Headers();
  for (const [name, value] of Object.entries(upgrade.headers)) {
    if (typeof value === "string") headers.set(name, value);
    else if (Array.isArray(value)) headers.set(name, value.join(", "));
  }
  const session: SocketSession = { id: randomUUID(), warmups: new Set(), retained: new Map() };
  const closing = new AbortController();
  connection.onClose(() => {
    closing.abort();
    // The retained responses existed for this connection's replay only, so the session removes them when it ends. A
    // reset restarts the instance's ids, so an id kept before one may now name a newer connection's response.
    const state = getAiState(store);
    for (const [id, generation] of session.retained) {
      if (isCurrentGeneration(state, { generation }))
        deleteStoredResponse({ store, state }, id, { session: session.id });
    }
    session.retained.clear();
  });
  let queue = Promise.resolve();
  connection.onMessage((text) => {
    queue = queue
      .then(() => socketTurn(connection, store, session, upgrade.path, headers, text, closing.signal))
      .catch(() => connection.close(1011, "The emulator could not answer the request."));
  });
}

async function handleGeneration(
  c: Context<AppEnv>,
  store: Store,
  state: AiState,
  scope: RequestScope,
  codec: Codec,
  path: string,
  preread?: Promise<MediaBody>,
): Promise<Response> {
  const stamp: CallStamp = { generation: scope.generation, callsGeneration: scope.callsGeneration };
  let body: unknown;
  try {
    body = preread ? jsonOf(await preread) : await readJson(c);
  } catch (error) {
    const status = error instanceof AiRequestError ? error.status : 500;
    const call = rejectedCall(state, codec.format, path, body, status);
    recordCall(state, call, stamp);
    scope.dispose();
    if (error instanceof AiRequestError) return errorResponse(codec, failureOf(error), call.seq);
    throw error;
  }
  if (scope.signal.aborted || !isCurrentGeneration(state, stamp)) {
    scope.dispose();
    throw staleStateError();
  }

  let result: GenerationOutcome;
  try {
    result = runGeneration(store, state, codec, path, c.req.raw.headers, body, stamp);
  } catch (error) {
    scope.dispose();
    throw error;
  }
  if (result.kind === "refused") {
    scope.dispose();
    return errorResponse(codec, result.failure, result.seq);
  }

  const ready = result;
  let encoded: unknown;
  if (!ready.decoded.request.stream) {
    try {
      encoded = codec.encodeJson(ready.reply, ready.decoded, ready.ctx);
    } catch (error) {
      scope.dispose();
      throw error;
    }
  }
  if (scope.signal.aborted || !isCurrentGeneration(state, stamp)) {
    scope.dispose();
    throw staleStateError();
  }
  completeGeneration(state, stamp, ready);

  if (!ready.decoded.request.stream) {
    const sent = await delay(ready.timing.ttftMs, scope.signal);
    settleCall(state, ready.call, stamp, sent ? "completed" : "client_aborted");
    scope.dispose();
    if (!sent) throw staleStateError();
    return withRequestId(Response.json(encoded, { status: 200 }), codec, ready.call.seq);
  }

  let frames;
  try {
    frames = codec.streamFrames(ready.reply, ready.decoded, ready.ctx);
  } catch (error) {
    settleCall(state, ready.call, stamp, "error");
    scope.dispose();
    throw error;
  }
  const options: SseOptions = {
    signal: scope.signal,
    timing: ready.timing,
    fault: ready.fault,
    onFault(kind) {
      ready.call.fault = kind;
    },
    onSettled(delivery: Exclude<Delivery, "pending">) {
      settleCall(state, ready.call, stamp, delivery);
      scope.dispose();
    },
  };
  return withRequestId(sseResponse(frames, options), codec, ready.call.seq);
}

/**
 * Runs one media request through the same lifecycle as a generation: decode, match a rule of the route's task, record the
 * call, pace it, and render the route's wire shape. The caller begins `scope` before reading the body, so a reset during
 * the read ends the request.
 */
async function handleMedia(
  c: Context<AppEnv>,
  store: Store,
  state: AiState,
  scope: RequestScope,
  route: MediaRoute,
  path: string,
  url: URL,
  origin: string,
  preread?: Promise<MediaBody>,
): Promise<Response> {
  const stamp: CallStamp = { generation: scope.generation, callsGeneration: scope.callsGeneration };
  const ctx = context(store, state, path, origin, c.req.raw.headers);
  let body: MediaBody | undefined;
  let decoded: Decoded;
  try {
    body = await (preread ?? readMediaBody(c));
    decoded = route.decode(body, ctx, url.searchParams);
  } catch (error) {
    const status = error instanceof AiRequestError ? error.status : 500;
    const call = rejectedCall(state, route.format, path, body?.kind === "json" ? body.value : undefined, status);
    call.task = route.task;
    recordCall(state, call, stamp);
    scope.dispose();
    if (error instanceof AiRequestError) return mediaErrorResponse(route, failureOf(error), call.seq);
    throw error;
  }
  if (scope.signal.aborted || !isCurrentGeneration(state, stamp)) {
    scope.dispose();
    throw staleStateError();
  }

  const request = decoded.request;
  state.seenModels.add(request.model);
  while (state.seenModels.size > MAX_SEEN_MODELS) {
    state.seenModels.delete(state.seenModels.values().next().value as string);
  }

  let outcome;
  try {
    outcome = decideMedia(store, request, route.sample);
  } catch (error) {
    const status = error instanceof AiRequestError ? error.status : 500;
    const call = rejectedCall(state, route.format, path, body?.kind === "json" ? body.value : undefined, status);
    fillCall(call, request);
    call.task = route.task;
    recordCall(state, call, stamp);
    scope.dispose();
    if (error instanceof AiRequestError) return mediaErrorResponse(route, failureOf(error), call.seq);
    throw error;
  }
  const call = freshCall(state, route.format, path);
  fillCall(call, request);
  call.task = route.task;
  call.matched = outcome.matched;
  if (outcome.kind === "error") {
    call.status = outcome.failure.status;
    call.delivery = "completed";
    recordCall(state, call, stamp);
    scope.dispose();
    return mediaErrorResponse(route, outcome.failure, call.seq);
  }

  let result: MediaResult;
  try {
    result = route.render(outcome.events, decoded, ctx);
  } catch (error) {
    scope.dispose();
    throw error;
  }
  call.status = result.kind === "json" ? (result.status ?? 200) : 200;
  call.reply = { finish: "stop", summary: result.summary ?? route.task };
  recordCall(state, call, stamp);
  const requestId = { name: route.requestIdHeader ?? "x-request-id", value: `req_${call.seq}` };

  if (result.kind === "sse") {
    const response = sseResponse(result.frames, {
      signal: scope.signal,
      timing: outcome.timing,
      fault: outcome.fault,
      onFault(kind) {
        call.fault = kind;
      },
      onSettled(delivery) {
        settleCall(state, call, stamp, delivery);
        scope.dispose();
      },
    });
    response.headers.set(requestId.name, requestId.value);
    return response;
  }

  const sent = await delay(outcome.timing.ttftMs, scope.signal);
  settleCall(state, call, stamp, sent ? "completed" : "client_aborted");
  scope.dispose();
  if (!sent) throw staleStateError();
  const headers = new Headers(result.kind === "text" ? {} : result.headers);
  headers.set(requestId.name, requestId.value);
  if (result.kind === "json") return Response.json(result.value, { status: call.status, headers });
  headers.set("Content-Type", result.contentType);
  return new Response(result.kind === "bytes" ? result.data : result.text, { status: 200, headers });
}

/** Undoes a zstd content encoding, then reads a multipart body into fields and in-memory files, or a JSON body; an empty body reads as none. */
async function readMediaBody(c: Context<AppEnv>): Promise<MediaBody> {
  const raw = new Uint8Array(await c.req.arrayBuffer());
  let bytes: Uint8Array = raw;
  if ((c.req.header("content-encoding") ?? "").toLowerCase() === "zstd") {
    try {
      bytes = zstdDecompressSync(raw, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
    } catch (error) {
      if ((error as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE") {
        throw new AiRequestError(
          `The decompressed request body exceeds ${MAX_DECOMPRESSED_BYTES} bytes.`,
          undefined,
          "request_too_large",
          413,
        );
      }
      throw new AiRequestError("Malformed zstd request body.", undefined, "invalid_encoding");
    }
  }
  const contentType = c.req.header("content-type") ?? "";
  if (/^multipart\/form-data/i.test(contentType)) {
    let form: FormData;
    try {
      form = await new Response(bytes, { headers: { "content-type": contentType } }).formData();
    } catch {
      throw new AiRequestError("Malformed multipart/form-data body.", undefined, "invalid_multipart");
    }
    const fields = new Map<string, string[]>();
    const files = new Map<string, UploadedFile[]>();
    for (const [name, value] of form.entries()) {
      if (typeof value === "string") {
        const list = fields.get(name);
        if (list) list.push(value);
        else fields.set(name, [value]);
      } else {
        const file = { name: value.name, type: value.type, bytes: new Uint8Array(await value.arrayBuffer()) };
        const list = files.get(name);
        if (list) list.push(file);
        else files.set(name, [file]);
      }
    }
    return { kind: "form", fields, files };
  }
  const text = new TextDecoder().decode(bytes);
  if (text.trim() === "") return { kind: "none" };
  try {
    return { kind: "json", value: JSON.parse(text) as Json };
  } catch {
    throw new AiRequestError("Request body must be valid JSON.", undefined, "invalid_json");
  }
}

function mediaErrorResponse(
  route: Pick<MediaRoute, "errorBody" | "requestIdHeader">,
  failure: HttpFailure,
  seq: number,
): Response {
  const headers = new Headers(failure.headers);
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json; charset=utf-8");
  const name = route.requestIdHeader ?? "x-request-id";
  const requestId = headers.get(name) ?? `req_${seq}`;
  headers.set(name, requestId);
  return new Response(JSON.stringify(route.errorBody(failure, requestId)), { status: failure.status, headers });
}

function context(
  store: Store,
  state: AiState,
  path: string,
  origin?: string,
  headers?: Headers,
  seam: GenerationSeam = {},
): CodecContext {
  return {
    store,
    state,
    path,
    ...(origin === undefined ? {} : { origin }),
    ...(headers === undefined ? {} : { headers }),
    ...(seam.retain === undefined ? {} : { retain: seam.retain }),
    ...(seam.session === undefined ? {} : { session: seam.session }),
    makeId(prefix: string): string {
      return seam.makeId === undefined ? `${prefix}_${nextId(state)}` : seam.makeId(prefix);
    },
  };
}

function freshCall(state: AiState, format: AiFormat, path: string): CallRecord {
  return {
    seq: takeCallSeq(state),
    time: new Date().toISOString(),
    format,
    path,
    model: "",
    stream: false,
    messages: [],
    tools: [],
    toolChoice: "auto",
    references: [],
    store: format === "openai-responses",
    matched: null,
    status: 200,
    fault: "none",
    delivery: "pending",
    warnings: [],
  };
}

function rejectedCall(state: AiState, format: AiFormat, path: string, body: unknown, status: number): CallRecord {
  const call = freshCall(state, format, path);
  call.status = status;
  call.delivery = "completed";
  if (isRecord(body)) {
    if (typeof body.model === "string") call.model = body.model;
    if (typeof body.stream === "boolean") call.stream = body.stream;
    if (typeof body.store === "boolean") call.store = body.store;
  }
  return call;
}

function fillCall(call: CallRecord, request: AIRequest): void {
  call.model = request.model;
  call.stream = request.stream;
  call.messages = request.messages;
  call.tools = request.tools.map((tool) => tool.name);
  call.toolChoice = request.toolChoice;
  call.references = request.references;
  call.store = request.store;
  call.warnings = request.warnings;
  if (request.output) {
    call.outputSchema = request.output.kind === "json_schema" ? (request.output.name ?? "schema") : "json_object";
  }
  if (request.previousResponseId !== undefined) call.previousResponseId = request.previousResponseId;
}

function summarize(reply: Reply): string {
  const text = reply.events
    .map((event) => {
      if (event.type === "text" || event.type === "reasoning" || event.type === "refusal") return event.text;
      if (event.type === "object") return JSON.stringify(event.value);
      return `${event.name}(${event.arguments})`;
    })
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 200 ? `${text.slice(0, 197)}...` : text;
}

function failureOf(error: AiRequestError): HttpFailure {
  return {
    status: error.status,
    message: error.message,
    ...(error.param === undefined ? {} : { param: error.param }),
    ...(error.code === undefined ? {} : { code: error.code }),
  };
}

function errorResponse(codec: Codec, failure: HttpFailure, seq: number): Response {
  const headers = new Headers(failure.headers);
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json; charset=utf-8");
  const name = requestIdHeader(codec);
  const requestId = headers.get(name) ?? `req_${seq}`;
  headers.set(name, requestId);
  return new Response(JSON.stringify(codec.errorBody(failure, requestId)), {
    status: failure.status,
    headers,
  });
}

function requestIdHeader(codec: Codec): string {
  return codec.format === "anthropic-messages" ? "request-id" : "x-request-id";
}

/** Adds the deterministic request id header for the codec's vendor unless a rule already set it. */
function withRequestId(response: Response, codec: Codec, seq: number): Response {
  const name = requestIdHeader(codec);
  if (!response.headers.has(name)) response.headers.set(name, `req_${seq}`);
  return response;
}

/** The JSON value of a body already read for route selection. */
function jsonOf(body: MediaBody): unknown {
  if (body.kind !== "json") throw new AiRequestError("Request body must be valid JSON.", undefined, "invalid_json");
  return body.value;
}

async function readJson(c: Context<AppEnv>): Promise<unknown> {
  const text = await c.req.text();
  try {
    return JSON.parse(text) as Json;
  } catch {
    throw new AiRequestError("Request body must be valid JSON.", undefined, "invalid_json");
  }
}

function hasSuffix(path: string, suffix: string): boolean {
  return path === suffix || path.endsWith(suffix);
}

function responseId(path: string): string | null {
  const match = RESPONSE_ID.exec(path);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    throw new AiRequestError("Malformed response id.", "id", "invalid_id");
  }
}

function unsupportedPath(path: string): AiRequestError {
  return new AiRequestError(
    `Unsupported path ${path}. Supported paths: ${SUPPORTED_DATA_PATHS}.`,
    undefined,
    "unsupported_path",
    404,
  );
}

function staleStateError(): AiRequestError {
  return new AiRequestError(
    "The emulator state was reset while this request was in progress.",
    undefined,
    "state_reset",
    409,
  );
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Who sent a request, judged from its Origin header: a client that is not a browser page, one of the emulator's own
 * pages, another page served on this machine, or any other website.
 */
type Caller = "direct" | "same-origin" | "local" | "foreign" | "untrusted-host";

/**
 * Whether the request was addressed to this machine: a loopback name, any IP literal, or the configured host. Any other
 * DNS name is how a rebound website reaches the emulator, so it is never trusted.
 */
function trustedHostname(hostname: string, configuredHost: string | undefined): boolean {
  return (
    LOOPBACK_HOSTS.has(hostname) ||
    hostname.endsWith(".localhost") ||
    isIP(hostname.replace(/^\[|\]$/g, "")) !== 0 ||
    hostname === configuredHost
  );
}

function untrustedHostMessage(host: string): string {
  return `The AI service does not answer on host "${host}". Start the emulator with --base-url http://${host} to allow it, or set publicUrl when embedding it.`;
}

/**
 * Classifies a request from where it was addressed and its Origin. The service's own origins are the trusted address the
 * request was sent to and, when configured, the base URL.
 */
function callerOf(origin: string | undefined, addressed: URL | undefined, configured: URL | undefined): Caller {
  if (!addressed || !trustedHostname(addressed.hostname, configured?.hostname)) return "untrusted-host";
  if (!origin) return "direct";
  const url = parseUrl(origin);
  if (!url) return "foreign";
  const key = originKey(url);
  if (key === originKey(addressed) || (configured && key === originKey(configured))) return "same-origin";
  return LOOPBACK_HOSTS.has(url.hostname) || url.hostname.endsWith(".localhost") ? "local" : "foreign";
}

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/** Reduces an origin to scheme, host, and port, with every loopback name written as localhost. */
function originKey(url: URL): string {
  const host = LOOPBACK_HOSTS.has(url.hostname) ? "localhost" : url.hostname;
  return `${url.protocol}//${host}:${url.port}`;
}

/** One header from an upgrade request, which carries single and repeated values. */
function headerOf(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripRuleBody(body: unknown): unknown {
  const stripped = stripSecrets(body);
  if (Array.isArray(stripped)) return stripped.map(stripRemaining);
  if (!isRecord(stripped) || !Array.isArray(stripped.rules)) return stripped;
  return { ...stripped, rules: stripped.rules.map(stripRemaining) };
}

function stripSecrets(body: unknown): unknown {
  if (!isRecord(body)) return body;
  const { managementKey: _managementKey, keys: _keys, ...rest } = body;
  return rest;
}

function stripRemaining(rule: unknown): unknown {
  if (!isRecord(rule)) return rule;
  const { remaining: _remaining, ...rest } = rule;
  return rest;
}
