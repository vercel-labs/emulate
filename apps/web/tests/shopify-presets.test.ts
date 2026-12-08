import assert from "node:assert/strict";
import { test } from "node:test";
import { createAdapterRuntime, createServer } from "@emulators/core";
import * as shopifyEmulator from "@emulators/shopify";
import type { ConsolePreset } from "../lib/playground/services/types.ts";

// `seeds.ts` reads the playground origin at import time, which does not exist under Node.
Object.defineProperty(globalThis, "location", {
  value: { origin: "https://playground.emulate.local" },
  configurable: true,
});

const { shopify } = await import("../lib/playground/services/shopify.ts");
const { seeds } = await import("../lib/playground/seeds.ts");

type Json = Record<string, unknown>;

function fill(template: string, variables: Map<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => variables.get(name) ?? match);
}

function readPath(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((current, key) => {
    if (current === null || typeof current !== "object") return undefined;
    return (current as Record<string, unknown>)[key];
  }, value);
}

function nodes(value: unknown): Json[] {
  assert.ok(value && typeof value === "object", "expected a connection");
  const list = (value as { nodes?: unknown }).nodes;
  assert.ok(Array.isArray(list) && list.length > 0, "expected a non-empty connection");
  return list as Json[];
}

function server() {
  const app = createServer(shopifyEmulator.shopifyPlugin, { baseUrl: "http://localhost:4017" });
  shopifyEmulator.shopifyPlugin.seed!(app.store, app.baseUrl);
  assert.ok(seeds.shopify, "the playground needs a Shopify seed");
  shopifyEmulator.seedFromConfig(app.store, app.baseUrl, seeds.shopify);
  return app;
}

const expectations: Record<string, (data: Json) => void> = {
  "Read the shop": (data) => {
    const shop = data.shop as Json;
    assert.equal(typeof shop.name, "string");
    assert.notEqual(shop.name, "");
    assert.equal((shop.paymentSettings as Json).currencyCode, "USD");
    assert.match(String((shop.primaryDomain as Json).url), /^http/);
  },
  "List products": (data) => {
    for (const product of nodes(data.products)) {
      assert.equal(typeof product.title, "string");
      assert.equal(typeof product.handle, "string");
    }
  },
  "Read product by handle": (data) => {
    const product = data.productByHandle as Json;
    assert.equal(product.title, "Classic Hoodie");
    const variants = nodes(product.variants);
    assert.match(String(variants[0]!.id), /^gid:\/\/shopify\/ProductVariant\//);
  },
  "Search products": (data) => {
    const products = (data.predictiveSearch as Json).products;
    assert.ok(Array.isArray(products) && products.length > 0, "predictive search returned no products");
    assert.ok(
      (products as Json[]).some((product) => /hood/i.test(String(product.title))),
      "predictive search missed the seeded hoodie",
    );
  },
  "Create cart": (data) => {
    const payload = data.cartCreate as Json;
    assert.deepEqual(payload.userErrors, []);
    const cart = payload.cart as Json;
    assert.match(String(cart.id), /^gid:\/\/shopify\/Cart\//);
    assert.equal(cart.totalQuantity, 1);
    const cost = cart.cost as Json;
    assert.ok(Number((cost.totalAmount as Json).amount) > 0, "cart total should be positive");
  },
  "Apply a discount code": (data) => {
    const payload = data.cartDiscountCodesUpdate as Json;
    assert.deepEqual(payload.userErrors, []);
    const codes = (payload.cart as Json).discountCodes as Json[];
    assert.ok(
      codes.some((code) => code.code === "SAVE10" && code.applicable === true),
      "SAVE10 should be applicable",
    );
  },
  "Read cart": (data) => {
    const cart = data.cart as Json;
    assert.equal(cart.totalQuantity, 1);
    nodes(cart.lines);
    assert.match(String(cart.checkoutUrl), /\/cart\/c\//);
  },
  "Read the sitemap": (data) => {
    const items = ((data.sitemap as Json).resources as Json).items as Json[];
    assert.ok(Array.isArray(items) && items.length > 0, "sitemap returned no products");
    for (const item of items) assert.equal(typeof item.handle, "string");
  },
  "List pages": (data) => {
    const pages = nodes(data.pages);
    assert.ok(
      pages.some((page) => page.handle === "about"),
      "the seeded About page should be listed",
    );
  },
};

test("every Shopify console preset succeeds against the playground seed", async () => {
  const app = server();

  const presets: ConsolePreset[] = shopify.groups.flatMap((group) => group.presets);
  assert.equal(presets.length, 10, "the console catalog should keep every preset covered");

  const variables = new Map<string, string>();
  for (const preset of presets) {
    const path = fill(preset.path, variables);
    const body = preset.body === undefined ? undefined : fill(preset.body, variables);
    const response = await app.app.request(path, { method: preset.method, headers: preset.headers, body });
    assert.equal(response.status, 200, `${preset.label} responded ${response.status}`);

    if (preset.label === "Storefront inspector") {
      assert.equal(preset.method, "GET");
      assert.equal(path, "/");
      assert.match(await response.text(), /Shopify/);
      continue;
    }

    const json = (await response.json()) as { data?: Json; errors?: unknown };
    assert.equal(json.errors, undefined, `${preset.label} returned GraphQL errors: ${JSON.stringify(json.errors)}`);
    const data = json.data;
    assert.ok(data, `${preset.label} returned no data`);

    const expect = expectations[preset.label];
    assert.ok(expect, `${preset.label} has no expectation in this test`);
    expect(data);

    for (const [name, capturePath] of Object.entries(preset.captures ?? {})) {
      const captured = readPath(json, capturePath);
      assert.equal(typeof captured, "string", `${preset.label} did not capture ${name}`);
      assert.notEqual(captured, "", `${preset.label} captured an empty ${name}`);
      variables.set(name, captured as string);
    }
  }

  assert.deepEqual([...variables.keys()].sort(), ["cart_id", "variant_id"]);
});

test("the seeded About page is reachable by handle", async () => {
  const app = server();

  const response = await app.app.request("/api/2026-10/graphql.json", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: `{ page(handle: "about") { title handle } }` }),
  });
  const json = (await response.json()) as { data?: Json; errors?: unknown };
  assert.equal(json.errors, undefined);
  const data = json.data;
  assert.ok(data, "page query returned no data");
  assert.equal((data.page as Json).handle, "about");
});

