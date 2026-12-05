import type { Entity } from "@emulators/core";

export type ProductStatus = "ACTIVE" | "DRAFT" | "ARCHIVED";
export type InventoryPolicy = "DENY" | "CONTINUE";
export type MediaKind = "IMAGE" | "VIDEO" | "EXTERNAL_VIDEO" | "MODEL_3D";
export type StorefrontAccess = "NONE" | "PUBLIC_READ";
export type DiscountKind = "PERCENTAGE" | "FIXED_AMOUNT";
export type TokenKind = "sf_public" | "sf_private" | "admin_offline" | "admin_online";

export interface ShopifyPolicyRecord {
  id_suffix: string;
  handle: string;
  title: string;
  body: string;
  url_path: string;
}

export interface ShopifyShop extends Entity {
  myshopify_domain: string;
  name: string;
  description: string | null;
  currency: string;
  /**
   * Units of the target currency per one unit of the shop currency, used to convert
   * shop-currency discount amounts into a cart's presentment currency.
   */
  exchange_rates?: Record<string, number> | null;
  money_format: string;
  primary_locale: string;
  ships_to_countries: string[];
  brand_slogan: string | null;
  brand_short_description: string | null;
  policies: {
    privacyPolicy?: ShopifyPolicyRecord;
    refundPolicy?: ShopifyPolicyRecord;
    shippingPolicy?: ShopifyPolicyRecord;
    termsOfService?: ShopifyPolicyRecord;
    termsOfSale?: ShopifyPolicyRecord;
    legalNotice?: ShopifyPolicyRecord;
    contactInformation?: ShopifyPolicyRecord;
  };
}

export interface ShopifyMarket extends Entity {
  handle: string;
  name: string;
  countries: string[];
  currency: string;
  languages: string[];
  primary: boolean;
}

export interface ShopifyLocation extends Entity {
  name: string;
  active: boolean;
  country_code: string;
  city: string | null;
}

export interface ShopifyTaxonomyCategory {
  id: string;
  name: string;
  ancestors: Array<{ id: string; name: string }>;
}

export interface ShopifyProduct extends Entity {
  handle: string;
  status: ProductStatus;
  title: string;
  description: string;
  description_html: string;
  vendor: string;
  product_type: string;
  tags: string[];
  seo_title: string | null;
  seo_description: string | null;
  category: ShopifyTaxonomyCategory | null;
  template_suffix: string | null;
  published_at: string | null;
  created_at_override: string;
  updated_at_override: string;
  is_gift_card: boolean;
  requires_selling_plan: boolean;
  featured_media_id: number | null;
}

export interface ShopifyProductOption extends Entity {
  product_id: number;
  name: string;
  position: number;
}

export interface ShopifyOptionSwatch {
  color: string | null;
  image_media_id: number | null;
}

export interface ShopifyProductOptionValue extends Entity {
  option_id: number;
  product_id: number;
  name: string;
  position: number;
  swatch: ShopifyOptionSwatch | null;
}

export interface ShopifyMarketPriceOverride {
  price_minor: number;
  compare_at_minor: number | null;
}

export interface ShopifyVariant extends Entity {
  product_id: number;
  sku: string | null;
  barcode: string | null;
  title: string;
  option_value_ids: number[];
  position: number;
  price_minor: number;
  compare_at_minor: number | null;
  price_overrides: Record<string, ShopifyMarketPriceOverride>;
  inventory_item_id: number;
  inventory_policy: InventoryPolicy;
  requires_shipping: boolean;
  taxable: boolean;
  weight: number | null;
  weight_unit: "GRAMS" | "KILOGRAMS" | "OUNCES" | "POUNDS";
  image_media_id: number | null;
}

export interface ShopifyInventoryItem extends Entity {
  variant_id: number;
  tracked: boolean;
}

export interface ShopifyInventoryLevel extends Entity {
  inventory_item_id: number;
  location_id: number;
  available: number;
  on_hand: number;
  committed: number;
}

export interface ShopifyMediaSource {
  url: string;
  mime_type: string;
  format: string;
  width: number;
  height: number;
}

export interface ShopifyMedia extends Entity {
  product_id: number | null;
  kind: MediaKind;
  url: string;
  alt: string | null;
  width: number;
  height: number;
  position: number;
  preview_url: string | null;
  sources: ShopifyMediaSource[];
}

export interface ShopifyCollectionRule {
  column: "TAG" | "VENDOR" | "TYPE" | "TITLE";
  relation: "EQUALS" | "CONTAINS" | "STARTS_WITH";
  condition: string;
}

