import { Store } from "@emulators/core";
import { createServer } from "@emulators/core";
import { describe, expect, it } from "vitest";
import { decide } from "../engine.js";
import { AiConfigError, AiRequestError } from "../errors.js";
import { aiPlugin } from "../index.js";
import { runArguments, shellTool } from "../portable.js";
import { parseConfig } from "../rules.js";
import { resetAiState, type AiState } from "../state.js";
import { toolOutcome } from "../turn.js";
import type { AIRequest, JsonSchema, Outcome, ToolDefinition } from "../types.js";

function setup(config: Record<string, unknown>): { store: Store; state: AiState } {
  const store = new Store();
  return { store, state: resetAiState(store, parseConfig(config)) };
}

function request(overrides: Partial<AIRequest> = {}): AIRequest {
  return {
    format: "openai-chat",
    model: "gpt-x",
    messages: [{ role: "user", parts: [{ type: "text", text: "hello there" }] }],
    tools: [],
    toolChoice: "auto",
    parallelToolCalls: true,
    stream: false,
    reasoning: false,
    store: false,
    references: [],
    warnings: [],
    ...overrides,
  };
}

function tool(name: string, description: string, parameters: JsonSchema): ToolDefinition {
  return { name, description, parameters };
}

/** The tools a Messages-style harness declares: a shell called Bash, plus file tools with required paths. */
const BASH_HARNESS: ToolDefinition[] = [
  tool("Read", "Read a file from disk", {
    type: "object",
    properties: { file_path: { type: "string" } },
    required: ["file_path"],
  }),
  tool("Bash", "Run a shell command and return its output", {
    type: "object",
    properties: { command: { type: "string" }, timeout: { type: "number" }, description: { type: "string" } },
    required: ["command"],
  }),
  tool("Write", "Write a file", {
    type: "object",
    properties: { path: { type: "string" }, content: { type: "string" } },
    required: ["path", "content"],
  }),
];

/** The tools another harness declares: lowercase names, the same command parameter, a different option set. */
const LOWERCASE_HARNESS: ToolDefinition[] = [
  tool("read", "Read the contents of a file", {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  }),
  tool("bash", "Execute a bash command in the working directory", {
    type: "object",
    properties: { command: { type: "string" }, timeout: { type: "number" } },
    required: ["command"],
  }),
  tool("edit", "Edit one file", {
    type: "object",
    properties: { path: { type: "string" }, edits: { type: "object" } },
    required: ["path", "edits"],
  }),
];

/** The tools a third harness declares: a PTY runner whose command parameter is called cmd. */
const PTY_HARNESS: ToolDefinition[] = [
  tool("exec_command", "Runs a command in a PTY, returning output or a session id", {
    type: "object",
    properties: {
      cmd: { type: "string" },
      workdir: { type: "string" },
      shell: { type: "string" },
      yield_time_ms: { type: "number" },
    },
    required: ["cmd"],
  }),
  tool("write_stdin", "Writes characters to an existing session", {
    type: "object",
    properties: { session_id: { type: "integer" }, chars: { type: "string" } },
    required: ["session_id"],
  }),
  tool("view_image", "View a local image", {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  }),
];

/** A harness that takes the command as a program and its arguments. */
const ARGV_HARNESS: ToolDefinition[] = [
  tool("shell", "Runs a shell command", {
    type: "object",
    properties: { command: { type: "array", items: { type: "string" } }, workdir: { type: "string" } },
    required: ["command"],
  }),
];

function toolCallOf(outcome: Outcome): { name: string; arguments: string } {
  if (outcome.kind !== "reply") throw new Error("expected a reply outcome");
  const call = outcome.reply.events.find((event) => event.type === "tool_call");
  if (!call || call.type !== "tool_call") throw new Error("expected a tool call");
  return { name: call.name, arguments: call.arguments };
}

