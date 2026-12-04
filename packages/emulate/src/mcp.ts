import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import type { Command, Option } from "commander";
import { createProgram } from "./program.js";
import { isObject, McpSession } from "./mcp-session.js";
import { CANCELLED, serveStdio, type ToolCallContext } from "./mcp-transport.js";

type Tool = {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    additionalProperties: false;
    required?: string[];
  };
};
type CallToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: { stdout: string; stderr: string; exitCode: number | null };
  isError: boolean;
};
type Binding = { option: Option; type: "string" | "boolean" };
type CommandTool = { tool: Tool; path: string[]; bindings: Map<string, Binding> };

const INSTRUCTIONS =
  "Tools run the emulate CLI. Start owns one emulator process until stop or this MCP connection closes.";
const PARALLEL_COMMANDS = new Set(["list"]);

function discover(program: Command): CommandTool[] {
  const tools: CommandTool[] = [];
  function visit(command: Command, parents: Command[], path: string[]) {
    if (command.registeredArguments.length)
      throw new Error(`MCP does not support positional arguments: ${path.join(" ")}`);
    const chain = [...parents, command];
    if (
      Reflect.get(command, "_executableHandler") ||
      (command.commands.length && Reflect.get(command, "_actionHandler"))
    )
      throw new Error(`Unsupported MCP command form: ${path.join(" ")}`);
    if (command.commands.length) {
      for (const child of command.commands) visit(child, chain, [...path, child.name()]);
      return;
    }
    const bindings = new Map<string, Binding>();
    const properties: Record<
      string,
      { type: "string" | "boolean"; description: string; default?: string | boolean; enum?: string[] }
    > = Object.create(null);
    const required: string[] = [];
    for (const parent of chain) {
      for (const option of parent.options) {
        if (["--help", "--version"].includes(option.long ?? "")) continue;
        const name = option.attributeName();
        if (!option.long || option.optional || option.variadic || bindings.has(name))
          throw new Error(`Unsupported MCP option for ${path.join(" ")}: ${option.flags}`);
        const type = option.required ? "string" : "boolean";
        const defaultValue = parent.getOptionValue(name);
        if (defaultValue !== undefined && typeof defaultValue !== type)
          throw new Error(`Unsupported MCP default for ${path.join(" ")}: ${option.flags}`);
        bindings.set(name, { option, type });
        properties[name] = { type, description: option.description };
        if (defaultValue !== undefined) properties[name].default = defaultValue;
        if (option.argChoices) properties[name].enum = option.argChoices;
        if (option.mandatory && defaultValue === undefined && !option.envVar) required.push(name);
      }
    }
    const name = path.join("_");
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(name) || name === "stop" || tools.some((entry) => entry.tool.name === name))
      throw new Error(`Conflicting or unsupported MCP tool name: ${name}`);
    tools.push({
      path,
      bindings,
      tool: {
        name,
        description: command.description(),
        inputSchema: {
          type: "object",
          properties,
          additionalProperties: false,
          ...(required.length ? { required } : {}),
        },
      },
    });
  }
  for (const command of program.commands) visit(command, [program], [command.name()]);
  return tools;
}

export function result(stdout: string, stderr = "", exitCode: number | null = 0): CallToolResult {
  const redact = (text: string) =>
    stripVTControlCharacters(text).replace(/https?:\/\/[^\s]+/gi, (value) => {
      try {
        const url = new URL(value);
        const original = url.href;
        url.username = "";
        url.password = "";
        for (const key of [...url.searchParams.keys()])
          if (
            /token|secret|password|credential|signature|session|cookie|(?:api|private)[_-]?key|^(?:auth|authorization|key|code|sig)$/i.test(
              key,
            )
          )
            url.searchParams.set(key, "[redacted]");
        return url.href === original ? value : url.href;
      } catch {
        return value;
      }
    });
  stdout = redact(stdout);
  stderr = redact(stderr);
  const text = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n\n") || "(no output)";
  return {
    content: [{ type: "text", text }],
    structuredContent: { stdout, stderr, exitCode },
    isError: exitCode !== null && exitCode !== 0,
  };
}

