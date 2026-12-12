import { clampMaxBodyBytes, clampMaxRequests, createRedactor, type Redactor } from "./redaction.js";

const DEFAULT_TIMEOUT_MS = 30_000;

const HOP_BY_HOP_HEADERS = [
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-connection",
  "content-length",
];

const DECODED_BODY_HEADERS = [
  "content-encoding",
  "transfer-encoding",
  "content-length",
  "connection",
  "keep-alive",
  "proxy-connection",
  "upgrade",
];

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

type StreamingRequestInit = RequestInit & { duplex?: "half" };

interface CapturedBody {
  bytes: Uint8Array;
  truncated: boolean;
}

/** One request and response pair a recording proxy captured. */
export interface RecordedExchange {
  method: string;
  path: string;
  requestHeaders: Record<string, string>;
  responseStatus: number;
  responseHeaders: Record<string, string>;
  responseBody: unknown;
  truncated: boolean;
}

/** Settings for a recording proxy that forwards to one upstream origin. */
export interface RecordingProxyOptions {
  upstream: string;
  maxRequests?: number;
  maxBodyBytes?: number;
  redact?: string[];
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

/** A streaming forwarder that keeps a redacted history of the exchanges it handled. */
export interface RecordingProxy {
  /** Normalized upstream base URL without a trailing slash. */
  readonly upstream: string;
  /** Upstream base URL safe to print, with credentials and sensitive query values removed. */
  readonly redactedUpstream: string;
  fetch(request: Request): Promise<Response>;
  recordings(): readonly RecordedExchange[];
  clear(): void;
  /** Resolves once every in-flight body capture has finished. */
  flush(): Promise<void>;
}

/** Creates a streaming forwarder to an upstream origin that records redacted exchanges. */
export function createRecordingProxy(options: RecordingProxyOptions): RecordingProxy {
  const target = parseUpstream(options.upstream);
  const maxRequests = clampMaxRequests(options.maxRequests);
  const maxBodyBytes = clampMaxBodyBytes(options.maxBodyBytes);
  const redactor = createRedactor(options.redact, maxBodyBytes);
  const timeoutMs = Math.floor(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error("timeoutMs must be a nonnegative number");
  const fetchUpstream = options.fetch ?? globalThis.fetch;
  const basePath = target.pathname.replace(/\/+$/, "");
  const auth =
    target.username || target.password ? `${target.username}${target.password ? `:${target.password}` : ""}@` : "";
  const upstream = `${target.protocol}//${auth}${target.host}${basePath}`;
  const redactedUpstream = redactor.redactUrl(upstream).replace(/\/$/, "");
  const targetBase = `${target.origin}${basePath}`;
  const credentials =
    target.username || target.password
      ? `Basic ${Buffer.from(`${decode(target.username)}:${decode(target.password)}`).toString("base64")}`
      : undefined;
  const secrets = [options.upstream, target.username, target.password, decode(target.username), decode(target.password)]
    .filter((secret) => secret.length > 0)
    .sort((a, b) => b.length - a.length);
  const exchanges: RecordedExchange[] = [];
  const pending = new Set<Promise<void>>();

  function failureResponse(error: unknown): Response {
    const raw = error instanceof Error && error.message ? error.message : "unknown error";
    const message = secrets.reduce((text, secret) => text.split(secret).join("[redacted]"), raw);
    return new Response(`Upstream request failed: ${message}`, {
      status: 502,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  function remember(exchange: RecordedExchange): void {
    exchanges.push(exchange);
    if (exchanges.length > maxRequests) exchanges.splice(0, exchanges.length - maxRequests);
  }

  function capture(stream: ReadableStream<Uint8Array>, exchange: RecordedExchange, contentType: string): void {
    const task = (async () => {
      try {
        const captured = await readBounded(stream, maxBodyBytes);
        exchange.truncated = captured.truncated;
        exchange.responseBody = decodeBody(captured, contentType, redactor);
      } catch {
        exchange.responseBody = undefined;
      }
    })();
    pending.add(task);
    void task.finally(() => pending.delete(task));
  }

  async function forward(request: Request): Promise<Response> {
    const requestUrl = new URL(request.url);
    const requestHeaders = new Headers(request.headers);
    for (const name of HOP_BY_HOP_HEADERS) requestHeaders.delete(name);
    requestHeaders.delete("accept-encoding");
    if (credentials && !requestHeaders.has("authorization")) requestHeaders.set("authorization", credentials);
    const init: StreamingRequestInit = { method: request.method, headers: requestHeaders };
    if (timeoutMs > 0) init.signal = AbortSignal.timeout(timeoutMs);
    if (request.body && request.method !== "GET" && request.method !== "HEAD") {
      init.body = request.body;
      init.duplex = "half";
    }

    let upstreamResponse: Response;
    try {
      upstreamResponse = await fetchUpstream(`${targetBase}${requestUrl.pathname}${requestUrl.search}`, init);
    } catch (error) {
      return failureResponse(error);
    }

    const responseHeaders = new Headers(upstreamResponse.headers);
    for (const name of DECODED_BODY_HEADERS) responseHeaders.delete(name);
    const exchange: RecordedExchange = {
      method: request.method,
      path: redactor.redactPath(requestUrl),
      requestHeaders: redactor.redactHeaders(request.headers),
      responseStatus: upstreamResponse.status,
      responseHeaders: redactor.redactHeaders(responseHeaders),
      responseBody: undefined,
      truncated: false,
    };
    remember(exchange);

    if (request.method === "HEAD" || NULL_BODY_STATUSES.has(upstreamResponse.status) || !upstreamResponse.body) {
      if (upstreamResponse.body) void upstreamResponse.body.cancel().catch(() => {});
      return new Response(null, { status: upstreamResponse.status, headers: responseHeaders });
    }

    const [clientBody, recordedBody] = upstreamResponse.body.tee();
    capture(recordedBody, exchange, upstreamResponse.headers.get("content-type") ?? "");
    return new Response(clientBody, { status: upstreamResponse.status, headers: responseHeaders });
  }

  return {
    upstream,
    redactedUpstream,
    fetch: forward,
    recordings: () => exchanges.slice(),
    clear: () => {
      exchanges.length = 0;
    },
    flush: async () => {
      while (pending.size > 0) await Promise.all([...pending]);
    },
  };
}

function parseUpstream(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Recording proxy upstream must be an absolute http or https URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Recording proxy upstream must be an absolute http or https URL");
  }
  return url;
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

async function readBounded(stream: ReadableStream<Uint8Array>, limit: number): Promise<CapturedBody> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return { bytes: concat(parts, size), truncated: false };
      if (chunk.value.byteLength === 0) continue;
      const remaining = limit - size;
      if (chunk.value.byteLength > remaining) {
        if (remaining > 0) parts.push(chunk.value.subarray(0, remaining));
        return { bytes: concat(parts, limit), truncated: true };
      }
      parts.push(chunk.value);
      size += chunk.value.byteLength;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

function concat(parts: Uint8Array[], size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

function decodeBody(captured: CapturedBody, contentType: string, redactor: Redactor): unknown {
  if (captured.bytes.byteLength === 0) return undefined;
  const type = contentType.split(";")[0]!.trim().toLowerCase();
  if (!isTextual(type)) return undefined;
  const text = new TextDecoder().decode(captured.bytes);
  if (captured.truncated) return type.includes("json") || type.includes("x-www-form-urlencoded") ? undefined : text;
  if (type.includes("json")) {
    try {
      return redactor.redactValue(JSON.parse(text));
    } catch {
      return undefined;
    }
  }
  if (type.includes("x-www-form-urlencoded"))
    return redactor.redactValue(Object.fromEntries(new URLSearchParams(text)));
  return text;
}

function isTextual(type: string): boolean {
  return (
    type.startsWith("text/") ||
    type.includes("json") ||
    type.includes("xml") ||
    type.includes("javascript") ||
    type.includes("x-www-form-urlencoded") ||
    type === "application/graphql" ||
    type === "application/csv"
  );
}
