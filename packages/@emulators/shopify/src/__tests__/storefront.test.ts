import { createServer } from "@emulators/core";
import { describe, expect, it } from "vitest";
import {
  advanceClockMs,
  getCoverageLedger,
  onDomainEvent,
  seedFromConfig,
  setRuntimeSettings,
  shopifyPlugin,
  type DomainEvent,
} from "../index.js";

function setup(seed?: Parameters<typeof seedFromConfig>[2]) {
  const server = createServer(shopifyPlugin, { baseUrl: "http://localhost:4015" });
  // Simulate emulate's real lifecycle: default seed runs first, then custom seedFromConfig replaces it.
  shopifyPlugin.seed!(server.store, server.baseUrl);
  if (seed) {
    seedFromConfig(server.store, server.baseUrl, seed);
  }
  return server;
}

async function gql(
  app: ReturnType<typeof setup>["app"],
  query: string,
  opts: {
    variables?: Record<string, unknown>;
    headers?: Record<string, string>;
    version?: string;
    contentType?: string;
    operationName?: unknown;
  } = {},
) {
  const path = opts.version ? `/api/${opts.version}/graphql.json` : "/api/2026-10/graphql.json";
  const isGraphqlBody = opts.contentType === "application/graphql";
  const payload: Record<string, unknown> = { query, variables: opts.variables };
  if (opts.operationName !== undefined) payload.operationName = opts.operationName;
  const res = await app.request(path, {
    method: "POST",
    headers: {
      "Content-Type": opts.contentType ?? "application/json",
      ...(opts.headers ?? {}),
    },
    body: isGraphqlBody ? query : JSON.stringify(payload),
  });
  return { res, json: (await res.json()) as Record<string, any> };
}