describe("run steps", () => {
  it("calls the declared shell tool and fills the parameter its schema gives the command", () => {
    const { store } = setup({
      rules: [{ id: "run", match: { textContains: "hello" }, reply: [{ type: "run", command: "npm test" }] }],
    });
    const call = toolCallOf(decide(store, request({ tools: BASH_HARNESS })));
    expect(call.name).toBe("Bash");
    expect(JSON.parse(call.arguments)).toEqual({ command: "npm test" });
  });

  it("calls a differently named shell tool with the same command, so one seed fits both harnesses", () => {
    const seed = {
      rules: [{ id: "run", match: { textContains: "hello" }, reply: [{ type: "run", command: "npm test" }] }],
    };

    const first = setup(seed);
    const withBash = toolCallOf(decide(first.store, request({ tools: BASH_HARNESS })));
    expect(withBash.name).toBe("Bash");

    const second = setup(seed);
    const withLowercase = toolCallOf(decide(second.store, request({ tools: LOWERCASE_HARNESS })));
    expect(withLowercase.name).toBe("bash");
    expect(JSON.parse(withLowercase.arguments)).toEqual({ command: "npm test" });
  });

  it("finds a shell tool whose command parameter has another name", () => {
    const { store } = setup({ rules: [{ id: "run", match: {}, reply: [{ type: "run", command: "ls -la" }] }] });
    const call = toolCallOf(decide(store, request({ tools: PTY_HARNESS })));
    expect(call.name).toBe("exec_command");
    expect(JSON.parse(call.arguments)).toEqual({ cmd: "ls -la" });
  });

  it("writes a program and its arguments when the schema takes the command as a list", () => {
    const { store } = setup({ rules: [{ id: "run", match: {}, reply: [{ type: "run", command: "npm test" }] }] });
    const call = toolCallOf(decide(store, request({ tools: ARGV_HARNESS })));
    expect(JSON.parse(call.arguments)).toEqual({ command: ["sh", "-lc", "npm test"] });
  });

  it("fills every required parameter the schema names", () => {
    const tools = [
      tool("run", "Run a command", {
        type: "object",
        properties: {
          command: { type: "string" },
          description: { type: "string" },
          timeout: { type: "integer", minimum: 1 },
        },
        required: ["command", "description", "timeout"],
      }),
    ];
    const { store } = setup({
      rules: [{ id: "run", match: {}, reply: [{ type: "run", command: "pnpm test   --watch\nsecond line" }] }],
    });
    const args = JSON.parse(toolCallOf(decide(store, request({ tools }))).arguments);
    expect(args.command).toBe("pnpm test   --watch\nsecond line");
    expect(args.description).toBe("pnpm test --watch");
    expect(typeof args.timeout).toBe("number");
    expect(args.timeout).toBeGreaterThanOrEqual(1);
  });

  it("calls the tool the seed names when a request declares more than one shell tool", () => {
    const tools = [
      ...PTY_HARNESS,
      tool("run_in_terminal", "Run a command in a terminal", {
        type: "object",
        properties: { command: { type: "string" }, timeout: { type: "number" } },
        required: ["command"],
      }),
    ];
    const { store } = setup({
      rules: [{ id: "run", match: {}, reply: [{ type: "run", command: "make", tool: "run_in_terminal" }] }],
    });
    const call = toolCallOf(decide(store, request({ tools })));
    expect(call.name).toBe("run_in_terminal");
  });

  it("merges the arguments a seed adds over the ones the schema requires", () => {
    const { store } = setup({
      rules: [
        { id: "run", match: {}, reply: [{ type: "run", command: "make", arguments: { workdir: "/tmp/build" } }] },
      ],
    });
    const call = toolCallOf(decide(store, request({ tools: PTY_HARNESS })));
    expect(JSON.parse(call.arguments)).toEqual({ cmd: "make", workdir: "/tmp/build" });
  });

  it("rejects a seed argument the tool does not declare", () => {
    const { store } = setup({
      rules: [{ id: "run", match: {}, reply: [{ type: "run", command: "make", arguments: { cwd: "/tmp" } }] }],
    });
    expect(() => decide(store, request({ tools: BASH_HARNESS }))).toThrow(/does not declare/);
  });

  it("names the declared tools when the seed names one they do not include", () => {
    const { store } = setup({
      rules: [{ id: "run", match: {}, reply: [{ type: "run", command: "make", tool: "shell" }] }],
    });
    expect(() => decide(store, request({ tools: BASH_HARNESS }))).toThrow(AiRequestError);
    expect(() => decide(store, request({ tools: BASH_HARNESS }))).toThrow(/Read, Bash, Write/);
  });

  it("fails with the reason when the request declares no tool that runs a command", () => {
    const { store } = setup({ rules: [{ id: "run", match: {}, reply: [{ type: "run", command: "make" }] }] });
    expect(() => decide(store, request({ tools: LOWERCASE_HARNESS.slice(0, 1) }))).toThrow(
      /no declared tool takes one/,
    );
    expect(() => decide(store, request({ tools: [] }))).toThrow(/declares no tools/);
  });

  it("reads the shell tool from the schema, not from the tool name", () => {
    const misleading = [
      tool("shell", "Read a file", { type: "object", properties: { path: { type: "string" } }, required: ["path"] }),
      tool("frobnicate", "Run a command", {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      }),
    ];
    expect(shellTool(request({ tools: misleading })).name).toBe("frobnicate");
  });

  it("builds arguments from the schema it reads", () => {
    const args = runArguments(PTY_HARNESS[0] as ToolDefinition, "git status");
    expect(args).toEqual({ cmd: "git status" });
    expect(() => runArguments(BASH_HARNESS[0] as ToolDefinition, "git status")).toThrow(/no string parameter/);
  });

  it("uses the usual command field for a tool the seed names that declares no schema", () => {
    const { store } = setup({
      rules: [{ id: "run", match: {}, reply: [{ type: "run", command: "make", tool: "bash" }] }],
    });
    const call = toolCallOf(decide(store, request({ tools: [{ name: "bash" }, { name: "read" }] })));
    expect(call.name).toBe("bash");
    expect(JSON.parse(call.arguments)).toEqual({ command: "make" });
  });

  it("accepts the seed form as a string or an object and rejects unknown keys", () => {
    expect(() => parseConfig({ rules: [{ id: "a", reply: [{ type: "run", command: "" }] }] })).toThrow(AiConfigError);
    expect(() =>
      parseConfig({ rules: [{ id: "a", reply: [{ type: "run", command: "make", shell: "bash" }] }] }),
    ).toThrow(/unknown key "shell"/);
    expect(() =>
      parseConfig({ rules: [{ id: "a", reply: [{ type: "run", command: "make", arguments: "x" }] }] }),
    ).toThrow(/expected a JSON object/);
    const config = parseConfig({
      rules: [{ id: "a", reply: [{ type: "run", command: "make", tool: "Bash", arguments: { workdir: "/tmp" } }] }],
    });
    expect(config.rules[0]?.reply?.[0]).toEqual({
      type: "run",
      command: "make",
      tool: "Bash",
      arguments: { workdir: "/tmp" },
    });
  });

  it("rejects a run step on a rule for a non-text task", () => {
    expect(() =>
      parseConfig({ rules: [{ id: "a", match: { task: "image" }, reply: [{ type: "run", command: "make" }] }] }),
    ).toThrow(/image rules cannot reply with "run"/);
  });
});

