import { randomBytes, randomUUID } from "node:crypto";
import type { Store } from "@emulators/core";
import { getShopifyStore, insertRow, updateRow } from "../store/collections.js";
import type {
  ShopifyAttribute,
  ShopifyCart,
  ShopifyCartLineRecord,
  ShopifyDiscount,
  ShopifyVariant,
} from "../store/entities.js";
import {
  decrementVariantInventory,
  getVariantQuantityAvailable,
  isProductVisibleOnStorefront,
  isVariantAvailableForSale,
  isVariantTracked,
} from "./catalog.js";
import { nowIso, nowMs } from "./clock.js";
import { emitDomainEvent } from "./events.js";
import { formatCartGid, formatCartLineGid, formatGid, parseCartId, parseCartLineId, parseGid } from "./ids.js";
import {
  convertShopMinorUnits,
  getShop,
  resolveLocaleContext,
  resolveVariantPricingSet,
  type LocaleContext,
} from "./shop.js";

export interface CartUserErrorResult {
  code: string;
  field: string[] | null;
  message: string;
}

export interface CartWarningResult {
  code: string;
  message: string;
  target: string;
}

export interface CartMutationResult {
  cart: ShopifyCart | null;
  userErrors: CartUserErrorResult[];
  warnings: CartWarningResult[];
}

export interface CartLineInputRecord {
  merchandiseId: string;
  quantity?: number | null;
  attributes?: Array<{ key: string; value: string }> | null;
  sellingPlanId?: string | null;
}

export interface CartLineUpdateInputRecord {
  id: string;
  merchandiseId?: string | null;
  quantity?: number | null;
  attributes?: Array<{ key: string; value: string }> | null;
  sellingPlanId?: string | null;
}

export interface CartBuyerIdentityInputRecord {
  countryCode?: string | null;
  email?: string | null;
  phone?: string | null;
  customerAccessToken?: string | null;
}

export interface CartCreateInputRecord {
  lines?: CartLineInputRecord[] | null;
  discountCodes?: string[] | null;
  attributes?: Array<{ key: string; value: string }> | null;
  note?: string | null;
  buyerIdentity?: CartBuyerIdentityInputRecord | null;
}

const MAX_CART_LINE_INPUTS = 250;
const MAX_CART_LINES = 500;
const MAX_CART_ATTRIBUTES = 250;
const MAX_LINE_ATTRIBUTES = 50;
const MAX_ATTRIBUTE_KEY_BYTES = 255;
const MAX_ATTRIBUTE_VALUE_BYTES = 1024;
const MAX_DISCOUNT_CODE_INPUTS = 250;
const MAX_DISCOUNT_CODE_BYTES = 255;
const MAX_BUYER_EMAIL_BYTES = 255;
const MAX_BUYER_PHONE_BYTES = 64;
const MAX_CUSTOMER_ACCESS_TOKEN_BYTES = 2048;
const MAX_NOTE_CHARS = 5000;
const MAX_NOTE_BYTES = MAX_NOTE_CHARS * 4;
const MAX_SELLING_PLAN_ID_BYTES = 255;
const MAX_MERCHANDISE_ID_BYTES = 255;
const MAX_CART_LINE_ID_BYTES = 512;
export const CART_LINE_ID_MAX_BYTES = MAX_CART_LINE_ID_BYTES;

function lineMergeKey(variantId: number, attributeSig: string, sellingPlanId: string | null): string {
  return JSON.stringify([variantId, attributeSig, sellingPlanId]);
}

function indexCartLines(lines: readonly ShopifyCartLineRecord[]): Map<string, ShopifyCartLineRecord> {
  const index = new Map<string, ShopifyCartLineRecord>();
  for (const line of lines) {
    const key = lineMergeKey(line.variant_id, attributeSignature(line.attributes), line.selling_plan_id);
    if (!index.has(key)) index.set(key, line);
  }
  return index;
}

function tooManyValuesError(field: string[], message: string): CartUserErrorResult {
  return { code: "INVALID", field, message };
}

function validateAttributes(
  attrs: Array<{ key: string; value?: string | null }> | null | undefined,
  field: string[],
  maxCount: number,
  owner: "cart" | "cart line",
): CartUserErrorResult | null {
  if (!attrs) return null;
  if (attrs.length > maxCount) {
    return tooManyValuesError(field, `A ${owner} cannot have more than ${maxCount} attributes.`);
  }
  for (let index = 0; index < attrs.length; index++) {
    const attribute = attrs[index]!;
    if (Buffer.byteLength(attribute.key, "utf8") > MAX_ATTRIBUTE_KEY_BYTES) {
      return {
        code: "INVALID",
        field: [...field, String(index), "key"],
        message: `Attribute keys cannot exceed ${MAX_ATTRIBUTE_KEY_BYTES} bytes.`,
      };
    }
    if (Buffer.byteLength(attribute.value ?? "", "utf8") > MAX_ATTRIBUTE_VALUE_BYTES) {
      return {
        code: "INVALID",
        field: [...field, String(index), "value"],
        message: `Attribute values cannot exceed ${MAX_ATTRIBUTE_VALUE_BYTES} bytes.`,
      };
    }
  }
  return null;
}

function normalizeAttributes(attrs?: Array<{ key: string; value?: string | null }> | null): ShopifyAttribute[] {
  if (!attrs || attrs.length === 0) return [];
  return attrs.map((a) => ({ key: a.key, value: a.value ?? null }));
}

