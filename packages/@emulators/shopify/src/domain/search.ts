import type { Store } from "@emulators/core";
import { getShopifyStore } from "../store/collections.js";
import type {
  ShopifyArticle,
  ShopifyCollection,
  ShopifyPage,
  ShopifyProduct,
  ShopifyVariant,
} from "../store/entities.js";
import {
  getCollectionsForProduct,
  getProductMatrix,
  getProductVariants,
  getVisibleStorefrontCollections,
  getVisibleStorefrontProducts,
  isProductAvailableForSale,
} from "./catalog.js";
import { compareTimestamps, nowMs, timestampSortKey } from "./clock.js";
import { getStorefrontMetafield, getVisibleStorefrontArticles } from "./content.js";
import { formatGid } from "./ids.js";
import { currencyMinorDigits, parseDecimalToMinorUnits } from "./money.js";
import { compareTextOrderTuples, type KeysetOrderValues, type OrderTuple } from "./pagination.js";
import { getShop, resolveVariantPricingSet, type LocaleContext, type ResolvedVariantPrice } from "./shop.js";

export interface ProductFilterInput {
  available?: boolean | null;
  price?: { min?: number | null; max?: number | null } | null;
  productType?: string | null;
  productVendor?: string | null;
  tag?: string | null;
  variantOption?: { name: string; value: string } | null;
  category?: { id: string } | null;
  productMetafield?: { namespace: string; key: string; value: string } | null;
  variantMetafield?: { namespace: string; key: string; value: string } | null;
  taxonomyMetafield?: { namespace: string; key: string; value: string } | null;
}

export interface ComputedFilterValue {
  id: string;
  label: string;
  count: number;
  input: string;
  swatchColor?: string | null;
  swatchImageMediaId?: number | null;
}

export interface ComputedFilter {
  id: string;
  label: string;
  type: "BOOLEAN" | "LIST" | "PRICE_RANGE";
  presentation: "TEXT" | "SWATCH" | "IMAGE";
  values: ComputedFilterValue[];
}

export type QueryAst =
  | { kind: "term"; field: string | null; op: ":" | "<" | "<=" | ">" | ">="; value: string; prefix: boolean }
  | { kind: "not"; child: QueryAst }
  | { kind: "and"; left: QueryAst; right: QueryAst }
  | { kind: "or"; left: QueryAst; right: QueryAst };

interface Token {
  type: "WORD" | "AND" | "OR" | "NOT" | "LPAREN" | "RPAREN";
  raw: string;
}

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    if (/\s/.test(input[i]!)) {
      i++;
      continue;
    }
    if (input[i] === "(") {
      tokens.push({ type: "LPAREN", raw: "(" });
      i++;
      continue;
    }
    if (input[i] === ")") {
      tokens.push({ type: "RPAREN", raw: ")" });
      i++;
      continue;
    }
    let buf = "";
    let inQuotes = false;
    while (i < input.length) {
      const ch = input[i]!;
      if (ch === '"') {
        inQuotes = !inQuotes;
        buf += ch;
        i++;
        continue;
      }
      if (!inQuotes && (/\s/.test(ch) || ch === "(" || ch === ")")) {
        break;
      }
      buf += ch;
      i++;
    }
    if (buf === "AND") tokens.push({ type: "AND", raw: buf });
    else if (buf === "OR") tokens.push({ type: "OR", raw: buf });
    else if (buf === "NOT") tokens.push({ type: "NOT", raw: buf });
    else if (buf.length > 0) tokens.push({ type: "WORD", raw: buf });
  }
  return tokens;
}

function stripQuotes(value: string): string {
  if (value.length >= 2) {
    const quote = value[0]!;
    if ((quote === '"' || quote === "'") && value.endsWith(quote)) {
      return value.slice(1, -1);
    }
  }
  return value;
}

function parseWordTerm(raw: string, allowedFields: Set<string>): QueryAst {
  if (raw.startsWith("-") && raw.length > 1) {
    return { kind: "not", child: parseWordTerm(raw.slice(1), allowedFields) };
  }

  const fieldMatch = raw.match(/^([a-zA-Z0-9_.]+)(?::(<=|>=|<|>)|(:|<=|>=|<|>))(.+)$/);
  if (fieldMatch) {
    const [, rawField, colonCompOp, directOp, rawVal] = fieldMatch;
    const field = rawField!.toLowerCase();
    if (allowedFields.has(field)) {
      let cleaned = stripQuotes(rawVal!);
      let op = (colonCompOp ?? directOp) as ":" | "<" | "<=" | ">" | ">=";
      if (op === ":") {
        const quotedComp = cleaned.match(/^(<=|>=|<|>)(.+)$/);
        if (quotedComp) {
          op = quotedComp[1] as "<" | "<=" | ">" | ">=";
          cleaned = quotedComp[2]!;
        }
      }
      let prefix = false;
      if (cleaned.endsWith("*") && cleaned.length > 1) {
        prefix = true;
        cleaned = cleaned.slice(0, -1);
      }
      return {
        kind: "term",
        field,
        op,
        value: cleaned,
        prefix,
      };
    }
  }

  let cleaned = stripQuotes(raw);
  let prefix = false;
  if (cleaned.endsWith("*") && cleaned.length > 1) {
    prefix = true;
    cleaned = cleaned.slice(0, -1);
  }
  return { kind: "term", field: null, op: ":", value: cleaned, prefix };
}

