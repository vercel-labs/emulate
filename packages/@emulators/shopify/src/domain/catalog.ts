import type { Store } from "@emulators/core";
import { getShopifyStore, insertRow, updateRow } from "../store/collections.js";
import type {
  InventoryPolicy,
  MediaKind,
  ProductStatus,
  ShopifyCollection,
  ShopifyCollectionRule,
  ShopifyLocation,
  ShopifyMarketPriceOverride,
  ShopifyMedia,
  ShopifyMediaSource,
  ShopifyProduct,
  ShopifyProductOption,
  ShopifyProductOptionValue,
  ShopifyPublication,
  ShopifyTaxonomyCategory,
  ShopifyVariant,
} from "../store/entities.js";
import { isAtOrBeforeNow, nowIso } from "./clock.js";
import { emitDomainEvent } from "./events.js";
import { formatGid } from "./ids.js";
import { parseDecimalToMinorUnits } from "./money.js";
import { getShop, resolveVariantPricingSet, type LocaleContext } from "./shop.js";
import { buildVariantMatrix, type VariantMatrix } from "./variant-matrix.js";

export function slugifyHandle(input: string): string {
  const base = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || "item";
}

export function uniqueHandle(desired: string, existingHandles: Set<string>): string {
  const base = slugifyHandle(desired);
  if (!existingHandles.has(base)) return base;
  let counter = 1;
  while (existingHandles.has(`${base}-${counter}`)) {
    counter++;
  }
  return `${base}-${counter}`;
}

export function ensureDefaultLocation(store: Store): ShopifyLocation {
  const ss = getShopifyStore(store);
  const existing = ss.locations.all()[0];
  if (existing) return existing;
  return insertRow(ss.locations, {
    name: "Default Warehouse",
    active: true,
    country_code: "US",
    city: "San Francisco",
  });
}

export function ensureStorefrontPublication(store: Store): ShopifyPublication {
  const ss = getShopifyStore(store);
  const existing = ss.publications.all().find((p) => p.is_storefront_channel);
  if (existing) return existing;
  return insertRow(ss.publications, {
    name: "Online Store",
    is_storefront_channel: true,
  });
}

export function publishResourceToStorefront(store: Store, resourceGid: string, publishedAt?: string): void {
  const ss = getShopifyStore(store);
  const pub = ensureStorefrontPublication(store);
  const existing = ss.resourcePublications
    .findBy("resource_gid", resourceGid)
    .find((rp) => rp.publication_id === pub.id);
  const ts = publishedAt ?? nowIso(store);
  if (existing) {
    updateRow(ss.resourcePublications, existing.id, { published_at: ts });
    return;
  }
  insertRow(ss.resourcePublications, {
    resource_gid: resourceGid,
    publication_id: pub.id,
    published_at: ts,
  });
}

export function isResourcePublishedOnStorefront(store: Store, resourceGid: string): boolean {
  const ss = getShopifyStore(store);
  const storefrontPubIds = new Set(
    ss.publications
      .all()
      .filter((p) => p.is_storefront_channel)
      .map((p) => p.id),
  );
  if (storefrontPubIds.size === 0) return false;
  return ss.resourcePublications
    .findBy("resource_gid", resourceGid)
    .some((rp) => storefrontPubIds.has(rp.publication_id) && isAtOrBeforeNow(store, rp.published_at));
}

export function isProductVisibleOnStorefront(store: Store, product: ShopifyProduct): boolean {
  if (product.status !== "ACTIVE") return false;
  if (!isAtOrBeforeNow(store, product.published_at)) return false;
  return isResourcePublishedOnStorefront(store, formatGid("Product", product.id));
}

export function isCollectionVisibleOnStorefront(store: Store, collection: ShopifyCollection): boolean {
  if (!isAtOrBeforeNow(store, collection.published_at)) return false;
  return isResourcePublishedOnStorefront(store, formatGid("Collection", collection.id));
}

export function getVisibleStorefrontProducts(store: Store): ShopifyProduct[] {
  const ss = getShopifyStore(store);
  return ss.products.all().filter((p) => isProductVisibleOnStorefront(store, p));
}