function exceedsBytes(value: string | null | undefined, maxBytes: number): boolean {
  return typeof value === "string" && Buffer.byteLength(value, "utf8") > maxBytes;
}

function validateBuyerIdentity(
  input: CartBuyerIdentityInputRecord | null | undefined,
  field: string[],
): CartUserErrorResult | null {
  if (!input) return null;
  const limits = [
    ["email", input.email, MAX_BUYER_EMAIL_BYTES],
    ["phone", input.phone, MAX_BUYER_PHONE_BYTES],
    ["customerAccessToken", input.customerAccessToken, MAX_CUSTOMER_ACCESS_TOKEN_BYTES],
  ] as const;
  for (const [name, value, maxBytes] of limits) {
    if (exceedsBytes(value, maxBytes)) {
      return {
        code: "INVALID",
        field: [...field, name],
        message: `Buyer identity ${name} cannot exceed ${maxBytes} bytes.`,
      };
    }
  }
  return null;
}

function validateNote(note: string | null | undefined, field: string[]): CartUserErrorResult | null {
  if (typeof note !== "string") return null;
  if (note.length > MAX_NOTE_CHARS || exceedsBytes(note, MAX_NOTE_BYTES)) {
    return {
      code: "NOTE_TOO_LONG",
      field,
      message: `Cart note cannot exceed ${MAX_NOTE_CHARS} characters.`,
    };
  }
  return null;
}

function validateDiscountCodes(
  codes: readonly string[] | null | undefined,
  field: string[],
): CartUserErrorResult | null {
  if (!codes) return null;
  for (let index = 0; index < codes.length; index++) {
    if (exceedsBytes(codes[index], MAX_DISCOUNT_CODE_BYTES)) {
      return {
        code: "INVALID",
        field: [...field, String(index)],
        message: `Discount codes cannot exceed ${MAX_DISCOUNT_CODE_BYTES} bytes.`,
      };
    }
  }
  return null;
}

function attributeSignature(attrs: readonly ShopifyAttribute[]): string {
  return JSON.stringify(
    [...attrs].sort((a, b) => {
      if (a.key !== b.key) return a.key < b.key ? -1 : 1;
      const aValue = a.value ?? "";
      const bValue = b.value ?? "";
      if (aValue === bValue) return 0;
      return aValue < bValue ? -1 : 1;
    }),
  );
}

function normalizeDiscountCodes(codes?: readonly string[] | null): string[] {
  if (!codes || codes.length === 0) return [];
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of codes) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(trimmed);
  }
  return normalized;
}

function findVariantForMerchandise(store: Store, merchandiseId: string): ShopifyVariant | null {
  const parsed = parseGid(merchandiseId);
  if (!parsed || parsed.type !== "ProductVariant" || parsed.numericId === null) return null;
  const ss = getShopifyStore(store);
  const variant = ss.variants.get(parsed.numericId);
  if (!variant) return null;
  const product = ss.products.get(variant.product_id);
  if (!product || !isProductVisibleOnStorefront(store, product)) return null;
  return variant;
}

function clampLinesAggregateStock(
  store: Store,
  lines: ShopifyCartLineRecord[],
  cartToken: string,
  warnings: CartWarningResult[],
): ShopifyCartLineRecord[] {
  const ss = getShopifyStore(store);
  const usedByInventoryItem = new Map<number, number>();
  const kept: ShopifyCartLineRecord[] = [];

  for (const line of lines) {
    const variant = ss.variants.get(line.variant_id);
    if (!variant) continue;
    if (variant.inventory_policy === "CONTINUE" || !isVariantTracked(store, variant)) {
      kept.push(line);
      continue;
    }

    const totalAvail = Math.max(0, getVariantQuantityAvailable(store, variant));
    const alreadyUsed = usedByInventoryItem.get(variant.inventory_item_id) ?? 0;
    const remaining = Math.max(0, totalAvail - alreadyUsed);
    const targetGid = formatCartLineGid(line.line_uuid, cartToken);

    if (remaining === 0) {
      warnings.push({
        code: totalAvail === 0 ? "MERCHANDISE_OUT_OF_STOCK" : "MERCHANDISE_NOT_ENOUGH_STOCK",
        message:
          totalAvail === 0
            ? `The product '${variant.title}' is out of stock.`
            : `No additional stock of '${variant.title}' is available.`,
        target: targetGid,
      });
      continue;
    }

    if (line.quantity > remaining) {
      warnings.push({
        code: "MERCHANDISE_NOT_ENOUGH_STOCK",
        message: `Only ${totalAvail} of '${variant.title}' available; quantity adjusted.`,
        target: targetGid,
      });
      line.quantity = remaining;
    }

    usedByInventoryItem.set(variant.inventory_item_id, alreadyUsed + line.quantity);
    kept.push(line);
  }

  return kept;
}

export function getCartByGid(store: Store, cartGid: string): ShopifyCart | null {
  const parsed = parseCartId(cartGid);
  if (!parsed || !parsed.key) return null;
  const ss = getShopifyStore(store);
  const cart = ss.carts.findOneBy("token", parsed.token);
  if (!cart) return null;
  if (cart.key !== parsed.key) return null;
  if (cart.completed_at !== null) return null;
  return cart;
}