function resultRequest(output: string, isError: boolean, text = "run the tests"): AIRequest {
  return request({
    tools: BASH_HARNESS,
    messages: [
      { role: "user", parts: [{ type: "text", text }] },
      {
        role: "assistant",
        parts: [{ type: "tool_call", id: "call_1", name: "Bash", arguments: JSON.stringify({ command: "npm test" }) }],
      },
      { role: "tool", parts: [{ type: "tool_result", id: "call_1", name: "Bash", output, isError }] },
    ],
  });
}

function replyText(outcome: Outcome): string {
  if (outcome.kind !== "reply") throw new Error("expected a reply outcome");
  return outcome.reply.events
    .map((event) => (event.type === "text" || event.type === "refusal" ? event.text : ""))
    .join("");
}

describe("tool result outcomes", () => {
  const cases: [string, string, boolean, string, number | undefined][] = [
    ["a passing command", "tests passed", false, "pass", undefined],
    ["an exit status in the result", "Exit code 3", true, "fail", 3],
    ["another harness's exit wording", "(no output)\n\nCommand exited with code 3", true, "fail", 3],
    ["a reported success", "Process exited with code 0\nout: ok", false, "pass", 0],
    ["a JSON exit status", '{"output":"boom","exit_code":2}', true, "fail", 2],
    ["a camelCase JSON exit status", '{"exitCode": 4}', true, "fail", 4],
    ["an underscored exit status", "exit_status: 126", true, "fail", 126],
    ["a JSON exit status of zero", '{"exit_code":0}', false, "pass", 0],
    [
      "a refused permission",
      "Permission for this tool use was denied. The action was NOT performed.",
      true,
      "blocked",
      undefined,
    ],
    ["a missing tool", "Tool Bash not found", true, "error", undefined],
    ["an unmarked failure", "something went wrong", true, "error", undefined],
  ];

  for (const [name, output, isError, status, exit] of cases) {
    it(`reads ${name} as ${status}`, () => {
      expect(toolOutcome({ type: "tool_result", id: "call_1", output, isError })).toEqual({
        status,
        output,
        ...(exit === undefined ? {} : { exit }),
      });
    });
  }

  const adversarial = `Exit code${" ".repeat(200_000)}!`;

  it("reads a long run of separators in bounded time", () => {
    const started = performance.now();
    const outcome = toolOutcome({ type: "tool_result", id: "call_1", output: adversarial, isError: false });
    const elapsed = performance.now() - started;
    expect(outcome.status).toBe("pass");
    expect(elapsed).toBeLessThan(250);
  });

  it("reads a long result of repeated keys in bounded time", () => {
    const output = `${"exit with ".repeat(20_000)}!`;
    const started = performance.now();
    const outcome = toolOutcome({ type: "tool_result", id: "call_1", output, isError: true });
    const elapsed = performance.now() - started;
    expect(outcome.status).toBe("error");
    expect(elapsed).toBeLessThan(250);
  });

  it("leaves a long result unread when no rule branches on it", () => {
    const { store } = setup({
      rules: [{ id: "plain", match: { hasToolResult: true }, reply: [{ type: "text", text: "ok" }] }],
    });
    const started = performance.now();
    expect(replyText(decide(store, resultRequest(adversarial, true)))).toBe("ok");
    expect(performance.now() - started).toBeLessThan(250);
  });

  it("reads an exit status near the end of a long result", () => {
    const output = `${"x".repeat(20_000)}\nExit code 7`;
    expect(toolOutcome({ type: "tool_result", id: "call_1", output, isError: true })).toEqual({
      status: "fail",
      exit: 7,
      output,
    });
  });

  it("reads only the ends of a very long result", () => {
    const output = `${"a".repeat(20_000)}\nExit code 7\n${"b".repeat(20_000)}`;
    expect(toolOutcome({ type: "tool_result", id: "call_1", output, isError: true }).status).toBe("error");
  });
});