export function getVisibleStorefrontCollections(store: Store): ShopifyCollection[] {
  const ss = getShopifyStore(store);
  return ss.collections.all().filter((c) => isCollectionVisibleOnStorefront(store, c));
}

export function getVariantQuantityAvailable(store: Store, variant: ShopifyVariant): number {
  const ss = getShopifyStore(store);
  const levels = ss.inventoryLevels.findBy("inventory_item_id", variant.inventory_item_id);
  return levels.reduce((sum, lvl) => sum + lvl.available, 0);
}

export function isVariantTracked(store: Store, variant: ShopifyVariant): boolean {
  const ss = getShopifyStore(store);
  const item = ss.inventoryItems.get(variant.inventory_item_id);
  return item?.tracked ?? true;
}

export function isVariantAvailableForSale(store: Store, variant: ShopifyVariant): boolean {
  if (variant.inventory_policy === "CONTINUE") return true;
  if (!isVariantTracked(store, variant)) return true;
  return getVariantQuantityAvailable(store, variant) > 0;
}

export function getProductVariants(store: Store, productId: number): ShopifyVariant[] {
  const ss = getShopifyStore(store);
  return ss.variants.findBy("product_id", productId).sort((a, b) => a.position - b.position || a.id - b.id);
}

export function getProductMedia(store: Store, productId: number): ShopifyMedia[] {
  const ss = getShopifyStore(store);
  return ss.media.findBy("product_id", productId).sort((a, b) => a.position - b.position || a.id - b.id);
}

export function isProductAvailableForSale(store: Store, productId: number): boolean {
  return getProductVariants(store, productId).some((v) => isVariantAvailableForSale(store, v));
}

export function getProductTotalInventory(store: Store, productId: number): number | null {
  const variants = getProductVariants(store, productId);
  const tracked = variants.filter((v) => isVariantTracked(store, v));
  if (tracked.length === 0) return null;
  return tracked.reduce((sum, v) => sum + getVariantQuantityAvailable(store, v), 0);
}

export function getProductMatrix(store: Store, productId: number): VariantMatrix {
  const ss = getShopifyStore(store);
  const options = ss.productOptions.findBy("product_id", productId);
  const values = ss.productOptionValues.findBy("product_id", productId);
  const variants = getProductVariants(store, productId);
  return buildVariantMatrix(options, values, variants, (v) => isVariantAvailableForSale(store, v));
}

export function getProductPriceRange(
  store: Store,
  productId: number,
  locale: LocaleContext,
): { minMinor: number; maxMinor: number; currency: string } {
  const shop = getShop(store);
  const variants = getProductVariants(store, productId);
  if (variants.length === 0) {
    return { minMinor: 0, maxMinor: 0, currency: shop.currency };
  }
  const { currency, prices } = resolveVariantPricingSet(variants, locale, shop.currency);
  const values = variants.map((v) => prices.get(v.id)!.priceMinor);
  return { minMinor: Math.min(...values), maxMinor: Math.max(...values), currency };
}

export function getProductCompareAtPriceRange(
  store: Store,
  productId: number,
  locale: LocaleContext,
): { minMinor: number; maxMinor: number; currency: string } {
  const shop = getShop(store);
  const variants = getProductVariants(store, productId);
  const { currency, prices } = resolveVariantPricingSet(variants, locale, shop.currency);
  const comparePrices = variants.map((v) => prices.get(v.id)!.compareAtMinor).filter((v): v is number => v !== null);
  if (comparePrices.length === 0) {
    return { minMinor: 0, maxMinor: 0, currency };
  }
  return { minMinor: Math.min(...comparePrices), maxMinor: Math.max(...comparePrices), currency };
}

export function decrementVariantInventory(store: Store, variantId: number, quantity: number): void {
  if (quantity <= 0) return;
  const ss = getShopifyStore(store);
  const variant = ss.variants.get(variantId);
  if (!variant || !isVariantTracked(store, variant)) return;
  const levels = ss.inventoryLevels.findBy("inventory_item_id", variant.inventory_item_id).sort((a, b) => a.id - b.id);
  let remaining = quantity;
  for (const level of levels) {
    if (remaining <= 0) break;
    const take = Math.min(Math.max(0, level.available), remaining);
    if (take > 0) {
      updateRow(ss.inventoryLevels, level.id, {
        available: level.available - take,
        on_hand: Math.max(0, level.on_hand - take),
      });
      remaining -= take;
    }
  }
}

