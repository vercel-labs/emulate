import { buildSchema, execute, parse } from "graphql";
import { createServer } from "@emulators/core";
import { describe, expect, it } from "vitest";
import { seedFromConfig, shopifyPlugin } from "../index.js";
import { completeCartCheckout, CART_LINE_ID_MAX_BYTES } from "../domain/cart.js";
import { getVariantQuantityAvailable } from "../domain/catalog.js";
import { attachResolvers, type ExecutionTrackerContext } from "../graphql/attach-resolvers.js";
import {
  MAX_RESPONSE_BYTES,
  MAX_RESPONSE_DEPTH,
  RESPONSE_BUDGET_MESSAGE,
  UnsupportedResponseValueError,
  measureJsonBytesWithinBudget,
} from "../graphql/response-budget.js";
import { getShopifyStore } from "../store/collections.js";

function setup(seed?: Parameters<typeof seedFromConfig>[2]) {
  const server = createServer(shopifyPlugin, { baseUrl: "http://localhost:4017" });
  shopifyPlugin.seed!(server.store, server.baseUrl);
  if (seed) {
    seedFromConfig(server.store, server.baseUrl, seed);
  }
  return server;
}

async function gql(
  app: ReturnType<typeof setup>["app"],
  query: string,
  opts: { variables?: Record<string, unknown> } = {},
) {
  const res = await app.request("/api/2026-10/graphql.json", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables: opts.variables }),
  });
  const text = await res.text();
  return { res, text, json: JSON.parse(text) as Record<string, any> };
}

function seedWithProduct(descriptionHtml = "A plain tee.") {
  return setup({
    products: [
      {
        title: "Bound Tee",
        handle: "bound-tee",
        price: "10.00",
        description_html: descriptionHtml,
        inventory_quantity: 100,
      },
    ],
  });
}

const CREATE_CART = `mutation { cartCreate(input: { note: "hello" }) { cart { id note buyerIdentity { email } } userErrors { code message } } }`;

async function firstVariant(app: ReturnType<typeof setup>["app"]): Promise<string> {
  const r = await gql(app, `{ product(handle: "bound-tee") { variants(first: 1) { nodes { id } } } }`);
  return r.json.data.product.variants.nodes[0].id as string;
}

/** Builds a string of exactly `bytes` UTF-8 bytes after `prefix`, using multibyte code points. */
function stringOfBytes(prefix: string, bytes: number): string {
  let value = prefix;
  let used = Buffer.byteLength(prefix, "utf8");
  while (used + 3 <= bytes) {
    value += "日";
    used += 3;
  }
  while (used + 2 <= bytes) {
    value += "é";
    used += 2;
  }
  if (used < bytes) {
    value += "a";
    used += 1;
  }
  if (used !== bytes) throw new Error(`cannot build a ${bytes}-byte string`);
  return value;
}

/** Builds a JSON payload whose serialized size is exactly `bytes`. */
function payloadOfBytes(bytes: number): { s: string } {
  const overhead = Buffer.byteLength(JSON.stringify({ s: "" }), "utf8");
  return { s: stringOfBytes("", bytes - overhead) };
}