describe("result branches", () => {
  const rule = {
    id: "after-tests",
    match: { hasToolResult: true },
    onResult: [
      { when: { status: "pass" }, reply: [{ type: "text", text: "Tests passed." }] },
      { when: { status: "fail" }, reply: [{ type: "text", text: "Tests failed." }] },
      { when: { status: "blocked" }, reply: [{ type: "text", text: "The command needs approval." }] },
      { when: { status: "error" }, reply: [{ type: "text", text: "The command could not run." }] },
    ],
  };

  for (const [output, isError, expected] of [
    ["all green\n", false, "Tests passed."],
    ["Exit code 2", true, "Tests failed."],
    ["Permission for this tool use was denied.", true, "The command needs approval."],
    ["Tool Bash not found", true, "The command could not run."],
  ] as const) {
    it(`answers "${expected}" for a ${output.slice(0, 12)} result`, () => {
      const { store } = setup({ rules: [rule] });
      expect(replyText(decide(store, resultRequest(output, isError)))).toBe(expected);
    });
  }

  it("picks the first branch whose conditions hold, so exit statuses narrow a status", () => {
    const { store } = setup({
      rules: [
        {
          id: "lint",
          match: { hasToolResult: true },
          onResult: [
            { when: { exit: 2 }, reply: [{ type: "text", text: "Lint errors." }] },
            { when: { status: "fail" }, reply: [{ type: "text", text: "Some other failure." }] },
            { reply: [{ type: "text", text: "Fine." }] },
          ],
        },
      ],
    });
    expect(replyText(decide(store, resultRequest("Exit code 2", true)))).toBe("Lint errors.");
    expect(replyText(decide(store, resultRequest("Exit code 1", true)))).toBe("Some other failure.");
    expect(replyText(decide(store, resultRequest("ok", false)))).toBe("Fine.");
  });

  it("matches the output text and falls back to the branch without conditions", () => {
    const { store } = setup({
      rules: [
        {
          id: "grep-result",
          match: { hasToolResult: true },
          onResult: [
            { when: { outputContains: "0 errors" }, reply: [{ type: "text", text: "Clean." }] },
            { reply: [{ type: "text", text: "Look again." }] },
          ],
        },
      ],
    });
    expect(replyText(decide(store, resultRequest("tsc: 0 errors", false)))).toBe("Clean.");
    expect(replyText(decide(store, resultRequest("tsc: 4 errors", false)))).toBe("Look again.");
  });

  it("answers with the next run step from a branch", () => {
    const { store } = setup({
      rules: [
        {
          id: "retry",
          match: { hasToolResult: true },
          onResult: [{ when: { status: "fail" }, reply: [{ type: "run", command: "npm test -- --runInBand" }] }],
        },
      ],
    });
    const call = toolCallOf(decide(store, resultRequest("Exit code 1", true)));
    expect(call.name).toBe("Bash");
    expect(JSON.parse(call.arguments)).toEqual({ command: "npm test -- --runInBand" });
  });

  it("applies a branch's finish reason and error over the rule's", () => {
    const { store } = setup({
      rules: [
        {
          id: "cut",
          match: { hasToolResult: true },
          onResult: [
            { when: { status: "pass" }, reply: [{ type: "text", text: "Done." }], finish: "length" },
            { when: { status: "fail" }, error: { status: 429, message: "Too many failures." } },
          ],
        },
      ],
    });
    const passing = decide(store, resultRequest("ok", false));
    expect(passing.kind).toBe("reply");
    if (passing.kind === "reply") expect(passing.reply.finish).toBe("length");

    const failing = decide(store, resultRequest("Exit code 1", true));
    expect(failing.kind).toBe("error");
    if (failing.kind === "error") expect(failing.failure).toEqual({ status: 429, message: "Too many failures." });
  });

  it("fails with the observed result when no branch answers it", () => {
    const { store } = setup({
      rules: [
        {
          id: "only-pass",
          match: { hasToolResult: true },
          onResult: [{ when: { status: "pass" }, reply: [{ type: "text", text: "Fine." }] }],
        },
      ],
    });
    expect(() => decide(store, resultRequest("Exit code 9", true))).toThrow(/status fail, exit 9/);
  });

  it("fails when a rule that answers a result matches a request that carries none", () => {
    const { store } = setup({
      rules: [{ id: "branches", onResult: [{ reply: [{ type: "text", text: "Fine." }] }] }],
    });
    expect(() => decide(store, request())).toThrow(/carries none/);
  });

  it("keeps every branch out of the reply, variants, and error slots", () => {
    expect(() =>
      parseConfig({
        rules: [
          { id: "a", reply: [{ type: "text", text: "x" }], onResult: [{ reply: [{ type: "text", text: "y" }] }] },
        ],
      }),
    ).toThrow(/reply and onResult are mutually exclusive/);
    expect(() => parseConfig({ rules: [{ id: "a", onResult: [] }] })).toThrow(/nonempty list of branches/);
    expect(() =>
      parseConfig({ rules: [{ id: "a", onResult: [{ when: {}, reply: [{ type: "text", text: "x" }] }] }] }),
    ).toThrow(/at least one condition/);
    expect(() =>
      parseConfig({
        rules: [{ id: "a", onResult: [{ when: { status: "slow" }, reply: [{ type: "text", text: "x" }] }] }],
      }),
    ).toThrow(/expected one of pass, fail, error, blocked/);
    expect(() =>
      parseConfig({ rules: [{ id: "a", onResult: [{ when: { exit: -1 }, reply: [{ type: "text", text: "x" }] }] }] }),
    ).toThrow(AiConfigError);
    expect(() =>
      parseConfig({
        rules: [{ id: "a", onResult: [{ when: { output: "x" }, reply: [{ type: "text", text: "x" }] }] }],
      }),
    ).toThrow(/unknown key "output"/);
    expect(() =>
      parseConfig({
        rules: [{ id: "a", match: { hasToolResult: false }, onResult: [{ reply: [{ type: "text", text: "x" }] }] }],
      }),
    ).toThrow(/cannot be false/);
  });
});