export function getCartByToken(store: Store, token: string, key: string | null | undefined): ShopifyCart | null {
  if (!key) return null;
  const ss = getShopifyStore(store);
  const cart = ss.carts.findOneBy("token", token);
  if (!cart) return null;
  if (cart.key !== key) return null;
  if (cart.completed_at !== null) return null;
  return cart;
}

/**
 * Returns active lines filtering out any lines pointing at deleted or unpublished variants.
 */
export function getActiveCartLines(
  store: Store,
  cart: ShopifyCart,
): Array<{ line: ShopifyCartLineRecord; variant: ShopifyVariant }> {
  const ss = getShopifyStore(store);
  const out: Array<{ line: ShopifyCartLineRecord; variant: ShopifyVariant }> = [];
  for (const line of cart.lines) {
    const variant = ss.variants.get(line.variant_id);
    if (!variant) continue;
    const product = ss.products.get(variant.product_id);
    if (!product || !isProductVisibleOnStorefront(store, product)) continue;
    out.push({ line, variant });
  }
  return out;
}

export interface ComputedCartLineDiscountAllocation {
  code: string;
  amountMinor: number;
}

export interface ComputedCartLinePricing {
  line: ShopifyCartLineRecord;
  variant: ShopifyVariant;
  unitPriceMinor: number;
  compareAtUnitMinor: number | null;
  subtotalMinor: number;
  discountMinor: number;
  totalMinor: number;
  currency: string;
  discountAllocations: ComputedCartLineDiscountAllocation[];
}

export interface ComputedCartDiscountCode {
  code: string;
  applicable: boolean;
  discount: ShopifyDiscount | null;
  /** Amount attributed to this code alone, expressed in the cart currency. */
  amountMinor: number;
}

export interface ComputedCartPricing {
  currency: string;
  totalQuantity: number;
  subtotalMinor: number;
  discountMinor: number;
  totalMinor: number;
  lines: ComputedCartLinePricing[];
  discountCodes: ComputedCartDiscountCode[];
}

/** Parses a discount window bound: absent bounds are open-ended, malformed ones fail closed. */
function parseWindowBound(value: string | null): number | "invalid" | null {
  if (value === null || value === undefined) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : "invalid";
}

function isDiscountActive(store: Store, discount: ShopifyDiscount): boolean {
  if (!discount.active) return false;
  const now = nowMs(store);
  const startsAt = parseWindowBound(discount.starts_at);
  if (startsAt === "invalid") return false;
  if (startsAt !== null && startsAt > now) return false;
  const endsAt = parseWindowBound(discount.ends_at);
  if (endsAt === "invalid") return false;
  if (endsAt !== null && endsAt < now) return false;
  return true;
}

interface LineDiscountPlan {
  /** Discount per line in line order, summing to the cart's total discount. */
  lineDiscounts: number[];
  /** Per-code allocations per line in line order, each code summing to its cart-level amount. */
  allocations: ComputedCartLineDiscountAllocation[][];
}

/**
 * Distributes every applied code's cart-level amount across the cart lines.
 *
 * Each code is spread on its own, proportionally to line subtotals with largest-remainder
 * rounding, so a code's allocations always sum to that code's cart-level amount. Line discounts
 * are the row sums of the resulting matrix, which keeps every line's allocations equal to its
 * discount and every line at or below its own subtotal.
 */
function allocateDiscountsAcrossLines(
  lineSubtotals: readonly number[],
  codes: readonly ComputedCartDiscountCode[],
): LineDiscountPlan {
  const allocations: ComputedCartLineDiscountAllocation[][] = lineSubtotals.map(() => []);
  const lineDiscounts = lineSubtotals.map(() => 0);
  const capacityLeft = lineSubtotals.map((subtotal) => Math.max(0, subtotal));

  for (const code of codes) {
    const pending = code.amountMinor;
    if (pending <= 0) continue;
    const eligible = lineSubtotals.map((_, index) => index).filter((index) => capacityLeft[index]! > 0);
    if (eligible.length === 0) break;

    const weightTotal = eligible.reduce((sum, index) => sum + lineSubtotals[index]!, 0);
    const weightBig = BigInt(weightTotal);
    const shares = eligible.map((index) => {
      const weighted = BigInt(pending) * BigInt(lineSubtotals[index]!);
      const floor = weightBig > 0n ? Number(weighted / weightBig) : 0;
      return {
        index,
        remainder: weightBig > 0n ? weighted % weightBig : 0n,
        capacity: capacityLeft[index]!,
        amount: Math.min(floor, capacityLeft[index]!),
      };
    });

    let unassigned = pending - shares.reduce((sum, share) => sum + share.amount, 0);
    // Largest remainder first, then the line with the most room left, then line order. Rounding is
    // deterministic and spreads a code across lines instead of stacking every remainder on one.
    const byRemainder = [...shares].sort((a, b) => {
      if (a.remainder !== b.remainder) return a.remainder > b.remainder ? -1 : 1;
      if (a.capacity !== b.capacity) return b.capacity - a.capacity;
      return a.index - b.index;
    });
    while (unassigned > 0) {
      let progressed = false;
      for (const share of byRemainder) {
        if (unassigned === 0) break;
        if (capacityLeft[share.index]! - share.amount <= 0) continue;
        share.amount += 1;
        unassigned -= 1;
        progressed = true;
      }
      if (!progressed) break;
    }

    for (const share of shares) {
      if (share.amount <= 0) continue;
      allocations[share.index]!.push({ code: code.code, amountMinor: share.amount });
      lineDiscounts[share.index]! += share.amount;
      capacityLeft[share.index]! -= share.amount;
    }
  }

  return { lineDiscounts, allocations };
}

