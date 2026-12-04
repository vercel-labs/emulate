import { createServer } from "@emulators/core";
import { describe, expect, it } from "vitest";
import { createProduct, getProductVariants, isProductVisibleOnStorefront } from "../domain/catalog.js";
import { cartLinesAdd, createCart } from "../domain/cart.js";
import { formatCartGid, formatCartLineGid, formatGid, parseCartId, parseCartLineId, parseGid } from "../domain/ids.js";
import { formatAdminAmount, formatStorefrontAmount, parseDecimalToMinorUnits } from "../domain/money.js";
import { paginateKeyset } from "../domain/pagination.js";
import {
  applyProductFilters,
  computeProductFacets,
  filterProductsByQuery,
  parseShopifyQuery,
} from "../domain/search.js";
import { resolveLocaleContext } from "../domain/shop.js";
import { buildVariantMatrix, encodeVariantCombinations } from "../domain/variant-matrix.js";
import { shopifyPlugin, seedFromConfig } from "../index.js";
import { getShopifyStore } from "../store/collections.js";

/**
 * Independent reference decoder matching @shopify/hydrogen's decodeV1EncodedVariant.
 */
function decodeV1(encoded: string): number[][] {
  expect(encoded.startsWith("v1_")).toBe(true);
  const body = encoded.slice(3);
  const tokenizer = /[ :,-]/g;
  const current: number[] = [];
  const decoded: number[][] = [];
  let depth = 0;
  let index = 0;
  let rangeStart: number | null = null;

  const pushRange = (endExclusive: number) => {
    if (rangeStart === null) return;
    for (let v = rangeStart; v < endExclusive; v++) {
      current[depth] = v;
      decoded.push([...current]);
    }
    rangeStart = null;
  };

  let token: RegExpExecArray | null;
  while ((token = tokenizer.exec(body)) !== null) {
    const op = token[0]!;
    const val = Number.parseInt(body.slice(index, token.index), 10) || 0;
    pushRange(val);
    current[depth] = val;
    if (op === "-") {
      rangeStart = val;
    } else if (op === ":") {
      depth++;
    } else {
      if (op === " " || (op === "," && body[token.index - 1] !== ",")) {
        decoded.push([...current]);
      }
      if (op === ",") {
        current.pop();
        depth--;
      }
    }
    index = tokenizer.lastIndex;
  }

  const finalMatch = body.match(/\d+$/g)?.[0];
  if (finalMatch !== undefined) {
    const finalVal = Number.parseInt(finalMatch, 10);
    if (rangeStart !== null) {
      pushRange(finalVal + 1);
    } else {
      current[depth] = finalVal;
      decoded.push([...current]);
    }
  }
  return decoded;
}

