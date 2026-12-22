import { AiConfigError, AiRequestError } from "./errors.js";
import { parseApiKeySeeds } from "./keys.js";
import { runArguments, shellTool } from "./portable.js";
import { currentTurn, turnResult, type Turn } from "./turn.js";
import type {
  AIRequest,
  AiConfig,
  AiFormat,
  AiTask,
  FilePart,
  FinishReason,
  HarnessAnswer,
  HarnessAnswers,
  HttpFailure,
  Json,
  ReasoningField,
  ReplyEvent,
  ResultCondition,
  Rule,
  RuleBranch,
  RuleMatch,
  RuleReplyEvent,
  RuleVariant,
  RuleSnapshot,
  StreamFault,
  Timing,
  ToolOutcome,
  ToolStatus,
} from "./types.js";

/** Remaining firing budgets keyed by rule id; null means unlimited. */
export type RuleBudgets = Map<string, number | null>;

/** A rule together with the budget it has left, as listed by the rules endpoint and inspector. */
export type RuleView = Rule & { remaining: number | null };

/** The first matching rule after its budget was consumed, or the ids of matching rules that ran out. */
export type RuleMatchResult = { rule: Rule; snapshot: RuleSnapshot } | { exhausted: string[] };

const DEFAULT_TIMING: Timing = { ttftMs: 0, chunkDelayMs: 0 };
const DEFAULT_SEED = 1;
const MAX_TIMER_MS = 2_147_483_647;

const CONFIG_KEYS = new Set([
  "port",
  "baseUrl",
  "strict",
  "timing",
  "random",
  "models",
  "rules",
  "keys",
  "managementKey",
  "harness",
]);
const RANDOM_KEYS = new Set(["seed"]);
const VARIANT_KEYS = new Set(["reply", "error", "finish", "timing", "fault"]);
const HARNESS_KEYS = new Set(["title", "permission"]);
const HARNESS_ANSWER_KEYS = new Set(["enabled", "reply"]);
const BRANCH_KEYS = new Set([...VARIANT_KEYS, "when"]);
const WHEN_KEYS = new Set(["status", "exit", "outputContains"]);
const TOOL_STATUSES: ReadonlySet<string> = new Set(["pass", "fail", "error", "blocked"]);
const TIMING_KEYS = new Set(["ttftMs", "chunkDelayMs"]);
const MATCH_KEYS = new Set(["task", "model", "format", "stream", "textContains", "tool", "hasToolResult", "file"]);
const RULE_KEYS = new Set([
  "id",
  "match",
  "times",
  "reply",
  "variants",
  "onResult",
  "finish",
  "error",
  "fault",
  "timing",
  "reasoningField",
]);
const ERROR_KEYS = new Set(["status", "message", "type", "code", "param", "headers"]);
const FAULT_KEYS = new Set(["afterChunks", "kind", "stallMs"]);
const TEXT_EVENT_KEYS = new Set(["type", "text"]);
const OBJECT_EVENT_KEYS = new Set(["type", "value"]);
const TOOL_CALL_EVENT_KEYS = new Set(["type", "name", "arguments", "id"]);
const RUN_EVENT_KEYS = new Set(["type", "command", "tool", "arguments"]);
const IMAGE_EVENT_KEYS = new Set(["type", "data", "revisedPrompt"]);
const AUDIO_EVENT_KEYS = new Set(["type", "data"]);
const VIDEO_EVENT_KEYS = new Set(["type", "data", "polls"]);
const VIDEO_ERROR_EVENT_KEYS = new Set(["type", "code", "message", "polls"]);
const MAX_POLLS = 1000;
const DECISION_EVENT_KEYS = new Set(["type", "answers"]);
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const FORMATS: ReadonlySet<string> = new Set([
  "openai-chat",
  "openai-responses",
  "anthropic-messages",
  "openai-images",
  "openai-audio",
  "elevenlabs",
  "openai-videos",
  "xai-videos",
  "gemini-veo",
  "vertex-veo",
  "openai-decisions",
  "gemini-decisions",
  "typesafe-systemone",
  "openrouter-decisions",
  "perplexity-decisions",
  "gemini",
  "gateway",
]);

/** The reply event types each task can render. */
const TASK_EVENTS: Record<AiTask, ReadonlySet<string>> = {
  text: new Set(["reasoning", "text", "object", "tool_call", "run", "refusal"]),
  image: new Set(["image", "text"]),
  speech: new Set(["audio"]),
  transcription: new Set(["text"]),
  video: new Set(["video", "video_error"]),
  decision: new Set(["decision"]),
};
const FINISH_REASONS: ReadonlySet<string> = new Set(["stop", "tool_calls", "length", "refusal", "content_filter"]);
const REASONING_FIELDS: ReadonlySet<string> = new Set(["reasoning_content", "reasoning"]);
const FAULT_KINDS: ReadonlySet<string> = new Set(["disconnect", "stall"]);

