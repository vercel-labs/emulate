import type { Store } from "@emulators/core";
import type { ShopifySeedConfig } from "../config.js";
import {
  createCollection,
  createProduct,
  ensureDefaultLocation,
  ensureStorefrontPublication,
} from "../domain/catalog.js";
import {
  createArticle,
  createBlog,
  createMenu,
  createPage,
  setMetafield,
  upsertMetaobject,
  upsertMetaobjectDefinition,
} from "../domain/content.js";
import { formatGid } from "../domain/ids.js";
import { parseDecimalToMinorUnits } from "../domain/money.js";
import { getShopifyStore, insertRow, setRuntimeSettings, updateRow } from "../store/collections.js";
import type { ShopifyPolicyRecord, ShopifyShop } from "../store/entities.js";

export const ALL_STOREFRONT_SCOPES = [
  "unauthenticated_read_product_listings",
  "unauthenticated_read_product_inventory",
  "unauthenticated_read_product_tags",
  "unauthenticated_read_collection_listings",
  "unauthenticated_read_product_pickup_locations",
  "unauthenticated_read_content",
  "unauthenticated_read_metaobjects",
  "unauthenticated_read_checkouts",
  "unauthenticated_write_checkouts",
  "unauthenticated_read_customers",
  "unauthenticated_write_customers",
  "unauthenticated_read_selling_plans",
] as const;

function normalizeExchangeRates(raw: Record<string, number> | undefined, shopCurrency: string): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw) return out;
  for (const [rawCode, value] of Object.entries(raw)) {
    const code = assertCurrencyCode(rawCode, `shopify.shop.exchange_rates.${rawCode}`);
    if (code === shopCurrency) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      throw new Error(
        `Invalid exchange rate for '${code}' at shopify.shop.exchange_rates.${rawCode}; expected a positive number.`,
      );
    }
    out[code] = value;
  }
  return out;
}

function buildPolicy(
  key: string,
  defaultHandle: string,
  defaultTitle: string,
  input?: Partial<ShopifyPolicyRecord>,
): ShopifyPolicyRecord | undefined {
  if (!input) return undefined;
  const handle = input.handle ?? defaultHandle;
  return {
    id_suffix: input.id_suffix ?? key,
    handle,
    title: input.title ?? defaultTitle,
    body: input.body ?? "",
    url_path: input.url_path ?? `/policies/${handle}`,
  };
}

function assertCurrencyCode(raw: string, fieldPath: string): string {
  const code = raw.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) {
    throw new Error(`Invalid currency code '${raw}' at ${fieldPath}; expected a 3-letter ISO-4217 code.`);
  }
  return code;
}

