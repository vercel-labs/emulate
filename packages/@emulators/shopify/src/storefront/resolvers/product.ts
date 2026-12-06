import {
  getCollectionsForProduct,
  getProductCompareAtPriceRange,
  getProductMatrix,
  getProductMedia,
  getProductPriceRange,
  getProductTotalInventory,
  getProductVariants,
  getVariantQuantityAvailable,
  isProductAvailableForSale,
  isVariantAvailableForSale,
  isVariantTracked,
} from "../../domain/catalog.js";
import { getStorefrontMetafield } from "../../domain/content.js";
import { formatGid } from "../../domain/ids.js";
import { moneyV2 } from "../../domain/money.js";
import { compareTextOrderTuples, paginateKeyset, type ConnectionArgs } from "../../domain/pagination.js";
import { getShop, resolveVariantPricingSet } from "../../domain/shop.js";
import type { SelectedOptionInput } from "../../domain/variant-matrix.js";
import type { FieldResolverMap } from "../../graphql/attach-resolvers.js";
import { getShopifyStore } from "../../store/collections.js";
import type {
  ShopifyProduct,
  ShopifyProductOption,
  ShopifyProductOptionValue,
  ShopifyVariant,
} from "../../store/entities.js";
import {
  tagCollection,
  tagMedia,
  tagMetafield,
  tagOption,
  tagOptionValue,
  tagProduct,
  tagVariant,
  type StorefrontContext,
  type VariantPricingOverride,
} from "../context.js";
import { mediaToImageRecord, resolveStoreUrl } from "./shared.js";

function truncateText(text: string, truncateAt?: number | null): string {
  if (!truncateAt || truncateAt <= 0 || text.length <= truncateAt) return text;
  if (truncateAt <= 3) return text.slice(0, truncateAt);
  return `${text.slice(0, truncateAt - 3)}...`;
}

interface TaggedVariant {
  entity: ShopifyVariant;
  pricingOverride?: VariantPricingOverride | null;
}

/**
 * Resolves a tagged variant's price. Cart lines carry the pricing already resolved for the cart, so
 * merchandise prices match the line costs; everywhere else the variant's product siblings are
 * resolved as one coherent pricing set.
 */
function resolveTaggedVariantPrice(node: TaggedVariant, ctx: StorefrontContext): VariantPricingOverride {
  if (node.pricingOverride) return node.pricingOverride;
  const shop = getShop(ctx.store);
  const siblings = getProductVariants(ctx.store, node.entity.product_id);
  const { prices } = resolveVariantPricingSet(siblings, ctx.locale, shop.currency);
  return prices.get(node.entity.id)!;
}

