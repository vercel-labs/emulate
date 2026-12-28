/*!
 * This HTTP compatibility layer builds on Hono's API and design.
 * https://github.com/honojs/hono
 * Copyright (c) 2021 - present, Yusuke Wada and Hono contributors
 * MIT license: see THIRD_PARTY_NOTICES.md in the repository and npm packages.
 */
import { lookup } from "node:dns/promises";
import { connect, isIP } from "node:net";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { Duplex } from "node:stream";

type BodyInit = ConstructorParameters<typeof Response>[0];
type HeadersInit = ConstructorParameters<typeof Headers>[0];
type FormDataEntryValue = string | File;

export type ContentfulStatusCode = number;
export type Next = () => Promise<void>;

type VariablesOf<E> = unknown extends E
  ? Record<string, any>
  : E extends { Variables: infer V }
    ? V
    : Record<string, any>;
type HandlerResult = Response | void | Promise<Response | void>;

export type Handler<E = unknown, P extends string = string> = (c: Context<E, P>, next: Next) => HandlerResult;
export type MiddlewareHandler<E = unknown> = Handler<E>;
export type ErrorHandler<E = unknown> = (err: unknown, c: Context<E>) => Response | Promise<Response>;
export type FetchHandler = (request: Request) => Response | Promise<Response>;

export interface HttpOptions {
  strictRoutes?: boolean;
  strictJson?: boolean;
  onError?: (error: unknown, request: Request) => void;
}

export interface RouteInfo {
  method: string;
  path: string;
  source?: string;
}

interface CompiledPath {
  pattern: string;
  regex: RegExp;
  paramNames: string[];
}

interface Route<E> {
  method: string;
  compiled: CompiledPath;
  handlers: Handler<E>[];
  source?: string;
}

interface MatchedHandler<E> {
  handler: Handler<E>;
  params: Record<string, string>;
}

/** PEM-encoded certificate and private key served over HTTPS. */
export interface TlsOptions {
  cert: string | Buffer;
  key: string | Buffer;
}

/** A listening HTTP or HTTPS server returned by `serve`. */
export type ListeningServer = HttpServer | HttpsServer;

export interface ServeOptions {
  fetch: FetchHandler;
  port?: number;
  /** Listening address. Defaults to IPv4 loopback (127.0.0.1). */
  hostname?: string;
  /** Abort each request's signal and stop writing when the client closes the response before it finishes. */
  abortOnClose?: boolean;
  /** Answers a WebSocket upgrade. Without one, every upgrade is refused. */
  upgrade?: (request: IncomingMessage, socket: Duplex, head: Buffer) => void;
  /** Serve HTTPS with this certificate and key instead of plain HTTP. */
  tls?: TlsOptions;
}

export interface CorsOptions {
  origin?: string;
  allowMethods?: string[];
  allowHeaders?: string[];
  credentials?: boolean;
  maxAge?: number;
}

export class HonoRequest<P extends string = string> {
  readonly raw: Request;
  readonly url: string;
  readonly method: string;
  readonly path: string;

  constructor(
    request: Request,
    private readonly params: Record<string, string>,
    private readonly strictJson = false,
  ) {
    this.raw = request;
    this.url = request.url;
    this.method = request.method;
    this.path = new URL(request.url).pathname;
  }

  header(): Record<string, string>;
  header(name: string): string | undefined;
  header(name?: string): Record<string, string> | string | undefined {
    if (name) return this.raw.headers.get(name) ?? undefined;
    const headers: Record<string, string> = {};
    this.raw.headers.forEach((value, key) => {
      headers[key] = value;
    });
    return headers;
  }

  query(name: string): string | undefined {
    return new URL(this.url).searchParams.get(name) ?? undefined;
  }

  queries(name: string): string[] | undefined {
    const values = new URL(this.url).searchParams.getAll(name);
    return values.length > 0 ? values : undefined;
  }

  param(): Record<string, string>;
  param(name: string): string;
  param(name?: string): Record<string, string> | string {
    if (!name) return { ...this.params };
    return this.params[name] ?? "";
  }

  async json<T = any>(): Promise<T> {
    try {
      return (await this.raw.json()) as T;
    } catch (error) {
      if (!this.strictJson) throw error;
      throw Object.assign(new Error("Invalid JSON request body", { cause: error }), { status: 400 });
    }
  }

  text(): Promise<string> {
    return this.raw.text();
  }

