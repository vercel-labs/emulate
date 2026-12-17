/** A JSON value accepted from clients or seed config and produced in replies. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** A JSON Schema as sent by clients for structured output or tool parameters. */
export type JsonSchema = boolean | { [key: string]: Json };

/** The wire format a request arrived in, selected from the request path. */
export type AiFormat =
  | "openai-chat"
  | "openai-responses"
  | "anthropic-messages"
  | "openai-images"
  | "openai-audio"
  | "elevenlabs"
  | "openai-videos"
  | "xai-videos"
  | "gemini-veo"
  | "vertex-veo"
  | "openai-decisions"
  | "gemini-decisions"
  | "typesafe-systemone"
  | "openrouter-decisions"
  | "perplexity-decisions"
  | "gemini"
  | "gateway";

/** What a request asks the model to produce; rules answer only requests of their own task. */
export type AiTask = "text" | "image" | "speech" | "transcription" | "video" | "decision";

/** Attachment metadata decoded from a request; file bytes are never kept. */
export interface FilePart {
  type: "file";
  mediaType: string;
  name?: string;
  source: "inline" | "url" | "file_id";
  ref?: string;
  bytes?: number;
  sha256?: string;
}

/** One ordered part of a normalized message. Tool call arguments stay as the JSON text the client sent. */
export type InputPart =
  | { type: "text"; text: string }
  | FilePart
  | { type: "tool_call"; id: string; name: string; arguments: string }
  | { type: "tool_result"; id: string; name?: string; output: string; isError?: boolean };

/** A normalized conversation turn. */
export interface Message {
  role: "system" | "developer" | "user" | "assistant" | "tool";
  parts: InputPart[];
}

/** What a tool result shows: its outcome, the exit status it reported, and its text. */
export interface ToolOutcome {
  status: ToolStatus;
  /** The exit status the result text reported, absent when the harness reported none. */
  exit?: number;
  /** The result text without surrounding whitespace. */
  output: string;
}

/**
 * The outcome of one tool result. `pass` and `fail` come from an exit status the result text reported,
 * `blocked` from a harness that refused to run the call, and `error` from a call that failed without one.
 */
export type ToolStatus = "pass" | "fail" | "error" | "blocked";

/** A function tool the client declared. */
export interface ToolDefinition {
  name: string;
  description?: string;
  parameters?: JsonSchema;
  strict?: boolean;
}

/** How the client constrained tool use. */
export type ToolChoice = "auto" | "none" | "required" | { name: string };

/** The structured output the client requested, if any. */
export type OutputSpec =
  | { kind: "json_object" }
  | { kind: "json_schema"; name?: string; strict?: boolean; schema: JsonSchema };

/** A reference to earlier history and whether the store resolved it. */
export interface HistoryReference {
  id: string;
  kind: "previous_response" | "item";
  resolved: boolean;
}

/** The format-neutral request every codec decodes into and the engine matches against. */
export interface AIRequest {
  format: AiFormat;
  /** The output the request asks for; absent means text. */
  task?: AiTask;
  model: string;
  messages: Message[];
  tools: ToolDefinition[];
  toolChoice: ToolChoice;
  parallelToolCalls: boolean;
  stream: boolean;
  output?: OutputSpec;
  reasoning: boolean;
  maxOutputTokens?: number;
  stop?: string[];
  store: boolean;
  previousResponseId?: string;
  references: HistoryReference[];
  warnings: string[];
}

/** One whole semantic piece of a reply; codecs split it into wire chunks. */
export type ReplyEvent =
  | { type: "reasoning"; text: string }
  | { type: "text"; text: string }
  | { type: "object"; value: Json }
  | { type: "tool_call"; id: string; name: string; arguments: string }
  | { type: "refusal"; text: string };

/** Why a reply ended, in format-neutral terms. */
export type FinishReason = "stop" | "tool_calls" | "length" | "refusal" | "content_filter";

/** Deterministic token estimates; output includes reasoning. */
export interface Usage {
  input: number;
  output: number;
  reasoning: number;
}

/** The field an OpenAI-compatible provider uses for reasoning text in Chat Completions replies. */
export type ReasoningField = "reasoning_content" | "reasoning";

