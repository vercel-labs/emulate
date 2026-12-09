import type { Store } from "@emulators/core";
import { GraphQLError } from "graphql";
import { checkStorefrontFieldAccess } from "../../auth/storefront.js";
import { compareTimestamps, timestampSortKey } from "../../domain/clock.js";
import { formatGid } from "../../domain/ids.js";
import { compareTextOrderTuples, type KeysetOrderValues, type OrderTuple } from "../../domain/pagination.js";
import type { ComputedFilter, MetafieldFilterAccess } from "../../domain/search.js";
import { getRuntimeSettings, getShopifyStore } from "../../store/collections.js";
import type { ShopifyArticle, ShopifyMedia, ShopifyMetafield } from "../../store/entities.js";
import { chargeWork, type FieldResolverMap } from "../../graphql/attach-resolvers.js";
import { MAX_LIST_ARGUMENT_LENGTH } from "../../graphql/list-limits.js";
import { tagMedia, type StorefrontContext } from "../context.js";
import { requestMetafieldDefs, requestMetafields } from "../request-cache.js";

/**
 * Metafield filters read the same metafields the Product and ProductVariant fields expose, so they
 * reuse that field-level access decision instead of letting search/collection results bypass a
 * tokenless `strict_tokens` restriction.
 */
export function metafieldFilterAccess(ctx: StorefrontContext): MetafieldFilterAccess {
  return {
    product: checkStorefrontFieldAccess(ctx.auth, ctx.store, "Product.metafields") === null,
    variant: checkStorefrontFieldAccess(ctx.auth, ctx.store, "ProductVariant.metafields") === null,
  };
}

/**
 * Resolves one metafield through the per-request maps. The document complexity check runs first,
 * so the list-length guard only backstops callers that bypass the transport.
 */
export function resolveMetafield(
  ctx: StorefrontContext,
  ownerGid: string,
  ownerType: string,
  namespace: string | null | undefined,
  key: string,
): ShopifyMetafield | null {
  const nk = `${namespace ?? "custom"}.${key}`;
  const def = requestMetafieldDefs(ctx, ownerType).get(nk);
  if (def && def.storefront_access !== "PUBLIC_READ") return null;
  return requestMetafields(ctx, ownerGid).get(nk) ?? null;
}

export function resolveMetafieldList(
  ctx: StorefrontContext,
  ownerGid: string,
  ownerType: string,
  identifiers: readonly { namespace?: string | null; key: string }[],
): Array<ShopifyMetafield | null> {
  if (identifiers.length === 0) return [];
  if (identifiers.length > MAX_LIST_ARGUMENT_LENGTH) {
    throw new GraphQLError(
      `The input array size of ${identifiers.length} is greater than the maximum allowed of ${MAX_LIST_ARGUMENT_LENGTH}.`,
      { extensions: { code: "MAX_COMPLEXITY_EXCEEDED" } },
    );
  }
  chargeWork(ctx, identifiers.length);

  const defs = requestMetafieldDefs(ctx, ownerType);
  const metafields = requestMetafields(ctx, ownerGid);
  return identifiers.map((ident) => {
    const nk = `${ident.namespace ?? "custom"}.${ident.key}`;
    const def = defs.get(nk);
    if (def && def.storefront_access !== "PUBLIC_READ") return null;
    return metafields.get(nk) ?? null;
  });
}

export function resolveStoreUrl(baseUrl: string, pathOrUrl: string): string {
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const cleanPath = pathOrUrl.startsWith("/") ? pathOrUrl : `/${pathOrUrl}`;
  return `${cleanBase}${cleanPath}`;
}

export function resolveAssetUrl(ctx: StorefrontContext, pathOrUrl: string): string {
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  const settings = getRuntimeSettings(ctx.store);
  const base = (settings.imageBaseUrl ?? ctx.baseUrl).replace(/\/+$/, "");
  const cleanPath = pathOrUrl.startsWith("/") ? pathOrUrl : `/${pathOrUrl}`;
  return `${base}${cleanPath}`;
}

export type ArticleSortKey = "PUBLISHED_AT" | "UPDATED_AT" | "TITLE" | "AUTHOR" | "BLOG_TITLE" | "ID";

export function articleSortKeyOf(sortKey: string | null | undefined): ArticleSortKey {
  if (
    sortKey === "PUBLISHED_AT" ||
    sortKey === "UPDATED_AT" ||
    sortKey === "TITLE" ||
    sortKey === "AUTHOR" ||
    sortKey === "BLOG_TITLE"
  ) {
    return sortKey;
  }
  return "ID";
}