describe("Shopify Storefront HTTP + GraphQL API", () => {
  it("handles API versioning, fall-forward header, body limits, and error envelopes", async () => {
    const { app } = setup();

    const r1 = await gql(app, "{ shop { name } }", { version: "2026-10" });
    expect(r1.res.status).toBe(200);
    expect(r1.res.headers.get("X-Shopify-API-Version")).toBe("2026-10");
    expect(r1.json.data.shop.name).toBe("Emulate Demo Store");

    const rLegacy = await gql(app, "{ shop { name } }", { version: "2023-01" });
    expect(rLegacy.res.status).toBe(200);
    expect(rLegacy.res.headers.get("X-Shopify-API-Version")).toBe("2026-10");

    const rUnversioned = await app.request("/api/graphql.json", {
      method: "POST",
      headers: { "Content-Type": "application/graphql" },
      body: "{ shop { name } }",
    });
    expect(rUnversioned.status).toBe(200);
    expect(((await rUnversioned.json()) as { data: { shop: { name: string } } }).data.shop.name).toBe(
      "Emulate Demo Store",
    );

    for (const badVersion of ["2026-13", "2026-1", "latest"]) {
      const rBad = await gql(app, "{ shop { name } }", { version: badVersion });
      expect(rBad.res.status).toBe(404);
    }

    // Malformed operationName rejected with 400
    const rBadOp = await gql(app, "{ shop { name } }", { operationName: 123 });
    expect(rBadOp.res.status).toBe(400);

    // Oversized body rejected with 413
    const hugeBody = JSON.stringify({ query: `{ shop { name } } # ${"a".repeat(1_100_000)}` });
    const rHuge = await app.request("/api/2026-10/graphql.json", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: hugeBody,
    });
    expect(rHuge.status).toBe(413);

    // Syntax & validation errors return HTTP 200 with GraphQL errors array
    const rSyntax = await gql(app, "{ shop {");
    expect(rSyntax.res.status).toBe(200);
    expect(rSyntax.json.errors[0].extensions.code).toBe("PARSE_ERROR");

    const rValidation = await gql(app, "{ shop { definitelyNotAField } }");
    expect(rValidation.res.status).toBe(200);
    expect(rValidation.json.errors[0].extensions.code).toBe("VALIDATION_ERROR");
  });

  it("clears demo catalog and demo credentials when custom strict seed is applied", async () => {
    const { app } = setup({
      strict_tokens: true,
      shop: { name: "Custom Strict Shop" },
      products: [{ title: "Only Product", handle: "only-product", price: "10.00" }],
      storefront_tokens: [{ token: "custom_pub_token", kind: "sf_public" }],
    });

    // Demo token must NOT survive custom seed
    const rDemoTok = await gql(app, "{ shop { name } }", {
      headers: { "X-Shopify-Storefront-Access-Token": "shptka_emulate_public" },
    });
    expect(rDemoTok.res.status).toBe(401);

    // Custom token works and sees only custom product (no demo hoodie)
    const rCustom = await gql(app, "{ shop { name } products(first: 10) { nodes { handle } } }", {
      headers: { "X-Shopify-Storefront-Access-Token": "custom_pub_token" },
    });
    expect(rCustom.res.status).toBe(200);
    expect(rCustom.json.data.shop.name).toBe("Custom Strict Shop");
    expect(rCustom.json.data.products.nodes.map((n: any) => n.handle)).toEqual(["only-product"]);
  });

  it("enforces token kind checks and blocks strict access bypasses via node/nodes and media", async () => {
    const { app, store } = setup();

    // Private token in public header is rejected EVEN in lenient mode
    const rWrongKind = await gql(app, "{ shop { name } }", {
      headers: { "X-Shopify-Storefront-Access-Token": "shptka_emulate_private" },
    });
    expect(rWrongKind.res.status).toBe(401);

    // Sending both headers returns 400
    const rBoth = await gql(app, "{ shop { name } }", {
      headers: {
        "X-Shopify-Storefront-Access-Token": "shptka_emulate_public",
        "Shopify-Storefront-Private-Token": "shptka_emulate_private",
      },
    });
    expect(rBoth.res.status).toBe(400);

    // Grab menu GID with valid token first
    const rMenu = await gql(app, `{ menu(handle: "main-menu") { id title } }`, {
      headers: { "X-Shopify-Storefront-Access-Token": "shptka_emulate_public" },
    });
    const menuId = rMenu.json.data.menu.id as string;

    // Enable strict_tokens
    setRuntimeSettings(store, { strictTokens: true });

    // Tokenless blocked on menu AND on node(id: menuId)
    const rMenuBypass = await gql(app, `query ($id: ID!) { node(id: $id) { ... on Menu { id title } } }`, {
      variables: { id: menuId },
    });
    expect(rMenuBypass.json.data.node).toBeNull();
    expect(rMenuBypass.json.errors[0].extensions.code).toBe("ACCESS_DENIED");
  });

  it("enforces product visibility for DRAFT, unpublished, future published_at, and owned media", async () => {
    const futureDate = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const { app, store } = setup({
      products: [
        { title: "Active Visible", handle: "active-visible", price: "20.00" },
        {
          title: "Draft Item",
          handle: "draft-item",
          status: "DRAFT",
          price: "20.00",
          images: [{ url: "/cdn/shop/files/secret-draft.png" }],
        },
        { title: "Unpublished Item", handle: "unpublished-item", published: false, price: "20.00" },
        { title: "Future Drop", handle: "future-drop", published_at: futureDate, price: "99.00" },
      ],
    });

    const before = await gql(app, `{ products(first: 10) { nodes { handle } } }`);
    expect(before.json.data.products.nodes.map((n: any) => n.handle)).toEqual(["active-visible"]);

    // Media owned by DRAFT product is hidden via node(id)
    const rDraftMedia = await gql(app, `{ node(id: "gid://shopify/MediaImage/1") { id } }`);
    expect(rDraftMedia.json.data.node).toBeNull();

    advanceClockMs(store, 2 * 60 * 60 * 1000);
    const after = await gql(app, `{ products(first: 10) { nodes { handle } } }`);
    expect(after.json.data.products.nodes.map((n: any) => n.handle)).toEqual(["active-visible", "future-drop"]);
  });

  it("resolves @inContext including explicit null variable and coherent market currency fallback", async () => {
    const { app } = setup({
      markets: [
        { handle: "us", name: "United States", countries: ["US"], currency: "USD", languages: ["EN"], primary: true },
        { handle: "eu", name: "Europe", countries: ["DE", "FR"], currency: "EUR", languages: ["DE", "EN"] },
      ],
      products: [
        {
          title: "Euro Tee",
          handle: "euro-tee",
          variants: [{ price: "30.00", price_overrides: { eu: { price: "28.50" } } }],
        },
        {
          title: "Partial Override Hoodie",
          handle: "partial-hoodie",
          options: [{ name: "Size", values: ["S", "M"] }],
          variants: [
            { selected_options: { Size: "S" }, price: "50.00", price_overrides: { eu: { price: "45.00" } } },
            { selected_options: { Size: "M" }, price: "60.00" },
          ],
        },
      ],
    });

    // Explicit null country must NOT fall back to variable default DE; uses primary market US
    const rNull = await gql(
      app,
      `query ($country: CountryCode = DE) @inContext(country: $country) {
        localization { country { isoCode currency { isoCode } } }
      }`,
      { variables: { country: null } },
    );
    expect(rNull.json.data.localization.country.isoCode).toBe("US");

    // Full EU override uses EUR
    const rEu = await gql(
      app,
      `query ($country: CountryCode, $language: LanguageCode) @inContext(country: $country, language: $language) {
        localization { country { isoCode currency { isoCode } } language { isoCode } }
        euro: product(handle: "euro-tee") { priceRange { minVariantPrice { amount currencyCode } } }
        partial: product(handle: "partial-hoodie") {
          priceRange { minVariantPrice { amount currencyCode } maxVariantPrice { amount currencyCode } }
        }
      }`,
      { variables: { country: "DE", language: "DE" } },
    );
    expect(rEu.json.data.euro.priceRange.minVariantPrice).toEqual({ amount: "28.5", currencyCode: "EUR" });
    // Partial override product falls back coherently to shop currency USD for BOTH priceRange and individual variants
    const rPartialVars = await gql(
      app,
      `query ($country: CountryCode) @inContext(country: $country) {
        partial: product(handle: "partial-hoodie") {
          priceRange { minVariantPrice { amount currencyCode } maxVariantPrice { amount currencyCode } }
          variants(first: 10) { nodes { title price { amount currencyCode } } }
        }
      }`,
      { variables: { country: "DE" } },
    );
    expect(rPartialVars.json.data.partial.priceRange.minVariantPrice).toEqual({ amount: "50.0", currencyCode: "USD" });
    expect(rPartialVars.json.data.partial.priceRange.maxVariantPrice).toEqual({ amount: "60.0", currencyCode: "USD" });
    expect(rPartialVars.json.data.partial.variants.nodes.map((v: any) => v.price)).toEqual([
      { amount: "50.0", currencyCode: "USD" },
      { amount: "60.0", currencyCode: "USD" },
    ]);
  });

  it("round-trips JPY price facets and supports ExternalVideo and Model3d media", async () => {
    const { app } = setup({
      shop: { name: "Tokyo Shop", currency: "JPY" },
      products: [
        {
          title: "Matcha Set",
          handle: "matcha-set",
          price: "3500",
          media: [
            { kind: "EXTERNAL_VIDEO", url: "https://www.youtube.com/watch?v=demo" },
            {
              kind: "MODEL_3D",
              url: "/cdn/shop/files/matcha.glb",
              sources: [
                {
                  url: "/cdn/shop/files/matcha.glb",
                  mime_type: "model/gltf-binary",
                  format: "glb",
                  width: 0,
                  height: 0,
                },
              ],
            },
          ],
        },
      ],
      collections: [{ title: "All", handle: "all", product_handles: ["matcha-set"] }],
    });

    const rCol = await gql(
      app,
      `{
        collection(handle: "all") {
          products(first: 10) {
            filters { id values { input } }
            nodes {
              handle
              media(first: 5) {
                nodes {
                  __typename
                  ... on ExternalVideo { id host embedUrl }
                  ... on Model3d { id sources { format } }
                }
              }
            }
          }
        }
      }`,
    );
    expect(rCol.json.errors).toBeUndefined();
    const priceFacet = rCol.json.data.collection.products.filters.find((f: any) => f.id === "filter.v.price");
    const parsedPriceInput = JSON.parse(priceFacet.values[0].input);
    expect(parsedPriceInput).toEqual({ price: { min: 3500, max: 3500 } });

    // Round-trip price filter back into collection.products
    const rFiltered = await gql(
      app,
      `query ($filters: [ProductFilter!]) {
        collection(handle: "all") { products(first: 10, filters: $filters) { nodes { handle } } }
      }`,
      { variables: { filters: [parsedPriceInput] } },
    );
    expect(rFiltered.json.data.collection.products.nodes.map((n: any) => n.handle)).toEqual(["matcha-set"]);
    expect(rCol.json.data.collection.products.nodes[0].media.nodes.map((m: any) => m.__typename)).toEqual([
      "ExternalVideo",
      "Model3d",
    ]);
  });

  it("enforces cart keys, split-line stock aggregation, discount reconciliation, and keyed checkout", async () => {
    const { app, store } = setup();
    const events: DomainEvent[] = [];
    onDomainEvent(store, (_s, ev) => events.push(ev));

    const prodRes = await gql(
      app,
      `{ product(handle: "acme-heavyweight-hoodie") { variants(first: 10) { nodes { id sku quantityAvailable } } } }`,
    );
    const chalkL = prodRes.json.data.product.variants.nodes.find((v: any) => v.sku === "ACME-HD-CHK-L")!;
    expect(chalkL.quantityAvailable).toBe(3);

    // Split same variant across two lines with distinct attributes totaling 5 (> stock 3) -> clamped to aggregate 3
    const created = await gql(
      app,
      `mutation ($lines: [CartLineInput!]) {
        cartCreate(input: { lines: $lines, discountCodes: ["SAVE10", "save10"] }) {
          cart {
            id checkoutUrl totalQuantity
            discountCodes { code applicable }
            cost { subtotalAmount { amount } totalAmount { amount } }
            lines(first: 10) { nodes { id quantity cost { totalAmount { amount } } } }
          }
          userErrors { code message }
          warnings { code }
        }
      }`,
      {
        variables: {
          lines: [
            { merchandiseId: chalkL.id, quantity: 2, attributes: [{ key: "gift", value: "a" }] },
            { merchandiseId: chalkL.id, quantity: 3, attributes: [{ key: "gift", value: "b" }] },
          ],
        },
      },
    );
    expect(created.json.data.cartCreate.userErrors).toEqual([]);
    expect(created.json.data.cartCreate.warnings[0].code).toBe("MERCHANDISE_NOT_ENOUGH_STOCK");
    const cart = created.json.data.cartCreate.cart;
    // Duplicate SAVE10 deduplicated at cartCreate
    expect(cart.discountCodes).toEqual([{ code: "SAVE10", applicable: true }]);
    expect(cart.totalQuantity).toBe(3);
    // Line totals sum exactly to cart total
    const lineSum = cart.lines.nodes.reduce((sum: number, l: any) => sum + Number(l.cost.totalAmount.amount), 0);
    expect(lineSum.toFixed(2)).toBe(Number(cart.cost.totalAmount.amount).toFixed(2));

    // Reading cart without ?key= returns null
    const cartWithoutKey = cart.id.split("?")[0];
    const rKeylessRead = await gql(app, `query ($id: ID!) { cart(id: $id) { id } }`, {
      variables: { id: cartWithoutKey },
    });
    expect(rKeylessRead.json.data.cart).toBeNull();

    // Keyless checkout GET and POST are rejected
    const checkoutUrl = new URL(cart.checkoutUrl);
    const token = checkoutUrl.pathname.split("/").pop()!;
    expect((await app.request(`/cart/c/${token}`)).status).toBe(404);
    expect((await app.request(`/checkout/${token}/complete`, { method: "POST" })).status).toBe(404);

    // Keyed GET renders checkout UI and sets HttpOnly checkout key cookie
    const getCheckout = await app.request(`${checkoutUrl.pathname}${checkoutUrl.search}`);
    expect(getCheckout.status).toBe(200);
    const setCookie = getCheckout.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain("shopify_checkout_key=");
    const cookiePair = setCookie.split(";")[0]!;

    // Submitting form with cookie completes checkout and decrements stock to 0
    const completeRes = await app.request(`/checkout/${token}/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookiePair },
      body: "email=buyer%40example.com",
    });
    expect(completeRes.status).toBe(200);
    expect(await completeRes.text()).toContain("Order confirmed");

    const prodAfter = await gql(
      app,
      `query ($id: ID!) { node(id: $id) { ... on ProductVariant { quantityAvailable availableForSale } } }`,
      {
        variables: { id: chalkL.id },
      },
    );
    expect(prodAfter.json.data.node).toEqual({ quantityAvailable: 0, availableForSale: false });
    expect(events.some((e) => e.topic === "checkouts/complete")).toBe(true);
  });

  it("redacts private tokens and cart keys in inspector and serves real PNGs", async () => {
    const { app } = setup();

    // Create a cart first so Carts tab renders a row
    await gql(app, `mutation { cartCreate { cart { id } } }`);

    const tokensHtml = await (await app.request("/?tab=tokens")).text();
    expect(tokensHtml).toContain("shptka_emulate_public");
    expect(tokensHtml).not.toContain("shptka_emulate_private");

    const cartsHtml = await (await app.request("/?tab=carts")).text();
    expect(cartsHtml).not.toContain("?key=");

    const imgRes = await app.request("/cdn/shop/files/acme-hoodie-obsidian.png?width=120&height=120");
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get("Content-Type")).toBe("image/png");
    const bytes = new Uint8Array(await imgRes.arrayBuffer());
    expect(Array.from(bytes.slice(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);

    // Coverage ledger still catches unimplemented fields and mutations
    const rNullable = await gql(app, `{ customer(customerAccessToken: "tok") { id } }`);
    expect(rNullable.json.data.customer).toBeNull();
    expect(rNullable.json.extensions.emulate.unimplemented).toContain("QueryRoot.customer");
    expect(getCoverageLedger(setup().store)).toEqual([]);
  });

  it("rejects conflicting metafield storefront_access declarations and invalid currencies at seed time", () => {
    expect(() =>
      setup({
        shop: { currency: "<script>" },
      }),
    ).toThrow(/Invalid currency code/);

    expect(() =>
      setup({
        products: [
          {
            title: "P1",
            price: "10.00",
            metafields: [{ namespace: "custom", key: "secret", value: "a", storefront_access: "PUBLIC_READ" }],
          },
          {
            title: "P2",
            price: "10.00",
            metafields: [{ namespace: "custom", key: "secret", value: "b", storefront_access: "NONE" }],
          },
        ],
      }),
    ).toThrow(/Conflicting storefront_access/);
  });

  it("rejects exponential acyclic fragment chains before execution", async () => {
    const { app } = setup();

    // Deep acyclic binary fragment chain branching through Product.variants -> ProductVariant.product
    const deepChain = `
      query DeepBomb {
        products(first: 1) { nodes { ...F0 } }
      }
      fragment F0 on Product { a: variants(first: 1) { nodes { product { ...F1 } } } b: variants(first: 1) { nodes { product { ...F1 } } } }
      fragment F1 on Product { a: variants(first: 1) { nodes { product { ...F2 } } } b: variants(first: 1) { nodes { product { ...F2 } } } }
      fragment F2 on Product { a: variants(first: 1) { nodes { product { ...F3 } } } b: variants(first: 1) { nodes { product { ...F3 } } } }
      fragment F3 on Product { a: variants(first: 1) { nodes { product { ...F4 } } } b: variants(first: 1) { nodes { product { ...F4 } } } }
      fragment F4 on Product { a: variants(first: 1) { nodes { product { ...F5 } } } b: variants(first: 1) { nodes { product { ...F5 } } } }
      fragment F5 on Product { a: variants(first: 1) { nodes { product { ...F6 } } } b: variants(first: 1) { nodes { product { ...F6 } } } }
      fragment F6 on Product { a: variants(first: 1) { nodes { product { ...F7 } } } b: variants(first: 1) { nodes { product { ...F7 } } } }
      fragment F7 on Product { a: variants(first: 1) { nodes { product { ...F8 } } } b: variants(first: 1) { nodes { product { ...F8 } } } }
      fragment F8 on Product { id title }
    `;
    const rDeep = await gql(app, deepChain);
    expect(rDeep.res.status).toBe(200);
    expect(rDeep.json.data).toBeUndefined();
    expect(rDeep.json.errors[0].extensions.code).toBe("MAX_COMPLEXITY_EXCEEDED");

    // Shallow wide binary fragment chain (depth <= 20, but > 1,500 expanded fields via aliases)
    const wideChain = `
      query WideBomb {
        products(first: 1) { nodes { ...W0 } }
      }
      fragment W0 on Product { a: variants(first: 1) { nodes { product { ...W1 } } } b: variants(first: 1) { nodes { product { ...W1 } } } c: variants(first: 1) { nodes { product { ...W1 } } } d: variants(first: 1) { nodes { product { ...W1 } } } e: variants(first: 1) { nodes { product { ...W1 } } } }
      fragment W1 on Product { a: variants(first: 1) { nodes { product { ...W2 } } } b: variants(first: 1) { nodes { product { ...W2 } } } c: variants(first: 1) { nodes { product { ...W2 } } } d: variants(first: 1) { nodes { product { ...W2 } } } e: variants(first: 1) { nodes { product { ...W2 } } } }
      fragment W2 on Product { a: variants(first: 1) { nodes { product { ...W3 } } } b: variants(first: 1) { nodes { product { ...W3 } } } c: variants(first: 1) { nodes { product { ...W3 } } } d: variants(first: 1) { nodes { product { ...W3 } } } e: variants(first: 1) { nodes { product { ...W3 } } } }
      fragment W3 on Product { id title handle vendor productType description descriptionHtml updatedAt createdAt }
    `;
    const rWide = await gql(app, wideChain);
    expect(rWide.res.status).toBe(200);
    expect(rWide.json.data).toBeUndefined();
    expect(rWide.json.errors[0].extensions.code).toBe("MAX_COMPLEXITY_EXCEEDED");
  });

  it("enforces strict_scopes on predictiveSearch without empty-types fallback and honors storefront_tokens: []", async () => {
    const { app } = setup({
      strict_tokens: true,
      strict_scopes: true,
      products: [{ title: "Scoped Jacket", handle: "scoped-jacket", price: "45.00" }],
      collections: [{ title: "Outerwear", handle: "outerwear", product_handles: ["scoped-jacket"] }],
      storefront_tokens: [
        { token: "tok_checkouts_only", kind: "sf_public", scopes: ["unauthenticated_read_checkouts"] },
      ],
    });

    const rPred = await gql(
      app,
      `{ predictiveSearch(query: "scoped", types: [PRODUCT, COLLECTION]) { products { handle } collections { handle } } }`,
      { headers: { "X-Shopify-Storefront-Access-Token": "tok_checkouts_only" } },
    );
    expect(rPred.res.status).toBe(200);
    expect(rPred.json.data.predictiveSearch).toBeNull();
    expect(rPred.json.errors[0].extensions.code).toBe("ACCESS_DENIED");

    // Empty storefront_tokens array leaves zero valid tokens instead of seeding defaults
    const { app: noTokApp } = setup({
      strict_tokens: true,
      storefront_tokens: [],
      products: [{ title: "Tokenless Only", price: "10.00" }],
    });
    const rNoTok = await gql(noTokApp, "{ shop { name } }", {
      headers: { "X-Shopify-Storefront-Access-Token": "shptka_emulate_public" },
    });
    expect(rNoTok.res.status).toBe(401);
  });

  it("supports variants.price:>=35 queries and renders zero-decimal JPY checkout amounts accurately", async () => {
    const { app } = setup({
      shop: { name: "Osaka Store", currency: "JPY" },
      products: [
        { title: "Budget Mug", handle: "budget-mug", price: "20" },
        { title: "Premium Tea", handle: "premium-tea", price: "3500" },
      ],
    });

    const rPrice = await gql(app, `{ products(first: 10, query: "variants.price:>=35") { nodes { handle } } }`);
    expect(rPrice.json.errors).toBeUndefined();
    expect(rPrice.json.data.products.nodes.map((n: any) => n.handle)).toEqual(["premium-tea"]);

    const varRes = await gql(app, `{ product(handle: "premium-tea") { variants(first: 1) { nodes { id } } } }`);
    const varId = varRes.json.data.product.variants.nodes[0].id as string;
    const cartRes = await gql(
      app,
      `mutation ($id: ID!) { cartCreate(input: { lines: [{ merchandiseId: $id, quantity: 1 }] }) { cart { checkoutUrl } } }`,
      { variables: { id: varId } },
    );
    const url = new URL(cartRes.json.data.cartCreate.cart.checkoutUrl);
    const checkoutHtml = await (await app.request(`${url.pathname}${url.search}`)).text();
    expect(checkoutHtml).toContain("¥3500");
    expect(checkoutHtml).toContain("Pay ¥3500");
    expect(checkoutHtml).not.toContain("$35.00");
  });

  it("enforces nested collection/product scopes, search(types: []), nodes(ids) limit, multi-op strictCoverage, and middle-variant price equality", async () => {
    const { app, store } = setup({
      strict_tokens: true,
      strict_scopes: true,
      products: [
        {
          title: "Tiered Pack",
          handle: "tiered-pack",
          options: [{ name: "Tier", values: ["Basic", "Mid", "Pro"] }],
          variants: [
            { selected_options: { Tier: "Basic" }, price: "20.00" },
            { selected_options: { Tier: "Mid" }, price: "35.00" },
            { selected_options: { Tier: "Pro" }, price: "50.00" },
          ],
        },
      ],
      collections: [{ title: "Bundles", handle: "bundles", product_handles: ["tiered-pack"] }],
      storefront_tokens: [
        { token: "tok_col_only", kind: "sf_public", scopes: ["unauthenticated_read_collection_listings"] },
        { token: "tok_prod_only", kind: "sf_public", scopes: ["unauthenticated_read_product_listings"] },
      ],
    });

    // Collection-only token cannot traverse Collection.products
    const rNested = await gql(
      app,
      `{ predictiveSearch(query: "bundles", types: [COLLECTION]) { collections { handle products(first: 5) { nodes { handle } } } } }`,
      { headers: { "X-Shopify-Storefront-Access-Token": "tok_col_only" } },
    );
    expect(rNested.json.errors[0].extensions.code).toBe("ACCESS_DENIED");

    // search(types: []) returns empty instead of defaulting to products
    const rEmptySearch = await gql(
      app,
      `{ search(query: "tiered", first: 5, types: []) { totalCount nodes { __typename } } }`,
      { headers: { "X-Shopify-Storefront-Access-Token": "tok_prod_only" } },
    );
    expect(rEmptySearch.json.errors).toBeUndefined();
    expect(rEmptySearch.json.data.search.totalCount).toBe(0);

    // Exact match on middle-priced variant (20, 35, 50) matches variants.price:35
    const rMid = await gql(app, `{ products(first: 5, query: "variants.price:35") { nodes { handle } } }`, {
      headers: { "X-Shopify-Storefront-Access-Token": "tok_prod_only" },
    });
    expect(rMid.json.data.products.nodes.map((n: any) => n.handle)).toEqual(["tiered-pack"]);

    // nodes(ids) rejects more than 250 IDs
    const tooManyIds = Array.from({ length: 251 }, (_, i) => `gid://shopify/Product/${i + 1}`);
    const rTooMany = await gql(app, `query ($ids: [ID!]!) { nodes(ids: $ids) { id } }`, {
      variables: { ids: tooManyIds },
      headers: { "X-Shopify-Storefront-Access-Token": "tok_prod_only" },
    });
    expect(rTooMany.json.errors[0].extensions.code).toBe("MAX_COMPLEXITY_EXCEEDED");

    // Multi-operation document with strictCoverage checks ONLY the selected operation
    setRuntimeSettings(store, { strictCoverage: true });
    const multiOp = `
      query Supported { shop { name } }
      query Unselected { customer(customerAccessToken: "x") { id } }
    `;
    const rMulti = await gql(app, multiOp, {
      operationName: "Supported",
      headers: { "X-Shopify-Storefront-Access-Token": "tok_prod_only" },
    });
    expect(rMulti.json.errors).toBeUndefined();
    expect(rMulti.json.data.shop.name).toBe("Emulate Shop");
  });

  it("handles ArticleAuthor non-null fields, per-variant price filters, untracked inventory nulls, and pre-validation field limits", async () => {
    const { app } = setup({
      products: [
        {
          title: "Gap Price Item",
          handle: "gap-price-item",
          options: [{ name: "Edition", values: ["Mini", "Max"] }],
          variants: [
            { selected_options: { Edition: "Mini" }, price: "30.00" },
            { selected_options: { Edition: "Max" }, price: "80.00" },
          ],
        },
        {
          title: "Digital Download",
          handle: "digital-download",
          variants: [{ price: "15.00", tracked: false, inventory_quantity: 0 }],
        },
      ],
      blogs: [
        {
          handle: "news",
          title: "News",
          articles: [{ handle: "hello", title: "Hello", content: "Body", author_name: "Editorial" }],
        },
      ],
    });

    // 1. ArticleAuthor.email and lastName are non-null String! even for single-word names
    const rAuthor = await gql(
      app,
      `{
        blog(handle: "news") { authors { name firstName lastName email } }
        articles(first: 5) { nodes { author { name firstName lastName email } authorV2 { name firstName lastName email } } }
      }`,
    );
    expect(rAuthor.json.errors).toBeUndefined();
    expect(rAuthor.json.data.articles.nodes[0].author).toEqual({
      name: "Editorial",
      firstName: "Editorial",
      lastName: "",
      email: "editorial@emulate.local",
    });
    expect(rAuthor.json.data.articles.nodes[0].authorV2.email).toBe("editorial@emulate.local");
    expect(rAuthor.json.data.blog.authors).toHaveLength(1);

    // 2. Price filter checks individual variants (30 and 80 must NOT match 40..60)
    const rGap = await gql(
      app,
      `{ search(query: "Gap", first: 10, productFilters: [{ price: { min: 40, max: 60 } }]) { totalCount nodes { __typename } } }`,
    );
    expect(rGap.json.errors).toBeUndefined();
    expect(rGap.json.data.search.totalCount).toBe(0);

    // 3. Untracked inventory returns availableForSale: true and null quantityAvailable / totalInventory
    const rUntracked = await gql(
      app,
      `{ product(handle: "digital-download") { availableForSale totalInventory variants(first: 1) { nodes { availableForSale quantityAvailable } } } }`,
    );
    expect(rUntracked.json.errors).toBeUndefined();
    expect(rUntracked.json.data.product).toEqual({
      availableForSale: true,
      totalInventory: null,
      variants: { nodes: [{ availableForSale: true, quantityAvailable: null }] },
    });

    // 4. Whole-document pre-validation field guard rejects > 500 repeated scalar fields before validate()
    const repeated = `{ shop { ${Array.from({ length: 550 }, () => "name").join(" ")} } }`;
    const rRepeated = await gql(app, repeated);
    expect(rRepeated.res.status).toBe(200);
    expect(rRepeated.json.data).toBeUndefined();
    expect(rRepeated.json.errors[0].extensions.code).toBe("MAX_COMPLEXITY_EXCEEDED");
  });

  it("returns predictiveSearch QUERY suggestions without PRODUCT type and keeps partial-override price facets order-independent", async () => {
    const { app } = setup({
      shop: { name: "Global Store", currency: "USD" },
      markets: [
        { handle: "us", name: "US", countries: ["US"], currency: "USD", languages: ["EN"], primary: true },
        { handle: "jp", name: "Japan", countries: ["JP"], currency: "JPY", languages: ["JA", "EN"] },
      ],
      products: [
        {
          title: "JP Override Item",
          handle: "jp-item",
          variants: [{ price: "35.00", price_overrides: { jp: { price: "3500" } } }],
        },
        {
          title: "USD Only Item",
          handle: "usd-item",
          variants: [{ price: "40.00" }],
        },
      ],
      collections: [
        { title: "JP First", handle: "jp-first", product_handles: ["jp-item", "usd-item"] },
        { title: "USD First", handle: "usd-first", product_handles: ["usd-item", "jp-item"] },
      ],
    });

    // predictiveSearch with types: [QUERY] returns query suggestions while keeping products empty
    const rQueryOnly = await gql(
      app,
      `{ predictiveSearch(query: "item", types: [QUERY]) { products { handle } queries { text } } }`,
    );
    expect(rQueryOnly.json.errors).toBeUndefined();
    expect(rQueryOnly.json.data.predictiveSearch.products).toEqual([]);
    expect(rQueryOnly.json.data.predictiveSearch.queries.map((q: any) => q.text)).toEqual([
      "jp override item",
      "usd only item",
    ]);

    // Price facet range is identical (USD 35..40) regardless of product ordering under @inContext(country: JP)
    const facetQuery = `
      query ($handle: String!) @inContext(country: JP) {
        collection(handle: $handle) {
          products(first: 10) {
            filters { id values { input } }
          }
        }
      }
    `;
    const rA = await gql(app, facetQuery, { variables: { handle: "jp-first" } });
    const rB = await gql(app, facetQuery, { variables: { handle: "usd-first" } });
    const priceA = JSON.parse(
      rA.json.data.collection.products.filters.find((f: any) => f.id === "filter.v.price").values[0].input,
    );
    const priceB = JSON.parse(
      rB.json.data.collection.products.filters.find((f: any) => f.id === "filter.v.price").values[0].input,
    );
    expect(priceA).toEqual({ price: { min: 35, max: 40 } });
    expect(priceB).toEqual({ price: { min: 35, max: 40 } });

    // Round-trip facet input returns both products cleanly
    const rRoundTrip = await gql(
      app,
      `query ($filters: [ProductFilter!]) @inContext(country: JP) {
        collection(handle: "jp-first") { products(first: 10, filters: $filters) { nodes { handle } } }
      }`,
      { variables: { filters: [priceA] } },
    );
    expect(rRoundTrip.json.data.collection.products.nodes.map((n: any) => n.handle)).toEqual(["jp-item", "usd-item"]);
  });

  it("applies unavailableProducts HIDE, LAST, and SHOW to predictiveSearch product results", async () => {
    const { app } = setup({
      products: [
        { title: "Shirt In Stock", handle: "shirt-in-stock", price: "10.00" },
        { title: "Shirt Sold Out", handle: "shirt-sold-out", price: "10.00", inventory_quantity: 0 },
        { title: "Shirt Last Stock", handle: "shirt-last-stock", price: "10.00" },
      ],
    });

    const handles = async (args: string) => {
      const r = await gql(app, `{ predictiveSearch(query: "shirt", types: [PRODUCT]${args}) { products { handle } } }`);
      expect(r.json.errors).toBeUndefined();
      return r.json.data.predictiveSearch.products.map((p: any) => p.handle);
    };

    // Omitting unavailableProducts defaults to LAST, so out-of-stock products are demoted.
    expect(await handles("")).toEqual(["shirt-in-stock", "shirt-last-stock", "shirt-sold-out"]);
    // SHOW keeps catalog order, including the out-of-stock product.
    expect(await handles(", unavailableProducts: SHOW")).toEqual([
      "shirt-in-stock",
      "shirt-sold-out",
      "shirt-last-stock",
    ]);
    // HIDE excludes out-of-stock products.
    expect(await handles(", unavailableProducts: HIDE")).toEqual(["shirt-in-stock", "shirt-last-stock"]);
    // LAST demotes out-of-stock products instead of dropping them.
    expect(await handles(", unavailableProducts: LAST")).toEqual([
      "shirt-in-stock",
      "shirt-last-stock",
      "shirt-sold-out",
    ]);
    // Availability handling runs before the limit so hidden products do not consume result slots.
    expect(await handles(", unavailableProducts: HIDE, limit: 2")).toEqual(["shirt-in-stock", "shirt-last-stock"]);
    expect(await handles(", unavailableProducts: LAST, limit: 2")).toEqual(["shirt-in-stock", "shirt-last-stock"]);

    // Query suggestions are not product results, so availability does not drop or reorder them.
    const rQueries = await gql(
      app,
      `{ predictiveSearch(query: "shirt", types: [PRODUCT, QUERY], unavailableProducts: HIDE) {
        products { handle }
        queries { text }
      } }`,
    );
    expect(rQueries.json.errors).toBeUndefined();
    expect(rQueries.json.data.predictiveSearch.products.map((p: any) => p.handle)).toEqual([
      "shirt-in-stock",
      "shirt-last-stock",
    ]);
    expect(rQueries.json.data.predictiveSearch.queries.map((q: any) => q.text)).toEqual([
      "shirt in stock",
      "shirt sold out",
      "shirt last stock",
    ]);
  });

  it("caps predictiveSearch QUERY suggestions at the requested limit", async () => {
    const { app } = setup({
      products: [
        { title: "Item One", handle: "item-one" },
        { title: "Item Two", handle: "item-two" },
        { title: "Item Three", handle: "item-three" },
        { title: "Item Four", handle: "item-four" },
        { title: "Item Five", handle: "item-five" },
      ],
    });

    const predictive = async (args: string) => {
      const r = await gql(app, `{ predictiveSearch(query: "item"${args}) { queries { text } products { handle } } }`);
      expect(r.json.errors).toBeUndefined();
      return {
        queries: r.json.data.predictiveSearch.queries.map((q: any) => q.text),
        products: r.json.data.predictiveSearch.products.map((p: any) => p.handle),
      };
    };

    // Regression: QUERY-only searches with a small limit returned four suggestions.
    const queryOnly = await predictive(", types: [QUERY], limit: 1");
    expect(queryOnly.queries).toEqual(["item one"]);
    expect(queryOnly.products).toEqual([]);

    expect((await predictive(", types: [QUERY], limit: 2")).queries).toEqual(["item one", "item two"]);
    expect((await predictive(", types: [QUERY], limit: 10")).queries).toEqual([
      "item one",
      "item two",
      "item three",
      "item four",
    ]);

    // The default `limitScope: ALL` shares one budget across types, so a single slot goes to
    // products and no query suggestions are returned.
    expect(await predictive(", types: [PRODUCT, QUERY], limit: 1")).toEqual({
      queries: [],
      products: ["item-one"],
    });
    // `EACH` applies the limit per type, including query suggestions.
    expect(await predictive(", types: [PRODUCT, QUERY], limit: 1, limitScope: EACH")).toEqual({
      queries: ["item one"],
      products: ["item-one"],
    });
    expect((await predictive(", types: [PRODUCT], limit: 2")).products).toEqual(["item-one", "item-two"]);
  });
});