  arrayBuffer(): Promise<ArrayBuffer> {
    return this.raw.arrayBuffer();
  }

  async parseBody(): Promise<Record<string, FormDataEntryValue | FormDataEntryValue[]>> {
    const contentType = this.header("Content-Type") ?? "";
    if (contentType.includes("multipart/form-data")) {
      return formDataToObject(await this.raw.formData());
    }
    if (contentType.includes("application/x-www-form-urlencoded")) {
      const params = new URLSearchParams(await this.raw.text());
      const out: Record<string, string | string[]> = {};
      for (const [key, value] of params) {
        appendBodyValue(out, key, value);
      }
      return out;
    }
    if (contentType.includes("application/json")) {
      const body = this.strictJson ? await this.json() : await this.raw.json().catch(() => ({}));
      return body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, FormDataEntryValue | FormDataEntryValue[]>)
        : {};
    }
    return {};
  }
}

const RENDERS_AS_PAGE = /html|xml|xsl|rdf|svg/i;

export class Context<E = unknown, P extends string = string> {
  readonly req: HonoRequest<P>;
  private readonly vars = new Map<string, unknown>();
  private readonly responseHeaders = new Headers();
  private readonly headerOperations: Array<{ name: string; value: string; append: boolean }> = [];
  private readonly appliedHeaders = new WeakMap<Response, number>();
  private responseStatus = 200;

  constructor(
    request: Request,
    params: Record<string, string>,
    private readonly notFoundHandler: (c: Context<E>) => Response | Promise<Response>,
    strictJson = false,
    private readonly stripHeadBody = true,
  ) {
    this.req = new HonoRequest<P>(request, params, strictJson);
  }

  get<K extends keyof VariablesOf<E> & string>(key: K): VariablesOf<E>[K] | undefined {
    return this.vars.get(key) as VariablesOf<E>[K] | undefined;
  }

  set<K extends keyof VariablesOf<E> & string>(key: K, value: VariablesOf<E>[K]): void {
    this.vars.set(key, value);
  }

  header(name: string, value: string, options?: { append?: boolean }): void {
    if (options?.append) this.responseHeaders.append(name, value);
    else this.responseHeaders.set(name, value);
    this.headerOperations.push({ name, value, append: options?.append === true });
  }

  status(status: number): void {
    this.responseStatus = status;
  }

  json(data: unknown, status?: ContentfulStatusCode, headers?: HeadersInit): Response {
    return this.response(JSON.stringify(data), status, defaultContentType(headers, "application/json; charset=UTF-8"));
  }

  text(text: string, status?: ContentfulStatusCode, headers?: HeadersInit): Response {
    return this.response(text, status, defaultContentType(headers, "text/plain; charset=UTF-8"));
  }

  html(html: string, status?: ContentfulStatusCode, headers?: HeadersInit): Response {
    return this.response(html, status, defaultContentType(headers, "text/html; charset=UTF-8"));
  }

  body(body: BodyInit | null, status?: ContentfulStatusCode, headers?: HeadersInit): Response {
    return this.response(body, status, headers);
  }

  /**
   * Sends bytes a caller uploaded. Browsers may not sniff the type, and types that render as a page
   * are sandboxed, so an uploaded file cannot run script in the origin that serves the emulator.
   */
  file(body: BodyInit, contentType: string, headers?: HeadersInit): Response {
    const merged = new Headers(headers);
    if (contentType) merged.set("Content-Type", contentType);
    merged.set("X-Content-Type-Options", "nosniff");
    if (!contentType || RENDERS_AS_PAGE.test(contentType)) merged.set("Content-Security-Policy", "sandbox");
    return this.response(body, 200, merged);
  }

  redirect(location: string, status: ContentfulStatusCode = 302): Response {
    return this.response(null, status, { Location: location });
  }

  notFound(): Response | Promise<Response> {
    return this.notFoundHandler(this);
  }

