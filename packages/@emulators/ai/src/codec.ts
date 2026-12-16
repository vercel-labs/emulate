import type { Store } from "@emulators/core";
import type { SseFrame } from "./sse.js";
import type { AiState } from "./state.js";
import type { AIRequest, AiFormat, HttpFailure, Reply } from "./types.js";

/** The fixed `created` timestamp every codec stamps on replies so output repeats exactly. */
export const CREATED_AT = 1730000000;

/** What a codec receives for one request: the store, its state, and a deterministic id factory. */
export interface CodecContext {
  store: Store;
  state: AiState;
  path: string;
  /** The scheme, host, and port the request was addressed to, for URLs the client must fetch back. */
  origin?: string;
  /** The request headers, for wire formats that carry the model or streaming flag outside the body. */
  headers?: Headers;
  /**
   * Keeps each reply for replay even when the request sets `store: false`, which a transport does when its client
   * chains the next turn by `previous_response_id`. The caller removes those responses when the session ends.
   */
  retain?: boolean;
  /**
   * Names the connection that retains those replies. A response kept for one connection replays for that connection
   * alone, so a client that learns its id still cannot read the conversation behind it.
   */
  session?: string;
  makeId(prefix: string): string;
}

/** A decoded request plus codec-private data the encoder needs, such as Chat's include_usage flag. */
export interface Decoded {
  request: AIRequest;
  extras: Record<string, unknown>;
}

/** One wire format. The dispatcher selects it by path suffix and never sees wire shapes. */
export interface Codec {
  format: AiFormat;
  /** Validates and normalizes a parsed JSON body; throws AiRequestError for client errors. */
  decode(body: unknown, ctx: CodecContext): Decoded;
  /** Renders a complete non-streaming reply body. */
  encodeJson(reply: Reply, decoded: Decoded, ctx: CodecContext): unknown;
  /** Renders a complete reply as ordered SSE frames, ending with the format's terminal event. */
  streamFrames(reply: Reply, decoded: Decoded, ctx: CodecContext): SseFrame[];
  /** Renders an HTTP failure as the format's native error body. */
  errorBody(failure: HttpFailure, requestId: string): unknown;
  /** Called once the reply is decided and before any byte is sent, so a codec can persist state such as stored responses. */
  afterReply?(reply: Reply, decoded: Decoded, ctx: CodecContext): void;
}