export function computeCartPricing(store: Store, cart: ShopifyCart): ComputedCartPricing {
  const ss = getShopifyStore(store);
  const shop = getShop(store);
  const locale = resolveLocaleContext(store, {
    country: cart.country_code,
    language: cart.language_code,
  });

  const active = getActiveCartLines(store, cart);
  const resolved = resolveVariantPricingSet(
    active.map((a) => a.variant),
    locale,
    shop.currency,
  );
  // With no active line there is no variant price to resolve a market currency from, so the cart
  // keeps the currency it was stored with instead of dropping back to the shop currency.
  const currency = active.length === 0 ? cart.currency || shop.currency : resolved.currency;
  const prices = resolved.prices;

  let subtotalMinor = 0;
  let totalQuantity = 0;

  const rawLines = active.map(({ line, variant }) => {
    const resolved = prices.get(variant.id)!;
    const lineSubtotal = resolved.priceMinor * line.quantity;
    subtotalMinor += lineSubtotal;
    totalQuantity += line.quantity;
    return {
      line,
      variant,
      unitPriceMinor: resolved.priceMinor,
      compareAtUnitMinor: resolved.compareAtMinor,
      subtotalMinor: lineSubtotal,
      currency,
    };
  });

  // Discounts are configured in the shop currency, so fixed amounts and minimum subtotals are
  // converted into the cart currency. Without a configured rate a fixed discount cannot be
  // applied safely, because raw minor units across currencies are not comparable.
  const shopRates = shop.exchange_rates ?? {};
  // A cart without discount codes never reads the discount table.
  const discountRecords = cart.discount_codes.length > 0 ? ss.discounts.all() : [];
  const discountByCode = new Map<string, (typeof discountRecords)[number]>();
  for (const record of discountRecords) {
    const key = record.code.toLowerCase();
    if (!discountByCode.has(key)) discountByCode.set(key, record);
  }
  const discountStatuses: ComputedCartDiscountCode[] = cart.discount_codes.map((code) => {
    const normalized = code.trim();
    const record = discountByCode.get(normalized.toLowerCase()) ?? null;
    const status: ComputedCartDiscountCode = { code: normalized, applicable: false, discount: record, amountMinor: 0 };
    if (!record || !isDiscountActive(store, record) || subtotalMinor <= 0) return status;

    if (record.min_subtotal_minor !== null) {
      const minimumMinor = convertShopMinorUnits(record.min_subtotal_minor, currency, shop.currency, shopRates);
      if (minimumMinor === null || subtotalMinor < minimumMinor) return status;
    }

    if (record.kind === "PERCENTAGE") {
      status.amountMinor = Math.round((subtotalMinor * record.value) / 100);
    } else {
      const converted = convertShopMinorUnits(record.value, currency, shop.currency, shopRates);
      if (converted === null) return status;
      status.amountMinor = converted;
    }
    status.applicable = true;
    return status;
  });

  const appliedCodes = discountStatuses.filter((s) => s.applicable && s.amountMinor > 0);
  let totalDiscountMinor = appliedCodes.reduce((sum, s) => sum + s.amountMinor, 0);
  if (totalDiscountMinor > subtotalMinor) {
    // Scale each code down proportionally so per-code amounts still sum to the cart subtotal.
    const scale = subtotalMinor / totalDiscountMinor;
    let allocated = 0;
    appliedCodes.forEach((status, idx) => {
      status.amountMinor =
        idx === appliedCodes.length - 1 ? subtotalMinor - allocated : Math.floor(status.amountMinor * scale);
      allocated += status.amountMinor;
    });
    totalDiscountMinor = subtotalMinor;
  }

  const { lineDiscounts, allocations } = allocateDiscountsAcrossLines(
    rawLines.map((rl) => rl.subtotalMinor),
    appliedCodes,
  );

  const lines: ComputedCartLinePricing[] = rawLines.map((rl, idx) => {
    const lineDiscount = lineDiscounts[idx]!;
    return {
      ...rl,
      discountMinor: lineDiscount,
      totalMinor: rl.subtotalMinor - lineDiscount,
      discountAllocations: allocations[idx]!,
    };
  });

  return {
    currency,
    totalQuantity,
    subtotalMinor,
    discountMinor: totalDiscountMinor,
    totalMinor: subtotalMinor - totalDiscountMinor,
    lines,
    discountCodes: discountStatuses,
  };
}

