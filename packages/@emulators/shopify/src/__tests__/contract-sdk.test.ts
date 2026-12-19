import { createServer, serve } from "@emulators/core";
import {
  cartQueries,
  createCartServerHandlers,
  createCartStore,
  createProductFormStore,
  createShopifyRequestContext,
  createStorefrontClient,
} from "@shopify/hydrogen";
import { createStorefrontApiClient } from "@shopify/storefront-api-client";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setRuntimeSettings, shopifyPlugin } from "../index.js";

describe("Shopify Storefront SDK + consumer query corpus contracts", () => {
  const { app, store } = createServer(shopifyPlugin, { baseUrl: "http://127.0.0.1:4015" });
  let baseUrl = "";
  let closeServer: () => Promise<void>;

  beforeAll(async () => {
    shopifyPlugin.seed!(store, "http://127.0.0.1:4015");
    // Static TypeInfo + runtime strictCoverage: zero unimplemented hits across the entire corpus.
    setRuntimeSettings(store, { strictCoverage: true });

    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise<void>((resolve) => {
      if (server.listening) return resolve();
      server.once("listening", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    closeServer = () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  afterAll(async () => {
    await closeServer();
  });

  it("works with @shopify/storefront-api-client via customFetchApi (handling its https rewrite)", async () => {
    const client = createStorefrontApiClient({
      storeDomain: "emulate-demo.myshopify.com",
      apiVersion: "2026-10",
      publicAccessToken: "shptka_emulate_public",
      customFetchApi: async (input, init) => {
        const url = new URL(input);
        const rewritten = `${baseUrl}${url.pathname}${url.search}`;
        return fetch(rewritten, init);
      },
    });

    const { data, errors } = await client.request(
      `#graphql
      query GetCatalog($first: Int!) {
        shop { name }
        products(first: $first, sortKey: TITLE) {
          edges {
            cursor
            node {
              id
              handle
              title
              availableForSale
              priceRange { minVariantPrice { amount currencyCode } }
            }
          }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      { variables: { first: 3 } },
    );

    expect(errors).toBeUndefined();
    expect(data.shop.name).toBe("Emulate Demo Store");
    expect(data.products.edges).toHaveLength(3);
    expect(data.products.pageInfo.hasNextPage).toBe(true);
  });

  it("verifies encodedVariantExistence/Availability directly against Hydrogen's shipped createProductFormStore", async () => {
    const requestContext = createShopifyRequestContext({
      i18n: { country: "US", language: "EN" },
      request: new Request(`${baseUrl}/`, { headers: { "x-request-id": "" } }),
    });
    const client = createStorefrontClient({
      type: "public",
      requestContext,
      config: { apiVersion: "2026-10", publicStorefrontToken: "shptka_emulate_public", storeDomain: baseUrl },
    });

    const query = `#graphql
      query ProductMatrix($handle: String!) {
        product(handle: $handle) {
          id
          handle
          encodedVariantExistence
          encodedVariantAvailability
          options {
            name
            optionValues {
              name
              firstSelectableVariant {
                id
                availableForSale
                selectedOptions { name value }
              }
            }
          }
          selectedOrFirstAvailableVariant {
            id
            availableForSale
            selectedOptions { name value }
          }
          adjacentVariants {
            id
            availableForSale
            selectedOptions { name value }
          }
        }
      }`;

    const hoodieResp = await client.graphql(query, { variables: { handle: "acme-heavyweight-hoodie" } });
    expect(hoodieResp.errors).toBeUndefined();
    const hoodie = (hoodieResp.data as any).product;

    const cartStore = createCartStore();
    const hoodieForm = createProductFormStore(hoodie, cartStore);
    // Obsidian selected: S & M available, L exists but sold out!
    const obsidianSizes = hoodieForm.getState().options.find((o) => o.name === "Size")!.values;
    expect(obsidianSizes.find((v) => v.name === "S")).toMatchObject({ exists: true, available: true });
    expect(obsidianSizes.find((v) => v.name === "M")).toMatchObject({ exists: true, available: true });
    expect(obsidianSizes.find((v) => v.name === "L")).toMatchObject({ exists: true, available: false });

    // While Size = S is selected, Color = Chalk does not exist and Hydrogen rejects selecting it!
    const obsidianColors = hoodieForm.getState().options.find((o) => o.name === "Color")!.values;
    expect(obsidianColors.find((v) => v.name === "Chalk")).toMatchObject({ exists: false, available: false });
    expect(hoodieForm.selectOption("Color", "Chalk").status).toBe("invalid");

    // Select Size = M, then switch to Color = Chalk -> now Size = S shows exists: false, M & L exist and are available!
    expect(hoodieForm.selectOption("Size", "M").status).toBe("resolved");
    expect(hoodieForm.selectOption("Color", "Chalk").status).toBe("resolved");
    const chalkSizes = hoodieForm.getState().options.find((o) => o.name === "Size")!.values;
    expect(chalkSizes.find((v) => v.name === "S")).toMatchObject({ exists: false, available: false });
    expect(chalkSizes.find((v) => v.name === "M")).toMatchObject({ exists: true, available: true });
    expect(chalkSizes.find((v) => v.name === "L")).toMatchObject({ exists: true, available: true });

    // Single-option Default Title product (v1_0)
    const capResp = await client.graphql(query, { variables: { handle: "acme-ripstop-cap" } });
    expect(capResp.errors).toBeUndefined();
    const capForm = createProductFormStore((capResp.data as any).product, cartStore);
    expect(capForm.getState().options[0]!.values[0]).toMatchObject({
      name: "Default Title",
      exists: true,
      available: true,
    });
  });

  it("exercises all 8 Hydrogen cartQueries operations and createCartServerHandlers", async () => {
    const requestContext = createShopifyRequestContext({
      i18n: { country: "US", language: "EN" },
      request: new Request(`${baseUrl}/`, { headers: { "x-request-id": "" } }),
    });
    const storefrontClient = createStorefrontClient({
      type: "public",
      requestContext,
      config: { apiVersion: "2026-10", publicStorefrontToken: "shptka_emulate_public", storeDomain: baseUrl },
    });

    const prodResp = await storefrontClient.graphql(
      `#graphql
      query { product(handle: "acme-graphic-tee") { variants(first: 2) { nodes { id } } } }`,
    );
    const [v1, v2] = (prodResp.data as any).product.variants.nodes.map((n: any) => n.id as string);

    // 1. cartCreate
    const cCreate = await storefrontClient.graphql(cartQueries.cartCreate, {
      variables: { input: { lines: [{ merchandiseId: v1, quantity: 1 }] } },
    });
    expect(cCreate.errors).toBeUndefined();
    const cartId = (cCreate.data as any).cartCreate.cart.id as string;

    // 2. cart
    const cGet = await storefrontClient.graphql(cartQueries.cart, { variables: { id: cartId } });
    expect(cGet.errors).toBeUndefined();
    expect((cGet.data as any).cart.totalQuantity).toBe(1);

    // 3. cartLinesAdd
    const cAdd = await storefrontClient.graphql(cartQueries.cartLinesAdd, {
      variables: { cartId, lines: [{ merchandiseId: v2, quantity: 2 }] },
    });
    expect(cAdd.errors).toBeUndefined();
    expect((cAdd.data as any).cartLinesAdd.cart.totalQuantity).toBe(3);
    const addedLineId = (cAdd.data as any).cartLinesAdd.cart.lines.nodes[1].id as string;

    // 4. cartLinesUpdate
    const cUpd = await storefrontClient.graphql(cartQueries.cartLinesUpdate, {
      variables: { cartId, lines: [{ id: addedLineId, quantity: 1 }] },
    });
    expect(cUpd.errors).toBeUndefined();
    expect((cUpd.data as any).cartLinesUpdate.cart.totalQuantity).toBe(2);

    // 5. cartDiscountCodesUpdate
    const cDisc = await storefrontClient.graphql(cartQueries.cartDiscountCodesUpdate, {
      variables: { cartId, discountCodes: ["SAVE10"] },
    });
    expect(cDisc.errors).toBeUndefined();
    expect((cDisc.data as any).cartDiscountCodesUpdate.cart.discountCodes).toEqual([
      { code: "SAVE10", applicable: true },
    ]);

    // 6. cartNoteUpdate
    const cNote = await storefrontClient.graphql(cartQueries.cartNoteUpdate, {
      variables: { cartId, note: "Leave at front porch" },
    });
    expect(cNote.errors).toBeUndefined();
    expect((cNote.data as any).cartNoteUpdate.cart.note).toBe("Leave at front porch");

    // 7. cartAttributesUpdate
    const cAttr = await storefrontClient.graphql(cartQueries.cartAttributesUpdate, {
      variables: { cartId, attributes: [{ key: "gift_wrap", value: "yes" }] },
    });
    expect(cAttr.errors).toBeUndefined();
    expect((cAttr.data as any).cartAttributesUpdate.cart.attributes).toEqual([{ key: "gift_wrap", value: "yes" }]);

    // 8. cartLinesRemove
    const cRem = await storefrontClient.graphql(cartQueries.cartLinesRemove, {
      variables: { cartId, lineIds: [addedLineId] },
    });
    expect(cRem.errors).toBeUndefined();
    expect((cRem.data as any).cartLinesRemove.cart.totalQuantity).toBe(1);

    // createCartServerHandlers GET reads the live mutated cart
    const handlers = createCartServerHandlers();
    const getResp = await handlers.get({
      request: new Request(`${baseUrl}/api/cart?cartId=${encodeURIComponent(cartId)}`),
      storefrontClient,
      requestContext,
    } as never);
    expect(getResp.data.cart?.id).toBe(cartId);
    expect(getResp.data.cart?.note).toBe("Leave at front porch");
  });

  it("executes the full vercel/shop and vercel/commerce query corpus with zero strictCoverage errors", async () => {
    const requestContext = createShopifyRequestContext({
      i18n: { country: "US", language: "EN" },
      request: new Request(`${baseUrl}/`, { headers: { "x-request-id": "" } }),
    });
    const client = createStorefrontClient({
      type: "public",
      requestContext,
      config: { apiVersion: "2026-10", publicStorefrontToken: "shptka_emulate_public", storeDomain: baseUrl },
    });

    const pdp = await client.graphql(
      `#graphql
      query getProductByHandle($handle: String!, $country: CountryCode, $language: LanguageCode) @inContext(country: $country, language: $language) {
        product(handle: $handle) {
          id title handle description descriptionHtml vendor tags updatedAt availableForSale isGiftCard
          featuredImage { url altText width height }
          images(first: 10) { edges { node { url altText width height } } }
          media(first: 10) {
            edges {
              node {
                __typename
                ... on MediaImage { image { url altText width height } }
                ... on Video { previewImage { url altText width height } sources { url mimeType width height } }
              }
            }
          }
          priceRange { minVariantPrice { amount currencyCode } maxVariantPrice { amount currencyCode } }
          compareAtPriceRange { minVariantPrice { amount currencyCode } maxVariantPrice { amount currencyCode } }
          encodedVariantExistence
          encodedVariantAvailability
          variantsCount { count }
          selectedOrFirstAvailableVariant {
            id title sku availableForSale
            price { amount currencyCode }
            compareAtPrice { amount currencyCode }
            selectedOptions { name value }
            image { url altText width height }
            product { handle requiresSellingPlan title }
            sellingPlanAllocations(first: 10) { nodes { sellingPlan { id name } } }
          }
          options {
            id name values
            optionValues {
              id name
              swatch { color image { previewImage { url } } }
              firstSelectableVariant { id title availableForSale price { amount currencyCode } }
            }
          }
          adjacentVariants { id title availableForSale }
          seo { title description }
          category { id name ancestors { id name } }
          variants(first: 250) { pageInfo { hasNextPage } edges { node { id title } } }
        }
      }`,
      { variables: { handle: "acme-heavyweight-hoodie" } },
    );
    expect(pdp.errors).toBeUndefined();
    const hoodie = (pdp.data as any).product;
    expect(hoodie.tags).toContain("hoodie");

    // nodes(ids:), products(query:), collections, search, predictiveSearch
    const catalogResp = await client.graphql(
      `#graphql
      query CatalogBundle($ids: [ID!]!, $country: CountryCode, $language: LanguageCode) @inContext(country: $country, language: $language) {
        nodes(ids: $ids) { __typename ... on Product { id handle } }
        products(first: 10, query: "tag:featured", sortKey: TITLE) { edges { node { handle } } }
        collections(first: 10, sortKey: TITLE) { edges { node { handle title } } }
        collection(handle: "all") {
          id handle title description updatedAt seo { title description }
          products(first: 20, sortKey: PRICE, filters: [{ available: true }]) {
            filters { id label type presentation values { id label count input swatch { color } } }
            edges { node { id handle title } }
            pageInfo { hasNextPage endCursor }
          }
        }
        search(query: "hoodie", first: 10, types: [PRODUCT]) {
          totalCount
          productFilters { id label values { label count input } }
          edges { node { __typename ... on Product { id handle title } } }
          pageInfo { hasNextPage endCursor }
        }
        predictiveSearch(query: "acme", limit: 5) {
          products { handle }
          collections { handle }
          queries { text }
        }
      }`,
      { variables: { ids: [hoodie.id] } },
    );
    expect(catalogResp.errors).toBeUndefined();
    expect((catalogResp.data as any).nodes[0].handle).toBe("acme-heavyweight-hoodie");
    expect((catalogResp.data as any).products.edges.length).toBe(3);
    expect((catalogResp.data as any).collections.edges.length).toBe(5);
    expect((catalogResp.data as any).predictiveSearch.products.length).toBeGreaterThan(0);

    // Content + vercel/commerce legacy pageByHandle & menu + vercel/shop sitemap & policies
    const contentResp = await client.graphql(
      `#graphql
      query ContentBundle($productId: ID!, $country: CountryCode, $language: LanguageCode) @inContext(country: $country, language: $language) {
        localization { country { isoCode currency { isoCode } } language { isoCode } }
        shop {
          name
          privacyPolicy { id handle title body url }
          refundPolicy { id handle title body url }
          shippingPolicy { id handle title body url }
          termsOfService { id handle title body url }
        }
        menu(handle: "next-js-frontend-header-menu") { items { title url } }
        page(handle: "about") { id handle title body bodySummary seo { title description } }
        pageByHandle(handle: "faq") { id handle title }
        pages(first: 10) { edges { node { handle title } } }
        blog(handle: "journal") {
          title handle
          articleByHandle(handle: "welcome-to-local-commerce") { id title contentHtml publishedAt }
          articles(first: 10, sortKey: PUBLISHED_AT, reverse: true) { nodes { handle title } }
        }
        articles(first: 10, sortKey: UPDATED_AT) { nodes { blog { handle } handle publishedAt } pageInfo { hasNextPage endCursor } }
        sitemap(type: PRODUCT) { pagesCount { count } resources(page: 1) { items { handle updatedAt } } }
        productRecommendations(productId: $productId, intent: RELATED) { id handle }
        metaobjects(type: "announcement", first: 5) { nodes { handle field(key: "heading") { value } } }
      }`,
      { variables: { productId: hoodie.id } },
    );
    expect(contentResp.errors).toBeUndefined();
    expect((contentResp.data as any).sitemap.resources.items).toHaveLength(5);
  });
});