export interface ShopifyCollection extends Entity {
  handle: string;
  title: string;
  description: string;
  description_html: string;
  image_media_id: number | null;
  seo_title: string | null;
  seo_description: string | null;
  sort_order: string;
  rules: ShopifyCollectionRule[] | null;
  disjunctive: boolean;
  published_at: string | null;
  updated_at_override: string;
}

export interface ShopifyCollectionProduct extends Entity {
  collection_id: number;
  product_id: number;
  position: number;
}

export interface ShopifyPublication extends Entity {
  name: string;
  is_storefront_channel: boolean;
}

export interface ShopifyResourcePublication extends Entity {
  resource_gid: string;
  publication_id: number;
  published_at: string;
}

export interface ShopifyMetafieldDefinition extends Entity {
  owner_type: string;
  namespace_key: string;
  namespace: string;
  key: string;
  type: string;
  storefront_access: StorefrontAccess;
}

export interface ShopifyMetafield extends Entity {
  owner_gid: string;
  namespace_key: string;
  namespace: string;
  key: string;
  type: string;
  value: string;
  description: string | null;
}

export interface ShopifyMetaobjectDefinition extends Entity {
  type: string;
  name: string;
  field_keys: string[];
  storefront_access: StorefrontAccess;
  /** `renderable` capability: entries are published in the sitemap and expose SEO fields. */
  renderable: boolean;
  /** `onlineStore` capability urlHandle: the page path segment for entries of this type. */
  online_store_url_handle: string | null;
}

export interface ShopifyMetaobject extends Entity {
  type: string;
  handle: string;
  fields: Record<string, { type: string; value: string }>;
  updated_at_override: string;
}

export interface ShopifyPage extends Entity {
  handle: string;
  title: string;
  body: string;
  body_summary: string;
  seo_title: string | null;
  seo_description: string | null;
  created_at_override: string;
  updated_at_override: string;
}

export interface ShopifyBlog extends Entity {
  handle: string;
  title: string;
  seo_title: string | null;
  seo_description: string | null;
}

export interface ShopifyArticle extends Entity {
  blog_id: number;
  handle: string;
  title: string;
  content: string;
  content_html: string;
  excerpt: string | null;
  excerpt_html: string | null;
  author_name: string;
  author_email: string;
  tags: string[];
  image_media_id: number | null;
  seo_title: string | null;
  seo_description: string | null;
  published_at: string;
}

export interface ShopifyMenuItemNode {
  id: number;
  title: string;
  type:
    | "ARTICLE"
    | "BLOG"
    | "CATALOG"
    | "COLLECTION"
    | "COLLECTIONS"
    | "CUSTOMER_ACCOUNT_PAGE"
    | "FRONTPAGE"
    | "HTTP"
    | "METAOBJECT"
    | "PAGE"
    | "PRODUCT"
    | "SEARCH"
    | "SHOP_POLICY";
  url_path: string;
  resource_gid: string | null;
  tags: string[];
  items: ShopifyMenuItemNode[];
}

export interface ShopifyMenu extends Entity {
  handle: string;
  title: string;
  items: ShopifyMenuItemNode[];
}

export interface ShopifyDiscount extends Entity {
  code: string;
  kind: DiscountKind;
  /** For PERCENTAGE: whole percentage 0..100 (or decimal). For FIXED_AMOUNT: integer minor units. */
  value: number;
  min_subtotal_minor: number | null;
  starts_at: string | null;
  ends_at: string | null;
  active: boolean;
}

export interface ShopifyAttribute {
  key: string;
  value: string | null;
}

export interface ShopifyCartLineRecord {
  line_uuid: string;
  variant_id: number;
  quantity: number;
  attributes: ShopifyAttribute[];
  selling_plan_id: string | null;
}

export interface ShopifyCartBuyerIdentityRecord {
  country_code: string | null;
  email: string | null;
  phone: string | null;
  customer_access_token: string | null;
}

export interface ShopifyCart extends Entity {
  token: string;
  key: string;
  country_code: string;
  language_code: string;
  currency: string;
  lines: ShopifyCartLineRecord[];
  discount_codes: string[];
  attributes: ShopifyAttribute[];
  note: string | null;
  buyer_identity: ShopifyCartBuyerIdentityRecord;
  completed_at: string | null;
  created_at_override: string;
  updated_at_override: string;
}

export interface ShopifyAccessToken extends Entity {
  token: string;
  app_id: string | null;
  kind: TokenKind;
  scopes: string[];
  expires_at: string | null;
  revoked: boolean;
}

export interface CoverageHit {
  coordinate: string;
  kind: "unimplemented_nullable" | "unimplemented_list" | "not_implemented_error" | "unknown_filter";
  count: number;
  last_seen_at: string;
}
