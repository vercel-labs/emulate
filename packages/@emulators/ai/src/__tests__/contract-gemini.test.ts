import { getEventListeners } from "node:events";
import { createServer } from "@emulators/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { aiPlugin } from "../index.js";
import { imageSize, sniffImageType } from "../media/pixels.js";
import { getAiState } from "../state.js";

vi.mock("@emulators/ai", async () => import("../index.js"));

interface EmulatorHandle {
  readonly url: string;
  close(): Promise<void>;
}

let emulator: EmulatorHandle;
let origin: string;

beforeAll(async () => {
  const entry = new URL("../../../../emulate/src/api.ts", import.meta.url).href;
  const { createEmulator } = (await import(entry)) as {
    createEmulator(options: { service: "ai"; port: number }): Promise<EmulatorHandle>;
  };
  emulator = await createEmulator({ service: "ai", port: 0 });
  origin = new URL(emulator.url).origin;
});

afterAll(async () => {
  await emulator.close();
});

beforeEach(async () => {
  expect((await fetch(`${origin}/_ai/reset`, { method: "POST" })).status).toBe(200);
});

interface GeminiPart {
  text?: string;
  thought?: boolean;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { id?: string; name: string; args: Record<string, unknown> };
  thoughtSignature?: string;
}

interface GeminiUsage {
  promptTokenCount: number;
  candidatesTokenCount: number;
  totalTokenCount: number;
  thoughtsTokenCount?: number;
  promptTokensDetails?: Array<{ modality: string; tokenCount: number }>;
  serviceTier?: string;
}

interface GeminiChunk {
  candidates: Array<{ finishReason?: string; content: { role: string; parts: GeminiPart[] } }>;
  usageMetadata?: GeminiUsage;
}

