import { describe, expect, it } from "vitest";
import {
  Hono,
  Store,
  WebhookDispatcher,
  authMiddleware,
  createApiErrorHandler,
  createErrorHandler,
  type RecordedExchange,
  type TokenMap,
} from "@emulators/core";
import { stripePlugin, seedFromConfig, type StripeSeedConfig } from "../index.js";

const base = "http://localhost:14000";

function exchange(path: string, responseBody: unknown, responseStatus = 200): RecordedExchange {
  return {
    method: "GET",
    path,
    requestHeaders: {},
    responseStatus,
    responseHeaders: {},
    responseBody,
    truncated: false,
  };
}

function extract(recordings: RecordedExchange[]): StripeSeedConfig {
  return stripePlugin.extractSeed!(recordings) as StripeSeedConfig;
}

function createTestApp(seed: StripeSeedConfig): Hono {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map();
  tokenMap.set("sk_test_abc123", { login: "test-account", id: 1, scopes: [] });

  const app = new Hono();
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use("*", authMiddleware(tokenMap));
  stripePlugin.register(app as any, store, webhooks, base, tokenMap);
  stripePlugin.seed?.(store, base);
  seedFromConfig(store, base, seed);
  return app;
}

function headers(): Record<string, string> {
  return { Authorization: "Bearer sk_test_abc123" };
}

async function list(app: Hono, path: string): Promise<Array<Record<string, unknown>>> {
  const response = await app.request(`${base}${path}?limit=100`, { headers: headers() });
  expect(response.status).toBe(200);
  return ((await response.json()) as { data: Array<Record<string, unknown>> }).data;
}

