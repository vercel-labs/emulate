import { Store, type WebSocketConnection, type WebSocketUpgrade } from "@emulators/core";
import { describe, expect, it } from "vitest";
import { deleteStoredResponse, getStoredResponse } from "../codecs/openai-responses.js";
import { registerAiSocket } from "../dispatch.js";
import { parseConfig } from "../rules.js";
import { getAiState, resetAiState } from "../state.js";

/** A WebSocket the test drives by hand: it records every message the emulator sends. */
class FakeSocket implements WebSocketConnection {
  readonly sent: unknown[] = [];
  open = true;
  private messages: Array<(text: string) => void> = [];
  private closes: Array<() => void> = [];

  send(text: string): void {
    this.sent.push(JSON.parse(text));
  }

  close(): void {
    this.open = false;
    for (const handler of this.closes) handler();
  }

  onMessage(handler: (text: string) => void): void {
    this.messages.push(handler);
  }

  onClose(handler: () => void): void {
    this.closes.push(handler);
  }

  deliver(frame: unknown): void {
    const text = typeof frame === "string" ? frame : JSON.stringify(frame);
    for (const handler of this.messages) handler(text);
  }
}

/** The tools Codex 0.178 declares: a function, a custom tool, and the hosted tools it always sends. */
const tools = [
  {
    type: "function",
    name: "exec_command",
    description: "Runs a command.",
    parameters: { type: "object", properties: { cmd: { type: "string" } } },
    strict: false,
  },
  { type: "custom", name: "apply_patch", description: "Edits files." },
  { type: "web_search", external_web_access: false, search_content_types: ["text", "image"] },
  { type: "tool_search", execution: "client" },
];

const patch = "*** Begin Patch\n*** End Patch";

function connected(
  extraRules: unknown[] = [],
  shared?: Store,
): { socket: FakeSocket; store: Store; connect: () => void } {
  const store = shared ?? new Store();
  resetAiState(
    store,
    parseConfig({
      timing: { ttftMs: 0, chunkDelayMs: 25 },
      rules: [
        ...extraRules,
        {
          id: "run",
          match: { hasToolResult: false },
          times: 1,
          reply: [{ type: "tool_call", name: "exec_command", arguments: { cmd: "ls" } }],
        },
        {
          id: "patch",
          match: { hasToolResult: true },
          reply: [{ type: "tool_call", name: "apply_patch", arguments: { input: patch } }],
        },
      ] as never,
    }),
  );
  const socket = new FakeSocket();
  let accepted = false;
  const upgrade: WebSocketUpgrade = {
    path: "/v1/responses",
    headers: { authorization: "Bearer test", host: "127.0.0.1:4014" },
    accept: () => socket,
    refuse: () => undefined,
  };
  return {
    socket,
    store,
    connect: () => {
      if (accepted) return;
      accepted = true;
      registerAiSocket(upgrade, store, "http://127.0.0.1:4014");
    },
  };
}

async function until(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !check(); attempt += 1) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
}

function types(socket: FakeSocket): string[] {
  return socket.sent.map((frame) => (frame as { type: string }).type);
}

function turn(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "response.create",
    model: "gpt-5.5",
    stream: true,
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "fix it" }] }],
    tools,
    tool_choice: "auto",
    parallel_tool_calls: true,
    store: false,
    ...extra,
  };
}