function validateAndMergeLines(
  store: Store,
  existingLines: readonly ShopifyCartLineRecord[],
  additions: readonly CartLineInputRecord[],
  cartToken: string,
): { lines: ShopifyCartLineRecord[]; userErrors: CartUserErrorResult[]; warnings: CartWarningResult[] } {
  if (additions.length > MAX_CART_LINE_INPUTS) {
    return {
      lines: [],
      userErrors: [
        tooManyValuesError(["lines"], `A single mutation cannot process more than ${MAX_CART_LINE_INPUTS} lines.`),
      ],
      warnings: [],
    };
  }

  const userErrors: CartUserErrorResult[] = [];
  const warnings: CartWarningResult[] = [];
  const nextLines = existingLines.map((l) => ({
    ...l,
    attributes: l.attributes.map((a) => ({ ...a })),
  }));
  const lineIndex = indexCartLines(nextLines);

  additions.forEach((input, idx) => {
    const qty = input.quantity ?? 1;
    if (!Number.isInteger(qty) || qty < 1) {
      userErrors.push({
        code: "INVALID",
        field: ["lines", String(idx), "quantity"],
        message: "Quantity must be a positive integer.",
      });
      return;
    }

    if (exceedsBytes(input.merchandiseId, MAX_MERCHANDISE_ID_BYTES)) {
      userErrors.push({
        code: "INVALID",
        field: ["lines", String(idx), "merchandiseId"],
        message: `Merchandise ids cannot exceed ${MAX_MERCHANDISE_ID_BYTES} bytes.`,
      });
      return;
    }

    const variant = findVariantForMerchandise(store, input.merchandiseId);
    if (!variant) {
      userErrors.push({
        code: "INVALID_MERCHANDISE_LINE",
        field: ["lines", String(idx), "merchandiseId"],
        message: `Merchandise '${input.merchandiseId}' does not exist.`,
      });
      return;
    }

    if (exceedsBytes(input.sellingPlanId, MAX_SELLING_PLAN_ID_BYTES)) {
      userErrors.push({
        code: "INVALID",
        field: ["lines", String(idx), "sellingPlanId"],
        message: `Selling plan ids cannot exceed ${MAX_SELLING_PLAN_ID_BYTES} bytes.`,
      });
      return;
    }

    const attributeError = validateAttributes(
      input.attributes,
      ["lines", String(idx), "attributes"],
      MAX_LINE_ATTRIBUTES,
      "cart line",
    );
    if (attributeError) {
      userErrors.push(attributeError);
      return;
    }
    const attrs = normalizeAttributes(input.attributes);

    // Canonicalize attributes once per input so merging below is a single map lookup.
    const sig = attributeSignature(attrs);
    const sellingPlanId = input.sellingPlanId ?? null;
    const key = lineMergeKey(variant.id, sig, sellingPlanId);
    const existing = lineIndex.get(key);

    if (existing) {
      existing.quantity += qty;
    } else {
      const line: ShopifyCartLineRecord = {
        line_uuid: randomUUID(),
        variant_id: variant.id,
        quantity: qty,
        attributes: attrs,
        selling_plan_id: sellingPlanId,
      };
      nextLines.push(line);
      lineIndex.set(key, line);
    }
  });

  if (userErrors.length > 0) {
    return { lines: [], userErrors, warnings: [] };
  }

  if (nextLines.length > MAX_CART_LINES) {
    return {
      lines: [],
      userErrors: [tooManyValuesError(["lines"], `A cart cannot contain more than ${MAX_CART_LINES} lines.`)],
      warnings: [],
    };
  }

  const clamped = clampLinesAggregateStock(store, nextLines, cartToken, warnings);
  return { lines: clamped, userErrors: [], warnings };
}

function evaluateDiscountWarnings(store: Store, cart: ShopifyCart, warnings: CartWarningResult[]): void {
  const pricing = computeCartPricing(store, cart);
  const cartGid = formatCartGid(cart.token, cart.key);
  for (const status of pricing.discountCodes) {
    if (status.applicable) continue;
    warnings.push({
      code: status.discount ? "DISCOUNT_CODE_NOT_HONOURED" : "DISCOUNT_NOT_FOUND",
      message: status.discount
        ? `Discount code '${status.code}' is not applicable to this cart.`
        : `Discount code '${status.code}' was not found.`,
      target: cartGid,
    });
  }
}

export function createCart(
  store: Store,
  input: CartCreateInputRecord | null | undefined,
  locale: LocaleContext,
): CartMutationResult {
  const ss = getShopifyStore(store);
  const token = randomBytes(12).toString("hex");
  const key = randomBytes(12).toString("hex");
  const now = nowIso(store);

  const requestedCountry = input?.buyerIdentity?.countryCode ?? locale.country;
  const resolvedLocale = resolveLocaleContext(store, {
    country: requestedCountry,
    language: locale.language,
  });

  const { lines, userErrors, warnings } = validateAndMergeLines(store, [], input?.lines ?? [], token);
  const noteError = validateNote(input?.note, ["input", "note"]);
  if (noteError) userErrors.push(noteError);
  const buyerIdentityError = validateBuyerIdentity(input?.buyerIdentity, ["input", "buyerIdentity"]);
  if (buyerIdentityError) userErrors.push(buyerIdentityError);
  const discountCodeError = validateDiscountCodes(input?.discountCodes, ["input", "discountCodes"]);
  if (discountCodeError) userErrors.push(discountCodeError);
  const attributeError = validateAttributes(input?.attributes, ["input", "attributes"], MAX_CART_ATTRIBUTES, "cart");
  if (attributeError) {
    userErrors.push(attributeError);
  }
  if (input?.discountCodes && input.discountCodes.length > MAX_DISCOUNT_CODE_INPUTS) {
    userErrors.push(
      tooManyValuesError(
        ["input", "discountCodes"],
        `A cart cannot have more than ${MAX_DISCOUNT_CODE_INPUTS} discount codes.`,
      ),
    );
  }
  if (userErrors.length > 0) {
    return { cart: null, userErrors, warnings: [] };
  }

  const discountCodes = normalizeDiscountCodes(input?.discountCodes);

  const cart = insertRow(ss.carts, {
    token,
    key,
    country_code: resolvedLocale.country,
    language_code: resolvedLocale.language,
    currency: resolvedLocale.currency,
    lines,
    discount_codes: discountCodes,
    attributes: normalizeAttributes(input?.attributes),
    note: input?.note ?? null,
    buyer_identity: {
      country_code: input?.buyerIdentity?.countryCode?.toUpperCase() ?? resolvedLocale.country,
      email: input?.buyerIdentity?.email ?? null,
      phone: input?.buyerIdentity?.phone ?? null,
      customer_access_token: input?.buyerIdentity?.customerAccessToken ?? null,
    },
    completed_at: null,
    created_at_override: now,
    updated_at_override: now,
  });

  evaluateDiscountWarnings(store, cart, warnings);

  return { cart, userErrors: [], warnings };
}