/** Validate a seed `ai` block or a `PUT /_ai/rules` body into the canonical config, applying defaults. */
export function parseConfig(raw: unknown): AiConfig {
  if (raw === undefined || raw === null) {
    return {
      strict: false,
      timing: { ...DEFAULT_TIMING },
      random: { seed: DEFAULT_SEED },
      models: [],
      rules: [],
      harness: defaultHarness(),
    };
  }

  let configRaw: Record<string, unknown>;
  let rulesRaw: unknown;

  if (Array.isArray(raw)) {
    configRaw = {};
    rulesRaw = raw;
  } else if (isRecord(raw)) {
    configRaw = raw;
    assertKnownKeys(configRaw, CONFIG_KEYS, "");
    rulesRaw = configRaw.rules;
  } else {
    throw new AiConfigError("expected an object or an array of rules", "config");
  }

  const strict = configRaw.strict === undefined ? false : expectBoolean(configRaw.strict, "strict");
  const timing = {
    ...DEFAULT_TIMING,
    ...parseTimingFields(configRaw.timing === undefined ? {} : configRaw.timing, "timing"),
  };
  const random = parseRandom(configRaw.random);
  const models = parseModels(configRaw.models);
  const keys = configRaw.keys === undefined ? undefined : parseApiKeySeeds(configRaw.keys, "keys");
  const managementKey =
    configRaw.managementKey === undefined ? undefined : expectString(configRaw.managementKey, "managementKey", true);

  if (configRaw.port !== undefined) {
    const port = expectInteger(configRaw.port, "port", 1);
    if (port > 65535) throw new AiConfigError("expected a port between 1 and 65535", "port");
  }
  if (configRaw.baseUrl !== undefined) expectString(configRaw.baseUrl, "baseUrl", true);

  if (rulesRaw !== undefined && !Array.isArray(rulesRaw)) {
    throw new AiConfigError("expected an array of rules", "rules");
  }
  const rules = (rulesRaw ?? []).map((rule, index) => parseRule(rule, `rules[${index}]`));
  assertUniqueRuleIds(rules);

  return {
    strict,
    timing,
    random,
    models,
    rules,
    harness: parseHarness(configRaw.harness),
    ...(keys === undefined ? {} : { keys }),
    ...(managementKey === undefined ? {} : { managementKey }),
  };
}

/** Harness answers are on with their derived replies unless the seed turns them off or replaces them. */
function defaultHarness(): HarnessAnswers {
  return { title: { enabled: true }, permission: { enabled: true } };
}

function parseHarness(raw: unknown): HarnessAnswers {
  const harness = defaultHarness();
  if (raw === undefined || raw === null) return harness;
  const obj = expectRecord(raw, "harness");
  assertKnownKeys(obj, HARNESS_KEYS, "harness");
  for (const kind of HARNESS_KEYS) {
    const value = obj[kind];
    if (value === undefined) continue;
    const at = `harness.${kind}`;
    const answer = expectRecord(value, at);
    assertKnownKeys(answer, HARNESS_ANSWER_KEYS, at);
    const parsed: HarnessAnswer = {
      enabled: answer.enabled === undefined ? true : expectBoolean(answer.enabled, `${at}.enabled`),
    };
    if (answer.reply !== undefined) {
      parsed.reply = assertTextReply(parseReply(answer.reply, `${at}.reply`), `${at}.reply`);
    }
    harness[kind as keyof HarnessAnswers] = parsed;
  }
  return harness;
}

/** Harness answers are one line of text, so a reply holding anything else fails at startup with its path. */
function assertTextReply(reply: RuleReplyEvent[], path: string): RuleReplyEvent[] {
  reply.forEach((event, index) => {
    if (event.type !== "text") {
      throw new AiConfigError("expected a text event; harness answers are text", `${path}[${index}].type`);
    }
  });
  return reply;
}

/** Build the initial budgets from each rule's `times`; entries are null for unlimited rules. */
export function initialBudgets(config: AiConfig): RuleBudgets {
  const budgets: RuleBudgets = new Map();
  for (const rule of config.rules) {
    budgets.set(rule.id, rule.times === undefined ? null : rule.times);
  }
  return budgets;
}

/**
 * The first in-budget match for a token count, judged by the outcome it would produce.
 * An error outcome, whether the rule's own error or the error variant its seeded pick selects,
 * is consumed, so a later create does not see that failure again. A reply outcome is left
 * untouched, including the variant pick, so counting before create still gets the scripted reply.
 */