export interface CreateMediaInput {
  kind?: MediaKind;
  url: string;
  alt?: string | null;
  width?: number;
  height?: number;
  preview_url?: string | null;
  sources?: ShopifyMediaSource[];
}

export interface CreateOptionInput {
  name: string;
  values: Array<string | { name: string; swatch_color?: string | null; swatch_image_url?: string | null }>;
}

export interface CreateVariantInput {
  title?: string;
  sku?: string | null;
  barcode?: string | null;
  selected_options?: Record<string, string>;
  option_values?: string[];
  price: string | number;
  compare_at_price?: string | number | null;
  price_overrides?: Record<string, { price: string | number; compare_at_price?: string | number | null }>;
  inventory_quantity?: number;
  inventory_policy?: InventoryPolicy;
  tracked?: boolean;
  requires_shipping?: boolean;
  taxable?: boolean;
  weight?: number | null;
  weight_unit?: "GRAMS" | "KILOGRAMS" | "OUNCES" | "POUNDS";
  image_url?: string | null;
}

export interface CreateProductInput {
  title: string;
  handle?: string;
  status?: ProductStatus;
  description?: string;
  description_html?: string;
  vendor?: string;
  product_type?: string;
  tags?: string[];
  seo_title?: string | null;
  seo_description?: string | null;
  category?: ShopifyTaxonomyCategory | null;
  template_suffix?: string | null;
  published?: boolean;
  published_at?: string | null;
  created_at?: string;
  updated_at?: string;
  is_gift_card?: boolean;
  requires_selling_plan?: boolean;
  images?: CreateMediaInput[];
  media?: CreateMediaInput[];
  options?: CreateOptionInput[];
  variants?: CreateVariantInput[];
  price?: string | number;
  compare_at_price?: string | number | null;
  inventory_quantity?: number;
}

