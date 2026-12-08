import { createServer } from "@emulators/core";
import { describe, expect, it } from "vitest";
import { setClockOffsetMs } from "../domain/clock.js";
import { setMetafield } from "../domain/content.js";
import { formatGid } from "../domain/ids.js";
import { convertShopMinorUnits } from "../domain/shop.js";
import { seedFromConfig, shopifyPlugin } from "../index.js";
import { getShopifyStore } from "../store/collections.js";

function setup(seed?: Parameters<typeof seedFromConfig>[2]) {
  const server = createServer(shopifyPlugin, { baseUrl: "http://localhost:4015" });
  shopifyPlugin.seed!(server.store, server.baseUrl);
  if (seed) {
    seedFromConfig(server.store, server.baseUrl, seed);
  }
  return server;
}

async function gql(
  app: ReturnType<typeof setup>["app"],
  query: string,
  opts: { variables?: Record<string, unknown>; headers?: Record<string, string> } = {},
) {
  const res = await app.request("/api/2026-10/graphql.json", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(opts.headers ?? {}) },
    body: JSON.stringify({ query, variables: opts.variables }),
  });
  return { res, json: (await res.json()) as Record<string, any> };
}

async function cartWithDiscounts(
  app: ReturnType<typeof setup>["app"],
  opts: { variantId: string; quantity?: number; discountCodes?: string[] },
) {
  const r = await gql(
    app,
    `mutation ($id: ID!, $quantity: Int!, $codes: [String!]) {
      cartCreate(input: { lines: [{ merchandiseId: $id, quantity: $quantity }], discountCodes: $codes }) {
        cart {
          cost { subtotalAmount { amount currencyCode } totalAmount { amount currencyCode } checkoutChargeAmount { amount currencyCode } }
          discountCodes { code applicable }
          discountAllocations { ... on CartCodeDiscountAllocation { code discountedAmount { amount currencyCode } } }
          lines(first: 10) {
            nodes {
              cost { amountPerQuantity { amount currencyCode } subtotalAmount { amount currencyCode } totalAmount { amount currencyCode } }
              discountAllocations { ... on CartCodeDiscountAllocation { code discountedAmount { amount currencyCode } } }
              merchandise { ... on ProductVariant { id price { amount currencyCode } } }
            }
          }
        }
        userErrors { code message }
      }
    }`,
    {
      variables: {
        id: opts.variantId,
        quantity: opts.quantity ?? 1,
        codes: opts.discountCodes ?? [],
      },
    },
  );
  expect(r.json.errors).toBeUndefined();
  expect(r.json.data.cartCreate.userErrors).toEqual([]);
  return r.json.data.cartCreate.cart;
}

async function firstVariant(app: ReturnType<typeof setup>["app"], handle: string): Promise<string> {
  const r = await gql(app, `query ($h: String!) { product(handle: $h) { variants(first: 1) { nodes { id } } } }`, {
    variables: { h: handle },
  });
  return r.json.data.product.variants.nodes[0].id as string;
}

