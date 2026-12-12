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
  "proxy-authorization",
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

const URL_PATTERN = /https?:\/\/[^\s"'<>]+/g;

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
  /** Resolves once every in-flight upstream request and body capture has finished. */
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
  const upstreamBasic =
    target.username || target.password
      ? Buffer.from(`${decode(target.username)}:${decode(target.password)}`).toString("base64")
      : undefined;
  const credentials = upstreamBasic ? `Basic ${upstreamBasic}` : undefined;
  const secrets = [
    options.upstream,
    target.username,
    target.password,
    decode(target.username),
    decode(target.password),
    upstreamBasic,
  ]
    .filter((secret): secret is string => Boolean(secret && secret.length > 0))
    .sort((a, b) => b.length - a.length);
  const exchanges: RecordedExchange[] = [];
  const pending = new Set<Promise<void>>();

  function redactUrls(text: string): string {
    return text.replace(URL_PATTERN, (match) => {
      try {
        return redactor.redactUrl(match);
      } catch {
        return "[redacted-url]";
      }
    });
  }

  function failureResponse(error: unknown, requestAuthorization?: string | null): Response {
    const raw = error instanceof Error && error.message ? error.message : "unknown error";
    const sensitive = [requestAuthorization, credentials, ...secrets]
      .filter((secret): secret is string => Boolean(secret))
      .sort((a, b) => b.length - a.length);
    const message = sensitive.reduce((text, secret) => text.split(secret).join("[redacted]"), redactUrls(raw));
    return new Response(`Upstream request failed: ${message}`, {
      status: 502,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  function remember(exchange: RecordedExchange): void {
    exchanges.push(exchange);
    if (exchanges.length > maxRequests) exchanges.splice(0, exchanges.length - maxRequests);
  }

  function track(task: Promise<unknown>): void {
    const settled = task.then(
      () => undefined,
      () => undefined,
    );
    pending.add(settled);
    void settled.then(() => pending.delete(settled));
  }

  function capture(
    stream: ReadableStream<Uint8Array>,
    exchange: RecordedExchange,
    contentType: string,
    signal: AbortSignal,
  ): void {
    track(
      (async () => {
        try {
          const captured = await readBounded(stream, maxBodyBytes, signal);
          exchange.truncated = captured.truncated;
          exchange.responseBody = decodeBody(captured, contentType, redactor);
        } catch {
          exchange.responseBody = undefined;
        }
      })(),
    );
  }

  async function forward(request: Request): Promise<Response> {
    const requestUrl = new URL(request.url);
    const requestHeaders = forwardRequestHeaders(request.headers);
    if (credentials && !requestHeaders.has("authorization")) requestHeaders.set("authorization", credentials);
    const signal = timeoutMs > 0 ? AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)]) : request.signal;
    const init: StreamingRequestInit = { method: request.method, headers: requestHeaders, redirect: "manual", signal };
    if (request.body && request.method !== "GET" && request.method !== "HEAD") {
      init.body = request.body;
      init.duplex = "half";
    }

    let upstreamResponse: Response;
    try {
      upstreamResponse = await fetchUpstream(`${targetBase}${requestUrl.pathname}${requestUrl.search}`, init);
    } catch (error) {
      return failureResponse(error, request.headers.get("authorization"));
    }

    const responseHeaders = forwardedResponseHeaders(upstreamResponse, request.method);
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
    capture(recordedBody, exchange, upstreamResponse.headers.get("content-type") ?? "", signal);
    return new Response(clientBody, { status: upstreamResponse.status, headers: responseHeaders });
  }

  return {
    upstream,
    redactedUpstream,
    fetch: (request: Request) => {
      const response = forward(request);
      track(response);
      return response;
    },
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

/** Copies request headers without connection-scoped fields or headers named in `Connection`. */
function forwardRequestHeaders(source: Headers): Headers {
  const headers = new Headers(source);
  const connection = headers.get("connection");
  for (const name of HOP_BY_HOP_HEADERS) headers.delete(name);
  for (const name of connection ? connection.split(",") : []) headers.delete(name.trim().toLowerCase());
  headers.delete("accept-encoding");
  return headers;
}

/** Copies upstream headers and drops `Content-Length` whenever the forwarded body may differ in length. */
function forwardedResponseHeaders(source: Response, method: string): Headers {
  const headers = new Headers(source.headers);
  const encoded = headers.has("content-encoding");
  const hasBody = !(method === "HEAD" || NULL_BODY_STATUSES.has(source.status));
  for (const name of DECODED_BODY_HEADERS) {
    if (name === "content-length" && !encoded && !hasBody) continue;
    headers.delete(name);
  }
  return headers;
}

/** Reads at most `limit` bytes, stopping when `signal` aborts so a closed client stream is released. */
async function readBounded(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  signal: AbortSignal,
): Promise<CapturedBody> {
  const reader = stream.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });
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
    signal.removeEventListener("abort", cancel);
    cancel();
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

/** Parses a redacted preview of JSON and form bodies; every other content type is streamed but not retained. */
function decodeBody(captured: CapturedBody, contentType: string, redactor: Redactor): unknown {
  if (captured.truncated || captured.bytes.byteLength === 0) return undefined;
  const type = contentType.split(";")[0]!.trim().toLowerCase();
  const text = new TextDecoder().decode(captured.bytes);
  if (isJsonType(type)) {
    try {
      return redactor.redactValue(JSON.parse(text));
    } catch {
      return undefined;
    }
  }
  if (type === "application/x-www-form-urlencoded")
    return redactor.redactValue(Object.fromEntries(new URLSearchParams(text)));
  return undefined;
}

/** True for `application/json` and any `+json` media type. */
function isJsonType(type: string): boolean {
  return type === "application/json" || type.endsWith("+json");
}