test("the playground mount completes checkout from the hidden key without a cookie", async () => {
  const mount = "/playground/emulate";
  const runtime = createAdapterRuntime(
    {
      publicUrl: "http://playground.local",
      services: { shopify: { emulator: shopifyEmulator, seed: seeds.shopify } },
    },
    (mountPath, service) => `${mountPath}/${service}`,
  );
  const send = (path: string, init?: RequestInit) => {
    const url = new URL(`http://playground.local${path}`);
    const segments = url.pathname.slice(mount.length + 1).split("/");
    return runtime.handle(new Request(url, init), segments, mount);
  };
  const graphql = async (query: string, variables?: Record<string, unknown>) => {
    const response = await send(`${mount}/shopify/api/2026-10/graphql.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(response.status, 200);
    const json = (await response.json()) as { data?: Json; errors?: unknown };
    assert.equal(json.errors, undefined);
    assert.ok(json.data);
    return json.data;
  };

  try {
    const variant = await graphql(`
      {
        productByHandle(handle: "classic-hoodie") {
          variants(first: 1) {
            nodes {
              id
            }
          }
        }
      }
    `);
    const variantId = nodes((variant.productByHandle as Json).variants)[0]!.id;
    const created = await graphql(
      `
        mutation ($id: ID!) {
          cartCreate(input: { lines: [{ merchandiseId: $id, quantity: 1 }] }) {
            cart {
              checkoutUrl
            }
          }
        }
      `,
      { id: variantId },
    );
    const checkoutUrl = new URL(String(((created.cartCreate as Json).cart as Json).checkoutUrl));
    const token = checkoutUrl.pathname.split("/").pop()!;

    const checkout = await send(`${checkoutUrl.pathname}${checkoutUrl.search}`);
    assert.equal(checkout.status, 200);
    const html = await checkout.text();
    assert.ok(
      html.includes(`action="${mount}/shopify/checkout/${token}/complete"`),
      "the form action should carry the mount prefix",
    );
    const hidden = html.match(/<input type="hidden" name="shopify_checkout_key" value="([^"]*)"\/>/)?.[1];
    assert.ok(hidden, "the checkout form should carry the hidden key");

    const complete = await send(`${mount}/shopify/checkout/${token}/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `shopify_checkout_key=${hidden}&email=buyer%40example.com`,
    });
    assert.equal(complete.status, 200);
    assert.match(await complete.text(), /Order confirmed/);
  } finally {
    await runtime.close();
  }
});