export const productResolvers: FieldResolverMap<StorefrontContext> = {
  Product: {
    id: (node: { entity: ShopifyProduct }) => formatGid("Product", node.entity.id),
    handle: (node: { entity: ShopifyProduct }) => node.entity.handle,
    title: (node: { entity: ShopifyProduct }) => node.entity.title,
    description: (node: { entity: ShopifyProduct }, args: { truncateAt?: number | null }) =>
      truncateText(node.entity.description, args.truncateAt),
    descriptionHtml: (node: { entity: ShopifyProduct }) => node.entity.description_html,
    vendor: (node: { entity: ShopifyProduct }) => node.entity.vendor,
    productType: (node: { entity: ShopifyProduct }) => node.entity.product_type,
    tags: (node: { entity: ShopifyProduct }) => node.entity.tags,
    isGiftCard: (node: { entity: ShopifyProduct }) => node.entity.is_gift_card,
    requiresSellingPlan: (node: { entity: ShopifyProduct }) => node.entity.requires_selling_plan,
    createdAt: (node: { entity: ShopifyProduct }) => node.entity.created_at_override,
    updatedAt: (node: { entity: ShopifyProduct }) => node.entity.updated_at_override,
    publishedAt: (node: { entity: ShopifyProduct }) => node.entity.published_at ?? node.entity.created_at_override,
    onlineStoreUrl: (node: { entity: ShopifyProduct }, _args, ctx) =>
      resolveStoreUrl(ctx.baseUrl, `/products/${node.entity.handle}`),
    trackingParameters: () => null,
    availableForSale: (node: { entity: ShopifyProduct }, _args, ctx) =>
      isProductAvailableForSale(ctx.store, node.entity.id),
    totalInventory: (node: { entity: ShopifyProduct }, _args, ctx) =>
      getProductTotalInventory(ctx.store, node.entity.id),
    seo: (node: { entity: ShopifyProduct }) => ({
      title: node.entity.seo_title,
      description: node.entity.seo_description,
    }),
    category: (node: { entity: ShopifyProduct }) => node.entity.category,
    featuredImage: (node: { entity: ShopifyProduct }, _args, ctx) => {
      const ss = getShopifyStore(ctx.store);
      const media = node.entity.featured_media_id
        ? ss.media.get(node.entity.featured_media_id)
        : getProductMedia(ctx.store, node.entity.id).find((m) => m.kind === "IMAGE");
      return media ? mediaToImageRecord(media) : null;
    },
    images: (node: { entity: ShopifyProduct }, args: ConnectionArgs & { reverse?: boolean | null }, ctx) => {
      const imgs = getProductMedia(ctx.store, node.entity.id)
        .filter((m) => m.kind === "IMAGE")
        .map(mediaToImageRecord);
      if (args.reverse) imgs.reverse();
      return paginateKeyset(imgs, args, (img) => img.id);
    },
    media: (node: { entity: ShopifyProduct }, args: ConnectionArgs & { reverse?: boolean | null }, ctx) => {
      const items = getProductMedia(ctx.store, node.entity.id).map(tagMedia);
      if (args.reverse) items.reverse();
      return paginateKeyset(items, args, (m) => String(m.entity.id));
    },
    priceRange: (node: { entity: ShopifyProduct }, _args, ctx) => {
      const range = getProductPriceRange(ctx.store, node.entity.id, ctx.locale);
      return {
        minVariantPrice: moneyV2(range.minMinor, range.currency),
        maxVariantPrice: moneyV2(range.maxMinor, range.currency),
      };
    },
    compareAtPriceRange: (node: { entity: ShopifyProduct }, _args, ctx) => {
      const range = getProductCompareAtPriceRange(ctx.store, node.entity.id, ctx.locale);
      return {
        minVariantPrice: moneyV2(range.minMinor, range.currency),
        maxVariantPrice: moneyV2(range.maxMinor, range.currency),
      };
    },
    options: (node: { entity: ShopifyProduct }, args: { first?: number | null }, ctx) => {
      const matrix = getProductMatrix(ctx.store, node.entity.id);
      const hasFirst = args.first !== undefined && args.first !== null;
      const opts = hasFirst ? matrix.options.slice(0, Math.max(0, args.first!)) : matrix.options;
      return opts.map(tagOption);
    },
    encodedVariantExistence: (node: { entity: ShopifyProduct }, _args, ctx) =>
      getProductMatrix(ctx.store, node.entity.id).encodedVariantExistence,
    encodedVariantAvailability: (node: { entity: ShopifyProduct }, _args, ctx) =>
      getProductMatrix(ctx.store, node.entity.id).encodedVariantAvailability,
    variantsCount: (node: { entity: ShopifyProduct }, _args, ctx) => ({
      count: getProductVariants(ctx.store, node.entity.id).length,
      precision: "EXACT",
    }),
    variants: (
      node: { entity: ShopifyProduct },
      args: ConnectionArgs & { reverse?: boolean | null; sortKey?: string | null },
      ctx,
    ) => {
      const shop = getShop(ctx.store);
      const variants = [...getProductVariants(ctx.store, node.entity.id)];
      const variantSortKey =
        args.sortKey === "PRICE" || args.sortKey === "TITLE" || args.sortKey === "SKU" || args.sortKey === "ID"
          ? args.sortKey
          : "POSITION";
      let prices: Map<number, { priceMinor: number }> | null = null;
      if (variantSortKey === "PRICE") {
        prices = resolveVariantPricingSet(variants, ctx.locale, shop.currency).prices;
        variants.sort((a, b) => prices!.get(a.id)!.priceMinor - prices!.get(b.id)!.priceMinor || a.id - b.id);
      } else if (variantSortKey === "TITLE") {
        variants.sort((a, b) => a.title.localeCompare(b.title) || a.id - b.id);
      } else if (variantSortKey === "SKU") {
        variants.sort((a, b) => (a.sku ?? "").localeCompare(b.sku ?? "") || a.id - b.id);
      } else if (variantSortKey === "ID") {
        variants.sort((a, b) => a.id - b.id);
      } else {
        variants.sort((a, b) => a.position - b.position || a.id - b.id);
      }
      if (args.reverse) variants.reverse();
      return paginateKeyset(
        variants.map((v) => tagVariant(v)),
        args,
        (v) => String(v.entity.id),
        {
          order: {
            valuesOf: (v) => {
              if (variantSortKey === "PRICE") return [prices?.get(v.entity.id)?.priceMinor ?? 0, v.entity.id];
              if (variantSortKey === "TITLE") return [v.entity.title, v.entity.id];
              if (variantSortKey === "SKU") return [v.entity.sku ?? "", v.entity.id];
              if (variantSortKey === "POSITION") return [v.entity.position, v.entity.id];
              return [v.entity.id, v.entity.id];
            },
            compareValues: compareTextOrderTuples,
            direction: args.reverse ? "desc" : "asc",
          },
        },
      );
    },
    selectedOrFirstAvailableVariant: (
      node: { entity: ShopifyProduct },
      args: {
        selectedOptions?: SelectedOptionInput[] | null;
        ignoreUnknownOptions?: boolean | null;
        caseInsensitiveMatch?: boolean | null;
      },
      ctx,
    ) => {
      const matrix = getProductMatrix(ctx.store, node.entity.id);
      const variant = matrix.selectedOrFirstAvailableVariant(args.selectedOptions, {
        ignoreUnknownOptions: args.ignoreUnknownOptions,
        caseInsensitiveMatch: args.caseInsensitiveMatch,
      });
      return variant ? tagVariant(variant) : null;
    },
    variantBySelectedOptions: (
      node: { entity: ShopifyProduct },
      args: {
        selectedOptions: SelectedOptionInput[];
        ignoreUnknownOptions?: boolean | null;
        caseInsensitiveMatch?: boolean | null;
      },
      ctx,
    ) => {
      const matrix = getProductMatrix(ctx.store, node.entity.id);
      const variant = matrix.variantBySelectedOptions(args.selectedOptions, {
        ignoreUnknownOptions: args.ignoreUnknownOptions,
        caseInsensitiveMatch: args.caseInsensitiveMatch,
      });
      return variant ? tagVariant(variant) : null;
    },
    adjacentVariants: (
      node: { entity: ShopifyProduct },
      args: {
        selectedOptions?: SelectedOptionInput[] | null;
        ignoreUnknownOptions?: boolean | null;
        caseInsensitiveMatch?: boolean | null;
      },
      ctx,
    ) => {
      const matrix = getProductMatrix(ctx.store, node.entity.id);
      return matrix
        .adjacentVariants(args.selectedOptions, {
          ignoreUnknownOptions: args.ignoreUnknownOptions,
          caseInsensitiveMatch: args.caseInsensitiveMatch,
        })
        .map((v) => tagVariant(v));
    },
    collections: (node: { entity: ShopifyProduct }, args: ConnectionArgs & { reverse?: boolean | null }, ctx) => {
      const cols = getCollectionsForProduct(ctx.store, node.entity);
      const totalCount = cols.length;
      if (args.reverse) cols.reverse();
      return {
        ...paginateKeyset(cols.map(tagCollection), args, (c) => String(c.entity.id)),
        totalCount,
      };
    },
    sellingPlanGroups: () => ({
      edges: [],
      nodes: [],
      pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
    }),
    metafield: (node: { entity: ShopifyProduct }, args: { namespace?: string | null; key: string }, ctx) => {
      const mf = getStorefrontMetafield(
        ctx.store,
        formatGid("Product", node.entity.id),
        "PRODUCT",
        args.namespace,
        args.key,
      );
      return mf ? tagMetafield(mf, "PRODUCT") : null;
    },
    metafields: (
      node: { entity: ShopifyProduct },
      args: { identifiers: Array<{ namespace?: string | null; key: string }> },
      ctx,
    ) => {
      const gid = formatGid("Product", node.entity.id);
      return args.identifiers.map((ident) => {
        const mf = getStorefrontMetafield(ctx.store, gid, "PRODUCT", ident.namespace, ident.key);
        return mf ? tagMetafield(mf, "PRODUCT") : null;
      });
    },
  },

  ProductOption: {
    id: (node: { entity: ShopifyProductOption }) => formatGid("ProductOption", node.entity.id),
    name: (node: { entity: ShopifyProductOption }) => node.entity.name,
    values: (node: { entity: ShopifyProductOption }, _args, ctx) => {
      const matrix = getProductMatrix(ctx.store, node.entity.product_id);
      return (matrix.optionValuesByOptionId.get(node.entity.id) ?? []).map((v) => v.name);
    },
    optionValues: (node: { entity: ShopifyProductOption }, _args, ctx) => {
      const matrix = getProductMatrix(ctx.store, node.entity.product_id);
      return (matrix.optionValuesByOptionId.get(node.entity.id) ?? []).map(tagOptionValue);
    },
  },

  ProductOptionValue: {
    id: (node: { entity: ShopifyProductOptionValue }) => formatGid("ProductOptionValue", node.entity.id),
    name: (node: { entity: ShopifyProductOptionValue }) => node.entity.name,
    swatch: (node: { entity: ShopifyProductOptionValue }, _args, ctx) => {
      if (!node.entity.swatch) return null;
      const ss = getShopifyStore(ctx.store);
      const imageMedia = node.entity.swatch.image_media_id
        ? ss.media.get(node.entity.swatch.image_media_id)
        : undefined;
      return {
        color: node.entity.swatch.color,
        image: imageMedia ? tagMedia(imageMedia) : null,
      };
    },
    firstSelectableVariant: (node: { entity: ShopifyProductOptionValue }, _args, ctx) => {
      const matrix = getProductMatrix(ctx.store, node.entity.product_id);
      const variant = matrix.firstSelectableVariantForValue(node.entity.id);
      return variant ? tagVariant(variant) : null;
    },
  },

  ProductVariant: {
    id: (node: { entity: ShopifyVariant }) => formatGid("ProductVariant", node.entity.id),
    title: (node: { entity: ShopifyVariant }) => node.entity.title,
    sku: (node: { entity: ShopifyVariant }) => node.entity.sku,
    barcode: (node: { entity: ShopifyVariant }) => node.entity.barcode,
    availableForSale: (node: { entity: ShopifyVariant }, _args, ctx) =>
      isVariantAvailableForSale(ctx.store, node.entity),
    currentlyNotInStock: (node: { entity: ShopifyVariant }, _args, ctx) => {
      if (!isVariantTracked(ctx.store, node.entity)) return false;
      const qty = getVariantQuantityAvailable(ctx.store, node.entity);
      return qty <= 0 && node.entity.inventory_policy === "CONTINUE";
    },
    quantityAvailable: (node: { entity: ShopifyVariant }, _args, ctx) =>
      isVariantTracked(ctx.store, node.entity) ? getVariantQuantityAvailable(ctx.store, node.entity) : null,
    requiresShipping: (node: { entity: ShopifyVariant }) => node.entity.requires_shipping,
    taxable: (node: { entity: ShopifyVariant }) => node.entity.taxable,
    weight: (node: { entity: ShopifyVariant }) => node.entity.weight,
    weightUnit: (node: { entity: ShopifyVariant }) => node.entity.weight_unit,
    requiresComponents: () => false,
    price: (node: TaggedVariant, _args, ctx) => {
      const resolved = resolveTaggedVariantPrice(node, ctx);
      return moneyV2(resolved.priceMinor, resolved.currency);
    },
    priceV2: (node: TaggedVariant, _args, ctx) => {
      const resolved = resolveTaggedVariantPrice(node, ctx);
      return moneyV2(resolved.priceMinor, resolved.currency);
    },
    compareAtPrice: (node: TaggedVariant, _args, ctx) => {
      const resolved = resolveTaggedVariantPrice(node, ctx);
      return resolved.compareAtMinor !== null ? moneyV2(resolved.compareAtMinor, resolved.currency) : null;
    },
    compareAtPriceV2: (node: TaggedVariant, _args, ctx) => {
      const resolved = resolveTaggedVariantPrice(node, ctx);
      return resolved.compareAtMinor !== null ? moneyV2(resolved.compareAtMinor, resolved.currency) : null;
    },
    selectedOptions: (node: { entity: ShopifyVariant }, _args, ctx) =>
      getProductMatrix(ctx.store, node.entity.product_id).selectedOptionsForVariant(node.entity),
    image: (node: { entity: ShopifyVariant }, _args, ctx) => {
      const ss = getShopifyStore(ctx.store);
      if (node.entity.image_media_id) {
        const m = ss.media.get(node.entity.image_media_id);
        if (m) return mediaToImageRecord(m);
      }
      const product = ss.products.get(node.entity.product_id);
      if (product?.featured_media_id) {
        const m = ss.media.get(product.featured_media_id);
        if (m) return mediaToImageRecord(m);
      }
      return null;
    },
    product: (node: { entity: ShopifyVariant }, _args, ctx) => {
      const ss = getShopifyStore(ctx.store);
      const prod = ss.products.get(node.entity.product_id);
      if (!prod) throw new Error(`Parent product ${node.entity.product_id} not found for variant ${node.entity.id}`);
      return tagProduct(prod);
    },
    quantityRule: () => ({ increment: 1, maximum: null, minimum: 1 }),
    sellingPlanAllocations: () => ({
      edges: [],
      nodes: [],
      pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
    }),
    components: () => ({
      edges: [],
      nodes: [],
      pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
    }),
    groupedBy: () => ({
      edges: [],
      nodes: [],
      pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
    }),
    quantityPriceBreaks: () => ({
      edges: [],
      nodes: [],
      pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
    }),
    storeAvailability: () => ({
      edges: [],
      nodes: [],
      pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
    }),
    unitPrice: () => null,
    unitPriceMeasurement: () => null,
    shopPayInstallmentsPricing: () => null,
    metafield: (node: { entity: ShopifyVariant }, args: { namespace?: string | null; key: string }, ctx) => {
      const mf = getStorefrontMetafield(
        ctx.store,
        formatGid("ProductVariant", node.entity.id),
        "PRODUCTVARIANT",
        args.namespace,
        args.key,
      );
      return mf ? tagMetafield(mf, "PRODUCTVARIANT") : null;
    },
    metafields: (
      node: { entity: ShopifyVariant },
      args: { identifiers: Array<{ namespace?: string | null; key: string }> },
      ctx,
    ) => {
      const gid = formatGid("ProductVariant", node.entity.id);
      return args.identifiers.map((ident) => {
        const mf = getStorefrontMetafield(ctx.store, gid, "PRODUCTVARIANT", ident.namespace, ident.key);
        return mf ? tagMetafield(mf, "PRODUCTVARIANT") : null;
      });
    },
  },
};