describe("cart scalar input bounds", () => {
  it("rejects an oversized buyerIdentity email at creation before storing the cart", async () => {
    const server = seedWithProduct();
    const before = getShopifyStore(server.store).carts.all().length;

    const r = await gql(
      server.app,
      `mutation ($email: String!) {
        cartCreate(input: { buyerIdentity: { email: $email } }) {
          cart { id }
          userErrors { code field message }
        }
      }`,
      { variables: { email: `${"a".repeat(250)}@example.com` } },
    );

    expect(r.json.data.cartCreate.cart).toBeNull();
    expect(r.json.data.cartCreate.userErrors[0].code).toBe("INVALID");
    expect(r.json.data.cartCreate.userErrors[0].field).toEqual(["input", "buyerIdentity", "email"]);
    expect(r.json.data.cartCreate.userErrors[0].message).toContain("cannot exceed");
    expect(getShopifyStore(server.store).carts.all()).toHaveLength(before);
  });

  it("rejects oversized buyer identity, note, attribute, and discount code updates without storing them", async () => {
    const server = seedWithProduct();
    const created = await gql(server.app, CREATE_CART);
    const cartId = created.json.data.cartCreate.cart.id as string;

    const email = await gql(
      server.app,
      `mutation ($id: ID!, $email: String!) {
        cartBuyerIdentityUpdate(cartId: $id, buyerIdentity: { email: $email }) {
          cart { id buyerIdentity { email } }
          userErrors { code field message }
        }
      }`,
      { variables: { id: cartId, email: `${"b".repeat(260)}@example.com` } },
    );
    expect(email.json.data.cartBuyerIdentityUpdate.userErrors[0].code).toBe("INVALID");
    expect(email.json.data.cartBuyerIdentityUpdate.cart.buyerIdentity.email).toBeNull();

    const phone = await gql(
      server.app,
      `mutation ($id: ID!, $phone: String!) {
        cartBuyerIdentityUpdate(cartId: $id, buyerIdentity: { phone: $phone }) {
          cart { id }
          userErrors { code field message }
        }
      }`,
      { variables: { id: cartId, phone: "1".repeat(80) } },
    );
    expect(phone.json.data.cartBuyerIdentityUpdate.userErrors[0].field).toEqual(["buyerIdentity", "phone"]);

    const note = await gql(
      server.app,
      `mutation ($id: ID!, $note: String!) {
        cartNoteUpdate(cartId: $id, note: $note) { cart { id note } userErrors { code field message } }
      }`,
      { variables: { id: cartId, note: "x".repeat(5001) } },
    );
    expect(note.json.data.cartNoteUpdate.userErrors[0].code).toBe("NOTE_TOO_LONG");
    expect(note.json.data.cartNoteUpdate.cart.note).toBe("hello");

    const attributes = await gql(
      server.app,
      `mutation ($id: ID!, $attributes: [AttributeInput!]!) {
        cartAttributesUpdate(cartId: $id, attributes: $attributes) {
          cart { id }
          userErrors { code field message }
        }
      }`,
      { variables: { id: cartId, attributes: [{ key: "size", value: "x".repeat(1025) }] } },
    );
    expect(attributes.json.data.cartAttributesUpdate.userErrors[0].code).toBe("INVALID");

    const codes = await gql(
      server.app,
      `mutation ($id: ID!, $codes: [String!]!) {
        cartDiscountCodesUpdate(cartId: $id, discountCodes: $codes) {
          cart { id }
          userErrors { code field message }
        }
      }`,
      { variables: { id: cartId, codes: ["c".repeat(256)] } },
    );
    expect(codes.json.data.cartDiscountCodesUpdate.userErrors[0].code).toBe("INVALID");

    const stored = getShopifyStore(server.store).carts.all()[0]!;
    expect(stored.note).toBe("hello");
    expect(stored.buyer_identity.email).toBeNull();
    expect(stored.buyer_identity.phone).toBeNull();
    expect(stored.attributes).toEqual([]);
    expect(stored.discount_codes).toEqual([]);
  });

  it("keeps normal cart mutations and queries working", async () => {
    const server = seedWithProduct();

    const created = await gql(server.app, CREATE_CART);
    expect(created.json.data.cartCreate.userErrors).toEqual([]);
    const cartId = created.json.data.cartCreate.cart.id as string;
    expect(created.json.data.cartCreate.cart.note).toBe("hello");

    const updated = await gql(
      server.app,
      `mutation ($id: ID!) {
        cartBuyerIdentityUpdate(cartId: $id, buyerIdentity: { email: "buyer@example.com" }) {
          cart { id buyerIdentity { email countryCode } }
          userErrors { code }
        }
      }`,
      { variables: { id: cartId } },
    );
    expect(updated.json.data.cartBuyerIdentityUpdate.userErrors).toEqual([]);
    expect(updated.json.data.cartBuyerIdentityUpdate.cart.buyerIdentity.email).toBe("buyer@example.com");

    const queried = await gql(
      server.app,
      `query ($id: ID!) {
        cart(id: $id) { id note buyerIdentity { email } }
      }`,
      { variables: { id: cartId } },
    );
    expect(queried.json.data.cart.note).toBe("hello");
    expect(queried.json.data.cart.buyerIdentity.email).toBe("buyer@example.com");
  });
});

