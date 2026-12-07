import type { Store } from "@emulators/core";
import type { StorefrontAuthResult } from "../auth/storefront.js";
import type { ComputedFilter } from "../domain/search.js";
import type { LocaleContext } from "../domain/shop.js";
import type { ExecutionTrackerContext } from "../graphql/attach-resolvers.js";
import type {
  ShopifyArticle,
  ShopifyBlog,
  ShopifyCart,
  ShopifyCartLineRecord,
  ShopifyCollection,
  ShopifyMedia,
  ShopifyMenu,
  ShopifyMenuItemNode,
  ShopifyMetafield,
  ShopifyMetaobject,
  ShopifyPage,
  ShopifyProduct,
  ShopifyProductOption,
  ShopifyProductOptionValue,
  ShopifyShop,
  ShopifyVariant,
} from "../store/entities.js";

export interface StorefrontContext extends ExecutionTrackerContext {
  store: Store;
  baseUrl: string;
  apiVersion: string;
  locale: LocaleContext;
  auth: StorefrontAuthResult;
  unimplemented: Set<string>;
  resolverCalls: number;
  workUnits: number;
}

export type TaggedNode =
  | { __kind: "Product"; entity: ShopifyProduct }
  | { __kind: "ProductVariant"; entity: ShopifyVariant }
  | { __kind: "ProductOption"; entity: ShopifyProductOption }
  | { __kind: "ProductOptionValue"; entity: ShopifyProductOptionValue }
  | { __kind: "Collection"; entity: ShopifyCollection }
  | { __kind: "Cart"; entity: ShopifyCart }
  | { __kind: "CartLine"; cart: ShopifyCart; line: ShopifyCartLineRecord; variant: ShopifyVariant }
  | { __kind: "MediaImage"; entity: ShopifyMedia }
  | { __kind: "Video"; entity: ShopifyMedia }
  | { __kind: "ExternalVideo"; entity: ShopifyMedia }
  | { __kind: "Model3d"; entity: ShopifyMedia }
  | { __kind: "Page"; entity: ShopifyPage }
  | { __kind: "Blog"; entity: ShopifyBlog }
  | { __kind: "Article"; entity: ShopifyArticle }
  | { __kind: "Menu"; entity: ShopifyMenu }
  | { __kind: "MenuItem"; entity: ShopifyMenuItemNode }
  | { __kind: "Metaobject"; entity: ShopifyMetaobject }
  | { __kind: "Metafield"; entity: ShopifyMetafield; ownerType: string }
  | { __kind: "Shop"; entity: ShopifyShop }
  | { __kind: "ShopPolicy"; id: string; handle: string; title: string; body: string; url: string }
  | { __kind: "TaxonomyCategory"; id: string; name: string; ancestors: Array<{ id: string; name: string }> }
  | {
      __kind: "ProductConnection";
      products: ShopifyProduct[];
      filters: ComputedFilter[];
      args: Record<string, unknown>;
    }
  | { __kind: "CartCodeDiscountAllocation"; code: string; discountedMinor: number; currency: string };

export interface VariantPricingOverride {
  priceMinor: number;
  compareAtMinor: number | null;
  currency: string;
}

export function tagProduct(entity: ShopifyProduct) {
  return { __kind: "Product" as const, entity };
}

/**
 * Tags a variant for storefront resolution. Cart lines pass the pricing resolved for the cart so
 * `merchandise.price` stays in the same currency as the line's own costs.
 */
export function tagVariant(entity: ShopifyVariant, pricingOverride?: VariantPricingOverride | null) {
  return { __kind: "ProductVariant" as const, entity, pricingOverride: pricingOverride ?? null };
}

export function tagOption(entity: ShopifyProductOption) {
  return { __kind: "ProductOption" as const, entity };
}

export function tagOptionValue(entity: ShopifyProductOptionValue) {
  return { __kind: "ProductOptionValue" as const, entity };
}

export function tagCollection(entity: ShopifyCollection) {
  return { __kind: "Collection" as const, entity };
}

export function tagCart(entity: ShopifyCart) {
  return { __kind: "Cart" as const, entity };
}

export function tagMedia(entity: ShopifyMedia) {
  const kind =
    entity.kind === "VIDEO"
      ? ("Video" as const)
      : entity.kind === "EXTERNAL_VIDEO"
        ? ("ExternalVideo" as const)
        : entity.kind === "MODEL_3D"
          ? ("Model3d" as const)
          : ("MediaImage" as const);
  return { __kind: kind, entity };
}

export function tagPage(entity: ShopifyPage) {
  return { __kind: "Page" as const, entity };
}

export function tagBlog(entity: ShopifyBlog) {
  return { __kind: "Blog" as const, entity };
}

export function tagArticle(entity: ShopifyArticle) {
  return { __kind: "Article" as const, entity };
}

export function tagMenu(entity: ShopifyMenu) {
  return { __kind: "Menu" as const, entity };
}

export function tagMenuItem(entity: ShopifyMenuItemNode) {
  return { __kind: "MenuItem" as const, entity };
}

export function tagMetaobject(entity: ShopifyMetaobject) {
  return { __kind: "Metaobject" as const, entity };
}

export function tagMetafield(entity: ShopifyMetafield, ownerType: string) {
  return { __kind: "Metafield" as const, entity, ownerType };
}