describe("stripePlugin.extractSeed", () => {
  it("extracts customers, products, and prices from single-object responses", () => {
    const seed = extract([
      exchange("/v1/customers/cus_1", { id: "cus_1", object: "customer", email: "ada@example.com", name: "Ada" }),
      exchange("/v1/products/prod_1", { id: "prod_1", object: "product", name: "Pro plan", description: "Pro" }),
      exchange("/v1/prices/price_1", {
        id: "price_1",
        object: "price",
        currency: "usd",
        unit_amount: 1500,
        product: "prod_1",
      }),
    ]);

    expect(seed).toEqual({
      customers: [{ id: "cus_1", email: "ada@example.com", name: "Ada" }],
      products: [{ name: "Pro plan", id: "prod_1", description: "Pro" }],
      prices: [{ product_name: "Pro plan", currency: "usd", unit_amount: 1500, id: "price_1", product_id: "prod_1" }],
    });
  });

  it("extracts objects from list responses and skips null items", () => {
    const seed = extract([
      exchange("/v1/customers", {
        object: "list",
        data: [
          null,
          { id: "cus_1", object: "customer", email: "ada@example.com" },
          { id: "cus_2", object: "customer", name: "Grace" },
        ],
      }),
      exchange("/v1/products", {
        object: "list",
        data: [{ id: "prod_1", object: "product", name: "Pro plan" }, { object: "product" }],
      }),
      exchange("/v1/prices", {
        object: "list",
        data: [null, { id: "price_1", object: "price", currency: "eur", unit_amount: 900, product: "prod_1" }],
      }),
    ]);

    expect(seed).toEqual({
      customers: [
        { id: "cus_1", email: "ada@example.com" },
        { id: "cus_2", name: "Grace" },
      ],
      products: [{ name: "Pro plan", id: "prod_1" }],
      prices: [{ product_name: "Pro plan", currency: "eur", unit_amount: 900, id: "price_1", product_id: "prod_1" }],
    });
  });

  it("resolves a product name from an expanded product object", () => {
    const seed = extract([
      exchange("/v1/prices/price_9", {
        id: "price_9",
        object: "price",
        currency: "usd",
        unit_amount: 2500,
        product: { id: "prod_9", object: "product", name: "Scale plan", description: "Scale" },
      }),
    ]);

    expect(seed).toEqual({
      products: [{ name: "Scale plan", id: "prod_9", description: "Scale" }],
      prices: [{ product_name: "Scale plan", currency: "usd", unit_amount: 2500, id: "price_9", product_id: "prod_9" }],
    });
  });

  it("skips prices it cannot resolve and repeated records", () => {
    const seed = extract([
      exchange("/v1/prices/price_2", {
        id: "price_2",
        object: "price",
        currency: "usd",
        unit_amount: 500,
        product: "prod_missing",
      }),
      exchange("/v1/prices/price_3", { id: "price_3", object: "price", currency: "usd", unit_amount: null }),
      exchange("/v1/customers/cus_1", { id: "cus_1", object: "customer", email: "ada@example.com" }),
      exchange("/v1/customers/cus_1", { id: "cus_1", object: "customer", email: "ADA@example.com", name: "Ada" }),
    ]);

    expect(seed).toEqual({ customers: [{ id: "cus_1", email: "ada@example.com", name: "Ada" }] });
  });

  it("keeps a recurring, inactive price so subscription and archived-price flows replay", async () => {
    const seed = extract([
      exchange("/v1/products/prod_1", { id: "prod_1", object: "product", name: "Pro plan" }),
      exchange("/v1/prices/price_1", {
        id: "price_1",
        object: "price",
        currency: "usd",
        unit_amount: 1500,
        type: "recurring",
        active: false,
        recurring: { interval: "month" },
        product: "prod_1",
      }),
      exchange("/v1/prices/price_2", {
        id: "price_2",
        object: "price",
        currency: "usd",
        unit_amount: 900,
        recurring: { interval: "year" },
        product: "prod_1",
      }),
    ]);

    expect(seed.prices).toEqual([
      {
        product_name: "Pro plan",
        currency: "usd",
        unit_amount: 1500,
        id: "price_1",
        product_id: "prod_1",
        type: "recurring",
        active: false,
      },
      {
        product_name: "Pro plan",
        currency: "usd",
        unit_amount: 900,
        id: "price_2",
        product_id: "prod_1",
        type: "recurring",
      },
    ]);

    const app = createTestApp(seed);
    const prices = await list(app, "/v1/prices");
    expect(prices.find((price) => price.id === "price_1")).toMatchObject({ type: "recurring", active: false });
    expect(prices.find((price) => price.id === "price_2")).toMatchObject({ type: "recurring", active: true });
  });

  it("ignores failed, deleted, truncated, and non-object bodies", () => {
    const seed = extract([
      exchange("/v1/customers/cus_1", { id: "cus_1", object: "customer", email: "ada@example.com" }, 500),
      exchange("/v1/customers/cus_1", { id: "cus_1", object: "customer", deleted: true }),
      exchange("/v1/products", { object: "list", data: null }),
      exchange("/v1/customers", { object: "list", data: [null] }),
      { ...exchange("/v1/customers/cus_1", undefined), truncated: true },
      exchange("/v1/customers/cus_1", null),
      exchange("/v1/customers/cus_1", "not json"),
      exchange("/v1/customers/cus_1", 7),
    ]);

    expect(seed).toEqual({});
  });

  it("skips a truncated response even when a body was captured", () => {
    const seed = extract([
      {
        ...exchange("/v1/customers/cus_1", { id: "cus_1", object: "customer", email: "ada@example.com" }),
        truncated: true,
      },
      { ...exchange("/v1/products/prod_1", { id: "prod_1", object: "product", name: "Pro" }), truncated: true },
    ]);

    expect(seed).toEqual({});
  });

  it("keys products by id so names differing only by case stay separate", async () => {
    const seed = extract([
      exchange("/v1/products/prod_a", { id: "prod_a", object: "product", name: "Pro" }),
      exchange("/v1/products/prod_b", { id: "prod_b", object: "product", name: "pro" }),
      exchange("/v1/prices/price_a", {
        id: "price_a",
        object: "price",
        currency: "usd",
        unit_amount: 100,
        product: "prod_a",
      }),
      exchange("/v1/prices/price_b", {
        id: "price_b",
        object: "price",
        currency: "usd",
        unit_amount: 200,
        product: { id: "prod_b", object: "product", name: "PRO" },
      }),
    ]);

    expect(seed).toEqual({
      products: [
        { name: "Pro", id: "prod_a" },
        { name: "pro", id: "prod_b" },
      ],
      prices: [
        { product_name: "Pro", currency: "usd", unit_amount: 100, id: "price_a", product_id: "prod_a" },
        { product_name: "pro", currency: "usd", unit_amount: 200, id: "price_b", product_id: "prod_b" },
      ],
    });

    const app = createTestApp(seed);
    const products = await list(app, "/v1/products");
    expect(products.find((product) => product.id === "prod_a")).toMatchObject({ name: "Pro" });
    expect(products.find((product) => product.id === "prod_b")).toMatchObject({ name: "pro" });

    const prices = await list(app, "/v1/prices");
    expect(prices.find((price) => price.id === "price_a")).toMatchObject({ product: "prod_a", unit_amount: 100 });
    expect(prices.find((price) => price.id === "price_b")).toMatchObject({ product: "prod_b", unit_amount: 200 });
  });

  it("binds each price to its own product when products share a name", async () => {
    const seed = extract([
      exchange("/v1/products/prod_pro_1", { id: "prod_pro_1", object: "product", name: "Pro" }),
      exchange("/v1/products/prod_pro_2", { id: "prod_pro_2", object: "product", name: "Pro" }),
      exchange("/v1/prices/price_1", {
        id: "price_1",
        object: "price",
        currency: "usd",
        unit_amount: 1000,
        product: "prod_pro_1",
      }),
      exchange("/v1/prices/price_2", {
        id: "price_2",
        object: "price",
        currency: "usd",
        unit_amount: 1000,
        product: "prod_pro_2",
      }),
    ]);

    expect(seed).toEqual({
      products: [
        { name: "Pro", id: "prod_pro_1" },
        { name: "Pro", id: "prod_pro_2" },
      ],
      prices: [
        { product_name: "Pro", currency: "usd", unit_amount: 1000, id: "price_1", product_id: "prod_pro_1" },
        { product_name: "Pro", currency: "usd", unit_amount: 1000, id: "price_2", product_id: "prod_pro_2" },
      ],
    });

    const app = createTestApp(seed);
    const prices = await list(app, "/v1/prices");
    expect(prices).toHaveLength(2);
    expect(prices.find((price) => price.id === "price_1")).toMatchObject({ product: "prod_pro_1" });
    expect(prices.find((price) => price.id === "price_2")).toMatchObject({ product: "prod_pro_2" });
  });

  it("keys customers by id so shared emails stay separate and email updates do not duplicate", async () => {
    const seed = extract([
      exchange("/v1/customers/cus_1", { id: "cus_1", object: "customer", email: "ada@example.com", name: "Ada" }),
      exchange("/v1/customers/cus_2", {
        id: "cus_2",
        object: "customer",
        email: "ada@example.com",
        name: "Ada Two",
      }),
      exchange("/v1/customers/cus_1", { id: "cus_1", object: "customer", email: "ada@new.example" }),
    ]);

    expect(seed).toEqual({
      customers: [
        { id: "cus_1", email: "ada@example.com", name: "Ada" },
        { id: "cus_2", email: "ada@example.com", name: "Ada Two" },
      ],
    });

    const app = createTestApp(seed);
    const customers = await list(app, "/v1/customers");
    expect(customers.filter((customer) => customer.email === "ada@example.com")).toHaveLength(2);
    expect(customers.find((customer) => customer.id === "cus_2")).toMatchObject({ name: "Ada Two" });
  });

  it("seeds the extracted records so Stripe serves them", async () => {
    const seed = extract([
      exchange("/v1/customers/cus_1", {
        id: "cus_1",
        object: "customer",
        email: "ada@example.com",
        name: "Ada",
      }),
      exchange("/v1/products/prod_1", { id: "prod_1", object: "product", name: "Pro plan" }),
      exchange("/v1/prices/price_1", {
        id: "price_1",
        object: "price",
        currency: "USD",
        unit_amount: 1500,
        product: "prod_1",
      }),
    ]);
    const app = createTestApp(seed);

    const products = await list(app, "/v1/products");
    expect(products.find((product) => product.name === "Pro plan")).toMatchObject({ id: "prod_1", object: "product" });

    const prices = await list(app, "/v1/prices");
    expect(prices.find((price) => price.id === "price_1")).toMatchObject({
      object: "price",
      product: "prod_1",
      currency: "usd",
      unit_amount: 1500,
    });

    const customers = await list(app, "/v1/customers");
    expect(customers.find((customer) => customer.email === "ada@example.com")).toMatchObject({
      id: "cus_1",
      name: "Ada",
    });
  });
});