describe("incremental response byte budget", () => {
  it("rejects 400 aliased selections of a large stored string without materializing the payload", async () => {
    const bigValue = "z".repeat(20_000);
    const server = seedWithProduct(`<p>${bigValue}</p>`);
    const aliases = Array.from({ length: 400 }, (_, index) => `d${index}: descriptionHtml`).join("\n");

    const r = await gql(server.app, `{ product(handle: "bound-tee") { ${aliases} } }`);

    expect(r.res.status).toBe(200);
    expect(r.json.data).toBeUndefined();
    expect(r.json.errors).toHaveLength(1);
    expect(r.json.errors[0].extensions.code).toBe("MAX_COMPLEXITY_EXCEEDED");
    expect(r.json.errors[0].message).toBe(RESPONSE_BUDGET_MESSAGE);
    // The rejection envelope is tiny; the 400 requested copies of the stored string never became
    // one serialized payload.
    expect(r.text.length).toBeLessThan(2_000);
    expect(400 * Buffer.byteLength(`<p>${bigValue}</p>`, "utf8")).toBeGreaterThan(MAX_RESPONSE_BYTES);
  });

  it("stops invoking domain resolvers once the incremental budget is exhausted", async () => {
    const server = seedWithProduct();
    const schema = buildSchema(`type Query { item: Item! } type Item { text: String! }`);
    const storedText = "z".repeat(20_000);
    let resolverReads = 0;

    attachResolvers(schema, {
      resolvers: {
        Query: { item: () => ({}) },
        Item: {
          text: () => {
            resolverReads += 1;
            return storedText;
          },
        },
      },
      typeResolvers: {},
    });

    const aliases = Array.from({ length: 400 }, (_, index) => `d${index}: text`).join("\n");
    const contextValue = {
      store: server.store,
      auth: { mode: "tokenless", scopes: new Set<string>() },
      unimplemented: new Set<string>(),
      resolverCalls: 0,
      workUnits: 0,
      responseBytes: 0,
      responseBudgetExhausted: false,
    } as unknown as ExecutionTrackerContext;

    const result = await execute({
      schema,
      document: parse(`{ item { ${aliases} } }`),
      contextValue,
    });

    expect(contextValue.responseBudgetExhausted).toBe(true);
    expect(resolverReads).toBeGreaterThan(0);
    expect(resolverReads).toBeLessThan(400);
    expect(resolverReads).toBeLessThanOrEqual(
      Math.floor(MAX_RESPONSE_BYTES / Buffer.byteLength(storedText, "utf8")) + 1,
    );
    expect(result.data).toBeNull();
    expect(result.errors?.[0]?.message).toBe(RESPONSE_BUDGET_MESSAGE);
  });

  it("does not invoke a later mutation resolver after the budget is exhausted", async () => {
    const server = seedWithProduct();
    const schema = buildSchema(`
      type Query { noop: String }
      type Mutation { first: String second: String! }
    `);
    let secondReads = 0;

    attachResolvers(schema, {
      resolvers: {
        Mutation: {
          first: () => "z".repeat(MAX_RESPONSE_BYTES + 1),
          second: () => {
            secondReads += 1;
            return "ok";
          },
        },
      },
      typeResolvers: {},
    });

    const contextValue = {
      store: server.store,
      auth: { mode: "tokenless", scopes: new Set<string>() },
      unimplemented: new Set<string>(),
      resolverCalls: 0,
      workUnits: 0,
      responseBytes: 0,
      responseBudgetExhausted: false,
    } as unknown as ExecutionTrackerContext;

    const result = await execute({
      schema,
      document: parse(`mutation { first second }`),
      contextValue,
    });

    expect(contextValue.responseBudgetExhausted).toBe(true);
    expect(secondReads).toBe(0);
    expect(result.data).toBeNull();
    expect(result.errors).toHaveLength(2);
    for (const error of result.errors ?? []) {
      expect(error.message).toBe(RESPONSE_BUDGET_MESSAGE);
    }
  });

  it("stops measuring as soon as the budget is passed", () => {
    const shared = "y".repeat(50_000);
    const payload = { data: { product: Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`d${i}`, shared])) } };

    const started = performance.now();
    expect(measureJsonBytesWithinBudget(payload, MAX_RESPONSE_BYTES)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_000);

    expect(400 * shared.length).toBeGreaterThan(MAX_RESPONSE_BYTES);
  });

  it("matches JSON.stringify byte counts for punctuation, escaping, and unicode", () => {
    const values = [
      { data: { shop: { name: "Emulate Demo Store" } } },
      { errors: [{ message: 'quote " backslash \\ newline \n tab \t control \u0001' }] },
      { data: { text: "café ünïcode 日本語 😀" } },
      { data: { list: [1, 2, null, true, false, "x", { nested: ["y"] }] } },
      { data: { empty: {}, list: [], value: null } },
    ];

    for (const value of values) {
      expect(measureJsonBytesWithinBudget(value, 1_000_000)).toBe(Buffer.byteLength(JSON.stringify(value), "utf8"));
    }
  });
});