export function takeCountingError(
  config: AiConfig,
  budgets: RuleBudgets,
  variantHits: Map<string, number>,
  request: AIRequest,
):
  | { kind: "error"; failure: HttpFailure; matched: RuleSnapshot }
  | { kind: "skipped" }
  | { kind: "none"; exhausted: string[] } {
  const exhausted: string[] = [];
  const turn = request.task === undefined || request.task === "text" ? currentTurn(request) : mediaTurn(request);
  for (const rule of config.rules) {
    if (!matches(rule.match, request, turn)) continue;
    const remaining = budgetOf(rule, budgets);
    if (remaining !== null && remaining <= 0) {
      exhausted.push(rule.id);
      continue;
    }
    const failure = rule.error ?? selectedVariantError(config.random.seed, rule, variantHits);
    if (!failure) return { kind: "skipped" };
    const next = remaining === null ? null : remaining - 1;
    budgets.set(rule.id, next);
    if (rule.error === undefined) advanceVariant(rule, variantHits);
    return {
      kind: "error",
      failure,
      matched: { id: rule.id, remaining: next, rule: structuredClone(rule) },
    };
  }
  return { kind: "none", exhausted };
}

/** The error of the variant the seeded order picks for this rule's next hit, without spending the hit. */
function selectedVariantError(seed: number, rule: Rule, variantHits: Map<string, number>): HttpFailure | undefined {
  const variants = rule.variants;
  if (!variants || variants.length === 0) return undefined;
  const hit = variantHits.get(rule.id) ?? 0;
  return variants[variantIndex(seed, rule.id, hit, variants.length)]?.error;
}

/** Spends the variant hit a consumed error used, so the next call picks the following variant. */
function advanceVariant(rule: Rule, variantHits: Map<string, number>): void {
  variantHits.set(rule.id, (variantHits.get(rule.id) ?? 0) + 1);
}

/**
 * The variant a rule's seeded order picks for a hit. Each rule counts its own hits, so
 * interleaved calls still rotate through the same shuffled order.
 */
export function variantIndex(seed: number, ruleId: string, hit: number, length: number): number {
  if (length <= 1) return 0;
  let state = (seed ^ hashText(ruleId)) >>> 0;
  const order = Array.from({ length }, (_, index) => index);
  for (let index = length - 1; index > 0; index -= 1) {
    state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x297a2d39) >>> 0;
    const swap = state % (index + 1);
    const value = order[index];
    order[index] = order[swap];
    order[swap] = value;
  }
  return order[hit % length];
}

function hashText(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 0x01000193) >>> 0;
  }
  return hash;
}

/** Pick the first rule whose conditions hold and whose budget is not used up, consuming one use atomically. */
export function matchRule(config: AiConfig, budgets: RuleBudgets, request: AIRequest): RuleMatchResult {
  const exhausted: string[] = [];
  const turn = request.task === undefined || request.task === "text" ? currentTurn(request) : mediaTurn(request);
  for (const rule of config.rules) {
    if (!matches(rule.match, request, turn)) continue;
    const remaining = budgetOf(rule, budgets);
    if (remaining !== null && remaining <= 0) {
      exhausted.push(rule.id);
      continue;
    }
    const next = remaining === null ? null : remaining - 1;
    budgets.set(rule.id, next);
    return { rule, snapshot: { id: rule.id, remaining: next, rule: structuredClone(rule) } };
  }
  return { exhausted };
}

/** Turn a rule's authored reply into reply events, filling in tool call ids from `makeId`. */
export function ruleEvents(rule: Rule, request: AIRequest, makeId: () => string): ReplyEvent[] {
  if (!rule.reply) return [];
  return rule.reply.map((event) => eventToReplyEvent(event, request, makeId));
}

/** One authored event as the wire event it produces; a run step becomes a call to the request's shell tool. */
function eventToReplyEvent(event: RuleReplyEvent, request: AIRequest, makeId: () => string): ReplyEvent {
  switch (event.type) {
    case "reasoning":
      return { type: "reasoning", text: event.text };
    case "text":
      return { type: "text", text: event.text };
    case "object":
      return { type: "object", value: event.value };
    case "refusal":
      return { type: "refusal", text: event.text };
    case "tool_call":
      return {
        type: "tool_call",
        id: event.id ?? makeId(),
        name: event.name,
        arguments: JSON.stringify(event.arguments),
      };
    case "run": {
      const tool = shellTool(request, event.tool);
      return {
        type: "tool_call",
        id: makeId(),
        name: tool.name,
        arguments: JSON.stringify(runArguments(tool, event.command, event.arguments)),
      };
    }
    default:
      throw new Error("unknown reply event");
  }
}

/** The first branch whose conditions the turn's tool result meets; a branch without `when` answers the rest. */
export function resultBranch(rule: Rule, turn: Turn): RuleBranch | undefined {
  const branches = rule.onResult;
  if (!branches) return undefined;
  const result = turnResult(turn);
  if (!result) {
    throw new AiRequestError(
      `The rule "${rule.id}" answers a tool result, but this request carries none. Add "hasToolResult: true" to its match.`,
      "messages",
    );
  }
  const branch = branches.find((candidate) => branchMatches(candidate.when, result));
  if (!branch) {
    const exit = result.exit === undefined ? "" : `, exit ${result.exit}`;
    throw new AiRequestError(
      `No branch of the rule "${rule.id}" answers this tool result: status ${result.status}${exit}, output ${JSON.stringify(result.output.slice(0, 80))}. Add a branch without "when" to answer the results the others do not.`,
      "messages",
    );
  }
  return branch;
}

