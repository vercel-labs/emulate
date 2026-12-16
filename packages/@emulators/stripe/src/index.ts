import { createHmac } from "crypto";
import type { Hono } from "@emulators/core";
import type {
  ServicePlugin,
  Store,
  WebhookDispatcher,
  WebhookHeaderContext,
  TokenMap,
  AppEnv,
  RouteContext,
  RecordedExchange,
} from "@emulators/core";
import { getStripeStore, type StripeStore } from "./store.js";
import { MISSING_API_KEY_MESSAGE, maskStripeKey, stripeError, stripeId, stripeRequestKey } from "./helpers.js";
import { customerRoutes } from "./routes/customers.js";
import { paymentIntentRoutes } from "./routes/payment-intents.js";
import { paymentMethodRoutes } from "./routes/payment-methods.js";
import { chargeRoutes } from "./routes/charges.js";
import { productRoutes } from "./routes/products.js";
import { priceRoutes } from "./routes/prices.js";
import { checkoutSessionRoutes } from "./routes/checkout-sessions.js";
import { customerSessionRoutes } from "./routes/customer-sessions.js";
import { eventRoutes } from "./routes/events.js";

export { getStripeStore, type StripeStore } from "./store.js";
export * from "./entities.js";

export interface StripeSeedConfig {
  port?: number;
  strict_scopes?: boolean;
  /** Secret keys accepted in strict mode, in addition to the top-level `tokens` config. The next and nuxt adapters
   * don't read top-level `tokens`, so strict mode there accepts only these. */
  api_keys?: string[];
  customers?: Array<{
    id?: string;
    email?: string;
    name?: string;
    description?: string;
  }>;
  products?: Array<{
    id?: string;
    name: string;
    description?: string;
  }>;
  prices?: Array<{
    id?: string;
    product_id?: string;
    product_name: string;
    currency: string;
    unit_amount: number;
    type?: "one_time" | "recurring";
    active?: boolean;
  }>;
  webhooks?: Array<{
    url: string;
    events: string[];
    secret?: string;
  }>;
}

function stripeWebhookHeaders({ body, subscription }: WebhookHeaderContext): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };

  if (subscription.secret) {
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", subscription.secret).update(`${timestamp}.${body}`).digest("hex");
    headers["Stripe-Signature"] = `t=${timestamp},v1=${signature}`;
  }

  return headers;
}

function seedDefaults(store: Store, _baseUrl: string): void {
  const ss = getStripeStore(store);

  ss.customers.insert({
    stripe_id: stripeId("cus"),
    email: "test@example.com",
    name: "Test Customer",
    description: null,
    metadata: {},
  });
}

function isCustomerSeeded(ss: StripeStore, customer: { id?: string; email?: string }): boolean {
  if (customer.id !== undefined) return ss.customers.findOneBy("stripe_id", customer.id) !== undefined;
  if (customer.email === undefined) return false;
  return ss.customers.findOneBy("email", customer.email) !== undefined;
}

export function seedFromConfig(
  store: Store,
  _baseUrl: string,
  config: StripeSeedConfig,
  webhooks?: WebhookDispatcher,
): void {
  const ss = getStripeStore(store);

  if (config.strict_scopes !== undefined) {
    store.setData("stripe.strict_scopes", config.strict_scopes);
  }

  if (config.api_keys) {
    store.setData("stripe.api_keys", [...config.api_keys]);
  }

  if (config.customers) {
    for (const c of config.customers) {
      if (isCustomerSeeded(ss, c)) continue;
      ss.customers.insert({
        stripe_id: c.id ?? stripeId("cus"),
        email: c.email ?? null,
        name: c.name ?? null,
        description: c.description ?? null,
        metadata: {},
      });
    }
  }

  if (config.products) {
    for (const p of config.products) {
      const product = ss.products.insert({
        stripe_id: p.id ?? stripeId("prod"),
        name: p.name,
        description: p.description ?? null,
        active: true,
        metadata: {},
      });

      const matchingPrices =
        config.prices?.filter((pr) =>
          pr.product_id !== undefined ? pr.product_id === product.stripe_id : pr.product_name === p.name,
        ) ?? [];
      for (const pr of matchingPrices) {
        ss.prices.insert({
          stripe_id: pr.id ?? stripeId("price"),
          product_id: product.stripe_id,
          currency: pr.currency.toLowerCase(),
          unit_amount: pr.unit_amount,
          type: pr.type ?? "one_time",
          active: pr.active ?? true,
          metadata: {},
        });
      }
    }
  }

  if (config.webhooks && webhooks) {
    webhooks.setHeaderFactory(stripeWebhookHeaders);
    for (const wh of config.webhooks) {
      webhooks.register({
        url: wh.url,
        events: wh.events,
        active: true,
        secret: wh.secret,
        owner: "stripe",
      });
    }
  }
}

