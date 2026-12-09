import { createServer } from "@emulators/core";
import { describe, expect, it } from "vitest";
import { chargeWork, MAX_RUNTIME_WORK_UNITS, type ExecutionTrackerContext } from "../graphql/attach-resolvers.js";
import { seedFromConfig, shopifyPlugin } from "../index.js";
import { getShopifyStore } from "../store/collections.js";
import type { StorefrontContext } from "../storefront/context.js";
import { mutationResolvers } from "../storefront/resolvers/mutation.js";

function setup(seed?: Parameters<typeof seedFromConfig>[2]) {
  const server = createServer(shopifyPlugin, { baseUrl: "http://localhost:4016" });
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

const LIMIT_MESSAGE = "greater than the maximum allowed of 250";

function seedWithProduct() {
  return setup({
    products: [
      {
        title: "Limit Tee",
        handle: "limit-tee",
        price: "10.00",
        inventory_quantity: 500,
        metafields: [
          { namespace: "custom", key: "public_field", value: "public-value" },
          { namespace: "custom", key: "private_field", value: "private-value", storefront_access: "NONE" },
        ],
      },
    ],
    collections: [{ title: "All", handle: "all", product_handles: ["limit-tee"] }],
    discounts: [{ code: "SAVE10", kind: "PERCENTAGE", value: 10 }],
  });
}

async function firstVariant(app: ReturnType<typeof setup>["app"], handle = "limit-tee"): Promise<string> {
  const r = await gql(app, `query ($h: String!) { product(handle: $h) { variants(first: 1) { nodes { id } } } }`, {
    variables: { h: handle },
  });
  return r.json.data.product.variants.nodes[0].id as string;
}

describe("list argument limits and request work budgets", () => {
  it("rejects 251 metafield identifiers passed as a variable before execution", async () => {
    const { app } = seedWithProduct();
    const ids = Array.from({ length: 251 }, () => ({ key: "public_field" }));

    const r = await gql(
      app,
      `query ($ids: [HasMetafieldsIdentifier!]!) { shop { metafields(identifiers: $ids) { key } } }`,
      { variables: { ids } },
    );

    expect(r.json.data).toBeUndefined();
    expect(r.json.errors[0].extensions.code).toBe("MAX_COMPLEXITY_EXCEEDED");
    expect(r.json.errors[0].message).toContain("251");
    expect(r.json.errors[0].message).toContain(LIMIT_MESSAGE);
  });

  it("rejects 251-item literal identifier lists and 251-item variable defaults", async () => {
    const { app } = seedWithProduct();
    const literal = Array.from({ length: 251 }, () => '{ key: "public_field" }').join(", ");

    const rLiteral = await gql(app, `{ shop { metafields(identifiers: [${literal}]) { key } } }`);
    expect(rLiteral.json.data).toBeUndefined();
    expect(rLiteral.json.errors[0].extensions.code).toBe("MAX_COMPLEXITY_EXCEEDED");
    expect(rLiteral.json.errors[0].message).toContain(LIMIT_MESSAGE);

    const defaultList = Array.from({ length: 251 }, () => '{ key: "public_field" }').join(", ");
    const rDefault = await gql(
      app,
      `query ($ids: [HasMetafieldsIdentifier!]! = [${defaultList}]) { shop { metafields(identifiers: $ids) { key } } }`,
      { variables: {} },
    );
    expect(rDefault.json.data).toBeUndefined();
    expect(rDefault.json.errors[0].extensions.code).toBe("MAX_COMPLEXITY_EXCEEDED");
    expect(rDefault.json.errors[0].message).toContain(LIMIT_MESSAGE);
  });

  it("resolves 250 metafield identifiers in input order while hiding non-public definitions", async () => {
    const { app } = seedWithProduct();
    const ids = Array.from({ length: 250 }, (_, i) => {
      if (i % 3 === 0) return { key: "public_field" };
      if (i % 3 === 1) return { key: "private_field" };
      return { key: `missing_${i}` };
    });

    const r = await gql(
      app,
      `query ($ids: [HasMetafieldsIdentifier!]!, $h: String!) {
        product(handle: $h) {
          listed: metafields(identifiers: $ids) { key value }
        }
      }`,
      { variables: { ids, h: "limit-tee" } },
    );

    expect(r.json.errors).toBeUndefined();
    const listed = r.json.data.product.listed as Array<{ key: string; value: string } | null>;
    expect(listed).toHaveLength(250);
    expect(listed.filter((entry) => entry !== null)).toHaveLength(84);
    expect(listed.map((entry) => entry?.key ?? null)).toEqual(
      ids.map((ident) => (ident.key === "public_field" ? "public_field" : null)),
    );
    expect(listed[0]).toEqual({ key: "public_field", value: "public-value" });
    expect(listed[1]).toBeNull();
  });

  it("rejects a product page whose aliased metafield lists push the expanded cost over budget", async () => {
    const { app } = seedWithProduct();
    const ids = Array.from({ length: 250 }, () => ({ key: "public_field" }));

    const r = await gql(
      app,
      `query ($ids: [HasMetafieldsIdentifier!]!) {
        products(first: 250) {
          nodes {
            a: metafields(identifiers: $ids) { key }
            b: metafields(identifiers: $ids) { key }
          }
        }
      }`,
      { variables: { ids } },
    );

    expect(r.json.data).toBeUndefined();
    expect(r.json.errors[0].extensions.code).toBe("MAX_COMPLEXITY_EXCEEDED");
    expect(r.json.errors[0].message).toContain("cost");
  });

  it("rejects a large shared id variable across many aliases quickly", async () => {
    const { app } = seedWithProduct();
    const ids = Array.from({ length: 87_000 }, (_, i) => i + 1);
    const aliases = Array.from({ length: 33 }, (_, i) => `n${i}: nodes(ids: $ids) { __typename }`).join("\n");

    const started = Date.now();
    const r = await gql(app, `query ($ids: [ID!]!) {\n${aliases}\n}`, { variables: { ids } });
    const elapsed = Date.now() - started;

    expect(r.json.data).toBeUndefined();
    expect(r.json.errors[0].extensions.code).toBe("MAX_COMPLEXITY_EXCEEDED");
    expect(elapsed).toBeLessThan(1_000);
  });

  it("treats a non-array list variable value as a single item", async () => {
    const { app } = seedWithProduct();
    const listed = await gql(app, `{ products(first: 1) { nodes { id } } }`);
    const productId = listed.json.data.products.nodes[0].id as string;

    const r = await gql(app, `query ($ids: [ID!]!) { nodes(ids: $ids) { id } }`, {
      variables: { ids: productId },
    });

    expect(r.json.errors).toBeUndefined();
    expect(r.json.data.nodes).toEqual([{ id: productId }]);
  });

  it("rejects oversized list arguments on every list-taking field before execution", async () => {
    const { app } = seedWithProduct();
    const variantId = await firstVariant(app);
    const over = <T>(make: () => T) => Array.from({ length: 251 }, make);

    const created = await gql(
      app,
      `mutation ($id: ID!) {
        cartCreate(input: { lines: [{ merchandiseId: $id, quantity: 1 }] }) { cart { id } userErrors { code } }
      }`,
      { variables: { id: variantId } },
    );
    const cartId = created.json.data.cartCreate.cart.id as string;

    const cases: Array<{ name: string; query: string; variables: Record<string, unknown> }> = [
      {
        name: "search types",
        query: `query ($types: [SearchType!]) { search(query: "", types: $types, first: 1) { nodes { __typename } } }`,
        variables: { types: over(() => "PRODUCT") },
      },
      {
        name: "search productFilters",
        query: `query ($filters: [ProductFilter!]) { search(query: "", productFilters: $filters, first: 1) { nodes { __typename } } }`,
        variables: { filters: over(() => ({ available: true })) },
      },
      {
        name: "collection products filters",
        query: `query ($h: String!, $filters: [ProductFilter!]) {
          collection(handle: $h) { products(filters: $filters) { nodes { id } } }
        }`,
        variables: { h: "all", filters: over(() => ({ available: true })) },
      },
      {
        name: "variantBySelectedOptions",
        query: `query ($h: String!, $options: [SelectedOptionInput!]!) {
          product(handle: $h) { variantBySelectedOptions(selectedOptions: $options) { id } }
        }`,
        variables: { h: "limit-tee", options: over(() => ({ name: "Color", value: "Red" })) },
      },
      {
        name: "adjacentVariants",
        query: `query ($h: String!, $options: [SelectedOptionInput!]!) {
          product(handle: $h) { adjacentVariants(selectedOptions: $options) { id } }
        }`,
        variables: { h: "limit-tee", options: over(() => ({ name: "Color", value: "Red" })) },
      },
      {
        name: "predictiveSearch searchableFields",
        query: `query ($fields: [SearchableField!]) {
          predictiveSearch(query: "tee", searchableFields: $fields) { products { id } }
        }`,
        variables: { fields: over(() => "TITLE") },
      },
      {
        name: "cartCreate lines",
        query: `mutation ($lines: [CartLineInput!]) {
          cartCreate(input: { lines: $lines }) { cart { id } userErrors { code } }
        }`,
        variables: { lines: over(() => ({ merchandiseId: variantId, quantity: 1 })) },
      },
      {
        name: "cartLinesRemove lineIds",
        query: `mutation ($cartId: ID!, $lineIds: [ID!]) {
          cartLinesRemove(cartId: $cartId, lineIds: $lineIds) { cart { id } userErrors { code } }
        }`,
        variables: { cartId, lineIds: over(() => "gid://shopify/CartLine/1") },
      },
      {
        name: "cartDiscountCodesUpdate discountCodes",
        query: `mutation ($cartId: ID!, $codes: [String!]!) {
          cartDiscountCodesUpdate(cartId: $cartId, discountCodes: $codes) { cart { id } userErrors { code } }
        }`,
        variables: { cartId, codes: over(() => "SAVE10") },
      },
      {
        name: "cartAttributesUpdate attributes",
        query: `mutation ($cartId: ID!, $attributes: [AttributeInput!]!) {
          cartAttributesUpdate(cartId: $cartId, attributes: $attributes) { cart { id } userErrors { code } }
        }`,
        variables: { cartId, attributes: over(() => ({ key: "k", value: "v" })) },
      },
    ];

    for (const testCase of cases) {
      const r = await gql(app, testCase.query, { variables: testCase.variables });
      expect(r.json.data, testCase.name).toBeUndefined();
      expect(r.json.errors[0].extensions.code, testCase.name).toBe("MAX_COMPLEXITY_EXCEEDED");
    }
  });

  it("still returns domain userErrors for a cart line with 51 attributes", async () => {
    const { app } = seedWithProduct();
    const variantId = await firstVariant(app);
    const attributes = Array.from({ length: 51 }, (_, i) => ({ key: `attr-${i}`, value: `${i}` }));

    const r = await gql(
      app,
      `mutation ($id: ID!, $attributes: [AttributeInput!]) {
        cartCreate(input: { lines: [{ merchandiseId: $id, quantity: 1, attributes: $attributes }] }) {
          cart { id }
          userErrors { code field message }
        }
      }`,
      { variables: { id: variantId, attributes } },
    );

    expect(r.json.errors).toBeUndefined();
    expect(r.json.data.cartCreate.cart).toBeNull();
    expect(r.json.data.cartCreate.userErrors[0].code).toBe("INVALID");
  });

  it("chargeWork throws once the runtime work budget is exceeded", () => {
    const ctx = { workUnits: 0 } as ExecutionTrackerContext;

    chargeWork(ctx, 0);
    chargeWork(ctx, -10);
    chargeWork(ctx, Number.NaN);
    expect(ctx.workUnits).toBe(0);

    chargeWork(ctx, 1.2);
    expect(ctx.workUnits).toBe(2);

    chargeWork(ctx, MAX_RUNTIME_WORK_UNITS - 2);
    expect(ctx.workUnits).toBe(MAX_RUNTIME_WORK_UNITS);

    let caught: unknown;
    try {
      chargeWork(ctx, 1);
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({
      message: `Query execution exceeded maximum work budget of ${MAX_RUNTIME_WORK_UNITS}.`,
      extensions: { code: "MAX_COMPLEXITY_EXCEEDED" },
    });
  });

  it("memoizes cart pricing across aliased cost fields in one request", async () => {
    const { app } = seedWithProduct();
    const variantId = await firstVariant(app);

    const created = await gql(
      app,
      `mutation ($id: ID!) {
        cartCreate(input: { lines: [{ merchandiseId: $id, quantity: 2 }], discountCodes: ["SAVE10"] }) {
          cart { id }
          userErrors { code }
        }
      }`,
      { variables: { id: variantId } },
    );
    const cartId = created.json.data.cartCreate.cart.id as string;

    const costFields = Array.from(
      { length: 10 },
      (_, i) => `c${i}: cost { subtotalAmount { amount } totalAmount { amount } }`,
    ).join("\n");
    const r = await gql(app, `query ($id: ID!) { cart(id: $id) { ${costFields} } }`, { variables: { id: cartId } });

    expect(r.json.errors).toBeUndefined();
    const totals = Array.from({ length: 10 }, (_, i) => r.json.data.cart[`c${i}`]);
    expect(totals).toHaveLength(10);
    for (const entry of totals) {
      expect(entry).toEqual({ subtotalAmount: { amount: "20.0" }, totalAmount: { amount: "18.0" } });
    }
  });

  it("does not charge list weight for declared but omitted scalar variables", async () => {
    const { app } = seedWithProduct();
    const aliases = Array.from(
      { length: 120 },
      (_, i) => `a${i}: products(first: 1, after: $after, query: $query) { nodes { id } }`,
    ).join("\n");

    const r = await gql(app, `query ($after: String, $query: String) {\n${aliases}\n}`);

    expect(r.json.errors).toBeUndefined();
    expect(Object.keys(r.json.data)).toHaveLength(120);
  });

  it("rejects a mutation on budget exhaustion before writing the cart", async () => {
    const server = seedWithProduct();
    const variantId = await firstVariant(server.app);

    const created = await gql(
      server.app,
      `mutation ($id: ID!) {
        cartCreate(input: { lines: [{ merchandiseId: $id, quantity: 1 }] }) { cart { id } userErrors { code } }
      }`,
      { variables: { id: variantId } },
    );
    const cartId = created.json.data.cartCreate.cart.id as string;
    const ss = getShopifyStore(server.store);
    const snapshot = JSON.stringify(ss.carts.all());

    const ctx = {
      store: server.store,
      auth: {},
      unimplemented: new Set<string>(),
      resolverCalls: 0,
      workUnits: MAX_RUNTIME_WORK_UNITS,
    } as unknown as StorefrontContext;

    const expectRejected = (call: () => unknown) => {
      let caught: unknown;
      try {
        call();
      } catch (err) {
        caught = err;
      }
      expect(caught).toMatchObject({ extensions: { code: "MAX_COMPLEXITY_EXCEEDED" } });
    };

    expectRejected(() =>
      mutationResolvers.Mutation.cartCreate(
        null,
        { input: { lines: [{ merchandiseId: variantId }] } },
        ctx,
        {} as never,
      ),
    );
    expect(JSON.stringify(ss.carts.all())).toBe(snapshot);

    expectRejected(() =>
      mutationResolvers.Mutation.cartBuyerIdentityUpdate(
        null,
        { cartId, buyerIdentity: { countryCode: "US" } },
        ctx,
        {} as never,
      ),
    );
    expect(JSON.stringify(ss.carts.all())).toBe(snapshot);
  });
});
