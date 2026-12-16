import { currentTurn } from "./turn.js";
import type { AIRequest, DefaultKind, HarnessAnswers, ReplyEvent, RuleReplyEvent } from "./types.js";

/**
 * How a harness asks for a session title. Harnesses make this call for themselves, usually with no tools
 * declared, and expect one short line back instead of an answer to the conversation.
 */
const TITLE_PATTERNS: readonly RegExp[] = [
  /\b(?:generate|create|write|suggest|produce|pick|invent|come up with)\b[^.]{0,60}\b(?:title|name|heading)\b/i,
  /\b(?:title|name)\b[^.]{0,40}\b(?:conversation|session|chat|thread)\b/i,
  /\b(?:conversation|session|chat|thread)\b[^.]{0,32}\b(?:title|name)\b/i,
  /\bsummarize\b[^.]{0,60}\b(?:title|heading)\b/i,
];

/**
 * How a harness asks whether a call may run. These requests expect a verdict, not an answer to the task,
 * so an echo of the prompt reads as a refusal in the harness.
 */
const PERMISSION_PATTERNS: readonly RegExp[] = [
  /\b(?:is|was|should|would|does)\b[^.]{0,48}\b(?:allowed|permitted|approved|acceptable|safe to run)\b/i,
  /\bjudge whether\b[\s\S]{0,200}\b(?:allow|deny|permit|approve|reject)\b/i,
  /\bpermission (?:request|decision|classifier|prompt|check)\b/i,
  /\bauto[- ]?(?:mode|approval)\b[^.]{0,40}\bclassifier\b/i,
  /\b(?:allow|deny|approve|reject)\b[^.]{0,40}\b(?:tool call|tool use|command|action)\b/i,
];

const ROLE_PREFIX = /^\s*(?:user|assistant|system|human|agent)\s*:\s*/i;
const MARKUP_LINE = /^\s*[<{[]/;
const TITLE_LIMIT = 60;

/**
 * The built-in answer to a harness side request, or undefined when the request is not one.
 * A matching rule answers first, so a seed overrides these by matching or by turning them off.
 * A request that constrains its output keeps that shape, so the default for the shape answers instead.
 */
export function harnessReply(
  request: AIRequest,
  answers: HarnessAnswers,
): { kind: DefaultKind; events: ReplyEvent[] } | undefined {
  if ((request.task ?? "text") !== "text") return undefined;
  if (request.output !== undefined) return undefined;
  if (currentTurn(request).forcedTool !== undefined) return undefined;

  if (answers.title.enabled && isTitleRequest(request)) {
    return { kind: "harness_title", events: answerOf(answers.title.reply, titleFrom(request)) };
  }
  if (answers.permission.enabled && isPermissionRequest(request)) {
    return { kind: "harness_permission", events: answerOf(answers.permission.reply, "allow") };
  }
  return undefined;
}

function isTitleRequest(request: AIRequest): boolean {
  const text = inspectionText(request);
  if (text === "") return false;
  if (!TITLE_PATTERNS.some((pattern) => pattern.test(text))) return false;
  return request.tools.length === 0;
}

function isPermissionRequest(request: AIRequest): boolean {
  const text = inspectionText(request);
  return text !== "" && PERMISSION_PATTERNS.some((pattern) => pattern.test(text));
}

/** The text a side request asks about: its instructions, then the text of its last user message. */
function inspectionText(request: AIRequest): string {
  const system = request.messages
    .filter((message) => message.role === "system" || message.role === "developer")
    .flatMap((message) => message.parts)
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
  const user = [...request.messages].reverse().find((message) => message.role === "user");
  const latest = (user?.parts ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
  return `${system}\n${latest}`.trim();
}

function answerOf(reply: RuleReplyEvent[] | undefined, fallback: string): ReplyEvent[] {
  if (!reply || reply.length === 0) return [{ type: "text", text: fallback }];
  return reply.map((event) => ({ type: "text", text: "text" in event ? event.text : fallback }));
}

/**
 * A deterministic title taken from the first line of the conversation the request carries, so every run of the
 * same request names the session the same way. Markup lines and role prefixes are dropped.
 */
export function titleFrom(request: AIRequest): string {
  const lines = conversationText(request)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !MARKUP_LINE.test(line))
    .map((line) => line.replace(ROLE_PREFIX, ""))
    .filter((line) => line !== "");

  const first = lines[0] ?? "New session";
  const collapsed = first.replace(/\s+/g, " ").replace(/[\s.,;:!?-]+$/, "");
  const clipped =
    collapsed.length <= TITLE_LIMIT
      ? collapsed
      : (() => {
          const cut = collapsed.slice(0, TITLE_LIMIT);
          const boundary = cut.lastIndexOf(" ");
          return boundary > 0 ? cut.slice(0, boundary) : cut;
        })();
  return clipped === "" ? "New session" : clipped.charAt(0).toUpperCase() + clipped.slice(1);
}

/** Every text part of the conversation in message order, without the instructions the harness adds. */
function conversationText(request: AIRequest): string {
  return request.messages
    .filter((message) => message.role !== "system" && message.role !== "developer")
    .flatMap((message) => message.parts)
    .map((part) => (part.type === "text" ? part.text : ""))
    .filter((text) => text !== "")
    .join("\n");
}