export function createProduct(store: Store, input: CreateProductInput): ShopifyProduct {
  const ss = getShopifyStore(store);
  const shop = getShop(store);
  const location = ensureDefaultLocation(store);
  const timestamp = nowIso(store);

  const rawOptions = input.options ?? [];
  if (rawOptions.length > 3) {
    throw new Error(`Product '${input.title}' has ${rawOptions.length} options; Shopify allows at most 3.`);
  }

  const existingHandles = new Set(ss.products.all().map((p) => p.handle));
  const handle = uniqueHandle(input.handle ?? input.title, existingHandles);
  const status: ProductStatus = input.status ?? "ACTIVE";
  const shouldPublish = input.published ?? status === "ACTIVE";
  const publishedAt = shouldPublish ? (input.published_at ?? input.created_at ?? timestamp) : null;
  const description = input.description ?? "";
  const descriptionHtml = input.description_html ?? (description ? `<p>${description}</p>` : "");

  const product = insertRow(ss.products, {
    handle,
    status,
    title: input.title,
    description,
    description_html: descriptionHtml,
    vendor: input.vendor ?? shop.name,
    product_type: input.product_type ?? "",
    tags: input.tags ?? [],
    seo_title: input.seo_title ?? null,
    seo_description: input.seo_description ?? null,
    category: input.category ?? null,
    template_suffix: input.template_suffix ?? null,
    published_at: publishedAt,
    created_at_override: input.created_at ?? timestamp,
    updated_at_override: input.updated_at ?? input.created_at ?? timestamp,
    is_gift_card: input.is_gift_card ?? false,
    requires_selling_plan: input.requires_selling_plan ?? false,
    featured_media_id: null,
  });

  const mediaInputs = [...(input.images ?? []), ...(input.media ?? [])];
  const createdMedia: ShopifyMedia[] = [];
  const mediaByUrl = new Map<string, ShopifyMedia>();
  mediaInputs.forEach((m, idx) => {
    const row = insertRow(ss.media, {
      product_id: product.id,
      kind: m.kind ?? "IMAGE",
      url: m.url,
      alt: m.alt ?? input.title,
      width: m.width ?? 1200,
      height: m.height ?? 1200,
      position: idx + 1,
      preview_url: m.preview_url ?? m.url,
      sources: m.sources ?? [],
    });
    createdMedia.push(row);
    mediaByUrl.set(row.url, row);
  });

  if (createdMedia[0]) {
    updateRow(ss.products, product.id, { featured_media_id: createdMedia[0].id });
  }

  const normalizedOptions: CreateOptionInput[] =
    rawOptions.length > 0 ? rawOptions : [{ name: "Title", values: ["Default Title"] }];

  const createdOptions: ShopifyProductOption[] = [];
  const valuesByOption = new Map<number, ShopifyProductOptionValue[]>();

  normalizedOptions.forEach((opt, optIdx) => {
    const optRow = insertRow(ss.productOptions, {
      product_id: product.id,
      name: opt.name,
      position: optIdx + 1,
    });
    createdOptions.push(optRow);

    const valRows: ShopifyProductOptionValue[] = [];
    opt.values.forEach((v, valIdx) => {
      const valName = typeof v === "string" ? v : v.name;
      let swatchImageId: number | null = null;
      if (typeof v !== "string" && v.swatch_image_url) {
        const existingMedia = mediaByUrl.get(v.swatch_image_url);
        if (existingMedia) {
          swatchImageId = existingMedia.id;
        } else {
          const swatchMedia = insertRow(ss.media, {
            product_id: null,
            kind: "IMAGE",
            url: v.swatch_image_url,
            alt: valName,
            width: 128,
            height: 128,
            position: 0,
            preview_url: v.swatch_image_url,
            sources: [],
          });
          swatchImageId = swatchMedia.id;
        }
      }
      const valRow = insertRow(ss.productOptionValues, {
        option_id: optRow.id,
        product_id: product.id,
        name: valName,
        position: valIdx + 1,
        swatch:
          typeof v !== "string" && (v.swatch_color || swatchImageId)
            ? { color: v.swatch_color ?? null, image_media_id: swatchImageId }
            : null,
      });
      valRows.push(valRow);
    });
    valuesByOption.set(optRow.id, valRows);
  });

  let variantInputs: CreateVariantInput[];
  if (input.variants && input.variants.length > 0) {
    variantInputs = input.variants;
  } else {
    const valueLists = createdOptions.map((o) => valuesByOption.get(o.id) ?? []);
    const combos = cartesian(valueLists);
    variantInputs = combos.map((combo) => ({
      option_values: combo.map((v) => v.name),
      price: input.price ?? "19.99",
      compare_at_price: input.compare_at_price ?? null,
      inventory_quantity: input.inventory_quantity ?? 10,
    }));
  }

  const seenTuples = new Set<string>();
  variantInputs.forEach((vInput, vIdx) => {
    const optionValueIds: number[] = [];
    const optionLabels: string[] = [];

    for (let i = 0; i < createdOptions.length; i++) {
      const opt = createdOptions[i]!;
      const vals = valuesByOption.get(opt.id) ?? [];
      let desiredName = vInput.selected_options?.[opt.name] ?? vInput.option_values?.[i];
      if (!desiredName) {
        if (createdOptions.length === 1 && opt.name === "Title") {
          desiredName = "Default Title";
        } else {
          throw new Error(`Variant ${vIdx} on product '${handle}' is missing value for option '${opt.name}'.`);
        }
      }
      let valRow = vals.find((v) => v.name === desiredName);
      if (!valRow) {
        valRow = insertRow(ss.productOptionValues, {
          option_id: opt.id,
          product_id: product.id,
          name: desiredName,
          position: vals.length + 1,
          swatch: null,
        });
        vals.push(valRow);
      }
      optionValueIds.push(valRow.id);
      optionLabels.push(valRow.name);
    }

    const tupleKey = optionValueIds.join(":");
    if (seenTuples.has(tupleKey)) {
      throw new Error(`Duplicate variant option tuple '${optionLabels.join(" / ")}' on product '${handle}'.`);
    }
    seenTuples.add(tupleKey);

    let variantImageId: number | null = null;
    if (vInput.image_url) {
      const existingMedia = mediaByUrl.get(vInput.image_url);
      if (existingMedia) {
        variantImageId = existingMedia.id;
      } else {
        const added = insertRow(ss.media, {
          product_id: product.id,
          kind: "IMAGE",
          url: vInput.image_url,
          alt: `${input.title} - ${optionLabels.join(" / ")}`,
          width: 1200,
          height: 1200,
          position: createdMedia.length + 1,
          preview_url: vInput.image_url,
          sources: [],
        });
        createdMedia.push(added);
        mediaByUrl.set(added.url, added);
        variantImageId = added.id;
      }
    } else if (createdMedia[0]) {
      variantImageId = createdMedia[0].id;
    }

    const priceMinor = parseDecimalToMinorUnits(vInput.price, shop.currency);
    const compareAtMinor =
      vInput.compare_at_price !== undefined && vInput.compare_at_price !== null
        ? parseDecimalToMinorUnits(vInput.compare_at_price, shop.currency)
        : null;

    const overrides: Record<string, ShopifyMarketPriceOverride> = {};
    if (vInput.price_overrides) {
      for (const [marketHandle, ov] of Object.entries(vInput.price_overrides)) {
        const market = ss.markets.findOneBy("handle", marketHandle);
        const cur = market?.currency ?? shop.currency;
        overrides[marketHandle] = {
          price_minor: parseDecimalToMinorUnits(ov.price, cur),
          compare_at_minor:
            ov.compare_at_price !== undefined && ov.compare_at_price !== null
              ? parseDecimalToMinorUnits(ov.compare_at_price, cur)
              : null,
        };
      }
    }

    const invItem = insertRow(ss.inventoryItems, {
      variant_id: 0,
      tracked: vInput.tracked ?? true,
    });

    const variantRow = insertRow(ss.variants, {
      product_id: product.id,
      sku: vInput.sku ?? null,
      barcode: vInput.barcode ?? null,
      title: vInput.title ?? optionLabels.join(" / "),
      option_value_ids: optionValueIds,
      position: vIdx + 1,
      price_minor: priceMinor,
      compare_at_minor: compareAtMinor,
      price_overrides: overrides,
      inventory_item_id: invItem.id,
      inventory_policy: vInput.inventory_policy ?? "DENY",
      requires_shipping: vInput.requires_shipping ?? true,
      taxable: vInput.taxable ?? true,
      weight: vInput.weight ?? null,
      weight_unit: vInput.weight_unit ?? "GRAMS",
      image_media_id: variantImageId,
    });

    updateRow(ss.inventoryItems, invItem.id, { variant_id: variantRow.id });

    const qty = vInput.inventory_quantity ?? 10;
    insertRow(ss.inventoryLevels, {
      inventory_item_id: invItem.id,
      location_id: location.id,
      available: qty,
      on_hand: qty,
      committed: 0,
    });
  });

  if (shouldPublish && publishedAt) {
    publishResourceToStorefront(store, formatGid("Product", product.id), publishedAt);
  }

  const finalProduct = ss.products.get(product.id)!;
  emitDomainEvent(store, {
    topic: "products/create",
    gid: formatGid("Product", finalProduct.id),
    after: finalProduct,
  });

  return finalProduct;
}

