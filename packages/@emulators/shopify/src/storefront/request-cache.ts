import { computeCartPricing, type ComputedCartPricing } from "../domain/cart.js";
import { getProductMatrix, getProductVariants } from "../domain/catalog.js";
import { getShop, resolveVariantPricingSet } from "../domain/shop.js";
import type { VariantMatrix } from "../domain/variant-matrix.js";
import { chargeWork } from "../graphql/attach-resolvers.js";
import { getShopifyStore } from "../store/collections.js";
import type { ShopifyCart, ShopifyMetafield, ShopifyMetafieldDefinition } from "../store/entities.js";
import type { StorefrontContext, VariantPricingOverride } from "./context.js";

/**
 * Request-scoped caches for values derivable from the store but expensive to rebuild per field.
 * Keyed by the request context so nothing survives past a single execution, and by the cart object
 * so a mutation writes a new entry instead of reading a stale one.
 */
interface RequestCache {
  matrix: Map<string, VariantMatrix>;
  pricing: Map<string, Map<string, VariantPricingOverride>>;
  cartPricing: WeakMap<ShopifyCart, ComputedCartPricing>;
  metafieldDefsByOwnerType: Map<string, Map<string, ShopifyMetafieldDefinition>> | null;
  metafieldsByOwnerGid: Map<string, Map<string, ShopifyMetafield>> | null;
}

const requestCaches = new WeakMap<StorefrontContext, RequestCache>();

function getRequestCache(ctx: StorefrontContext): RequestCache {
  let cache = requestCaches.get(ctx);
  if (!cache) {
    cache = {
      matrix: new Map(),
      pricing: new Map(),
      cartPricing: new WeakMap(),
      metafieldDefsByOwnerType: null,
      metafieldsByOwnerGid: null,
    };
    requestCaches.set(ctx, cache);
  }
  return cache;
}

export function requestMatrix(ctx: StorefrontContext, productId: number): VariantMatrix {
  const cache = getRequestCache(ctx);
  const key = String(productId);
  const cached = cache.matrix.get(key);
  if (cached) return cached;

  chargeWork(ctx, getProductVariants(ctx.store, productId).length);
  const matrix = getProductMatrix(ctx.store, productId);
  cache.matrix.set(key, matrix);
  return matrix;
}

export function requestVariantPricing(ctx: StorefrontContext, productId: number): Map<string, VariantPricingOverride> {
  const cache = getRequestCache(ctx);
  const key = String(productId);
  const cached = cache.pricing.get(key);
  if (cached) return cached;

  const variants = getProductVariants(ctx.store, productId);
  chargeWork(ctx, variants.length);
  const shop = getShop(ctx.store);
  const { prices } = resolveVariantPricingSet(variants, ctx.locale, shop.currency);

  const pricing = new Map<string, VariantPricingOverride>();
  for (const [variantId, price] of prices) {
    pricing.set(String(variantId), price);
  }
  cache.pricing.set(key, pricing);
  return pricing;
}

export function requestCartPricing(ctx: StorefrontContext, cart: ShopifyCart): ComputedCartPricing {
  const cache = getRequestCache(ctx);
  const cached = cache.cartPricing.get(cart);
  if (cached) return cached;

  chargeWork(ctx, cart.lines.length * (1 + cart.discount_codes.length));
  const pricing = computeCartPricing(ctx.store, cart);
  cache.cartPricing.set(cart, pricing);
  return pricing;
}

const NO_METAFIELD_DEFS = new Map<string, ShopifyMetafieldDefinition>();
const NO_METAFIELDS = new Map<string, ShopifyMetafield>();

/** Indexes every definition once per request, keyed by owner type and then namespace.key. */
function metafieldDefsIndex(ctx: StorefrontContext): Map<string, Map<string, ShopifyMetafieldDefinition>> {
  const cache = getRequestCache(ctx);
  if (cache.metafieldDefsByOwnerType) return cache.metafieldDefsByOwnerType;

  const defs = getShopifyStore(ctx.store).metafieldDefinitions.all();
  chargeWork(ctx, defs.length);
  const index = new Map<string, Map<string, ShopifyMetafieldDefinition>>();
  for (const def of defs) {
    let byNamespaceKey = index.get(def.owner_type);
    if (!byNamespaceKey) {
      byNamespaceKey = new Map();
      index.set(def.owner_type, byNamespaceKey);
    }
    if (!byNamespaceKey.has(def.namespace_key)) byNamespaceKey.set(def.namespace_key, def);
  }
  cache.metafieldDefsByOwnerType = index;
  return index;
}

export function requestMetafieldDefs(
  ctx: StorefrontContext,
  ownerType: string,
): Map<string, ShopifyMetafieldDefinition> {
  return metafieldDefsIndex(ctx).get(ownerType) ?? NO_METAFIELD_DEFS;
}

/** Indexes every metafield once per request, keyed by owner gid and then namespace.key. */
function metafieldsIndex(ctx: StorefrontContext): Map<string, Map<string, ShopifyMetafield>> {
  const cache = getRequestCache(ctx);
  if (cache.metafieldsByOwnerGid) return cache.metafieldsByOwnerGid;

  const rows = getShopifyStore(ctx.store).metafields.all();
  chargeWork(ctx, rows.length);
  const index = new Map<string, Map<string, ShopifyMetafield>>();
  for (const mf of rows) {
    let byNamespaceKey = index.get(mf.owner_gid);
    if (!byNamespaceKey) {
      byNamespaceKey = new Map();
      index.set(mf.owner_gid, byNamespaceKey);
    }
    if (!byNamespaceKey.has(mf.namespace_key)) byNamespaceKey.set(mf.namespace_key, mf);
  }
  cache.metafieldsByOwnerGid = index;
  return index;
}

export function requestMetafields(ctx: StorefrontContext, ownerGid: string): Map<string, ShopifyMetafield> {
  return metafieldsIndex(ctx).get(ownerGid) ?? NO_METAFIELDS;
}