export async function startMcpServer(): Promise<void> {
  const commands = discover(createProgram());
  const stopTool: Tool = {
    name: "stop",
    description: "Stop this connection's emulator run, including a pending start. A later start can create a new run.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  };
  type Run = { close(): Promise<CallToolResult>; response: Promise<CallToolResult> };
  const session = new McpSession();
  const children = new Set<Run>();
  let active: Run | undefined;
  let pendingStop: Promise<void> | undefined;
  let calls = 0;
  let lastStop = 0;
  let exclusiveBusy = false;
  const exclusiveQueue: Array<() => void> = [];
  let closing = false;

  function acquireExclusive(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (!exclusiveBusy) {
      exclusiveBusy = true;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const wake = () => {
        signal.removeEventListener("abort", onAbort);
        resolve(true);
      };
      const onAbort = () => {
        const index = exclusiveQueue.indexOf(wake);
        if (index >= 0) exclusiveQueue.splice(index, 1);
        resolve(false);
      };
      exclusiveQueue.push(wake);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  function releaseExclusive(): void {
    const next = exclusiveQueue.shift();
    if (next) next();
    else exclusiveBusy = false;
  }

  function launch(argv: string[], starting: boolean, context: ToolCallContext): Run {
    const env: NodeJS.ProcessEnv = { ...process.env, CI: "1", NO_COLOR: "1" };
    delete env.FORCE_COLOR;
    const child = spawn(process.execPath, [fileURLToPath(new URL("./index.js", import.meta.url)), ...argv], {
      env,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let failure: string | undefined;
    let ready = false;
    let stopping: Promise<CallToolResult> | undefined;
    let detach = () => {};
    let resolveResponse!: (value: CallToolResult) => void;
    let resolveExit!: (value: CallToolResult) => void;
    const response = new Promise<CallToolResult>((resolve) => {
      resolveResponse = resolve;
    });
    const exited = new Promise<CallToolResult>((resolve) => {
      resolveExit = resolve;
    });
    const timer = setTimeout(() => {
      failure = "CLI command timed out";
      void run.close();
    }, 30000);
    const finish = (code: number | null, signal?: NodeJS.Signals | null) => {
      detach();
      clearTimeout(timer);
      const exitCode = stopping && signal === "SIGTERM" ? 0 : (code ?? 1);
      const value = result(stdout, [stderr, failure].filter(Boolean).join("\n"), failure ? 1 : exitCode);
      resolveExit(value);
      resolveResponse(
        starting && !ready && !value.isError ? result(stdout, "Emulator startup stopped before readiness", 1) : value,
      );
      children.delete(run);
      if (active === run) active = undefined;
    };
    child.stdout!.on("data", (data: Buffer) => {
      stdout = (stdout + data.toString()).slice(-131072);
      if (starting) process.stderr.write(data);
    });
    child.stderr!.on("data", (data: Buffer) => {
      stderr = (stderr + data.toString()).slice(-131072);
      if (starting) process.stderr.write(data);
    });
    child.once("error", (error) => {
      failure = error.message;
      finish(1);
    });
    child.once("close", finish);
    child.on("message", (message: unknown) => {
      if (!starting || stopping || ready || !isObject(message)) return;
      if (message.type === "emulate:ready" && typeof message.text === "string") {
        ready = true;
        clearTimeout(timer);
        resolveResponse(result(message.text, "", null));
      } else if (message.type === "emulate:error") {
        failure = String(message.error ?? "Emulator startup failed");
        void run.close();
      }
    });
    const run: Run = {
      response,
      close() {
        return (stopping ??= (async () => {
          clearTimeout(timer);
          if (child.exitCode === null && child.signalCode === null) {
            if (starting && child.connected)
              child.send({ type: "emulate:stop" }, (error) => {
                if (error) child.kill("SIGTERM");
              });
            else child.kill("SIGTERM");
          }
          const kill = setTimeout(() => {
            if (!child.pid) return;
            failure ??= "CLI did not stop within 8 seconds";
            if (process.platform === "win32") {
              const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
                stdio: "ignore",
                windowsHide: true,
              });
              killer.on("error", () => child.kill("SIGKILL"));
            } else {
              try {
                process.kill(-child.pid, "SIGKILL");
              } catch {
                child.kill("SIGKILL");
              }
            }
          }, 8000);
          try {
            return await exited;
          } finally {
            clearTimeout(kill);
          }
        })());
      },
    };
    children.add(run);
    context.setPhase("running");
    const abort = () => void run.close();
    if (context.signal.aborted) abort();
    else {
      context.signal.addEventListener("abort", abort, { once: true });
      detach = () => context.signal.removeEventListener("abort", abort);
    }
    return run;
  }

  // Stop stays outside the exclusive queue so it can always interrupt a pending start, but the
  // teardown it begins has to finish before the next start may check for an active run.
  async function stop() {
    const run = active;
    const teardown = (async () => {
      try {
        return await run?.close();
      } finally {
        if (active === run) active = undefined;
      }
    })();
    pendingStop = teardown.then(
      () => {},
      () => {},
    );
    const stopped = await teardown;
    return stopped?.isError ? stopped : result("Stopped the owned emulator run.");
  }

  async function call(
    name: string,
    args: Record<string, unknown>,
    context: ToolCallContext,
  ): Promise<CallToolResult | typeof CANCELLED> {
    try {
      if (closing) throw new Error("MCP server is closing");
      const order = ++calls;
      const entry = commands.find((entry) => entry.tool.name === name);
      if (!entry && name !== "stop") throw new Error(`Unknown tool: ${name}`);
      for (const [key, value] of Object.entries(args)) {
        const binding = entry?.bindings.get(key);
        if (!binding) throw new Error(`Unknown argument for ${name}: ${key}`);
        if (typeof value !== binding.type) throw new Error(`${key} must be a ${binding.type}`);
      }
      const argv = entry ? [...entry.path] : [];
      if (entry)
        for (const [key, value] of Object.entries(args)) {
          const { option, type } = entry.bindings.get(key)!;
          if (type === "string") argv.push(`${option.long}=${value}`);
          else if (value === !option.negate) argv.push(option.long!);
          else if (option.defaultValue !== undefined && value !== option.defaultValue)
            throw new Error(`${key} cannot override its CLI default without an opposing flag`);
        }
      if (name === "stop") {
        lastStop = order;
        context.setPhase("running");
        return await stop();
      }
      const execute = async () => {
        // A stop dispatched just ahead of this start tears the previous run down outside the
        // exclusive queue, so wait for that teardown before deciding a run is still active.
        if (name === "start" && pendingStop) await pendingStop;
        if (name === "start" && order < lastStop) throw new Error("Emulator startup stopped");
        if (name === "start" && active)
          throw new Error("An emulator run is already active. Call stop before starting again.");
        if (context.signal.aborted) return CANCELLED;
        const run = launch(argv, name === "start", context);
        if (name === "start") active = run;
        return await run.response;
      };
      if (PARALLEL_COMMANDS.has(name)) {
        context.setPhase("running");
        return await execute();
      }
      context.setPhase("queued");
      if (!(await acquireExclusive(context.signal))) return CANCELLED;
      try {
        context.setPhase("running");
        return await execute();
      } finally {
        releaseExclusive();
      }
    } catch (error) {
      if (context.signal.aborted) return CANCELLED;
      return result("", error instanceof Error ? error.message : String(error), 1);
    }
  }

  await serveStdio({
    stdin: process.stdin,
    stdout: process.stdout,
    session,
    instructions: INSTRUCTIONS,
    tools: () => [...commands.map((entry) => entry.tool), stopTool],
    isExemptFromLimit: (name) => name === "stop",
    callTool: (name, args, context) => call(name, args, context),
    onShutdown: () => {
      closing = true;
      return Promise.allSettled([...children].map((run) => run.close()));
    },
  });
}