/** Whether a tool result meets a branch's conditions; a branch without conditions answers every result. */
export function branchMatches(when: ResultCondition | undefined, result: ToolOutcome): boolean {
  if (when === undefined) return true;
  if (when.status !== undefined && when.status !== result.status) return false;
  if (when.exit !== undefined && when.exit !== result.exit) return false;
  if (when.outputContains !== undefined && !result.output.includes(when.outputContains)) return false;
  return true;
}

/** List the active rules with their remaining budgets for the rules endpoint and inspector. */
export function rulesView(config: AiConfig, budgets: RuleBudgets): RuleView[] {
  return config.rules.map((rule) => ({
    ...rule,
    remaining: rule.times === undefined ? null : (budgets.get(rule.id) ?? rule.times),
  }));
}

function matches(match: RuleMatch, request: AIRequest, turn: Turn): boolean {
  if ((match.task ?? "text") !== (request.task ?? "text")) return false;
  if (match.format !== undefined && match.format !== request.format) return false;
  if (match.stream !== undefined && match.stream !== request.stream) return false;
  if (match.model !== undefined && !globMatch(match.model, request.model)) return false;
  if (match.textContains !== undefined && !turn.text.includes(match.textContains)) return false;
  const toolPattern = match.tool;
  if (toolPattern !== undefined && !request.tools.some((tool) => globMatch(toolPattern, tool.name))) return false;
  if (match.hasToolResult !== undefined && turn.toolResults.length > 0 !== match.hasToolResult) return false;
  if (match.file !== undefined && !matchesFiles(match.file, turn.files)) return false;
  return true;
}

/** The turn of a media request: its prompt text and attachments, with no tools to resolve. */
function mediaTurn(request: AIRequest): Turn {
  const parts = request.messages.flatMap((message) => message.parts);
  return {
    text: parts.map((part) => (part.type === "text" ? part.text : "")).join(""),
    files: parts.filter((part): part is FilePart => part.type === "file"),
    toolResults: [],
  };
}

function budgetOf(rule: Rule, budgets: RuleBudgets): number | null {
  if (rule.times === undefined) return null;
  const remaining = budgets.get(rule.id);
  return remaining === undefined ? rule.times : remaining;
}

function matchesFiles(spec: boolean | string, files: FilePart[]): boolean {
  if (typeof spec === "boolean") return spec === files.length > 0;
  return files.some((file) => globMatch(spec, file.mediaType));
}

function globMatch(pattern: string, value: string): boolean {
  if (!pattern.includes("*")) return pattern === value;
  let patternIndex = 0;
  let valueIndex = 0;
  let starIndex = -1;
  let retryIndex = 0;
  while (valueIndex < value.length) {
    if (patternIndex < pattern.length && pattern[patternIndex] !== "*" && pattern[patternIndex] === value[valueIndex]) {
      patternIndex++;
      valueIndex++;
    } else if (patternIndex < pattern.length && pattern[patternIndex] === "*") {
      starIndex = patternIndex++;
      retryIndex = valueIndex;
    } else if (starIndex !== -1) {
      patternIndex = starIndex + 1;
      valueIndex = ++retryIndex;
    } else {
      return false;
    }
  }
  while (patternIndex < pattern.length && pattern[patternIndex] === "*") patternIndex++;
  return patternIndex === pattern.length;
}

function parseModels(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new AiConfigError("expected an array of model ids", "models");
  return raw.map((model, index) => expectString(model, `models[${index}]`, true));
}

function parseTimingFields(raw: unknown, path: string): Partial<Timing> {
  const obj = expectRecord(raw, path);
  assertKnownKeys(obj, TIMING_KEYS, path);
  const timing: Partial<Timing> = {};
  if (obj.ttftMs !== undefined) timing.ttftMs = expectDelay(obj.ttftMs, `${path}.ttftMs`);
  if (obj.chunkDelayMs !== undefined) {
    const raw = obj.chunkDelayMs;
    if (Array.isArray(raw)) {
      if (raw.length === 0) throw new AiConfigError("expected a nonempty delay list", `${path}.chunkDelayMs`);
      timing.chunkDelayMs = raw.map((value, index) => expectDelay(value, `${path}.chunkDelayMs[${index}]`));
    } else {
      timing.chunkDelayMs = expectDelay(raw, `${path}.chunkDelayMs`);
    }
  }
  return timing;
}

function parseRandom(raw: unknown): { seed: number } {
  if (raw === undefined || raw === null) return { seed: DEFAULT_SEED };
  const obj = expectRecord(raw, "random");
  assertKnownKeys(obj, RANDOM_KEYS, "random");
  const seed = obj.seed === undefined ? DEFAULT_SEED : expectSafeInteger(obj.seed, "random.seed", 0);
  return { seed };
}

