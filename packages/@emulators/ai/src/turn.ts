import { AiRequestError } from "./errors.js";
import type { AIRequest, FilePart, InputPart, Message, ToolDefinition, ToolOutcome } from "./types.js";

type TextPart = Extract<InputPart, { type: "text" }>;
type ToolResult = Extract<InputPart, { type: "tool_result" }>;

/** What one request asks the model to answer. */
export interface Turn {
  /** Text of the latest user message, excluding tool results. */
  text: string;
  /** Attachments on the latest user message and inside the tool results sent since the last assistant message. */
  files: FilePart[];
  /** Tool results sent since the last assistant message. */
  toolResults: ToolResult[];
  /** The tool result the request ends on, set only when no user message follows it. */
  pendingResult?: ToolResult;
  /** The tool a forced tool choice resolves to. */
  forcedTool?: ToolDefinition;
}

/**
 * Derives the turn a request asks to be answered, so rule matching and defaults read the same text, files, and tool results.
 * Throws the client error for a tool choice that forces a tool the request never declared.
 */
export function currentTurn(request: AIRequest): Turn {
  const { messages, tools, toolChoice } = request;
  const roles = messages.map((message) => message.role);
  const user: Message | undefined = messages[roles.lastIndexOf("user")];
  const continuation = messages.slice(roles.lastIndexOf("assistant") + 1);
  const attached = [...(user ? [user] : []), ...continuation.filter((message) => message.role === "tool")];
  const pendingResult = messages.at(-1)?.parts.filter(isToolResult).at(-1);
  const toolResults = continuation.flatMap((message) => message.parts.filter(isToolResult));
  const forcedTool =
    typeof toolChoice === "object"
      ? tools.find((tool) => tool.name === toolChoice.name)
      : toolChoice === "required"
        ? tools[0]
        : undefined;
  if (!forcedTool && toolChoice !== "auto" && toolChoice !== "none") {
    throw new AiRequestError("Forced tool choice requires a declared tool.", "tool_choice");
  }
  return {
    text: (user?.parts ?? [])
      .filter(isText)
      .map((part) => part.text)
      .join(""),
    files: attached.flatMap((message) => message.parts.filter(isFile)),
    toolResults,
    ...(pendingResult ? { pendingResult } : {}),
    ...(forcedTool ? { forcedTool } : {}),
  };
}

/** The outcome of the last tool result of the turn, read only when a rule branches on it. */
export function turnResult(turn: Turn): ToolOutcome | undefined {
  const last = turn.pendingResult ?? turn.toolResults.at(-1);
  return last ? toolOutcome(last) : undefined;
}

/** Characters at each end of a tool result that the emulator examines for an exit status and a refusal phrase. */
const RESULT_SCAN_LIMIT = 8192;

/** Separators that may sit between an exit-status key and its value, such as a quote, a colon, and a space. */
const SEPARATORS = new Set(['"', "'", ":", "=", " ", "\t", "\n", "\r", "\f", "\v"]);

/** At most this many separators are read after a key, so a long run of them cannot slow the scan. */
const SEPARATOR_LIMIT = 8;

/**
 * Keys that report an exit status, in lowercase. The scan compares each key at each word start, which is linear in
 * the scanned text and leaves no pattern able to backtrack.
 */
const EXIT_KEYS = [
  "exited with code",
  "exited with status",
  "exit with code",
  "exit with status",
  "exit status",
  "exit code",
  "exit_status",
  "exit-status",
  "exit_code",
  "exitcode",
];

/** Phrases a harness uses when it never ran the call, such as a refused permission or an approval requirement. */
const BLOCKED =
  /\b(?:permission|approval|access)\b[^.]{0,48}\b(?:denied|refused|rejected|required|not granted)\b|\bdenied\b[^.]{0,32}\bpermission\b|\bnot (?:allowed|permitted)\b|\boperation not permitted\b|\bblocked by\b|\bauto-?denied\b|\b(?:user|policy|hook)\b[^.]{0,24}\b(?:denied|rejected|refused)\b|\brefus(?:ed|al)\b[^.]{0,24}\b(?:by the user|by policy)\b/i;

/**
 * Reads one tool result: an exit status the text reported decides pass or fail, a refused call that reported none
 * is blocked, any other failed call is an error, and a call that reported nothing wrong passed.
 * Only the first and last RESULT_SCAN_LIMIT characters are examined, so a long result costs a bounded amount.
 */
export function toolOutcome(result: ToolResult): ToolOutcome {
  const output = (result.output ?? "").trim();
  const slices = scannedSlices(output);

  for (const slice of slices) {
    const exit = readExitStatus(slice);
    if (exit !== undefined) return { status: exit === 0 ? "pass" : "fail", exit, output };
  }
  if (result.isError === true) {
    return { status: slices.some((slice) => BLOCKED.test(slice)) ? "blocked" : "error", output };
  }
  return { status: "pass", output };
}

/** The head of a result, and its tail too when it is longer than one scan, so a late exit status is still read. */
function scannedSlices(output: string): string[] {
  if (output.length <= RESULT_SCAN_LIMIT) return [output];
  return [output.slice(0, RESULT_SCAN_LIMIT), output.slice(-RESULT_SCAN_LIMIT)];
}

/** The exit status the text reports, found in one left-to-right pass with no pattern that can backtrack. */
function readExitStatus(text: string): number | undefined {
  const lower = text.toLowerCase().replace(/\s+/g, " ");
  for (let index = 0; index < lower.length; index += 1) {
    if (index > 0 && isWordCharacter(lower.charCodeAt(index - 1))) continue;
    for (const key of EXIT_KEYS) {
      if (!lower.startsWith(key, index)) continue;
      const value = readIntegerAfter(lower, index + key.length);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

/** The integer that follows a key once separators are skipped, or undefined when no integer follows it. */
function readIntegerAfter(text: string, start: number): number | undefined {
  let index = start;
  let separators = 0;
  while (index < text.length && separators < SEPARATOR_LIMIT && SEPARATORS.has(text[index] as string)) {
    index += 1;
    separators += 1;
  }
  const begin = index;
  while (index < text.length && isDigit(text.charCodeAt(index)) && index - begin < 9) index += 1;
  if (index === begin) return undefined;
  return Number(text.slice(begin, index));
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isWordCharacter(code: number): boolean {
  return isDigit(code) || (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || code === 95;
}

function isText(part: InputPart): part is TextPart {
  return part.type === "text";
}

function isFile(part: InputPart): part is FilePart {
  return part.type === "file";
}

function isToolResult(part: InputPart): part is ToolResult {
  return part.type === "tool_result";
}