describe("response budget preflight contract", () => {
  it("rejects cycles with a controlled error instead of a RangeError", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    let caught: unknown;
    try {
      measureJsonBytesWithinBudget(cyclic);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(UnsupportedResponseValueError);
    expect((caught as Error).message).toMatch(/cycle/);
  });

  it("rejects values JSON.stringify would transform or cannot serialize", () => {
    const unsupported = [
      { toJSON: () => "ok" },
      1n,
      new Date(0),
      new Map([["k", "v"]]),
      { value: Number.NaN },
      { value: undefined },
      [undefined],
      () => 1,
      { value: Symbol("s") },
    ];

    for (const value of unsupported) {
      expect(() => measureJsonBytesWithinBudget(value), String(value)).toThrow(UnsupportedResponseValueError);
    }
  });

  it("rejects object and array accessor properties without invoking their getters", () => {
    let reads = 0;
    const getter = () => {
      reads += 1;
      return "ok";
    };

    const object = Object.defineProperty({ plain: "ok" }, "secret", {
      enumerable: true,
      configurable: true,
      get: getter,
    });
    expect(() => measureJsonBytesWithinBudget(object)).toThrow(UnsupportedResponseValueError);
    expect(reads).toBe(0);

    const array = ["plain"];
    Object.defineProperty(array, "0", { enumerable: true, configurable: true, get: getter });
    expect(() => measureJsonBytesWithinBudget(array)).toThrow(UnsupportedResponseValueError);
    expect(reads).toBe(0);
  });

  it("rejects an accessor-backed toJSON hook without invoking the getter", () => {
    let reads = 0;
    const object = Object.defineProperty({}, "toJSON", {
      enumerable: false,
      configurable: true,
      get() {
        reads += 1;
        return () => "serialized";
      },
    });

    expect(() => measureJsonBytesWithinBudget(object)).toThrow(UnsupportedResponseValueError);
    expect(reads).toBe(0);
  });

  it("rejects Array subclasses instead of measuring them", () => {
    class List extends Array<unknown> {}

    expect(() => measureJsonBytesWithinBudget(new List("x"))).toThrow(/plain array/);
  });

  it("bounds nesting depth with a controlled error", () => {
    let deep: unknown = "x";
    for (let index = 0; index < MAX_RESPONSE_DEPTH + 5; index++) {
      deep = [deep];
    }

    expect(() => measureJsonBytesWithinBudget(deep)).toThrow(/nesting depth/);
  });

  it("counts shared acyclic references once per occurrence", () => {
    const shared = { value: "é".repeat(100) };
    const payload = { a: shared, b: shared, list: [shared, shared] };

    const measured = measureJsonBytesWithinBudget(payload, 1_000_000);
    expect(measured).toBe(Buffer.byteLength(JSON.stringify(payload), "utf8"));
    expect(measured).toBeGreaterThan(Buffer.byteLength(JSON.stringify({ a: shared }), "utf8") * 3);
  });

  it("accepts exactly the budget and rejects one multibyte byte over", () => {
    const exact = payloadOfBytes(MAX_RESPONSE_BYTES);
    expect(Buffer.byteLength(JSON.stringify(exact), "utf8")).toBe(MAX_RESPONSE_BYTES);
    expect(measureJsonBytesWithinBudget(exact, MAX_RESPONSE_BYTES)).toBe(MAX_RESPONSE_BYTES);

    const over = payloadOfBytes(MAX_RESPONSE_BYTES + 1);
    expect(over.s.length).toBeLessThan(MAX_RESPONSE_BYTES);
    expect(measureJsonBytesWithinBudget(over, MAX_RESPONSE_BYTES)).toBeNull();
  });
});