export function applyShopifySeed(store: Store, _baseUrl: string, config: ShopifySeedConfig): void {
  const ss = getShopifyStore(store);

  setRuntimeSettings(store, {
    strictTokens: config.strict_tokens ?? config.strict ?? false,
    strictScopes: config.strict_scopes ?? config.strict ?? false,
    strictCoverage: config.strict_coverage ?? false,
    imageBaseUrl: config.image_base_url ?? null,
  });

  const shopCfg = config.shop ?? {};
  const shopCurrency = assertCurrencyCode(shopCfg.currency ?? "USD", "shopify.shop.currency");
  const primaryLocale = (shopCfg.primary_locale ?? "EN").toUpperCase();

  const policies: ShopifyShop["policies"] = {
    privacyPolicy: buildPolicy("privacy", "privacy-policy", "Privacy policy", shopCfg.policies?.privacyPolicy),
    refundPolicy: buildPolicy("refund", "refund-policy", "Refund policy", shopCfg.policies?.refundPolicy),
    shippingPolicy: buildPolicy("shipping", "shipping-policy", "Shipping policy", shopCfg.policies?.shippingPolicy),
    termsOfService: buildPolicy("terms", "terms-of-service", "Terms of service", shopCfg.policies?.termsOfService),
    termsOfSale: buildPolicy("terms-of-sale", "terms-of-sale", "Terms of sale", shopCfg.policies?.termsOfSale),
    legalNotice: buildPolicy("legal", "legal-notice", "Legal notice", shopCfg.policies?.legalNotice),
    contactInformation: buildPolicy(
      "contact",
      "contact-information",
      "Contact information",
      shopCfg.policies?.contactInformation,
    ),
  };

  const existingShop = ss.shops.all()[0];
  const shopPayload = {
    myshopify_domain: shopCfg.myshopify_domain ?? "emulate-shop.myshopify.com",
    name: shopCfg.name ?? "Emulate Shop",
    description: shopCfg.description ?? "Local Shopify storefront powered by emulate",
    currency: shopCurrency,
    exchange_rates: normalizeExchangeRates(shopCfg.exchange_rates, shopCurrency),
    money_format: shopCfg.money_format ?? "${{amount}}",
    primary_locale: primaryLocale,
    ships_to_countries: (shopCfg.ships_to_countries ?? ["US"]).map((c) => c.toUpperCase()),
    brand_slogan: shopCfg.brand_slogan ?? "Built for fast local testing",
    brand_short_description: shopCfg.brand_short_description ?? "Emulated Shopify store for dev and CI.",
    policies,
  };
  if (existingShop) {
    updateRow(ss.shops, existingShop.id, shopPayload);
  } else {
    insertRow(ss.shops, shopPayload);
  }

  ensureStorefrontPublication(store);

  if (config.locations && config.locations.length > 0) {
    for (const loc of config.locations) {
      insertRow(ss.locations, {
        name: loc.name,
        active: loc.active ?? true,
        country_code: (loc.country_code ?? "US").toUpperCase(),
        city: loc.city ?? null,
      });
    }
  } else {
    ensureDefaultLocation(store);
  }

  const markets =
    config.markets && config.markets.length > 0
      ? config.markets
      : [
          {
            handle: "us",
            name: "United States",
            countries: ["US"],
            currency: shopCurrency,
            languages: [primaryLocale],
            primary: true,
          },
        ];

  markets.forEach((m, idx) => {
    const existing = ss.markets.findOneBy("handle", m.handle);
    const marketRow = {
      handle: m.handle,
      name: m.name ?? m.handle.toUpperCase(),
      countries: m.countries.map((c) => c.toUpperCase()),
      currency: assertCurrencyCode(m.currency, `shopify.markets[${idx}].currency`),
      languages: (m.languages ?? [primaryLocale]).map((l) => l.toUpperCase()),
      primary: m.primary ?? idx === 0,
    };
    if (existing) updateRow(ss.markets, existing.id, marketRow);
    else insertRow(ss.markets, marketRow);
  });

  if (config.metaobject_definitions) {
    for (const def of config.metaobject_definitions) {
      upsertMetaobjectDefinition(store, def);
    }
  }

  if (config.metaobjects) {
    for (const mo of config.metaobjects) {
      upsertMetaobject(store, mo);
    }
  }

  if (config.products) {
    for (const prodCfg of config.products) {
      const product = createProduct(store, prodCfg);
      if (prodCfg.metafields) {
        for (const mf of prodCfg.metafields) {
          setMetafield(store, {
            owner_gid: formatGid("Product", product.id),
            owner_type: "PRODUCT",
            namespace: mf.namespace,
            key: mf.key,
            type: mf.type ?? "single_line_text_field",
            value: mf.value,
            description: mf.description ?? null,
            storefront_access: mf.storefront_access ?? "PUBLIC_READ",
          });
        }
      }
    }
  }

  if (config.collections) {
    for (const colCfg of config.collections) {
      createCollection(store, colCfg);
    }
  }

  if (config.discounts) {
    for (const disc of config.discounts) {
      const kind = disc.kind ?? "PERCENTAGE";
      const numericVal =
        kind === "PERCENTAGE" ? Number(disc.value) : parseDecimalToMinorUnits(disc.value, shopCurrency);
      if (!Number.isFinite(numericVal) || numericVal < 0) {
        throw new Error(`Invalid discount value '${disc.value}' for code '${disc.code}'.`);
      }
      if (kind === "PERCENTAGE" && numericVal > 100) {
        throw new Error(`Percentage discount '${disc.code}' cannot exceed 100.`);
      }
      const minSub = disc.min_subtotal !== undefined ? parseDecimalToMinorUnits(disc.min_subtotal, shopCurrency) : null;
      if (minSub !== null && minSub < 0) {
        throw new Error(`Invalid negative min_subtotal for discount '${disc.code}'.`);
      }
      const existing = ss.discounts.findOneBy("code", disc.code);
      const row = {
        code: disc.code,
        kind,
        value: numericVal,
        min_subtotal_minor: minSub,
        starts_at: disc.starts_at ?? null,
        ends_at: disc.ends_at ?? null,
        active: disc.active ?? true,
      };
      if (existing) updateRow(ss.discounts, existing.id, row);
      else insertRow(ss.discounts, row);
    }
  }

  if (config.pages) {
    for (const pageCfg of config.pages) {
      createPage(store, pageCfg);
    }
  }

  if (config.blogs) {
    for (const blogCfg of config.blogs) {
      const blog = createBlog(store, blogCfg);
      if (blogCfg.articles) {
        for (const articleCfg of blogCfg.articles) {
          createArticle(store, { ...articleCfg, blog_id: blog.id });
        }
      }
    }
  }

  if (config.menus) {
    for (const menuCfg of config.menus) {
      createMenu(store, {
        handle: menuCfg.handle,
        title: menuCfg.title ?? menuCfg.handle,
        items: menuCfg.items,
      });
    }
  }

  const tokens =
    config.storefront_tokens !== undefined
      ? config.storefront_tokens
      : [
          {
            token: "shptka_emulate_public",
            kind: "sf_public" as const,
            scopes: [...ALL_STOREFRONT_SCOPES],
          },
          {
            token: "shptka_emulate_private",
            kind: "sf_private" as const,
            scopes: [...ALL_STOREFRONT_SCOPES],
          },
        ];

  for (const tok of tokens) {
    const existing = ss.accessTokens.findOneBy("token", tok.token);
    const row = {
      token: tok.token,
      app_id: tok.app_id ?? null,
      kind: tok.kind ?? ("sf_public" as const),
      scopes: tok.scopes ?? [...ALL_STOREFRONT_SCOPES],
      expires_at: tok.expires_at ?? null,
      revoked: false,
    };
    if (existing) updateRow(ss.accessTokens, existing.id, row);
    else insertRow(ss.accessTokens, row);
  }
}