export interface CreateCollectionInput {
  title: string;
  handle?: string;
  description?: string;
  description_html?: string;
  image?: CreateMediaInput | null;
  seo_title?: string | null;
  seo_description?: string | null;
  sort_order?: string;
  product_handles?: string[];
  rules?: ShopifyCollectionRule[] | null;
  disjunctive?: boolean;
  published?: boolean;
  published_at?: string | null;
  updated_at?: string;
}

export function createCollection(store: Store, input: CreateCollectionInput): ShopifyCollection {
  const ss = getShopifyStore(store);
  const timestamp = nowIso(store);
  const existingHandles = new Set(ss.collections.all().map((c) => c.handle));
  const handle = uniqueHandle(input.handle ?? input.title, existingHandles);

  let imageMediaId: number | null = null;
  if (input.image) {
    const img = insertRow(ss.media, {
      product_id: null,
      kind: "IMAGE",
      url: input.image.url,
      alt: input.image.alt ?? input.title,
      width: input.image.width ?? 1200,
      height: input.image.height ?? 800,
      position: 0,
      preview_url: input.image.url,
      sources: [],
    });
    imageMediaId = img.id;
  }

  const shouldPublish = input.published ?? true;
  const publishedAt = shouldPublish ? (input.published_at ?? timestamp) : null;
  const description = input.description ?? "";
  const descriptionHtml = input.description_html ?? (description ? `<p>${description}</p>` : "");

  const collection = insertRow(ss.collections, {
    handle,
    title: input.title,
    description,
    description_html: descriptionHtml,
    image_media_id: imageMediaId,
    seo_title: input.seo_title ?? null,
    seo_description: input.seo_description ?? null,
    sort_order: input.sort_order ?? "MANUAL",
    rules: input.rules ?? null,
    disjunctive: input.disjunctive ?? false,
    published_at: publishedAt,
    updated_at_override: input.updated_at ?? timestamp,
  });

  if (input.product_handles && input.product_handles.length > 0) {
    let pos = 1;
    const seenProductIds = new Set<number>();
    for (const prodHandle of input.product_handles) {
      const prod = ss.products.findOneBy("handle", prodHandle);
      if (!prod || seenProductIds.has(prod.id)) continue;
      seenProductIds.add(prod.id);
      insertRow(ss.collectionProducts, {
        collection_id: collection.id,
        product_id: prod.id,
        position: pos++,
      });
    }
  }

  if (shouldPublish && publishedAt) {
    publishResourceToStorefront(store, formatGid("Collection", collection.id), publishedAt);
  }

  emitDomainEvent(store, {
    topic: "collections/create",
    gid: formatGid("Collection", collection.id),
    after: collection,
  });

  return collection;
}