describe("Responses WebSocket", () => {
  it("answers a warmup with an empty response and keeps the rules for the turns after it", async () => {
    const { socket, connect } = connected();
    connect();

    socket.deliver(turn({ generate: false }));
    await until(() => types(socket).includes("response.completed"));

    const completed = socket.sent.at(-1) as { response: { output: unknown[]; usage: unknown } };
    const created = socket.sent[0] as { sequence_number: number; response: { id: string } };
    expect(completed.response.output).toEqual([]);
    expect(socket.sent.map((frame) => (frame as { sequence_number: number }).sequence_number)).toEqual(
      socket.sent.map((_, index) => index),
    );

    // Codex chains its first real turn to the warmup response, which carries nothing: the turn still reaches the rule.
    socket.sent.length = 0;
    socket.deliver(turn({ previous_response_id: created.response.id }));
    await until(() => types(socket).includes("response.completed"));
    const call = (socket.sent.at(-1) as { response: { output: Array<Record<string, unknown>> } }).response.output[0];
    expect(call).toMatchObject({ type: "function_call", name: "exec_command", arguments: '{"cmd":"ls"}' });
  });

  it("sends a custom tool call as a call item with its input text", async () => {
    const { socket, connect } = connected();
    connect();

    socket.deliver(
      turn({
        input: [
          { type: "function_call", call_id: "call_1", name: "exec_command", arguments: '{"cmd":"ls"}' },
          { type: "function_call_output", call_id: "call_1", output: "hello.txt" },
        ],
      }),
    );
    await until(() => types(socket).includes("response.completed"));

    const call = (
      socket.sent.find((frame) => (frame as { type: string }).type === "response.output_item.done") as {
        item: Record<string, unknown>;
      }
    ).item;
    expect(call).toMatchObject({
      type: "custom_tool_call",
      name: "apply_patch",
      call_id: expect.any(String),
      input: patch,
    });
    expect(types(socket)).toContain("response.custom_tool_call_input.delta");
    expect(types(socket)).toContain("response.custom_tool_call_input.done");
  });

  it("sends the native error frame for a request it rejects", async () => {
    const { socket, connect } = connected();
    connect();

    socket.deliver(turn({ tools: [{ type: "file_search" }] }));
    await until(() => socket.sent.length > 0);
    expect(socket.sent[0]).toEqual({
      type: "error",
      status: 400,
      error: {
        type: "invalid_request_error",
        message: 'Unsupported feature: tool type "file_search". The AI emulator does not implement it.',
        param: "tools[0].type",
        code: "unsupported_feature",
      },
    });
  });

  it("rejects frames that are not request frames and acknowledges an interrupt", async () => {
    const { socket, connect } = connected();
    connect();

    socket.deliver("not json");
    await until(() => socket.sent.length === 1);
    expect(socket.sent[0]).toMatchObject({ type: "error", status: 400 });

    socket.deliver({ type: "response.interrupt", response_id: "resp_1" });
    await until(() => socket.sent.length === 2);
    expect(socket.sent[1]).toEqual({ type: "response.interrupt.accepted", response_id: "resp_1" });
  });

  it("keeps the earlier turns so a chain by previous_response_id still sees them", async () => {
    const { socket, store, connect } = connected();
    connect();

    socket.deliver(turn());
    await until(() => types(socket).includes("response.completed"));
    const created = socket.sent[0] as { response: { id: string } };

    socket.sent.length = 0;
    // Codex sends only the tool output with the chain id after a tool call.
    socket.deliver(
      turn({
        previous_response_id: created.response.id,
        input: [
          { type: "function_call", call_id: "call_1", name: "exec_command", arguments: '{"cmd":"ls"}' },
          { type: "function_call_output", call_id: "call_1", output: "hello.txt" },
        ],
      }),
    );
    await until(() => types(socket).includes("response.completed"));

    const calls = getAiState(store).calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]!.warnings).toEqual([]);
    expect(calls[1]!.messages).toContainEqual({
      role: "user",
      parts: [{ type: "text", text: "fix it" }],
    });
  });

  it("removes the responses it kept for replay when the connection closes", async () => {
    const { socket, store, connect } = connected();
    connect();

    socket.deliver(turn());
    await until(() => types(socket).includes("response.completed"));
    expect(getAiState(store).responses.size).toBe(1);

    socket.close();
    expect(getAiState(store).responses.size).toBe(0);
  });

  it("drops the connection instead of completing when a rule asks for a disconnect", async () => {
    const { socket, connect } = connected([
      {
        id: "drop",
        match: { textContains: "drop", stream: true },
        reply: [{ type: "text", text: "cut off" }],
        fault: { kind: "disconnect", afterChunks: 0 },
      },
    ]);
    connect();

    socket.deliver(turn({ input: "drop it" }));
    await until(() => !socket.open);
    expect(types(socket)).not.toContain("response.completed");
  });

  it("stops a delayed reply when the emulator resets mid-turn", async () => {
    const { socket, store, connect } = connected([
      { id: "slow", match: { textContains: "slow" }, reply: [{ type: "text", text: "late" }] },
    ]);
    connect();

    socket.deliver(turn({ input: "slow please" }));
    await until(() => socket.sent.length > 0);
    resetAiState(store, parseConfig({}));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(types(socket)).not.toContain("response.completed");
  });

  it("keeps a stored response after the connection closes when the request asked to store it", async () => {
    const { socket, store, connect } = connected();
    connect();

    socket.deliver(turn({ store: true }));
    await until(() => types(socket).includes("response.completed"));
    expect(getAiState(store).responses.size).toBe(1);

    socket.close();
    expect(getAiState(store).responses.size).toBe(1);
  });

  it("does not delete a newer connection's response when a pre-reset connection closes", async () => {
    const store = new Store();
    const before = connected([], store);
    before.connect();
    before.socket.deliver(turn());
    await until(() => types(before.socket).includes("response.completed"));

    // The reset restarts the instance's ids, so the new connection's response carries the id the old one kept.
    const after = connected([], store);
    after.connect();
    after.socket.deliver(turn());
    await until(() => types(after.socket).includes("response.completed"));
    expect(getAiState(store).responses.size).toBe(1);

    before.socket.close();
    expect(getAiState(store).responses.size).toBe(1);
  });

  it("refuses an upgrade from another site, which a browser sends without a preflight", () => {
    const refused: number[] = [];
    const upgrades = [
      { headers: { host: "127.0.0.1:4014", origin: "https://evil.example" }, accept: false },
      { headers: { host: "evil.example" }, accept: false },
      { headers: { host: "127.0.0.1:4014", origin: "http://localhost:4014" }, accept: true },
      { headers: { host: "127.0.0.1:4014" }, accept: true },
    ];
    for (const candidate of upgrades) {
      let accepted = false;
      registerAiSocket(
        {
          path: "/v1/responses",
          headers: candidate.headers,
          accept: () => {
            accepted = true;
            return undefined;
          },
          refuse: (status) => refused.push(status),
        },
        new Store(),
        "http://127.0.0.1:4014",
      );
      expect(accepted).toBe(candidate.accept);
    }
    expect(refused).toEqual([403, 403]);
  });

  it("answers with response ids another client cannot guess", async () => {
    const { socket, connect } = connected();
    connect();

    socket.deliver(turn());
    await until(() => types(socket).includes("response.completed"));
    const first = (socket.sent[0] as { response: { id: string } }).response.id;
    expect(first).toMatch(/^resp_[0-9a-f]{32}$/);

    socket.sent.length = 0;
    socket.deliver(turn());
    await until(() => types(socket).includes("response.completed"));
    expect((socket.sent[0] as { response: { id: string } }).response.id).not.toBe(first);
  });

  it("refuses to replay another connection's unprompted response", async () => {
    const store = new Store();
    const owner = connected([], store);
    const other = connected([], store);
    owner.connect();
    owner.socket.deliver(turn());
    await until(() => types(owner.socket).includes("response.completed"));
    const id = (owner.socket.sent[0] as { response: { id: string } }).response.id;

    other.connect();
    other.socket.deliver(turn({ previous_response_id: id, input: "" }));
    await until(() => types(other.socket).includes("response.completed"));
    // The empty string input decodes to one empty message, and none of the owner's conversation comes with it.
    expect(JSON.stringify(getAiState(store).calls[1]!.messages)).not.toContain("fix it");
    expect(getAiState(store).calls[1]!.warnings.join(" ")).toContain("Unknown previous_response_id");
  });

  it("keeps a reply kept for one connection's replay away from HTTP retrieval", async () => {
    const { socket, store, connect } = connected([
      { id: "first", match: { textContains: "first" }, reply: [{ type: "text", text: "first reply" }] },
    ]);
    connect();

    socket.deliver(turn({ input: "first turn" }));
    await until(() => types(socket).includes("response.completed"));
    const id = (socket.sent[0] as { response: { id: string } }).response.id;
    expect(getStoredResponse({ store, state: getAiState(store) }, id).status).toBe(404);
    expect(deleteStoredResponse({ store, state: getAiState(store) }, id).status).toBe(404);
    expect(getAiState(store).responses.size).toBe(1);

    // The connection keeps chaining to the reply it may see, and its own cleanup still removes it.
    socket.sent.length = 0;
    socket.deliver(
      turn({
        previous_response_id: id,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "again" }] }],
      }),
    );
    await until(() => types(socket).includes("response.completed"));
    expect(getAiState(store).calls[1]!.warnings).toEqual([]);
    expect(JSON.stringify(getAiState(store).calls[1]!.messages)).toContain("first reply");

    socket.close();
    expect(getAiState(store).responses.size).toBe(0);
  });

  it("keeps a reply the request asked to store reachable over HTTP", async () => {
    const { socket, store, connect } = connected();
    connect();

    socket.deliver(turn({ store: true }));
    await until(() => types(socket).includes("response.completed"));
    const id = (socket.sent[0] as { response: { id: string } }).response.id;
    expect(getStoredResponse({ store, state: getAiState(store) }, id).status).toBe(200);

    socket.close();
    expect(getStoredResponse({ store, state: getAiState(store) }, id).status).toBe(200);
  });

  it("refuses a path that is not the Responses endpoint", () => {
    const refused: number[] = [];
    registerAiSocket(
      {
        path: "/v1/chat/completions",
        headers: { host: "127.0.0.1:4014" },
        accept: () => undefined,
        refuse: (status) => refused.push(status),
      },
      new Store(),
      "http://127.0.0.1:4014",
    );
    expect(refused).toEqual([404]);
  });
});