function parseVariants(raw: unknown, path: string, stream: boolean): RuleVariant[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new AiConfigError("expected a nonempty list of variants", path);
  }
  return raw.map((variant, index) => {
    const at = `${path}[${index}]`;
    const obj = expectRecord(variant, at);
    assertKnownKeys(obj, VARIANT_KEYS, at);
    return parseVariantBody(obj, at, stream, "a variant needs at least one event");
  });
}

/** An `onResult` rule's branches, each a variant body plus the tool result it answers. */
function parseBranches(raw: unknown, path: string, stream: boolean): RuleBranch[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new AiConfigError("expected a nonempty list of branches", path);
  }
  return raw.map((branch, index) => {
    const at = `${path}[${index}]`;
    const obj = expectRecord(branch, at);
    assertKnownKeys(obj, BRANCH_KEYS, at);
    const parsed = parseVariantBody(obj, at, stream, "a branch needs at least one event");
    if (obj.when === undefined) return parsed;
    return { ...parsed, when: parseCondition(obj.when, `${at}.when`) };
  });
}

/** The conditions one branch of an `onResult` rule answers. */
function parseCondition(raw: unknown, path: string): ResultCondition {
  const obj = expectRecord(raw, path);
  assertKnownKeys(obj, WHEN_KEYS, path);
  if (Object.keys(obj).length === 0) {
    throw new AiConfigError("expected at least one condition; leave out when to answer every result", path);
  }
  const when: ResultCondition = {};
  if (obj.status !== undefined) {
    const status = expectString(obj.status, `${path}.status`, true);
    if (!TOOL_STATUSES.has(status)) {
      throw new AiConfigError(`expected one of ${[...TOOL_STATUSES].join(", ")}`, `${path}.status`);
    }
    when.status = status as ToolStatus;
  }
  if (obj.exit !== undefined) when.exit = expectSafeInteger(obj.exit, `${path}.exit`, 0);
  if (obj.outputContains !== undefined) {
    when.outputContains = expectString(obj.outputContains, `${path}.outputContains`);
  }
  return when;
}

/** One variant or branch body: exactly one of reply or error, with the delivery overrides it allows. */
function parseVariantBody(
  obj: Record<string, unknown>,
  at: string,
  stream: boolean,
  emptyMessage: string,
): RuleVariant {
  const hasReply = obj.reply !== undefined;
  const hasError = obj.error !== undefined;
  if (hasReply === hasError) throw new AiConfigError("expected exactly one of reply or error", at);

  const parsed: RuleVariant = hasError
    ? { error: parseError(obj.error, `${at}.error`) }
    : { reply: parseReply(obj.reply, `${at}.reply`, emptyMessage) };

  if (obj.finish !== undefined) {
    if (hasError) throw new AiConfigError("finish does not apply to an error variant", `${at}.finish`);
    parsed.finish = parseFinish(obj.finish, `${at}.finish`);
  }
  if (obj.timing !== undefined) {
    if (hasError) throw new AiConfigError("timing does not apply to an error variant", `${at}.timing`);
    parsed.timing = parseTimingFields(obj.timing, `${at}.timing`);
  }
  if (obj.fault !== undefined) {
    if (hasError) throw new AiConfigError("fault does not apply to an error variant", `${at}.fault`);
    if (!stream) throw new AiConfigError("stream faults require match.stream: true", `${at}.fault`);
    parsed.fault = parseFault(obj.fault, `${at}.fault`);
  }
  return parsed;
}

