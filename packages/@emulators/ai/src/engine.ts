import type { Store } from "@emulators/core";
import { defaultEvents, estimateUsage, eventText, eventTokens, strictMissFailure, toolCallPrefix } from "./defaults.js";
import { harnessReply } from "./harness.js";
import { matchRule, resultBranch, ruleEvents, variantIndex } from "./rules.js";
import { getAiState, nextId, type AiState } from "./state.js";
import { currentTurn } from "./turn.js";
import type {
  AIRequest,
  FinishReason,
  HttpFailure,
  Outcome,
  ReasoningField,
  Reply,
  ReplyEvent,
  Rule,
  RuleReplyEvent,
  RuleSnapshot,
  RuleVariant,
  StreamFault,
  Timing,
} from "./types.js";

/** What the engine decided for one media request; `events` is absent when no rule matched and the emulator generates the output. */
export type MediaOutcome =
  | {
      kind: "reply";
      events?: RuleReplyEvent[];
      matched: RuleSnapshot | { default: "generated" };
      timing: Timing;
      fault?: StreamFault;
    }
  | { kind: "error"; failure: HttpFailure; matched: RuleSnapshot | null };

/** How the request's own limits ended a reply: untouched, cut at a stop sequence, or cut at the token cap. */
type Ending = { kind: "complete" } | { kind: "stop_sequence"; sequence: string } | { kind: "max_tokens" };

function earliestStop(text: string, sequences: string[]): { at: number; sequence: string } | undefined {
  let found: { at: number; sequence: string } | undefined;
  for (const sequence of sequences) {
    const at = text.indexOf(sequence);
    if (at !== -1 && (found === undefined || at < found.at)) found = { at, sequence };
  }
  return found;
}

/** Stop sequences are matched across the reply's text as a whole, so a sequence may span adjacent text events. */
function applyStop(events: ReplyEvent[], stop: string[] | undefined): { events: ReplyEvent[]; ending: Ending } {
  const sequences = (stop ?? []).filter((sequence) => sequence !== "");
  const hit = earliestStop(events.map((event) => (event.type === "text" ? event.text : "")).join(""), sequences);
  if (hit === undefined) return { events, ending: { kind: "complete" } };
  const kept: ReplyEvent[] = [];
  let before = 0;
  for (const event of events) {
    if (event.type !== "text") {
      kept.push(event);
      continue;
    }
    const end = before + event.text.length;
    if (hit.at < end) {
      const text = event.text.slice(0, hit.at - before);
      if (text !== "") kept.push({ ...event, text });
      break;
    }
    kept.push(event);
    before = end;
  }
  return { events: kept, ending: { kind: "stop_sequence", sequence: hit.sequence } };
}

