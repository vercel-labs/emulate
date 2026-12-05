import type {
  CreateCollectionInput,
  CreateMediaInput,
  CreateOptionInput,
  CreateProductInput,
  CreateVariantInput,
} from "./domain/catalog.js";
import type { CreateArticleInput, CreateBlogInput, CreateMenuItemInput, CreatePageInput } from "./domain/content.js";
import type { DiscountKind, ShopifyPolicyRecord, StorefrontAccess } from "./store/entities.js";

export interface ShopifyShopSeedConfig {
  name?: string;
  myshopify_domain?: string;
  description?: string;
  currency?: string;
  /** Units of each target currency per one unit of the shop currency, for discount conversion. */
  exchange_rates?: Record<string, number>;
  money_format?: string;
  primary_locale?: string;
  ships_to_countries?: string[];
  brand_slogan?: string;
  brand_short_description?: string;
  policies?: Partial<{
    privacyPolicy: Partial<ShopifyPolicyRecord>;
    refundPolicy: Partial<ShopifyPolicyRecord>;
    shippingPolicy: Partial<ShopifyPolicyRecord>;
    termsOfService: Partial<ShopifyPolicyRecord>;
    termsOfSale: Partial<ShopifyPolicyRecord>;
    legalNotice: Partial<ShopifyPolicyRecord>;
    contactInformation: Partial<ShopifyPolicyRecord>;
  }>;
}

export interface ShopifyMarketSeedConfig {
  handle: string;
  name?: string;
  countries: string[];
  currency: string;
  languages?: string[];
  primary?: boolean;
}

export interface ShopifyLocationSeedConfig {
  name: string;
  active?: boolean;
  country_code?: string;
  city?: string;
}

export interface ShopifyMetafieldSeedInput {
  namespace: string;
  key: string;
  type?: string;
  value: string;
  description?: string;
  storefront_access?: StorefrontAccess;
}

export interface ShopifyProductSeedConfig extends CreateProductInput {
  metafields?: ShopifyMetafieldSeedInput[];
}

export interface ShopifyBlogSeedConfig extends CreateBlogInput {
  articles?: Array<Omit<CreateArticleInput, "blog_id">>;
}

export interface ShopifyMenuSeedConfig {
  handle: string;
  title?: string;
  items: CreateMenuItemInput[];
}

export interface ShopifyDiscountSeedConfig {
  code: string;
  kind?: DiscountKind;
  /** Percentage (e.g. 10 for 10%) or decimal fixed amount (e.g. "5.00" or 5). */
  value: number | string;
  min_subtotal?: number | string;
  starts_at?: string;
  ends_at?: string;
  active?: boolean;
}

export interface ShopifyMetaobjectDefinitionSeedConfig {
  type: string;
  name?: string;
  field_keys: string[];
  storefront_access?: StorefrontAccess;
  renderable?: boolean;
  online_store_url_handle?: string | null;
}

export interface ShopifyMetaobjectSeedConfig {
  type: string;
  handle: string;
  fields: Record<string, { type?: string; value: string } | string>;
  storefront_access?: StorefrontAccess;
  updated_at?: string;
}

export interface ShopifyTokenSeedConfig {
  token: string;
  kind?: "sf_public" | "sf_private" | "admin_offline" | "admin_online";
  scopes?: string[];
  app_id?: string;
  expires_at?: string;
}

export interface ShopifySeedConfig {
  port?: number;
  baseUrl?: string;
  strict?: boolean;
  strict_tokens?: boolean;
  strict_scopes?: boolean;
  strict_coverage?: boolean;
  image_base_url?: string;
  shop?: ShopifyShopSeedConfig;
  markets?: ShopifyMarketSeedConfig[];
  locations?: ShopifyLocationSeedConfig[];
  products?: ShopifyProductSeedConfig[];
  collections?: CreateCollectionInput[];
  discounts?: ShopifyDiscountSeedConfig[];
  pages?: CreatePageInput[];
  blogs?: ShopifyBlogSeedConfig[];
  menus?: ShopifyMenuSeedConfig[];
  metaobject_definitions?: ShopifyMetaobjectDefinitionSeedConfig[];
  metaobjects?: ShopifyMetaobjectSeedConfig[];
  storefront_tokens?: ShopifyTokenSeedConfig[];
}

export type {
  CreateArticleInput,
  CreateBlogInput,
  CreateCollectionInput,
  CreateMediaInput,
  CreateMenuItemInput,
  CreateOptionInput,
  CreatePageInput,
  CreateProductInput,
  CreateVariantInput,
};
