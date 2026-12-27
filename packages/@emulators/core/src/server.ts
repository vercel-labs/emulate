import { Hono, cors, type Context } from "./http.js";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { acceptWebSocket, isWebSocketUpgrade, type WebSocketUpgrade } from "./websocket.js";
import { Store } from "./store.js";
import { WebhookDispatcher } from "./webhooks.js";
import {
  ApiError,
  createApiErrorHandler,
  createErrorHandler,
  errorStatus,
  notFound,
} from "./middleware/error-handler.js";
import {
  authMiddleware,
  type AuthFallback,
  type TokenMap,
  type AppKeyResolver,
  type AppEnv,
} from "./middleware/auth.js";
import type { ServicePlugin } from "./plugin.js";
import { registerFontRoutes } from "./fonts.js";

export interface RequestLogEntry {
  method: string;
  path: string;
  status: number;
  duration_ms: number;
  timestamp: string;
}

export interface ServerOptions {
  port?: number;
  baseUrl?: string;
  baseUrlDerived?: boolean;
  docsUrl?: string;
  tokens?: Record<string, { login: string; id: number; scopes?: string[] }>;
  appKeyResolver?: AppKeyResolver;
  fallbackUser?: AuthFallback;
}

export function createServer(plugin: ServicePlugin, options: ServerOptions = {}) {
  const port = options.port ?? 4000;
  const baseUrl = options.baseUrl ?? `http://localhost:${port}`;

  const app = new Hono<AppEnv>();
  const store = new Store();
  const webhooks = new WebhookDispatcher();

  const tokenMap: TokenMap = new Map();
  store.track(tokenMap);
  if (options.tokens) {
    for (const [token, user] of Object.entries(options.tokens)) {
      tokenMap.set(token, {
        login: user.login,
        id: user.id,
        scopes: user.scopes ?? ["repo", "user", "admin:org", "admin:repo_hook"],
      });
    }
  }

  const docsUrl = options.docsUrl ?? `https://emulate.dev/${plugin.name}`;

  registerFontRoutes(app);

  const defaultErrorHandler = createApiErrorHandler(docsUrl);
  const renderError = async (err: unknown, c: Context<AppEnv>) => {
    if (!plugin.formatError) return defaultErrorHandler(err, c);
    try {
      const response: unknown = await plugin.formatError(err, c, errorStatus(err));
      if (response instanceof Response) return response;
    } catch {}
    return defaultErrorHandler(err, c);
  };
  app.onError(renderError);

  const MAX_LOG_ENTRIES = 1000;
  const requestLog: RequestLogEntry[] = [];

  app.get("/_emulate/requests", (c) => {
    const limit = Number(c.req.query("limit")) || requestLog.length;
    return c.json(requestLog.slice(-limit));
  });

  app.delete("/_emulate/requests", (c) => {
    requestLog.length = 0;
    return c.json({ ok: true });
  });

  // Logging middleware is registered first so it wraps CORS, auth, rate
  // limiting, and all service routes. Unmatched routes return undefined from
  // next() and thrown errors bypass next(), so we resolve both into the final
  // Response here to record the real status without rendering errors twice.
  app.use("*", async (c, next) => {
    if (c.req.path.startsWith("/_emulate/")) {
      await next();
      return;
    }
    const start = Date.now();
    let response: Response;
    try {
      const downstream = await next();
      response = downstream instanceof Response ? downstream : await c.notFound();
    } catch (err) {
      response = await renderError(err, c);
    }
    requestLog.push({
      method: c.req.method,
      path: c.req.path,
      status: response.status,
      duration_ms: Date.now() - start,
      timestamp: new Date().toISOString(),
    });
    if (requestLog.length > MAX_LOG_ENTRIES) {
      requestLog.splice(0, requestLog.length - MAX_LOG_ENTRIES);
    }
    return response;
  });

  if (plugin.cors !== false) app.use("*", cors(plugin.cors));
  app.use("*", createErrorHandler(docsUrl));
  app.use("*", authMiddleware(tokenMap, options.appKeyResolver, options.fallbackUser, plugin.requestToken));

  if (plugin.rateLimit !== false) {
    const rateLimitCounters = new Map<string, { remaining: number; resetAt: number }>();
    let lastPruneAt = Math.floor(Date.now() / 1000);

    app.use("*", async (c, next) => {
      const token = c.get("authToken") ?? "__anonymous__";
      const now = Math.floor(Date.now() / 1000);

      if (now - lastPruneAt > 3600) {
        for (const [key, val] of rateLimitCounters) {
          if (val.resetAt <= now) rateLimitCounters.delete(key);
        }
        lastPruneAt = now;
      }

      let counter = rateLimitCounters.get(token);
      if (!counter || counter.resetAt <= now) {
        counter = { remaining: 5000, resetAt: now + 3600 };
        rateLimitCounters.set(token, counter);
      }

      counter.remaining = Math.max(0, counter.remaining - 1);

      c.header("X-RateLimit-Limit", "5000");
      c.header("X-RateLimit-Remaining", String(counter.remaining));
      c.header("X-RateLimit-Reset", String(counter.resetAt));
      c.header("X-RateLimit-Resource", "core");

      if (counter.remaining === 0) {
        return renderError(new ApiError(403, "API rate limit exceeded"), c);
      }

      await next();
    });
  }

  plugin.register(app, store, webhooks, baseUrl, tokenMap, { baseUrlDerived: options.baseUrlDerived });

  app.notFound((c) => renderError(notFound(), c));

  /** Hands an upgrade to the plugin, which accepts the paths it serves and refuses the rest. */
  const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const path = (request.url ?? "/").split("?")[0] ?? "/";
    const handler = plugin.upgrade;
    if (!handler || !isWebSocketUpgrade(request.headers)) {
      socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    let settled = false;
    const refuse = (status: number): void => {
      if (settled) return;
      settled = true;
      socket.end(`HTTP/1.1 ${status} ${refusalText(status)}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    };
    const upgradeRequest: WebSocketUpgrade = {
      path,
      headers: request.headers,
      accept() {
        if (settled) return undefined;
        settled = true;
        const connection = acceptWebSocket(request, socket, head);
        if (connection === undefined) refuse(400);
        return connection;
      },
      refuse,
    };
    try {
      handler.call(plugin, upgradeRequest, store, baseUrl);
      if (!settled) refuse(404);
    } catch {
      settled = true;
      socket.destroy();
    }
  };

  return { app, store, webhooks, port, baseUrl, tokenMap, requestLog, upgrade };
}

/** The reason phrase an upgrade refusal uses, kept local so the module bundles no `node:http` export. */
function refusalText(status: number): string {
  switch (status) {
    case 400:
      return "Bad Request";
    case 403:
      return "Forbidden";
    case 404:
      return "Not Found";
    default:
      return "Error";
  }
}