  finalize(response: Response): Response {
    const applied = this.appliedHeaders.get(response) ?? 0;
    const merge = applied !== this.headerOperations.length;
    const drop = this.stripHeadBody && this.req.method === "HEAD" && response.body !== null;
    if (!merge && !drop) return response;
    const headers = new Headers(response.headers);
    if (merge) mergeHeaders(headers, this.headerOperations.slice(applied));
    if (drop) void response.body!.cancel().catch(() => {});
    return new Response(drop ? null : response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  private response(body: BodyInit | null, status?: ContentfulStatusCode, headers?: HeadersInit): Response {
    const merged = new Headers(headers);
    mergeHeaders(merged, this.headerOperations);
    const response = new Response(body, {
      status: status ?? this.responseStatus,
      headers: merged,
    });
    this.appliedHeaders.set(response, this.headerOperations.length);
    return response;
  }
}

function mergeHeaders(target: Headers, operations: Array<{ name: string; value: string; append: boolean }>): void {
  for (const { name, value, append } of operations) {
    if (append) target.append(name, value);
    else target.set(name, value);
  }
}

function carriedStatus(err: unknown): number | undefined {
  if (err && typeof err === "object" && "status" in err) {
    const s = (err as { status: unknown }).status;
    if (typeof s === "number" && Number.isInteger(s) && s >= 400 && s <= 599) return s;
  }
  return undefined;
}

/** Returns the HTTP error status (400 to 599) carried by an error, defaulting to 500. */
export function errorStatus(err: unknown): number {
  return carriedStatus(err) ?? 500;
}

/** Renders an error as the JSON body `{ message, documentation_url }` with the status the error carries. */
export function renderApiError(err: unknown, c: Context<any>): Response {
  const message = err instanceof Error ? err.message : "Internal Server Error";
  return c.json(
    { message, documentation_url: (c.get("docsUrl") as string | undefined) ?? "https://emulate.dev" },
    errorStatus(err) as ContentfulStatusCode,
  );
}

const rawHeadApps = new WeakSet<Hono<any>>();

/** Marks an app whose runtime strips HEAD bodies itself after tracking the discarded stream. */
export function preserveHeadBody(app: Hono<any>): void {
  rawHeadApps.add(app);
}

export class Hono<E = unknown> {
  constructor(private readonly options: HttpOptions = {}) {}

  get routeTable(): RouteInfo[] {
    return this.routes.map((r) => ({ method: r.method, path: r.compiled.pattern, source: r.source }));
  }

  matchedRoute(method: string, path: string): RouteInfo | undefined {
    const route =
      this.routes.find((r) => r.method === method && matchPath(r.compiled, path)) ??
      (method === "HEAD" ? this.routes.find((r) => r.method === "GET" && matchPath(r.compiled, path)) : undefined);
    return route && { method: route.method, path: route.compiled.pattern, source: route.source };
  }
  private readonly middleware: Route<E>[] = [];
  private readonly routes: Route<E>[] = [];
  private errorHandler: ErrorHandler<E> = (err, c) => {
    if (carriedStatus(err) !== undefined) return renderApiError(err, c);
    const message = err instanceof Error ? err.message : "Internal Server Error";
    return new Response(message, { status: 500 });
  };
  private notFoundHandler: (c: Context<E>) => Response | Promise<Response> = () =>
    new Response("404 Not Found", { status: 404 });

  use<P extends string = string>(path: string, ...handlers: Handler<E, P>[]): this;
  use(...handlers: Handler<E>[]): this;
  use<P extends string = string>(pathOrHandler: string | Handler<E>, ...handlers: Handler<E, P>[]): this {
    if (typeof pathOrHandler === "string") {
      this.middleware.push({ method: "ALL", compiled: compilePath(pathOrHandler), handlers: handlers as Handler<E>[] });
    } else {
      this.middleware.push({ method: "ALL", compiled: compilePath("*"), handlers: [pathOrHandler, ...handlers] });
    }
    return this;
  }

  on<P extends string = string>(method: string, path: string, ...handlers: Handler<E, P>[]): this {
    const compiled = compilePath(path);
    const source = this.options.strictRoutes ? new Error().stack?.split("\n").slice(2).join("\n") : undefined;
    if (this.options.strictRoutes) {
      if (path === "/_emulate" || path.startsWith("/_emulate/"))
        throw new Error(`Route ${method} ${path} uses the reserved /_emulate namespace`);
      const existing = this.routes.find(
        (r) => r.method === method.toUpperCase() && r.compiled.regex.source === compiled.regex.source,
      );
      if (existing)
        throw new Error(
          `Duplicate route ${method} ${path}\nFirst registration:${existing.source}\nSecond registration:${source}`,
        );
    }
    this.routes.push({ method: method.toUpperCase(), compiled, handlers: handlers as Handler<E>[], source });
    return this;
  }

  get<P extends string = string>(path: string, ...handlers: Handler<E, P>[]): this {
    return this.on("GET", path, ...handlers);
  }

  post<P extends string = string>(path: string, ...handlers: Handler<E, P>[]): this {
    return this.on("POST", path, ...handlers);
  }

  put<P extends string = string>(path: string, ...handlers: Handler<E, P>[]): this {
    return this.on("PUT", path, ...handlers);
  }

  patch<P extends string = string>(path: string, ...handlers: Handler<E, P>[]): this {
    return this.on("PATCH", path, ...handlers);
  }

  delete<P extends string = string>(path: string, ...handlers: Handler<E, P>[]): this {
    return this.on("DELETE", path, ...handlers);
  }

  onError(handler: ErrorHandler<E>): this {
    this.errorHandler = handler;
    return this;
  }

  notFound(handler: (c: Context<E>) => Response | Promise<Response>): this {
    this.notFoundHandler = handler;
    return this;
  }

  async request(input: string | Request, init?: RequestInit): Promise<Response> {
    if (input instanceof Request) return this.fetch(input);
    const url = input.startsWith("/") ? `http://localhost${input}` : input;
    return this.fetch(new Request(url, init));
  }

  fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();
    const matched = this.match(method, path);
    const context = new Context<E>(
      request,
      matched.params,
      this.notFoundHandler,
      this.options.strictJson,
      !rawHeadApps.has(this),
    );

    try {
      const response = await this.dispatch(context, matched.handlers);
      return context.finalize(response ?? (await this.notFoundHandler(context)));
    } catch (err) {
      this.options.onError?.(err, request);
      return context.finalize(await this.errorHandler(err, context));
    }
  };

  private match(method: string, path: string): { handlers: MatchedHandler<E>[]; params: Record<string, string> } {
    const handlers: MatchedHandler<E>[] = [];
    const params: Record<string, string> = {};

    for (const route of this.middleware) {
      const match = matchPath(route.compiled, path);
      if (!match) continue;
      Object.assign(params, match);
      for (const handler of route.handlers) {
        handlers.push({ handler, params: match });
      }
    }

    const route =
      this.routes.find((candidate) => candidate.method === method && matchPath(candidate.compiled, path) != null) ??
      (method === "HEAD"
        ? this.routes.find((candidate) => candidate.method === "GET" && matchPath(candidate.compiled, path) != null)
        : undefined);

    if (route) {
      const match = matchPath(route.compiled, path) ?? {};
      Object.assign(params, match);
      for (const handler of route.handlers) {
        handlers.push({ handler, params: match });
      }
    }

    return { handlers, params };
  }

  private async dispatch(context: Context<E>, handlers: MatchedHandler<E>[]): Promise<Response | void> {
    let index = -1;
    const run = async (nextIndex: number): Promise<Response | void> => {
      if (nextIndex <= index) throw new Error("next() called multiple times");
      index = nextIndex;
      const matched = handlers[nextIndex];
      if (!matched) return undefined;

      const originalParams = context.req.param();
      Object.assign(originalParams, matched.params);

      let nextResponse: Response | void = undefined;
      let nextCalled = false;
      const next: Next = async () => {
        nextCalled = true;
        nextResponse = await run(nextIndex + 1);
      };

      const response = await matched.handler(context, next);
      if (response instanceof Response) return response;
      if (nextCalled) return nextResponse;
      return response;
    };

    return run(0);
  }
}

export function cors(options: CorsOptions = {}): MiddlewareHandler {
  const origin = options.origin ?? "*";
  const allowMethods = options.allowMethods ?? ["GET", "HEAD", "PUT", "POST", "DELETE", "PATCH", "OPTIONS"];

  return async (c, next) => {
    c.header("Access-Control-Allow-Origin", origin);
    if (options.credentials) c.header("Access-Control-Allow-Credentials", "true");

    if (c.req.method.toUpperCase() === "OPTIONS") {
      c.header("Access-Control-Allow-Methods", allowMethods.join(","));
      const allowHeaders = options.allowHeaders?.join(",") ?? c.req.header("Access-Control-Request-Headers");
      if (allowHeaders) c.header("Access-Control-Allow-Headers", allowHeaders);
      if (options.maxAge != null) c.header("Access-Control-Max-Age", String(options.maxAge));
      return c.body(null, 204);
    }

    await next();
  };
}

/** Starts an HTTP listener, or an HTTPS listener when `tls` is set. */
export function serve(options: ServeOptions): ListeningServer {
  const port = options.port ?? 3000;
  const scheme = options.tls ? "https" : "http";
  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    const controller = options.abortOnClose ? new AbortController() : undefined;
    const onClose = () => {
      if (!res.writableFinished) controller?.abort();
    };
    if (controller) res.once("close", onClose);
    try {
      const request = nodeRequestToFetchRequest(req, scheme, controller?.signal);
      const response = await options.fetch(request);
      await writeFetchResponse(res, response, req.method?.toUpperCase() === "HEAD", controller?.signal);
    } catch (err) {
      if (controller?.signal.aborted) {
        res.destroy();
        return;
      }
      const message = err instanceof Error ? err.message : "Internal Server Error";
      res.statusCode = err instanceof BadRequestError ? 400 : 500;
      res.setHeader("Content-Type", "text/plain; charset=UTF-8");
      res.end(message);
    } finally {
      if (controller) {
        if (!res.writableEnded) controller.abort();
        res.off("close", onClose);
      }
    }
  };
  const server = options.tls
    ? createHttpsServer({ cert: options.tls.cert, key: options.tls.key }, handler)
    : createHttpServer(handler);
  server.listen(port, options.hostname ?? "127.0.0.1");
  const upgrade = options.upgrade;
  /** Upgraded sockets leave the HTTP server's connection list, so shutdown closes them here. */
  const upgraded = new Set<Duplex>();
  server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!upgrade) {
      socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    upgraded.add(socket);
    socket.once("close", () => upgraded.delete(socket));
    try {
      upgrade(request, socket, head);
    } catch {
      socket.destroy();
    }
  });
  const close = server.close.bind(server);
  server.close = ((callback?: (error?: Error) => void) => {
    for (const socket of upgraded) socket.destroy();
    upgraded.clear();
    return close(callback);
  }) as typeof server.close;
  return server;
}