describe("review thread regressions", () => {
  it("charges mixed-cart lines in the cart currency and reports merchandise price in the same currency", async () => {
    const { app } = setup({
      shop: { name: "Mixed Currency Shop", currency: "USD" },
      markets: [
        { handle: "us", name: "United States", countries: ["US"], currency: "USD", languages: ["EN"], primary: true },
        { handle: "de", name: "Germany", countries: ["DE"], currency: "EUR", languages: ["EN"] },
      ],
      products: [
        {
          title: "Euro Tee",
          handle: "euro-tee",
          price: "30.00",
          variants: [{ price: "30.00", price_overrides: { de: { price: "28.50" } } }],
        },
        { title: "US Hat", handle: "us-hat", price: "20.00" },
      ],
    });

    const teeId = await firstVariant(app, "euro-tee");
    const hatId = await firstVariant(app, "us-hat");

    const r = await gql(
      app,
      `mutation ($lines: [CartLineInput!]) @inContext(country: DE) {
        cartCreate(input: { lines: $lines, buyerIdentity: { countryCode: DE } }) {
          cart {
            cost { subtotalAmount { amount currencyCode } }
            lines(first: 10) {
              nodes {
                quantity
                cost { amountPerQuantity { amount currencyCode } }
                merchandise { ... on ProductVariant { id price { amount currencyCode } } }
              }
            }
          }
          userErrors { code message }
        }
      }`,
      {
        variables: {
          lines: [
            { merchandiseId: teeId, quantity: 1 },
            { merchandiseId: hatId, quantity: 1 },
          ],
        },
      },
    );
    expect(r.json.data.cartCreate.userErrors).toEqual([]);
    const cart = r.json.data.cartCreate.cart;
    const lines = cart.lines.nodes as Array<{
      cost: { amountPerQuantity: { amount: string; currencyCode: string } };
      merchandise: { price: { amount: string; currencyCode: string } };
    }>;

    // Not every cart variant has a DE override, so the whole cart resolves in the shop currency.
    expect(cart.cost.subtotalAmount).toEqual({ amount: "50.0", currencyCode: "USD" });
    for (const line of lines) {
      expect(line.cost.amountPerQuantity.currencyCode).toBe(line.merchandise.price.currencyCode);
      expect(Number(line.cost.amountPerQuantity.amount)).toBe(Number(line.merchandise.price.amount));
    }
    const teeLine = lines.find((line) => (line.merchandise as any).id === teeId)!;
    expect(teeLine.cost.amountPerQuantity).toEqual({ amount: "30.0", currencyCode: "USD" });
    expect(teeLine.merchandise.price).toEqual({ amount: "30.0", currencyCode: "USD" });
  });

  it("emits a separate discount allocation per applied code and charges the subtotal at checkout", async () => {
    const { app } = setup();
    const hoodieId = await firstVariant(app, "acme-heavyweight-hoodie");
    const cart = await cartWithDiscounts(app, { variantId: hoodieId, discountCodes: ["SAVE10", "FLAT5"] });

    expect(cart.discountCodes).toEqual([
      { code: "SAVE10", applicable: true },
      { code: "FLAT5", applicable: true },
    ]);
    expect(cart.cost.subtotalAmount).toEqual({ amount: "88.0", currencyCode: "USD" });
    expect(cart.cost.totalAmount).toEqual({ amount: "74.2", currencyCode: "USD" });
    // CartCost.checkoutChargeAmount tracks the subtotal when no deferred payments apply.
    expect(cart.cost.checkoutChargeAmount).toEqual({ amount: "88.0", currencyCode: "USD" });

    expect(cart.discountAllocations).toEqual([
      { code: "SAVE10", discountedAmount: { amount: "8.8", currencyCode: "USD" } },
      { code: "FLAT5", discountedAmount: { amount: "5.0", currencyCode: "USD" } },
    ]);

    const line = cart.lines.nodes[0];
    expect(line.discountAllocations).toEqual([
      { code: "SAVE10", discountedAmount: { amount: "8.8", currencyCode: "USD" } },
      { code: "FLAT5", discountedAmount: { amount: "5.0", currencyCode: "USD" } },
    ]);
    expect(line.cost.totalAmount).toEqual({ amount: "74.2", currencyCode: "USD" });
  });

  it("returns a 4xx instead of a 500 for a malformed checkout key cookie", async () => {
    const { app } = setup();
    const hoodieId = await firstVariant(app, "acme-heavyweight-hoodie");
    const created = await gql(
      app,
      `mutation ($id: ID!) { cartCreate(input: { lines: [{ merchandiseId: $id, quantity: 1 }] }) { cart { checkoutUrl } } }`,
      { variables: { id: hoodieId } },
    );
    const url = new URL(created.json.data.cartCreate.cart.checkoutUrl);
    const token = url.pathname.split("/").pop()!;
    const key = url.searchParams.get("key")!;

    const malformed = await app.request(`/checkout/${token}/complete`, {
      method: "POST",
      headers: { Cookie: "shopify_checkout_key=%E0%A4%A" },
    });
    expect(malformed.status).toBeGreaterThanOrEqual(400);
    expect(malformed.status).toBeLessThan(500);

    // A malformed cookie does not block a request that carries a valid query key.
    const withQueryKey = await app.request(`/checkout/${token}/complete?key=${key}`, {
      method: "POST",
      headers: { Cookie: "shopify_checkout_key=%E0%A4%A" },
    });
    expect(withQueryKey.status).toBe(200);
    expect(await withQueryKey.text()).toContain("Order confirmed");
  });

  it("returns the full collection count on collections and product.collections connections", async () => {
    const { app } = setup({
      products: [{ title: "Counted Tee", handle: "counted-tee", price: "10.00" }],
      collections: [
        { title: "First Group", handle: "first-group", product_handles: ["counted-tee"] },
        { title: "Second Group", handle: "second-group", product_handles: ["counted-tee"] },
      ],
    });

    const root = await gql(app, `{ collections(first: 1) { totalCount nodes { handle } } }`);
    expect(root.json.errors).toBeUndefined();
    expect(root.json.data.collections.nodes).toHaveLength(1);
    expect(String(root.json.data.collections.totalCount)).toBe("2");

    const nested = await gql(
      app,
      `{ product(handle: "counted-tee") { collections(first: 1) { totalCount nodes { handle } } } }`,
    );
    expect(nested.json.errors).toBeUndefined();
    expect(nested.json.data.product.collections.nodes).toHaveLength(1);
    expect(String(nested.json.data.product.collections.totalCount)).toBe("2");
  });

  it("requires product listing and pickup location scopes for productTypes and locations", async () => {
    const { app } = setup({
      strict_tokens: true,
      strict_scopes: true,
      products: [{ title: "Scoped Tee", handle: "scoped-tee", price: "10.00" }],
      locations: [{ name: "Warehouse", city: "Austin" }],
      storefront_tokens: [
        { token: "tok_prod", kind: "sf_public", scopes: ["unauthenticated_read_product_listings"] },
        { token: "tok_pickup", kind: "sf_public", scopes: ["unauthenticated_read_product_pickup_locations"] },
        { token: "tok_default", kind: "sf_public" },
      ],
    });
    const withToken = (token: string) => ({ headers: { "X-Shopify-Storefront-Access-Token": token } });
    const productTypes = `{ productTypes(first: 5) { nodes } }`;
    const locations = `{ locations(first: 5) { nodes { name } } }`;

    const prodTypes = await gql(app, productTypes, withToken("tok_prod"));
    expect(prodTypes.json.errors).toBeUndefined();
    const prodLocations = await gql(app, locations, withToken("tok_prod"));
    expect(prodLocations.json.errors[0].extensions.code).toBe("ACCESS_DENIED");

    const pickupTypes = await gql(app, productTypes, withToken("tok_pickup"));
    expect(pickupTypes.json.errors[0].extensions.code).toBe("ACCESS_DENIED");
    const pickupLocations = await gql(app, locations, withToken("tok_pickup"));
    expect(pickupLocations.json.errors).toBeUndefined();
    expect(pickupLocations.json.data.locations.nodes[0].name).toBe("Warehouse");

    // Tokens seeded without explicit scopes get the full set, now including pickup locations.
    const defaultTypes = await gql(app, productTypes, withToken("tok_default"));
    expect(defaultTypes.json.errors).toBeUndefined();
    const defaultLocations = await gql(app, locations, withToken("tok_default"));
    expect(defaultLocations.json.errors).toBeUndefined();
    expect(defaultLocations.json.data.locations.nodes[0].name).toBe("Warehouse");
  });

  it("converts fixed discounts and min_subtotal from the shop currency into the cart currency", async () => {
    const seed = {
      shop: { name: "Tokyo Store", currency: "USD", exchange_rates: { JPY: 150 } },
      markets: [
        { handle: "us", name: "United States", countries: ["US"], currency: "USD", languages: ["EN"], primary: true },
        { handle: "jp", name: "Japan", countries: ["JP"], currency: "JPY", languages: ["JA"] },
      ],
      products: [
        {
          title: "Yen Tee",
          handle: "yen-tee",
          price: "25.00",
          variants: [{ price: "25.00", price_overrides: { jp: { price: "4000" } } }],
        },
      ],
      discounts: [
        { code: "FLAT5", kind: "FIXED_AMOUNT" as const, value: "5.00" },
        { code: "MIN30", kind: "FIXED_AMOUNT" as const, value: "30.00", min_subtotal: "30.00" },
      ],
    };

    const { app } = setup(seed);
    const teeId = await firstVariant(app, "yen-tee");
    const r = await gql(
      app,
      `mutation ($id: ID!, $codes: [String!]) @inContext(country: JP) {
        cartCreate(input: { lines: [{ merchandiseId: $id, quantity: 1 }], discountCodes: $codes, buyerIdentity: { countryCode: JP } }) {
          cart {
            cost { subtotalAmount { amount currencyCode } totalAmount { amount currencyCode } }
            discountCodes { code applicable }
            discountAllocations { ... on CartCodeDiscountAllocation { code discountedAmount { amount currencyCode } } }
          }
          warnings { code message }
        }
      }`,
      { variables: { id: teeId, codes: ["FLAT5", "MIN30"] } },
    );
    expect(r.json.errors).toBeUndefined();
    const cart = r.json.data.cartCreate.cart;
    expect(cart.cost.subtotalAmount).toEqual({ amount: "4000.0", currencyCode: "JPY" });
    // 5.00 USD at 150 JPY per USD is 750 JPY, not raw 500 minor units.
    expect(cart.discountAllocations).toEqual([
      { code: "FLAT5", discountedAmount: { amount: "750.0", currencyCode: "JPY" } },
    ]);
    expect(cart.cost.totalAmount).toEqual({ amount: "3250.0", currencyCode: "JPY" });
    // 30.00 USD minimum becomes 4500 JPY, so a 4000 JPY cart does not qualify.
    expect(cart.discountCodes).toEqual([
      { code: "FLAT5", applicable: true },
      { code: "MIN30", applicable: false },
    ]);
    expect(r.json.data.cartCreate.warnings.map((w: any) => w.code)).toContain("DISCOUNT_CODE_NOT_HONOURED");

    // Without a configured rate a fixed discount is not applicable instead of subtracting raw minor units.
    const noRate = setup({ ...seed, shop: { name: "Tokyo Store", currency: "USD" } });
    const teeIdNoRate = await firstVariant(noRate.app, "yen-tee");
    const rNoRate = await gql(
      noRate.app,
      `mutation ($id: ID!) @inContext(country: JP) {
        cartCreate(input: { lines: [{ merchandiseId: $id, quantity: 1 }], discountCodes: ["FLAT5"], buyerIdentity: { countryCode: JP } }) {
          cart { cost { totalAmount { amount currencyCode } } discountCodes { code applicable } discountAllocations { ... on CartCodeDiscountAllocation { code } } }
          warnings { code message }
        }
      }`,
      { variables: { id: teeIdNoRate } },
    );
    const noRateCart = rNoRate.json.data.cartCreate.cart;
    expect(noRateCart.discountCodes).toEqual([{ code: "FLAT5", applicable: false }]);
    expect(noRateCart.discountAllocations).toEqual([]);
    expect(noRateCart.cost.totalAmount).toEqual({ amount: "4000.0", currencyCode: "JPY" });
  });

  it("uses the collection's stored sort_order for COLLECTION_DEFAULT and keeps join order for MANUAL", async () => {
    const { app } = setup({
      products: [
        { title: "Zebra Print", handle: "zebra-print", price: "10.00" },
        { title: "Apple Tote", handle: "apple-tote", price: "10.00" },
      ],
      collections: [
        {
          title: "Title Sorted",
          handle: "title-sorted",
          sort_order: "TITLE",
          product_handles: ["zebra-print", "apple-tote"],
        },
        {
          title: "Manual Sorted",
          handle: "manual-sorted",
          sort_order: "MANUAL",
          product_handles: ["zebra-print", "apple-tote"],
        },
      ],
    });

    const handles = (json: Record<string, any>) => json.data.collection.products.nodes.map((n: any) => n.handle);
    const query = (handle: string, sortKey?: string) =>
      `{ collection(handle: "${handle}") { products(first: 10${sortKey ? `, sortKey: ${sortKey}` : ""}) { nodes { handle } } } }`;

    expect(handles((await gql(app, query("title-sorted"))).json)).toEqual(["apple-tote", "zebra-print"]);
    expect(handles((await gql(app, query("title-sorted", "MANUAL"))).json)).toEqual(["zebra-print", "apple-tote"]);
    expect(handles((await gql(app, query("manual-sorted"))).json)).toEqual(["zebra-print", "apple-tote"]);
    expect(handles((await gql(app, query("manual-sorted", "TITLE"))).json)).toEqual(["apple-tote", "zebra-print"]);
  });

  it("supports tag_not, created_at, and updated_at product query filters", async () => {
    const { app } = setup({
      products: [
        {
          title: "Winter Hoodie",
          handle: "winter-hoodie",
          price: "10.00",
          tags: ["winter", "apparel"],
          created_at: "2024-01-15T00:00:00.000Z",
          updated_at: "2024-02-01T00:00:00.000Z",
        },
        {
          title: "Summer Tee",
          handle: "summer-tee",
          price: "10.00",
          tags: ["summer"],
          created_at: "2024-06-15T00:00:00.000Z",
          updated_at: "2024-07-01T00:00:00.000Z",
        },
      ],
    });
    const handles = async (query: string) => {
      const r = await gql(app, `query ($q: String!) { products(first: 10, query: $q) { nodes { handle } } }`, {
        variables: { q: query },
      });
      expect(r.json.errors).toBeUndefined();
      return (r.json.data.products.nodes as Array<{ handle: string }>).map((n) => n.handle);
    };

    expect(await handles("tag_not:winter")).toEqual(["summer-tee"]);
    expect(await handles("created_at:>=2024-06-01")).toEqual(["summer-tee"]);
    expect(await handles("created_at:<2024-06-01")).toEqual(["winter-hoodie"]);
    expect(await handles("updated_at:2024-02-01")).toEqual(["winter-hoodie"]);
    expect(await handles("updated_at:>2024-06-30")).toEqual(["summer-tee"]);
  });

  it("reconciles every discount code across cart lines instead of stacking remainders on one code", async () => {
    const { app } = setup({
      products: [
        { title: "Penny One", handle: "penny-one", price: "1.00" },
        { title: "Penny Two", handle: "penny-two", price: "1.00" },
      ],
      discounts: [
        { code: "CENTA", kind: "FIXED_AMOUNT" as const, value: "0.01" },
        { code: "CENTB", kind: "FIXED_AMOUNT" as const, value: "0.01" },
      ],
    });
    const r = await gql(
      app,
      `mutation ($lines: [CartLineInput!]) {
        cartCreate(input: { lines: $lines, discountCodes: ["CENTA", "CENTB"] }) {
          cart {
            cost { subtotalAmount { amount } totalAmount { amount } }
            discountAllocations { ... on CartCodeDiscountAllocation { code discountedAmount { amount } } }
            lines(first: 10) {
              nodes {
                cost { subtotalAmount { amount } totalAmount { amount } }
                discountAllocations { ... on CartCodeDiscountAllocation { code discountedAmount { amount } } }
              }
            }
          }
          userErrors { code message }
        }
      }`,
      {
        variables: {
          lines: [
            { merchandiseId: await firstVariant(app, "penny-one"), quantity: 1 },
            { merchandiseId: await firstVariant(app, "penny-two"), quantity: 1 },
          ],
        },
      },
    );
    expect(r.json.errors).toBeUndefined();
    expect(r.json.data.cartCreate.userErrors).toEqual([]);
    const cart = r.json.data.cartCreate.cart;
    const cents = (value: string) => Math.round(Number(value) * 100);

    expect(cart.cost.subtotalAmount.amount).toBe("2.0");
    expect(cart.cost.totalAmount.amount).toBe("1.98");
    expect(
      Object.fromEntries(cart.discountAllocations.map((a: any) => [a.code, cents(a.discountedAmount.amount)])),
    ).toEqual({ CENTA: 1, CENTB: 1 });

    const perCode: Record<string, number> = {};
    for (const line of cart.lines.nodes) {
      const allocated = line.discountAllocations.reduce(
        (sum: number, a: any) => sum + cents(a.discountedAmount.amount),
        0,
      );
      // Every line's allocations sum to the discount actually taken off that line.
      expect(allocated).toBe(cents(line.cost.subtotalAmount.amount) - cents(line.cost.totalAmount.amount));
      for (const allocation of line.discountAllocations) {
        perCode[allocation.code] = (perCode[allocation.code] ?? 0) + cents(allocation.discountedAmount.amount);
      }
    }
    // Line allocations reconcile with the per-code cart totals instead of dropping a code.
    expect(perCode).toEqual({ CENTA: 1, CENTB: 1 });
  });

  it("converts store currency amounts from the written exchange rate and rounds half up", async () => {
    // 0.29 USD at 0.5 EUR/USD is exactly 14.5 EUR cents, which rounds up instead of down.
    expect(convertShopMinorUnits(29, "EUR", "USD", { EUR: 0.5 })).toBe(15);
    expect(convertShopMinorUnits(29, "EUR", "USD", { EUR: 0.15 })).toBe(4);
    expect(convertShopMinorUnits(500, "JPY", "USD", { JPY: 150 })).toBe(750);

    const { app } = setup({
      shop: { name: "Half Rate Shop", currency: "USD", exchange_rates: { EUR: 0.5 } },
      markets: [
        { handle: "us", name: "United States", countries: ["US"], currency: "USD", languages: ["EN"], primary: true },
        { handle: "de", name: "Germany", countries: ["DE"], currency: "EUR", languages: ["EN"] },
      ],
      products: [
        {
          title: "Euro Penny",
          handle: "euro-penny",
          price: "1.00",
          variants: [{ price: "1.00", price_overrides: { de: { price: "0.29" } } }],
        },
        {
          title: "Euro Bit",
          handle: "euro-bit",
          price: "1.00",
          variants: [{ price: "1.00", price_overrides: { de: { price: "0.14" } } }],
        },
      ],
      discounts: [
        { code: "PENNY29", kind: "FIXED_AMOUNT" as const, value: "0.29" },
        { code: "MIN29", kind: "FIXED_AMOUNT" as const, value: "0.01", min_subtotal: "0.29" },
      ],
    });
    const mutation = `mutation ($id: ID!, $codes: [String!]) {
      cartCreate(input: { lines: [{ merchandiseId: $id, quantity: 1 }], discountCodes: $codes, buyerIdentity: { countryCode: DE } }) {
        cart {
          cost { subtotalAmount { amount currencyCode } totalAmount { amount currencyCode } }
          discountCodes { code applicable }
          discountAllocations { ... on CartCodeDiscountAllocation { code discountedAmount { amount currencyCode } } }
        }
        userErrors { code message }
      }
    }`;

    const fixed = await gql(app, mutation, {
      variables: { id: await firstVariant(app, "euro-penny"), codes: ["PENNY29"] },
    });
    expect(fixed.json.errors).toBeUndefined();
    const fixedCart = fixed.json.data.cartCreate.cart;
    expect(fixedCart.cost.subtotalAmount).toEqual({ amount: "0.29", currencyCode: "EUR" });
    expect(fixedCart.discountAllocations).toEqual([
      { code: "PENNY29", discountedAmount: { amount: "0.15", currencyCode: "EUR" } },
    ]);
    expect(fixedCart.cost.totalAmount).toEqual({ amount: "0.14", currencyCode: "EUR" });

    const minimum = await gql(app, mutation, {
      variables: { id: await firstVariant(app, "euro-bit"), codes: ["MIN29"] },
    });
    expect(minimum.json.errors).toBeUndefined();
    const minimumCart = minimum.json.data.cartCreate.cart;
    expect(minimumCart.cost.subtotalAmount).toEqual({ amount: "0.14", currencyCode: "EUR" });
    // The 0.29 USD minimum is 15 EUR cents, so a 14 cent cart falls short.
    expect(minimumCart.discountCodes).toEqual([{ code: "MIN29", applicable: false }]);
  });

  it("strips quoted timestamp filters and compares date-only filters on the UTC day", async () => {
    const { app } = setup({
      products: [
        { title: "Spring Draft", handle: "spring-draft", price: "10.00", created_at: "2024-03-01T00:00:00Z" },
        { title: "Offset Edge", handle: "offset-edge", price: "10.00", created_at: "2024-06-01T00:15:00+02:00" },
        { title: "Utc Edge", handle: "utc-edge", price: "10.00", created_at: "2024-05-31T22:15:00Z" },
      ],
    });
    const handles = async (query: string) => {
      const r = await gql(app, `query ($q: String!) { products(first: 10, query: $q) { nodes { handle } } }`, {
        variables: { q: query },
      });
      expect(r.json.errors).toBeUndefined();
      return (r.json.data.products.nodes as Array<{ handle: string }>).map((node) => node.handle).sort();
    };

    // Both stored timestamps are the same instant, so they share one UTC day.
    const sameInstant = ["offset-edge", "utc-edge"];
    expect(await handles("created_at:2024-05-31")).toEqual(sameInstant);
    expect(await handles("created_at:'2024-05-31'")).toEqual(sameInstant);
    // Single-quoted timestamp values parse as dates instead of inert text.
    expect(await handles("created_at:>'2024-04-01T00:00:00Z'")).toEqual(sameInstant);
    expect(await handles(`created_at:>"2024-04-01T00:00:00Z"`)).toEqual(sameInstant);
    expect(await handles("created_at:<'2024-04-01T00:00:00Z'")).toEqual(["spring-draft"]);
  });

  it("returns the resolved @inContext country and language in extensions.context", async () => {
    const { app } = setup();
    const query = `query C($country: CountryCode, $language: LanguageCode) @inContext(country: $country, language: $language) {
      shop { name }
      customer(customerAccessToken: "tok") { id }
    }`;
    const r = await gql(app, query, { variables: { country: "DE", language: "FR" } });
    expect(r.json.data.customer).toBeNull();
    // The default US/EN shop never applied DE/FR, so it reports the locale it resolved to.
    expect(r.json.extensions.context).toEqual({ country: "US", language: "EN" });
    expect(r.json.extensions.emulate.unimplemented).toContain("QueryRoot.customer");

    const localized = setup({
      markets: [
        { handle: "us", name: "United States", countries: ["US"], currency: "USD", languages: ["EN"], primary: true },
        { handle: "de", name: "Germany", countries: ["DE"], currency: "EUR", languages: ["FR"] },
      ],
    });
    const localizedRes = await gql(localized.app, query, { variables: { country: "DE", language: "FR" } });
    expect(localizedRes.json.extensions.context).toEqual({ country: "DE", language: "FR" });

    // The implemented branch reports the same resolved locale instead of the requested one.
    const resolved = await gql(app, `query @inContext(country: DE, language: FR) { shop { name } }`);
    expect(resolved.json.errors).toBeUndefined();
    expect(resolved.json.extensions.context).toEqual({ country: "US", language: "EN" });

    const noContext = await gql(app, `{ shop { name } customer(customerAccessToken: "tok") { id } }`);
    expect(noContext.json.extensions.context).toBeUndefined();
    expect(noContext.json.extensions.emulate.unimplemented).toContain("QueryRoot.customer");
  });

  it("exposes CartEstimatedCost.checkoutChargeAmount like Cart.cost", async () => {
    const { app } = setup();
    const hoodieId = await firstVariant(app, "acme-heavyweight-hoodie");
    const r = await gql(
      app,
      `mutation ($id: ID!) {
        cartCreate(input: { lines: [{ merchandiseId: $id, quantity: 2 }] }) {
          cart {
            cost { subtotalAmount { amount currencyCode } checkoutChargeAmount { amount currencyCode } }
            estimatedCost { subtotalAmount { amount currencyCode } checkoutChargeAmount { amount currencyCode } }
          }
          userErrors { code message }
        }
      }`,
      { variables: { id: hoodieId } },
    );
    expect(r.json.errors).toBeUndefined();
    expect(r.json.data.cartCreate.userErrors).toEqual([]);
    const cart = r.json.data.cartCreate.cart;
    expect(cart).not.toBeNull();
    expect(cart.estimatedCost.checkoutChargeAmount).toEqual({ amount: "176.0", currencyCode: "USD" });
    expect(cart.estimatedCost.checkoutChargeAmount).toEqual(cart.cost.checkoutChargeAmount);
  });

  it("warns about a discount code the cart no longer qualifies for after adding, updating, or removing lines", async () => {
    const { app } = setup({
      products: [{ title: "Min Tee", handle: "min-tee", price: "20.00" }],
      discounts: [{ code: "MIN25", kind: "PERCENTAGE" as const, value: 10, min_subtotal: "25.00" }],
    });
    const teeId = await firstVariant(app, "min-tee");
    const created = await gql(
      app,
      `mutation ($lines: [CartLineInput!]) {
        cartCreate(input: { lines: $lines, discountCodes: ["MIN25"] }) {
          cart { id }
          warnings { code }
        }
      }`,
      { variables: { lines: [] } },
    );
    expect(created.json.errors).toBeUndefined();
    const cartId = created.json.data.cartCreate.cart.id;
    expect(created.json.data.cartCreate.warnings.map((w: any) => w.code)).toEqual(["DISCOUNT_CODE_NOT_HONOURED"]);

    const lineMutation = `mutation ($cartId: ID!, $lines: [CartLineInput!]!) {
      cartLinesAdd(cartId: $cartId, lines: $lines) {
        cart { discountCodes { code applicable } lines(first: 10) { nodes { id } } }
        userErrors { code message }
        warnings { code }
      }
    }`;
    const belowMinimum = await gql(app, lineMutation, {
      variables: { cartId, lines: [{ merchandiseId: teeId, quantity: 1 }] },
    });
    expect(belowMinimum.json.errors).toBeUndefined();
    const belowAdd = belowMinimum.json.data.cartLinesAdd;
    expect(belowAdd.userErrors).toEqual([]);
    expect(belowAdd.cart.discountCodes).toEqual([{ code: "MIN25", applicable: false }]);
    expect(belowAdd.warnings.map((w: any) => w.code)).toEqual(["DISCOUNT_CODE_NOT_HONOURED"]);
    const lineId = belowAdd.cart.lines.nodes[0].id as string;

    const aboveMinimum = await gql(app, lineMutation, {
      variables: { cartId, lines: [{ merchandiseId: teeId, quantity: 1 }] },
    });
    expect(aboveMinimum.json.errors).toBeUndefined();
    const aboveAdd = aboveMinimum.json.data.cartLinesAdd;
    expect(aboveAdd.cart.discountCodes).toEqual([{ code: "MIN25", applicable: true }]);
    expect(aboveAdd.warnings).toEqual([]);

    const updated = await gql(
      app,
      `mutation ($cartId: ID!, $lineId: ID!) {
        cartLinesUpdate(cartId: $cartId, lines: [{ id: $lineId, quantity: 1 }]) {
          cart { discountCodes { code applicable } }
          userErrors { code message }
          warnings { code }
        }
      }`,
      { variables: { cartId, lineId } },
    );
    expect(updated.json.errors).toBeUndefined();
    const updatePayload = updated.json.data.cartLinesUpdate;
    expect(updatePayload.userErrors).toEqual([]);
    expect(updatePayload.cart.discountCodes).toEqual([{ code: "MIN25", applicable: false }]);
    expect(updatePayload.warnings.map((w: any) => w.code)).toEqual(["DISCOUNT_CODE_NOT_HONOURED"]);

    const removed = await gql(
      app,
      `mutation ($cartId: ID!, $lineIds: [ID!]!) {
        cartLinesRemove(cartId: $cartId, lineIds: $lineIds) {
          cart { discountCodes { code applicable } lines(first: 10) { nodes { id } } }
          userErrors { code message }
          warnings { code }
        }
      }`,
      { variables: { cartId, lineIds: [lineId] } },
    );
    expect(removed.json.errors).toBeUndefined();
    const removePayload = removed.json.data.cartLinesRemove;
    expect(removePayload.userErrors).toEqual([]);
    expect(removePayload.cart.lines.nodes).toEqual([]);
    expect(removePayload.warnings.map((w: any) => w.code)).toEqual(["DISCOUNT_CODE_NOT_HONOURED"]);
  });

  it("keeps the cart's stored currency when the cart has no lines", async () => {
    const { app } = setup({
      markets: [
        { handle: "us", name: "United States", countries: ["US"], currency: "USD", languages: ["EN"], primary: true },
        { handle: "de", name: "Germany", countries: ["DE"], currency: "EUR", languages: ["EN"] },
      ],
    });
    const r = await gql(
      app,
      `mutation @inContext(country: DE) {
        cartCreate(input: { lines: [] }) {
          cart {
            cost {
              subtotalAmount { amount currencyCode }
              totalAmount { amount currencyCode }
              checkoutChargeAmount { amount currencyCode }
            }
            estimatedCost { subtotalAmount { amount currencyCode } }
          }
          userErrors { code message }
        }
      }`,
    );
    expect(r.json.errors).toBeUndefined();
    expect(r.json.data.cartCreate.userErrors).toEqual([]);
    const cart = r.json.data.cartCreate.cart;
    expect(cart.cost.subtotalAmount).toEqual({ amount: "0.0", currencyCode: "EUR" });
    expect(cart.cost.totalAmount).toEqual({ amount: "0.0", currencyCode: "EUR" });
    expect(cart.cost.checkoutChargeAmount).toEqual({ amount: "0.0", currencyCode: "EUR" });
    expect(cart.estimatedCost.subtotalAmount).toEqual({ amount: "0.0", currencyCode: "EUR" });
  });

  it("derives option facets from the option values a variant actually uses", async () => {
    const { app } = setup({
      products: [
        {
          title: "Shade Tee",
          handle: "shade-tee",
          options: [{ name: "Color", values: ["Red", "Blue"] }],
          variants: [{ option_values: ["Red"], price: "20.00" }],
        },
      ],
      collections: [{ title: "Shades", handle: "shades", product_handles: ["shade-tee"] }],
    });
    const r = await gql(
      app,
      `{ collection(handle: "shades") { products(first: 20) { filters { id values { label count input } } } } }`,
    );
    expect(r.json.errors).toBeUndefined();
    const filters = r.json.data.collection.products.filters as Array<{
      id: string;
      values: Array<{ label: string; count: number; input: string }>;
    }>;
    const colorFacet = filters.find((f) => f.id === "filter.v.option.color")!;
    // Blue is declared on the product but no variant uses it, so it is not offered as a facet.
    expect(colorFacet.values).toEqual([
      { label: "Red", count: 1, input: JSON.stringify({ variantOption: { name: "Color", value: "Red" } }) },
    ]);

    const filtered = await gql(
      app,
      `query ($filters: [ProductFilter!]) {
        collection(handle: "shades") { products(first: 20, filters: $filters) { nodes { handle } } }
      }`,
      { variables: { filters: [{ variantOption: { name: "Color", value: "Blue" } }] } },
    );
    expect(filtered.json.errors).toBeUndefined();
    expect(filtered.json.data.collection.products.nodes).toEqual([]);
  });

  it("returns only one-option neighbors from adjacentVariants, ordered by variant id", async () => {
    const { app } = setup();
    const r = await gql(
      app,
      `query ($options: [SelectedOptionInput!]) {
        product(handle: "acme-heavyweight-hoodie") {
          adjacentVariants(selectedOptions: $options) {
            id
            sku
            selectedOptions { name value }
          }
        }
      }`,
      {
        variables: {
          options: [
            { name: "Color", value: "Obsidian" },
            { name: "Size", value: "S" },
          ],
        },
      },
    );
    expect(r.json.errors).toBeUndefined();
    const adjacent = r.json.data.product.adjacentVariants as Array<{ id: string; sku: string }>;
    // Obsidian/S is excluded, Obsidian/L differs by one size, and Chalk/M differs by two values.
    expect(adjacent.map((v) => v.sku)).toEqual(["ACME-HD-OBS-M", "ACME-HD-OBS-L"]);
    const ids = adjacent.map((v) => Number(v.id.split("/").pop()));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
  });

  it("counts adjacentVariants differences only on the supplied options", async () => {
    const { app } = setup({
      products: [
        {
          title: "Three Axis Tee",
          handle: "three-axis-tee",
          options: [
            { name: "Color", values: ["Red", "Blue"] },
            { name: "Size", values: ["S", "M"] },
            { name: "Finish", values: ["Matte", "Gloss"] },
          ],
          // The Blue variants come first so variant ID order differs from option value order, and
          // Blue/M/Matte is absent so the matrix has a gap.
          variants: [
            { selected_options: { Color: "Blue", Size: "M", Finish: "Gloss" }, sku: "BLUE-M-GLOSS", price: "20.00" },
            { selected_options: { Color: "Blue", Size: "S", Finish: "Matte" }, sku: "BLUE-S-MATTE", price: "20.00" },
            { selected_options: { Color: "Blue", Size: "S", Finish: "Gloss" }, sku: "BLUE-S-GLOSS", price: "20.00" },
            { selected_options: { Color: "Red", Size: "S", Finish: "Matte" }, sku: "RED-S-MATTE", price: "20.00" },
            { selected_options: { Color: "Red", Size: "M", Finish: "Matte" }, sku: "RED-M-MATTE", price: "20.00" },
          ],
        },
      ],
    });
    const r = await gql(
      app,
      `query ($options: [SelectedOptionInput!]) {
        product(handle: "three-axis-tee") {
          adjacentVariants(selectedOptions: $options) {
            id
            sku
          }
        }
      }`,
      { variables: { options: [{ name: "Color", value: "Red" }] } },
    );
    expect(r.json.errors).toBeUndefined();
    const adjacent = r.json.data.product.adjacentVariants as Array<{ id: string; sku: string }>;
    // Only Color is supplied, so every Blue variant is one supplied option away even where Size or
    // Finish also change. The Red variants agree with the selection on Color, so neither the
    // selection itself nor Red/M/Matte is adjacent, and the list follows variant ID order.
    expect(adjacent.map((v) => v.sku)).toEqual(["BLUE-M-GLOSS", "BLUE-S-MATTE", "BLUE-S-GLOSS"]);
    const ids = adjacent.map((v) => Number(v.id.split("/").pop()));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
  });

  it("picks the lowest-position sibling for firstSelectableVariant instead of the first variant", async () => {
    const { app } = setup({
      products: [
        {
          title: "Position Tee",
          handle: "position-tee",
          options: [
            { name: "Color", values: ["Red", "Blue"] },
            { name: "Size", values: ["S", "M"] },
          ],
          // Red/M has the earlier variant position, but S has the lower Size position.
          variants: [
            { selected_options: { Color: "Red", Size: "M" }, sku: "RED-M", price: "20.00" },
            { selected_options: { Color: "Red", Size: "S" }, sku: "RED-S", price: "20.00" },
            { selected_options: { Color: "Blue", Size: "M" }, sku: "BLUE-M", price: "20.00" },
            { selected_options: { Color: "Blue", Size: "S" }, sku: "BLUE-S", price: "20.00" },
          ],
        },
      ],
    });
    const r = await gql(
      app,
      `{ product(handle: "position-tee") {
        options { name optionValues { name firstSelectableVariant { sku selectedOptions { name value } } } }
      } }`,
    );
    expect(r.json.errors).toBeUndefined();
    const options = r.json.data.product.options as Array<{
      name: string;
      optionValues: Array<{ name: string; firstSelectableVariant: { sku: string } }>;
    }>;
    const color = options.find((o) => o.name === "Color")!;
    expect(color.optionValues.find((v) => v.name === "Red")!.firstSelectableVariant.sku).toBe("RED-S");
    expect(color.optionValues.find((v) => v.name === "Blue")!.firstSelectableVariant.sku).toBe("BLUE-S");
  });

  it("warns when a buyer identity country switch makes an applied fixed discount inapplicable", async () => {
    const { app } = setup({
      shop: { name: "Berlin Store", currency: "USD" },
      markets: [
        { handle: "us", name: "United States", countries: ["US"], currency: "USD", languages: ["EN"], primary: true },
        { handle: "de", name: "Germany", countries: ["DE"], currency: "EUR", languages: ["EN"] },
      ],
      products: [
        {
          title: "Euro Tee",
          handle: "euro-tee",
          price: "30.00",
          variants: [{ price: "30.00", price_overrides: { de: { price: "28.50" } } }],
        },
      ],
      discounts: [{ code: "F5", kind: "FIXED_AMOUNT" as const, value: "5.00" }],
    });
    const teeId = await firstVariant(app, "euro-tee");

    const created = await gql(
      app,
      `mutation ($id: ID!) @inContext(country: US) {
        cartCreate(input: { lines: [{ merchandiseId: $id, quantity: 1 }], discountCodes: ["F5"], buyerIdentity: { countryCode: US } }) {
          cart {
            id
            cost { subtotalAmount { amount currencyCode } totalAmount { amount currencyCode } }
            discountCodes { code applicable }
          }
          userErrors { code message }
          warnings { code message }
        }
      }`,
      { variables: { id: teeId } },
    );
    expect(created.json.errors).toBeUndefined();
    const createdPayload = created.json.data.cartCreate;
    expect(createdPayload.userErrors).toEqual([]);
    expect(createdPayload.cart.cost.subtotalAmount).toEqual({ amount: "30.0", currencyCode: "USD" });
    expect(createdPayload.cart.discountCodes).toEqual([{ code: "F5", applicable: true }]);
    expect(createdPayload.warnings).toEqual([]);

    const switched = await gql(
      app,
      `mutation ($cartId: ID!) {
        cartBuyerIdentityUpdate(cartId: $cartId, buyerIdentity: { countryCode: DE }) {
          cart {
            cost { totalAmount { amount currencyCode } }
            discountCodes { code applicable }
            discountAllocations { ... on CartCodeDiscountAllocation { code } }
          }
          userErrors { code message }
          warnings { code message }
        }
      }`,
      { variables: { cartId: createdPayload.cart.id } },
    );
    expect(switched.json.errors).toBeUndefined();
    const payload = switched.json.data.cartBuyerIdentityUpdate;
    expect(payload.userErrors).toEqual([]);
    expect(payload.cart.cost.totalAmount).toEqual({ amount: "28.5", currencyCode: "EUR" });
    expect(payload.cart.discountCodes).toEqual([{ code: "F5", applicable: false }]);
    expect(payload.cart.discountAllocations).toEqual([]);
    // The shop has no USD -> EUR rate, so the fixed 5.00 cart-level discount cannot be converted.
    expect(payload.warnings).toEqual([
      { code: "DISCOUNT_CODE_NOT_HONOURED", message: "Discount code 'F5' is not applicable to this cart." },
    ]);
  });

  it("demotes sold-out products by default in search and predictiveSearch", async () => {
    const { app } = setup({
      products: [
        // Lower id, so catalog order ranks the sold-out product first.
        { title: "Shirt Sold Out", handle: "shirt-sold-out", price: "10.00", inventory_quantity: 0 },
        { title: "Shirt In Stock", handle: "shirt-in-stock", price: "10.00" },
      ],
      pages: [{ title: "Shirt Page", handle: "shirt-page", body: "Shirt care" }],
      blogs: [
        {
          title: "Shirt Blog",
          handle: "shirt-blog",
          articles: [{ title: "Shirt Article", handle: "shirt-article", content: "Shirt guide" }],
        },
      ],
    });

    const searchHandles = async (args: string) => {
      const r = await gql(
        app,
        `{ search(query: "shirt", first: 10, types: [PRODUCT]${args}) {
          nodes { ... on Product { handle } }
        } }`,
      );
      expect(r.json.errors).toBeUndefined();
      return r.json.data.search.nodes.map((n: any) => n.handle);
    };
    expect(await searchHandles("")).toEqual(["shirt-in-stock", "shirt-sold-out"]);
    expect(await searchHandles(", unavailableProducts: LAST")).toEqual(["shirt-in-stock", "shirt-sold-out"]);
    expect(await searchHandles(", unavailableProducts: SHOW")).toEqual(["shirt-sold-out", "shirt-in-stock"]);
    expect(await searchHandles(", unavailableProducts: HIDE")).toEqual(["shirt-in-stock"]);

    const predictiveHandles = async (args: string) => {
      const r = await gql(app, `{ predictiveSearch(query: "shirt", types: [PRODUCT]${args}) { products { handle } } }`);
      expect(r.json.errors).toBeUndefined();
      return r.json.data.predictiveSearch.products.map((p: any) => p.handle);
    };
    expect(await predictiveHandles("")).toEqual(["shirt-in-stock", "shirt-sold-out"]);
    expect(await predictiveHandles(", unavailableProducts: LAST")).toEqual(["shirt-in-stock", "shirt-sold-out"]);
    expect(await predictiveHandles(", unavailableProducts: SHOW")).toEqual(["shirt-sold-out", "shirt-in-stock"]);
    expect(await predictiveHandles(", unavailableProducts: HIDE")).toEqual(["shirt-in-stock"]);

    // LAST holds sold-out products until after every other matching result, including pages and
    // articles, while SHOW keeps the per-kind catalog order.
    const mixed = async (args: string) => {
      const r = await gql(
        app,
        `{ search(query: "shirt", first: 20, types: [PRODUCT, PAGE, ARTICLE]${args}) {
          nodes {
            __typename
            ... on Product { handle }
            ... on Page { handle }
            ... on Article { handle }
          }
        } }`,
      );
      expect(r.json.errors).toBeUndefined();
      return r.json.data.search.nodes.map((n: any) => `${n.__typename}:${n.handle}`);
    };
    expect(await mixed("")).toEqual([
      "Product:shirt-in-stock",
      "Page:shirt-page",
      "Article:shirt-article",
      "Product:shirt-sold-out",
    ]);
    expect(await mixed(", unavailableProducts: SHOW")).toEqual([
      "Product:shirt-sold-out",
      "Product:shirt-in-stock",
      "Page:shirt-page",
      "Article:shirt-article",
    ]);
    expect(await mixed(", unavailableProducts: HIDE")).toEqual([
      "Product:shirt-in-stock",
      "Page:shirt-page",
      "Article:shirt-article",
    ]);
  });

  it("matches product, variant, and taxonomy metafield filters by namespace, key, and value", async () => {
    // Both products share one taxonomy category, so a taxonomy filter can only tell them apart
    // through the standard taxonomy attributes stored on each product.
    const category = {
      id: "gid://shopify/TaxonomyCategory/aa-1-13-13",
      name: "T-Shirts",
      ancestors: [{ id: "gid://shopify/TaxonomyCategory/aa", name: "Apparel & Accessories" }],
    };
    const server = setup({
      products: [
        {
          title: "Red Tee",
          handle: "red-tee",
          price: "20.00",
          category,
          metafields: [
            { namespace: "custom", key: "color", value: "red" },
            { namespace: "shopify", key: "color-pattern", value: "red" },
          ],
        },
        {
          title: "Blue Tee",
          handle: "blue-tee",
          price: "20.00",
          category,
          metafields: [
            { namespace: "custom", key: "color", value: "blue" },
            { namespace: "shopify", key: "color-pattern", value: "blue" },
          ],
        },
      ],
    });
    const ss = getShopifyStore(server.store);
    for (const handle of ["red-tee", "blue-tee"]) {
      const product = ss.products.findOneBy("handle", handle)!;
      const value = handle === "red-tee" ? "red" : "blue";
      for (const variant of ss.variants.findBy("product_id", product.id)) {
        setMetafield(server.store, {
          owner_gid: formatGid("ProductVariant", variant.id),
          owner_type: "PRODUCTVARIANT",
          namespace: "custom",
          key: "color",
          type: "single_line_text_field",
          value,
        });
      }
    }

    const filterHandles = async (filter: Record<string, unknown>) => {
      const r = await gql(
        server.app,
        `query ($filters: [ProductFilter!]) {
          search(query: "", first: 10, types: [PRODUCT], productFilters: $filters) {
            nodes { ... on Product { handle } }
          }
        }`,
        { variables: { filters: [filter] } },
      );
      expect(r.json.errors).toBeUndefined();
      return r.json.data.search.nodes.map((n: any) => n.handle);
    };

    const blue = { namespace: "custom", key: "color", value: "blue" };
    expect(await filterHandles({ productMetafield: blue })).toEqual(["blue-tee"]);
    expect(await filterHandles({ variantMetafield: blue })).toEqual(["blue-tee"]);
    const taxonomyBlue = { namespace: "shopify", key: "color-pattern", value: "blue" };
    expect(await filterHandles({ taxonomyMetafield: taxonomyBlue })).toEqual(["blue-tee"]);
    // Same category, different taxonomy attribute value.
    expect(await filterHandles({ taxonomyMetafield: { ...taxonomyBlue, value: "red" } })).toEqual(["red-tee"]);
    // A value no owner carries matches nothing instead of falling through to true.
    expect(await filterHandles({ productMetafield: { ...blue, value: "green" } })).toEqual([]);
    expect(await filterHandles({ variantMetafield: { ...blue, value: "green" } })).toEqual([]);
    expect(await filterHandles({ taxonomyMetafield: { ...taxonomyBlue, value: "green" } })).toEqual([]);
  });

  it("resolves sitemap metaobject entries as SitemapResourceMetaobject", async () => {
    const { app } = setup({
      products: [{ title: "Sitemap Tee", handle: "sitemap-tee", price: "20.00" }],
      metaobject_definitions: [
        // Renderable defaults on, so seeds that predate the capability keep publishing entries.
        { type: "faq", name: "FAQ", field_keys: ["question"], online_store_url_handle: "faqs" },
        // Definitions can still opt out of the sitemap explicitly.
        { type: "internal", name: "Internal", field_keys: ["note"], renderable: false },
      ],
      metaobjects: [
        { type: "faq", handle: "shipping-faq", fields: { question: "How fast do you ship?" } },
        { type: "faq", handle: "returns-faq", fields: { question: "How do returns work?" } },
        { type: "internal", handle: "internal-note", fields: { note: "private" } },
        // No definition is seeded for this type, so it relies on the implicit definition.
        { type: "press", handle: "press-release", fields: { title: "Launch" } },
      ],
    });

    const r = await gql(
      app,
      `{ sitemap(type: METAOBJECT) {
        pagesCount { count }
        resources(page: 1) {
          items {
            __typename
            handle
            updatedAt
            ... on SitemapResourceMetaobject { type onlineStoreUrlHandle }
          }
        }
      } }`,
    );
    expect(r.json.errors).toBeUndefined();
    const items = r.json.data.sitemap.resources.items as Array<Record<string, unknown>>;
    expect(items.map((item) => item.handle)).toEqual(["shipping-faq", "returns-faq", "press-release"]);

    const faqItems = items.filter((item) => item.type === "faq");
    expect(faqItems).toHaveLength(2);
    for (const item of faqItems) {
      expect(item).toMatchObject({
        __typename: "SitemapResourceMetaobject",
        // The definition's Online Store urlHandle, not the entry's own handle.
        onlineStoreUrlHandle: "faqs",
      });
      expect(item.onlineStoreUrlHandle).not.toBe(item.handle);
    }

    // A metaobject seeded without an explicit definition still resolves with a null url handle.
    const autoDefined = items.find((item) => item.handle === "press-release")!;
    expect(autoDefined).toMatchObject({
      __typename: "SitemapResourceMetaobject",
      type: "press",
      onlineStoreUrlHandle: null,
    });

    // Explicitly non-renderable definitions stay out of the sitemap.
    expect(items.some((item) => item.handle === "internal-note")).toBe(false);

    const products = await gql(
      app,
      `{ sitemap(type: PRODUCT) {
        resources(page: 1) {
          items { __typename handle ... on SitemapResourceMetaobject { type } }
        }
      } }`,
    );
    expect(products.json.errors).toBeUndefined();
    const productItems = products.json.data.sitemap.resources.items as Array<Record<string, unknown>>;
    expect(productItems).toHaveLength(1);
    expect(productItems[0]).toMatchObject({ __typename: "SitemapResource", handle: "sitemap-tee" });
    expect(productItems[0]!.type).toBeUndefined();
  });

  it("applies the metafield field-level access check to metafield filters", async () => {
    const { app } = setup({
      strict_tokens: true,
      products: [
        {
          title: "Gated Tee",
          handle: "gated-tee",
          price: "20.00",
          metafields: [{ namespace: "custom", key: "color", value: "blue" }],
        },
      ],
      collections: [{ title: "Gated", handle: "gated", product_handles: ["gated-tee"] }],
      storefront_tokens: [{ token: "tok_public", kind: "sf_public" }],
    });
    const withToken = { headers: { "X-Shopify-Storefront-Access-Token": "tok_public" } };
    const filters = [{ productMetafield: { namespace: "custom", key: "color", value: "blue" } }];
    const searchQuery = `query ($filters: [ProductFilter!]) {
      search(query: "", first: 10, types: [PRODUCT], productFilters: $filters) {
        nodes { ... on Product { handle } }
      }
    }`;

    // Tokenless requests cannot read Product.metafields, so a metafield filter must not reveal
    // whether the value exists by returning the product.
    const tokenless = await gql(app, searchQuery, { variables: { filters } });
    expect(tokenless.json.errors).toBeUndefined();
    expect(tokenless.json.data.search.nodes).toEqual([]);

    const allowed = await gql(app, searchQuery, { variables: { filters }, ...withToken });
    expect(allowed.json.errors).toBeUndefined();
    expect(allowed.json.data.search.nodes.map((n: any) => n.handle)).toEqual(["gated-tee"]);

    // The direct read is denied for the same tokenless request, matching the filter decision.
    const direct = await gql(
      app,
      `{ product(handle: "gated-tee") { metafield(namespace: "custom", key: "color") { value } } }`,
    );
    expect(direct.json.data.product.metafield).toBeNull();
    expect(direct.json.errors[0].extensions.code).toBe("ACCESS_DENIED");

    // Tokenless search still works without metafield filters.
    const plain = await gql(
      app,
      `{ search(query: "", first: 10, types: [PRODUCT]) { nodes { ... on Product { handle } } } }`,
    );
    expect(plain.json.errors).toBeUndefined();
    expect(plain.json.data.search.nodes.map((n: any) => n.handle)).toEqual(["gated-tee"]);

    // Collection product filters follow the same access decision.
    const collectionQuery = `query ($filters: [ProductFilter!]) {
      collection(handle: "gated") { products(first: 10, filters: $filters) { nodes { handle } } }
    }`;
    const collectionTokenless = await gql(app, collectionQuery, { variables: { filters } });
    expect(collectionTokenless.json.errors).toBeUndefined();
    expect(collectionTokenless.json.data.collection.products.nodes).toEqual([]);
    const collectionAllowed = await gql(app, collectionQuery, { variables: { filters }, ...withToken });
    expect(collectionAllowed.json.errors).toBeUndefined();
    expect(collectionAllowed.json.data.collection.products.nodes.map((n: any) => n.handle)).toEqual(["gated-tee"]);
  });

  it("hides future-dated articles on every storefront article surface", async () => {
    const server = setup({
      products: [
        {
          title: "Future Tee",
          handle: "future-tee",
          price: "10.00",
          published_at: "2099-01-01T00:00:00.000Z",
        },
        {
          title: "Offset Future Tee",
          handle: "offset-future-tee",
          price: "10.00",
          published_at: "2026-06-15T11:30:00-02:00",
        },
        {
          title: "Offset Past Tee",
          handle: "offset-past-tee",
          price: "10.00",
          published_at: "2026-06-15T13:30:00+02:00",
        },
      ],
      collections: [
        {
          title: "Offset Future Collection",
          handle: "offset-future-collection",
          published_at: "2026-06-15T11:30:00-02:00",
        },
        {
          title: "Offset Past Collection",
          handle: "offset-past-collection",
          published_at: "2026-06-15T13:30:00+02:00",
        },
      ],
      blogs: [
        {
          handle: "review-journal",
          title: "Review Journal",
          articles: [
            {
              handle: "past-post",
              title: "Past Post",
              content: "Past post body",
              published_at: "2020-01-01T00:00:00.000Z",
            },
            {
              handle: "future-post",
              title: "Future Post",
              content: "Future post body",
              published_at: "2099-01-01T00:00:00.000Z",
            },
            {
              handle: "offset-future-post",
              title: "Offset Future Post",
              content: "Offset future post body",
              published_at: "2026-06-15T11:30:00-02:00",
            },
            {
              handle: "offset-past-post",
              title: "Offset Past Post",
              content: "Offset past post body",
              published_at: "2026-06-15T13:30:00+02:00",
            },
            {
              handle: "invalid-date-post",
              title: "Invalid Date Post",
              content: "Invalid date post body",
              published_at: "not-a-date",
            },
            {
              handle: "empty-date-post",
              title: "Empty Date Post",
              content: "Empty date post body",
              published_at: "",
            },
          ],
        },
      ],
    });
    // Pin the store clock to 12:00Z so the `-02:00` instant (13:30Z) is future and the `+02:00`
    // instant (11:30Z) is past regardless of the machine clock.
    setClockOffsetMs(server.store, Date.parse("2026-06-15T12:00:00.000Z") - Date.now());

    const { app } = server;
    const ss = getShopifyStore(server.store);
    const gidOf = (handle: string) => formatGid("Article", ss.articles.findOneBy("handle", handle)!.id);
    const hidden = ["future-post", "offset-future-post", "invalid-date-post", "empty-date-post"];
    const visible = ["past-post", "offset-past-post"];

    // Products and collections resolve publication dates with the same timezone-aware comparison.
    const products = await gql(
      app,
      `{
        future: product(handle: "future-tee") { handle }
        offsetFuture: product(handle: "offset-future-tee") { handle }
        offsetPast: product(handle: "offset-past-tee") { handle }
      }`,
    );
    expect(products.json.errors).toBeUndefined();
    expect(products.json.data.future).toBeNull();
    expect(products.json.data.offsetFuture).toBeNull();
    expect(products.json.data.offsetPast).toEqual({ handle: "offset-past-tee" });

    const collections = await gql(app, `{ collections(first: 20) { nodes { handle } } }`);
    expect(collections.json.errors).toBeUndefined();
    const collectionHandles = collections.json.data.collections.nodes.map((n: any) => n.handle);
    expect(collectionHandles).toContain("offset-past-collection");
    expect(collectionHandles).not.toContain("offset-future-collection");

    const rootArticles = await gql(app, `{ articles(first: 10) { nodes { handle } } }`);
    expect(rootArticles.json.errors).toBeUndefined();
    const rootHandles = rootArticles.json.data.articles.nodes.map((n: any) => n.handle);
    for (const handle of visible) expect(rootHandles).toContain(handle);
    for (const handle of hidden) expect(rootHandles).not.toContain(handle);

    const blog = await gql(
      app,
      `{
        blog(handle: "review-journal") {
          articles(first: 10) { nodes { handle } }
          past: articleByHandle(handle: "past-post") { handle }
          offsetPast: articleByHandle(handle: "offset-past-post") { handle }
          future: articleByHandle(handle: "future-post") { handle }
          offsetFuture: articleByHandle(handle: "offset-future-post") { handle }
          invalid: articleByHandle(handle: "invalid-date-post") { handle }
          empty: articleByHandle(handle: "empty-date-post") { handle }
        }
      }`,
    );
    expect(blog.json.errors).toBeUndefined();
    expect(blog.json.data.blog.articles.nodes.map((n: any) => n.handle)).toEqual(visible);
    expect(blog.json.data.blog.past).toEqual({ handle: "past-post" });
    expect(blog.json.data.blog.offsetPast).toEqual({ handle: "offset-past-post" });
    expect(blog.json.data.blog.future).toBeNull();
    expect(blog.json.data.blog.offsetFuture).toBeNull();
    expect(blog.json.data.blog.invalid).toBeNull();
    expect(blog.json.data.blog.empty).toBeNull();

    for (const handle of hidden) {
      const byId = await gql(app, `query ($id: ID!) { article(id: $id) { handle } }`, {
        variables: { id: gidOf(handle) },
      });
      expect(byId.json.errors).toBeUndefined();
      expect(byId.json.data.article).toBeNull();
    }

    const byNode = await gql(app, `query ($id: ID!) { node(id: $id) { ... on Article { handle } } }`, {
      variables: { id: gidOf("invalid-date-post") },
    });
    expect(byNode.json.errors).toBeUndefined();
    expect(byNode.json.data.node).toBeNull();

    const search = await gql(
      app,
      `{ search(query: "post", first: 10, types: [ARTICLE]) { nodes { ... on Article { handle } } } }`,
    );
    expect(search.json.errors).toBeUndefined();
    expect(search.json.data.search.nodes.map((n: any) => n.handle)).toEqual(visible);

    const predictive = await gql(app, `{ predictiveSearch(query: "post", limit: 10) { articles { handle } } }`);
    expect(predictive.json.errors).toBeUndefined();
    expect(predictive.json.data.predictiveSearch.articles.map((a: any) => a.handle)).toEqual(visible);

    const sitemap = await gql(app, `{ sitemap(type: ARTICLE) { resources(page: 1) { items { handle } } } }`);
    expect(sitemap.json.errors).toBeUndefined();
    const sitemapHandles = sitemap.json.data.sitemap.resources.items.map((i: any) => i.handle);
    for (const handle of visible) expect(sitemapHandles).toContain(handle);
    for (const handle of hidden) expect(sitemapHandles).not.toContain(handle);
  });

  it("returns no product options for options(first: 0)", async () => {
    const { app } = setup();
    const names = (json: Record<string, any>) => json.data.product.options.map((o: any) => o.name);

    const none = await gql(app, `{ product(handle: "acme-heavyweight-hoodie") { options(first: 0) { name } } }`);
    expect(none.json.errors).toBeUndefined();
    expect(none.json.data.product.options).toEqual([]);

    const one = await gql(app, `{ product(handle: "acme-heavyweight-hoodie") { options(first: 1) { name } } }`);
    expect(one.json.errors).toBeUndefined();
    expect(names(one.json)).toEqual(["Color"]);

    const all = await gql(app, `{ product(handle: "acme-heavyweight-hoodie") { options { name } } }`);
    expect(all.json.errors).toBeUndefined();
    expect(names(all.json)).toEqual(["Color", "Size"]);
  });

  it("returns empty predictive search lists for a zero or negative limit", async () => {
    const { app } = setup();
    const emptyResult = { products: [], collections: [], pages: [], articles: [], queries: [] };

    const zero = await gql(
      app,
      `{ predictiveSearch(query: "hoodie", limit: 0) {
        products { handle }
        collections { handle }
        pages { handle }
        articles { handle }
        queries { text }
      } }`,
    );
    expect(zero.json.errors).toBeUndefined();
    expect(zero.json.data.predictiveSearch).toEqual(emptyResult);

    const negative = await gql(
      app,
      `{ predictiveSearch(query: "hoodie", limit: -5) { products { handle } queries { text } } }`,
    );
    expect(negative.json.errors).toBeUndefined();
    expect(negative.json.data.predictiveSearch).toEqual({ products: [], queries: [] });

    const fallback = await gql(app, `{ predictiveSearch(query: "hoodie") { products { handle } queries { text } } }`);
    expect(fallback.json.errors).toBeUndefined();
    expect(fallback.json.data.predictiveSearch.products.length).toBeGreaterThan(0);
  });

  it("resolves now in created_at and updated_at product filters", async () => {
    const { app } = setup({
      products: [
        {
          title: "Past Tee",
          handle: "past-tee",
          price: "10.00",
          created_at: "2025-01-01T00:00:00.000Z",
          updated_at: "2025-01-01T00:00:00.000Z",
        },
        {
          title: "Future Tee",
          handle: "future-tee",
          price: "10.00",
          created_at: "2099-01-01T00:00:00.000Z",
          updated_at: "2025-02-01T00:00:00.000Z",
          published_at: "2020-01-01T00:00:00.000Z",
        },
        {
          title: "Stale Tee",
          handle: "stale-tee",
          price: "10.00",
          created_at: "2025-03-01T00:00:00.000Z",
          updated_at: "2099-01-01T00:00:00.000Z",
        },
      ],
    });

    const handles = async (query: string) => {
      const r = await gql(app, `query ($q: String!) { products(first: 10, query: $q) { nodes { handle } } }`, {
        variables: { q: query },
      });
      expect(r.json.errors).toBeUndefined();
      return r.json.data.products.nodes.map((n: any) => n.handle);
    };

    expect(await handles("created_at:<now")).toEqual(["past-tee", "stale-tee"]);
    expect(await handles("created_at:<=now")).toEqual(["past-tee", "stale-tee"]);
    expect(await handles("created_at:>now")).toEqual(["future-tee"]);
    expect(await handles("updated_at:<NOW")).toEqual(["past-tee", "future-tee"]);
    expect(await handles("updated_at:>=now")).toEqual(["stale-tee"]);
  });

  it("applies predictiveSearch limitScope across all result types", async () => {
    const { app } = setup({
      products: [
        { title: "Mug One", handle: "mug-one" },
        { title: "Mug Two", handle: "mug-two" },
      ],
      collections: [
        { title: "Mug Collection One", handle: "mug-collection-one" },
        { title: "Mug Collection Two", handle: "mug-collection-two" },
      ],
      pages: [
        { title: "Mug Page One", handle: "mug-page-one", body: "one" },
        { title: "Mug Page Two", handle: "mug-page-two", body: "two" },
      ],
      blogs: [
        {
          title: "Mug Blog",
          handle: "mug-blog",
          articles: [
            { title: "Mug Article One", handle: "mug-article-one" },
            { title: "Mug Article Two", handle: "mug-article-two" },
          ],
        },
      ],
    });

    const collect = async (args: string) => {
      const r = await gql(
        app,
        `{ predictiveSearch(query: "mug"${args}) {
          products { handle }
          collections { handle }
          pages { handle }
          articles { handle }
          queries { text }
        } }`,
      );
      expect(r.json.errors).toBeUndefined();
      const result = r.json.data.predictiveSearch;
      const total =
        result.products.length +
        result.collections.length +
        result.pages.length +
        result.articles.length +
        result.queries.length;
      return {
        products: result.products.map((p: any) => p.handle),
        collections: result.collections.map((c: any) => c.handle),
        pages: result.pages.map((p: any) => p.handle),
        articles: result.articles.map((a: any) => a.handle),
        queries: result.queries.map((q: any) => q.text),
        total,
      };
    };

    const allScoped = await collect(", limit: 2, limitScope: ALL");
    expect(allScoped.total).toBe(2);
    expect(allScoped.products).toEqual(["mug-one"]);
    expect(allScoped.collections).toEqual(["mug-collection-one"]);
    expect(allScoped.pages).toEqual([]);
    expect(allScoped.articles).toEqual([]);
    expect(allScoped.queries).toEqual([]);

    // Omitting limitScope uses the documented ALL default, which also covers query suggestions.
    expect((await collect(", limit: 2")).total).toBe(2);

    // ALL never exceeds the limit for larger result sets either.
    expect((await collect(", limit: 3, limitScope: ALL")).total).toBe(3);

    const each = await collect(", limit: 2, limitScope: EACH");
    expect(each.products).toEqual(["mug-one", "mug-two"]);
    expect(each.collections).toEqual(["mug-collection-one", "mug-collection-two"]);
    expect(each.pages).toEqual(["mug-page-one", "mug-page-two"]);
    expect(each.articles).toEqual(["mug-article-one", "mug-article-two"]);
    expect(each.queries).toEqual(["mug one", "mug two"]);
  });

  it("applies predictiveSearch searchableFields to collections, pages, and articles only", async () => {
    const { app } = setup({
      products: [{ title: "Powder Jacket", handle: "powder-jacket", price: "10.00", description: "snow conditions" }],
      collections: [
        { title: "Winter Gear", handle: "winter-gear", description: "snow ready" },
        { title: "Snow Shop", handle: "snow-shop" },
      ],
      pages: [
        { title: "Snow Report", handle: "snow-report", body: "fresh powder" },
        { title: "Boarding Guide", handle: "boarding-guide", body: "snow conditions" },
      ],
      blogs: [
        {
          title: "Weather Blog",
          handle: "weather-blog",
          articles: [
            { title: "Powder Day", handle: "powder-day", content: "snow forecast" },
            { title: "Snow Week", handle: "snow-week", content: "sunny" },
          ],
        },
      ],
    });

    const hits = async (args: string) => {
      const r = await gql(
        app,
        `{ predictiveSearch(query: "snow"${args}) {
          products { handle }
          collections { handle }
          pages { handle }
          articles { handle }
        } }`,
      );
      expect(r.json.errors).toBeUndefined();
      const result = r.json.data.predictiveSearch;
      return {
        products: result.products.map((p: any) => p.handle),
        collections: result.collections.map((c: any) => c.handle),
        pages: result.pages.map((p: any) => p.handle),
        articles: result.articles.map((a: any) => a.handle),
      };
    };

    // Products always search every product field, so the body match still counts. The other types
    // default to title-only matching, so body-only pages, articles, and collections stay out.
    expect(await hits("")).toEqual({
      products: ["powder-jacket"],
      collections: ["snow-shop"],
      pages: ["snow-report"],
      articles: ["snow-week"],
    });
    expect(await hits(", searchableFields: [TITLE]")).toEqual({
      products: ["powder-jacket"],
      collections: ["snow-shop"],
      pages: ["snow-report"],
      articles: ["snow-week"],
    });
    expect(await hits(", searchableFields: [BODY]")).toEqual({
      products: ["powder-jacket"],
      collections: ["winter-gear"],
      pages: ["boarding-guide"],
      articles: ["powder-day"],
    });
  });

  it("applies search prefix rules to page and article results", async () => {
    const { app } = setup({
      pages: [
        { title: "Snow Day", handle: "snow-day", body: "powder" },
        { title: "Snowboarding Guide", handle: "snowboarding-guide", body: "resort" },
      ],
      blogs: [
        {
          title: "Board Blog",
          handle: "board-blog",
          articles: [
            { title: "Snowboarding Basics", handle: "snowboarding-basics", content: "resort" },
            { title: "Snow Report", handle: "snow-report-article", content: "powder" },
          ],
        },
      ],
    });

    const nodes = async (args: string) => {
      const r = await gql(
        app,
        `{ search(query: "snow", first: 10${args}, types: [PAGE, ARTICLE]) {
          nodes { __typename ... on Page { handle } ... on Article { handle } }
        } }`,
      );
      expect(r.json.errors).toBeUndefined();
      return r.json.data.search.nodes.map((n: any) => `${n.__typename}:${n.handle}`);
    };

    expect(await nodes(", prefix: NONE")).toEqual(["Page:snow-day", "Article:snow-report-article"]);
    // NONE is the default, so partial words never match.
    expect(await nodes("")).toEqual(["Page:snow-day", "Article:snow-report-article"]);
    expect(await nodes(", prefix: LAST")).toEqual([
      "Page:snow-day",
      "Page:snowboarding-guide",
      "Article:snowboarding-basics",
      "Article:snow-report-article",
    ]);
  });

  it("orders timestamp sorts by instant across offset RFC 3339 values", async () => {
    const earlier = "2025-06-15T13:30:00+02:00";
    const later = "2025-06-15T12:00:00.000Z";
    const { app } = setup({
      products: [
        {
          title: "Offset Tee",
          handle: "offset-tee",
          price: "10.00",
          created_at: earlier,
          updated_at: earlier,
          published_at: "2020-01-01T00:00:00.000Z",
        },
        {
          title: "Utc Tee",
          handle: "utc-tee",
          price: "10.00",
          created_at: later,
          updated_at: later,
          published_at: "2020-01-01T00:00:00.000Z",
        },
      ],
      collections: [
        { title: "Offset Mixed", handle: "offset-mixed", updated_at: later },
        { title: "Utc Mixed", handle: "utc-mixed", updated_at: earlier },
      ],
      pages: [
        { title: "Offset Page", handle: "offset-page", body: "a", updated_at: later },
        { title: "Utc Page", handle: "utc-page", body: "b", updated_at: earlier },
      ],
      blogs: [
        {
          title: "Offset Blog",
          handle: "offset-blog",
          articles: [
            { title: "Offset Post", handle: "offset-post", published_at: later },
            { title: "Utc Post", handle: "utc-post", published_at: earlier },
          ],
        },
      ],
      metaobjects: [
        { type: "banner", handle: "offset-banner", fields: { title: "A" }, updated_at: later },
        { type: "banner", handle: "utc-banner", fields: { title: "B" }, updated_at: earlier },
      ],
    });

    const r = await gql(
      app,
      `{
        products(first: 5, sortKey: CREATED_AT) { nodes { handle } }
        collections(first: 5, sortKey: UPDATED_AT) { nodes { handle } }
        pages(first: 5, sortKey: UPDATED_AT) { nodes { handle } }
        articles(first: 5, sortKey: PUBLISHED_AT) { nodes { handle } }
        metaobjects(type: "banner", first: 5, sortKey: "updated_at") { nodes { handle } }
      }`,
    );
    expect(r.json.errors).toBeUndefined();
    const handles = (path: string[]) => path.reduce((acc: any, key: string) => acc[key], r.json.data);
    expect(handles(["products", "nodes"]).map((n: any) => n.handle)).toEqual(["offset-tee", "utc-tee"]);
    expect(handles(["collections", "nodes"]).map((n: any) => n.handle)).toEqual(["utc-mixed", "offset-mixed"]);
    expect(handles(["pages", "nodes"]).map((n: any) => n.handle)).toEqual(["utc-page", "offset-page"]);
    expect(handles(["articles", "nodes"]).map((n: any) => n.handle)).toEqual(["utc-post", "offset-post"]);
    expect(handles(["metaobjects", "nodes"]).map((n: any) => n.handle)).toEqual(["utc-banner", "offset-banner"]);
  });

  it("resumes title- and price-sorted pages after the cursor item leaves the result set", async () => {
    const seedPagedStore = () =>
      setup({
        products: [
          { title: "Delta Tee", handle: "delta-tee", price: "20.00" },
          { title: "Alpha Tee", handle: "alpha-tee", price: "30.00" },
          { title: "Charlie Tee", handle: "charlie-tee", price: "40.00" },
          { title: "Bravo Tee", handle: "bravo-tee", price: "10.00" },
        ],
        collections: [
          {
            title: "Sorted",
            handle: "sorted",
            product_handles: ["delta-tee", "alpha-tee", "charlie-tee", "bravo-tee"],
          },
        ],
      });

    // TITLE order (alpha, bravo, charlie, delta) differs from id order, so a key fallback resumes wrong.
    const titleServer = seedPagedStore();
    const titlePage1 = await gql(
      titleServer.app,
      `{ products(first: 2, sortKey: TITLE) { nodes { handle } pageInfo { endCursor } } }`,
    );
    expect(titlePage1.json.errors).toBeUndefined();
    expect(titlePage1.json.data.products.nodes.map((n: any) => n.handle)).toEqual(["alpha-tee", "bravo-tee"]);
    const titleCursor = titlePage1.json.data.products.pageInfo.endCursor;
    const titleStore = getShopifyStore(titleServer.store);
    titleStore.products.delete(titleStore.products.findOneBy("handle", "bravo-tee")!.id);
    const titlePage2 = await gql(
      titleServer.app,
      `query ($after: String) { products(first: 2, sortKey: TITLE, after: $after) { nodes { handle } } }`,
      { variables: { after: titleCursor } },
    );
    expect(titlePage2.json.errors).toBeUndefined();
    expect(titlePage2.json.data.products.nodes.map((n: any) => n.handle)).toEqual(["charlie-tee", "delta-tee"]);

    // PRICE order (bravo, delta, alpha, charlie) also disagrees with id order.
    const priceServer = seedPagedStore();
    const pricePage1 = await gql(
      priceServer.app,
      `{ products(first: 2, sortKey: PRICE) { nodes { handle } pageInfo { endCursor } } }`,
    );
    expect(pricePage1.json.data.products.nodes.map((n: any) => n.handle)).toEqual(["bravo-tee", "delta-tee"]);
    const priceCursor = pricePage1.json.data.products.pageInfo.endCursor;
    const priceStore = getShopifyStore(priceServer.store);
    priceStore.products.delete(priceStore.products.findOneBy("handle", "delta-tee")!.id);
    const pricePage2 = await gql(
      priceServer.app,
      `query ($after: String) { products(first: 2, sortKey: PRICE, after: $after) { nodes { handle } } }`,
      { variables: { after: priceCursor } },
    );
    expect(pricePage2.json.errors).toBeUndefined();
    expect(pricePage2.json.data.products.nodes.map((n: any) => n.handle)).toEqual(["alpha-tee", "charlie-tee"]);

    const collectionServer = seedPagedStore();
    const collectionPage1 = await gql(
      collectionServer.app,
      `{ collection(handle: "sorted") { products(first: 2, sortKey: PRICE) {
        nodes { handle }
        pageInfo { endCursor }
      } } }`,
    );
    expect(collectionPage1.json.data.collection.products.nodes.map((n: any) => n.handle)).toEqual([
      "bravo-tee",
      "delta-tee",
    ]);
    const collectionCursor = collectionPage1.json.data.collection.products.pageInfo.endCursor;
    const collectionStore = getShopifyStore(collectionServer.store);
    collectionStore.products.delete(collectionStore.products.findOneBy("handle", "delta-tee")!.id);
    const collectionPage2 = await gql(
      collectionServer.app,
      `query ($after: String) { collection(handle: "sorted") { products(first: 2, sortKey: PRICE, after: $after) {
        nodes { handle }
      } } }`,
      { variables: { after: collectionCursor } },
    );
    expect(collectionPage2.json.errors).toBeUndefined();
    expect(collectionPage2.json.data.collection.products.nodes.map((n: any) => n.handle)).toEqual([
      "alpha-tee",
      "charlie-tee",
    ]);

    // Manual collections page by persisted join position, so removing a product before the cursor
    // does not shift the products that follow it.
    const manualServer = setup({
      products: [
        { title: "Delta Tee", handle: "delta-tee", price: "10.00" },
        { title: "Alpha Tee", handle: "alpha-tee", price: "10.00" },
        { title: "Charlie Tee", handle: "charlie-tee", price: "10.00" },
        { title: "Bravo Tee", handle: "bravo-tee", price: "10.00" },
      ],
      collections: [
        {
          title: "Manual",
          handle: "manual",
          product_handles: ["bravo-tee", "charlie-tee", "alpha-tee", "delta-tee"],
        },
      ],
    });
    const manualPage1 = await gql(
      manualServer.app,
      `{ collection(handle: "manual") { products(first: 3) {
        nodes { handle }
        pageInfo { endCursor }
      } } }`,
    );
    expect(manualPage1.json.errors).toBeUndefined();
    expect(manualPage1.json.data.collection.products.nodes.map((n: any) => n.handle)).toEqual([
      "bravo-tee",
      "charlie-tee",
      "alpha-tee",
    ]);
    const manualCursor = manualPage1.json.data.collection.products.pageInfo.endCursor;
    const manualStore = getShopifyStore(manualServer.store);
    manualStore.products.delete(manualStore.products.findOneBy("handle", "charlie-tee")!.id);
    const manualPage2 = await gql(
      manualServer.app,
      `query ($after: String) { collection(handle: "manual") { products(first: 3, after: $after) {
        nodes { handle }
      } } }`,
      { variables: { after: manualCursor } },
    );
    expect(manualPage2.json.errors).toBeUndefined();
    expect(manualPage2.json.data.collection.products.nodes.map((n: any) => n.handle)).toEqual(["delta-tee"]);
  });

  it("resumes search pagination after the last item of a page sells out", async () => {
    const server = setup({
      products: [
        { title: "Delta Tee", handle: "delta-tee", price: "20.00" },
        { title: "Alpha Tee", handle: "alpha-tee", price: "30.00" },
        { title: "Charlie Tee", handle: "charlie-tee", price: "40.00" },
        { title: "Bravo Tee", handle: "bravo-tee", price: "10.00" },
      ],
    });
    const ss = getShopifyStore(server.store);
    const sellOut = (handle: string) => {
      const product = ss.products.findOneBy("handle", handle)!;
      for (const variant of ss.variants.findBy("product_id", product.id)) {
        for (const level of ss.inventoryLevels.findBy("inventory_item_id", variant.inventory_item_id)) {
          ss.inventoryLevels.update(level.id, { available: 0 });
        }
      }
    };

    const page1 = await gql(
      server.app,
      `{ search(query: "", first: 2, types: [PRODUCT], sortKey: PRICE) {
        nodes { ... on Product { handle } }
        pageInfo { endCursor }
      } }`,
    );
    expect(page1.json.errors).toBeUndefined();
    expect(page1.json.data.search.nodes.map((n: any) => n.handle)).toEqual(["bravo-tee", "delta-tee"]);
    const cursor = page1.json.data.search.pageInfo.endCursor;

    // Selling out the cursor product demotes it to the end, so page 2 must continue at the next price.
    sellOut("delta-tee");
    const page2 = await gql(
      server.app,
      `query ($after: String) { search(query: "", first: 2, types: [PRODUCT], sortKey: PRICE, after: $after) {
        nodes { ... on Product { handle } }
      } }`,
      { variables: { after: cursor } },
    );
    expect(page2.json.errors).toBeUndefined();
    expect(page2.json.data.search.nodes.map((n: any) => n.handle)).toEqual(["alpha-tee", "charlie-tee"]);

    const page3 = await gql(
      server.app,
      `query ($after: String) { search(query: "", first: 2, types: [PRODUCT], sortKey: PRICE, after: $after) {
        nodes { ... on Product { handle } }
      } }`,
      {
        variables: {
          after: (
            await gql(
              server.app,
              `{ search(query: "", first: 3, types: [PRODUCT], sortKey: PRICE) { pageInfo { endCursor } } }`,
            )
          ).json.data.search.pageInfo.endCursor,
        },
      },
    );
    expect(page3.json.errors).toBeUndefined();
    expect(page3.json.data.search.nodes.map((n: any) => n.handle)).toEqual(["delta-tee"]);
  });

  it("rejects cart mutations that exceed 250 input lines without mutating the cart", async () => {
    const { app } = setup({
      products: [{ title: "Batch Tee", handle: "batch-tee", price: "10.00", inventory_quantity: 1000 }],
    });
    const variantId = await firstVariant(app, "batch-tee");
    const overLimit = Array.from({ length: 251 }, () => ({ merchandiseId: variantId, quantity: 1 }));

    const created = await gql(
      app,
      `mutation ($lines: [CartLineInput!]!) {
        cartCreate(input: { lines: $lines }) {
          cart { id }
          userErrors { code message }
        }
      }`,
      { variables: { lines: overLimit } },
    );
    expect(created.json.data).toBeUndefined();
    expect(created.json.errors[0].extensions.code).toBe("MAX_COMPLEXITY_EXCEEDED");
    expect(created.json.errors[0].message).toContain("251");

    const seeded = await gql(
      app,
      `mutation ($id: ID!) {
        cartCreate(input: { lines: [{ merchandiseId: $id, quantity: 1 }] }) {
          cart { id lines(first: 10) { nodes { quantity } } }
          userErrors { code message }
        }
      }`,
      { variables: { id: variantId } },
    );
    expect(seeded.json.data.cartCreate.userErrors).toEqual([]);
    const cartId = seeded.json.data.cartCreate.cart.id as string;

    const added = await gql(
      app,
      `mutation ($cartId: ID!, $lines: [CartLineInput!]!) {
        cartLinesAdd(cartId: $cartId, lines: $lines) {
          cart { lines(first: 10) { nodes { quantity } } }
          userErrors { code message }
        }
      }`,
      { variables: { cartId, lines: overLimit } },
    );
    expect(added.json.data).toBeUndefined();
    expect(added.json.errors[0].extensions.code).toBe("MAX_COMPLEXITY_EXCEEDED");

    const reread = await gql(app, `query ($id: ID!) { cart(id: $id) { lines(first: 10) { nodes { quantity } } } }`, {
      variables: { id: cartId },
    });
    expect(reread.json.data.cart.lines.nodes.map((n: any) => n.quantity)).toEqual([1]);
  });

  it("merges repeated cart lines by variant, canonical attributes, and selling plan while preserving order", async () => {
    const { app } = setup({
      products: [{ title: "Merge Tee", handle: "merge-tee", price: "10.00", inventory_quantity: 1000 }],
    });
    const variantId = await firstVariant(app, "merge-tee");

    const r = await gql(
      app,
      `mutation ($lines: [CartLineInput!]!) {
        cartCreate(input: { lines: $lines }) {
          cart {
            lines(first: 10) {
              nodes {
                quantity
                attributes { key value }
              }
            }
          }
          userErrors { code message }
        }
      }`,
      {
        variables: {
          lines: [
            {
              merchandiseId: variantId,
              quantity: 2,
              attributes: [
                { key: "color", value: "Red" },
                { key: "size", value: "M" },
              ],
            },
            {
              merchandiseId: variantId,
              quantity: 3,
              attributes: [
                { key: "size", value: "M" },
                { key: "color", value: "Red" },
              ],
            },
            {
              merchandiseId: variantId,
              quantity: 4,
              attributes: [
                { key: "color", value: "Blue" },
                { key: "size", value: "M" },
              ],
            },
            { merchandiseId: variantId, quantity: 5 },
          ],
        },
      },
    );
    expect(r.json.errors).toBeUndefined();
    expect(r.json.data.cartCreate.userErrors).toEqual([]);

    const nodes = r.json.data.cartCreate.cart.lines.nodes as Array<{
      quantity: number;
      attributes: Array<{ key: string; value: string }>;
    }>;
    expect(nodes.map((n) => n.quantity)).toEqual([5, 4, 5]);
    expect(nodes.map((n) => Object.fromEntries(n.attributes.map((a) => [a.key, a.value])))).toEqual([
      { color: "Red", size: "M" },
      { color: "Blue", size: "M" },
      {},
    ]);
  });

  it("hides MediaImage nodes owned only by future-dated articles or unpublished collections", async () => {
    const { app, store } = setup({
      products: [
        {
          title: "Visible Product",
          handle: "visible-product",
          price: "10.00",
          images: [{ url: "https://cdn.example.com/product.png" }],
        },
      ],
      blogs: [
        {
          handle: "news",
          title: "News",
          articles: [
            {
              title: "Published Story",
              handle: "published-story",
              content: "Published body",
              image_url: "https://cdn.example.com/published-story.png",
            },
            {
              title: "Future Story",
              handle: "future-story",
              content: "Future body",
              image_url: "https://cdn.example.com/future-story.png",
              published_at: "2099-01-01T00:00:00.000Z",
            },
          ],
        },
      ],
      collections: [
        {
          title: "Hidden Collection",
          handle: "hidden-collection",
          published: false,
          image: { url: "https://cdn.example.com/hidden-collection.png", alt: "Hidden collection image" },
        },
      ],
    });

    const media = getShopifyStore(store).media.all();
    const mediaGid = (alt: string) => formatGid("MediaImage", media.find((m) => m.alt === alt)!.id);
    const publishedArticleGid = mediaGid("Published Story");
    const futureArticleGid = mediaGid("Future Story");
    const hiddenCollectionGid = mediaGid("Hidden collection image");
    const productGid = mediaGid("Visible Product");

    const nodeById = async (id: string) => {
      const r = await gql(app, `query ($id: ID!) { node(id: $id) { id } }`, { variables: { id } });
      expect(r.json.errors).toBeUndefined();
      return r.json.data.node;
    };

    expect(await nodeById(futureArticleGid)).toBeNull();
    expect(await nodeById(hiddenCollectionGid)).toBeNull();
    expect((await nodeById(publishedArticleGid)).id).toBe(publishedArticleGid);
    expect((await nodeById(productGid)).id).toBe(productGid);

    const batch = await gql(app, `query ($ids: [ID!]!) { nodes(ids: $ids) { id } }`, {
      variables: { ids: [futureArticleGid, hiddenCollectionGid, publishedArticleGid, productGid] },
    });
    expect(batch.json.errors).toBeUndefined();
    expect(batch.json.data.nodes.map((n: any) => n?.id ?? null)).toEqual([null, null, publishedArticleGid, productGid]);
  });

  it("resolves media nodes through every owner type and hides orphans or draft swatches", async () => {
    const { app, store } = setup({
      products: [
        {
          title: "Visible Product",
          handle: "visible-product",
          price: "10.00",
          images: [{ url: "https://cdn.example.com/product.png" }],
        },
        {
          title: "Draft Product",
          handle: "draft-product",
          price: "10.00",
          status: "DRAFT",
          options: [
            {
              name: "Color",
              values: [{ name: "Crimson", swatch_image_url: "https://cdn.example.com/crimson.png" }],
            },
          ],
        },
      ],
      blogs: [
        {
          handle: "news",
          title: "News",
          articles: [
            {
              title: "Future Story",
              handle: "future-story",
              content: "Future body",
              image_url: "https://cdn.example.com/future-story.png",
              published_at: "2099-01-01T00:00:00.000Z",
            },
          ],
        },
      ],
      collections: [
        {
          title: "Visible Collection",
          handle: "visible-collection",
          image: { url: "https://cdn.example.com/visible-collection.png", alt: "Visible collection image" },
        },
      ],
    });

    const ss = getShopifyStore(store);
    const productMedia = ss.media.findOneBy("alt", "Visible Product")!;
    const swatchMedia = ss.media.findOneBy("alt", "Crimson")!;
    const futureArticleMedia = ss.media.findOneBy("alt", "Future Story")!;
    const collectionMedia = ss.media.findOneBy("alt", "Visible collection image")!;
    const orphanMedia = ss.media.insert({
      product_id: null,
      kind: "IMAGE",
      url: "https://cdn.example.com/orphan.png",
      alt: "Orphan media",
      width: 1200,
      height: 800,
      position: 0,
      preview_url: "https://cdn.example.com/orphan.png",
      sources: [],
    });

    // Share the visible collection image with the hidden article: one visible owner is enough.
    const futureArticle = ss.articles.findOneBy("handle", "future-story")!;
    ss.articles.update(futureArticle.id, { image_media_id: collectionMedia.id });

    const mediaGid = (id: number) => formatGid("MediaImage", id);
    const nodeById = async (id: number) => {
      const r = await gql(app, `query ($id: ID!) { node(id: $id) { id } }`, { variables: { id: mediaGid(id) } });
      expect(r.json.errors).toBeUndefined();
      return r.json.data.node;
    };

    expect((await nodeById(productMedia.id)).id).toBe(mediaGid(productMedia.id));
    expect(await nodeById(swatchMedia.id)).toBeNull();
    expect(await nodeById(orphanMedia.id)).toBeNull();
    // The future article image lost its only owner after the share above.
    expect(await nodeById(futureArticleMedia.id)).toBeNull();
    expect((await nodeById(collectionMedia.id)).id).toBe(mediaGid(collectionMedia.id));

    const batch = await gql(app, `query ($ids: [ID!]!) { nodes(ids: $ids) { id } }`, {
      variables: {
        ids: [swatchMedia.id, orphanMedia.id, collectionMedia.id, productMedia.id].map(mediaGid),
      },
    });
    expect(batch.json.errors).toBeUndefined();
    expect(batch.json.data.nodes.map((n: any) => n?.id ?? null)).toEqual([
      null,
      null,
      mediaGid(collectionMedia.id),
      mediaGid(productMedia.id),
    ]);
  });

  it("resolves shared media when any visible owner is authorized for the request", async () => {
    const { app, store } = setup({
      strict_tokens: true,
      strict_scopes: true,
      storefront_tokens: [
        { token: "tok_collections", kind: "sf_public", scopes: ["unauthenticated_read_collection_listings"] },
        { token: "tok_content", kind: "sf_public", scopes: ["unauthenticated_read_content"] },
      ],
      products: [
        {
          title: "Shared Product",
          handle: "shared-product",
          price: "10.00",
          images: [{ url: "https://cdn.example.com/shared-product.png" }],
        },
        {
          title: "Product Only",
          handle: "product-only",
          price: "10.00",
          images: [{ url: "https://cdn.example.com/product-only.png" }],
        },
      ],
      collections: [
        {
          title: "Shared Collection",
          handle: "shared-collection",
          image: { url: "https://cdn.example.com/shared-collection.png", alt: "Shared collection image" },
        },
      ],
      blogs: [
        {
          handle: "journal",
          title: "Journal",
          articles: [
            {
              title: "Article Only",
              handle: "article-only",
              content: "Body",
              image_url: "https://cdn.example.com/article-only.png",
            },
          ],
        },
      ],
    });

    const ss = getShopifyStore(store);
    const sharedProductMedia = ss.media.findOneBy("alt", "Shared Product")!;
    const productOnlyMedia = ss.media.findOneBy("alt", "Product Only")!;
    const articleOnlyMedia = ss.media.findOneBy("alt", "Article Only")!;
    const collection = ss.collections.findOneBy("handle", "shared-collection")!;
    ss.collections.update(collection.id, { image_media_id: sharedProductMedia.id });

    const mediaGid = (id: number) => formatGid("MediaImage", id);
    const withToken = (token: string) => ({ headers: { "X-Shopify-Storefront-Access-Token": token } });
    const queryNode = (id: number, token: string) =>
      gql(app, `query ($id: ID!) { node(id: $id) { id } }`, {
        variables: { id: mediaGid(id) },
        ...withToken(token),
      });

    const sharedForCollections = await queryNode(sharedProductMedia.id, "tok_collections");
    expect(sharedForCollections.json.errors).toBeUndefined();
    expect(sharedForCollections.json.data.node.id).toBe(mediaGid(sharedProductMedia.id));

    const productOnlyForCollections = await queryNode(productOnlyMedia.id, "tok_collections");
    expect(productOnlyForCollections.json.errors[0].extensions.code).toBe("ACCESS_DENIED");

    const sharedForContent = await queryNode(sharedProductMedia.id, "tok_content");
    expect(sharedForContent.json.errors[0].extensions.code).toBe("ACCESS_DENIED");

    const articleForCollections = await queryNode(articleOnlyMedia.id, "tok_collections");
    expect(articleForCollections.json.errors[0].extensions.code).toBe("ACCESS_DENIED");

    const articleForContent = await queryNode(articleOnlyMedia.id, "tok_content");
    expect(articleForContent.json.errors).toBeUndefined();
    expect(articleForContent.json.data.node.id).toBe(mediaGid(articleOnlyMedia.id));
  });

  it("enforces the line attribute cap on cartLinesUpdate and byte limits on creation", async () => {
    const { app } = setup({
      products: [{ title: "Attribute Tee", handle: "attribute-tee", price: "10.00", inventory_quantity: 1000 }],
    });
    const variantId = await firstVariant(app, "attribute-tee");

    const created = await gql(
      app,
      `mutation ($id: ID!) {
        cartCreate(input: { lines: [{ merchandiseId: $id, quantity: 1, attributes: [{ key: "k", value: "v" }] }] }) {
          cart { id lines(first: 10) { nodes { id attributes { key value } } } }
          userErrors { code message }
        }
      }`,
      { variables: { id: variantId } },
    );
    expect(created.json.data.cartCreate.userErrors).toEqual([]);
    const cartId = created.json.data.cartCreate.cart.id as string;
    const lineId = created.json.data.cartCreate.cart.lines.nodes[0].id as string;

    const tooManyAttributes = Array.from({ length: 51 }, (_, index) => ({ key: `k${index}`, value: "v" }));
    const updated = await gql(
      app,
      `mutation ($cartId: ID!, $lineId: ID!, $attributes: [AttributeInput!]!) {
        cartLinesUpdate(cartId: $cartId, lines: [{ id: $lineId, attributes: $attributes }]) {
          cart { lines(first: 10) { nodes { attributes { key value } } } }
          userErrors { code message }
        }
      }`,
      { variables: { cartId, lineId, attributes: tooManyAttributes } },
    );
    expect(updated.json.errors).toBeUndefined();
    expect(updated.json.data.cartLinesUpdate.userErrors).toHaveLength(1);
    expect(updated.json.data.cartLinesUpdate.userErrors[0].code).toBe("INVALID");
    expect(updated.json.data.cartLinesUpdate.cart.lines.nodes[0].attributes).toEqual([{ key: "k", value: "v" }]);

    const oversized = await gql(
      app,
      `mutation ($id: ID!, $value: String!) {
        cartCreate(input: { lines: [{ merchandiseId: $id, quantity: 1, attributes: [{ key: "k", value: $value }] }] }) {
          cart { id }
          userErrors { code message }
        }
      }`,
      { variables: { id: variantId, value: "x".repeat(1025) } },
    );
    expect(oversized.json.data.cartCreate.cart).toBeNull();
    expect(oversized.json.data.cartCreate.userErrors[0].code).toBe("INVALID");
  });

  it("keeps null and empty selling plan ids on separate cart lines", async () => {
    const { app } = setup({
      products: [{ title: "Plan Tee", handle: "plan-tee", price: "10.00", inventory_quantity: 1000 }],
    });
    const variantId = await firstVariant(app, "plan-tee");

    const r = await gql(
      app,
      `mutation ($lines: [CartLineInput!]!) {
        cartCreate(input: { lines: $lines }) {
          cart { lines(first: 10) { nodes { quantity } } }
          userErrors { code message }
        }
      }`,
      {
        variables: {
          lines: [
            { merchandiseId: variantId, quantity: 1 },
            { merchandiseId: variantId, quantity: 2, sellingPlanId: "" },
          ],
        },
      },
    );
    expect(r.json.errors).toBeUndefined();
    expect(r.json.data.cartCreate.userErrors).toEqual([]);
    expect(r.json.data.cartCreate.cart.lines.nodes.map((n: any) => n.quantity)).toEqual([1, 2]);
  });

  it("caps discount code inputs consistently on cartCreate and cartDiscountCodesUpdate", async () => {
    const { app } = setup({
      products: [{ title: "Discount Tee", handle: "discount-tee", price: "10.00" }],
    });
    const variantId = await firstVariant(app, "discount-tee");
    const codes = (count: number) => Array.from({ length: count }, () => "SAVE10");

    const createOver = await gql(
      app,
      `mutation ($id: ID!, $codes: [String!]!) {
        cartCreate(input: { lines: [{ merchandiseId: $id, quantity: 1 }], discountCodes: $codes }) {
          cart { id }
          userErrors { code message }
        }
      }`,
      { variables: { id: variantId, codes: codes(251) } },
    );
    expect(createOver.json.data).toBeUndefined();
    expect(createOver.json.errors[0].extensions.code).toBe("MAX_COMPLEXITY_EXCEEDED");

    const createAtCap = await gql(
      app,
      `mutation ($id: ID!, $codes: [String!]!) {
        cartCreate(input: { lines: [{ merchandiseId: $id, quantity: 1 }], discountCodes: $codes }) {
          cart { id discountCodes { code } }
          userErrors { code message }
        }
      }`,
      { variables: { id: variantId, codes: codes(250) } },
    );
    expect(createAtCap.json.data.cartCreate.userErrors).toEqual([]);
    expect(createAtCap.json.data.cartCreate.cart.discountCodes).toEqual([{ code: "SAVE10" }]);
    const cartId = createAtCap.json.data.cartCreate.cart.id as string;

    const updateOver = await gql(
      app,
      `mutation ($cartId: ID!, $codes: [String!]!) {
        cartDiscountCodesUpdate(cartId: $cartId, discountCodes: $codes) {
          cart { discountCodes { code } }
          userErrors { code message }
        }
      }`,
      { variables: { cartId, codes: codes(251) } },
    );
    expect(updateOver.json.data).toBeUndefined();
    expect(updateOver.json.errors[0].extensions.code).toBe("MAX_COMPLEXITY_EXCEEDED");
    const reread = await gql(app, `query ($id: ID!) { cart(id: $id) { discountCodes { code } } }`, {
      variables: { id: cartId },
    });
    expect(reread.json.data.cart.discountCodes).toEqual([{ code: "SAVE10" }]);

    const updateAtCap = await gql(
      app,
      `mutation ($cartId: ID!, $codes: [String!]!) {
        cartDiscountCodesUpdate(cartId: $cartId, discountCodes: $codes) {
          cart { discountCodes { code } }
          userErrors { code message }
        }
      }`,
      { variables: { cartId, codes: codes(250) } },
    );
    expect(updateAtCap.json.data.cartDiscountCodesUpdate.userErrors).toEqual([]);
    expect(updateAtCap.json.data.cartDiscountCodesUpdate.cart.discountCodes).toEqual([{ code: "SAVE10" }]);
  });
  it("paginates reversed search results across product and page ranks", async () => {
    const { app } = setup({
      products: [
        { title: "Cheap Tee", handle: "cheap-tee", price: "10.00" },
        { title: "Expensive Tee", handle: "expensive-tee", price: "30.00" },
      ],
      pages: [{ title: "Search Help", handle: "search-help", body: "sizing" }],
    });

    const first = await gql(
      app,
      `{ search(query: "", first: 2, types: [PRODUCT, PAGE], sortKey: PRICE, reverse: true) {
        nodes { __typename ... on Product { handle } ... on Page { handle } }
        pageInfo { endCursor hasNextPage }
      } }`,
    );
    expect(first.json.errors).toBeUndefined();
    expect(first.json.data.search.nodes.map((n: any) => `${n.__typename}:${n.handle}`)).toEqual([
      "Product:expensive-tee",
      "Product:cheap-tee",
    ]);
    expect(first.json.data.search.pageInfo.hasNextPage).toBe(true);

    const second = await gql(
      app,
      `query ($after: String) {
        search(query: "", first: 2, types: [PRODUCT, PAGE], sortKey: PRICE, reverse: true, after: $after) {
          nodes { __typename ... on Product { handle } ... on Page { handle } }
        }
      }`,
      { variables: { after: first.json.data.search.pageInfo.endCursor } },
    );
    expect(second.json.errors).toBeUndefined();
    expect(second.json.data.search.nodes.map((n: any) => `${n.__typename}:${n.handle}`)).toEqual(["Page:search-help"]);
  });

  it("matches only the final term as a word prefix under prefix LAST", async () => {
    const { app } = setup({
      pages: [
        { title: "Red Snowboard", handle: "red-snowboard", body: "a" },
        { title: "Redwood Snowboard", handle: "redwood-snowboard", body: "b" },
        { title: "Red Unsnowed", handle: "red-unsnowed", body: "c" },
      ],
    });

    const handles = async (args: string) => {
      const r = await gql(
        app,
        `{ search(query: "red snow", first: 10, types: [PAGE]${args}) { nodes { ... on Page { handle } } } }`,
      );
      expect(r.json.errors).toBeUndefined();
      return r.json.data.search.nodes.map((n: any) => n.handle);
    };

    expect(await handles(", prefix: LAST")).toEqual(["red-snowboard"]);
    // Earlier terms still need whole-word matches and NONE never matches partial words.
    expect(await handles("")).toEqual([]);
  });

  it("keeps Product.variants in position order unless an explicit sort key is given", async () => {
    const server = setup({
      products: [
        {
          title: "Order Tee",
          handle: "order-tee",
          options: [{ name: "Size", values: ["S", "M"] }],
          variants: [
            { selected_options: { Size: "S" }, price: "10.00" },
            { selected_options: { Size: "M" }, price: "20.00" },
          ],
        },
      ],
    });
    const ss = getShopifyStore(server.store);
    const product = ss.products.findOneBy("handle", "order-tee")!;
    const medium = ss.variants.findBy("product_id", product.id).find((variant) => variant.title === "M")!;
    ss.variants.update(medium.id, { position: 0 });

    const titles = async (args: string) => {
      const r = await gql(
        server.app,
        `{ product(handle: "order-tee") { variants(first: 5${args}) { nodes { title } } } }`,
      );
      expect(r.json.errors).toBeUndefined();
      return r.json.data.product.variants.nodes.map((n: any) => n.title);
    };

    expect(await titles("")).toEqual(["M", "S"]);
    expect(await titles(", sortKey: ID")).toEqual(["S", "M"]);
  });

  it("round-trips invalid timestamp positions and rejects malformed cursors", async () => {
    const { app } = setup({
      pages: [
        { title: "Bad One", handle: "bad-one", body: "a", updated_at: "not-a-date" },
        { title: "Bad Two", handle: "bad-two", body: "b", updated_at: "" },
        { title: "Good Page", handle: "good-page", body: "c", updated_at: "2025-01-01T00:00:00.000Z" },
      ],
    });

    const first = await gql(
      app,
      `{ pages(first: 2, sortKey: UPDATED_AT) { nodes { handle } pageInfo { endCursor } } }`,
    );
    expect(first.json.errors).toBeUndefined();
    expect(first.json.data.pages.nodes.map((n: any) => n.handle)).toEqual(["good-page", "bad-one"]);
    const cursor = first.json.data.pages.pageInfo.endCursor as string;
    const payload = JSON.parse(Buffer.from(cursor, "base64").toString("utf8"));
    expect(JSON.stringify(payload.o)).not.toContain("null");

    const second = await gql(
      app,
      `query ($after: String) { pages(first: 2, sortKey: UPDATED_AT, after: $after) { nodes { handle } } }`,
      { variables: { after: cursor } },
    );
    expect(second.json.errors).toBeUndefined();
    expect(second.json.data.pages.nodes.map((n: any) => n.handle)).toEqual(["bad-two"]);

    for (const invalid of ["garbage", "a".repeat(5000)]) {
      const r = await gql(app, `query ($after: String) { pages(first: 1, after: $after) { nodes { handle } } }`, {
        variables: { after: invalid },
      });
      expect(r.json.errors[0].message).toBe("Invalid cursor");
      expect(r.json.errors[0].message).not.toContain(invalid.slice(0, 8));
    }
  });
  it("passes direction into Blog.articles cursors", async () => {
    const { app } = setup({
      blogs: [
        {
          title: "Solo Blog",
          handle: "solo-blog",
          articles: [
            { title: "First Post", handle: "first-post" },
            { title: "Second Post", handle: "second-post" },
          ],
        },
      ],
    });

    const ascending = await gql(
      app,
      `{ blog(handle: "solo-blog") { articles(first: 1) { nodes { handle } pageInfo { endCursor } } } }`,
    );
    expect(ascending.json.errors).toBeUndefined();
    expect(ascending.json.data.blog.articles.nodes.map((n: any) => n.handle)).toEqual(["first-post"]);
    const cursor = ascending.json.data.blog.articles.pageInfo.endCursor;

    // A singleton reversed page still resolves without endpoint inference.
    const reversed = await gql(
      app,
      `{ blog(handle: "solo-blog") { articles(first: 1, reverse: true) { nodes { handle } } } }`,
    );
    expect(reversed.json.errors).toBeUndefined();
    expect(reversed.json.data.blog.articles.nodes.map((n: any) => n.handle)).toEqual(["second-post"]);

    const mismatched = await gql(
      app,
      `query ($after: String) {
        blog(handle: "solo-blog") { articles(first: 1, reverse: true, after: $after) { nodes { handle } } }
      }`,
      { variables: { after: cursor } },
    );
    expect(mismatched.json.errors[0].message).toBe("Invalid cursor");
  });

  it("rejects search cursors minted for the opposite direction", async () => {
    const { app } = setup({
      products: [
        { title: "Cheap Tee", handle: "cheap-tee", price: "10.00" },
        { title: "Expensive Tee", handle: "expensive-tee", price: "30.00" },
      ],
    });

    const ascending = await gql(
      app,
      `{ search(query: "", first: 1, types: [PRODUCT], sortKey: PRICE) {
        nodes { ... on Product { handle } }
        pageInfo { endCursor }
      } }`,
    );
    expect(ascending.json.errors).toBeUndefined();
    expect(ascending.json.data.search.nodes.map((n: any) => n.handle)).toEqual(["cheap-tee"]);
    const cursor = ascending.json.data.search.pageInfo.endCursor;

    const nextAscending = await gql(
      app,
      `query ($after: String) {
        search(query: "", first: 5, types: [PRODUCT], sortKey: PRICE, after: $after) {
          nodes { ... on Product { handle } }
        }
      }`,
      { variables: { after: cursor } },
    );
    expect(nextAscending.json.errors).toBeUndefined();
    expect(nextAscending.json.data.search.nodes.map((n: any) => n.handle)).toEqual(["expensive-tee"]);

    const wrongDirection = await gql(
      app,
      `query ($after: String) {
        search(query: "", first: 5, types: [PRODUCT], sortKey: PRICE, reverse: true, after: $after) {
          nodes { ... on Product { handle } }
        }
      }`,
      { variables: { after: cursor } },
    );
    expect(wrongDirection.json.errors[0].message).toBe("Invalid cursor");
  });

  it("prefixes only the final term node in compound queries", async () => {
    const { app } = setup({
      pages: [
        { title: "Red Snowboard", handle: "red-snowboard", body: "a" },
        { title: "Redwood Sled", handle: "redwood-sled", body: "b" },
        { title: "Snow Redwood", handle: "snow-redwood", body: "c" },
      ],
    });

    const handles = async (query: string) => {
      const r = await gql(
        app,
        `query ($q: String!) {
          search(query: $q, first: 10, types: [PAGE], prefix: LAST) { nodes { ... on Page { handle } } }
        }`,
        { variables: { q: query } },
      );
      expect(r.json.errors).toBeUndefined();
      return r.json.data.search.nodes.map((n: any) => n.handle);
    };

    // The leading `red` of the first OR branch stays whole-word, so `Redwood Sled` is excluded,
    // while the trailing `red` in the second branch still matches `Redwood` as a word prefix.
    expect(await handles("red OR (snow AND red)")).toEqual(["red-snowboard", "snow-redwood"]);
    expect(await handles("red snow")).toEqual(["red-snowboard"]);
  });

  it("keeps rule-based collections in rule order even when handles are seeded", async () => {
    const server = setup({
      products: [
        { title: "Delta Tee", handle: "delta-tee", price: "10.00", tags: ["sale"] },
        { title: "Alpha Tee", handle: "alpha-tee", price: "10.00", tags: ["sale"] },
        { title: "Charlie Tee", handle: "charlie-tee", price: "10.00", tags: ["sale"] },
      ],
      collections: [
        {
          title: "Rule Set",
          handle: "rule-set",
          rules: [{ column: "TAG", relation: "EQUALS", condition: "sale" }],
          product_handles: ["charlie-tee", "alpha-tee", "delta-tee"],
        },
      ],
    });
    const { app } = server;

    const page1 = await gql(
      app,
      `{ collection(handle: "rule-set") { products(first: 2) {
        nodes { handle }
        pageInfo { endCursor }
      } } }`,
    );
    expect(page1.json.errors).toBeUndefined();
    // Rule-based order is product id order, not the seeded join order.
    expect(page1.json.data.collection.products.nodes.map((n: any) => n.handle)).toEqual(["delta-tee", "alpha-tee"]);
    const cursor = page1.json.data.collection.products.pageInfo.endCursor;

    const ss = getShopifyStore(server.store);
    ss.products.delete(ss.products.findOneBy("handle", "alpha-tee")!.id);
    const page2 = await gql(
      app,
      `query ($after: String) { collection(handle: "rule-set") { products(first: 2, after: $after) {
        nodes { handle }
      } } }`,
      { variables: { after: cursor } },
    );
    expect(page2.json.errors).toBeUndefined();
    expect(page2.json.data.collection.products.nodes.map((n: any) => n.handle)).toEqual(["charlie-tee"]);
  });

  it("paginates manual collections with sortKey RELEVANCE in join order without dropping products", async () => {
    const server = setup({
      products: [
        { title: "First Seeded", handle: "first-seeded", price: "10.00" },
        { title: "Second Seeded", handle: "second-seeded", price: "20.00" },
        { title: "Third Seeded", handle: "third-seeded", price: "30.00" },
      ],
      collections: [
        {
          title: "Manual Relevance",
          handle: "manual-relevance",
          product_handles: ["third-seeded", "first-seeded", "second-seeded"],
        },
      ],
    });
    const { app } = server;

    const all = await gql(
      app,
      `{ collection(handle: "manual-relevance") { products(first: 10, sortKey: RELEVANCE) { nodes { handle } } } }`,
    );
    expect(all.json.errors).toBeUndefined();
    const expected = ["third-seeded", "first-seeded", "second-seeded"];
    expect(all.json.data.collection.products.nodes.map((n: any) => n.handle)).toEqual(expected);

    const paged: string[] = [];
    let after: string | null = null;
    for (let i = 0; i < 5; i++) {
      const res = await gql(
        app,
        `query ($after: String) { collection(handle: "manual-relevance") {
          products(first: 1, after: $after, sortKey: RELEVANCE) {
            nodes { handle }
            pageInfo { hasNextPage endCursor }
          }
        } }`,
        { variables: { after } },
      );
      expect(res.json.errors).toBeUndefined();
      const conn = res.json.data.collection.products;
      paged.push(...conn.nodes.map((n: any) => n.handle));
      if (!conn.pageInfo.hasNextPage) break;
      after = conn.pageInfo.endCursor;
    }
    expect(paged).toEqual(expected);

    const reversedPaged: string[] = [];
    let revAfter: string | null = null;
    for (let i = 0; i < 5; i++) {
      const res = await gql(
        app,
        `query ($after: String) { collection(handle: "manual-relevance") {
          products(first: 1, after: $after, sortKey: RELEVANCE, reverse: true) {
            nodes { handle }
            pageInfo { hasNextPage endCursor }
          }
        } }`,
        { variables: { after: revAfter } },
      );
      expect(res.json.errors).toBeUndefined();
      const conn = res.json.data.collection.products;
      reversedPaged.push(...conn.nodes.map((n: any) => n.handle));
      if (!conn.pageInfo.hasNextPage) break;
      revAfter = conn.pageInfo.endCursor;
    }
    expect(reversedPaged).toEqual([...expected].reverse());
  });

  it("compares discount windows as instants so offset timestamps match their UTC form", async () => {
    const codes = [
      "START_OFFSET_ACTIVE",
      "START_UTC_ACTIVE",
      "START_OFFSET_FUTURE",
      "START_UTC_FUTURE",
      "END_OFFSET_ACTIVE",
      "END_UTC_ACTIVE",
      "END_OFFSET_EXPIRED",
      "END_UTC_EXPIRED",
      "END_EAST_EXPIRED",
      "END_UTC_EAST_EXPIRED",
      "MALFORMED_START",
      "MALFORMED_END",
    ];
    const { app, store } = setup({
      products: [{ title: "Window Hoodie", handle: "window-hoodie", price: "40.00" }],
      discounts: [
        { code: "START_OFFSET_ACTIVE", kind: "PERCENTAGE", value: 10, starts_at: "2027-06-01T06:00:00-05:00" },
        { code: "START_UTC_ACTIVE", kind: "PERCENTAGE", value: 10, starts_at: "2027-06-01T11:00:00Z" },
        { code: "START_OFFSET_FUTURE", kind: "PERCENTAGE", value: 10, starts_at: "2027-06-01T08:00:00-05:00" },
        { code: "START_UTC_FUTURE", kind: "PERCENTAGE", value: 10, starts_at: "2027-06-01T13:00:00Z" },
        { code: "END_OFFSET_ACTIVE", kind: "PERCENTAGE", value: 10, ends_at: "2027-06-01T14:00:00-05:00" },
        { code: "END_UTC_ACTIVE", kind: "PERCENTAGE", value: 10, ends_at: "2027-06-01T19:00:00Z" },
        { code: "END_OFFSET_EXPIRED", kind: "PERCENTAGE", value: 10, ends_at: "2027-06-01T06:00:00-05:00" },
        { code: "END_UTC_EXPIRED", kind: "PERCENTAGE", value: 10, ends_at: "2027-06-01T11:00:00Z" },
        { code: "END_EAST_EXPIRED", kind: "PERCENTAGE", value: 10, ends_at: "2027-06-01T15:00:00+05:00" },
        { code: "END_UTC_EAST_EXPIRED", kind: "PERCENTAGE", value: 10, ends_at: "2027-06-01T10:00:00Z" },
        { code: "MALFORMED_START", kind: "PERCENTAGE", value: 10, starts_at: "not-a-date" },
        { code: "MALFORMED_END", kind: "PERCENTAGE", value: 10, ends_at: "2027-13-45T99:99:99Z" },
      ],
    });
    setClockOffsetMs(store, Date.parse("2027-06-01T12:00:00Z") - Date.now());

    const variantId = await firstVariant(app, "window-hoodie");
    const cart = await cartWithDiscounts(app, { variantId, discountCodes: codes });
    const applicable = Object.fromEntries(cart.discountCodes.map((d: any) => [d.code, d.applicable]));
    expect(applicable).toEqual({
      START_OFFSET_ACTIVE: true,
      START_UTC_ACTIVE: true,
      START_OFFSET_FUTURE: false,
      START_UTC_FUTURE: false,
      END_OFFSET_ACTIVE: true,
      END_UTC_ACTIVE: true,
      END_OFFSET_EXPIRED: false,
      END_UTC_EXPIRED: false,
      END_EAST_EXPIRED: false,
      END_UTC_EAST_EXPIRED: false,
      MALFORMED_START: false,
      MALFORMED_END: false,
    });
    expect((cart.discountAllocations as Array<{ code: string }>).map((a) => a.code).sort()).toEqual([
      "END_OFFSET_ACTIVE",
      "END_UTC_ACTIVE",
      "START_OFFSET_ACTIVE",
      "START_UTC_ACTIVE",
    ]);
  });

  it("sorts articles by author and blog title instead of falling back to insertion order", async () => {
    const { app } = setup({
      blogs: [
        {
          handle: "journal",
          title: "Journal",
          articles: [
            { title: "Zulu Notes", handle: "zulu-notes", author_name: "Zulu" },
            { title: "Alpha Notes", handle: "alpha-notes", author_name: "alpha" },
          ],
        },
        {
          handle: "almanac",
          title: "Almanac",
          articles: [{ title: "Almanac Post", handle: "almanac-post", author_name: "Ada" }],
        },
      ],
    });

    const rootHandles = async (query: string): Promise<string[]> => {
      const r = await gql(app, query);
      expect(r.json.errors).toBeUndefined();
      return (r.json.data.articles.nodes as Array<{ handle: string }>).map((n) => n.handle);
    };
    const blogHandles = async (query: string): Promise<string[]> => {
      const r = await gql(app, query);
      expect(r.json.errors).toBeUndefined();
      return (r.json.data.blog.articles.nodes as Array<{ handle: string }>).map((n) => n.handle);
    };

    expect(await rootHandles(`{ articles(first: 10, sortKey: AUTHOR) { nodes { handle } } }`)).toEqual([
      "almanac-post",
      "alpha-notes",
      "zulu-notes",
    ]);
    expect(await rootHandles(`{ articles(first: 10, sortKey: AUTHOR, reverse: true) { nodes { handle } } }`)).toEqual([
      "zulu-notes",
      "alpha-notes",
      "almanac-post",
    ]);
    expect(
      await blogHandles(`{ blog(handle: "journal") { articles(first: 10, sortKey: AUTHOR) { nodes { handle } } } }`),
    ).toEqual(["alpha-notes", "zulu-notes"]);
    expect(await rootHandles(`{ articles(first: 10, sortKey: BLOG_TITLE) { nodes { handle } } }`)).toEqual([
      "almanac-post",
      "zulu-notes",
      "alpha-notes",
    ]);

    const paged: string[] = [];
    let after: string | null = null;
    for (let i = 0; i < 4; i++) {
      const r = await gql(
        app,
        `query ($after: String) {
          articles(first: 1, sortKey: AUTHOR, after: $after) {
            nodes { handle }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        { variables: { after } },
      );
      expect(r.json.errors).toBeUndefined();
      const conn = r.json.data.articles;
      paged.push(...conn.nodes.map((n: any) => n.handle));
      if (!conn.pageInfo.hasNextPage) break;
      after = conn.pageInfo.endCursor;
    }
    expect(paged).toEqual(["almanac-post", "alpha-notes", "zulu-notes"]);
  });

  it("gives tokenless requests and unknown tokens no scopes when strict_scopes is on", async () => {
    const { app } = setup({
      strict_scopes: true,
      products: [{ title: "Scoped Tee", handle: "scoped-tee", price: "10.00" }],
      pages: [{ title: "Secret Page", handle: "secret-page", body: "Body" }],
      storefront_tokens: [
        { token: "tok_products", kind: "sf_public", scopes: ["unauthenticated_read_product_listings"] },
      ],
    });
    const withToken = (token: string) => ({ headers: { "X-Shopify-Storefront-Access-Token": token } });
    const products = `{ products(first: 5) { nodes { handle } } }`;
    const pages = `{ pages(first: 5) { nodes { handle } } }`;

    const knownProducts = await gql(app, products, withToken("tok_products"));
    expect(knownProducts.json.errors).toBeUndefined();
    expect(knownProducts.json.data.products.nodes).toEqual([{ handle: "scoped-tee" }]);
    const knownPages = await gql(app, pages, withToken("tok_products"));
    expect(knownPages.json.errors[0].extensions.code).toBe("ACCESS_DENIED");

    for (const opts of [withToken("tok_unknown"), {}]) {
      const deniedProducts = await gql(app, products, opts);
      expect(deniedProducts.json.errors[0].extensions.code).toBe("ACCESS_DENIED");

      const deniedPages = await gql(app, pages, opts);
      expect(deniedPages.json.errors[0].extensions.code).toBe("ACCESS_DENIED");
    }
  });
});