export function cartLinesAdd(
  store: Store,
  cartGid: string,
  additions: readonly CartLineInputRecord[],
): CartMutationResult {
  const ss = getShopifyStore(store);
  const cart = getCartByGid(store, cartGid);
  if (!cart) {
    return {
      cart: null,
      userErrors: [{ code: "INVALID", field: ["cartId"], message: "The specified cart does not exist." }],
      warnings: [],
    };
  }

  const { lines, userErrors, warnings } = validateAndMergeLines(store, cart.lines, additions, cart.token);
  if (userErrors.length > 0) {
    return { cart, userErrors, warnings: [] };
  }

  const updated = updateRow(ss.carts, cart.id, {
    lines,
    updated_at_override: nowIso(store),
  })!;
  evaluateDiscountWarnings(store, updated, warnings);
  return { cart: updated, userErrors: [], warnings };
}

export function cartLinesUpdate(
  store: Store,
  cartGid: string,
  updates: readonly CartLineUpdateInputRecord[],
): CartMutationResult {
  const ss = getShopifyStore(store);
  const cart = getCartByGid(store, cartGid);
  if (!cart) {
    return {
      cart: null,
      userErrors: [{ code: "INVALID", field: ["cartId"], message: "The specified cart does not exist." }],
      warnings: [],
    };
  }

  if (updates.length > MAX_CART_LINE_INPUTS) {
    return {
      cart,
      userErrors: [
        tooManyValuesError(["lines"], `A single mutation cannot process more than ${MAX_CART_LINE_INPUTS} lines.`),
      ],
      warnings: [],
    };
  }

  const userErrors: CartUserErrorResult[] = [];
  const warnings: CartWarningResult[] = [];
  const nextLines = cart.lines.map((l) => ({
    ...l,
    attributes: l.attributes.map((a) => ({ ...a })),
  }));
  const linesByUuid = new Map(nextLines.map((l) => [l.line_uuid, l]));
  const removals = new Set<string>();

  updates.forEach((upd, idx) => {
    if (exceedsBytes(upd.id, MAX_CART_LINE_ID_BYTES)) {
      userErrors.push({
        code: "INVALID",
        field: ["lines", String(idx), "id"],
        message: `Cart line ids cannot exceed ${MAX_CART_LINE_ID_BYTES} bytes.`,
      });
      return;
    }
    const parsedLine = parseCartLineId(upd.id);
    if (!parsedLine || (parsedLine.cartToken !== null && parsedLine.cartToken !== cart.token)) {
      userErrors.push({
        code: "INVALID",
        field: ["lines", String(idx), "id"],
        message: "Invalid cart line id.",
      });
      return;
    }

    const line = linesByUuid.get(parsedLine.lineUuid);
    if (!line) {
      userErrors.push({
        code: "INVALID",
        field: ["lines", String(idx), "id"],
        message: "Cart line does not exist.",
      });
      return;
    }

    if (upd.merchandiseId !== undefined && upd.merchandiseId !== null) {
      if (exceedsBytes(upd.merchandiseId, MAX_MERCHANDISE_ID_BYTES)) {
        userErrors.push({
          code: "INVALID",
          field: ["lines", String(idx), "merchandiseId"],
          message: `Merchandise ids cannot exceed ${MAX_MERCHANDISE_ID_BYTES} bytes.`,
        });
        return;
      }
      const variant = findVariantForMerchandise(store, upd.merchandiseId);
      if (!variant) {
        userErrors.push({
          code: "INVALID_MERCHANDISE_LINE",
          field: ["lines", String(idx), "merchandiseId"],
          message: `Merchandise '${upd.merchandiseId}' does not exist.`,
        });
        return;
      }
      line.variant_id = variant.id;
    }

    if (upd.attributes !== undefined && upd.attributes !== null) {
      const attributeError = validateAttributes(
        upd.attributes,
        ["lines", String(idx), "attributes"],
        MAX_LINE_ATTRIBUTES,
        "cart line",
      );
      if (attributeError) {
        userErrors.push(attributeError);
        return;
      }
      line.attributes = normalizeAttributes(upd.attributes);
    }

    if (upd.sellingPlanId !== undefined) {
      if (exceedsBytes(upd.sellingPlanId, MAX_SELLING_PLAN_ID_BYTES)) {
        userErrors.push({
          code: "INVALID",
          field: ["lines", String(idx), "sellingPlanId"],
          message: `Selling plan ids cannot exceed ${MAX_SELLING_PLAN_ID_BYTES} bytes.`,
        });
        return;
      }
      line.selling_plan_id = upd.sellingPlanId ?? null;
    }

    if (upd.quantity !== undefined && upd.quantity !== null) {
      if (!Number.isInteger(upd.quantity) || upd.quantity < 0) {
        userErrors.push({
          code: "INVALID",
          field: ["lines", String(idx), "quantity"],
          message: "Quantity must be a non-negative integer.",
        });
        return;
      }
      if (upd.quantity === 0) {
        removals.add(line.line_uuid);
      } else {
        line.quantity = upd.quantity;
      }
    }
  });

  if (userErrors.length > 0) {
    return { cart, userErrors, warnings: [] };
  }

  const remaining = nextLines.filter((l) => !removals.has(l.line_uuid));
  const clamped = clampLinesAggregateStock(store, remaining, cart.token, warnings);
  const updated = updateRow(ss.carts, cart.id, {
    lines: clamped,
    updated_at_override: nowIso(store),
  })!;
  evaluateDiscountWarnings(store, updated, warnings);
  return { cart: updated, userErrors: [], warnings };
}