/**
 * Rejects with an EADDRINUSE error when something already accepts connections on the address a listener is about to
 * bind. Await it before `serve`: macOS lets a specific address bind a port another process holds on the wildcard
 * address. The other process sees one short connection.
 */
export async function assertPortFree(hostname: string | undefined, port: number): Promise<void> {
  const host = hostname ?? "127.0.0.1";
  if (port === 0 || host === "0.0.0.0" || host === "::") return;
  const address = isIP(host)
    ? host
    : await lookup(host).then(
        (r) => r.address,
        () => undefined,
      );
  if (!address) return;
  const taken = await new Promise<boolean>((resolve) => {
    try {
      const socket = connect({ host: address, port, timeout: 300 });
      const settle = (value: boolean) => {
        socket.destroy();
        resolve(value);
      };
      socket.once("connect", () => settle(true));
      socket.once("timeout", () => settle(false));
      socket.once("error", () => settle(false));
    } catch {
      resolve(false);
    }
  });
  if (!taken) return;
  throw Object.assign(new Error(`listen EADDRINUSE: address already in use ${address}:${port}`), {
    code: "EADDRINUSE",
    errno: -48,
    syscall: "listen",
    address,
    port,
  });
}

function compilePath(pattern: string): CompiledPath {
  if (pattern === "*" || pattern === "/*") {
    return { pattern, regex: /^.*$/, paramNames: [] };
  }

  const prefix = pattern.endsWith("/*");
  const body = prefix ? pattern.slice(0, -2) : pattern;
  const paramNames: string[] = [];
  let source = "^";
  for (let i = 0; i < body.length; i++) {
    const char = body[i];
    if (char === "*" && body[i - 1] === "/" && (i + 1 === body.length || body[i + 1] === "/")) {
      source += "[^/]+";
      continue;
    }
    if (char !== ":") {
      source += escapeRegex(char);
      continue;
    }

    let name = "";
    i++;
    while (i < body.length && /[A-Za-z0-9_]/.test(body[i])) {
      name += body[i];
      i++;
    }
    i--;
    paramNames.push(name);

    if (body[i + 1] === "{") {
      const close = body.indexOf("}", i + 2);
      if (close < 0) throw new Error(`Invalid route pattern: ${pattern}`);
      const expr = body.slice(i + 2, close);
      source += `(${expr})`;
      i = close;
    } else {
      source += "([^/]+)";
    }
  }
  source += prefix ? "(?:/.*)?$" : "$";
  return { pattern, regex: new RegExp(source), paramNames };
}

