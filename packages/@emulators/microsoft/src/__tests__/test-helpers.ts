import { createServer as createHttpServer, type ServerResponse } from "node:http";
import { expect } from "vitest";
import {
  Hono,
  Store,
  WebhookDispatcher,
  authMiddleware,
  createErrorHandler,
  type AppEnv,
  type AuthFallback,
  type TokenMap,
} from "@emulators/core";
import { microsoftPlugin, seedFromConfig, type MicrosoftSeedConfig, getMicrosoftStore } from "../index.js";
import { DEFAULT_TENANT_ID } from "../helpers.js";

export const BASE = "http://localhost:4005";
export const DEFAULT_TEAM_ID = "00000000-0000-4000-8000-000000000001";
export const GENERAL_CHANNEL_ID = "19:general@thread.tacv2";
export const REDIRECT_URI = "http://localhost:3000/callback";

export interface MicrosoftTestApp {
  app: Hono<AppEnv>;
  store: Store;
  tokenMap: TokenMap;
}

export interface ApiOptions {
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface ApiResult<T> {
  status: number;
  data: T;
  res: Response;
}

export interface PatchTarget {
  path: string;
  etag: string;
}

export interface CallbackRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface CallbackResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
}

export interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  error?: string;
  error_description?: string;
}

export function createMicrosoftTestApp(
  seedConfig?: MicrosoftSeedConfig,
  fallbackUser?: AuthFallback,
): MicrosoftTestApp {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map();
  const app = new Hono<AppEnv>();
  app.use("*", createErrorHandler());
  app.use("*", authMiddleware(tokenMap, undefined, fallbackUser));
  microsoftPlugin.register(app, store, webhooks, BASE, tokenMap);
  microsoftPlugin.seed?.(store, BASE);
  seedFromConfig(store, BASE, seedConfig ?? {});
  return { app, store, tokenMap };
}

export function seedBot(store: Store, appId: string, secret: string, name: string): void {
  getMicrosoftStore(store).bots.insert({
    app_id: appId,
    app_secret: secret,
    bot_id: `28:${appId}`,
    name,
    tenant_id: DEFAULT_TENANT_ID,
  });
}

export function api(app: Hono<AppEnv>, method: string, path: string, opts: ApiOptions = {}): Promise<Response> {
  const hasBody = opts.body !== undefined;
  const headers: Record<string, string> = {
    ...(hasBody ? { "Content-Type": "application/json" } : {}),
    ...opts.headers,
    ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
  };
  const init: RequestInit = { method, headers };
  if (hasBody) init.body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
  return app.request(path.startsWith("/") ? `${BASE}${path}` : path, init);
}

export async function apiJson<T>(
  app: Hono<AppEnv>,
  method: string,
  path: string,
  opts: ApiOptions = {},
): Promise<ApiResult<T>> {
  const res = await api(app, method, path, opts);
  const data = (await res.json()) as T;
  return { status: res.status, data, res };
}

function formBody(values: Record<string, string>): string {
  return new URLSearchParams(values).toString();
}

const formHeaders = { "Content-Type": "application/x-www-form-urlencoded" };

export async function issueDelegatedTokens(
  app: Hono<AppEnv>,
  email: string,
  scope: string,
  clientId = "client-1",
  clientSecret = "secret-1",
  redirectUri = REDIRECT_URI,
): Promise<{ access_token: string; refresh_token: string; id_token?: string }> {
  const callbackRes = await api(app, "POST", "/oauth2/v2.0/authorize/callback", {
    headers: formHeaders,
    body: formBody({
      email,
      redirect_uri: redirectUri,
      scope,
      state: "test-state",
      nonce: "",
      client_id: clientId,
      response_mode: "query",
      code_challenge: "",
      code_challenge_method: "",
    }),
  });
  expect(callbackRes.status).toBe(302);
  const code = new URL(callbackRes.headers.get("location")!).searchParams.get("code")!;

  const tokenRes = await api(app, "POST", "/oauth2/v2.0/token", {
    headers: formHeaders,
    body: formBody({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
    }),
  });
  expect(tokenRes.status).toBe(200);
  const body = (await tokenRes.json()) as TokenResponse;
  return {
    access_token: body.access_token ?? "",
    refresh_token: body.refresh_token ?? "",
    id_token: body.id_token,
  };
}

export async function issueUserToken(
  app: Hono<AppEnv>,
  email: string,
  scope: string,
  clientId = "client-1",
  clientSecret = "secret-1",
  redirectUri = REDIRECT_URI,
): Promise<string> {
  return (await issueDelegatedTokens(app, email, scope, clientId, clientSecret, redirectUri)).access_token;
}

export async function issueClientCredentialsToken(
  app: Hono<AppEnv>,
  clientId: string,
  clientSecret: string,
  scope: string,
  tenant = "",
): Promise<{ status: number; access_token: string; body: TokenResponse }> {
  const path = tenant ? `/${tenant}/oauth2/v2.0/token` : "/oauth2/v2.0/token";
  const res = await api(app, "POST", path, {
    headers: formHeaders,
    body: formBody({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
      scope,
    }),
  });
  const body = (await res.json()) as TokenResponse;
  return { status: res.status, access_token: body.access_token ?? "", body };
}

export function revokeAccessToken(app: Hono<AppEnv>, token: string): Promise<Response> {
  return api(app, "POST", "/oauth2/v2.0/revoke", {
    headers: formHeaders,
    body: formBody({ token }),
  });
}

