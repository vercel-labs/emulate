import { computeCartPricing, type ComputedCartLinePricing } from "../../domain/cart.js";
import { getStorefrontMetafield } from "../../domain/content.js";
import { formatCartGid, formatCartLineGid } from "../../domain/ids.js";
import { moneyV2 } from "../../domain/money.js";
import { paginateKeyset, type ConnectionArgs } from "../../domain/pagination.js";
import type { FieldResolverMap } from "../../graphql/attach-resolvers.js";
import type { ShopifyCart } from "../../store/entities.js";
import { tagMetafield, tagVariant, type StorefrontContext } from "../context.js";
import { resolveStoreUrl } from "./shared.js";

interface TaggedCartLine {
  __kind: "CartLine";
  cart: ShopifyCart;
  priced: ComputedCartLinePricing;
}

export const cartResolvers: FieldResolverMap<StorefrontContext> = {
  Cart: {
    id: (node: { entity: ShopifyCart }) => formatCartGid(node.entity.token, node.entity.key),
    createdAt: (node: { entity: ShopifyCart }) => node.entity.created_at_override,
    updatedAt: (node: { entity: ShopifyCart }) => node.entity.updated_at_override,
    note: (node: { entity: ShopifyCart }) => node.entity.note,
    checkoutUrl: (node: { entity: ShopifyCart }, _args, ctx) =>
      resolveStoreUrl(
        ctx.baseUrl,
        `/cart/c/${encodeURIComponent(node.entity.token)}?key=${encodeURIComponent(node.entity.key)}`,
      ),
    totalQuantity: (node: { entity: ShopifyCart }, _args, ctx) =>
      computeCartPricing(ctx.store, node.entity).totalQuantity,
    attributes: (node: { entity: ShopifyCart }) => node.entity.attributes,
    attribute: (node: { entity: ShopifyCart }, args: { key: string }) =>
      node.entity.attributes.find((a) => a.key === args.key) ?? null,
    buyerIdentity: (node: { entity: ShopifyCart }) => ({
      countryCode: node.entity.buyer_identity.country_code ?? node.entity.country_code,
      email: node.entity.buyer_identity.email,
      phone: node.entity.buyer_identity.phone,
      customer: null,
      deliveryAddressPreferences: [],
      preferences: null,
      purchasingCompany: null,
    }),
    discountCodes: (node: { entity: ShopifyCart }, _args, ctx) =>
      computeCartPricing(ctx.store, node.entity).discountCodes.map((d) => ({
        code: d.code,
        applicable: d.applicable,
      })),
    discountAllocations: (node: { entity: ShopifyCart }, _args, ctx) => {
      const pricing = computeCartPricing(ctx.store, node.entity);
      return pricing.discountCodes
        .filter((d) => d.applicable && d.amountMinor > 0)
        .map((d) => ({
          __kind: "CartCodeDiscountAllocation" as const,
          code: d.code,
          discountedAmount: moneyV2(d.amountMinor, pricing.currency),
          targetType: "LINE_ITEM",
        }));
    },
    discountApplications: () => [],
    appliedGiftCards: () => [],
    delivery: () => ({ addresses: [] }),
    deliveryGroups: () => ({
      edges: [],
      nodes: [],
      pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
    }),
    cost: (node: { entity: ShopifyCart }, _args, ctx) => {
      const pricing = computeCartPricing(ctx.store, node.entity);
      const zero = moneyV2(0, pricing.currency);
      return {
        subtotalAmount: moneyV2(pricing.subtotalMinor, pricing.currency),
        subtotalAmountEstimated: false,
        totalAmount: moneyV2(pricing.totalMinor, pricing.currency),
        totalAmountEstimated: false,
        // CartCost.checkoutChargeAmount equals the subtotal when no deferred payments apply.
        checkoutChargeAmount: moneyV2(pricing.subtotalMinor, pricing.currency),
        totalTaxAmount: zero,
        totalTaxAmountEstimated: true,
        totalDutyAmount: null,
        totalDutyAmountEstimated: false,
      };
    },
    estimatedCost: (node: { entity: ShopifyCart }, _args, ctx) => {
      const pricing = computeCartPricing(ctx.store, node.entity);
      const zero = moneyV2(0, pricing.currency);
      return {
        subtotalAmount: moneyV2(pricing.subtotalMinor, pricing.currency),
        totalAmount: moneyV2(pricing.totalMinor, pricing.currency),
        totalTaxAmount: zero,
        totalDutyAmount: null,
        // CartEstimatedCost.checkoutChargeAmount equals the subtotal when no deferred payments apply.
        checkoutChargeAmount: moneyV2(pricing.subtotalMinor, pricing.currency),
      };
    },
    lines: (node: { entity: ShopifyCart }, args: ConnectionArgs & { reverse?: boolean | null }, ctx) => {
      const pricing = computeCartPricing(ctx.store, node.entity);
      const tagged: TaggedCartLine[] = pricing.lines.map((priced) => ({
        __kind: "CartLine",
        cart: node.entity,
        priced,
      }));
      if (args.reverse) tagged.reverse();
      return paginateKeyset(tagged, args, (item) => item.priced.line.line_uuid);
    },
    metafield: (node: { entity: ShopifyCart }, args: { namespace?: string | null; key: string }, ctx) => {
      const gid = formatCartGid(node.entity.token, node.entity.key);
      const mf = getStorefrontMetafield(ctx.store, gid, "CART", args.namespace, args.key);
      return mf ? tagMetafield(mf, "CART") : null;
    },
    metafields: (
      node: { entity: ShopifyCart },
      args: { identifiers: Array<{ namespace?: string | null; key: string }> },
      ctx,
    ) => {
      const gid = formatCartGid(node.entity.token, node.entity.key);
      return args.identifiers.map((ident) => {
        const mf = getStorefrontMetafield(ctx.store, gid, "CART", ident.namespace, ident.key);
        return mf ? tagMetafield(mf, "CART") : null;
      });
    },
  },

  CartLine: {
    id: (node: TaggedCartLine) => formatCartLineGid(node.priced.line.line_uuid, node.cart.token),
    quantity: (node: TaggedCartLine) => node.priced.line.quantity,
    attributes: (node: TaggedCartLine) => node.priced.line.attributes,
    attribute: (node: TaggedCartLine, args: { key: string }) =>
      node.priced.line.attributes.find((a) => a.key === args.key) ?? null,
    merchandise: (node: TaggedCartLine) =>
      tagVariant(node.priced.variant, {
        priceMinor: node.priced.unitPriceMinor,
        compareAtMinor: node.priced.compareAtUnitMinor,
        currency: node.priced.currency,
      }),
    sellingPlanAllocation: () => null,
    parentRelationship: () => null,
    viewKey: () => null,
    instructions: () => ({ canRemove: true, canUpdateQuantity: true }),
    cost: (node: TaggedCartLine) => ({
      amountPerQuantity: moneyV2(node.priced.unitPriceMinor, node.priced.currency),
      compareAtAmountPerQuantity:
        node.priced.compareAtUnitMinor !== null ? moneyV2(node.priced.compareAtUnitMinor, node.priced.currency) : null,
      subtotalAmount: moneyV2(node.priced.subtotalMinor, node.priced.currency),
      totalAmount: moneyV2(node.priced.totalMinor, node.priced.currency),
    }),
    estimatedCost: (node: TaggedCartLine) => ({
      amount: moneyV2(node.priced.unitPriceMinor, node.priced.currency),
      compareAtAmount:
        node.priced.compareAtUnitMinor !== null ? moneyV2(node.priced.compareAtUnitMinor, node.priced.currency) : null,
      subtotalAmount: moneyV2(node.priced.subtotalMinor, node.priced.currency),
      totalAmount: moneyV2(node.priced.totalMinor, node.priced.currency),
    }),
    discountAllocations: (node: TaggedCartLine) =>
      node.priced.discountAllocations
        .filter((a) => a.amountMinor > 0)
        .map((a) => ({
          __kind: "CartCodeDiscountAllocation" as const,
          code: a.code,
          discountedAmount: moneyV2(a.amountMinor, node.priced.currency),
          targetType: "LINE_ITEM",
        })),
  },
};