function matchPath(compiled: CompiledPath, path: string): Record<string, string> | null {
  const match = compiled.regex.exec(path);
  if (!match) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < compiled.paramNames.length; i++) {
    params[compiled.paramNames[i]] = decodePathParam(match[i + 1] ?? "");
  }
  return params;
}

function decodePathParam(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function escapeRegex(value: string): string {
  return value.replace(/[|\\{}()[\]^$+*?.]/g, "\\$&");
}

function defaultContentType(headers: HeadersInit | undefined, contentType: string): Headers {
  const out = new Headers(headers);
  if (!out.has("Content-Type")) {
    out.set("Content-Type", contentType);
  }
  return out;
}

function formDataToObject(formData: FormData): Record<string, FormDataEntryValue | FormDataEntryValue[]> {
  const out: Record<string, FormDataEntryValue | FormDataEntryValue[]> = {};
  for (const [key, value] of formData) {
    appendBodyValue(out, key, value);
  }
  return out;
}

function appendBodyValue<T>(target: Record<string, T | T[]>, key: string, value: T): void {
  const existing = target[key];
  if (existing === undefined) {
    target[key] = value;
  } else if (Array.isArray(existing)) {
    existing.push(value);
  } else {
    target[key] = [existing, value];
  }
}

class BadRequestError extends Error {}

class InvalidHostError extends BadRequestError {
  constructor() {
    super("Invalid Host header");
  }
}

function hostAuthority(host: string): string {
  if (/[\s/?#@\\]/.test(host)) throw new InvalidHostError();
  try {
    new URL(`http://${host}`);
  } catch {
    throw new InvalidHostError();
  }
  return host;
}

function requestUrl(rawTarget: string, host: string, scheme: "http" | "https"): URL {
  if (!rawTarget.startsWith("/") || rawTarget.startsWith("//") || rawTarget.startsWith("/\\")) {
    throw new BadRequestError("Invalid request target");
  }
  const base = new URL(`${scheme}://${host}`);
  let url: URL;
  try {
    url = new URL(rawTarget, base);
  } catch {
    throw new BadRequestError("Invalid request target");
  }
  if (url.origin !== base.origin) {
    throw new BadRequestError("Invalid request target");
  }
  return url;
}

function nodeRequestToFetchRequest(req: IncomingMessage, scheme: "http" | "https", signal?: AbortSignal): Request {
  const host = hostAuthority(req.headers.host ?? "localhost");
  const url = requestUrl(req.url ?? "/", host, scheme);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value == null) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }

  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  return new Request(url.toString(), {
    method,
    headers,
    body: hasBody ? (req as unknown as BodyInit) : undefined,
    signal,
    duplex: "half",
  } as RequestInit & { duplex: string });
}

async function writeFetchResponse(
  res: ServerResponse,
  response: Response,
  headOnly: boolean,
  signal?: AbortSignal,
): Promise<void> {
  res.statusCode = response.status;
  res.statusMessage = response.statusText;

  const headersWithCookies = response.headers as Headers & { getSetCookie?: () => string[] };
  const cookies = headersWithCookies.getSetCookie?.();
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === "set-cookie" && cookies && cookies.length > 0) return;
    res.setHeader(key, value);
  });
  if (cookies && cookies.length > 0) {
    res.setHeader("Set-Cookie", cookies);
  }

  if (headOnly && response.body) void response.body.cancel().catch(() => {});
  if (headOnly || !response.body) {
    res.end();
    return;
  }

  const reader = response.body.getReader();
  let aborted = signal?.aborted === true;
  if (aborted) void reader.cancel().catch(() => {});
  const onAbort = () => {
    aborted = true;
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    while (!aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      if (aborted) break;
      const pending = writeChunk(res, value, signal);
      if (pending) await pending;
    }
    if (aborted) {
      res.destroy();
      return;
    }
    res.end();
  } catch (err) {
    void reader.cancel().catch(() => {});
    destroyAfterFlush(res, err instanceof Error ? err : undefined);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/** Destroys the response once everything already written, headers included, has been handed to the socket. */
function destroyAfterFlush(res: ServerResponse, err?: Error): void {
  if (res.destroyed) return;
  res.write("", () => res.destroy(err));
}

function writeChunk(res: ServerResponse, chunk: Uint8Array, signal?: AbortSignal): Promise<void> | undefined {
  if (signal?.aborted) return undefined;
  if (res.destroyed) throw new Error("Response closed before write");
  if (res.write(chunk)) return undefined;
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      res.off("drain", onDrain);
      res.off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Response closed before drain"));
    };
    const onAbort = () => {
      cleanup();
      resolve();
    };
    res.once("drain", onDrain);
    res.once("close", onClose);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