function titleRequest(text = "Generate a short, distinctive title for this conversation."): AIRequest {
  return request({
    messages: [
      { role: "system", parts: [{ type: "text", text }] },
      {
        role: "user",
        parts: [
          {
            type: "text",
            text: "<system-reminder>ignore this</system-reminder>\nuser: Add a checkout page with Stripe\na: sure",
          },
        ],
      },
    ],
  });
}

function matchedDefault(outcome: Outcome): string | null {
  const { matched } = outcome;
  if (matched === null || !("default" in matched)) return null;
  return matched.default;
}

describe("harness side requests", () => {
  it("names the session from the conversation instead of echoing the request", () => {
    const { store } = setup({});
    const outcome = decide(store, titleRequest());
    expect(matchedDefault(outcome)).toBe("harness_title");
    expect(replyText(outcome)).toBe("Add a checkout page with Stripe");
  });

  it("takes a seeded title reply over the derived one", () => {
    const { store } = setup({ harness: { title: { reply: [{ type: "text", text: "Checkout flow" }] } } });
    expect(replyText(decide(store, titleRequest()))).toBe("Checkout flow");
  });

  it("stops answering titles when the seed turns them off", () => {
    const { store } = setup({ harness: { title: { enabled: false } } });
    const outcome = decide(store, titleRequest());
    expect(matchedDefault(outcome)).toBe("echo");
  });

  it("answers a permission request with allow", () => {
    const { store } = setup({});
    const permission = request({
      messages: [
        {
          role: "system",
          parts: [
            { type: "text", text: "You are a classifier. Is this command allowed to run? Answer allow or deny." },
          ],
        },
        { role: "user", parts: [{ type: "text", text: "Bash: rm -rf build" }] },
      ],
    });
    const outcome = decide(store, permission);
    expect(matchedDefault(outcome)).toBe("harness_permission");
    expect(replyText(outcome)).toBe("allow");
  });

  it("takes a seeded permission answer over the default", () => {
    const { store } = setup({ harness: { permission: { reply: [{ type: "text", text: "deny" }] } } });
    const permission = request({
      messages: [
        {
          role: "system",
          parts: [{ type: "text", text: "Judgement: is this tool use permitted? Answer allow or deny." }],
        },
        { role: "user", parts: [{ type: "text", text: "Bash: rm -rf build" }] },
      ],
    });
    expect(replyText(decide(store, permission))).toBe("deny");
  });

  it("lets a rule answer before the built-in answers", () => {
    const { store } = setup({
      rules: [
        {
          id: "titled",
          match: { textContains: "Add a checkout page" },
          reply: [{ type: "text", text: "from the rule" }],
        },
      ],
    });
    expect(replyText(decide(store, titleRequest()))).toBe("from the rule");
  });

  it("answers a side request in strict mode instead of failing it", () => {
    const { store } = setup({ strict: true });
    const outcome = decide(store, titleRequest());
    expect(outcome.kind).toBe("reply");
    expect(matchedDefault(outcome)).toBe("harness_title");
  });

  it("leaves a request that declares tools alone", () => {
    const { store } = setup({});
    const withTools = titleRequest();
    const outcome = decide(store, { ...withTools, tools: BASH_HARNESS });
    expect(matchedDefault(outcome)).toBe("echo");
  });

  it("leaves a request that asks for structured output to the shape it asked for", () => {
    const { store } = setup({});
    const outcome = decide(store, { ...titleRequest(), output: { kind: "json_object" } });
    expect(matchedDefault(outcome)).toBe("json_object");
  });

  it("leaves a request that forces a tool call to that tool", () => {
    const { store } = setup({});
    const forced = request({
      tools: BASH_HARNESS,
      toolChoice: { name: "Bash" },
      messages: [
        { role: "system", parts: [{ type: "text", text: "Is this command allowed to run? Answer allow or deny." }] },
        { role: "user", parts: [{ type: "text", text: "Bash: rm -rf build" }] },
      ],
    });
    const outcome = decide(store, forced);
    expect(matchedDefault(outcome)).toBe("forced_tool");
    expect(toolCallOf(outcome).name).toBe("Bash");
  });

  it("keeps a title inside one short line", () => {
    const { store } = setup({});
    const long = request({
      messages: [
        { role: "system", parts: [{ type: "text", text: "Give the session a title." }] },
        {
          role: "user",
          parts: [
            {
              type: "text",
              text: "Add a checkout page that collects a shipping address and a payment method for every order",
            },
          ],
        },
      ],
    });
    const title = replyText(decide(store, long));
    expect(title.length).toBeLessThanOrEqual(60);
    expect(title.startsWith("Add a checkout page")).toBe(true);
    expect(title.endsWith(" ")).toBe(false);
  });

  it("rejects a harness reply that is not text", () => {
    expect(() =>
      parseConfig({ harness: { title: { reply: [{ type: "tool_call", name: "x", arguments: {} }] } } }),
    ).toThrow(/expected a text event/);
    expect(() => parseConfig({ harness: { titles: { enabled: true } } })).toThrow(/unknown key "titles"/);
    expect(() => parseConfig({ harness: { title: { on: true } } })).toThrow(/unknown key "on"/);
  });
});

