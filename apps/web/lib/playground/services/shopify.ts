import type { ConsoleService, ConsoleVariable } from "./types";

const graphqlHeaders = {
  "Content-Type": "application/json",
  "X-Shopify-Storefront-Access-Token": "shptka_emulate_public",
};

function query(source: string, variables?: Record<string, string>): string {
  return JSON.stringify(variables ? { query: source, variables } : { query: source }, null, 2);
}

const variables: ConsoleVariable[] = [
  {
    name: "variant_id",
    label: "Variant id",
    hint: "Filled in when you run Read product by handle. Used as the merchandise id when you create a cart.",
  },
  {
    name: "cart_id",
    label: "Cart id",
    hint: "Filled in when you run Create cart. Used to read the cart back and to complete the local checkout.",
  },
];

/** Shopify Storefront GraphQL requests for the request console: catalog, cart, and content. */
export const shopify: ConsoleService = {
  name: "shopify",
  label: "Shopify Storefront",
  description:
    "Stateful Shopify Storefront GraphQL API with catalog, collections, search, carts, discount codes, content, and a local checkout.",
  variables,
  groups: [
    {
      title: "Catalog",
      presets: [
        {
          label: "Read the shop",
          description: "Reads the shop name, primary domain, and payment currency.",
          method: "POST",
          path: "/api/2026-10/graphql.json",
          headers: graphqlHeaders,
          body: query("{ shop { name primaryDomain { url } paymentSettings { currencyCode } } }"),
        },
        {
          label: "List products",
          description: "Lists the first products in the seeded catalog with their titles and handles.",
          method: "POST",
          path: "/api/2026-10/graphql.json",
          headers: graphqlHeaders,
          body: query("{ products(first: 5) { nodes { title handle } } }"),
        },
        {
          label: "Read product by handle",
          description: "Reads one seeded product and keeps the id of its first variant in variant_id.",
          method: "POST",
          path: "/api/2026-10/graphql.json",
          headers: graphqlHeaders,
          body: query(
            '{ productByHandle(handle: "classic-hoodie") { title variants(first: 1) { nodes { id title } } } }',
          ),
          captures: { variant_id: "data.productByHandle.variants.nodes.0.id" },
        },
        {
          label: "Search products",
          description: "Runs a predictive search for products matching a partial query.",
          method: "POST",
          path: "/api/2026-10/graphql.json",
          headers: graphqlHeaders,
          body: query('{ predictiveSearch(query: "hood", limit: 5) { products { title handle } } }'),
        },
      ],
    },
    {
      title: "Cart",
      presets: [
        {
          label: "Create cart",
          description:
            "Creates a cart with the variant captured by Read product by handle and keeps its id in cart_id.",
          method: "POST",
          path: "/api/2026-10/graphql.json",
          headers: graphqlHeaders,
          body: query(
            "mutation CreateCart($variantId: ID!) { cartCreate(input: { lines: [{ merchandiseId: $variantId, quantity: 1 }] }) { cart { id totalQuantity cost { totalAmount { amount currencyCode } } } userErrors { field message } } }",
            { variantId: "{{variant_id}}" },
          ),
          captures: { cart_id: "data.cartCreate.cart.id" },
        },
        {
          label: "Apply a discount code",
          description: "Adds the seeded SAVE10 discount code to the cart captured by Create cart.",
          method: "POST",
          path: "/api/2026-10/graphql.json",
          headers: graphqlHeaders,
          body: query(
            'mutation ApplyDiscount($cartId: ID!) { cartDiscountCodesUpdate(cartId: $cartId, discountCodes: ["SAVE10"]) { cart { discountCodes { code applicable } } userErrors { field message } } }',
            { cartId: "{{cart_id}}" },
          ),
        },
        {
          label: "Read cart",
          description: "Reads the cart captured by Create cart, including its lines and checkout URL.",
          method: "POST",
          path: "/api/2026-10/graphql.json",
          headers: graphqlHeaders,
          body: query(
            "query ReadCart($cartId: ID!) { cart(id: $cartId) { id totalQuantity checkoutUrl lines(first: 10) { nodes { quantity merchandise { ... on ProductVariant { title product { title } } } } } } }",
            { cartId: "{{cart_id}}" },
          ),
        },
      ],
    },
    {
      title: "Content and discovery",
      presets: [
        {
          label: "Read the sitemap",
          description: "Lists the product handles the storefront sitemap exposes.",
          method: "POST",
          path: "/api/2026-10/graphql.json",
          headers: graphqlHeaders,
          body: query("{ sitemap(type: PRODUCT) { resources(page: 1) { items { handle } } } }"),
        },
        {
          label: "List pages",
          description: "Lists the first content pages with their titles and handles.",
          method: "POST",
          path: "/api/2026-10/graphql.json",
          headers: graphqlHeaders,
          body: query("{ pages(first: 5) { nodes { title handle } } }"),
        },
        {
          label: "Storefront inspector",
          description: "Renders the inspector with the catalog, carts, markets, tokens, and the coverage ledger.",
          method: "GET",
          path: "/",
        },
      ],
    },
  ],
};