/** A complete reply computed before any byte is sent. */
export interface Reply {
  events: ReplyEvent[];
  finish: FinishReason;
  usage: Usage;
  /** The stop sequence that ended the reply, when one did. */
  stopSequence?: string;
  /** Where Chat Completions carries this reply's reasoning text, when the answering rule set one. */
  reasoningField?: ReasoningField;
}

/** An HTTP error a rule injects or the emulator returns, rendered in the codec's native error body. */
export interface HttpFailure {
  status: number;
  message: string;
  type?: string;
  code?: string;
  param?: string;
  headers?: Record<string, string>;
}

/** A scripted stream fault; afterChunks counts content deltas, not lifecycle events. */
export interface StreamFault {
  afterChunks: number;
  kind: "disconnect" | "stall";
  stallMs?: number;
}

/**
 * Reply pacing; zero means instant. `ttftMs` is the wait before the first byte of any reply, streamed or not.
 * `chunkDelayMs` spaces the frames of a stream and may list delays used in frame order, repeating the last.
 */
export interface Timing {
  ttftMs: number;
  chunkDelayMs: number | number[];
}

/** Conditions a rule requires; every supplied condition must hold. `model` and `tool` accept `*` wildcards. */
export interface RuleMatch {
  /** The task a rule answers; absent means text. */
  task?: AiTask;
  model?: string;
  format?: AiFormat;
  stream?: boolean;
  textContains?: string;
  tool?: string;
  hasToolResult?: boolean;
  file?: boolean | string;
}

/** A reply event as written in rules; tool call ids and string arguments are filled in by the engine. */
export type RuleReplyEvent =
  | { type: "reasoning"; text: string }
  | { type: "text"; text: string }
  | { type: "object"; value: Json }
  | { type: "tool_call"; name: string; arguments: Json; id?: string }
  | RunReplyEvent
  | { type: "refusal"; text: string }
  | MediaReplyEvent;

/**
 * A shell step that names no tool. The engine calls whichever tool the request declares for running commands
 * and builds its arguments from that tool's schema, so one seed drives harnesses that name the tool differently.
 */
export interface RunReplyEvent {
  type: "run";
  /** The shell command to run. */
  command: string;
  /** The declared tool to call, for a request that declares more than one shell tool. */
  tool?: string;
  /** Extra arguments merged over the ones the tool schema requires. */
  arguments?: Record<string, Json>;
}

/** Conditions a tool result must meet for its branch to answer; every supplied condition must hold. */
export interface ResultCondition {
  /** The outcome the emulator read from the result. */
  status?: ToolStatus;
  /** The exit status the result reported, exactly. */
  exit?: number;
  /** The result text contains the string. */
  outputContains?: string;
}

/** One branch of an `onResult` rule: a variant body plus the tool result it answers. */
export interface RuleBranch extends RuleVariant {
  /** The result conditions this branch answers; a branch without them answers every result, so list it last. */
  when?: ResultCondition;
}

/**
 * A media reply event for a non-text task. Omitted `data` is rendered by the emulator as a deterministic, decodable file;
 * `data` supplies base64 file bytes verbatim.
 */
export type MediaReplyEvent =
  | { type: "image"; data?: string; revisedPrompt?: string }
  | { type: "audio"; data?: string }
  | { type: "video"; data?: string; polls?: number }
  | { type: "video_error"; code: string; message: string; polls?: number }
  | { type: "decision"; answers: Record<string, Json> };

/** One alternate rule body: a reply or an error, with optional overrides for the rule-level delivery fields. */
export interface RuleVariant {
  reply?: RuleReplyEvent[];
  error?: HttpFailure;
  finish?: FinishReason;
  timing?: Partial<Timing>;
  fault?: StreamFault;
}

/** One validated rule. Exactly one of `reply`, `variants`, `onResult`, or `error` is set. */
export interface Rule {
  id: string;
  match: RuleMatch;
  times?: number;
  reply?: RuleReplyEvent[];
  /** Bodies picked in seeded order, so the same seed always yields the same sequence. */
  variants?: RuleVariant[];
  /** Bodies picked by the tool result the request carries; the first branch whose conditions hold answers. */
  onResult?: RuleBranch[];
  finish?: FinishReason;
  error?: HttpFailure;
  fault?: StreamFault;
  timing?: Partial<Timing>;
  /** Where Chat Completions puts this rule's reasoning text; omitted reports only reasoning tokens. */
  reasoningField?: ReasoningField;
}