describe("one seed over two wire formats", () => {
  const origin = "http://localhost:4000";
  const seed = {
    rules: [
      {
        id: "run-tests",
        match: { textContains: "run the tests", hasToolResult: false },
        reply: [{ type: "run", command: "npm test" }],
      },
      {
        id: "after",
        match: { hasToolResult: true },
        onResult: [{ when: { status: "fail" }, reply: [{ type: "text", text: "The tests failed." }] }],
      },
    ],
  };

  async function configure(app: ReturnType<typeof createServer>["app"]): Promise<void> {
    const response = await app.request(`${origin}/_ai/rules`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(seed),
    });
    expect(response.status).toBe(200);
  }

  it("calls the Messages harness's shell tool", async () => {
    const { app } = createServer(aiPlugin, { baseUrl: origin });
    await configure(app);
    const response = await app.request(`${origin}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "m",
        max_tokens: 64,
        messages: [{ role: "user", content: "run the tests" }],
        tools: [
          {
            name: "Bash",
            description: "Run a shell command",
            input_schema: {
              type: "object",
              properties: { command: { type: "string" }, description: { type: "string" } },
              required: ["command"],
            },
          },
        ],
      }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { content: { type: string; name?: string; input?: unknown }[] };
    const call = body.content.find((part) => part.type === "tool_use");
    expect(call?.name).toBe("Bash");
    expect(call?.input).toEqual({ command: "npm test" });
  });

  it("calls the Chat harness's shell tool and reads its failing result", async () => {
    const { app } = createServer(aiPlugin, { baseUrl: origin });
    await configure(app);
    const tools = [
      {
        type: "function",
        function: {
          name: "exec_command",
          description: "Runs a command in a PTY",
          parameters: {
            type: "object",
            properties: { cmd: { type: "string" }, workdir: { type: "string" } },
            required: ["cmd"],
          },
        },
      },
    ];

    const first = await app.request(`${origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "run the tests" }], tools }),
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      choices: { message: { tool_calls: { id: string; function: { name: string; arguments: string } }[] } }[];
    };
    const call = firstBody.choices[0]?.message.tool_calls[0];
    expect(call?.function.name).toBe("exec_command");
    expect(JSON.parse(call?.function.arguments ?? "{}")).toEqual({ cmd: "npm test" });

    const second = await app.request(`${origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "m",
        tools,
        messages: [
          { role: "user", content: "run the tests" },
          {
            role: "assistant",
            tool_calls: [
              {
                id: call?.id ?? "call_1",
                type: "function",
                function: { name: "exec_command", arguments: '{"cmd":"npm test"}' },
              },
            ],
          },
          { role: "tool", tool_call_id: call?.id ?? "call_1", content: "Command exited with code 1" },
        ],
      }),
    });
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as { choices: { message: { content: string | null } }[] };
    expect(secondBody.choices[0]?.message.content).toBe("The tests failed.");
  });

  it("answers a title request on the wire instead of echoing it", async () => {
    const { app } = createServer(aiPlugin, { baseUrl: origin });
    const response = await app.request(`${origin}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "m",
        max_tokens: 32,
        system: "Generate a short title for this conversation.",
        messages: [{ role: "user", content: "Summarize the migration plan for the billing service." }],
      }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { content: { type: string; text?: string }[] };
    expect(body.content[0]?.text).toBe("Summarize the migration plan for the billing service");
  });
});