async function generate(model: string, body: unknown, stream = false): Promise<Response> {
  return fetch(`${origin}/v1beta/models/${model}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": "test" },
    body: JSON.stringify(body),
  });
}

async function partsOf(response: Response): Promise<GeminiPart[]> {
  const body = (await response.json()) as { candidates: Array<{ content: { parts: GeminiPart[] } }> };
  return body.candidates[0].content.parts;
}

async function chunksOf(response: Response): Promise<GeminiChunk[]> {
  const stream = await response.text();
  return stream
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as GeminiChunk);
}

async function setRules(rules: unknown[]): Promise<void> {
  const response = await fetch(`${origin}/_ai/rules`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ rules }),
  });
  expect(response.status).toBe(200);
}

describe("gemini contract", () => {
  it("answers and streams text with the shared rules and defaults", async () => {
    expect(await partsOf(await generate("gemini-3-flash", { contents: [{ parts: [{ text: "hello" }] }] }))).toEqual([
      { text: "hello", thoughtSignature: expect.any(String) },
    ]);
    const chunks = await chunksOf(
      await generate("gemini-3-flash", { contents: [{ parts: [{ text: "two words" }] }] }, true),
    );
    expect(chunks.map((chunk) => chunk.candidates[0].content.parts[0].text).join("")).toBe("two words");
    expect(chunks.at(-1)?.candidates[0].finishReason).toBe("STOP");
  });

  it("reports prompt modalities and the requested service tier", async () => {
    const text = (await (await generate("gemini-3-flash", { contents: [{ parts: [{ text: "hello" }] }] })).json()) as {
      usageMetadata: GeminiUsage;
    };
    expect(text.usageMetadata).toEqual({
      promptTokenCount: expect.any(Number),
      candidatesTokenCount: expect.any(Number),
      totalTokenCount: expect.any(Number),
      promptTokensDetails: [{ modality: "TEXT", tokenCount: expect.any(Number) }],
      serviceTier: "standard",
    });
    const image = (await (
      await generate("gemini-3-flash", {
        contents: [{ parts: [{ text: "describe" }, { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } }] }],
        serviceTier: "priority",
      })
    ).json()) as { usageMetadata: GeminiUsage };
    const details = image.usageMetadata.promptTokensDetails ?? [];
    expect(details.map((detail) => detail.modality).sort()).toEqual(["IMAGE", "TEXT"]);
    expect(details.reduce((sum, detail) => sum + detail.tokenCount, 0)).toBe(image.usageMetadata.promptTokenCount);
    expect(image.usageMetadata.serviceTier).toBe("priority");
  });

  it("reports video prompt tokens separately", async () => {
    const video = (await (
      await generate("gemini-3-flash", {
        contents: [
          { parts: [{ text: "describe" }, { inlineData: { mimeType: "video/mp4", data: "AAAAIGZ0eXBpc29t" } }] },
        ],
      })
    ).json()) as { usageMetadata: GeminiUsage };
    const details = video.usageMetadata.promptTokensDetails ?? [];
    expect(details.map((detail) => detail.modality).sort()).toEqual(["TEXT", "VIDEO"]);
    expect(details.reduce((sum, detail) => sum + detail.tokenCount, 0)).toBe(video.usageMetadata.promptTokenCount);
  });

  it("returns function calls with a thought signature when a tool is forced", async () => {
    const parts = await partsOf(
      await generate("gemini-3-flash", {
        contents: [{ parts: [{ text: "weather" }] }],
        tools: [
          {
            functionDeclarations: [
              { name: "get_time" },
              {
                name: "get_weather",
                parameters: { type: "OBJECT", properties: { city: { type: "STRING" } }, propertyOrdering: ["city"] },
              },
            ],
          },
        ],
        toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["get_weather", "get_time"] } },
      }),
    );
    expect(parts[0].functionCall?.name).toBe("get_weather");
    expect(parts[0].thoughtSignature).toEqual(expect.any(String));
  });

  it("signs only the last text part of a reply that makes no function call", async () => {
    await setRules([
      {
        id: "parts",
        match: {},
        reply: [
          { type: "reasoning", text: "hmm" },
          { type: "text", text: "first " },
          { type: "text", text: "second" },
        ],
      },
    ]);
    const parts = await partsOf(
      await generate("gemini-3-flash", {
        contents: [{ parts: [{ text: "hello" }] }],
        generationConfig: { thinkingConfig: { includeThoughts: true } },
      }),
    );
    expect(parts.map((part) => part.text)).toEqual(["hmm", "first ", "second"]);
    expect(parts[0]).toEqual({ text: "hmm", thought: true });
    expect(parts[1]).toEqual({ text: "first " });
    expect(parts[2]).toEqual({ text: "second", thoughtSignature: expect.any(String) });
  });

  it("streams text in Gemini's frame shape", async () => {
    const chunks = await chunksOf(
      await generate("gemini-3-flash", { contents: [{ parts: [{ text: "two words" }] }] }, true),
    );
    const terminal = chunks.at(-1);
    expect(terminal?.candidates[0].finishReason).toBe("STOP");
    expect(terminal?.candidates[0].content.parts).toEqual([{ text: "", thoughtSignature: expect.any(String) }]);
    expect(chunks.slice(0, -1).every((chunk) => chunk.candidates[0].finishReason === undefined)).toBe(true);
    for (const chunk of chunks) {
      expect(chunk.usageMetadata).toEqual({
        promptTokenCount: expect.any(Number),
        candidatesTokenCount: expect.any(Number),
        totalTokenCount: expect.any(Number),
        promptTokensDetails: [{ modality: "TEXT", tokenCount: expect.any(Number) }],
        serviceTier: "standard",
      });
      expect(chunk.usageMetadata?.promptTokensDetails?.[0].tokenCount).toBe(chunk.usageMetadata?.promptTokenCount);
    }
  });

  it("streams parallel calls together and signs only the first call", async () => {
    await setRules([
      {
        id: "calls",
        match: {},
        reply: [
          { type: "tool_call", id: "call_a", name: "find_order", arguments: { orderNumber: "A-1" } },
          { type: "tool_call", id: "call_b", name: "track_parcel", arguments: { parcelId: "P-1" } },
        ],
      },
    ]);
    const chunks = await chunksOf(
      await generate("gemini-3-flash", { contents: [{ parts: [{ text: "where" }] }] }, true),
    );
    expect(chunks).toHaveLength(2);
    expect(chunks[0].candidates[0]).toEqual({
      content: {
        role: "model",
        parts: [
          {
            functionCall: { id: "call_a", name: "find_order", args: { orderNumber: "A-1" } },
            thoughtSignature: expect.any(String),
          },
          { functionCall: { id: "call_b", name: "track_parcel", args: { parcelId: "P-1" } } },
        ],
      },
      index: 0,
    });
    expect(chunks[1].candidates[0]).toEqual({
      content: { role: "model", parts: [{ text: "" }] },
      finishReason: "STOP",
      index: 0,
    });
    for (const chunk of chunks) {
      expect(chunk.usageMetadata).toEqual({
        promptTokenCount: expect.any(Number),
        candidatesTokenCount: expect.any(Number),
        totalTokenCount: expect.any(Number),
        promptTokensDetails: [{ modality: "TEXT", tokenCount: expect.any(Number) }],
        serviceTier: "standard",
      });
    }
  });

  it("signs one call per turn across hidden and visible reasoning", async () => {
    await setRules([
      {
        id: "interleaved",
        match: {},
        reply: [
          { type: "tool_call", id: "call_a", name: "find_order", arguments: { orderNumber: "A-1" } },
          { type: "reasoning", text: "consider the parcel" },
          { type: "tool_call", id: "call_b", name: "track_parcel", arguments: { parcelId: "P-1" } },
        ],
      },
    ]);
    const hidden = await chunksOf(
      await generate("gemini-3-flash", { contents: [{ parts: [{ text: "where" }] }] }, true),
    );
    const signed = {
      functionCall: { id: "call_a", name: "find_order", args: { orderNumber: "A-1" } },
      thoughtSignature: expect.any(String),
    };
    const unsigned = { functionCall: { id: "call_b", name: "track_parcel", args: { parcelId: "P-1" } } };
    expect(hidden).toHaveLength(2);
    expect(hidden[0].candidates[0].content.parts).toEqual([signed, unsigned]);
    expect(hidden[1].candidates[0].content.parts).toEqual([{ text: "" }]);
    expect(hidden.some((chunk) => chunk.candidates[0].content.parts.some((part) => part.thought === true))).toBe(false);
    const visible = await chunksOf(
      await generate(
        "gemini-3-flash",
        {
          contents: [{ parts: [{ text: "where" }] }],
          generationConfig: { thinkingConfig: { includeThoughts: true } },
        },
        true,
      ),
    );
    const visibleCalls = visible.filter((chunk) =>
      chunk.candidates[0].content.parts.some((part) => part.functionCall !== undefined),
    );
    expect(visibleCalls).toHaveLength(2);
    expect(visibleCalls[0].candidates[0].content.parts).toEqual([signed]);
    expect(visibleCalls[1].candidates[0].content.parts).toEqual([unsigned]);
    expect(visible.some((chunk) => chunk.candidates[0].content.parts.some((part) => part.thought === true))).toBe(true);
    expect(visible.at(-1)?.candidates[0].content.parts).toEqual([{ text: "" }]);
  });

  it("reads snake_case field names and keeps schema property names", async () => {
    const forced = await partsOf(
      await generate("gemini-3-flash", {
        contents: [{ parts: [{ text: "weather" }] }],
        tools: [
          {
            function_declarations: [
              {
                name: "get_weather",
                parameters: { type: "OBJECT", properties: { city_name: { type: "STRING" } }, required: ["city_name"] },
              },
            ],
          },
        ],
        tool_config: { function_calling_config: { mode: "ANY" } },
      }),
    );
    expect(forced[0].functionCall?.name).toBe("get_weather");
    expect(Object.keys(forced[0].functionCall?.args ?? {})).toEqual(["city_name"]);
    const image = await partsOf(
      await generate("gemini-3-flash-image", {
        contents: [{ parts: [{ text: "a fox" }] }],
        generation_config: { response_modalities: ["IMAGE"], image_config: { aspect_ratio: "16:9" } },
      }),
    );
    expect(imageSize(new Uint8Array(Buffer.from(image[0].inlineData?.data ?? "", "base64")))).toEqual({
      width: 1024,
      height: 576,
    });
  });

  it("rejects non-string modalities without keeping the request scope", async () => {
    const server = createServer(aiPlugin, { baseUrl: "http://localhost:4000" });
    const state = getAiState(server.store);
    const before = getEventListeners(state.controller.signal, "abort").length;
    for (let i = 0; i < 3; i += 1) {
      const response = await server.app.request("http://localhost:4000/v1beta/models/gemini-3-flash:generateContent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: "x" }] }],
          generationConfig: { responseModalities: [{ toString: 1 }] },
        }),
      });
      expect(response.status).toBe(400);
    }
    expect(getEventListeners(state.controller.signal, "abort")).toHaveLength(before);
  });

  it("routes by the same field spelling decoding uses and releases the scope when matching fails", async () => {
    const server = createServer(aiPlugin, { baseUrl: "http://localhost:4000" });
    const state = getAiState(server.store);
    const before = getEventListeners(state.controller.signal, "abort").length;
    const forced = { tool_config: { function_calling_config: { mode: "ANY", allowed_function_names: ["missing"] } } };
    const conflicting = {
      generationConfig: { responseModalities: ["IMAGE"] },
      generation_config: { response_modalities: ["TEXT"] },
    };
    for (let i = 0; i < 3; i += 1) {
      const response = await server.app.request("http://localhost:4000/v1beta/models/gemini-3-flash:generateContent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ contents: [{ parts: [{ text: "x" }] }], ...conflicting, ...forced }),
      });
      expect(response.status).toBe(400);
    }
    expect(getEventListeners(state.controller.signal, "abort")).toHaveLength(before);
    expect(state.calls.map((call) => call.task ?? "text")).toEqual(["text", "text", "text"]);
  });

  it("rejects aspect ratios too large to size", async () => {
    const huge = "9".repeat(400);
    const response = await generate("gemini-3-flash-image", {
      contents: [{ parts: [{ text: "a fox" }] }],
      generationConfig: { responseModalities: ["IMAGE"], imageConfig: { aspectRatio: `${huge}:${huge}` } },
    });
    expect(response.status).toBe(400);
  });

  it("renders images and speech for IMAGE and AUDIO response modalities", async () => {
    const image = await partsOf(
      await generate("gemini-3-flash-image", {
        contents: [{ parts: [{ text: "a fox" }] }],
        generationConfig: { responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: "16:9" } },
      }),
    );
    const bytes = new Uint8Array(Buffer.from(image[0].inlineData?.data ?? "", "base64"));
    expect(sniffImageType(bytes)).toBe("image/png");
    expect(imageSize(bytes)).toEqual({ width: 1024, height: 576 });
    const speech = await partsOf(
      await generate("gemini-2.5-flash-preview-tts", {
        contents: [{ parts: [{ text: "x".repeat(30) }] }],
        generationConfig: { responseModalities: ["AUDIO"] },
      }),
    );
    expect(speech[0].inlineData?.mimeType).toBe("audio/L16;codec=pcm;rate=24000");
    expect(Buffer.from(speech[0].inlineData?.data ?? "", "base64").length).toBe(2 * 24000 * 2);
  });
  it("rejects unsupported speech sample rates and redacts file URIs", async () => {
    const speech = await generate("gemini-2.5-flash-preview-tts", {
      contents: [{ parts: [{ text: "x" }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        responseFormat: { audio: { mimeType: "AUDIO_MULAW", sampleRate: 2_000_000_000 } },
      },
    });
    expect(speech.status).toBe(400);
    await generate("gemini-3-flash", {
      contents: [
        {
          parts: [
            { text: "x" },
            { fileData: { mimeType: "audio/wav", fileUri: "https://files.example/a.wav?token=secret" } },
          ],
        },
      ],
    });
    const calls = await (await fetch(`${origin}/_ai/calls`)).text();
    expect(calls).toContain("https://files.example/a.wav");
    expect(calls).not.toContain("secret");
  });
});