export function cartLinesRemove(store: Store, cartGid: string, lineIds: readonly string[]): CartMutationResult {
  const ss = getShopifyStore(store);
  const cart = getCartByGid(store, cartGid);
  if (!cart) {
    return {
      cart: null,
      userErrors: [{ code: "INVALID", field: ["cartId"], message: "The specified cart does not exist." }],
      warnings: [],
    };
  }

  if (lineIds.length > MAX_CART_LINE_INPUTS) {
    return {
      cart,
      userErrors: [
        tooManyValuesError(["lineIds"], `A single mutation cannot process more than ${MAX_CART_LINE_INPUTS} line ids.`),
      ],
      warnings: [],
    };
  }
  const existingUuids = new Set(cart.lines.map((l) => l.line_uuid));
  const removeUuids = new Set<string>();
  const userErrors: CartUserErrorResult[] = [];
  const warnings: CartWarningResult[] = [];
  lineIds.forEach((rawId, idx) => {
    if (exceedsBytes(rawId, MAX_CART_LINE_ID_BYTES)) {
      userErrors.push({
        code: "INVALID",
        field: ["lineIds", String(idx)],
        message: `Cart line ids cannot exceed ${MAX_CART_LINE_ID_BYTES} bytes.`,
      });
      return;
    }
    const parsed = parseCartLineId(rawId);
    if (!parsed || (parsed.cartToken !== null && parsed.cartToken !== cart.token)) {
      userErrors.push({
        code: "INVALID",
        field: ["lineIds", String(idx)],
        message: "Invalid cart line id.",
      });
      return;
    }
    if (!existingUuids.has(parsed.lineUuid)) {
      userErrors.push({
        code: "INVALID",
        field: ["lineIds", String(idx)],
        message: "Cart line does not exist.",
      });
      return;
    }
    removeUuids.add(parsed.lineUuid);
  });

  if (userErrors.length > 0) {
    return { cart, userErrors, warnings: [] };
  }

  const remaining = cart.lines.filter((l) => !removeUuids.has(l.line_uuid));
  const updated = updateRow(ss.carts, cart.id, {
    lines: remaining,
    updated_at_override: nowIso(store),
  })!;
  evaluateDiscountWarnings(store, updated, warnings);
  return { cart: updated, userErrors: [], warnings };
}

export function cartDiscountCodesUpdate(
  store: Store,
  cartGid: string,
  discountCodes: readonly string[],
): CartMutationResult {
  const ss = getShopifyStore(store);
  const cart = getCartByGid(store, cartGid);
  if (!cart) {
    return {
      cart: null,
      userErrors: [{ code: "INVALID", field: ["cartId"], message: "The specified cart does not exist." }],
      warnings: [],
    };
  }

  if (discountCodes.length > MAX_DISCOUNT_CODE_INPUTS) {
    return {
      cart,
      userErrors: [
        tooManyValuesError(
          ["discountCodes"],
          `A cart cannot have more than ${MAX_DISCOUNT_CODE_INPUTS} discount codes.`,
        ),
      ],
      warnings: [],
    };
  }
  const discountCodeError = validateDiscountCodes(discountCodes, ["discountCodes"]);
  if (discountCodeError) {
    return { cart, userErrors: [discountCodeError], warnings: [] };
  }
  const normalized = normalizeDiscountCodes(discountCodes);
  const updated = updateRow(ss.carts, cart.id, {
    discount_codes: normalized,
    updated_at_override: nowIso(store),
  })!;

  const warnings: CartWarningResult[] = [];
  evaluateDiscountWarnings(store, updated, warnings);
  return { cart: updated, userErrors: [], warnings };
}