export function parseShopifyQuery(query: string, allowedFields: Set<string>): QueryAst | null {
  const tokens = tokenize(query.trim());
  if (tokens.length === 0) return null;

  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseOr(): QueryAst | null {
    let left = parseAnd();
    while (peek()?.type === "OR") {
      consume();
      const right = parseAnd();
      if (!left) left = right;
      else if (right) left = { kind: "or", left, right };
    }
    return left;
  }

  function parseAnd(): QueryAst | null {
    let left = parseUnary();
    while (peek() && peek()!.type !== "OR" && peek()!.type !== "RPAREN") {
      if (peek()!.type === "AND") consume();
      const right = parseUnary();
      if (!left) left = right;
      else if (right) left = { kind: "and", left, right };
    }
    return left;
  }

  function parseUnary(): QueryAst | null {
    const tok = peek();
    if (!tok) return null;
    if (tok.type === "NOT") {
      consume();
      const child = parseUnary();
      return child ? { kind: "not", child } : null;
    }
    if (tok.type === "LPAREN") {
      consume();
      const inner = parseOr();
      if (peek()?.type === "RPAREN") consume();
      return inner;
    }
    if (tok.type === "WORD") {
      consume();
      return parseWordTerm(tok.raw, allowedFields);
    }
    consume();
    return null;
  }

  return parseOr();
}

const PRODUCT_QUERY_FIELDS = new Set([
  "title",
  "handle",
  "vendor",
  "product_type",
  "tag",
  "tag_not",
  "sku",
  "available_for_sale",
  "variants.price",
  "created_at",
  "updated_at",
]);

