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
  /** The outcome of the last tool result of the turn, read from its exit status and its text. */
  result?: ToolOutcome;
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
  const lastResult = pendingResult ?? toolResults.at(-1);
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
    ...(lastResult ? { result: toolOutcome(lastResult) } : {}),
    ...(forcedTool ? { forcedTool } : {}),
  };
}

/** Exit statuses harnesses report in result text, such as `Exit code 3`, `Command exited with code 3`, or `exit_code: 3`. */
const EXIT_STATUS = /\b(?:exit(?:ed)?\s+(?:with\s+)?(?:code|status)|exit_?code)\s*[:=]?\s*(\d+)/i;

/** Phrases a harness uses when it never ran the call, such as a refused permission or an approval requirement. */
const BLOCKED =
  /\b(?:permission|approval|access)\b[^.]{0,48}\b(?:denied|refused|rejected|required|not granted)\b|\bdenied\b[^.]{0,32}\bpermission\b|\bnot (?:allowed|permitted)\b|\boperation not permitted\b|\bblocked by\b|\bauto-?denied\b|\b(?:user|policy|hook)\b[^.]{0,24}\b(?:denied|rejected|refused)\b|\brefus(?:ed|al)\b[^.]{0,24}\b(?:by the user|by policy)\b/i;

/**
 * Reads one tool result: an exit status the text reported decides pass or fail, a refused call that reported none
 * is blocked, any other failed call is an error, and a call that reported nothing wrong passed.
 */
export function toolOutcome(result: ToolResult): ToolOutcome {
  const output = (result.output ?? "").trim();
  const exit = EXIT_STATUS.exec(output);
  if (exit) {
    const status = Number(exit[1]);
    return { status: status === 0 ? "pass" : "fail", exit: status, output };
  }
  if (result.isError === true) {
    return { status: BLOCKED.test(output) ? "blocked" : "error", output };
  }
  return { status: "pass", output };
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