function parseRule(raw: unknown, path: string): Rule {
  const obj = expectRecord(raw, path);
  assertKnownKeys(obj, RULE_KEYS, path);

  const id = expectString(obj.id, `${path}.id`, true);
  const match = obj.match === undefined ? {} : parseMatch(obj.match, `${path}.match`);
  const rule: Rule = { id, match };

  if (obj.times !== undefined) rule.times = expectSafeInteger(obj.times, `${path}.times`, 0);

  const hasReply = obj.reply !== undefined;
  const hasVariants = obj.variants !== undefined;
  const hasOnResult = obj.onResult !== undefined;
  const hasError = obj.error !== undefined;
  const bodies = [
    hasReply ? "reply" : undefined,
    hasVariants ? "variants" : undefined,
    hasOnResult ? "onResult" : undefined,
    hasError ? "error" : undefined,
  ].filter((name): name is string => name !== undefined);
  if (bodies.length > 1) {
    throw new AiConfigError(`${bodies[0]} and ${bodies[1]} are mutually exclusive`, `${path}.${bodies[1]}`);
  }
  if (bodies.length === 0) {
    throw new AiConfigError("one of reply, variants, onResult, or error is required", path);
  }

  if (hasReply) {
    rule.reply = parseReply(obj.reply, `${path}.reply`);
  } else if (hasVariants) {
    rule.variants = parseVariants(obj.variants, `${path}.variants`, match.stream === true);
  } else if (hasOnResult) {
    rule.onResult = parseBranches(obj.onResult, `${path}.onResult`, match.stream === true);
    if (match.hasToolResult === false) {
      throw new AiConfigError(
        "onResult answers a tool result, so match.hasToolResult cannot be false",
        `${path}.match.hasToolResult`,
      );
    }
  } else {
    rule.error = parseError(obj.error, `${path}.error`);
  }
  const scripted = hasReply || hasVariants || hasOnResult;
  assertTaskEvents(rule, path);

  if (obj.finish !== undefined) {
    if (!scripted) throw new AiConfigError("finish does not apply to an error rule", `${path}.finish`);
    rule.finish = parseFinish(obj.finish, `${path}.finish`);
  }

  if (obj.timing !== undefined) {
    if (!scripted) throw new AiConfigError("timing does not apply to an error rule", `${path}.timing`);
    rule.timing = parseTimingFields(obj.timing, `${path}.timing`);
  }

  if (obj.fault !== undefined) {
    if (!scripted) throw new AiConfigError("fault requires a reply", `${path}.fault`);
    if (match.stream !== true) {
      throw new AiConfigError("stream faults require match.stream: true", `${path}.fault`);
    }
    rule.fault = parseFault(obj.fault, `${path}.fault`);
  }

  if (obj.reasoningField !== undefined) {
    if (!scripted) throw new AiConfigError("reasoningField does not apply to an error rule", `${path}.reasoningField`);
    if ((match.task ?? "text") !== "text") {
      throw new AiConfigError("reasoningField requires a text rule", `${path}.reasoningField`);
    }
    rule.reasoningField = parseReasoningField(obj.reasoningField, `${path}.reasoningField`);
  }

  return rule;
}

/** Rejects reply events the rule's task cannot render, naming the task and the event's path. */
function assertTaskEvents(rule: Rule, path: string): void {
  const task = rule.match.task ?? "text";
  const allowed = TASK_EVENTS[task];
  const check = (events: RuleReplyEvent[] | undefined, at: string) =>
    events?.forEach((event, index) => {
      if (!allowed.has(event.type)) {
        throw new AiConfigError(
          `${task} rules cannot reply with "${event.type}"; expected ${[...allowed].join(", ")}`,
          `${at}[${index}].type`,
        );
      }
    });
  check(rule.reply, `${path}.reply`);
  rule.variants?.forEach((variant, index) => check(variant.reply, `${path}.variants[${index}].reply`));
  rule.onResult?.forEach((branch, index) => check(branch.reply, `${path}.onResult[${index}].reply`));
}

function parseTask(value: unknown, path: string): AiTask {
  const task = expectString(value, path, true);
  if (!Object.hasOwn(TASK_EVENTS, task)) {
    throw new AiConfigError(`expected one of ${Object.keys(TASK_EVENTS).join(", ")}`, path);
  }
  return task as AiTask;
}

function parseMatch(raw: unknown, path: string): RuleMatch {
  const obj = expectRecord(raw, path);
  assertKnownKeys(obj, MATCH_KEYS, path);
  const match: RuleMatch = {};

  if (obj.task !== undefined) match.task = parseTask(obj.task, `${path}.task`);
  if (obj.model !== undefined) match.model = expectString(obj.model, `${path}.model`, true);
  if (obj.format !== undefined) match.format = parseFormat(obj.format, `${path}.format`);
  if (obj.stream !== undefined) match.stream = expectBoolean(obj.stream, `${path}.stream`);
  if (obj.textContains !== undefined) match.textContains = expectString(obj.textContains, `${path}.textContains`);
  if (obj.tool !== undefined) match.tool = expectString(obj.tool, `${path}.tool`, true);
  if (obj.hasToolResult !== undefined) {
    match.hasToolResult = expectBoolean(obj.hasToolResult, `${path}.hasToolResult`);
  }
  if (obj.file !== undefined) match.file = parseFileMatch(obj.file, `${path}.file`);

  return match;
}

function parseFileMatch(value: unknown, path: string): boolean | string {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return expectString(value, path, true);
  throw new AiConfigError("expected a boolean or a media type", path);
}

function parseFormat(value: unknown, path: string): AiFormat {
  const format = expectString(value, path, true);
  if (!FORMATS.has(format)) {
    throw new AiConfigError(`expected one of ${[...FORMATS].map((name) => `"${name}"`).join(", ")}`, path);
  }
  return format as AiFormat;
}

function parseFinish(value: unknown, path: string): FinishReason {
  const finish = expectString(value, path, true);
  if (!FINISH_REASONS.has(finish)) {
    throw new AiConfigError(`expected one of ${[...FINISH_REASONS].join(", ")}`, path);
  }
  return finish as FinishReason;
}

function parseReasoningField(value: unknown, path: string): ReasoningField {
  const field = expectString(value, path, true);
  if (!REASONING_FIELDS.has(field)) {
    throw new AiConfigError(`expected one of ${[...REASONING_FIELDS].join(", ")}`, path);
  }
  return field as ReasoningField;
}

