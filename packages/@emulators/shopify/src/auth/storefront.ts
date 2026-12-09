import type { Context, Store } from "@emulators/core";
import { nowMs } from "../domain/clock.js";
import { getRuntimeSettings, getShopifyStore } from "../store/collections.js";
import { ALL_STOREFRONT_SCOPES } from "../seed/apply.js";

export type StorefrontAuthMode = "tokenless" | "public" | "private";

export interface StorefrontAuthResult {
  ok: true;
  mode: StorefrontAuthMode;
  token: string | null;
  scopes: Set<string>;
  buyerIp: string | null;
}

export interface StorefrontAuthFailure {
  ok: false;
  status: 400 | 401;
  message: string;
}

export const TOKENLESS_RESTRICTED_FIELDS = new Set([
  "QueryRoot.menu",
  "QueryRoot.metaobject",
  "QueryRoot.metaobjects",
  "QueryRoot.customer",
  "QueryRoot.productTags",
  "Product.tags",
  "Product.metafield",
  "Product.metafields",
  "ProductVariant.metafield",
  "ProductVariant.metafields",
  "Collection.metafield",
  "Collection.metafields",
  "Shop.metafield",
  "Shop.metafields",
  "Page.metafield",
  "Page.metafields",
  "Blog.metafield",
  "Blog.metafields",
  "Article.metafield",
  "Article.metafields",
  "Cart.metafield",
  "Cart.metafields",
]);

export const REQUIRED_SCOPE_BY_COORDINATE: Record<string, string> = {
  "QueryRoot.product": "unauthenticated_read_product_listings",
  "QueryRoot.productByHandle": "unauthenticated_read_product_listings",
  "QueryRoot.products": "unauthenticated_read_product_listings",
  "QueryRoot.productTypes": "unauthenticated_read_product_listings",
  "QueryRoot.productRecommendations": "unauthenticated_read_product_listings",
  "QueryRoot.locations": "unauthenticated_read_product_pickup_locations",
  "Collection.products": "unauthenticated_read_product_listings",
  "ProductVariant.product": "unauthenticated_read_product_listings",
  "CartLine.merchandise": "unauthenticated_read_product_listings",
  "QueryRoot.collection": "unauthenticated_read_collection_listings",
  "QueryRoot.collectionByHandle": "unauthenticated_read_collection_listings",
  "QueryRoot.collections": "unauthenticated_read_collection_listings",
  "Product.collections": "unauthenticated_read_collection_listings",
  "QueryRoot.productTags": "unauthenticated_read_product_tags",
  "Product.tags": "unauthenticated_read_product_tags",
  "ProductVariant.quantityAvailable": "unauthenticated_read_product_inventory",
  "Product.totalInventory": "unauthenticated_read_product_inventory",
  "QueryRoot.menu": "unauthenticated_read_content",
  "QueryRoot.page": "unauthenticated_read_content",
  "QueryRoot.pageByHandle": "unauthenticated_read_content",
  "QueryRoot.pages": "unauthenticated_read_content",
  "QueryRoot.blog": "unauthenticated_read_content",
  "QueryRoot.blogByHandle": "unauthenticated_read_content",
  "QueryRoot.blogs": "unauthenticated_read_content",
  "QueryRoot.article": "unauthenticated_read_content",
  "QueryRoot.articles": "unauthenticated_read_content",
  "Blog.articles": "unauthenticated_read_content",
  "Blog.articleByHandle": "unauthenticated_read_content",
  "Article.blog": "unauthenticated_read_content",
  "QueryRoot.metaobject": "unauthenticated_read_metaobjects",
  "QueryRoot.metaobjects": "unauthenticated_read_metaobjects",
  "QueryRoot.cart": "unauthenticated_read_checkouts",
  "Mutation.cartCreate": "unauthenticated_write_checkouts",
  "Mutation.cartLinesAdd": "unauthenticated_write_checkouts",
  "Mutation.cartLinesUpdate": "unauthenticated_write_checkouts",
  "Mutation.cartLinesRemove": "unauthenticated_write_checkouts",
  "Mutation.cartDiscountCodesUpdate": "unauthenticated_write_checkouts",
  "Mutation.cartBuyerIdentityUpdate": "unauthenticated_write_checkouts",
  "Mutation.cartNoteUpdate": "unauthenticated_write_checkouts",
  "Mutation.cartAttributesUpdate": "unauthenticated_write_checkouts",
};

