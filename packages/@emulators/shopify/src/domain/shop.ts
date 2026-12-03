import type { Store } from "@emulators/core";
import { getShopifyStore, insertRow } from "../store/collections.js";
import type { ShopifyMarket, ShopifyShop, ShopifyVariant } from "../store/entities.js";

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

export function resolveVariantPrice(
  variant: ShopifyVariant,
  locale: LocaleContext,
  shopCurrency: string,
): ResolvedVariantPrice {
  const override = Object.prototype.hasOwnProperty.call(variant.price_overrides, locale.market.handle)
    ? variant.price_overrides[locale.market.handle]
    : undefined;
  if (override) {
    return {
      priceMinor: override.price_minor,
      compareAtMinor: override.compare_at_minor,
      currency: locale.market.currency,
    };
  }
  const currency = locale.market.primary ? locale.market.currency : shopCurrency;
  return {
    priceMinor: variant.price_minor,
    compareAtMinor: variant.compare_at_minor,
    currency,
  };
}
