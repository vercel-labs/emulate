import {
  cartAttributesUpdate,
  cartBuyerIdentityUpdate,
  cartDiscountCodesUpdate,
  cartLinesAdd,
  cartLinesRemove,
  cartLinesUpdate,
  cartNoteUpdate,
  createCart,
  type CartBuyerIdentityInputRecord,
  type CartCreateInputRecord,
  type CartLineInputRecord,
  type CartLineUpdateInputRecord,
  type CartMutationResult,
} from "../../domain/cart.js";
import type { FieldResolverMap } from "../../graphql/attach-resolvers.js";
import { tagCart, type StorefrontContext } from "../context.js";

function formatCartPayload(res: CartMutationResult) {
  return {
    cart: res.cart ? tagCart(res.cart) : null,
    userErrors: res.userErrors,
    warnings: res.warnings,
  };
}

export const mutationResolvers: FieldResolverMap<StorefrontContext> = {
  Mutation: {
    cartCreate: (_src, args: { input?: CartCreateInputRecord | null }, ctx) =>
      formatCartPayload(createCart(ctx.store, args.input, ctx.locale)),

    cartLinesAdd: (_src, args: { cartId: string; lines: CartLineInputRecord[] }, ctx) =>
      formatCartPayload(cartLinesAdd(ctx.store, args.cartId, args.lines)),

    cartLinesUpdate: (_src, args: { cartId: string; lines: CartLineUpdateInputRecord[] }, ctx) =>
      formatCartPayload(cartLinesUpdate(ctx.store, args.cartId, args.lines)),

    cartLinesRemove: (_src, args: { cartId: string; lineIds?: string[] | null }, ctx) =>
      formatCartPayload(cartLinesRemove(ctx.store, args.cartId, args.lineIds ?? [])),

    cartDiscountCodesUpdate: (_src, args: { cartId: string; discountCodes: string[] }, ctx) =>
      formatCartPayload(cartDiscountCodesUpdate(ctx.store, args.cartId, args.discountCodes)),

    cartBuyerIdentityUpdate: (_src, args: { cartId: string; buyerIdentity: CartBuyerIdentityInputRecord }, ctx) =>
      formatCartPayload(cartBuyerIdentityUpdate(ctx.store, args.cartId, args.buyerIdentity)),

    cartNoteUpdate: (_src, args: { cartId: string; note: string }, ctx) =>
      formatCartPayload(cartNoteUpdate(ctx.store, args.cartId, args.note)),

    cartAttributesUpdate: (_src, args: { cartId: string; attributes: Array<{ key: string; value: string }> }, ctx) =>
      formatCartPayload(cartAttributesUpdate(ctx.store, args.cartId, args.attributes)),
  },
};