function parseReply(raw: unknown, path: string, emptyMessage = "a reply needs at least one event"): RuleReplyEvent[] {
  if (!Array.isArray(raw)) throw new AiConfigError("expected an array of reply events", path);
  if (raw.length === 0) throw new AiConfigError(emptyMessage, path);
  return raw.map((event, index) => parseReplyEvent(event, `${path}[${index}]`));
}

function parseReplyEvent(raw: unknown, path: string): RuleReplyEvent {
  const obj = expectRecord(raw, path);
  const type = expectString(obj.type, `${path}.type`, true);

  switch (type) {
    case "reasoning":
      assertKnownKeys(obj, TEXT_EVENT_KEYS, path);
      return { type, text: expectString(obj.text, `${path}.text`) };
    case "text":
      assertKnownKeys(obj, TEXT_EVENT_KEYS, path);
      return { type, text: expectString(obj.text, `${path}.text`) };
    case "refusal":
      assertKnownKeys(obj, TEXT_EVENT_KEYS, path);
      return { type, text: expectString(obj.text, `${path}.text`) };
    case "object":
      assertKnownKeys(obj, OBJECT_EVENT_KEYS, path);
      if (obj.value === undefined) throw new AiConfigError("expected a JSON value", `${path}.value`);
      return { type, value: expectJson(obj.value, `${path}.value`) };
    case "tool_call": {
      assertKnownKeys(obj, TOOL_CALL_EVENT_KEYS, path);
      if (obj.arguments === undefined) throw new AiConfigError("expected tool arguments", `${path}.arguments`);
      const args = expectJson(obj.arguments, `${path}.arguments`);
      if (!isRecord(args)) {
        throw new AiConfigError(
          "expected a JSON object for tool arguments, not an encoded string; write the fields directly",
          `${path}.arguments`,
        );
      }
      return {
        type,
        name: expectString(obj.name, `${path}.name`, true),
        arguments: args,
        ...(obj.id === undefined ? {} : { id: expectString(obj.id, `${path}.id`, true) }),
      };
    }
    case "run": {
      assertKnownKeys(obj, RUN_EVENT_KEYS, path);
      const run: RuleReplyEvent = { type, command: expectString(obj.command, `${path}.command`, true) };
      if (obj.tool !== undefined) run.tool = expectString(obj.tool, `${path}.tool`, true);
      if (obj.arguments !== undefined) {
        const args = expectJson(obj.arguments, `${path}.arguments`);
        if (!isRecord(args)) {
          throw new AiConfigError(
            "expected a JSON object for tool arguments, not an encoded string; write the fields directly",
            `${path}.arguments`,
          );
        }
        run.arguments = args;
      }
      return run;
    }
    case "image":
      assertKnownKeys(obj, IMAGE_EVENT_KEYS, path);
      return {
        type,
        ...(obj.data === undefined ? {} : { data: expectBase64(obj.data, `${path}.data`) }),
        ...(obj.revisedPrompt === undefined
          ? {}
          : { revisedPrompt: expectString(obj.revisedPrompt, `${path}.revisedPrompt`) }),
      };
    case "audio":
      assertKnownKeys(obj, AUDIO_EVENT_KEYS, path);
      return { type, ...(obj.data === undefined ? {} : { data: expectBase64(obj.data, `${path}.data`) }) };
    case "video":
      assertKnownKeys(obj, VIDEO_EVENT_KEYS, path);
      return {
        type,
        ...(obj.data === undefined ? {} : { data: expectBase64(obj.data, `${path}.data`) }),
        ...(obj.polls === undefined ? {} : { polls: expectPolls(obj.polls, `${path}.polls`) }),
      };
    case "video_error":
      assertKnownKeys(obj, VIDEO_ERROR_EVENT_KEYS, path);
      return {
        type,
        code: expectString(obj.code, `${path}.code`, true),
        message: expectString(obj.message, `${path}.message`),
        ...(obj.polls === undefined ? {} : { polls: expectPolls(obj.polls, `${path}.polls`) }),
      };
    case "decision": {
      assertKnownKeys(obj, DECISION_EVENT_KEYS, path);
      const answers = expectJson(obj.answers ?? {}, `${path}.answers`);
      if (!isRecord(answers))
        throw new AiConfigError("expected an object of answers keyed by question", `${path}.answers`);
      return { type, answers: answers as Record<string, Json> };
    }
    default:
      throw new AiConfigError(`unknown reply event type "${type}"`, `${path}.type`);
  }
}

