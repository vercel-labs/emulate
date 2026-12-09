import type { AppEnv, ContentfulStatusCode, Context, ServicePlugin, Store } from "@emulators/core";
import type { ShopifySeedConfig } from "./config.js";
import { advanceClockMs, setClockOffsetMs } from "./domain/clock.js";
import { onDomainEvent, type DomainEvent, type DomainEventListener } from "./domain/events.js";
import { cdnRoutes } from "./http/cdn-routes.js";
import { checkoutRoutes } from "./http/checkout-routes.js";
import { inspectorRoutes } from "./http/inspector.js";
import { storefrontRoutes } from "./http/storefront-route.js";
import { applyShopifySeed } from "./seed/apply.js";
import { defaultShopifySeedConfig } from "./seed/defaults.js";
import {
  getCoverageLedger,
  getRuntimeSettings,
  getShopifyStore,
  setRuntimeSettings,
  type ShopifyRuntimeSettings,
  type ShopifyStore,
} from "./store/collections.js";

export type * from "./config.js";
export type * from "./store/entities.js";
export {
  advanceClockMs,
  defaultShopifySeedConfig,
  getCoverageLedger,
  getRuntimeSettings,
  getShopifyStore,
  onDomainEvent,
  setClockOffsetMs,
  setRuntimeSettings,
  type DomainEvent,
  type DomainEventListener,
  type ShopifyRuntimeSettings,
  type ShopifyStore,
};

export function formatError(error: unknown, c: Context<AppEnv>, status: number): Response {
  const message =
    status === 404
      ? "Not Found. Supported Storefront GraphQL path: POST /api/:version/graphql.json."
      : error instanceof Error
        ? error.message
        : "Internal Server Error";
  return c.json({ errors: message }, status as ContentfulStatusCode);
}

export function seedFromConfig(store: Store, baseUrl: string, config: ShopifySeedConfig): void {
  store.reset();
  applyShopifySeed(store, baseUrl, config);
}

export const shopifyPlugin: ServicePlugin = {
  name: "shopify",
  rateLimit: false,
  formatError,
  register(app, store, webhooks, baseUrl, tokenMap) {
    const ctx = { app, store, webhooks, baseUrl, tokenMap };
    storefrontRoutes(ctx);
    checkoutRoutes(ctx);
    cdnRoutes(ctx);
    inspectorRoutes(ctx);
  },
  seed(store, baseUrl) {
    applyShopifySeed(store, baseUrl, defaultShopifySeedConfig());
  },
};

export default shopifyPlugin;
