import type { Context, CorsOptions, Hono } from "./http.js";
import type { Store } from "./store.js";
import type { WebhookDispatcher } from "./webhooks.js";
import type { TokenMap, AppEnv, RequestTokenReader } from "./middleware/auth.js";
import type { WebSocketUpgrade } from "./websocket.js";

export interface RouteContext {
  app: Hono<AppEnv>;
  store: Store;
  webhooks: WebhookDispatcher;
  baseUrl: string;
  tokenMap?: TokenMap;
}

/** Facts about the registration that a plugin may need beyond the base URL. */
export interface RegisterOptions {
  /** True when the base URL was taken from an incoming request's Host rather than stated by the operator. */
  baseUrlDerived?: boolean;
}

export interface ServicePlugin {
  name: string;
  register(
    app: Hono<AppEnv>,
    store: Store,
    webhooks: WebhookDispatcher,
    baseUrl: string,
    tokenMap?: TokenMap,
    options?: RegisterOptions,
  ): void;
  seed?(store: Store, baseUrl: string): void;
  /** Re-attach runtime registrations that live only in the dispatcher, such as webhook subscriptions, after state was restored from a snapshot. */
  restore?(store: Store, webhooks: WebhookDispatcher, baseUrl: string): void;
  /** Where this API accepts a token besides the Authorization header, such as a form body argument. */
  requestToken?: RequestTokenReader;
  /** Renders every error core produces for the service (thrown errors, unmatched routes, rate limit and auth rejections) in the service's native format instead of the default GitHub-shaped body. */
  formatError?(error: unknown, c: Context<AppEnv>, status: number): Response | Promise<Response>;
  /** Set to false to skip the shared GitHub-style rate limiter and its X-RateLimit headers. */
  rateLimit?: false;
  /**
   * CORS the shared server answers with before the plugin registers its routes. Set to false to answer CORS
   * headers in the plugin itself, for a service whose routes need origin checks the wildcard would defeat.
   */
  cors?: false | CorsOptions;
  /** Set to true so serve() aborts the request signal and stops writing when a client closes a response early. */
  abortOnClose?: boolean;
  /**
   * Stops background work the plugin started outside request handling, such as queued webhook
   * deliveries, and settles once that work has drained. Awaited by the emulator's close().
   */
  close?(store: Store): void | Promise<void>;
  /**
   * Answers a WebSocket upgrade. The shared server hands it every upgrade, and the plugin accepts the paths it serves
   * and refuses the rest. A plugin must accept or refuse before it returns. Adapters that own their HTTP server never
   * hand over an upgrade.
   */
  upgrade?(upgrade: WebSocketUpgrade, store: Store, baseUrl: string): void;
}