describe("cart line id input bounds", () => {
  it("bounds cartLinesUpdate and cartLinesRemove ids before parsing without echoing them", async () => {
    const server = seedWithProduct();
    const created = await gql(server.app, CREATE_CART);
    const cartId = created.json.data.cartCreate.cart.id as string;
    const marker = "LineIdMarker";
    const oversized = `gid://shopify/CartLine/${marker}${"z".repeat(600)}`;

    const updated = await gql(
      server.app,
      `mutation ($id: ID!, $lineId: ID!) {
        cartLinesUpdate(cartId: $id, lines: [{ id: $lineId, quantity: 2 }]) {
          cart { id }
          userErrors { code field message }
        }
      }`,
      { variables: { id: cartId, lineId: oversized } },
    );
    expect(updated.json.data.cartLinesUpdate.userErrors[0].code).toBe("INVALID");
    expect(updated.json.data.cartLinesUpdate.userErrors[0].message).toContain(
      `cannot exceed ${CART_LINE_ID_MAX_BYTES} bytes`,
    );
    expect(updated.text).not.toContain(marker);

    const removed = await gql(
      server.app,
      `mutation ($id: ID!, $lineId: ID!) {
        cartLinesRemove(cartId: $id, lineIds: [$lineId]) {
          cart { id }
          userErrors { code field message }
        }
      }`,
      { variables: { id: cartId, lineId: oversized } },
    );
    expect(removed.json.data.cartLinesRemove.userErrors[0].code).toBe("INVALID");
    expect(removed.json.data.cartLinesRemove.userErrors[0].message).toContain(
      `cannot exceed ${CART_LINE_ID_MAX_BYTES} bytes`,
    );
    expect(removed.text).not.toContain(marker);
  });

  it("uses byte length for the exact line id boundary and still avoids echoing ids", async () => {
    const server = seedWithProduct();
    const created = await gql(server.app, CREATE_CART);
    const cartId = created.json.data.cartCreate.cart.id as string;

    const exact = stringOfBytes("gid://shopify/CartLine/", CART_LINE_ID_MAX_BYTES);
    const over = stringOfBytes("gid://shopify/CartLine/", CART_LINE_ID_MAX_BYTES + 1);
    expect(exact.length).toBeLessThan(CART_LINE_ID_MAX_BYTES);
    expect(over.length).toBeLessThan(CART_LINE_ID_MAX_BYTES);
    expect(Buffer.byteLength(over, "utf8")).toBe(CART_LINE_ID_MAX_BYTES + 1);

    const atLimit = await gql(
      server.app,
      `mutation ($id: ID!, $lineId: ID!) {
        cartLinesUpdate(cartId: $id, lines: [{ id: $lineId, quantity: 2 }]) {
          userErrors { code message }
        }
      }`,
      { variables: { id: cartId, lineId: exact } },
    );
    expect(atLimit.json.data.cartLinesUpdate.userErrors[0].message).toBe("Cart line does not exist.");
    expect(atLimit.text).not.toContain(exact);

    const overLimit = await gql(
      server.app,
      `mutation ($id: ID!, $lineId: ID!) {
        cartLinesUpdate(cartId: $id, lines: [{ id: $lineId, quantity: 2 }]) {
          userErrors { code message }
        }
      }`,
      { variables: { id: cartId, lineId: over } },
    );
    expect(overLimit.json.data.cartLinesUpdate.userErrors[0].code).toBe("INVALID");
    expect(overLimit.json.data.cartLinesUpdate.userErrors[0].message).toContain(
      `cannot exceed ${CART_LINE_ID_MAX_BYTES} bytes`,
    );
    expect(overLimit.text).not.toContain(over);
  });
});