describe("Shopify domain invariants", () => {
  it("formats money accurately across 0, 2, and 3 decimal currencies", () => {
    expect(parseDecimalToMinorUnits("25.00", "USD")).toBe(2500);
    expect(parseDecimalToMinorUnits("25.99", "USD")).toBe(2599);
    expect(parseDecimalToMinorUnits("500", "JPY")).toBe(500);
    expect(parseDecimalToMinorUnits("1.255", "KWD")).toBe(1255);

    expect(formatStorefrontAmount(2500, "USD")).toBe("25.0");
    expect(formatStorefrontAmount(2550, "USD")).toBe("25.5");
    expect(formatStorefrontAmount(2599, "USD")).toBe("25.99");
    expect(formatStorefrontAmount(0, "USD")).toBe("0.0");
    expect(formatStorefrontAmount(500, "JPY")).toBe("500.0");
    expect(formatStorefrontAmount(1255, "KWD")).toBe("1.255");

    expect(formatAdminAmount(2500, "USD")).toBe("25.00");
    expect(formatAdminAmount(500, "JPY")).toBe("500");
    expect(() => formatStorefrontAmount(25.5, "USD")).toThrow();
  });

  it("encodes and parses Shopify GIDs including Cart and CartLine query params", () => {
    expect(parseGid(formatGid("Product", 42))).toEqual({
      type: "Product",
      id: "42",
      numericId: 42,
      params: {},
    });

    const cartGid = formatCartGid("abc123", "secretkey");
    expect(cartGid).toBe("gid://shopify/Cart/abc123?key=secretkey");
    expect(parseCartId(cartGid)).toEqual({ token: "abc123", key: "secretkey" });

    const lineGid = formatCartLineGid("line-uuid-1", "abc123");
    expect(lineGid).toBe("gid://shopify/CartLine/line-uuid-1?cart=abc123");
    expect(parseCartLineId(lineGid)).toEqual({ lineUuid: "line-uuid-1", cartToken: "abc123" });

    expect(parseGid("not-a-gid")).toBeNull();
    expect(parseGid("gid://other/Product/1")).toBeNull();
  });

  it("round-trips encodedVariantExistence/Availability against Hydrogen's v1_ decoder", () => {
    const schemaExample: number[][] = [
      [0, 0, 0],
      [0, 1, 0],
      [0, 1, 1],
      [1, 0, 0],
      [1, 0, 1],
      [1, 1, 1],
      [2, 0, 1],
      [2, 1, 0],
    ];
    const encoded3d = encodeVariantCombinations(schemaExample)!;
    expect(encoded3d).toBe("v1_0:0:0,1:0-1,,1:0:0-1,1:1,,2:0:1,1:0,,");
    expect(decodeV1(encoded3d)).toEqual(schemaExample);

    const singleOpt = [[0], [1], [3]];
    const encoded1d = encodeVariantCombinations(singleOpt)!;
    expect(encoded1d).toBe("v1_0-1 3");
    expect(decodeV1(encoded1d)).toEqual(singleOpt);

    const sparse2d = [
      [0, 0],
      [0, 1],
      [0, 2],
      [1, 1],
      [1, 2],
    ];
    expect(decodeV1(encodeVariantCombinations(sparse2d)!)).toEqual(sparse2d);
    expect(encodeVariantCombinations([])).toBeNull();
  });

  it("derives coherent selectedOrFirstAvailableVariant, adjacentVariants, and firstSelectableVariant", () => {
    const { store } = createServer(shopifyPlugin);
    shopifyPlugin.seed!(store, "http://localhost:4015");
    const ss = getShopifyStore(store);
    const hoodie = ss.products.findOneBy("handle", "acme-heavyweight-hoodie")!;
    const options = ss.productOptions.findBy("product_id", hoodie.id);
    const values = ss.productOptionValues.findBy("product_id", hoodie.id);
    const variants = getProductVariants(store, hoodie.id);

    const matrix = buildVariantMatrix(options, values, variants, (v) => v.sku !== "ACME-HD-OBS-L");
    expect(decodeV1(matrix.encodedVariantExistence!)).toEqual([
      [0, 0],
      [0, 1],
      [0, 2],
      [1, 1],
      [1, 2],
    ]);
    expect(decodeV1(matrix.encodedVariantAvailability!)).toEqual([
      [0, 0],
      [0, 1],
      [1, 1],
      [1, 2],
    ]);

    const exact = matrix.selectedOrFirstAvailableVariant(
      [
        { name: "color", value: "chalk" },
        { name: "size", value: "m" },
        { name: "unknown", value: "foo" },
      ],
      { caseInsensitiveMatch: true, ignoreUnknownOptions: true },
    );
    expect(exact?.sku).toBe("ACME-HD-CHK-M");

    const adjacent = matrix.adjacentVariants([
      { name: "Color", value: "Obsidian" },
      { name: "Size", value: "S" },
    ]);
    expect(adjacent.map((v) => v.sku)).toContain("ACME-HD-OBS-S");
    expect(adjacent.map((v) => v.sku)).toContain("ACME-HD-OBS-M");
    expect(adjacent.map((v) => v.sku)).toContain("ACME-HD-CHK-M");
  });

  it("parses Shopify search queries and computes round-trippable facets", () => {
    const { store } = createServer(shopifyPlugin);
    shopifyPlugin.seed!(store, "http://localhost:4015");
    const locale = resolveLocaleContext(store);
    const visible = getShopifyStore(store)
      .products.all()
      .filter((p) => isProductVisibleOnStorefront(store, p));

    expect(parseShopifyQuery("tag:apparel AND vendor:Acme", new Set(["tag", "vendor"]))).not.toBeNull();
    expect(filterProductsByQuery(store, visible, "vendor:Northwind", locale).map((p) => p.handle)).toEqual([
      "acme-insulated-tumbler",
      "acme-canvas-tote",
    ]);
    expect(filterProductsByQuery(store, visible, "tag:hoodie OR tag:hat", locale).map((p) => p.handle)).toEqual([
      "acme-heavyweight-hoodie",
      "acme-ripstop-cap",
    ]);
    expect(
      filterProductsByQuery(store, visible, "NOT vendor:Northwind AND variants.price<=35", locale).map((p) => p.handle),
    ).toEqual(["acme-graphic-tee", "acme-ripstop-cap"]);
    // Documented Shopify colon-comparison syntax (variants.price:>=35, variants.price:<=30, malformed value)
    expect(filterProductsByQuery(store, visible, "variants.price:>=35", locale).map((p) => p.handle)).toEqual([
      "acme-heavyweight-hoodie",
    ]);
    expect(filterProductsByQuery(store, visible, "variants.price:<=28", locale).map((p) => p.handle)).toEqual([
      "acme-ripstop-cap",
      "acme-canvas-tote",
    ]);
    expect(filterProductsByQuery(store, visible, "variants.price:notanumber", locale)).toEqual([]);

    const facets = computeProductFacets(store, visible, locale);
    const vendorFacet = facets.find((f) => f.id === "filter.p.vendor")!;
    const acmeFilterInput = JSON.parse(vendorFacet.values.find((v) => v.label === "Acme")!.input);
    const northwindFilterInput = JSON.parse(vendorFacet.values.find((v) => v.label === "Northwind")!.input);
    // OR within same group returns all 5 products
    expect(applyProductFilters(store, visible, [acmeFilterInput, northwindFilterInput], locale)).toHaveLength(5);
    // AND across groups intersects vendor + productType
    expect(
      applyProductFilters(store, visible, [acmeFilterInput, { productType: "Accessories" }], locale).map(
        (p) => p.handle,
      ),
    ).toEqual(["acme-ripstop-cap"]);
  });

  it("evaluates every field set on a single ProductFilter while preserving OR and AND grouping", () => {
    const { store } = createServer(shopifyPlugin);
    shopifyPlugin.seed!(store, "http://localhost:4015");
    seedFromConfig(store, "http://localhost:4015", {
      products: [
        {
          title: "Vendor A In Stock",
          handle: "vendor-a-in-stock",
          vendor: "VendorA",
          product_type: "Apparel",
          price: "10.00",
          inventory_quantity: 5,
        },
        {
          title: "Vendor A Sold Out",
          handle: "vendor-a-sold-out",
          vendor: "VendorA",
          product_type: "Accessories",
          price: "10.00",
          inventory_quantity: 0,
        },
        {
          title: "Vendor B In Stock",
          handle: "vendor-b-in-stock",
          vendor: "VendorB",
          product_type: "Accessories",
          price: "10.00",
          inventory_quantity: 5,
        },
      ],
    });

    const ss = getShopifyStore(store);
    const visible = ss.products.all().filter((p) => isProductVisibleOnStorefront(store, p));
    const locale = resolveLocaleContext(store);
    const handles = (filters: Parameters<typeof applyProductFilters>[2]) =>
      applyProductFilters(store, visible, filters, locale).map((p) => p.handle);

    // Both fields of one filter must AND: availability alone would also return Vendor B.
    expect(handles([{ available: true, productVendor: "VendorA" }])).toEqual(["vendor-a-in-stock"]);
    expect(handles([{ available: false, productVendor: "VendorA" }])).toEqual(["vendor-a-sold-out"]);
    expect(handles([{ available: true, productVendor: "VendorB" }])).toEqual(["vendor-b-in-stock"]);

    // Two non-availability fields on one filter also AND together.
    expect(handles([{ productVendor: "VendorA", productType: "Accessories" }])).toEqual(["vendor-a-sold-out"]);

    // Separate filters of the same type still OR, including when each carries another field.
    expect(handles([{ productVendor: "VendorA" }, { productVendor: "VendorB" }])).toEqual([
      "vendor-a-in-stock",
      "vendor-a-sold-out",
      "vendor-b-in-stock",
    ]);
    expect(
      handles([
        { available: true, productVendor: "VendorA" },
        { available: true, productVendor: "VendorB" },
      ]),
    ).toEqual(["vendor-a-in-stock", "vendor-b-in-stock"]);

    // Different filter types still AND, whether combined in one entry or split across entries.
    expect(handles([{ available: true }, { productVendor: "VendorA" }])).toEqual(["vendor-a-in-stock"]);
    expect(handles([{ available: true, productVendor: "VendorA", productType: "Accessories" }])).toEqual([]);
  });

  it("enforces keyset pagination invariants and cursor stability", () => {
    const items = [
      { id: 1, name: "a" },
      { id: 2, name: "b" },
      { id: 3, name: "c" },
      { id: 4, name: "d" },
    ];
    const page1 = paginateKeyset(items, { first: 2 }, (i) => String(i.id));
    expect(page1.nodes.map((n) => n.id)).toEqual([1, 2]);
    expect(page1.pageInfo.hasNextPage).toBe(true);
    expect(page1.pageInfo.hasPreviousPage).toBe(false);

    // Insert an item before cursor; keyset still continues cleanly after id=2
    const mutated = [{ id: 0, name: "z" }, ...items];
    const page2 = paginateKeyset(mutated, { first: 2, after: page1.pageInfo.endCursor }, (i) => String(i.id));
    expect(page2.nodes.map((n) => n.id)).toEqual([3, 4]);
    expect(page2.pageInfo.hasNextPage).toBe(false);

    // Deleted numeric cursor resumes cleanly at numeric 10 (not lexicographical "10" < "2")
    const numItems = [1, 2, 10, 11].map((id) => ({ id }));
    const firstPage = paginateKeyset(numItems, { first: 2 }, (i) => String(i.id));
    expect(firstPage.nodes.map((n) => n.id)).toEqual([1, 2]);
    const withoutTwo = [1, 10, 11].map((id) => ({ id }));
    const resumed = paginateKeyset(withoutTwo, { first: 2, after: firstPage.pageInfo.endCursor }, (i) => String(i.id));
    expect(resumed.nodes.map((n) => n.id)).toEqual([10, 11]);

    expect(() => paginateKeyset(items, {}, (i) => String(i.id))).toThrow(/first.*last/);
    expect(() => paginateKeyset(items, { first: 1, last: 1 }, (i) => String(i.id))).toThrow(/both/);
    expect(() => paginateKeyset(items, { first: 251 }, (i) => String(i.id))).toThrow(/250/);
    expect(() => paginateKeyset(items, { first: 1, after: "garbage" }, (i) => String(i.id))).toThrow(/Invalid cursor/);
  });

  it("freezes stored rows under test and preserves snapshot/restore isolation in memory", () => {
    const { store } = createServer(shopifyPlugin);
    shopifyPlugin.seed!(store, "http://localhost:4015");
    const ss = getShopifyStore(store);
    const hoodie = ss.products.findOneBy("handle", "acme-heavyweight-hoodie")!;
    expect(() => {
      (hoodie.tags as string[]).push("mutated");
    }).toThrow();

    const locale = resolveLocaleContext(store);
    const variant = getProductVariants(store, hoodie.id)[0]!;
    const created = createCart(
      store,
      { lines: [{ merchandiseId: formatGid("ProductVariant", variant.id), quantity: 1 }] },
      locale,
    );
    const cartGid = formatCartGid(created.cart!.token, created.cart!.key);

    // Snapshot in memory with NO JSON round-trip
    const snap = store.snapshot();

    // Mutate cart and add a product
    cartLinesAdd(store, cartGid, [{ merchandiseId: formatGid("ProductVariant", variant.id), quantity: 2 }]);
    createProduct(store, { title: "Ephemeral Product", price: "10.00" });

    expect(ss.carts.findOneBy("token", created.cart!.token)!.lines[0]!.quantity).toBe(3);
    expect(ss.products.findOneBy("handle", "ephemeral-product")).toBeDefined();

    // Restore must bring back exact pre-mutation state
    store.restore(snap);
    expect(ss.carts.findOneBy("token", created.cart!.token)!.lines[0]!.quantity).toBe(1);
    expect(ss.products.findOneBy("handle", "ephemeral-product")).toBeUndefined();
  });
});