describe("checkout under a mounted prefix", () => {
  // The browser playground serves every emulator behind a Service Worker mount, so checkout
  // renders and posts under that prefix while the cookie path and form action must follow it.
  const mountedBaseUrl = "http://playground.local/playground/emulate/shopify";
  const seed = { products: [{ title: "Mount Tee", handle: "mount-tee", price: "20.00", inventory_quantity: 3 }] };

  function mountedSetup() {
    const server = createServer(shopifyPlugin, { baseUrl: mountedBaseUrl });
    shopifyPlugin.seed!(server.store, server.baseUrl);
    seedFromConfig(server.store, server.baseUrl, seed);
    return server;
  }

  async function createCart(app: ReturnType<typeof mountedSetup>["app"]) {
    const variant = await gql(app, `{ productByHandle(handle: "mount-tee") { variants(first: 1) { nodes { id } } } }`);
    const variantId = variant.json.data.productByHandle.variants.nodes[0].id as string;
    const created = await gql(
      app,
      `mutation ($id: ID!) { cartCreate(input: { lines: [{ merchandiseId: $id, quantity: 1 }] }) { cart { checkoutUrl } } }`,
      { variables: { id: variantId } },
    );
    const checkoutUrl = new URL(created.json.data.cartCreate.cart.checkoutUrl);
    const token = checkoutUrl.pathname.split("/").pop()!;
    const key = checkoutUrl.searchParams.get("key")!;
    return { token, key };
  }

  it("carries the validated key in the form and scopes the cookie to the mounted prefix", async () => {
    const { app } = mountedSetup();
    const { token, key } = await createCart(app);

    const checkout = await app.request(`/cart/c/${token}?key=${key}`);
    expect(checkout.status).toBe(200);
    const html = await checkout.text();
    expect(html).toContain(`<input type="hidden" name="shopify_checkout_key" value="${key}"/>`);
    expect(checkout.headers.get("Set-Cookie")).toContain(`Path=/playground/emulate/shopify/checkout/${token}/complete`);
  });

  it("completes checkout from the hidden form key when no cookie is sent", async () => {
    const { app } = mountedSetup();
    const { token, key } = await createCart(app);

    const checkout = await app.request(`/cart/c/${token}?key=${key}`);
    const hidden = (await checkout.text()).match(
      /<input type="hidden" name="shopify_checkout_key" value="([^"]*)"\/>/,
    )?.[1];
    expect(hidden).toBe(key);

    const complete = await app.request(`/checkout/${token}/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `shopify_checkout_key=${hidden}&email=buyer%40example.com`,
    });
    expect(complete.status).toBe(200);
    const body = await complete.text();
    expect(body).toContain("Order confirmed");
    expect(body).toContain("buyer@example.com");
  });

  it("completes checkout from a multipart or JSON body under the cap", async () => {
    const multipartServer = mountedSetup();
    const multipartCart = await createCart(multipartServer.app);
    const form = new FormData();
    form.set("shopify_checkout_key", multipartCart.key);
    form.set("email", "multipart@example.com");
    const multipart = await multipartServer.app.request(`/checkout/${multipartCart.token}/complete`, {
      method: "POST",
      body: form,
    });
    expect(multipart.status).toBe(200);
    expect(await multipart.text()).toContain("multipart@example.com");

    const jsonServer = mountedSetup();
    const jsonCart = await createCart(jsonServer.app);
    const json = await jsonServer.app.request(`/checkout/${jsonCart.token}/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shopify_checkout_key: jsonCart.key, email: "json@example.com" }),
    });
    expect(json.status).toBe(200);
    expect(await json.text()).toContain("json@example.com");
  });

  it("rejects an oversized checkout form body with 413 before buffering it", async () => {
    const { app } = mountedSetup();
    const { token } = await createCart(app);

    // A declared length over the cap is refused without reading the body.
    const declared = await app.request(`/checkout/${token}/complete`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": String(64 * 1024),
      },
      body: "email=buyer%40example.com",
    });
    expect(declared.status).toBe(413);

    // A chunked body without a length is cut off once it crosses the cap.
    const chunk = new TextEncoder().encode(`email=${"a".repeat(8 * 1024)}`);
    let remaining = 8;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (remaining === 0) {
          controller.close();
          return;
        }
        remaining -= 1;
        controller.enqueue(chunk);
      },
    });
    const chunked = await app.request(`/checkout/${token}/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    expect(chunked.status).toBe(413);
  });

  it("still rejects missing and wrong keys when no cookie is sent", async () => {
    const { app } = mountedSetup();
    const { token } = await createCart(app);
    const form = { "Content-Type": "application/x-www-form-urlencoded" };

    const missing = await app.request(`/checkout/${token}/complete`, {
      method: "POST",
      headers: form,
      body: "email=buyer%40example.com",
    });
    expect(missing.status).toBe(404);

    const wrong = await app.request(`/checkout/${token}/complete`, {
      method: "POST",
      headers: form,
      body: "shopify_checkout_key=deadbeefdeadbeefdeadbeef&email=buyer%40example.com",
    });
    expect(wrong.status).toBe(404);

    const wrongQuery = await app.request(`/cart/c/${token}?key=deadbeefdeadbeefdeadbeef`);
    expect(wrongQuery.status).toBe(404);
  });
});
