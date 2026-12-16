import { sampleBudget, sampleSchema } from "./defaults.js";
import { AiRequestError } from "./errors.js";
import type { AIRequest, Json, JsonSchema, ToolDefinition } from "./types.js";

/**
 * Property names that carry the command to run, strongest first. A declared tool is the request's shell tool
 * when one of its required parameters is named this way, whatever the tool itself is called.
 */
const COMMAND_NAMES = ["command", "cmd", "commandline", "command_line", "script", "argv", "args", "input", "code"];

/** Tool names and descriptions that read as a shell, used only to rank candidates the schemas already allow. */
const SHELL_NAME =
  /(?:^|[_\s-])(?:bash|sh|shell|zsh|pwsh|powershell|exec|execute|terminal|term|run|command)(?:$|[_\s-])/i;
const SHELL_TEXT = /\b(?:shell|bash|zsh|terminal|command|cmd|exec(?:ute)?|run(?:s)?)\b/i;

/** Parameters that read better holding a short summary of the command, such as the harness's own labels. */
const PROSE_NAMES = /^(?:description|justification|summary|reason|purpose|explanation|note|title)$/i;

const SUMMARY_LIMIT = 60;

/** The most parameters one run step fills, whichever tool schema it matches. */
const MAX_RUN_FIELDS = 64;

/** The command parameter a tool accepts, or undefined when the tool is not a shell tool. */
interface CommandParameter {
  name: string;
  /** The parameter holds one command line, or a program and its arguments. */
  kind: "line" | "argv";
  required: boolean;
  /** Names further down the vocabulary are weaker signals, so they rank lower. */
  rank: number;
}

/** The shell tool a request declares, picked by its parameter schema and description. */
export function shellTool(request: AIRequest, name?: string): ToolDefinition {
  if (name !== undefined) {
    const named = request.tools.find((tool) => tool.name === name);
    if (!named) {
      throw new AiRequestError(
        `The rule runs its command through the tool "${name}", which this request does not declare. Declared tools: ${declaredNames(request)}.`,
        "tools",
      );
    }
    return named;
  }

  let best: { tool: ToolDefinition; score: number } | undefined;
  for (const tool of request.tools) {
    const parameter = commandParameter(tool);
    if (!parameter) continue;
    if (!parameter.required && !SHELL_NAME.test(tool.name)) continue;
    const score = scoreOf(tool, parameter);
    if (best === undefined || score > best.score) best = { tool, score };
  }

  if (best === undefined || best.score < MINIMUM_SCORE) {
    throw new AiRequestError(
      request.tools.length === 0
        ? "The rule runs a command, but this request declares no tools. Name a tool with tools[].name on the request, or give the rule an explicit reply."
        : `The rule runs a command, but no declared tool takes one. Declared tools: ${declaredNames(request)}. Set "tool" on the run step to name the one to call.`,
      "tools",
    );
  }
  return best.tool;
}

/** The arguments a run step sends: every required parameter, with the command in the one the schema gives it. */
export function runArguments(
  tool: ToolDefinition,
  command: string,
  extra?: Record<string, Json>,
): Record<string, Json> {
  const parameter = commandParameter(tool);
  if (!parameter) {
    // A tool declared by name alone leaves no schema to read, so the seed's own tool name chooses the usual field.
    if (tool.parameters === undefined) return { command, ...extra };
    throw new AiRequestError(
      `The rule runs its command through the tool "${tool.name}", which declares no string parameter for a command.`,
      "tools",
    );
  }

  const schema = objectSchema(tool);
  const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
  const named = Array.isArray(schema.required) ? schema.required.filter((name) => typeof name === "string") : [];
  // A schema may name one parameter more than once, so the field count is over distinct names.
  const required = [...new Set(named)];
  if (required.length > MAX_RUN_FIELDS) {
    throw new AiRequestError(
      `The rule runs its command through the tool "${tool.name}", whose schema requires ${required.length} parameters. A run step fills at most ${MAX_RUN_FIELDS}.`,
      "tools",
    );
  }
  const args: Record<string, Json> = {};
  // One budget covers every argument this request samples, so the request's output bound holds across the fields.
  const budget = sampleBudget();

  for (const name of required) {
    const property = properties[name];
    if (name === parameter.name) {
      args[name] = commandValue(parameter, command);
    } else if (PROSE_NAMES.test(name) && isStringSchema(property)) {
      args[name] = summarize(command);
    } else {
      args[name] = sampleSchema(property ?? true, command, `tools.${tool.name}.parameters.properties.${name}`, budget);
    }
  }
  if (!Object.hasOwn(args, parameter.name)) args[parameter.name] = commandValue(parameter, command);

  for (const [key, value] of Object.entries(extra ?? {})) {
    if (Object.keys(properties).length > 0 && !Object.hasOwn(properties, key)) {
      throw new AiRequestError(
        `The run step sets "${key}", which the tool "${tool.name}" does not declare. Its parameters are ${Object.keys(properties).join(", ")}.`,
        "arguments",
      );
    }
    args[key] = value;
  }
  return args;
}