describe("checkout email input bounds", () => {
  async function cartWithLine(server: ReturnType<typeof setup>) {
    const variantId = await firstVariant(server.app);
    const created = await gql(
      server.app,
      `mutation ($id: ID!) {
        cartCreate(input: { lines: [{ merchandiseId: $id, quantity: 1 }] }) {
          cart { id }
          userErrors { code }
        }
      }`,
      { variables: { id: variantId } },
    );
    expect(created.json.data.cartCreate.userErrors).toEqual([]);
    return getShopifyStore(server.store).carts.all()[0]!;
  }

  it("rejects an oversized email before completing the cart or decrementing inventory", async () => {
    const server = seedWithProduct();
    const cart = await cartWithLine(server);
    const variant = getShopifyStore(server.store).variants.all()[0]!;
    const availableBefore = getVariantQuantityAvailable(server.store, variant);
    const oversized = `${"é".repeat(130)}a`;

    const result = completeCartCheckout(server.store, cart.token, { key: cart.key, email: oversized });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("255 bytes");
    expect(result.error).not.toContain(oversized);
    expect(getShopifyStore(server.store).carts.get(cart.id)!.completed_at).toBeNull();
    expect(getVariantQuantityAvailable(server.store, variant)).toBe(availableBefore);
  });

  it("accepts exactly 255 multibyte bytes and rejects 256", async () => {
    const exactServer = seedWithProduct();
    const exactCart = await cartWithLine(exactServer);
    const exactVariant = getShopifyStore(exactServer.store).variants.all()[0]!;
    const exactAvailable = getVariantQuantityAvailable(exactServer.store, exactVariant);
    const exactEmail = `${"é".repeat(127)}a`;
    expect(Buffer.byteLength(exactEmail, "utf8")).toBe(255);

    const completed = completeCartCheckout(exactServer.store, exactCart.token, {
      key: exactCart.key,
      email: exactEmail,
    });
    expect(completed.ok).toBe(true);
    expect(getShopifyStore(exactServer.store).carts.get(exactCart.id)!.completed_at).not.toBeNull();
    expect(getVariantQuantityAvailable(exactServer.store, exactVariant)).toBe(exactAvailable - 1);

    const overServer = seedWithProduct();
    const overCart = await cartWithLine(overServer);
    const overVariant = getShopifyStore(overServer.store).variants.all()[0]!;
    const overAvailable = getVariantQuantityAvailable(overServer.store, overVariant);
    const overEmail = "é".repeat(128);
    expect(Buffer.byteLength(overEmail, "utf8")).toBe(256);

    const rejected = completeCartCheckout(overServer.store, overCart.token, {
      key: overCart.key,
      email: overEmail,
    });
    expect(rejected.ok).toBe(false);
    expect(getShopifyStore(overServer.store).carts.get(overCart.id)!.completed_at).toBeNull();
    expect(getVariantQuantityAvailable(overServer.store, overVariant)).toBe(overAvailable);
  });
});