const SEARCH_QUERY_FIELDS = new Set(["title", "vendor", "product_type", "tag", "sku"]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeText(value: string): string {
  return value.normalize("NFC").toLowerCase();
}

/**
 * Matches `needle` starting on a word boundary. With `prefix` the rest of the word may continue;
 * without it the match must also end on a word boundary, so `snow` never matches `snowboarding`.
 */
function matchWord(haystack: string, needle: string, prefix: boolean): boolean {
  const tail = prefix ? "" : "($|[^\\p{L}\\p{N}])";
  const pattern = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(needle)}${tail}`, "iu");
  return pattern.test(haystack);
}

function matchText(haystack: string, needle: string, prefix: boolean): boolean {
  const h = normalizeText(haystack);
  const n = normalizeText(needle);
  if (!n) return true;
  return matchWord(h, n, prefix);
}

function compareNumeric(actual: number, op: ":" | "<" | "<=" | ">" | ">=", target: number): boolean {
  switch (op) {
    case "<":
      return actual < target;
    case "<=":
      return actual <= target;
    case ">":
      return actual > target;
    case ">=":
      return actual >= target;
    default:
      return actual === target;
  }
}

/**
 * Normalizes a timestamp to the UTC calendar day it falls on. Date-only filters compare against
 * this day, so `2024-05-31` matches both `2024-05-31T00:00:00Z` and
 * `2024-06-01T00:15:00+02:00`, which are the same instant.
 */
function utcDay(iso: string): string {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? iso.slice(0, 10) : new Date(parsed).toISOString().slice(0, 10);
}

/**
 * Compares a timestamp against a Shopify query date value. A date-only value uses day granularity
 * for exact matches and for comparisons, matching how Shopify filters `created_at` and `updated_at`;
 * a full timestamp is compared as an instant.
 */
function compareQueryDate(
  actualIso: string,
  op: ":" | "<" | "<=" | ">" | ">=",
  value: string,
  prefix: boolean,
  now: number,
): boolean {
  const needle = value.trim();
  if (!needle) return true;

  // `now` is a documented date value, so it resolves against the store clock instead of `Date.parse`.
  if (needle.toLowerCase() === "now") {
    const actual = Date.parse(actualIso);
    if (Number.isNaN(actual) || !Number.isFinite(now)) return false;
    return compareNumeric(actual, op, now);
  }

  if (op === ":") {
    if (prefix || /^\d{4}(-\d{2}(-\d{2})?)?$/.test(needle)) {
      return utcDay(actualIso).startsWith(needle.toLowerCase());
    }
    const target = Date.parse(needle);
    const actual = Date.parse(actualIso);
    return !Number.isNaN(target) && !Number.isNaN(actual) && actual === target;
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(needle)) {
    const actualDay = utcDay(actualIso);
    switch (op) {
      case "<":
        return actualDay < needle;
      case "<=":
        return actualDay <= needle;
      case ">":
        return actualDay > needle;
      case ">=":
        return actualDay >= needle;
    }
  }

  const target = Date.parse(needle);
  const actual = Date.parse(actualIso);
  if (Number.isNaN(target) || Number.isNaN(actual)) return false;
  return compareNumeric(actual, op, target);
}

/** `searchableFields` defaults when predictive search omits the argument: title only. */
const DEFAULT_COLLECTION_SEARCH_FIELDS = ["TITLE"];
const DEFAULT_PAGE_SEARCH_FIELDS = ["TITLE"];
const DEFAULT_ARTICLE_SEARCH_FIELDS = ["TITLE"];

/**
 * Products ignore `searchableFields` and always match every product field, including variant data.
 * `HANDLE` is not a `SearchableField` value but stays searchable for product queries.
 */
const PRODUCT_FULL_SEARCH_FIELDS = [
  "TITLE",
  "BODY",
  "TAG",
  "VENDOR",
  "PRODUCT_TYPE",
  "VARIANTS_TITLE",
  "VARIANTS_SKU",
  "VARIANTS_BARCODE",
  "HANDLE",
];

interface ParsedTextQuery {
  ast: QueryAst | null;
}

function joinSearchFields(
  sources: Readonly<Record<string, string | string[] | null | undefined>>,
  fields: readonly string[],
): string {
  const parts: string[] = [];
  for (const field of fields) {
    const value = sources[field];
    if (!value) continue;
    parts.push(Array.isArray(value) ? value.join(" ") : value);
  }
  return parts.join(" ");
}

function variantSearchValues(variants: readonly ShopifyVariant[], pick: (variant: ShopifyVariant) => string | null) {
  return variants.map((variant) => pick(variant) ?? "").join(" ");
}

function productSearchBlob(store: Store, product: ShopifyProduct, fields: readonly string[]): string {
  const variants = fields.some((field) => field.startsWith("VARIANTS_")) ? getProductVariants(store, product.id) : [];
  return joinSearchFields(
    {
      TITLE: product.title,
      BODY: product.description,
      VENDOR: product.vendor,
      PRODUCT_TYPE: product.product_type,
      TAG: product.tags,
      HANDLE: product.handle,
      VARIANTS_TITLE: variantSearchValues(variants, (variant) => variant.title),
      VARIANTS_SKU: variantSearchValues(variants, (variant) => variant.sku),
      VARIANTS_BARCODE: variantSearchValues(variants, (variant) => variant.barcode),
    },
    fields,
  );
}

function collectionSearchBlob(collection: ShopifyCollection, fields: readonly string[]): string {
  return joinSearchFields({ TITLE: collection.title, BODY: collection.description }, fields);
}

function pageSearchBlob(page: ShopifyPage, fields: readonly string[]): string {
  return joinSearchFields({ TITLE: page.title, BODY: page.body }, fields);
}

function articleSearchBlob(article: ShopifyArticle, fields: readonly string[]): string {
  return joinSearchFields(
    { TITLE: article.title, BODY: article.content, AUTHOR: article.author_name, TAG: article.tags },
    fields,
  );
}

/** Marks the single final lexical term node as a word prefix, leaving earlier terms exact. */
function markLastTermPrefix(ast: QueryAst): void {
  switch (ast.kind) {
    case "term":
      ast.prefix = true;
      return;
    case "not":
      markLastTermPrefix(ast.child);
      return;
    case "and":
    case "or":
      markLastTermPrefix(ast.right);
      return;
  }
}

function evalTextAst(text: string, ast: QueryAst): boolean {
  switch (ast.kind) {
    case "not":
      return !evalTextAst(text, ast.child);
    case "and":
      return evalTextAst(text, ast.left) && evalTextAst(text, ast.right);
    case "or":
      return evalTextAst(text, ast.left) || evalTextAst(text, ast.right);
    case "term":
      return matchText(text, ast.value, ast.prefix);
  }
}

const EMPTY_QUERY_FIELDS = new Set<string>();

/** Parses a free-text query once per request; fields are handled by the caller's blob. */
function parseTextQuery(query: string, prefixLastWord: boolean): ParsedTextQuery {
  const ast = parseShopifyQuery(query, EMPTY_QUERY_FIELDS);
  if (ast && prefixLastWord) markLastTermPrefix(ast);
  return { ast };
}

/**
 * Matches an assembled search blob against a pre-parsed query, so pages, articles, and collections
 * reuse one AST and the same AND/OR/NOT grammar as products.
 */
function matchesTextQuery(text: string, parsed: ParsedTextQuery): boolean {
  if (!parsed.ast) return true;
  return evalTextAst(text, parsed.ast);
}

function evalProductAst(
  store: Store,
  product: ShopifyProduct,
  ast: QueryAst,
  locale: LocaleContext,
  now: number,
  fullTextBlob: boolean,
): boolean {
  switch (ast.kind) {
    case "not":
      return !evalProductAst(store, product, ast.child, locale, now, fullTextBlob);
    case "and":
      return (
        evalProductAst(store, product, ast.left, locale, now, fullTextBlob) &&
        evalProductAst(store, product, ast.right, locale, now, fullTextBlob)
      );
    case "or":
      return (
        evalProductAst(store, product, ast.left, locale, now, fullTextBlob) ||
        evalProductAst(store, product, ast.right, locale, now, fullTextBlob)
      );
    case "term": {
      const prefix = ast.prefix;
      if (ast.field === null) {
        const blob = fullTextBlob
          ? productSearchBlob(store, product, PRODUCT_FULL_SEARCH_FIELDS)
          : `${product.title} ${product.description} ${product.vendor} ${product.product_type} ${product.tags.join(" ")} ${product.handle}`;
        return matchText(blob, ast.value, prefix);
      }
      switch (ast.field) {
        case "title":
          return matchText(product.title, ast.value, prefix);
        case "handle":
          return product.handle.toLowerCase() === ast.value.toLowerCase();
        case "vendor":
          return matchText(product.vendor, ast.value, prefix);
        case "product_type":
          return matchText(product.product_type, ast.value, prefix);
        case "tag":
          return product.tags.some((t) =>
            prefix ? t.toLowerCase().startsWith(ast.value.toLowerCase()) : t.toLowerCase() === ast.value.toLowerCase(),
          );
        case "tag_not":
          return !product.tags.some((t) =>
            prefix ? t.toLowerCase().startsWith(ast.value.toLowerCase()) : t.toLowerCase() === ast.value.toLowerCase(),
          );
        case "created_at":
          return compareQueryDate(product.created_at_override, ast.op, ast.value, prefix, now);
        case "updated_at":
          return compareQueryDate(product.updated_at_override, ast.op, ast.value, prefix, now);
        case "sku":
          return getProductVariants(store, product.id).some((v) =>
            v.sku ? matchText(v.sku, ast.value, prefix) : false,
          );
        case "available_for_sale": {
          const wanted = ast.value.toLowerCase() === "true";
          return isProductAvailableForSale(store, product.id) === wanted;
        }
        case "variants.price": {
          const shop = getShop(store);
          const variants = getProductVariants(store, product.id);
          if (variants.length === 0) return false;
          const { currency, prices } = resolveVariantPricingSet(variants, locale, shop.currency);
          let targetMinor: number;
          try {
            targetMinor = parseDecimalToMinorUnits(ast.value, currency);
          } catch {
            return false;
          }
          return variants.some((v) => compareNumeric(prices.get(v.id)!.priceMinor, ast.op, targetMinor));
        }
        default:
          return true;
      }
    }
  }
}

export interface ProductQueryOptions {
  /** `search` matches every product field, including variant data; `products` matches the legacy blob. */
  mode?: "products" | "search";
  prefixLastWord?: boolean;
  /** Clock instant shared by every `created_at`/`updated_at` predicate in the request. */
  now?: number;
}

/** Applies a pre-parsed product query so a request parses its query only once. */
export function filterProductsByAst(
  store: Store,
  products: readonly ShopifyProduct[],
  ast: QueryAst | null,
  locale: LocaleContext,
  options: ProductQueryOptions = {},
): ShopifyProduct[] {
  if (!ast) return [...products];
  const now = options.now ?? nowMs(store);
  if (options.prefixLastWord) markLastTermPrefix(ast);
  const fullTextBlob = options.mode === "search";
  return products.filter((product) => evalProductAst(store, product, ast, locale, now, fullTextBlob));
}

export function filterProductsByQuery(
  store: Store,
  products: readonly ShopifyProduct[],
  query: string | null | undefined,
  locale: LocaleContext,
  options: ProductQueryOptions = {},
): ShopifyProduct[] {
  if (!query || !query.trim()) return [...products];
  const allowed = options.mode === "search" ? SEARCH_QUERY_FIELDS : PRODUCT_QUERY_FIELDS;
  return filterProductsByAst(store, products, parseShopifyQuery(query, allowed), locale, options);
}

/**
 * Returns every filter group a single ProductFilter contributes to. A filter may set several
 * fields at once, and each field belongs to its own group so the fields are ANDed together.
 */
function filterGroupKeys(filter: ProductFilterInput): string[] {
  const keys: string[] = [];
  if (filter.available !== undefined && filter.available !== null) keys.push("available");
  if (filter.price) keys.push("price");
  if (filter.productVendor) keys.push("productVendor");
  if (filter.productType) keys.push("productType");
  if (filter.tag) keys.push("tag");
  if (filter.variantOption) keys.push(`variantOption:${filter.variantOption.name.toLowerCase()}`);
  if (filter.category) keys.push("category");
  if (filter.productMetafield) {
    keys.push(`productMetafield:${filter.productMetafield.namespace}.${filter.productMetafield.key}`);
  }
  if (filter.variantMetafield) {
    keys.push(`variantMetafield:${filter.variantMetafield.namespace}.${filter.variantMetafield.key}`);
  }
  if (filter.taxonomyMetafield) {
    keys.push(`taxonomyMetafield:${filter.taxonomyMetafield.namespace}.${filter.taxonomyMetafield.key}`);
  }
  return keys;
}

function resolveProductsPricingSet(
  store: Store,
  products: readonly ShopifyProduct[],
  locale: LocaleContext,
): { currency: string; prices: Map<number, ResolvedVariantPrice> } {
  const shop = getShop(store);
  const allVariants = products.flatMap((p) => getProductVariants(store, p.id));
  return resolveVariantPricingSet(allVariants, locale, shop.currency);
}

/**
 * Which metafields the current request may read. Storefront fields gate metafield reads through
 * `checkStorefrontFieldAccess`, so filter predicates must use the same decision instead of letting
 * search or collection results reveal values the request cannot read directly.
 */
export interface MetafieldFilterAccess {
  product: boolean;
  variant: boolean;
}

const ALLOW_ALL_METAFIELDS: MetafieldFilterAccess = { product: true, variant: true };

/**
 * Compares a metafield filter against the storefront-visible metafield stored on an owner.
 * Only public metafields match, mirroring `metafield(namespace:, key:)`, and the comparison is
 * case-insensitive and trimmed like the other string filters (vendor, type, tag).
 */
function metafieldMatches(
  store: Store,
  ownerGid: string,
  ownerType: string,
  filter: { namespace: string; key: string; value: string },
): boolean {
  const metafield = getStorefrontMetafield(store, ownerGid, ownerType, filter.namespace, filter.key);
  if (!metafield) return false;
  return metafield.value.trim().toLowerCase() === filter.value.trim().toLowerCase();
}

function matchesFilterGroup(
  store: Store,
  product: ShopifyProduct,
  filter: ProductFilterInput,
  groupKey: string,
  pricingSet: { currency: string; prices: Map<number, ResolvedVariantPrice> },
  metafieldAccess: MetafieldFilterAccess,
): boolean {
  switch (groupKey) {
    case "available":
      return isProductAvailableForSale(store, product.id) === filter.available;
    case "price": {
      const variants = getProductVariants(store, product.id);
      if (variants.length === 0) return false;
      const min =
        filter.price!.min !== undefined && filter.price!.min !== null
          ? parseDecimalToMinorUnits(filter.price!.min, pricingSet.currency)
          : null;
      const max =
        filter.price!.max !== undefined && filter.price!.max !== null
          ? parseDecimalToMinorUnits(filter.price!.max, pricingSet.currency)
          : null;
      return variants.some((v) => {
        const resolved = pricingSet.prices.get(v.id);
        if (!resolved) return false;
        const priceMinor = resolved.priceMinor;
        if (min !== null && priceMinor < min) return false;
        if (max !== null && priceMinor > max) return false;
        return true;
      });
    }
    case "productVendor":
      return product.vendor.toLowerCase() === filter.productVendor!.toLowerCase();
    case "productType":
      return product.product_type.toLowerCase() === filter.productType!.toLowerCase();
    case "tag":
      return product.tags.some((t) => t.toLowerCase() === filter.tag!.toLowerCase());
    case "category":
      if (!product.category) return false;
      return (
        product.category.id === filter.category!.id ||
        product.category.ancestors.some((a) => a.id === filter.category!.id)
      );
    default:
      break;
  }

  if (groupKey.startsWith("variantOption:")) {
    const matrix = getProductMatrix(store, product.id);
    const wantName = filter.variantOption!.name.toLowerCase();
    const wantVal = filter.variantOption!.value.toLowerCase();
    return getProductVariants(store, product.id).some((v) =>
      matrix
        .selectedOptionsForVariant(v)
        .some((so) => so.name.toLowerCase() === wantName && so.value.toLowerCase() === wantVal),
    );
  }
  if (groupKey.startsWith("productMetafield:")) {
    if (!metafieldAccess.product) return false;
    const want = filter.productMetafield!;
    return metafieldMatches(store, formatGid("Product", product.id), "PRODUCT", want);
  }
  if (groupKey.startsWith("variantMetafield:")) {
    if (!metafieldAccess.variant) return false;
    const want = filter.variantMetafield!;
    return getProductVariants(store, product.id).some((v) =>
      metafieldMatches(store, formatGid("ProductVariant", v.id), "PRODUCTVARIANT", want),
    );
  }
  if (groupKey.startsWith("taxonomyMetafield:")) {
    if (!metafieldAccess.product) return false;
    // Taxonomy attributes (`shopify.color-pattern`, ...) are standard product metafields, so two
    // products in the same taxonomy category can carry different values.
    const want = filter.taxonomyMetafield!;
    return metafieldMatches(store, formatGid("Product", product.id), "PRODUCT", want);
  }
  return true;
}

/**
 * Applies Shopify ProductFilter semantics: every field set on a filter constrains the results
 * (AND), separate filters of the same type are combined with OR, and different filter types are
 * combined with AND.
 */
export function applyProductFilters(
  store: Store,
  products: readonly ShopifyProduct[],
  filters: readonly ProductFilterInput[] | null | undefined,
  locale: LocaleContext,
  metafieldAccess: MetafieldFilterAccess = ALLOW_ALL_METAFIELDS,
): ShopifyProduct[] {
  if (!filters || filters.length === 0) return [...products];

  const groups = new Map<string, Map<string, ProductFilterInput>>();
  for (const filter of filters) {
    // Identical filters inside one group cannot narrow the result further, so keep one instance.
    const filterKey = JSON.stringify(filter);
    for (const key of filterGroupKeys(filter)) {
      let group = groups.get(key);
      if (!group) {
        group = new Map();
        groups.set(key, group);
      }
      if (!group.has(filterKey)) group.set(filterKey, filter);
    }
  }

  const pricingSet = resolveProductsPricingSet(store, products, locale);

  return products.filter((product) => {
    for (const [key, group] of groups) {
      let matched = false;
      for (const filter of group.values()) {
        if (matchesFilterGroup(store, product, filter, key, pricingSet, metafieldAccess)) {
          matched = true;
          break;
        }
      }
      if (!matched) return false;
    }
    return true;
  });
}

export function computeProductFacets(
  store: Store,
  products: readonly ShopifyProduct[],
  locale: LocaleContext,
): ComputedFilter[] {
  const filters: ComputedFilter[] = [];

  const inStockCount = products.filter((p) => isProductAvailableForSale(store, p.id)).length;
  const outOfStockCount = products.length - inStockCount;
  filters.push({
    id: "filter.v.availability",
    label: "Availability",
    type: "LIST",
    presentation: "TEXT",
    values: [
      {
        id: "filter.v.availability.1",
        label: "In stock",
        count: inStockCount,
        input: JSON.stringify({ available: true }),
      },
      {
        id: "filter.v.availability.0",
        label: "Out of stock",
        count: outOfStockCount,
        input: JSON.stringify({ available: false }),
      },
    ],
  });

  if (products.length > 0) {
    const { currency, prices } = resolveProductsPricingSet(store, products, locale);
    const minorValues = Array.from(prices.values()).map((p) => p.priceMinor);
    if (minorValues.length > 0) {
      const scale = 10 ** currencyMinorDigits(currency);
      const minPrice = Math.min(...minorValues) / scale;
      const maxPrice = Math.max(...minorValues) / scale;
      filters.push({
        id: "filter.v.price",
        label: "Price",
        type: "PRICE_RANGE",
        presentation: "TEXT",
        values: [
          {
            id: "filter.v.price",
            label: "Price",
            count: products.length,
            input: JSON.stringify({ price: { min: minPrice, max: maxPrice } }),
          },
        ],
      });
    }
  }

  const vendorCounts = new Map<string, number>();
  const typeCounts = new Map<string, number>();
  const optionBuckets = new Map<
    string,
    Map<string, { count: number; color: string | null; imageMediaId: number | null }>
  >();

  for (const product of products) {
    if (product.vendor) {
      vendorCounts.set(product.vendor, (vendorCounts.get(product.vendor) ?? 0) + 1);
    }
    if (product.product_type) {
      typeCounts.set(product.product_type, (typeCounts.get(product.product_type) ?? 0) + 1);
    }
    const matrix = getProductMatrix(store, product.id);
    // Facet values come only from option values one of the product's own variants uses. A declared
    // value no variant uses cannot be filtered back to this product, so counting it would offer a
    // facet choice that always returns nothing.
    const usedValueIds = new Set<number>();
    for (const variant of getProductVariants(store, product.id)) {
      for (const id of variant.option_value_ids) usedValueIds.add(id);
    }
    for (const opt of matrix.options) {
      if (opt.name === "Title") continue;
      let valMap = optionBuckets.get(opt.name);
      if (!valMap) {
        valMap = new Map();
        optionBuckets.set(opt.name, valMap);
      }
      const seenForProduct = new Set<string>();
      for (const val of matrix.optionValuesByOptionId.get(opt.id) ?? []) {
        if (!usedValueIds.has(val.id)) continue;
        if (seenForProduct.has(val.name)) continue;
        seenForProduct.add(val.name);
        const prev = valMap.get(val.name);
        valMap.set(val.name, {
          count: (prev?.count ?? 0) + 1,
          color: prev?.color ?? val.swatch?.color ?? null,
          imageMediaId: prev?.imageMediaId ?? val.swatch?.image_media_id ?? null,
        });
      }
    }
  }

  if (vendorCounts.size > 0) {
    filters.push({
      id: "filter.p.vendor",
      label: "Vendor",
      type: "LIST",
      presentation: "TEXT",
      values: Array.from(vendorCounts.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([vendor, count]) => ({
          id: `filter.p.vendor.${vendor.toLowerCase().replace(/\s+/g, "-")}`,
          label: vendor,
          count,
          input: JSON.stringify({ productVendor: vendor }),
        })),
    });
  }

  if (typeCounts.size > 0) {
    filters.push({
      id: "filter.p.product_type",
      label: "Product type",
      type: "LIST",
      presentation: "TEXT",
      values: Array.from(typeCounts.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([type, count]) => ({
          id: `filter.p.product_type.${type.toLowerCase().replace(/\s+/g, "-")}`,
          label: type,
          count,
          input: JSON.stringify({ productType: type }),
        })),
    });
  }

  for (const [optName, valMap] of optionBuckets.entries()) {
    if (valMap.size === 0) continue;
    const slug = optName.toLowerCase().replace(/\s+/g, "-");
    const hasSwatch = Array.from(valMap.values()).some((v) => v.color || v.imageMediaId);
    filters.push({
      id: `filter.v.option.${slug}`,
      label: optName,
      type: "LIST",
      presentation: hasSwatch ? "SWATCH" : "TEXT",
      values: Array.from(valMap.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([valName, info]) => ({
          id: `filter.v.option.${slug}.${valName.toLowerCase().replace(/\s+/g, "-")}`,
          label: valName,
          count: info.count,
          input: JSON.stringify({ variantOption: { name: optName, value: valName } }),
          swatchColor: info.color,
          swatchImageMediaId: info.imageMediaId,
        })),
    });
  }

  return filters;
}

export function preservesIncomingProductOrder(sortKey: string | null | undefined): boolean {
  const key = sortKey ?? "ID";
  return key === "MANUAL" || key === "COLLECTION_DEFAULT" || key === "RELEVANCE";
}

export function sortProducts(
  store: Store,
  products: readonly ShopifyProduct[],
  sortKey: string | null | undefined,
  reverse: boolean | null | undefined,
  locale: LocaleContext,
): ShopifyProduct[] {
  const list = [...products];
  const key = sortKey ?? "ID";

  const priceSet = key === "PRICE" ? resolveProductsPricingSet(store, list, locale) : null;
  const minPriceOf = (p: ShopifyProduct) => {
    if (!priceSet) return 0;
    const variants = getProductVariants(store, p.id);
    if (variants.length === 0) return 0;
    return Math.min(...variants.map((v) => priceSet.prices.get(v.id)?.priceMinor ?? 0));
  };

  if (!preservesIncomingProductOrder(key)) {
    list.sort((a, b) => {
      let cmp = 0;
      switch (key) {
        case "TITLE":
          cmp = a.title.localeCompare(b.title);
          break;
        case "VENDOR":
          cmp = a.vendor.localeCompare(b.vendor);
          break;
        case "PRODUCT_TYPE":
          cmp = a.product_type.localeCompare(b.product_type);
          break;
        case "PRICE":
          cmp = minPriceOf(a) - minPriceOf(b);
          break;
        case "CREATED":
        case "CREATED_AT":
          cmp = compareTimestamps(a.created_at_override, b.created_at_override);
          break;
        case "UPDATED_AT":
          cmp = compareTimestamps(a.updated_at_override, b.updated_at_override);
          break;
        case "BEST_SELLING":
          cmp = a.id - b.id;
          break;
        case "ID":
        default:
          cmp = a.id - b.id;
          break;
      }
      return cmp !== 0 ? cmp : a.id - b.id;
    });
  }

  if (reverse) list.reverse();
  return list;
}

/**
 * Mirrors `sortProducts` as a keyset order so cursors carry each product's sort position. Manual and
 * relevance sorts keep the caller's incoming order, which `manualOrder` can describe with indexes.
 */
export function productKeysetOrder(
  store: Store,
  products: readonly ShopifyProduct[],
  sortKey: string | null | undefined,
  locale: LocaleContext,
  options: { manualOrder?: ReadonlyMap<number, number> } = {},
): KeysetOrderValues<ShopifyProduct> {
  const key = sortKey ?? "ID";
  let minPriceMinor: Map<number, number> | null = null;
  if (key === "PRICE") {
    const { prices } = resolveProductsPricingSet(store, products, locale);
    minPriceMinor = new Map();
    for (const product of products) {
      const variants = getProductVariants(store, product.id);
      let min = Number.POSITIVE_INFINITY;
      for (const variant of variants) {
        min = Math.min(min, prices.get(variant.id)?.priceMinor ?? Number.POSITIVE_INFINITY);
      }
      minPriceMinor.set(product.id, Number.isFinite(min) ? min : 0);
    }
  }

  const valuesOf = (product: ShopifyProduct): OrderTuple => {
    switch (key) {
      case "TITLE":
        return [product.title, product.id];
      case "VENDOR":
        return [product.vendor, product.id];
      case "PRODUCT_TYPE":
        return [product.product_type, product.id];
      case "PRICE":
        return [minPriceMinor?.get(product.id) ?? 0, product.id];
      case "CREATED":
      case "CREATED_AT":
        return [...timestampSortKey(product.created_at_override), product.id];
      case "UPDATED_AT":
        return [...timestampSortKey(product.updated_at_override), product.id];
      case "BEST_SELLING":
      case "MANUAL":
      case "COLLECTION_DEFAULT":
      case "RELEVANCE":
      case "ID":
      default:
        return [options.manualOrder?.get(product.id) ?? product.id, product.id];
    }
  };

  return { valuesOf, compareValues: compareTextOrderTuples };
}

export function getProductRecommendations(
  store: Store,
  target: ShopifyProduct,
  intent: string | null | undefined,
): ShopifyProduct[] {
  const all = getVisibleStorefrontProducts(store).filter((p) => p.id !== target.id);
  const targetColIds = new Set(getCollectionsForProduct(store, target).map((c) => c.id));
  const targetTags = new Set(target.tags.map((t) => t.toLowerCase()));

  const scored = all.map((candidate) => {
    let score = 0;
    const candCols = getCollectionsForProduct(store, candidate);
    for (const col of candCols) {
      if (targetColIds.has(col.id)) score += 3;
    }
    if (candidate.product_type && candidate.product_type === target.product_type) {
      score += intent === "COMPLEMENTARY" ? -1 : 2;
    }
    if (candidate.vendor && candidate.vendor === target.vendor) score += 1;
    for (const tag of candidate.tags) {
      if (targetTags.has(tag.toLowerCase())) score += 1;
    }
    return { candidate, score };
  });

  scored.sort((a, b) => b.score - a.score || a.candidate.id - b.candidate.id);
  return scored.slice(0, 10).map((s) => s.candidate);
}

export type SearchItem =
  | { kind: "Product"; entity: ShopifyProduct }
  | { kind: "Page"; entity: ShopifyPage }
  | { kind: "Article"; entity: ShopifyArticle };

/**
 * Applies the `unavailableProducts` modes. Shopify defaults the argument to `LAST`, so omitting it
 * still demotes sold-out products below available ones. Order is preserved inside each bucket.
 */
function applyUnavailableProductsMode(
  store: Store,
  products: readonly ShopifyProduct[],
  mode: string | null | undefined,
): ShopifyProduct[] {
  switch (mode ?? "LAST") {
    case "HIDE":
      return products.filter((p) => isProductAvailableForSale(store, p.id));
    case "LAST": {
      const available: ShopifyProduct[] = [];
      const unavailable: ShopifyProduct[] = [];
      for (const product of products) {
        (isProductAvailableForSale(store, product.id) ? available : unavailable).push(product);
      }
      return [...available, ...unavailable];
    }
    case "SHOW":
    default:
      // SHOW and any unknown value keep the incoming order.
      return [...products];
  }
}

export function runSearch(
  store: Store,
  args: {
    query: string;
    types?: readonly string[] | null;
    productFilters?: readonly ProductFilterInput[] | null;
    sortKey?: string | null;
    reverse?: boolean | null;
    prefix?: string | null;
    unavailableProducts?: string | null;
  },
  locale: LocaleContext,
  metafieldAccess: MetafieldFilterAccess = ALLOW_ALL_METAFIELDS,
): { items: SearchItem[]; productFilters: ComputedFilter[] } {
  const ss = getShopifyStore(store);
  const wantedTypes = new Set(args.types !== undefined && args.types !== null ? args.types : ["PRODUCT"]);
  const prefixLastWord = args.prefix === "LAST";
  // One AST and one clock instant for the whole request, shared by every matched resource.
  const parsedText = parseTextQuery(args.query, prefixLastWord);
  const now = nowMs(store);
  const items: SearchItem[] = [];
  // Shopify's LAST default places unavailable products after every other matching result, so those
  // are held back and appended after pages and articles.
  const demotedProducts: SearchItem[] = [];
  let facets: ComputedFilter[] = [];

  if (wantedTypes.has("PRODUCT")) {
    let matched = filterProductsByAst(
      store,
      getVisibleStorefrontProducts(store),
      parseShopifyQuery(args.query, SEARCH_QUERY_FIELDS),
      locale,
      { mode: "search", prefixLastWord, now },
    );
    const unavailableMode = args.unavailableProducts ?? "LAST";
    if (unavailableMode === "HIDE") {
      matched = matched.filter((p) => isProductAvailableForSale(store, p.id));
    }
    facets = computeProductFacets(store, matched, locale);
    const filtered = applyProductFilters(store, matched, args.productFilters, locale, metafieldAccess);
    const sorted = sortProducts(store, filtered, args.sortKey ?? "RELEVANCE", args.reverse, locale);
    for (const p of applyUnavailableProductsMode(store, sorted, unavailableMode)) {
      if (unavailableMode === "LAST" && !isProductAvailableForSale(store, p.id)) {
        demotedProducts.push({ kind: "Product", entity: p });
      } else {
        items.push({ kind: "Product", entity: p });
      }
    }
  }

  if (wantedTypes.has("PAGE")) {
    const pages = ss.pages
      .all()
      .filter((p) => matchesTextQuery(`${p.title} ${p.body}`, parsedText))
      .sort((a, b) => a.id - b.id);
    for (const p of pages) items.push({ kind: "Page", entity: p });
  }

  if (wantedTypes.has("ARTICLE")) {
    const articles = getVisibleStorefrontArticles(store)
      .filter((a) => matchesTextQuery(`${a.title} ${a.content} ${a.tags.join(" ")}`, parsedText))
      .sort((a, b) => a.id - b.id);
    for (const a of articles) items.push({ kind: "Article", entity: a });
  }

  items.push(...demotedProducts);

  return { items, productFilters: facets };
}

type PredictiveQuerySuggestion = { text: string; styledText: string };

type PredictiveBucket = ShopifyProduct | ShopifyCollection | ShopifyPage | ShopifyArticle | PredictiveQuerySuggestion;

/**
 * Splits the predictive result budget across resource types. `EACH` gives every type its own
 * `limit`; `ALL` shares a single budget, handing out one slot per type in turn so a small limit
 * never returns several times the requested count.
 */
function allocatePredictiveResults(
  buckets: readonly [
    readonly ShopifyProduct[],
    readonly ShopifyCollection[],
    readonly ShopifyPage[],
    readonly ShopifyArticle[],
    readonly PredictiveQuerySuggestion[],
  ],
  limit: number,
  scope: string | null | undefined,
): [ShopifyProduct[], ShopifyCollection[], ShopifyPage[], ShopifyArticle[], PredictiveQuerySuggestion[]] {
  if (scope === "EACH") {
    return [
      buckets[0].slice(0, limit),
      buckets[1].slice(0, limit),
      buckets[2].slice(0, limit),
      buckets[3].slice(0, limit),
      buckets[4].slice(0, limit),
    ];
  }
  const allocated: Array<PredictiveBucket[]> = [[], [], [], [], []];
  let remaining = limit;
  for (let index = 0; remaining > 0; index++) {
    let progressed = false;
    for (let bucketIndex = 0; bucketIndex < buckets.length && remaining > 0; bucketIndex++) {
      const bucket = buckets[bucketIndex] as readonly PredictiveBucket[];
      if (index >= bucket.length) continue;
      allocated[bucketIndex]!.push(bucket[index]!);
      remaining--;
      progressed = true;
    }
    if (!progressed) break;
  }
  return allocated as [
    ShopifyProduct[],
    ShopifyCollection[],
    ShopifyPage[],
    ShopifyArticle[],
    PredictiveQuerySuggestion[],
  ];
}

export function runPredictiveSearch(
  store: Store,
  args: {
    query: string;
    limit?: number | null;
    limitScope?: string | null;
    types?: readonly string[] | null;
    searchableFields?: readonly string[] | null;
    unavailableProducts?: string | null;
  },
  locale: LocaleContext,
): {
  products: ShopifyProduct[];
  collections: ShopifyCollection[];
  pages: ShopifyPage[];
  articles: ShopifyArticle[];
  queries: Array<{ text: string; styledText: string }>;
} {
  const ss = getShopifyStore(store);
  const limit = Math.min(Math.max(args.limit ?? 10, 0), 10);
  const types = new Set(
    args.types !== undefined && args.types !== null
      ? args.types
      : ["PRODUCT", "COLLECTION", "PAGE", "ARTICLE", "QUERY"],
  );
  const qLower = args.query.trim().toLowerCase();
  // One AST and one clock instant for the whole request.
  const parsedText = parseTextQuery(args.query, true);
  const now = nowMs(store);
  // An explicit empty list behaves like an omitted one so predictive search never goes blank.
  // Products ignore `searchableFields`; the other resources default to title-only matching.
  const requestedFields = args.searchableFields && args.searchableFields.length > 0 ? args.searchableFields : null;
  const collectionFields = requestedFields ?? DEFAULT_COLLECTION_SEARCH_FIELDS;
  const pageFields = requestedFields ?? DEFAULT_PAGE_SEARCH_FIELDS;
  const articleFields = requestedFields ?? DEFAULT_ARTICLE_SEARCH_FIELDS;

  const needProducts = types.has("PRODUCT") || (types.has("QUERY") && Boolean(qLower));
  const matchedProducts = needProducts
    ? filterProductsByAst(
        store,
        getVisibleStorefrontProducts(store),
        parseShopifyQuery(args.query, SEARCH_QUERY_FIELDS),
        locale,
        { mode: "search", prefixLastWord: true, now },
      )
    : [];

  // Match search() semantics, including the LAST default: omitting unavailableProducts demotes
  // sold-out products while HIDE drops them. Both run before the limit so the result set stays full.
  const productResults = applyUnavailableProductsMode(store, matchedProducts, args.unavailableProducts);

  const collectionHits = types.has("COLLECTION")
    ? getVisibleStorefrontCollections(store).filter((collection) =>
        matchesTextQuery(collectionSearchBlob(collection, collectionFields), parsedText),
      )
    : [];

  const pageHits = types.has("PAGE")
    ? ss.pages.all().filter((page) => matchesTextQuery(pageSearchBlob(page, pageFields), parsedText))
    : [];

  const articleHits = types.has("ARTICLE")
    ? getVisibleStorefrontArticles(store).filter((article) =>
        matchesTextQuery(articleSearchBlob(article, articleFields), parsedText),
      )
    : [];

  // `unavailableProducts` controls product results only, so query suggestions keep using the full
  // match set and are not reordered or dropped based on inventory. The four-suggestion ceiling is
  // applied before allocation so `limitScope` also covers them.
  const queryHits =
    types.has("QUERY") && qLower
      ? matchedProducts.slice(0, 4).map((p) => ({
          text: p.title.toLowerCase(),
          styledText: p.title.toLowerCase(),
        }))
      : [];

  const [products, collections, pages, articles, queries] = allocatePredictiveResults(
    [types.has("PRODUCT") ? productResults : [], collectionHits, pageHits, articleHits, queryHits],
    limit,
    args.limitScope ?? "ALL",
  );

  return { products, collections, pages, articles, queries };
}
