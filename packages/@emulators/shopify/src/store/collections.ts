import type { Collection, Entity, InsertInput, Store } from "@emulators/core";
import type {
  CoverageHit,
  ShopifyAccessToken,
  ShopifyArticle,
  ShopifyBlog,
  ShopifyCart,
  ShopifyCollection,
  ShopifyCollectionProduct,
  ShopifyDiscount,
  ShopifyInventoryItem,
  ShopifyInventoryLevel,
  ShopifyLocation,
  ShopifyMarket,
  ShopifyMedia,
  ShopifyMenu,
  ShopifyMetafield,
  ShopifyMetafieldDefinition,
  ShopifyMetaobject,
  ShopifyMetaobjectDefinition,
  ShopifyPage,
  ShopifyProduct,
  ShopifyProductOption,
  ShopifyProductOptionValue,
  ShopifyPublication,
  ShopifyResourcePublication,
  ShopifyShop,
  ShopifyVariant,
} from "./entities.js";

export interface ShopifyStore {
  shops: Collection<ShopifyShop>;
  markets: Collection<ShopifyMarket>;
  locations: Collection<ShopifyLocation>;
  products: Collection<ShopifyProduct>;
  productOptions: Collection<ShopifyProductOption>;
  productOptionValues: Collection<ShopifyProductOptionValue>;
  variants: Collection<ShopifyVariant>;
  inventoryItems: Collection<ShopifyInventoryItem>;
  inventoryLevels: Collection<ShopifyInventoryLevel>;
  media: Collection<ShopifyMedia>;
  collections: Collection<ShopifyCollection>;
  collectionProducts: Collection<ShopifyCollectionProduct>;
  publications: Collection<ShopifyPublication>;
  resourcePublications: Collection<ShopifyResourcePublication>;
  metafieldDefinitions: Collection<ShopifyMetafieldDefinition>;
  metafields: Collection<ShopifyMetafield>;
  metaobjectDefinitions: Collection<ShopifyMetaobjectDefinition>;
  metaobjects: Collection<ShopifyMetaobject>;
  pages: Collection<ShopifyPage>;
  blogs: Collection<ShopifyBlog>;
  articles: Collection<ShopifyArticle>;
  menus: Collection<ShopifyMenu>;
  discounts: Collection<ShopifyDiscount>;
  carts: Collection<ShopifyCart>;
  accessTokens: Collection<ShopifyAccessToken>;
}

/**
 * Frozen Phase 1 collection registry and indexes.
 * Core's Store.collection() throws if an existing collection is later opened with a different index list,
 * so Phase 2 must only add new collections and never alter indexes declared here.
 */