/** JSON-safe timestamp position: `[0, epochMs, id]` for valid values, `[1, 0, id]` for invalid ones. */
export function timestampOrderTuple(iso: string | null | undefined, id: number): OrderTuple {
  return [...timestampSortKey(iso), id];
}

/**
 * Lowercased author name, so `AUTHOR` sorts case-insensitively and the keyset cursor carries the
 * same value the comparator used.
 */
function authorSortName(article: ShopifyArticle): string {
  return article.author_name.toLowerCase();
}

function blogTitleReader(store: Store): (article: ShopifyArticle) => string {
  const blogs = getShopifyStore(store).blogs;
  const cache = new Map<number, string>();
  return (article) => {
    let title = cache.get(article.blog_id);
    if (title === undefined) {
      title = blogs.get(article.blog_id)?.title ?? "";
      cache.set(article.blog_id, title);
    }
    return title;
  };
}

export function sortArticles(
  store: Store,
  articles: readonly ShopifyArticle[],
  sortKey: string | null | undefined,
): ShopifyArticle[] {
  const key = articleSortKeyOf(sortKey);
  const list = [...articles];
  const blogTitle = blogTitleReader(store);
  list.sort((a, b) => {
    if (key === "PUBLISHED_AT") return compareTimestamps(a.published_at, b.published_at) || a.id - b.id;
    if (key === "UPDATED_AT") return compareTimestamps(a.updated_at, b.updated_at) || a.id - b.id;
    if (key === "TITLE") return a.title.localeCompare(b.title) || a.id - b.id;
    if (key === "AUTHOR") return authorSortName(a).localeCompare(authorSortName(b)) || a.id - b.id;
    if (key === "BLOG_TITLE") return blogTitle(a).localeCompare(blogTitle(b)) || a.id - b.id;
    return a.id - b.id;
  });
  return list;
}

export function articleKeysetOrder(
  store: Store,
  sortKey: string | null | undefined,
): KeysetOrderValues<ShopifyArticle> {
  const key = articleSortKeyOf(sortKey);
  const blogTitle = blogTitleReader(store);
  return {
    valuesOf: (article): OrderTuple => {
      if (key === "PUBLISHED_AT") return timestampOrderTuple(article.published_at, article.id);
      if (key === "UPDATED_AT") return timestampOrderTuple(article.updated_at, article.id);
      if (key === "TITLE") return [article.title, article.id];
      if (key === "AUTHOR") return [authorSortName(article), article.id];
      if (key === "BLOG_TITLE") return [blogTitle(article), article.id];
      return [article.id, article.id];
    },
    compareValues: compareTextOrderTuples,
  };
}

export interface ImageRecord {
  id: string;
  rawUrl: string;
  altText: string | null;
  width: number;
  height: number;
}

export function mediaToImageRecord(media: ShopifyMedia): ImageRecord {
  return {
    id: formatGid("ImageSource", media.id),
    rawUrl: media.preview_url ?? media.url,
    altText: media.alt,
    width: media.width,
    height: media.height,
  };
}

export function formatFilter(ctx: StorefrontContext, filter: ComputedFilter) {
  const ss = getShopifyStore(ctx.store);
  return {
    id: filter.id,
    label: filter.label,
    type: filter.type,
    presentation: filter.presentation,
    values: filter.values.map((v) => {
      const swatchMedia = v.swatchImageMediaId ? ss.media.get(v.swatchImageMediaId) : undefined;
      return {
        id: v.id,
        label: v.label,
        count: v.count,
        input: v.input,
        image: swatchMedia ? tagMedia(swatchMedia) : null,
        swatch:
          v.swatchColor || swatchMedia
            ? {
                color: v.swatchColor ?? null,
                image: swatchMedia ? tagMedia(swatchMedia) : null,
              }
            : null,
      };
    }),
  };
}

function appendTransformParams(url: string, transform?: Record<string, unknown> | null): string {
  if (!transform) return url;
  const params = new URLSearchParams();
  if (typeof transform.maxWidth === "number") params.set("width", String(transform.maxWidth));
  if (typeof transform.maxHeight === "number") params.set("height", String(transform.maxHeight));
  if (typeof transform.crop === "string") params.set("crop", transform.crop.toLowerCase());
  const qs = params.toString();
  if (!qs) return url;
  return `${url}${url.includes("?") ? "&" : "?"}${qs}`;
}

