import { createServer } from "@emulators/core";
import { describe, expect, it } from "vitest";
import { convertShopMinorUnits } from "../domain/shop.js";
import { seedFromConfig, shopifyPlugin } from "../index.js";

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
});
