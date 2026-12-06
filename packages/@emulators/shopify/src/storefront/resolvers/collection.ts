import { getCollectionProducts } from "../../domain/catalog.js";
import { getStorefrontMetafield } from "../../domain/content.js";
import { formatGid } from "../../domain/ids.js";
import { paginateKeyset, type ConnectionArgs } from "../../domain/pagination.js";
import {
  applyProductFilters,
  computeProductFacets,
  preservesIncomingProductOrder,
  productKeysetOrder,
  sortProducts,
  type ProductFilterInput,
} from "../../domain/search.js";
import type { FieldResolverMap } from "../../graphql/attach-resolvers.js";
import { getShopifyStore } from "../../store/collections.js";
import type { ShopifyCollection } from "../../store/entities.js";
import { tagMetafield, tagProduct, type StorefrontContext } from "../context.js";
import { formatFilter, mediaToImageRecord, metafieldFilterAccess, resolveStoreUrl } from "./shared.js";

function truncateText(text: string, truncateAt?: number | null): string {
  if (!truncateAt || truncateAt <= 0 || text.length <= truncateAt) return text;
  if (truncateAt <= 3) return text.slice(0, truncateAt);
  return `${text.slice(0, truncateAt - 3)}...`;
}

/**
 * COLLECTION_DEFAULT (or an omitted sortKey) follows the collection's stored sort_order. A stored
 * MANUAL order keeps the join order in which products were attached to the collection.
 */
function resolveCollectionSortKey(entity: ShopifyCollection, requested?: string | null): string {
  const explicit = requested?.trim().toUpperCase() || null;
  if (explicit && explicit !== "COLLECTION_DEFAULT") return explicit;
  const stored = entity.sort_order?.trim().toUpperCase();
  return stored && stored !== "COLLECTION_DEFAULT" ? stored : "MANUAL";
}

export const collectionResolvers: FieldResolverMap<StorefrontContext> = {
  Collection: {
    id: (node: { entity: ShopifyCollection }) => formatGid("Collection", node.entity.id),
    handle: (node: { entity: ShopifyCollection }) => node.entity.handle,
    title: (node: { entity: ShopifyCollection }) => node.entity.title,
    description: (node: { entity: ShopifyCollection }, args: { truncateAt?: number | null }) =>
      truncateText(node.entity.description, args.truncateAt),
    descriptionHtml: (node: { entity: ShopifyCollection }) => node.entity.description_html,
    updatedAt: (node: { entity: ShopifyCollection }) => node.entity.updated_at_override,
    onlineStoreUrl: (node: { entity: ShopifyCollection }, _args, ctx) =>
      resolveStoreUrl(ctx.baseUrl, `/collections/${node.entity.handle}`),
    trackingParameters: () => null,
    seo: (node: { entity: ShopifyCollection }) => ({
      title: node.entity.seo_title,
      description: node.entity.seo_description,
    }),
    image: (node: { entity: ShopifyCollection }, _args, ctx) => {
      if (!node.entity.image_media_id) return null;
      const m = getShopifyStore(ctx.store).media.get(node.entity.image_media_id);
      return m ? mediaToImageRecord(m) : null;
    },
    products: (
      node: { entity: ShopifyCollection },
      args: ConnectionArgs & {
        filters?: ProductFilterInput[] | null;
        sortKey?: string | null;
        reverse?: boolean | null;
      },
      ctx,
    ) => {
      const baseProducts = getCollectionProducts(ctx.store, node.entity);
      const facets = computeProductFacets(ctx.store, baseProducts, ctx.locale);
      const filtered = applyProductFilters(
        ctx.store,
        baseProducts,
        args.filters,
        ctx.locale,
        metafieldFilterAccess(ctx),
      );
      const sortKey = resolveCollectionSortKey(node.entity, args.sortKey);
      const sorted = sortProducts(ctx.store, filtered, sortKey, args.reverse, ctx.locale);
      // Manual order comes from the persisted join positions, so removing one product does not
      // shift the position of the products that follow it. Rule-based collections ignore joins and
      // keep their rule-based order, matching `getCollectionProducts`.
      const usesManualOrder = !(node.entity.rules && node.entity.rules.length > 0);
      const manualOrder = new Map<number, number>();
      if (usesManualOrder && preservesIncomingProductOrder(sortKey)) {
        const joins = getShopifyStore(ctx.store)
          .collectionProducts.findBy("collection_id", node.entity.id)
          .sort((a, b) => a.position - b.position || a.product_id - b.product_id);
        for (const join of joins) {
          if (!manualOrder.has(join.product_id)) {
            manualOrder.set(join.product_id, join.position);
          }
        }
      }
      const order = productKeysetOrder(ctx.store, sorted, sortKey, ctx.locale, {
        manualOrder: manualOrder.size > 0 ? manualOrder : undefined,
      });
      const connection = paginateKeyset(sorted.map(tagProduct), args, (p) => String(p.entity.id), {
        order: {
          valuesOf: (p) => order.valuesOf(p.entity),
          compareValues: order.compareValues,
          direction: args.reverse ? "desc" : "asc",
        },
      });
      return {
        ...connection,
        filters: facets.map((f) => formatFilter(ctx, f)),
      };
    },
    metafield: (node: { entity: ShopifyCollection }, args: { namespace?: string | null; key: string }, ctx) => {
      const mf = getStorefrontMetafield(
        ctx.store,
        formatGid("Collection", node.entity.id),
        "COLLECTION",
        args.namespace,
        args.key,
      );
      return mf ? tagMetafield(mf, "COLLECTION") : null;
    },
    metafields: (
      node: { entity: ShopifyCollection },
      args: { identifiers: Array<{ namespace?: string | null; key: string }> },
      ctx,
    ) => {
      const gid = formatGid("Collection", node.entity.id);
      return args.identifiers.map((ident) => {
        const mf = getStorefrontMetafield(ctx.store, gid, "COLLECTION", ident.namespace, ident.key);
        return mf ? tagMetafield(mf, "COLLECTION") : null;
      });
    },
  },
};