export function cartBuyerIdentityUpdate(
  store: Store,
  cartGid: string,
  buyerIdentity: CartBuyerIdentityInputRecord,
): CartMutationResult {
  const ss = getShopifyStore(store);
  const cart = getCartByGid(store, cartGid);
  if (!cart) {
    return {
      cart: null,
      userErrors: [{ code: "INVALID", field: ["cartId"], message: "The specified cart does not exist." }],
      warnings: [],
    };
  }

  const identityError = validateBuyerIdentity(buyerIdentity, ["buyerIdentity"]);
  if (identityError) {
    return { cart, userErrors: [identityError], warnings: [] };
  }

  const nextCountry = buyerIdentity.countryCode ? buyerIdentity.countryCode.toUpperCase() : cart.country_code;
  const resolvedLocale = resolveLocaleContext(store, {
    country: nextCountry,
    language: cart.language_code,
  });

  const updated = updateRow(ss.carts, cart.id, {
    country_code: resolvedLocale.country,
    currency: resolvedLocale.currency,
    buyer_identity: {
      country_code:
        buyerIdentity.countryCode !== undefined
          ? (buyerIdentity.countryCode?.toUpperCase() ?? null)
          : cart.buyer_identity.country_code,
      email: buyerIdentity.email !== undefined ? (buyerIdentity.email ?? null) : cart.buyer_identity.email,
      phone: buyerIdentity.phone !== undefined ? (buyerIdentity.phone ?? null) : cart.buyer_identity.phone,
      customer_access_token:
        buyerIdentity.customerAccessToken !== undefined
          ? (buyerIdentity.customerAccessToken ?? null)
          : cart.buyer_identity.customer_access_token,
    },
    updated_at_override: nowIso(store),
  })!;

  // Changing the country switches the cart currency, so an applied fixed discount can stop being
  // applicable (for example when the shop has no exchange rate into the new currency).
  const warnings: CartWarningResult[] = [];
  evaluateDiscountWarnings(store, updated, warnings);
  return { cart: updated, userErrors: [], warnings };
}

export function cartNoteUpdate(store: Store, cartGid: string, note: string): CartMutationResult {
  const ss = getShopifyStore(store);
  const cart = getCartByGid(store, cartGid);
  if (!cart) {
    return {
      cart: null,
      userErrors: [{ code: "INVALID", field: ["cartId"], message: "The specified cart does not exist." }],
      warnings: [],
    };
  }
  const noteError = validateNote(note, ["note"]);
  if (noteError) {
    return { cart, userErrors: [noteError], warnings: [] };
  }
  const updated = updateRow(ss.carts, cart.id, {
    note,
    updated_at_override: nowIso(store),
  })!;
  return { cart: updated, userErrors: [], warnings: [] };
}

export function cartAttributesUpdate(
  store: Store,
  cartGid: string,
  attributes: Array<{ key: string; value: string }>,
): CartMutationResult {
  const ss = getShopifyStore(store);
  const cart = getCartByGid(store, cartGid);
  if (!cart) {
    return {
      cart: null,
      userErrors: [{ code: "INVALID", field: ["cartId"], message: "The specified cart does not exist." }],
      warnings: [],
    };
  }
  const attributeError = validateAttributes(attributes, ["attributes"], MAX_CART_ATTRIBUTES, "cart");
  if (attributeError) {
    return { cart, userErrors: [attributeError], warnings: [] };
  }
  const updated = updateRow(ss.carts, cart.id, {
    attributes: normalizeAttributes(attributes),
    updated_at_override: nowIso(store),
  })!;
  return { cart: updated, userErrors: [], warnings: [] };
}

export interface CompleteCheckoutResult {
  ok: boolean;
  error?: string;
  cart?: ShopifyCart;
  pricing?: ComputedCartPricing;
}

export function completeCartCheckout(
  store: Store,
  token: string,
  opts: { key: string | null | undefined; email?: string | null },
): CompleteCheckoutResult {
  const ss = getShopifyStore(store);
  const cart = getCartByToken(store, token, opts.key);
  if (!cart) {
    return { ok: false, error: "Checkout session not found or already completed." };
  }
  if (exceedsBytes(opts.email, MAX_BUYER_EMAIL_BYTES)) {
    return { ok: false, error: `Email cannot exceed ${MAX_BUYER_EMAIL_BYTES} bytes.` };
  }

  const active = getActiveCartLines(store, cart);
  const demandByInventoryItem = new Map<number, { variant: ShopifyVariant; qty: number }>();

  for (const { line, variant } of active) {
    if (!isVariantAvailableForSale(store, variant)) {
      return { ok: false, error: `Variant '${variant.title}' is out of stock.` };
    }
    if (variant.inventory_policy === "DENY" && isVariantTracked(store, variant)) {
      const prev = demandByInventoryItem.get(variant.inventory_item_id);
      demandByInventoryItem.set(variant.inventory_item_id, {
        variant,
        qty: (prev?.qty ?? 0) + line.quantity,
      });
    }
  }

  for (const { variant, qty } of demandByInventoryItem.values()) {
    const avail = getVariantQuantityAvailable(store, variant);
    if (qty > avail) {
      return {
        ok: false,
        error: `Only ${avail} unit(s) of '${variant.title}' available.`,
      };
    }
  }

  const pricing = computeCartPricing(store, cart);
  for (const { line, variant } of active) {
    decrementVariantInventory(store, variant.id, line.quantity);
  }

  const completedAt = nowIso(store);
  const updated = updateRow(ss.carts, cart.id, {
    completed_at: completedAt,
    updated_at_override: completedAt,
    buyer_identity: {
      ...cart.buyer_identity,
      email: opts.email ?? cart.buyer_identity.email,
    },
  })!;

  emitDomainEvent(store, {
    topic: "checkouts/complete",
    gid: formatGid("Cart", cart.token),
    after: {
      cartToken: cart.token,
      email: updated.buyer_identity.email,
      totalMinor: pricing.totalMinor,
      currency: pricing.currency,
      lines: active.map(({ line, variant }) => ({
        variantId: variant.id,
        quantity: line.quantity,
      })),
    },
  });

  return { ok: true, cart: updated, pricing };
}