export function chatPath(id: string): string {
  return `/v1.0/chats/${encodeURIComponent(id)}`;
}

export function channelPath(teamId: string, channelId: string): string {
  return `/v1.0/teams/${teamId}/channels/${channelId}`;
}

export function conversationPath(id: string): string {
  return `/v3/conversations/${encodeURIComponent(id)}`;
}

export async function createPatchTargets(app: Hono<AppEnv>, token: string): Promise<PatchTarget[]> {
  const users = await apiJson<{ value: Array<{ id: string; mail: string }> }>(app, "GET", "/v1.0/users", { token });
  const alice = users.data.value.find((user) => user.mail === "alice@contoso.com");
  const bob = users.data.value.find((user) => user.mail === "bob@contoso.com");
  if (!alice || !bob) {
    throw new Error("createPatchTargets requires alice@contoso.com and bob@contoso.com to be seeded");
  }

  const channel = channelPath(DEFAULT_TEAM_ID, GENERAL_CHANNEL_ID);
  const message = await apiJson<{ id: string; etag: string }>(app, "POST", `${channel}/messages`, {
    token,
    body: { body: { contentType: "text", content: "Original message" } },
  });
  expect(message.status).toBe(201);

  const reply = await apiJson<{ id: string; etag: string }>(
    app,
    "POST",
    `${channel}/messages/${message.data.id}/replies`,
    { token, body: { body: { contentType: "text", content: "Original reply" } } },
  );
  expect(reply.status).toBe(201);

  const chat = await apiJson<{ id: string }>(app, "POST", "/v1.0/chats", {
    token,
    body: { chatType: "oneOnOne", members: [{ userId: alice.id }, { userId: bob.id }] },
  });
  expect(chat.status).toBe(201);

  const chatMessage = await apiJson<{ id: string; etag: string }>(app, "POST", `${chatPath(chat.data.id)}/messages`, {
    token,
    body: { body: { contentType: "text", content: "Original chat message" } },
  });
  expect(chatMessage.status).toBe(201);

  return [
    { path: `${channel}/messages/${message.data.id}`, etag: message.data.etag },
    { path: `${channel}/messages/${message.data.id}/replies/${reply.data.id}`, etag: reply.data.etag },
    { path: `${chatPath(chat.data.id)}/messages/${chatMessage.data.id}`, etag: chatMessage.data.etag },
  ];
}

export function patchMessage(app: Hono<AppEnv>, path: string, token: string, content: string): Promise<Response> {
  return api(app, "PATCH", path, { token, body: { body: { contentType: "text", content } } });
}

export async function expectEmptyPatch(res: Response): Promise<void> {
  expect(res.status).toBe(204);
  expect(await res.text()).toBe("");
}

export async function expectUpdatedPatch(res: Response, prevEtag: string, expectedContent: string): Promise<void> {
  expect(res.status).toBe(200);
  const body = (await res.json()) as { body: { content: string }; etag: string; lastEditedDateTime: string };
  expect(body.body.content).toBe(expectedContent);
  expect(body.etag).not.toBe(prevEtag);
  expect(body.lastEditedDateTime).toBeTruthy();
}

const activeServers: Array<{ close: () => Promise<void> }> = [];

function trackServer(server: { close: (callback: (error?: Error) => void) => unknown }) {
  activeServers.push({
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  });
}

export async function startReceiver(
  handler: (request: CallbackRequest) => CallbackResponse = () => ({ status: 202, body: "" }),
  host = "127.0.0.1",
) {
  const received: CallbackRequest[] = [];
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const entry: CallbackRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      received.push(entry);
      const out = handler(entry);
      res.writeHead(out.status ?? 200, out.headers ?? { "Content-Type": "application/json" });
      res.end(out.body ?? "{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  trackServer(server);
  const port = (server.address() as { port: number }).port;
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  return { url: `http://${formattedHost}:${port}`, port, received };
}

export async function startRawServer(respond: (res: ServerResponse) => void): Promise<{ url: string; port: number }> {
  const server = createHttpServer((req, res) => {
    req.on("error", () => undefined);
    req.resume();
    req.on("end", () => {
      res.on("error", () => undefined);
      respond(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  trackServer(server);
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, port };
}

export async function closeActiveServers(): Promise<void> {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
}

export async function expectNullJsonBodyRejected(
  app: Hono<AppEnv>,
  token: string,
  routes: ReadonlyArray<{ method: string; path: string }>,
): Promise<void> {
  for (const route of routes) {
    const res = await api(app, route.method, route.path, { token, body: "null" });
    expect(res.status, `${route.method} ${route.path}`).toBe(400);
  }
}

export async function expectTabsRender(
  app: Hono<AppEnv>,
  expectedByTab: Record<string, string | string[]>,
): Promise<void> {
  for (const [tab, expected] of Object.entries(expectedByTab)) {
    const res = await api(app, "GET", `/?tab=${tab}`);
    expect(res.status, tab).toBe(200);
    const html = await res.text();
    expect(html, tab).toContain("Microsoft Emulator");
    expect(html, tab).toContain("Microsoft Inspector");
    for (const needle of Array.isArray(expected) ? expected : [expected]) {
      expect(html, `${tab} tab is missing ${needle}`).toContain(needle);
    }
  }
}