function matchesRule(product: ShopifyProduct, rule: ShopifyCollectionRule): boolean {
  const cond = rule.condition.toLowerCase();
  const check = (val: string) => {
    const lower = val.toLowerCase();
    if (rule.relation === "EQUALS") return lower === cond;
    if (rule.relation === "STARTS_WITH") return lower.startsWith(cond);
    return lower.includes(cond);
  };
  switch (rule.column) {
    case "TAG":
      return product.tags.some(check);
    case "VENDOR":
      return check(product.vendor);
    case "TYPE":
      return check(product.product_type);
    case "TITLE":
      return check(product.title);
    default:
      return false;
  }
}

export function getCollectionProducts(store: Store, collection: ShopifyCollection): ShopifyProduct[] {
  const ss = getShopifyStore(store);
  if (collection.rules && collection.rules.length > 0) {
    return getVisibleStorefrontProducts(store)
      .filter((product) =>
        collection.disjunctive
          ? collection.rules!.some((r) => matchesRule(product, r))
          : collection.rules!.every((r) => matchesRule(product, r)),
      )
      .sort((a, b) => a.id - b.id);
  }

  const joins = ss.collectionProducts
    .findBy("collection_id", collection.id)
    .sort((a, b) => a.position - b.position || a.product_id - b.product_id);
  const products: ShopifyProduct[] = [];
  const seen = new Set<number>();
  for (const j of joins) {
    if (seen.has(j.product_id)) continue;
    const prod = ss.products.get(j.product_id);
    if (prod && isProductVisibleOnStorefront(store, prod)) {
      seen.add(j.product_id);
      products.push(prod);
    }
  }
  return products;
}

export function getCollectionsForProduct(store: Store, product: ShopifyProduct): ShopifyCollection[] {
  return getVisibleStorefrontCollections(store).filter((col) =>
    getCollectionProducts(store, col).some((p) => p.id === product.id),
  );
}

function cartesian<T>(lists: T[][]): T[][] {
  if (lists.length === 0) return [[]];
  return lists.reduce<T[][]>((acc, list) => acc.flatMap((prefix) => list.map((item) => [...prefix, item])), [[]]);
}