export function authenticateStorefrontRequest(c: Context, store: Store): StorefrontAuthResult | StorefrontAuthFailure {
  const publicHeader = c.req.header("X-Shopify-Storefront-Access-Token");
  const privateHeader = c.req.header("Shopify-Storefront-Private-Token");
  const buyerIp = c.req.header("Shopify-Storefront-Buyer-IP") ?? null;

  if (publicHeader !== undefined && privateHeader !== undefined) {
    return {
      ok: false,
      status: 400,
      message: "Provide either X-Shopify-Storefront-Access-Token or Shopify-Storefront-Private-Token, not both.",
    };
  }

  const settings = getRuntimeSettings(store);
  const ss = getShopifyStore(store);

  if (publicHeader === undefined && privateHeader === undefined) {
    return {
      ok: true,
      mode: "tokenless",
      token: null,
      scopes: settings.strictScopes ? new Set<string>() : new Set(ALL_STOREFRONT_SCOPES),
      buyerIp,
    };
  }

  const isPrivate = privateHeader !== undefined;
  const rawToken = (isPrivate ? privateHeader : publicHeader)!.trim();
  if (!rawToken) {
    return {
      ok: false,
      status: 401,
      message: "Unauthorized",
    };
  }

  const expectedKind = isPrivate ? "sf_private" : "sf_public";
  const record = ss.accessTokens.findOneBy("token", rawToken);

  if (record) {
    if (record.kind !== expectedKind) {
      return {
        ok: false,
        status: 401,
        message: isPrivate
          ? "Token is not a valid Storefront private access token."
          : "Token is not a valid Storefront public access token.",
      };
    }
    if (record.revoked) {
      return { ok: false, status: 401, message: "Access token has been revoked." };
    }
    if (record.expires_at && new Date(record.expires_at).getTime() <= nowMs(store)) {
      return { ok: false, status: 401, message: "Access token has expired." };
    }
    return {
      ok: true,
      mode: isPrivate ? "private" : "public",
      token: rawToken,
      scopes: new Set(record.scopes),
      buyerIp,
    };
  }

  if (settings.strictTokens) {
    return {
      ok: false,
      status: 401,
      message: "Unauthorized",
    };
  }

  // A token that is not in the storefront token list never inherits every scope: with
  // `strict_scopes` on it behaves like a zero-scope token instead of outranking a known token.
  return {
    ok: true,
    mode: isPrivate ? "private" : "public",
    token: rawToken,
    scopes: settings.strictScopes ? new Set<string>() : new Set(ALL_STOREFRONT_SCOPES),
    buyerIp,
  };
}

export function checkStorefrontFieldAccess(
  auth: StorefrontAuthResult,
  store: Store,
  coordinate: string,
): string | null {
  const settings = getRuntimeSettings(store);

  if (auth.mode === "tokenless" && settings.strictTokens && TOKENLESS_RESTRICTED_FIELDS.has(coordinate)) {
    return `Access denied for ${coordinate} field. Tokenless access does not permit this field.`;
  }

  if (settings.strictScopes) {
    const required = REQUIRED_SCOPE_BY_COORDINATE[coordinate];
    if (required && !auth.scopes.has(required)) {
      return `Access denied for ${coordinate} field. Required access: \`${required}\` access scope.`;
    }
  }

  return null;
}

const RESOURCE_SCOPE: Record<string, string> = {
  Product: "unauthenticated_read_product_listings",
  ProductVariant: "unauthenticated_read_product_listings",
  ProductOption: "unauthenticated_read_product_listings",
  ProductOptionValue: "unauthenticated_read_product_listings",
  Collection: "unauthenticated_read_collection_listings",
  Cart: "unauthenticated_read_checkouts",
  Menu: "unauthenticated_read_content",
  MenuItem: "unauthenticated_read_content",
  Page: "unauthenticated_read_content",
  Blog: "unauthenticated_read_content",
  Article: "unauthenticated_read_content",
  Metaobject: "unauthenticated_read_metaobjects",
};

const TOKENLESS_RESTRICTED_RESOURCES = new Set(["Menu", "MenuItem", "Metaobject", "Customer"]);

export function checkStorefrontResourceAccess(
  auth: StorefrontAuthResult,
  store: Store,
  resourceType: string,
): string | null {
  const settings = getRuntimeSettings(store);

  if (auth.mode === "tokenless" && settings.strictTokens && TOKENLESS_RESTRICTED_RESOURCES.has(resourceType)) {
    return `Access denied for ${resourceType}. Tokenless access does not permit reading this resource.`;
  }

  if (settings.strictScopes) {
    const required = RESOURCE_SCOPE[resourceType];
    if (required && !auth.scopes.has(required)) {
      return `Access denied for ${resourceType}. Required access: \`${required}\` access scope.`;
    }
  }

  return null;
}