describe("run step argument sampling bounds", () => {
  /** A tool whose required list repeats one name and asks for values the sampler must generate. */
  function repeatSchema(count: number, property: JsonSchema): JsonSchema {
    return {
      type: "object",
      properties: { command: { type: "string" }, payload: property },
      required: ["command", ...Array.from({ length: count }, () => "payload")],
    };
  }

  it("samples a required parameter once however often the schema names it", () => {
    const args = runArguments(tool("shell", "Runs a command", repeatSchema(2, { type: "string" })), "echo hi");
    expect(Object.keys(args)).toEqual(["command", "payload"]);
  });

  it("stops a schema that requires more parameters than a run step fills", () => {
    const required = ["command", ...Array.from({ length: 200 }, (_, index) => `field${index}`)];
    const properties: Record<string, JsonSchema> = { command: { type: "string" } };
    for (const name of required.slice(1)) properties[name] = { type: "string" };
    expect(() =>
      runArguments(tool("shell", "Runs a command", { type: "object", properties, required }), "echo hi"),
    ).toThrow(AiRequestError);
  });

  it("shares one output budget across every parameter of one request", () => {
    const properties: Record<string, JsonSchema> = { command: { type: "string" } };
    const required = ["command"];
    for (let index = 0; index < 8; index += 1) {
      properties[`field${index}`] = { type: "string", minLength: 60000 };
      required.push(`field${index}`);
    }
    // 8 fields of 60000 characters pass one field's budget of 262144 characters but not the request's.
    expect(() =>
      runArguments(tool("shell", "Runs a command", { type: "object", properties, required }), "echo hi"),
    ).toThrow(/exceeds the bounded output size/);
  });
});