export const sharedResolvers: FieldResolverMap<StorefrontContext> = {
  Image: {
    id: (img: ImageRecord) => img.id,
    altText: (img: ImageRecord) => img.altText,
    width: (img: ImageRecord) => img.width,
    height: (img: ImageRecord) => img.height,
    thumbhash: () => null,
    url: (img: ImageRecord, args: { transform?: Record<string, unknown> | null }, ctx) =>
      appendTransformParams(resolveAssetUrl(ctx, img.rawUrl), args.transform),
    originalSrc: (img: ImageRecord, _args, ctx) => resolveAssetUrl(ctx, img.rawUrl),
    src: (img: ImageRecord, _args, ctx) => resolveAssetUrl(ctx, img.rawUrl),
    transformedSrc: (
      img: ImageRecord,
      args: { maxWidth?: number | null; maxHeight?: number | null; crop?: string | null },
      ctx,
    ) => appendTransformParams(resolveAssetUrl(ctx, img.rawUrl), args),
  },

  MediaImage: {
    id: (node: { entity: ShopifyMedia }) => formatGid("MediaImage", node.entity.id),
    alt: (node: { entity: ShopifyMedia }) => node.entity.alt,
    mediaContentType: () => "IMAGE",
    image: (node: { entity: ShopifyMedia }) => mediaToImageRecord(node.entity),
    previewImage: (node: { entity: ShopifyMedia }) => mediaToImageRecord(node.entity),
    presentation: () => null,
  },

  Video: {
    id: (node: { entity: ShopifyMedia }) => formatGid("Video", node.entity.id),
    alt: (node: { entity: ShopifyMedia }) => node.entity.alt,
    mediaContentType: () => "VIDEO",
    previewImage: (node: { entity: ShopifyMedia }) => mediaToImageRecord(node.entity),
    sources: (node: { entity: ShopifyMedia }, _args, ctx) =>
      node.entity.sources.map((s) => ({
        url: resolveAssetUrl(ctx, s.url),
        mimeType: s.mime_type,
        format: s.format,
        width: s.width,
        height: s.height,
      })),
    presentation: () => null,
  },

  ExternalVideo: {
    id: (node: { entity: ShopifyMedia }) => formatGid("ExternalVideo", node.entity.id),
    alt: (node: { entity: ShopifyMedia }) => node.entity.alt,
    mediaContentType: () => "EXTERNAL_VIDEO",
    previewImage: (node: { entity: ShopifyMedia }) => mediaToImageRecord(node.entity),
    embedUrl: (node: { entity: ShopifyMedia }, _args, ctx) => resolveAssetUrl(ctx, node.entity.url),
    embeddedUrl: (node: { entity: ShopifyMedia }, _args, ctx) => resolveAssetUrl(ctx, node.entity.url),
    originUrl: (node: { entity: ShopifyMedia }, _args, ctx) => resolveAssetUrl(ctx, node.entity.url),
    host: (node: { entity: ShopifyMedia }) => (/vimeo/i.test(node.entity.url) ? "VIMEO" : "YOUTUBE"),
    presentation: () => null,
  },

  Model3d: {
    id: (node: { entity: ShopifyMedia }) => formatGid("Model3d", node.entity.id),
    alt: (node: { entity: ShopifyMedia }) => node.entity.alt,
    mediaContentType: () => "MODEL_3D",
    previewImage: (node: { entity: ShopifyMedia }) => mediaToImageRecord(node.entity),
    sources: (node: { entity: ShopifyMedia }, _args, ctx) =>
      node.entity.sources.map((s) => ({
        url: resolveAssetUrl(ctx, s.url),
        mimeType: s.mime_type,
        format: s.format,
        filesize: 0,
      })),
    presentation: () => null,
  },

  Metafield: {
    id: (node: { entity: ShopifyMetafield }) => formatGid("Metafield", node.entity.id),
    namespace: (node: { entity: ShopifyMetafield }) => node.entity.namespace,
    key: (node: { entity: ShopifyMetafield }) => node.entity.key,
    value: (node: { entity: ShopifyMetafield }) => node.entity.value,
    type: (node: { entity: ShopifyMetafield }) => node.entity.type,
    description: (node: { entity: ShopifyMetafield }) => node.entity.description,
    list: (node: { entity: ShopifyMetafield }) => node.entity.type.startsWith("list."),
    createdAt: (node: { entity: ShopifyMetafield }) => node.entity.created_at,
    updatedAt: (node: { entity: ShopifyMetafield }) => node.entity.updated_at,
    reference: () => null,
    references: () => ({
      edges: [],
      nodes: [],
      pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
    }),
  },
};