type SeedCustomer = { id?: string; email?: string; name?: string; description?: string };
type SeedProduct = { id?: string; name: string; description?: string };
type SeedPrice = {
  id?: string;
  product_id?: string;
  product_name: string;
  currency: string;
  unit_amount: number;
  type?: "one_time" | "recurring";
  active?: boolean;
};
type PriceCandidate = {
  id?: string;
  currency: string;
  unitAmount: number;
  productId?: string;
  productName?: string;
  type?: "one_time" | "recurring";
  active?: boolean;
};
const CUSTOMER_TEXT_FIELDS = ["name", "description"] as const;

/**
 * Builds a Stripe seed config from recorded response bodies. A price is kept only when its product name
 * resolves, because seedFromConfig creates prices from the products it seeds, and it keeps the recorded type
 * and active flag so recurring and archived prices replay.
 */
function extractSeedFromRecordings(recordings: readonly RecordedExchange[]): Record<string, unknown> {
  const customers = new Map<string, SeedCustomer>();
  const products = new Map<string, SeedProduct>();
  const productNames = new Map<string, string>();
  const candidates: PriceCandidate[] = [];

  function addProduct(id: unknown, name: unknown, description: unknown): void {
    const productName = text(name);
    if (productName === undefined) return;
    const productId = text(id);
    const key = productId ?? productName;
    const product = products.get(key) ?? { name: productName };
    products.set(key, product);
    if (product.id === undefined && productId !== undefined) product.id = productId;
    if (productId !== undefined) productNames.set(productId, product.name);
    if (typeof description === "string" && description.length > 0 && product.description === undefined) {
      product.description = description;
    }
  }

  function addCustomer(value: Record<string, unknown>): void {
    const id = text(value.id);
    const email = text(value.email);
    const key = id !== undefined ? `id:${id}` : email === undefined ? undefined : `email:${email.toLowerCase()}`;
    if (key === undefined) return;
    const customer = customers.get(key) ?? {};
    customers.set(key, customer);
    if (customer.id === undefined && id !== undefined) customer.id = id;
    if (customer.email === undefined && email !== undefined) customer.email = email;
    copyText(customer, value, CUSTOMER_TEXT_FIELDS);
  }

  function addPrice(value: Record<string, unknown>): void {
    const currency = text(value.currency);
    const unitAmount = typeof value.unit_amount === "number" ? value.unit_amount : undefined;
    if (currency === undefined || unitAmount === undefined) return;
    const candidate: PriceCandidate = { currency, unitAmount };
    const id = text(value.id);
    if (id !== undefined) candidate.id = id;
    const type = priceType(value);
    if (type !== undefined) candidate.type = type;
    if (typeof value.active === "boolean") candidate.active = value.active;
    const product = value.product;
    if (typeof product === "string" && product.length > 0) candidate.productId = product;
    else if (isRecord(product)) {
      const productId = text(product.id);
      if (productId !== undefined) candidate.productId = productId;
      const productName = text(product.name);
      if (productName !== undefined) {
        candidate.productName = productName;
        addProduct(productId, productName, product.description);
      }
    }
    candidates.push(candidate);
  }

  for (const exchange of recordings) {
    if (exchange.truncated || exchange.responseStatus >= 400) continue;
    const body = exchange.responseBody;
    if (!isRecord(body)) continue;
    for (const item of stripeObjects(body)) {
      if (item.deleted === true) continue;
      if (item.object === "customer") addCustomer(item);
      else if (item.object === "product") addProduct(item.id, item.name, item.description);
      else if (item.object === "price") addPrice(item);
    }
  }

  const prices = new Map<string, SeedPrice>();
  for (const candidate of candidates) {
    const resolved = candidate.productId === undefined ? undefined : productNames.get(candidate.productId);
    const productName = resolved ?? candidate.productName;
    if (productName === undefined) continue;
    const key =
      candidate.id ??
      `${candidate.productId ?? productName.toLowerCase()}|${candidate.currency.toLowerCase()}|${candidate.unitAmount}`;
    if (prices.has(key)) continue;
    const price: SeedPrice = {
      product_name: productName,
      currency: candidate.currency,
      unit_amount: candidate.unitAmount,
    };
    if (candidate.id !== undefined) price.id = candidate.id;
    if (candidate.productId !== undefined) price.product_id = candidate.productId;
    if (candidate.type !== undefined) price.type = candidate.type;
    if (candidate.active !== undefined) price.active = candidate.active;
    prices.set(key, price);
  }

  const seed: Record<string, unknown> = {};
  if (customers.size > 0) seed.customers = [...customers.values()];
  if (products.size > 0) seed.products = [...products.values()];
  if (prices.size > 0) seed.prices = [...prices.values()];
  return seed;
}

