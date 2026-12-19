import {
  cartAttributesUpdate,
  cartBuyerIdentityUpdate,
  cartDiscountCodesUpdate,
  cartLinesAdd,
  cartLinesRemove,
  cartLinesUpdate,
  cartNoteUpdate,
  createCart,
  getCartByGid,
  type CartBuyerIdentityInputRecord,
  type CartCreateInputRecord,
  type CartLineInputRecord,
  type CartLineUpdateInputRecord,
  type CartMutationResult,
} from "../../domain/cart.js";
import { chargeWork, type FieldResolverMap } from "../../graphql/attach-resolvers.js";
import type { ShopifyCart } from "../../store/entities.js";
import { tagCart, type StorefrontContext } from "../context.js";

function formatCartPayload(res: CartMutationResult) {
  return {
    cart: res.cart ? tagCart(res.cart) : null,
    userErrors: res.userErrors,
    warnings: res.warnings,
  };
}

function listLength(value: readonly unknown[] | null | undefined): number {
  return value?.length ?? 0;
}

/**
 * Charges the pricing work a mutation will trigger, using the post-mutation line and discount code
 * counts plus the mutation's own inputs. Runs before the domain write.
 */
function chargePricingWork(
  ctx: StorefrontContext,
  cart: ShopifyCart | null,
  inputLength: number,
  next: { lines?: number; codes?: number } = {},
): void {
  const lines = next.lines ?? cart?.lines.length ?? 0;
  const codes = next.codes ?? cart?.discount_codes.length ?? 0;
  chargeWork(ctx, lines * (1 + codes) + inputLength);
}

export const mutationResolvers: FieldResolverMap<StorefrontContext> = {
  Mutation: {
    cartCreate: (_src, args: { input?: CartCreateInputRecord | null }, ctx) => {
      const input = args.input;
      const lines = listLength(input?.lines);
      const codes = listLength(input?.discountCodes);
      chargeWork(ctx, lines * (1 + codes) + lines + codes + listLength(input?.attributes));
      return formatCartPayload(createCart(ctx.store, input, ctx.locale));
    },

    cartLinesAdd: (_src, args: { cartId: string; lines: CartLineInputRecord[] }, ctx) => {
      const cart = getCartByGid(ctx.store, args.cartId);
      chargePricingWork(ctx, cart, args.lines.length, {
        lines: (cart?.lines.length ?? 0) + args.lines.length,
      });
      return formatCartPayload(cartLinesAdd(ctx.store, args.cartId, args.lines));
    },

    cartLinesUpdate: (_src, args: { cartId: string; lines: CartLineUpdateInputRecord[] }, ctx) => {
      chargePricingWork(ctx, getCartByGid(ctx.store, args.cartId), args.lines.length);
      return formatCartPayload(cartLinesUpdate(ctx.store, args.cartId, args.lines));
    },

    cartLinesRemove: (_src, args: { cartId: string; lineIds?: string[] | null }, ctx) => {
      chargePricingWork(ctx, getCartByGid(ctx.store, args.cartId), args.lineIds?.length ?? 0);
      return formatCartPayload(cartLinesRemove(ctx.store, args.cartId, args.lineIds ?? []));
    },

    cartDiscountCodesUpdate: (_src, args: { cartId: string; discountCodes: string[] }, ctx) => {
      chargePricingWork(ctx, getCartByGid(ctx.store, args.cartId), args.discountCodes.length, {
        codes: args.discountCodes.length,
      });
      return formatCartPayload(cartDiscountCodesUpdate(ctx.store, args.cartId, args.discountCodes));
    },

    cartBuyerIdentityUpdate: (_src, args: { cartId: string; buyerIdentity: CartBuyerIdentityInputRecord }, ctx) => {
      chargePricingWork(ctx, getCartByGid(ctx.store, args.cartId), 0);
      return formatCartPayload(cartBuyerIdentityUpdate(ctx.store, args.cartId, args.buyerIdentity));
    },

    cartNoteUpdate: (_src, args: { cartId: string; note: string }, ctx) =>
      formatCartPayload(cartNoteUpdate(ctx.store, args.cartId, args.note)),

    cartAttributesUpdate: (_src, args: { cartId: string; attributes: Array<{ key: string; value: string }> }, ctx) => {
      chargePricingWork(ctx, getCartByGid(ctx.store, args.cartId), args.attributes.length);
      return formatCartPayload(cartAttributesUpdate(ctx.store, args.cartId, args.attributes));
    },
  },
};