export function getShopifyStore(store: Store): ShopifyStore {
  return {
    shops: store.collection<ShopifyShop>("shopify.shops", ["myshopify_domain"]),
    markets: store.collection<ShopifyMarket>("shopify.markets", ["handle"]),
    locations: store.collection<ShopifyLocation>("shopify.locations", ["name"]),
    products: store.collection<ShopifyProduct>("shopify.products", ["handle", "status"]),
    productOptions: store.collection<ShopifyProductOption>("shopify.product_options", ["product_id"]),
    productOptionValues: store.collection<ShopifyProductOptionValue>("shopify.product_option_values", [
      "option_id",
      "product_id",
    ]),
    variants: store.collection<ShopifyVariant>("shopify.variants", ["product_id", "sku"]),
    inventoryItems: store.collection<ShopifyInventoryItem>("shopify.inventory_items", ["variant_id"]),
    inventoryLevels: store.collection<ShopifyInventoryLevel>("shopify.inventory_levels", [
      "inventory_item_id",
      "location_id",
    ]),
    media: store.collection<ShopifyMedia>("shopify.media", ["product_id"]),
    collections: store.collection<ShopifyCollection>("shopify.collections", ["handle"]),
    collectionProducts: store.collection<ShopifyCollectionProduct>("shopify.collection_products", [
      "collection_id",
      "product_id",
    ]),
    publications: store.collection<ShopifyPublication>("shopify.publications", ["name"]),
    resourcePublications: store.collection<ShopifyResourcePublication>("shopify.resource_publications", [
      "resource_gid",
      "publication_id",
    ]),
    metafieldDefinitions: store.collection<ShopifyMetafieldDefinition>("shopify.metafield_definitions", [
      "owner_type",
      "namespace_key",
    ]),
    metafields: store.collection<ShopifyMetafield>("shopify.metafields", ["owner_gid", "namespace_key"]),
    metaobjectDefinitions: store.collection<ShopifyMetaobjectDefinition>("shopify.metaobject_definitions", ["type"]),
    metaobjects: store.collection<ShopifyMetaobject>("shopify.metaobjects", ["type", "handle"]),
    pages: store.collection<ShopifyPage>("shopify.pages", ["handle"]),
    blogs: store.collection<ShopifyBlog>("shopify.blogs", ["handle"]),
    articles: store.collection<ShopifyArticle>("shopify.articles", ["blog_id", "handle"]),
    menus: store.collection<ShopifyMenu>("shopify.menus", ["handle"]),
    discounts: store.collection<ShopifyDiscount>("shopify.discounts", ["code"]),
    carts: store.collection<ShopifyCart>("shopify.carts", ["token"]),
    accessTokens: store.collection<ShopifyAccessToken>("shopify.access_tokens", ["token", "app_id"]),
  };
}

export interface ShopifyRuntimeSettings {
  strictTokens: boolean;
  strictScopes: boolean;
  strictCoverage: boolean;
  imageBaseUrl: string | null;
}

const SETTINGS_KEY = "shopify.settings";
const LEDGER_KEY = "shopify.coverage_ledger";

const DEFAULT_SETTINGS: ShopifyRuntimeSettings = {
  strictTokens: false,
  strictScopes: false,
  strictCoverage: false,
  imageBaseUrl: null,
};

export function getRuntimeSettings(store: Store): ShopifyRuntimeSettings {
  return store.getData<ShopifyRuntimeSettings>(SETTINGS_KEY) ?? { ...DEFAULT_SETTINGS };
}

export function setRuntimeSettings(store: Store, partial: Partial<ShopifyRuntimeSettings>): ShopifyRuntimeSettings {
  const next: ShopifyRuntimeSettings = {
    ...getRuntimeSettings(store),
    ...partial,
  };
  store.setData(SETTINGS_KEY, next);
  return next;
}

export function recordCoverageHit(store: Store, coordinate: string, kind: CoverageHit["kind"]): void {
  const existing = store.getData<Record<string, CoverageHit>>(LEDGER_KEY) ?? {};
  const prev = existing[coordinate];
  const next: Record<string, CoverageHit> = {
    ...existing,
    [coordinate]: {
      coordinate,
      kind,
      count: (prev?.count ?? 0) + 1,
      last_seen_at: new Date().toISOString(),
    },
  };
  store.setData(LEDGER_KEY, next);
}

export function getCoverageLedger(store: Store): CoverageHit[] {
  const ledger = store.getData<Record<string, CoverageHit>>(LEDGER_KEY) ?? {};
  return Object.values(ledger).sort((a, b) => a.coordinate.localeCompare(b.coordinate));
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const prop of Object.values(value as Record<string, unknown>)) {
    deepFreeze(prop);
  }
  return value;
}

/**
 * Clones nested fields on write and deep-freezes stored rows so in-place mutation
 * can never corrupt shallow Store snapshots in production or tests.
 */
export function insertRow<T extends Entity>(collection: Collection<T>, data: InsertInput<T>): T {
  const cloned = structuredClone(data);
  return deepFreeze(collection.insert(cloned));
}

export function updateRow<T extends Entity>(collection: Collection<T>, id: number, patch: Partial<T>): T | undefined {
  const cloned = structuredClone(patch);
  const updated = collection.update(id, cloned);
  if (!updated) return undefined;
  return deepFreeze(updated);
}