function withoutLoneHighSurrogate(text: string): string {
  const last = text.charCodeAt(text.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text;
}

function applyCap(
  events: ReplyEvent[],
  maxOutputTokens: number | undefined,
): { events: ReplyEvent[]; capped: boolean } {
  if (maxOutputTokens === undefined) return { events, capped: false };
  const kept: ReplyEvent[] = [];
  let left = maxOutputTokens;
  for (const event of events) {
    const cost = eventTokens(event);
    if (cost <= left) {
      kept.push(event);
      left -= cost;
      continue;
    }
    if (event.type !== "tool_call") {
      const prefix = withoutLoneHighSurrogate(eventText(event).slice(0, left * 4));
      if (prefix !== "") {
        kept.push(event.type === "object" ? { type: "text", text: prefix } : { ...event, text: prefix });
      }
    }
    return { events: kept, capped: true };
  }
  return { events: kept, capped: false };
}

/** Applies the request's stop sequences, then its token cap, to the events a rule or default produced. */
function applyLimits(request: AIRequest, events: ReplyEvent[]): { events: ReplyEvent[]; ending: Ending } {
  const stopped = applyStop(events, request.stop);
  const capped = applyCap(stopped.events, request.maxOutputTokens);
  if (capped.capped) return { events: capped.events, ending: { kind: "max_tokens" } };
  return { events: capped.events, ending: stopped.ending };
}

/** The one place a finish reason is decided: a rule's explicit override, then the token cap, then the events themselves. */
function finishOf(events: ReplyEvent[], ending: Ending, override?: FinishReason): FinishReason {
  if (override !== undefined) return override;
  if (ending.kind === "max_tokens") return "length";
  if (events.some((event) => event.type === "tool_call")) return "tool_calls";
  if (events.some((event) => event.type === "refusal")) return "refusal";
  return "stop";
}

/** Builds the reply for a set of events after the request's limits; a rule may override the finish reason. */
function replyOf(
  request: AIRequest,
  events: ReplyEvent[],
  finish?: FinishReason,
  reasoningField?: ReasoningField,
): Reply {
  const limited = applyLimits(request, events);
  const reply: Reply = {
    events: limited.events,
    finish: finishOf(limited.events, limited.ending, finish),
    usage: estimateUsage(request, limited.events),
    ...(reasoningField === undefined ? {} : { reasoningField }),
  };
  return limited.ending.kind === "stop_sequence" ? { ...reply, stopSequence: limited.ending.sequence } : reply;
}

/**
 * Builds the rule body for one hit, folding its seeded variant over the rule-level defaults.
 * Each rule counts its own hits, so interleaved calls still rotate through the shuffled order.
 */
function applyVariant(rule: Rule, state: AiState): Rule {
  const variants = rule.variants;
  if (!variants || variants.length === 0) return rule;
  const hits = state.variantHits;
  const hit = hits.get(rule.id) ?? 0;
  hits.set(rule.id, hit + 1);
  return composeRule(rule, variants[variantIndex(state.config.random.seed, rule.id, hit, variants.length)]);
}

/** Folds the branch that answers this request's tool result over the rule-level defaults. */
function applyBranch(rule: Rule, request: AIRequest): Rule {
  if (!rule.onResult) return rule;
  return composeRule(rule, resultBranch(rule, currentTurn(request)));
}

/** One hit's body over the rule-level delivery fields, with the rule's identity and reasoning setting kept. */
function composeRule(rule: Rule, body: RuleVariant | undefined): Rule {
  if (!body) return rule;
  const finish = body.finish ?? rule.finish;
  const fault = body.fault ?? rule.fault;
  const timing = rule.timing || body.timing ? { ...rule.timing, ...body.timing } : undefined;
  return {
    id: rule.id,
    match: rule.match,
    ...(rule.times === undefined ? {} : { times: rule.times }),
    ...(body.reply === undefined ? {} : { reply: body.reply }),
    ...(body.error === undefined ? {} : { error: body.error }),
    ...(finish === undefined ? {} : { finish }),
    ...(timing === undefined ? {} : { timing }),
    ...(fault === undefined ? {} : { fault }),
    ...(rule.reasoningField === undefined ? {} : { reasoningField: rule.reasoningField }),
  };
}

function idFactory(state: AiState): (prefix: string) => string {
  return (prefix) => `${prefix}_${nextId(state)}`;
}

/**
 * Decides one request: the first matching rule under budget, else a built-in harness answer, a default,
 * or the strict-mode failure. Throws the client error for a tool choice that forces a tool the request never declared.
 */
export function decide(store: Store, request: AIRequest): Outcome {
  const state = getAiState(store);
  const makeId = idFactory(state);
  const match = matchRule(state.config, state.budgets, request);

  if ("rule" in match) {
    const { snapshot } = match;
    const rule = applyBranch(applyVariant(match.rule, state), request);
    if (rule.error) return { kind: "error", matched: snapshot, failure: rule.error };

    return {
      kind: "reply",
      matched: snapshot,
      timing: { ...state.config.timing, ...rule.timing },
      ...(rule.fault ? { fault: rule.fault } : {}),
      reply: replyOf(
        request,
        ruleEvents(rule, request, () => makeId(toolCallPrefix(request))),
        rule.finish,
        rule.reasoningField,
      ),
    };
  }

  const harness = harnessReply(request, state.config.harness);
  if (harness) {
    return {
      kind: "reply",
      matched: { default: harness.kind },
      timing: { ...state.config.timing },
      reply: replyOf(request, harness.events),
    };
  }

  if (state.config.strict) {
    const ruleIds = state.config.rules.map((rule) => rule.id);
    return { kind: "error", matched: null, failure: strictMissFailure(request, match.exhausted, ruleIds) };
  }

  const { kind, events } = defaultEvents(request, makeId);
  return {
    kind: "reply",
    matched: { default: kind },
    timing: { ...state.config.timing },
    reply: replyOf(request, events),
  };
}

/** Decides one media request: the first matching rule of its task under budget, else generated output or the strict-mode failure. */
export function decideMedia(store: Store, request: AIRequest, sample: RuleReplyEvent): MediaOutcome {
  const state = getAiState(store);
  const match = matchRule(state.config, state.budgets, request);
  if ("rule" in match) {
    const rule = applyVariant(match.rule, state);
    if (rule.error) return { kind: "error", matched: match.snapshot, failure: rule.error };
    return {
      kind: "reply",
      matched: match.snapshot,
      timing: { ...state.config.timing, ...rule.timing },
      ...(rule.reply ? { events: rule.reply } : {}),
      ...(rule.fault ? { fault: rule.fault } : {}),
    };
  }
  if (state.config.strict) {
    const ruleIds = state.config.rules.map((rule) => rule.id);
    return { kind: "error", matched: null, failure: strictMissFailure(request, match.exhausted, ruleIds, sample) };
  }
  return { kind: "reply", matched: { default: "generated" }, timing: { ...state.config.timing } };
}
