import type { Store } from "@emulators/core";
import { getShopifyStore, insertRow } from "../store/collections.js";
import type { ShopifyMarket, ShopifyShop, ShopifyVariant } from "../store/entities.js";
import { currencyMinorDigits } from "./money.js";

export interface LocaleContext {
  country: string;
  language: string;
  market: ShopifyMarket;
  currency: string;
}

export interface CurrencyMeta {
  isoCode: string;
  name: string;
  symbol: string;
}

export interface CountryMeta {
  isoCode: string;
  name: string;
  unitSystem: "IMPERIAL_SYSTEM" | "METRIC_SYSTEM";
}

export interface LanguageMeta {
  isoCode: string;
  name: string;
  endonymName: string;
}

const CURRENCY_META: Record<string, CurrencyMeta> = {
  USD: { isoCode: "USD", name: "US Dollar", symbol: "$" },
  EUR: { isoCode: "EUR", name: "Euro", symbol: "€" },
  GBP: { isoCode: "GBP", name: "British Pound", symbol: "£" },
  CAD: { isoCode: "CAD", name: "Canadian Dollar", symbol: "$" },
  AUD: { isoCode: "AUD", name: "Australian Dollar", symbol: "$" },
  JPY: { isoCode: "JPY", name: "Japanese Yen", symbol: "¥" },
  MXN: { isoCode: "MXN", name: "Mexican Peso", symbol: "$" },
  PEN: { isoCode: "PEN", name: "Peruvian Sol", symbol: "S/" },
};

const COUNTRY_META: Record<string, CountryMeta> = {
  US: { isoCode: "US", name: "United States", unitSystem: "IMPERIAL_SYSTEM" },
  CA: { isoCode: "CA", name: "Canada", unitSystem: "METRIC_SYSTEM" },
  GB: { isoCode: "GB", name: "United Kingdom", unitSystem: "METRIC_SYSTEM" },
  DE: { isoCode: "DE", name: "Germany", unitSystem: "METRIC_SYSTEM" },
  FR: { isoCode: "FR", name: "France", unitSystem: "METRIC_SYSTEM" },
  ES: { isoCode: "ES", name: "Spain", unitSystem: "METRIC_SYSTEM" },
  IT: { isoCode: "IT", name: "Italy", unitSystem: "METRIC_SYSTEM" },
  NL: { isoCode: "NL", name: "Netherlands", unitSystem: "METRIC_SYSTEM" },
  AU: { isoCode: "AU", name: "Australia", unitSystem: "METRIC_SYSTEM" },
  JP: { isoCode: "JP", name: "Japan", unitSystem: "METRIC_SYSTEM" },
  MX: { isoCode: "MX", name: "Mexico", unitSystem: "METRIC_SYSTEM" },
  PE: { isoCode: "PE", name: "Peru", unitSystem: "METRIC_SYSTEM" },
};

const LANGUAGE_META: Record<string, LanguageMeta> = {
  EN: { isoCode: "EN", name: "English", endonymName: "English" },
  ES: { isoCode: "ES", name: "Spanish", endonymName: "Español" },
  FR: { isoCode: "FR", name: "French", endonymName: "Français" },
  DE: { isoCode: "DE", name: "German", endonymName: "Deutsch" },
  IT: { isoCode: "IT", name: "Italian", endonymName: "Italiano" },
  NL: { isoCode: "NL", name: "Dutch", endonymName: "Nederlands" },
  JA: { isoCode: "JA", name: "Japanese", endonymName: "日本語" },
  PT: { isoCode: "PT", name: "Portuguese", endonymName: "Português" },
};

export function getCurrencyMeta(code: string): CurrencyMeta {
  const upper = code.toUpperCase();
  return CURRENCY_META[upper] ?? { isoCode: upper, name: upper, symbol: upper };
}

export function getCountryMeta(code: string): CountryMeta {
  const upper = code.toUpperCase();
  return COUNTRY_META[upper] ?? { isoCode: upper, name: upper, unitSystem: "METRIC_SYSTEM" };
}

export function getLanguageMeta(code: string): LanguageMeta {
  const upper = code.toUpperCase();
  return LANGUAGE_META[upper] ?? { isoCode: upper, name: upper, endonymName: upper };
}

export function getShop(store: Store): ShopifyShop {
  const ss = getShopifyStore(store);
  const existing = ss.shops.all()[0];
  if (existing) return existing;
  return insertRow(ss.shops, {
    myshopify_domain: "emulate-shop.myshopify.com",
    name: "Emulate Shop",
    description: "Local Shopify Storefront emulator",
    currency: "USD",
    exchange_rates: {},
    money_format: "${{amount}}",
    primary_locale: "EN",
    ships_to_countries: ["US"],
    brand_slogan: "Built for local testing",
    brand_short_description: "Emulated Shopify storefront for local dev and CI.",
    policies: {},
  });
}

