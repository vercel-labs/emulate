---
name: ai
description: Mock OpenAI, Anthropic, Gemini, and AI SDK gateway APIs for deterministic tests without API keys or external network access. Use for SDK integration, tool loops, structured output, media jobs, retries, and stream failures.
allowed-tools: Bash(npx emulate:*), Bash(curl:*)
---

# AI provider emulator

Rules and deterministic defaults control replies. For the full API reference, see [AI Responses](https://emulate.dev/docs/ai).

## Start

```bash
npx emulate start --service ai --port 4014
```

Port `4014` is the default when all services start together. Starting `ai` alone without `--port` uses `EMULATE_PORT`, `PORT`, or `4000`.

To start in code, use `createEmulator({ service: "ai", port: 4014, seed: { ai: { rules: [] } } })` from `emulate`.

## Clients

```typescript
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";
import { createOpenAI } from "@ai-sdk/openai";

const client = new OpenAI({ apiKey: "test", baseURL: "http://localhost:4014/v1" });
const anthropic = new Anthropic({ apiKey: "test", baseURL: "http://localhost:4014" });
const openai = createOpenAI({ apiKey: "test", baseURL: "http://localhost:4014/v1" });

await client.responses.create({ model: "gpt-x", input: "Hi" });
await client.chat.completions.create({ model: "gpt-x", messages: [{ role: "user", content: "Hi" }] });
await anthropic.messages.create({ model: "claude-x", max_tokens: 16, messages: [{ role: "user", content: "Hi" }] });
```

- Any path prefix works, such as `/v1` or `/api/v1`. The format is selected from the end of the path: `.../chat/completions` uses Chat Completions, `.../responses` uses Responses, and `.../messages` uses Anthropic Messages.
- The Anthropic SDK appends `/v1/messages`; omit `/v1` from `baseURL`.
- In the AI SDK, `openai("gpt-x")` uses Responses and `openai.chat("gpt-x")` uses Chat Completions.
- `@ai-sdk/openai-compatible` uses Chat Completions. For `generateObject`, set `supportsStructuredOutputs: true` to send a schema, or script an object reply instead of the schema-free `{}` default.
- For Vercel AI Gateway, point your OpenAI-compatible client at `http://localhost:4014/v1` or set `OPENAI_BASE_URL`. The AI SDK's `@ai-sdk/gateway` protocol is also served; see [AI SDK gateway](#ai-sdk-gateway).
- API keys are never required or logged, and generation routes accept any key. Any model id is accepted and echoed back, including `provider/model` slugs.
- Use a placeholder API key if your SDK requires one, such as `OPENAI_API_KEY=test`.

## Coding agents

Point an agent at an AI service on port `4014` the same way as an SDK. Any model id works.

```bash
# Codex CLI 0.178, over the Responses WebSocket
CODEX_API_KEY=test codex -c 'openai_base_url="http://localhost:4014/v1"'

# Claude Code, over the Messages route
ANTHROPIC_BASE_URL=http://localhost:4014 ANTHROPIC_API_KEY=test claude
```

- Codex opens a WebSocket at `/v1/responses` first, and the emulator answers it, so a session runs on one connection with no HTTP fallback. Codex ignores `OPENAI_BASE_URL`.
- The WebSocket carries one `response.create` frame per turn, and each reply arrives as the event objects a streamed HTTP reply carries, ending at `response.completed`. An error arrives as `{"type": "error", "status": ..., "error": {...}}`.
- A frame with `generate: false` is a warmup: it is validated, answered with an empty response, and it leaves rule budgets for the turns after it, so seed a rule for the first real turn rather than the warmup.
- WebSocket replies carry opaque ids, the route applies the HTTP routes' Host and Origin rule, and a reply kept for `previous_response_id` stays bound to the connection that made it.
- fx, pi, and OpenCode take a base URL through their own config files. See [AI Responses](https://emulate.dev/docs/ai).

## Routes

The emulator matches routes by path suffix, so any prefix works (such as `/v1` or `/api/v1`). An unsupported data path such as `/v1/embeddings` returns a native 404 naming the supported data paths.

| Method   | Path                                                             | Behavior                                        |
| -------- | ---------------------------------------------------------------- | ----------------------------------------------- |
| `POST`   | `/v1/responses`                                                  | OpenAI Responses                                |
| `WS`     | `/v1/responses`                                                  | Responses over a WebSocket, one frame per turn  |
| `POST`   | `/v1/chat/completions`                                           | OpenAI Chat Completions                         |
| `POST`   | `/v1/messages`                                                   | Anthropic Messages                              |
| `POST`   | `/v1/messages/count_tokens`                                      | Anthropic input token count                     |
| `POST`   | `/v1/messages/batches`                                           | Anthropic Message Batches                       |
| `GET`    | `/v1/messages/batches/:id`                                       | Retrieve a message batch                        |
| `GET`    | `/v1/messages/batches/:id/results`                               | Batch results as JSONL                          |
| `POST`   | `/v1beta/models/:model:generateContent`                          | Gemini (`:streamGenerateContent` streams)       |
| `POST`   | `/v1/images/generations`, `/v1/images/edits`                     | OpenAI and xAI images                           |
| `POST`   | `/v1/audio/speech`                                               | OpenAI speech                                   |
| `POST`   | `/v1/audio/transcriptions`, `/v1/audio/translations`             | OpenAI transcripts                              |
| `POST`   | `/v1/text-to-speech/:voice_id`, `/v1/speech-to-text`             | ElevenLabs speech and transcript                |
| `POST`   | `/v1/videos`, `/v1/videos/generations`, `.../predictLongRunning` | Start a video job for OpenAI, xAI, or Veo       |
| `GET`    | `/v1/videos/:id`, `.../operations/:id`                           | Poll a video job                                |
| `POST`   | `.../models/:model:fetchPredictOperation`                        | Poll a Vertex AI Veo job                        |
| `GET`    | `.../files/:id:download`                                         | Download a Gemini API Veo file                  |
| `POST`   | `/v1/decisions`, `/v1/systemone`, `/api/alpha/decisions`         | Decision models                                 |
| `POST`   | `/v1/keys`                                                       | Create an OpenRouter key                        |
| `GET`    | `/v1/keys`, `/v1/keys/:hash`, `/v1/key`                          | Read OpenRouter keys                            |
| `POST`   | `/v1/language-model` and the other `*-model` routes              | AI SDK gateway                                  |
| `GET`    | `/v1/responses/:id`                                              | Retrieve a stored response                      |
| `DELETE` | `/v1/responses/:id`                                              | Delete a stored response                        |
| `GET`    | `/v1/models`                                                     | List configured and previously requested models |

Generation routes support streaming and send a deterministic id: `x-request-id` on the OpenAI and Gemini routes, and `request-id` on the Anthropic Messages route.

### Anthropic Messages

- Send `model`, `messages`, and a positive integer `max_tokens`. Set `system` at the top level.
- `output_config.format` takes `{ type: "json_schema", schema }`. A bare schema returns 400 `Unsupported output format`. The result is a `text` block containing JSON.
- Client tools may omit `input_schema`, including bash, text editor, computer use, and memory.
- Hosted tools return 400: `web_search_*`, `web_fetch_*`, `code_execution_*`, `tool_search_tool_*`, and `mcp_toolset`.
- Streams use Anthropic message and content block events. Tool inputs use `input_json_delta`.
- Unsupported paths under `/v1/messages`, and any request with an `anthropic-version` header outside that family, return Anthropic's `not_found_error`.
- `POST /v1/messages/count_tokens` returns the same input estimate as `usage.input_tokens` and records the call. A matching error rule can still fail that count, but a reply rule is left for the following `messages.create`.
- `POST /v1/messages/batches` ends immediately. Read it with `GET /v1/messages/batches/{id}` and its JSONL results with `GET /v1/messages/batches/{id}/results`. Each batch request is answered by the same rules as `POST /v1/messages`.
- The store keeps the newest batches, up to 1,000 batches and 64 MiB of results in total. A create whose results would exceed 64 MiB fails with `413 request_too_large`.

## Defaults

When no rule matches:

| Request                    | Reply                                                   |
| -------------------------- | ------------------------------------------------------- |
| Plain text                 | Echoes the latest user text                             |
| Attachments only           | `Received N files (...)` with file names or media types |
| JSON mode without a schema | `{}`                                                    |
| Supported schema           | Deterministic, schema-valid object                      |
| Forced tool choice         | Tool call with arguments generated from its schema      |
| Tool result                | `Received the result of <tool or call id>.`             |
| Session title request      | A one-line title taken from the conversation            |
| Permission request         | `allow`                                                 |

## Schema validation and generation

On Chat Completions (`response_format`) and Responses (`text.format`), model ids starting with `claude` (with or without a prefix like `anthropic/`) use Anthropic schema rules, and other models use OpenAI rules; errors keep the route's native envelope. On Messages, `output_config.format` and strict tools always use Anthropic schema rules regardless of model.

| Dialect                 | Required shape                                                                                            | Rejected keywords                                                                                   |
| ----------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| OpenAI (`strict: true`) | `additionalProperties: false` and every property in `required`                                            | `allOf`, `not`, `dependentRequired`, `dependentSchemas`, `if`, `then`, `else`                       |
| Anthropic               | `json_schema` with `strict: true` on OpenAI routes (`json_object` returns 400); `json_schema` on Messages | `oneOf`, numeric or string constraints, array constraints except `minItems` 0 or 1, external `$ref` |

- OpenAI skips non-strict validation. Strict response schemas return `param: "response_format"` (Chat) or `param: "text.format"` (Responses); invalid strict tools return `Invalid schema for function '<name>'` with code `invalid_function_parameters`.
- Default generation supports `type`, `properties`, `required`, `enum`, `const`, `items`, numeric and length bounds, `nullable`, common string formats, and bounded local `$ref`. It uses the first valid `anyOf` branch or first `oneOf` sample matching exactly one branch (returning 400 if none does); sibling keywords also apply.
- Unsupported keywords return 400 naming the schema path. For `pattern`, supply a supported `format` or script a reply; regex checks are time-limited, and samples that fail the pattern return 400.

## Rules

Save rules under `ai` in `emulate.config.yaml` (or pass `--seed <file>`), or replace them at runtime with `PUT /_ai/rules`. The first rule whose matchers all hold wins; omit `match` to match every call.

```yaml
ai:
  models: [gpt-x]
  timing: { ttftMs: 0, chunkDelayMs: 0 }
  random: { seed: 7 }
  rules:
    - id: hello
      match: { textContains: Hi }
      times: 1
      reply: [{ type: text, text: Hello from emulate. }]
```

If the project config uses a `services:` map, put this seed under `services.<name>.seed` without the `ai:` wrapper. A top-level `ai:` block starts a separate service.

- Set exactly one of `reply`, `variants`, `onResult`, or `error` per rule.
- `reasoningField` (`reasoning_content` or `reasoning`) sends a text rule's `reasoning` text in that Chat Completions field; omit it to report only reasoning tokens.
- `times` counts matches, including errors, faults, and retries. Exhausted rules are skipped; omit `times` for no limit.

### Matchers

| Key             | Matches                                                                                                                                                                                                                                                                                                 |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `task`          | `text` (default), `image`, `speech`, `transcription`, `video`, or `decision`; a rule answers only requests of its task                                                                                                                                                                                  |
| `model`         | Model id with optional `*` wildcards                                                                                                                                                                                                                                                                    |
| `format`        | `openai-chat`, `openai-responses`, `anthropic-messages`, `gemini`, `openai-images`, `openai-audio`, `elevenlabs`, `openai-videos`, `xai-videos`, `gemini-veo`, `vertex-veo`, `openai-decisions`, `gemini-decisions`, `typesafe-systemone`, `openrouter-decisions`, `perplexity-decisions`, or `gateway` |
| `stream`        | Whether the request streams                                                                                                                                                                                                                                                                             |
| `textContains`  | Case-sensitive text in the latest user instruction, excluding tool results                                                                                                                                                                                                                              |
| `tool`          | Declared tool name with optional `*` wildcards                                                                                                                                                                                                                                                          |
| `hasToolResult` | Whether the current turn carries a tool result                                                                                                                                                                                                                                                          |
| `file`          | `true` for any attachment, including in tool results, or a media-type glob                                                                                                                                                                                                                              |

### Replies

`reply` is an ordered list of events:

| `type`        | Fields                              | Output                                                                  |
| ------------- | ----------------------------------- | ----------------------------------------------------------------------- |
| `text`        | `text`                              | Assistant text                                                          |
| `object`      | `value`                             | JSON text                                                               |
| `tool_call`   | `name`, `arguments`, optional `id`  | Tool call; omit `id` to generate one                                    |
| `run`         | `command`, optional `tool`, `arguments` | Shell step; calls the shell tool the request declares               |
| `reasoning`   | `text`                              | See [Reasoning](#reasoning)                                             |
| `refusal`     | `text`                              | Native refusal shape                                                    |
| `image`       | optional `data`, `revisedPrompt`    | `task: image`; `data` is base64 file bytes, otherwise a rendered image  |
| `audio`       | optional `data`                     | `task: speech`; `data` is base64 file bytes, otherwise silence          |
| `video`       | optional `data`, `polls`            | `task: video`; completes the job after `polls` status reads (default 1) |
| `video_error` | `code`, `message`, optional `polls` | `task: video`; fails the job after `polls` status reads                 |
| `decision`    | `answers`                           | `task: decision`; answers keyed by question id, `null` for a refusal    |

Use a JSON object for `tool_call.arguments`, not a JSON string.

A `run` event names a command instead of a tool. The emulator calls the shell tool the request declares and builds its arguments from that tool's schema, so one seed drives harnesses that name the tool differently:

```yaml
    - id: run-tests
      match: { textContains: run the tests }
      reply: [{ type: run, command: npm test }]
```

- The command goes in the tool's required command parameter (`command`, `cmd`, `script`, and similar names). Every other required parameter is filled from its schema.
- Set `tool` when a request declares more than one shell tool, and `arguments` to add parameters the tool declares.
- A request without a tool that takes a command fails with a 400 that lists the declared tools.

`onResult` answers by the tool result the request carries. Each branch holds `reply` or `error` plus the overrides a variant takes, and the first branch whose conditions hold answers:

```yaml
    - id: after-tests
      match: { hasToolResult: true }
      onResult:
        - when: { status: fail }
          reply: [{ type: run, command: npm test -- --runInBand }]
        - reply: [{ type: text, text: The tests pass. }]
```

- Conditions: `status` (`pass`, `fail`, `error`, or `blocked`), `exit`, and `outputContains`. Every condition a branch sets must hold.
- A branch without `when` answers every result, so list it last.
- `fail` comes from a nonzero exit status in the result text (`Exit code 3`, `Command exited with code 3`, `exit_code: 2`, or a JSON field such as `{"exit_code":2}`). Only the first and last 8192 characters of a result are read. `blocked` comes from a result marked as an error that reports a refused call, such as a denied permission.

### Finish and request limits

`finish` overrides inferred and limit-triggered reasons. Without limits or an override, tool calls finish with `tool_calls`, refusals with no tool call are recorded as `refusal`, and other replies finish with `stop`.

| `finish`         | Chat `finish_reason` | Responses `status` | Messages `stop_reason` |
| ---------------- | -------------------- | ------------------ | ---------------------- |
| `stop`           | `stop`               | `completed`        | `end_turn`             |
| `tool_calls`     | `tool_calls`         | `completed`        | `tool_use`             |
| `length`         | `length`             | `incomplete`       | `max_tokens`           |
| `content_filter` | `content_filter`     | `incomplete`       | `refusal`              |
| `refusal`        | `stop`               | `completed`        | `refusal`              |

| Request limit  | Chat Completions                        | Responses           | Messages         |
| -------------- | --------------------------------------- | ------------------- | ---------------- |
| Stop sequences | `stop`                                  | Unsupported         | `stop_sequences` |
| Token cap      | `max_completion_tokens` or `max_tokens` | `max_output_tokens` | `max_tokens`     |

- Limits apply to scripted and default replies. Stop sequences cut text at the first match and omit the sequence.
- Chat reports a matched sequence as `finish_reason: "stop"`; Messages sets `stop_reason: "stop_sequence"` and returns the match in `stop_sequence`.
- Caps estimate one token per four characters. Text beyond the cap is truncated; tool calls that do not fit are dropped whole.
- Capped replies return `finish_reason: "length"` on Chat, `status: "incomplete"` with `incomplete_details.reason: "max_output_tokens"` on Responses, and `stop_reason: "max_tokens"` on Messages. The call record keeps `refusal` even when Chat sees `stop` or Responses sees `completed`.

### Errors and faults

- `error` returns a native HTTP error. Set `status` and `message`; add optional `type`, `code`, `param`, or `headers`.
- `fault` requires `match: { stream: true }`. `afterChunks` counts text or tool-argument deltas, not lifecycle events.
- Use `kind: disconnect` to cut the stream or `kind: stall` with `stallMs` to pause it.

### Timing

- Set `ttftMs` and `chunkDelayMs` in `ai.timing` or override them on a rule. Both default to zero.
- `ttftMs` delays the first byte of any reply. `chunkDelayMs` spaces stream frames; a list supplies delays in order and repeats its last value.
- Client disconnect or reset cancels pending delays. Structured output splits at JSON structural characters, never inside a string.

### Variants

- Use `variants` to cycle through `reply` or `error` entries. SDK retries consume the next entry.
- Variants can override rule-level `finish`, `timing`, and `fault`.
- `ai.random.seed` shuffles each rule's cycle. The same seed and match order give the same sequence, with each entry used once per cycle.
- Each rule counts its own matches. Startup, reset, and `PUT /_ai/rules` restart the sequence.

### Harness side requests

A harness also asks for a session title, or for a verdict on whether a tool call may run. The emulator answers both, so neither echoes the prompt back.

- A title request is a text request that declares no tools and asks for a title. The reply is the first line of the conversation, cut to 60 characters, without markup lines or role labels.
- A permission request asks whether a call is allowed, permitted, or safe. The reply is `allow`.
- Rules answer first, so a matching rule overrides both. The answers also apply with `strict: true`.
- `ai.harness.title` and `ai.harness.permission` each take `enabled` (default `true`) and a `reply` list of `text` events.
- A side request that asks for structured output or forces a tool call keeps that shape, so neither built-in answer applies.

```yaml
ai:
  harness:
    title:
      reply: [{ type: text, text: Checkout flow }]
    permission:
      enabled: false
```

## Provider surfaces

### Gemini

- `POST /v1beta/models/{model}:generateContent` and `:streamGenerateContent` serve `@google/genai` and `@ai-sdk/google`.
- Text, streaming, function calls, structured output, and thoughts use the same rules as the OpenAI routes. Match `format: gemini` to target them.
- Text streams follow Gemini's shape: `usageMetadata` (with `promptTokensDetails` and the requested `serviceTier`) on every event, a turn's function calls in one event, and `finishReason` on a final empty-text event that is signed when the reply made no function call.
- `responseModalities: ["TEXT", "IMAGE"]` answers with PNG `inlineData` (image rules may include `text` events). `["AUDIO"]` answers with 24 kHz L16 speech.

```typescript
import { GoogleGenAI } from "@google/genai";

const ai = new GoogleGenAI({ apiKey: "test", httpOptions: { baseUrl: "http://localhost:4014" } });
const response = await ai.models.generateContent({ model: "gemini-3-flash", contents: "Hello" });
```

With the AI SDK, use `createGoogleGenerativeAI({ baseURL: "http://localhost:4014/v1beta", apiKey: "test" })`.

### Images

- `POST /v1/images/generations` and `POST /v1/images/edits` serve the OpenAI Images API and xAI's compatible image endpoints. `openai.images.generate`, `openai.images.edit`, and AI SDK `generateImage` with `@ai-sdk/openai` or `@ai-sdk/xai` work offline.
- Images are real files in the requested `output_format` and `size`. Unmatched requests render a solid color derived from the prompt, inputs, and position.

```typescript
import OpenAI from "openai";

const openai = new OpenAI({ baseURL: "http://localhost:4014/v1", apiKey: "test" });
const result = await openai.images.generate({ model: "gpt-image-2", prompt: "a fox", size: "1536x1024", n: 2 });
```

Script exact bytes or failures with `task: image` rules:

```yaml
ai:
  rules:
    - id: logo
      match: { task: image, textContains: logo }
      reply:
        - type: image
          data: iVBORw0KGgo...
    - id: image-quota
      match: { task: image }
      times: 1
      error: { status: 429, message: Image quota exceeded. }
```

### Audio

- OpenAI speech (`POST /v1/audio/speech`), transcription, and translation, ElevenLabs text to speech and speech to text, and Chat Completions audio output all work offline.
- Speech returns real silence in the requested format, sized to the input.
- Transcripts default to `This is a deterministic transcript of <file name>.`, with word timings spread across the audio.
- `@ai-sdk/elevenlabs` has no base URL option, so route it through a custom `fetch`:

```typescript
import { generateSpeech } from "ai";
import { createElevenLabs } from "@ai-sdk/elevenlabs";

const elevenlabs = createElevenLabs({
  apiKey: "test",
  fetch: (url, init) => fetch(String(url).replace("https://api.elevenlabs.io", "http://localhost:4014"), init),
});
const { audio } = await generateSpeech({ model: elevenlabs.speech("eleven_multilingual_v2"), text: "Hello" });
```

Script exact audio and transcripts:

```yaml
ai:
  rules:
    - id: greeting
      match: { task: speech, textContains: welcome }
      reply: [{ type: audio, data: UklGRiQAAABXQVZF... }]
    - id: call-notes
      match: { task: transcription }
      reply: [{ type: text, text: Customer asked about the refund. }]
```

### Video

- OpenAI video jobs, xAI video generation, and Veo on the Gemini API and Vertex AI are served as jobs with an explicit state machine: `queued`, `in_progress`, then `completed` or `failed`.
- xAI reports the same job as `pending`, `done`, or `failed`, and a pending Veo operation omits `done`.
- Each status read advances a job one step. By default the first read reports `in_progress`, and the second completes it with a real H.264 MP4 at the requested size and duration.
- The AI SDK refuses `localhost` downloads, so pass `download` to `experimental_generateVideo` for xAI and Gemini API Veo:

```typescript
import { experimental_generateVideo as generateVideo } from "ai";
import { createGoogleGenerativeAI } from "@ai-sdk/google";

const google = createGoogleGenerativeAI({ baseURL: "http://localhost:4014/v1beta", apiKey: "test" });
const { video } = await generateVideo({
  model: google.video("veo-3.1-generate-preview"),
  prompt: "waves at sunset",
  poll: { intervalMs: 10 },
  download: async ({ url }) => {
    const response = await fetch(url);
    return { data: new Uint8Array(await response.arrayBuffer()), mediaType: "video/mp4" };
  },
});
```

Script slow or failing jobs:

```yaml
ai:
  rules:
    - id: blocked
      match: { task: video, textContains: violence }
      reply: [{ type: video_error, code: moderation_blocked, message: Blocked., polls: 2 }]
    - id: slow
      match: { task: video }
      reply: [{ type: video, polls: 5 }]
```

### Decisions

- Decision models answer typed questions with probabilities.
- Supported surfaces, all offline: `openai.decisions.create`, `@google/genai` `ai.decisions.create`, the TypeSafe SDK's `systemOne`, OpenRouter `alpha.decisions.create`, Perplexity's `/v1/decisions`, and AI SDK `experimental_decide` with `@ai-sdk/openai`, `@ai-sdk/google`, or `@ai-sdk/perplexity`.
- Point the TypeSafe SDK at the emulator with `baseURL`.
- Pass `serverURL` per call to the OpenRouter SDK's decisions method. It ignores the client-level `serverURL`.

```typescript
import { experimental_decide as decide } from "ai";
import { createOpenAI } from "@ai-sdk/openai";

const openai = createOpenAI({ baseURL: "http://localhost:4014/v1", apiKey: "test" });
const { answers } = await decide({
  model: openai.decisionModel("gpt-6-luna"),
  state: "My order arrived broken.",
  questions: { damaged: { type: "boolean", instructions: "Is the item damaged?" } },
});
```

Script answers by question id:

```yaml
ai:
  rules:
    - id: triage
      match: { task: decision }
      reply:
        - type: decision
          answers: { damaged: 0.97, team: billing, urgency: 2 }
```

### OpenRouter API keys

- Provision keys the way OpenRouter's management API does. `POST /v1/keys` returns the new secret once as `key` and its record as `data`.
- `GET /v1/keys` lists records. `GET`, `PATCH`, and `DELETE /v1/keys/{hash}` address one by `data.hash`.
- `GET /v1/key` reports the key that sent the request. A Bearer token is required.
- Errors use `{ "error": { "code": 404, "message": "Resource not found" } }`.
- Hashed key metadata is kept when a test provisions keys.

Seed keys and a management key to keep secrets stable across runs:

```yaml
ai:
  managementKey: ops-management-key
  keys:
    - name: tenant-a
      key: tenant-a-key
      limit: 10
      limit_reset: monthly
```

- The key routes accept any token unless `managementKey` is set. Then only that token may create, list, read, update, or delete keys: a provisioned key gets 403 and a missing header gets 401. `GET /v1/key` still reports provisioned keys.
- `POST /_ai/reset` clears runtime-created keys and restores seeded keys.

### AI SDK gateway

Code that passes plain model strings goes through `@ai-sdk/gateway`, whose protocol the emulator serves for text, images, speech, transcription, video, and decisions. Point the AI SDK's default provider at it:

```typescript
import { createGateway, generateText } from "ai";

globalThis.AI_SDK_DEFAULT_PROVIDER = createGateway({ baseURL: "http://localhost:4014/v4/ai", apiKey: "test" });

await generateText({ model: "anthropic/claude-sonnet-5", prompt: "Hi" });
```

- Gateway routes match `format: gateway`.
- Errors come back in the gateway envelope that the client turns into typed errors such as `GatewayRateLimitError`.

## Control endpoints

### Access

- Control routes and the inspector accept same-origin requests and requests without `Origin`.
- Data routes accept requests without `Origin`, same-origin requests, and loopback browser origins (`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`). Foreign browser origins get 403.
- Host validation allows loopback names, IP addresses, and the base URL host to block DNS rebinding. For other hosts, pass `--base-url http://<host>:<port>` or set `publicUrl` in `createEmulateHandler`.

### Calls

```bash
curl -s http://localhost:4014/_ai/calls | jq
```

- Returns the last 500 calls as a JSON array, oldest first.
- Request fields include `seq`, `time`, `format`, `path`, `model`, `stream`, normalized `messages`, `tools`, `toolChoice`, `previousResponseId`, `references`, and `store`.
- Outcome fields include `matched`, the reply summary, `status`, `fault`, `delivery`, and `warnings`.
- `matched` is `{ id, remaining, rule }` for a rule, `{ default }` for a default, or `null` for a strict-mode miss. `rule` is the snapshot used to answer.
- `DELETE /_ai/calls` clears the call record and returns `{ "deleted": <count> }`.
- Prompts and tool arguments are recorded. API keys, auth headers, URL credentials, and file bytes are never recorded.

### Rules

```bash
curl -s http://localhost:4014/_ai/rules > rules.json
```

- `GET` returns `rules`, `strict`, `timing`, `random`, and `models`. Each rule reports `remaining`; `null` means unlimited.
- `PUT` replaces all five fields and returns the same shape as `GET`. Omitted fields reset to defaults, and all rules regain their full `times` budget.
- `PUT` ignores `remaining`, `port`, `baseUrl`, `keys`, and `managementKey`, so a `GET` body cannot drop the management key. An invalid body returns 400 with the failing path and keeps the active config.

Edit `rules.json`, then send the whole document:

```bash
curl -X PUT http://localhost:4014/_ai/rules \
  -H "Content-Type: application/json" --data @rules.json
```

### Reset and stored responses

- `POST /_ai/reset` or `reset()` restores seeded rules and budgets, clears calls and stored responses, and cancels active streams. The HTTP route returns `{ "reset": true }`.
- Responses stores the most recent 1000 replies and resolves `previous_response_id` and `item_reference` before matching. `store: false` skips storage but still records the call.
- Unknown references continue with empty context and appear as unresolved in the call record. A tool call without a matching `function_call_output` returns 400 unless its referenced history is missing.
- Every reply carries the documented response object, including `store`, `image.context_compression`, `input_transformations`, `tool_usage`, `service_tier` and a model-dependent `reasoning.context` (`all_turns` from `gpt-5.6`, `current_turn` before). Streamed deltas carry a deterministic `obfuscation` pad unless the request sets `stream_options.include_obfuscation: false`.

## Recipes

Run these against the local emulator. The rule-install commands replace the full runtime config, so use a disposable instance.

### Two-step tool loop

Install rules for the initial tool call and its continuation:

```bash
curl -X PUT http://localhost:4014/_ai/rules \
  -H "Content-Type: application/json" \
  -d '{"rules":[
    {"id":"weather-call","match":{"textContains":"weather","tool":"get_weather","hasToolResult":false},
     "reply":[{"type":"tool_call","name":"get_weather","arguments":{"city":"Paris"}}]},
    {"id":"weather-result","match":{"hasToolResult":true},
     "reply":[{"type":"text","text":"The temperature in Paris is 20 C."}]}
  ]}'
```

```typescript
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, jsonSchema, stepCountIs, tool } from "ai";

const openai = createOpenAI({ baseURL: "http://localhost:4014/v1", apiKey: "test" });
const result = await generateText({
  model: openai("gpt-x"),
  prompt: "What is the weather in Paris?",
  tools: {
    get_weather: tool({
      inputSchema: jsonSchema<{ city: string }>({
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      }),
      execute: async ({ city }) => ({ city, temperatureC: 20 }),
    }),
  },
  stopWhen: stepCountIs(2),
});
console.log(result.text);
```

- In Responses mode, `@ai-sdk/openai` 3.x references assistant text and tool calls with `item_reference`. Version 4.x sends pure tool-call history inline and references assistant text.
- Use `openai.chat("gpt-x")` to send the tool history inline with Chat Completions.

### Retry once after a 429

Install a one-use error before the success rule. The OpenAI SDK retries 429s and honors `retry-after`.

```bash
curl -X PUT http://localhost:4014/_ai/rules \
  -H "Content-Type: application/json" \
  -d '{"rules":[
    {"id":"rate-limit-once","match":{"textContains":"retry"},"times":1,
     "error":{"status":429,"message":"Injected rate limit.","headers":{"retry-after":"1"}}},
    {"id":"success","match":{"textContains":"retry"},
     "reply":[{"type":"text","text":"Recovered after the retry."}]}
  ]}'
```

```typescript
import OpenAI from "openai";

const openai = new OpenAI({ baseURL: "http://localhost:4014/v1", apiKey: "test", maxRetries: 1 });
await openai.chat.completions.create({ model: "gpt-x", messages: [{ role: "user", content: "Please retry this." }] });
```

Check `GET /_ai/calls` for the 429 followed by a successful retry.

### Structured output

Run without a matching rule to generate a deterministic object from the schema:

```typescript
import { createOpenAI } from "@ai-sdk/openai";
import { generateObject } from "ai";
import { z } from "zod";

const openai = createOpenAI({ baseURL: "http://localhost:4014/v1", apiKey: "test" });
const { object } = await generateObject({
  model: openai("gpt-x"),
  schema: z.object({ name: z.string(), minutes: z.number() }),
  prompt: "Plan a short workout.",
});
console.log(object);
```

To return a specific object, add this rule under `ai.rules` before starting (or install it with `PUT /_ai/rules`):

```yaml
- id: workout
  match: { textContains: workout }
  reply: [{ type: object, value: { name: Squats, minutes: 15 } }]
```

### Reasoning

Responses returns a reasoning summary; Messages returns signed `thinking` before text or tool calls. Chat Completions sends the same text in the rule's `reasoningField`, `reasoning_content` or `reasoning`, and reports only `reasoning_tokens` in usage without one.

Add this rule under `ai.rules` before starting (or install it with `PUT /_ai/rules`), then send a prompt containing `explain`:

```yaml
- id: think-first
  match: { textContains: explain }
  reasoningField: reasoning_content
  reply:
    - { type: reasoning, text: The user wants a short explanation. }
    - { type: text, text: Here is the explanation. }
```

`reasoningField` names the field an OpenAI-compatible provider uses: `reasoning` for OpenRouter, Groq, Ollama, and current vLLM, or `reasoning_content` for DeepSeek, Fireworks, xAI, and older vLLM.

```bash
curl -s http://localhost:4014/v1/responses \
  -H "Content-Type: application/json" -d '{"model":"gpt-x","input":"Please explain."}'
```

### Streaming failures and stalls

Add this rule under `ai.rules` before starting (or install it with `PUT /_ai/rules`), then send a streaming request with a client timeout below `stallMs`. The record can show `fault: stall` and `delivery: client_aborted` on the same call.

```yaml
- id: slow
  match: { stream: true }
  reply: [{ type: text, text: Partial answer that stalls. }]
  timing: { ttftMs: 200, chunkDelayMs: 50 }
  fault: { afterChunks: 2, kind: stall, stallMs: 30000 }
```

```bash
curl -sSN --max-time 2 http://localhost:4014/v1/responses \
  -H "Content-Type: application/json" -d '{"model":"gpt-x","input":"Hi","stream":true}'
```

### Strict mode

Stop any instance on port `4014`, save this as `strict.yaml`, start the emulator, and send the Responses request above. The native 400 names the model and tools and prints a suggested rule as YAML and JSON.

```yaml
ai:
  strict: true
  rules: []
```

```bash
npx emulate start --service ai --port 4014 --seed strict.yaml
```

**Before `PUT`:** Read `GET /_ai/rules` and add the suggested rule to that complete config. Replace the placeholder reply text before sending, or it becomes the live reply.

## Limits

- Refusals: `@ai-sdk/openai` 3.x and 4.x fail to parse native Responses refusal parts in non-streaming calls and drop them in streams. Chat parsing omits `refusal`.
- Refusal testing: Use the official `openai` SDK for native refusals. For AI SDK tests, script the same content as `text`.
- Attachments: Input only; the emulator does not fetch remote files or use file contents to generate replies. Inline bytes are decoded only to record name, media type, size, and SHA-256; URL and file-id references have no size or hash.
  - Responses: `input_file` accepts inline data, a URL, or a file id. Use `input_image` for images.
  - Chat Completions: PDF `file` parts accept inline data or a file id, not a URL. Images use `image_url`.
  - Messages: Images and documents accept `http` or `https` URLs. Base64 sources require `image/jpeg`, `image/png`, `image/gif`, or `image/webp` for images and `application/pdf` for documents.
  - Validation: Malformed inline data returns a native 400. `@ai-sdk/openai` rejects types other than images or PDFs before sending unless `passThroughUnsupportedFiles` is set.
- Unsupported OpenAI features: On the OpenAI routes, result-changing features outside this version return a native 400 naming the feature: hosted tools, custom tools, allowed tool choice, background mode, the Conversations API, multiple candidates, audio input and output on Responses, and legacy functions.
- Unimplemented routes: Paths with no route return the native 404 naming the supported paths: the Gemini Interactions API, embeddings, image variations, file uploads, input item listing, OpenAI token counting, and response cancellation.
- Ignored fields: Unknown optional request fields and OpenRouter `reasoning` fields have no effect. Replies do not support templating, and token usage is estimated.

## Verify

```bash
curl -s http://localhost:4014/_ai/calls | jq 'last | {format, model, matched, status, delivery}'
```

Open `http://localhost:4014/` for the read-only **Calls** and **Rules** tabs.

## Custom emulators alongside built-ins

- Scaffold with `npx emulate init --custom inventory`.
- Register it in `emulate.config.ts` with `defineConfig` from `emulate`, alongside built-ins such as `{ emulator: "ai" }`.
- Run `npx emulate start --watch` to reload imports and see custom state at the printed `/_emulate` URL. Successful reloads restore the seed.
- Existing flat seed configs still work; use `--config` to select an explicit file. See [Custom emulators](https://emulate.dev/docs/custom-emulators).
