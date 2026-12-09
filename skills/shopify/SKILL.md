---
name: shopify
description: Emulated Shopify Storefront GraphQL API for local development and testing. Use when the user needs to test Shopify storefronts, Hydrogen apps, Next.js Commerce, carts, product variant matrices, search facets, local checkout, or Storefront GraphQL queries without hitting live Shopify stores. Triggers include "Shopify API", "Storefront API", "emulate Shopify", "mock Shopify", "Hydrogen local", "vercel/shop", "vercel/commerce", or any task requiring a local Shopify Storefront API.
allowed-tools: Bash(npx emulate:*)
---

# Shopify Storefront API Emulator

Stateful Shopify Storefront GraphQL API emulation built against Shopify's official `2026-10` Storefront schema.

## Start

Local listeners bind to `127.0.0.1` by default. For access from containers or other machines, pass `--host 0.0.0.0` to the CLI or `hostname: '0.0.0.0'` to `createEmulator`.

```bash
# Shopify only (defaults to http://localhost:4000)
npx emulate --service shopify

# HTTPS via portless (https://shopify.emulate.localhost)
npx emulate --service shopify --portless
```

Default URL: `http://localhost:4017` when all services are started, or `http://localhost:4000` when Shopify is the only service.

## SDKs and HTTPS

`@shopify/storefront-api-client` (via `@shopify/graphql-client`), `vercel/commerce`, and `vercel/shop` require `https://` for `storeDomain`.

- Use `npx emulate --service shopify --portless` and set the store domain to `shopify.emulate.localhost`.
- `@shopify/hydrogen`'s `createStorefrontClient` also works over `http://localhost:<port>` when `http://` is included explicitly.
- In automated tests without portless, pass `customFetchApi` to `@shopify/storefront-api-client` to rewrite `https://` to `http://`.

## Endpoints

- `POST /api/:version/graphql.json` - Storefront GraphQL endpoint (accepts any `YYYY-MM` version or `unstable`, echoes `X-Shopify-API-Version`)
- `POST /api/graphql.json` - Unversioned Storefront GraphQL alias
- `GET /cart/c/:token` - Local checkout UI (`POST /checkout/:token/complete` decrements tracked inventory and invalidates the cart)
- `GET /cdn/shop/files/:name` - Deterministic placeholder PNGs (`?width=&height=`)
- `GET /` - Tabbed inspector (Overview, Products, Collections, Carts, Markets, Tokens, Coverage)

## Auth

Supports tokenless access, `X-Shopify-Storefront-Access-Token` (public), and `Shopify-Storefront-Private-Token` (private, optional `Shopify-Storefront-Buyer-IP`).

Default seeded tokens: `shptka_emulate_public` and `shptka_emulate_private`. Known seeded tokens always enforce their kind (sending a private token in the public header returns `401`). Enable `shopify.strict_tokens: true`, `shopify.strict_scopes: true`, or `shopify.strict_coverage: true` for strict checks.

```bash
curl -X POST http://localhost:4000/api/2026-10/graphql.json \
  -H "Content-Type: application/json" \
  -H "X-Shopify-Storefront-Access-Token: shptka_emulate_public" \
  -d '{"query":"{ shop { name } products(first: 5) { nodes { handle title } } }"}'
```

## Supported GraphQL Surface

Queries: `shop`, `localization`, `product`, `productByHandle`, `products`, `productRecommendations`, `productTags`, `productTypes`, `collection`, `collectionByHandle`, `collections`, `cart`, `search`, `predictiveSearch`, `menu`, `page`, `pageByHandle`, `pages`, `blog`, `blogByHandle`, `blogs`, `article`, `articles`, `sitemap`, `metaobject`, `metaobjects`, `locations`, `paymentSettings`, `publicApiVersions`, `node`, `nodes`.

Mutations: `cartCreate`, `cartLinesAdd`, `cartLinesUpdate`, `cartLinesRemove`, `cartDiscountCodesUpdate`, `cartBuyerIdentityUpdate`, `cartNoteUpdate`, `cartAttributesUpdate`.

Key behaviors:

- `@inContext(country, language)` resolves against seeded `markets` and explicit `price_overrides` (no invented FX conversion).
- `encodedVariantExistence` and `encodedVariantAvailability` emit Shopify's `v1_` encoding compatible with `@shopify/hydrogen`.
- `ProductConnection.filters` and `SearchResultItemConnection.productFilters` return round-trippable JSON `ProductFilter` inputs (OR within a group, AND across groups).
- Connections use keyset cursors, require `first` or `last` (max 250), and reject providing both.
- Unimplemented mutations return `NOT_IMPLEMENTED`; unimplemented query fields are logged to `extensions.emulate.unimplemented` and the inspector's Coverage tab.

## Current Limits

Shopify Admin API, Customer Account API, Shopify UCP MCP (`/api/ucp/mcp`), selling plan pricing adjustments, FX conversion, translations, and order records are not implemented yet.