export function getPrimaryMarket(store: Store): ShopifyMarket {
  const ss = getShopifyStore(store);
  const markets = ss.markets.all();
  const primary = markets.find((m) => m.primary) ?? markets[0];
  if (primary) return primary;
  const shop = getShop(store);
  return insertRow(ss.markets, {
    handle: "us",
    name: "United States",
    countries: ["US"],
    currency: shop.currency,
    languages: [shop.primary_locale],
    primary: true,
  });
}

export function resolveLocaleContext(
  store: Store,
  requested?: { country?: string | null; language?: string | null },
): LocaleContext {
  const ss = getShopifyStore(store);
  const shop = getShop(store);
  const primary = getPrimaryMarket(store);
  const markets = ss.markets.all();

  const reqCountry = requested?.country?.toUpperCase();
  const matchedMarket = reqCountry ? markets.find((m) => m.countries.includes(reqCountry)) : undefined;
  const market = matchedMarket ?? primary;
  const country = matchedMarket && reqCountry ? reqCountry : (market.countries[0] ?? "US");

  const reqLang = requested?.language?.toUpperCase();
  const language =
    reqLang && market.languages.includes(reqLang) ? reqLang : (market.languages[0] ?? shop.primary_locale);

  return {
    country,
    language,
    market,
    currency: market.currency,
  };
}

export interface ResolvedVariantPrice {
  priceMinor: number;
  compareAtMinor: number | null;
  currency: string;
}

const DECIMAL_PATTERN = /^(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/;

/**
 * Parses a positive decimal number into an exact fraction of BigInts using the decimal digits the
 * number is written with, so rate math never inherits binary floating point error.
 */
function decimalFraction(value: number): { numerator: bigint; denominator: bigint } | null {
  const match = DECIMAL_PATTERN.exec(String(value).toLowerCase());
  if (!match) return null;
  const [, whole, fractionDigits = "", exponentText] = match;
  const digits = `${whole}${fractionDigits}`;
  const exponent = (exponentText ? Number(exponentText) : 0) - fractionDigits.length;
  const numerator = BigInt(digits);
  if (numerator === 0n) return null;
  return exponent >= 0
    ? { numerator: numerator * 10n ** BigInt(exponent), denominator: 1n }
    : { numerator, denominator: 10n ** BigInt(-exponent) };
}

/**
 * Converts an amount expressed in the shop's base currency (in minor units) into the target
 * currency using the shop's configured exchange rates (units of target currency per one unit of
 * the shop currency). Returns null when the target currency is unknown and has no configured rate,
 * so callers can treat the amount as unusable instead of comparing mismatched minor units.
 */
export function convertShopMinorUnits(
  amountMinor: number,
  targetCurrency: string,
  shopCurrency: string,
  rates: Record<string, number> | null | undefined,
): number | null {
  const target = targetCurrency.toUpperCase();
  const base = shopCurrency.toUpperCase();
  if (target === base) return amountMinor;
  const rate = rates?.[target];
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) return null;
  const fraction = decimalFraction(rate);
  if (!fraction) return null;

  // amountMinor / 10^baseDigits * numerator/denominator * 10^targetDigits, kept exact until the
  // final half-up rounding step, so 29 USD cents at a 0.5 rate becomes exactly 15 EUR cents.
  let numerator = BigInt(amountMinor) * fraction.numerator;
  let denominator = fraction.denominator;
  const digitDelta = currencyMinorDigits(target) - currencyMinorDigits(base);
  if (digitDelta >= 0) numerator *= 10n ** BigInt(digitDelta);
  else denominator *= 10n ** BigInt(-digitDelta);

  const negative = numerator < 0n;
  const magnitude = negative ? -numerator : numerator;
  const rounded = (magnitude * 2n + denominator) / (denominator * 2n);
  return Number(negative ? -rounded : rounded);
}

/**
 * Resolves a set of variants coherently in one currency:
 * - Uses the requested non-primary market currency ONLY when every variant in the set
 *   has an explicit price_override for that market.
 * - Otherwise falls back as a unit to the shop's base currency so totals and price ranges
 *   never mix minor units across currencies.
 */
export function resolveVariantPricingSet(
  variants: readonly ShopifyVariant[],
  locale: LocaleContext,
  shopCurrency: string,
): { currency: string; prices: Map<number, ResolvedVariantPrice> } {
  const useMarketOverrides =
    !locale.market.primary &&
    variants.length > 0 &&
    variants.every((v) => Object.prototype.hasOwnProperty.call(v.price_overrides, locale.market.handle));

  const currency = useMarketOverrides ? locale.market.currency : shopCurrency;
  const prices = new Map<number, ResolvedVariantPrice>();
  for (const variant of variants) {
    if (useMarketOverrides) {
      const override = variant.price_overrides[locale.market.handle]!;
      prices.set(variant.id, {
        priceMinor: override.price_minor,
        compareAtMinor: override.compare_at_minor,
        currency,
      });
    } else {
      prices.set(variant.id, {
        priceMinor: variant.price_minor,
        compareAtMinor: variant.compare_at_minor,
        currency,
      });
    }
  }
  return { currency, prices };
}