function stripeObjects(body: Record<string, unknown>): Record<string, unknown>[] {
  const data = body.data;
  if (Array.isArray(data)) return data.filter(isRecord);
  return [body];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads a recorded price type, falling back to recurring when only a recurring config is present. */
function priceType(value: Record<string, unknown>): "one_time" | "recurring" | undefined {
  if (value.type === "one_time" || value.type === "recurring") return value.type;
  return isRecord(value.recurring) ? "recurring" : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function copyText(target: Record<string, unknown>, source: Record<string, unknown>, fields: readonly string[]): void {
  for (const field of fields) {
    const value = text(source[field]);
    if (value !== undefined && target[field] === undefined) target[field] = value;
  }
}

export const stripePlugin: ServicePlugin = {
  name: "stripe",
  register(app: Hono<AppEnv>, store: Store, webhooks: WebhookDispatcher, baseUrl: string, tokenMap?: TokenMap): void {
    webhooks.setHeaderFactory(stripeWebhookHeaders);

    // API keys are unchecked by default so local clients can use any placeholder.
    // Strict mode requires a known key on API routes, as Stripe does: one from the top-level tokens config or stripe.api_keys.
    app.use("*", async (c, next) => {
      if (store.getData<boolean>("stripe.strict_scopes") !== true) return next();
      if (!c.req.path.startsWith("/v1/")) return next();

      const key = stripeRequestKey(c.req.header("Authorization"));
      if (!key) {
        c.header("WWW-Authenticate", 'Basic realm="Stripe"');
        return stripeError(c, 401, "invalid_request_error", MISSING_API_KEY_MESSAGE);
      }
      if (!tokenMap?.has(key) && !(store.getData<string[]>("stripe.api_keys") ?? []).includes(key)) {
        c.header("WWW-Authenticate", 'Basic realm="Stripe"');
        return stripeError(c, 401, "invalid_request_error", `Invalid API Key provided: ${maskStripeKey(key)}`);
      }
      return next();
    });

    const ctx: RouteContext = { app, store, webhooks, baseUrl, tokenMap };
    customerRoutes(ctx);
    paymentMethodRoutes(ctx);
    paymentIntentRoutes(ctx);
    chargeRoutes(ctx);
    productRoutes(ctx);
    priceRoutes(ctx);
    checkoutSessionRoutes(ctx);
    customerSessionRoutes(ctx);
    eventRoutes(ctx);
  },
  seed(store: Store, baseUrl: string): void {
    seedDefaults(store, baseUrl);
  },
  extractSeed: extractSeedFromRecordings,
};

export default stripePlugin;
