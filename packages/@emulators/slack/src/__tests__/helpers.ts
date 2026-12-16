import { isIP, type AddressInfo } from "node:net";
import {
  Hono,
  Store,
  WebhookDispatcher,
  authMiddleware,
  createApiErrorHandler,
  createErrorHandler,
  serve,
} from "@emulators/core";
import type {
  AppEnv,
  AuthFallback,
  TokenMap,
  WebhookAddressResolver,
  WebhookResolvedAddress,
  WebhookTransport,
} from "@emulators/core";
import type { Server } from "node:http";
import { vi } from "vitest";
import { getSlackStore, slackPlugin } from "../index.js";

export const slackTestBaseUrl = "http://localhost:4000";
export const slackTestToken = "xoxb-test-token";

/** Test hostnames resolve to a documentation address, so deliveries never depend on real DNS. */
export const SLACK_TEST_RESOLVED_ADDRESS = "203.0.113.10";

export function testSlackAddresses(hostname: string): WebhookResolvedAddress[] {
  const host = hostname.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  return family === 0 ? [{ address: SLACK_TEST_RESOLVED_ADDRESS, family: 4 }] : [{ address: host, family }];
}

export const testWebhookResolver: WebhookAddressResolver = async (hostname) => testSlackAddresses(hostname);

/** Routes a delivery through the stubbed global fetch, which is the request the tests inspect. */
export const testWebhookTransport: WebhookTransport = async (request) => {
  const response = await fetch(request.url.toString(), {
    method: request.method,
    headers: request.headers,
    body: request.body,
    redirect: "manual",
    signal: request.signal,
  });
  const location = (response as { headers?: { get?(name: string): string | null } }).headers?.get?.("location");
  return { status: response.status, ok: response.ok, ...(location ? { location } : {}) };
};

export interface SlackTestAppOptions {
  fallbackUser?: AuthFallback;
  resolver?: WebhookAddressResolver;
  transport?: WebhookTransport;
}

export function createWebhookDispatcher(options: SlackTestAppOptions = {}): WebhookDispatcher {
  return new WebhookDispatcher({
    resolver: options.resolver ?? testWebhookResolver,
    transport: options.transport ?? testWebhookTransport,
  });
}

export interface SlackTestHttpApp {
  fetch: (request: Request) => Promise<Response>;
  request: (input: string | Request, init?: RequestInit) => Promise<Response>;
}

export interface SlackTestApp {
  app: SlackTestHttpApp;
  store: Store;
  webhooks: WebhookDispatcher;
  tokenMap: TokenMap;
}

export interface SlackTestEmulator extends SlackTestApp {
  url: string;
  close: () => Promise<void>;
}

export function createSlackTestApp(baseUrl = slackTestBaseUrl, options: SlackTestAppOptions = {}): SlackTestApp {
  const store = new Store();
  const webhooks = createWebhookDispatcher(options);
  const tokenMap: TokenMap = new Map();
  tokenMap.set(slackTestToken, {
    login: "U000000001",
    id: 1,
    scopes: ["chat:write", "channels:read", "users:read", "reactions:write"],
  });

  const app = new Hono<AppEnv>() as Hono<AppEnv> & SlackTestHttpApp;
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use("*", authMiddleware(tokenMap, undefined, options.fallbackUser, slackPlugin.requestToken));
  slackPlugin.register!(app, store, webhooks, baseUrl, tokenMap);
  slackPlugin.seed?.(store, baseUrl);

  const ss = getSlackStore(store);
  const firstUser = ss.users.all()[0];
  if (firstUser) {
    ss.users.update(firstUser.id, { user_id: "U000000001" });
  }

  return { app, store, webhooks, tokenMap };
}

export function authHeaders(contentType = "application/json"): Record<string, string> {
  return { Authorization: `Bearer ${slackTestToken}`, "Content-Type": contentType };
}

export async function startSlackTestEmulator(
  customize?: (setup: SlackTestApp) => void | Promise<void>,
  options: SlackTestAppOptions = {},
): Promise<SlackTestEmulator> {
  const store = new Store();
  const webhooks = createWebhookDispatcher(options);
  const tokenMap: TokenMap = new Map();
  tokenMap.set(slackTestToken, {
    login: "U000000001",
    id: 1,
    scopes: ["chat:write", "channels:read", "users:read", "reactions:write"],
  });

  const app = new Hono<AppEnv>() as Hono<AppEnv> & SlackTestHttpApp;
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use("*", authMiddleware(tokenMap, undefined, undefined, slackPlugin.requestToken));

  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }) as unknown as Server;
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });

  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;
  slackPlugin.register!(app, store, webhooks, url, tokenMap);
  slackPlugin.seed?.(store, url);

  const ss = getSlackStore(store);
  const firstUser = ss.users.all()[0];
  if (firstUser) {
    ss.users.update(firstUser.id, { user_id: "U000000001" });
  }

  const setup = { app, store, webhooks, tokenMap };
  await customize?.(setup);

  return {
    ...setup,
    url,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

export interface CapturedFetchRequest {
  url: string;
  init: RequestInit;
}

export function captureFetchRequests(status = 200): {
  requests: CapturedFetchRequest[];
  jsonBodies: () => unknown[];
} {
  const requests: CapturedFetchRequest[] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(input), init: init ?? {} });
      return { ok: status >= 200 && status < 300, status };
    }),
  );

  return {
    requests,
    jsonBodies: () =>
      requests.map((request) => {
        const body = request.init.body;
        if (typeof body !== "string") return body;
        return JSON.parse(body);
      }),
  };
}

export function registerSlackEventSubscription(
  webhooks: WebhookDispatcher,
  events: string[] = ["*"],
  secret?: string,
): void {
  webhooks.register({
    url: "https://hooks.example/slack",
    events,
    active: true,
    secret,
    owner: "slack",
  });
}