/** A built-in answer to a harness side request: on unless `enabled` is false, with an optional reply body. */
export interface HarnessAnswer {
  enabled: boolean;
  /** Events the emulator sends instead of its derived answer. */
  reply?: RuleReplyEvent[];
}

/** Built-in answers to requests a harness makes for itself, such as naming a session or judging a call. */
export interface HarnessAnswers {
  /** Session and conversation title requests. */
  title: HarnessAnswer;
  /** Permission and auto-mode classifier requests. */
  permission: HarnessAnswer;
}

/** The validated service configuration shared by seed config and the runtime rules endpoint. */
export interface AiConfig {
  strict: boolean;
  timing: Timing;
  /** Seed for variant selection; the same seed and call order always pick the same variants. */
  random: { seed: number };
  models: string[];
  rules: Rule[];
  /** Built-in answers to harness side requests; a rule that matches always answers first. */
  harness: HarnessAnswers;
  /** Seeded OpenRouter API keys; a reset rebuilds the key store from these. */
  keys?: AiApiKeySeed[];
  /** Bearer token the OpenRouter key management routes require; unset keeps them permissive. */
  managementKey?: string;
}

/** How often a provisioned OpenRouter API key's spending limit resets. */
export type AiApiKeyReset = "daily" | "weekly" | "monthly";

/** A seeded OpenRouter API key; `key` is the secret clients present, generated deterministically when omitted. */
export interface AiApiKeySeed {
  name: string;
  key?: string;
  limit?: number | null;
  limit_reset?: AiApiKeyReset | null;
  include_byok_in_limit?: boolean;
  disabled?: boolean;
  expires_at?: string | null;
  workspace_id?: string;
  creator_user_id?: string | null;
  external_user?: string | null;
}

/** Which rule answered a call, its budget left afterwards (null means unlimited), and a copy of its configuration. */
export interface RuleSnapshot {
  id: string;
  remaining: number | null;
  rule: Rule;
}

/** Which permissive default answered a request that no rule matched. */
export type DefaultKind =
  | "forced_tool"
  | "json_object"
  | "json_schema"
  | "tool_result"
  | "attachments"
  | "echo"
  | "generated"
  | "harness_title"
  | "harness_permission";

/** What the engine decided for one request. */
export type Outcome =
  | {
      kind: "reply";
      reply: Reply;
      matched: RuleSnapshot | { default: DefaultKind };
      fault?: StreamFault;
      timing: Timing;
    }
  | { kind: "error"; failure: HttpFailure; matched: RuleSnapshot | { default: DefaultKind } | null };

/** How a streamed or unary response actually reached the client. */
export type Delivery = "pending" | "completed" | "client_aborted" | "error";

/** One recorded generation request, redacted when written: never keys, auth headers, or file bytes. */
export interface CallRecord {
  seq: number;
  time: string;
  format: AiFormat;
  /** Set for calls that asked for something other than text. */
  task?: AiTask;
  path: string;
  model: string;
  stream: boolean;
  messages: Message[];
  tools: string[];
  toolChoice: ToolChoice;
  outputSchema?: string;
  previousResponseId?: string;
  references: HistoryReference[];
  store: boolean;
  matched: RuleSnapshot | { default: DefaultKind } | null;
  reply?: { finish: FinishReason; summary: string };
  status: number;
  fault: "none" | "disconnect" | "stall";
  delivery: Delivery;
  warnings: string[];
}

/** A stored Responses API object with the items needed to resolve later references. */
export interface StoredResponse {
  id: string;
  createdAt: number;
  model: string;
  /**
   * The connection that kept this response for its own replay, set only when the request did not ask to store it, so
   * no other client can replay it with `previous_response_id`.
   */
  session?: string;
  instructions?: string;
  previousResponseId?: string;
  inputItems: Json[];
  outputItems: Json[];
  response: Json;
  /** Positions in the stored input plus output items where referenced history was missing. */
  gaps?: number[];
  /** Ids of output items from removed ancestors whose content now lives in this response's input items. */
  foldedItemIds?: string[];
}