/** A command parameter that this tool schema accepts, or undefined when the tool is not a shell tool. */
function commandParameter(tool: ToolDefinition): CommandParameter | undefined {
  const schema = objectSchema(tool);
  const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const requiredNames = Object.keys(properties).filter((name) => required.has(name));

  for (const [rank, name] of COMMAND_NAMES.entries()) {
    for (const [kind, accepts] of [
      ["line", isStringSchema],
      ["argv", isArgvSchema],
    ] as const) {
      if (!requiredNames.includes(name) || !accepts(properties[name])) continue;
      return { name, kind, required: true, rank };
    }
  }

  for (const [rank, name] of COMMAND_NAMES.entries()) {
    for (const [kind, accepts] of [
      ["line", isStringSchema],
      ["argv", isArgvSchema],
    ] as const) {
      if (!Object.hasOwn(properties, name) || !accepts(properties[name])) continue;
      return { name, kind, required: false, rank };
    }
  }
  return undefined;
}

/** Minimum score a tool needs before the emulator treats it as the request's shell tool. */
const MINIMUM_SCORE = 8;

/**
 * A required command parameter names a shell tool on its own. Later vocabulary names, a matching tool name,
 * and a description that mentions running commands each raise the score of an otherwise plausible candidate.
 */
function scoreOf(tool: ToolDefinition, parameter: CommandParameter): number {
  const base = 9 - parameter.rank;
  return (
    base +
    (parameter.required ? 2 : 0) +
    (SHELL_NAME.test(tool.name) ? 3 : 0) +
    (tool.description !== undefined && SHELL_TEXT.test(tool.description) ? 2 : 0) +
    (parameter.kind === "argv" ? 1 : 0)
  );
}

/** The tool's parameter schema read as the object its call arguments must be. */
function objectSchema(tool: ToolDefinition): { properties?: Json; required?: Json } {
  const parameters = tool.parameters;
  if (parameters === undefined || parameters === true) return {};
  if (parameters === false) return {};
  return parameters;
}

function isStringSchema(schema: JsonSchema | undefined): boolean {
  if (schema === undefined || typeof schema === "boolean") return false;
  const type = schema.type;
  return (
    type === "string" ||
    (Array.isArray(type) && type.includes("string")) ||
    (type === undefined && schema.enum !== undefined)
  );
}

function isArgvSchema(schema: JsonSchema | undefined): boolean {
  if (schema === undefined || typeof schema === "boolean") return false;
  if (schema.type !== "array") return false;
  const items = schema.items;
  if (items === undefined || typeof items === "boolean") return items === undefined;
  if (typeof items !== "object" || items === null || Array.isArray(items)) return false;
  const type = items.type;
  return type === "string" || (Array.isArray(type) && type.includes("string"));
}

/** The value that puts a command in a command parameter: one line, or a shell and its argument. */
function commandValue(parameter: CommandParameter, command: string): Json {
  return parameter.kind === "line" ? command : ["sh", "-lc", command];
}

/** A short, stable description of a command for parameters that ask what the call does. */
export function summarize(command: string): string {
  const text = command
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "");
  if (text === undefined) return "";
  const collapsed = text.replace(/\s+/g, " ");
  if (collapsed.length <= SUMMARY_LIMIT) return collapsed;
  const cut = collapsed.slice(0, SUMMARY_LIMIT);
  const boundary = cut.lastIndexOf(" ");
  return boundary > 0 ? cut.slice(0, boundary) : cut;
}

function declaredNames(request: AIRequest): string {
  return request.tools.length === 0 ? "none" : request.tools.map((tool) => tool.name).join(", ");
}