function parseError(raw: unknown, path: string): HttpFailure {
  const obj = expectRecord(raw, path);
  assertKnownKeys(obj, ERROR_KEYS, path);

  const status = expectInteger(obj.status, `${path}.status`);
  if (status < 400 || status > 599) {
    throw new AiConfigError("expected an HTTP error status between 400 and 599", `${path}.status`);
  }

  const failure: HttpFailure = {
    status,
    message: expectString(obj.message, `${path}.message`),
  };
  if (obj.type !== undefined) failure.type = expectString(obj.type, `${path}.type`);
  if (obj.code !== undefined) failure.code = expectString(obj.code, `${path}.code`);
  if (obj.param !== undefined) failure.param = expectString(obj.param, `${path}.param`);
  if (obj.headers !== undefined) failure.headers = parseHeaders(obj.headers, `${path}.headers`);

  return failure;
}

function parseHeaders(raw: unknown, path: string): Record<string, string> {
  const obj = expectRecord(raw, path);
  const entries: [string, string][] = [];
  for (const [name, value] of Object.entries(obj)) {
    const headerPath = joinPath(path, name);
    const text = expectString(value, headerPath);
    try {
      new Headers([[name, text]]);
    } catch {
      throw new AiConfigError("expected a valid HTTP header name and value", headerPath);
    }
    entries.push([name, text]);
  }
  return Object.fromEntries(entries);
}

function parseFault(raw: unknown, path: string): StreamFault {
  const obj = expectRecord(raw, path);
  assertKnownKeys(obj, FAULT_KEYS, path);

  const afterChunks = expectSafeInteger(obj.afterChunks, `${path}.afterChunks`, 0);
  const kind = expectString(obj.kind, `${path}.kind`, true);
  if (!FAULT_KINDS.has(kind)) throw new AiConfigError('expected "disconnect" or "stall"', `${path}.kind`);

  if (kind === "stall") {
    if (obj.stallMs === undefined) throw new AiConfigError("stallMs is required for a stall", `${path}.stallMs`);
    return { afterChunks, kind, stallMs: expectDelay(obj.stallMs, `${path}.stallMs`, 1) };
  }

  if (obj.stallMs !== undefined) throw new AiConfigError("stallMs only applies to a stall", `${path}.stallMs`);
  return { afterChunks, kind: "disconnect" };
}

function assertUniqueRuleIds(rules: Rule[]): void {
  const seen = new Set<string>();
  for (let index = 0; index < rules.length; index++) {
    const id = rules[index].id;
    if (seen.has(id)) throw new AiConfigError(`duplicate rule id "${id}"`, `rules[${index}].id`);
    seen.add(id);
  }
}

function assertKnownKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, path: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new AiConfigError(`unknown key "${key}"`, joinPath(path, key));
  }
}

function joinPath(path: string, key: string): string {
  return path ? `${path}.${key}` : key;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw new AiConfigError("expected an object", path);
  return value;
}

function expectString(value: unknown, path: string, nonEmpty = false): string {
  if (typeof value !== "string") throw new AiConfigError("expected a string", path);
  if (nonEmpty && value.length === 0) throw new AiConfigError("expected a non-empty string", path);
  return value;
}

function expectBase64(value: unknown, path: string): string {
  const data = expectString(value, path, true);
  if (!BASE64.test(data)) throw new AiConfigError("expected base64 file bytes", path);
  return data;
}

function expectPolls(value: unknown, path: string): number {
  const polls = expectSafeInteger(value, path, 0);
  if (polls > MAX_POLLS) throw new AiConfigError(`expected at most ${MAX_POLLS} polls`, path);
  return polls;
}

function expectBoolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw new AiConfigError("expected a boolean", path);
  return value;
}

function expectFiniteNumber(value: unknown, path: string, minimum?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new AiConfigError("expected a finite number", path);
  }
  if (minimum !== undefined && value < minimum) {
    throw new AiConfigError(`expected a number greater than or equal to ${minimum}`, path);
  }
  return value;
}

function expectInteger(value: unknown, path: string, minimum?: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new AiConfigError("expected an integer", path);
  }
  if (minimum !== undefined && value < minimum) {
    throw new AiConfigError(`expected an integer greater than or equal to ${minimum}`, path);
  }
  return value;
}

function expectSafeInteger(value: unknown, path: string, minimum?: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new AiConfigError("expected a safe integer", path);
  }
  if (minimum !== undefined && value < minimum) {
    throw new AiConfigError(`expected an integer greater than or equal to ${minimum}`, path);
  }
  return value;
}

function expectDelay(value: unknown, path: string, minimum = 0): number {
  const delay = expectFiniteNumber(value, path, minimum);
  if (delay > MAX_TIMER_MS) {
    throw new AiConfigError(`expected a delay no greater than ${MAX_TIMER_MS} milliseconds`, path);
  }
  return delay;
}

function expectJson(value: unknown, path: string, depth = 0): Json {
  if (depth > 100) throw new AiConfigError("JSON nesting is too deep", path);
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new AiConfigError("expected a finite number", path);
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => expectJson(item, `${path}[${index}]`, depth + 1));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, expectJson(item, joinPath(path, key), depth + 1)]),
    );
  }
  throw new AiConfigError("expected a JSON value", path);
}
