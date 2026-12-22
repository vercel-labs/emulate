import { GraphQLError } from "graphql";
import { checkStorefrontResourceAccess } from "../../auth/storefront.js";
import { getCartByGid } from "../../domain/cart.js";
import {
  getVisibleStorefrontCollections,
  getVisibleStorefrontProducts,
  isCollectionVisibleOnStorefront,
  isProductAvailableForSale,
  isProductVisibleOnStorefront,
} from "../../domain/catalog.js";
import { compareTimestamps, timestampSortKey } from "../../domain/clock.js";
import {
  getStorefrontMetaobjects,
  getVisibleStorefrontArticles,
  isArticleVisibleOnStorefront,
} from "../../domain/content.js";
import { parseGid } from "../../domain/ids.js";
import {
  compareTextOrderTuples,
  paginateKeyset,
  type ConnectionArgs,
  type KeysetOrderValues,
  type OrderTuple,
} from "../../domain/pagination.js";
import {
  computeProductFacets,
  filterProductsByQuery,
  getProductRecommendations,
  preservesIncomingProductOrder,
  productKeysetOrder,
  runPredictiveSearch,
  runSearch,
  sortProducts,
  type ProductFilterInput,
} from "../../domain/search.js";
import { getShop } from "../../domain/shop.js";
import { chargeWork, type FieldResolverMap } from "../../graphql/attach-resolvers.js";
import { getShopifyStore } from "../../store/collections.js";
import type { ShopifyMedia } from "../../store/entities.js";
import {
  tagArticle,
  tagBlog,
  tagCart,
  tagCollection,
  tagMedia,
  tagMenu,
  tagMetaobject,
  tagOption,
  tagOptionValue,
  tagPage,
  tagProduct,
  tagVariant,
  type StorefrontContext,
} from "../context.js";
import { articleKeysetOrder, formatFilter, metafieldFilterAccess, sortArticles } from "./shared.js";

type MediaOwnerType = "Product" | "Article" | "Collection";

interface MediaOwner {
  type: MediaOwnerType;
  id: number;
}

/**
 * Builds a keyset order for connections whose sort key is a field rather than the node id, so a
 * cursor keeps pointing at the same sort position when its item leaves the result set.
 */
function fieldKeysetOrder<T>(
  valuesOf: (item: T) => readonly (string | number)[],
  idOf: (item: T) => number,
): KeysetOrderValues<T> {
  return {
    valuesOf: (item) => [...valuesOf(item), idOf(item)],
    compareValues: compareTextOrderTuples,
  };
}

// Owner lookups are shared across every media id in a request, so a 250-id `nodes` call pays a
// single scan per collection instead of one scan per id.
const mediaOwnerIndexCache = new WeakMap<StorefrontContext, Map<number, MediaOwner[]>>();

function getMediaOwnerIndex(ctx: StorefrontContext): Map<number, MediaOwner[]> {
  const cached = mediaOwnerIndexCache.get(ctx);
  if (cached) return cached;

  const ss = getShopifyStore(ctx.store);
  const index = new Map<number, MediaOwner[]>();
  const addOwner = (mediaId: number | null | undefined, owner: MediaOwner) => {
    if (mediaId === null || mediaId === undefined) return;
    const owners = index.get(mediaId);
    if (owners) {
      owners.push(owner);
    } else {
      index.set(mediaId, [owner]);
    }
  };

  const mediaRows = ss.media.all();
  const optionValueRows = ss.productOptionValues.all();
  const articleRows = ss.articles.all();
  const collectionRows = ss.collections.all();

  chargeWork(ctx, mediaRows.length + optionValueRows.length + articleRows.length + collectionRows.length);

  for (const media of mediaRows) {
    if (media.product_id !== null) addOwner(media.id, { type: "Product", id: media.product_id });
  }
  for (const optionValue of optionValueRows) {
    addOwner(optionValue.swatch?.image_media_id, { type: "Product", id: optionValue.product_id });
  }
  for (const article of articleRows) {
    addOwner(article.image_media_id, { type: "Article", id: article.id });
  }
  for (const collection of collectionRows) {
    addOwner(collection.image_media_id, { type: "Collection", id: collection.id });
  }

  mediaOwnerIndexCache.set(ctx, index);
  return index;
}

function isMediaOwnerVisible(ctx: StorefrontContext, owner: MediaOwner): boolean {
  const ss = getShopifyStore(ctx.store);
  switch (owner.type) {
    case "Product": {
      const product = ss.products.get(owner.id);
      return product !== undefined && isProductVisibleOnStorefront(ctx.store, product);
    }
    case "Article": {
      const article = ss.articles.get(owner.id);
      return article !== undefined && isArticleVisibleOnStorefront(ctx.store, article);
    }
    case "Collection": {
      const collection = ss.collections.get(owner.id);
      return collection !== undefined && isCollectionVisibleOnStorefront(ctx.store, collection);
    }
    default:
      return false;
  }
}

/**
 * Media resolves only while at least one of its owners is visible on the Storefront API and
 * authorized for the current request. Media without a recognized owner stays hidden.
 */
function resolveMediaNode(ctx: StorefrontContext, media: ShopifyMedia): unknown {
  const owners = getMediaOwnerIndex(ctx).get(media.id) ?? [];
  const visibleOwners = owners.filter((owner) => isMediaOwnerVisible(ctx, owner));
  if (visibleOwners.length === 0) return null;

  let denial: string | null = null;
  for (const owner of visibleOwners) {
    const ownerDenied = checkStorefrontResourceAccess(ctx.auth, ctx.store, owner.type);
    if (!ownerDenied) return tagMedia(media);
    denial ??= ownerDenied;
  }
  throw new GraphQLError(denial ?? "Access denied.", { extensions: { code: "ACCESS_DENIED" } });
}

function lookupNodeByGid(ctx: StorefrontContext, gid: string): unknown {
  const parsed = parseGid(gid);
  if (!parsed) {
    throw new GraphQLError(`Invalid global id '${gid}'`, {
      extensions: { code: "INVALID_GLOBAL_ID" },
    });
  }

  const denied = checkStorefrontResourceAccess(ctx.auth, ctx.store, parsed.type);
  if (denied) {
    throw new GraphQLError(denied, { extensions: { code: "ACCESS_DENIED" } });
  }

  const ss = getShopifyStore(ctx.store);

  switch (parsed.type) {
    case "Cart": {
      const cart = getCartByGid(ctx.store, gid);
      return cart ? tagCart(cart) : null;
    }
    case "Product": {
      if (parsed.numericId === null) return null;
      const product = ss.products.get(parsed.numericId);
      return product && isProductVisibleOnStorefront(ctx.store, product) ? tagProduct(product) : null;
    }
    case "ProductVariant": {
      if (parsed.numericId === null) return null;
      const variant = ss.variants.get(parsed.numericId);
      if (!variant) return null;
      const product = ss.products.get(variant.product_id);
      return product && isProductVisibleOnStorefront(ctx.store, product) ? tagVariant(variant) : null;
    }
    case "ProductOption": {
      if (parsed.numericId === null) return null;
      const opt = ss.productOptions.get(parsed.numericId);
      if (!opt) return null;
      const product = ss.products.get(opt.product_id);
      return product && isProductVisibleOnStorefront(ctx.store, product) ? tagOption(opt) : null;
    }
    case "ProductOptionValue": {
      if (parsed.numericId === null) return null;
      const val = ss.productOptionValues.get(parsed.numericId);
      if (!val) return null;
      const product = ss.products.get(val.product_id);
      return product && isProductVisibleOnStorefront(ctx.store, product) ? tagOptionValue(val) : null;
    }
    case "Collection": {
      if (parsed.numericId === null) return null;
      const col = ss.collections.get(parsed.numericId);
      return col && isCollectionVisibleOnStorefront(ctx.store, col) ? tagCollection(col) : null;
    }
    case "MediaImage":
    case "Video":
    case "ExternalVideo":
    case "Model3d": {
      if (parsed.numericId === null) return null;
      const media = ss.media.get(parsed.numericId);
      if (!media) return null;
      return resolveMediaNode(ctx, media);
    }
    case "Page": {
      if (parsed.numericId === null) return null;
      const page = ss.pages.get(parsed.numericId);
      return page ? tagPage(page) : null;
    }
    case "Blog": {
      if (parsed.numericId === null) return null;
      const blog = ss.blogs.get(parsed.numericId);
      return blog ? tagBlog(blog) : null;
    }
    case "Article": {
      if (parsed.numericId === null) return null;
      const article = ss.articles.get(parsed.numericId);
      return article && isArticleVisibleOnStorefront(ctx.store, article) ? tagArticle(article) : null;
    }
    case "Menu": {
      if (parsed.numericId === null) return null;
      const menu = ss.menus.get(parsed.numericId);
      return menu ? tagMenu(menu) : null;
    }
    case "Metaobject": {
      if (parsed.numericId === null) return null;
      const mo = ss.metaobjects.get(parsed.numericId);
      if (!mo) return null;
      const def = ss.metaobjectDefinitions.findOneBy("type", mo.type);
      if (def && def.storefront_access !== "PUBLIC_READ") return null;
      return tagMetaobject(mo);
    }
    case "Shop": {
      const shop = getShop(ctx.store);
      return parsed.numericId === shop.id ? { __kind: "Shop" as const, entity: shop } : null;
    }
    default:
      return null;
  }
}

export const queryResolvers: FieldResolverMap<StorefrontContext> = {
  QueryRoot: {
    shop: (_src, _args, ctx) => ({ __kind: "Shop" as const, entity: getShop(ctx.store) }),

    localization: () => ({ __kind: "Localization" as const }),

    paymentSettings: (_src, _args, ctx) => {
      const shop = getShop(ctx.store);
      return {
        acceptedCardBrands: ["VISA", "MASTERCARD", "AMERICAN_EXPRESS"],
        cardVaultUrl: "https://elb.deposit.shopifycs.com/sessions",
        countryCode: shop.ships_to_countries[0] ?? "US",
        currencyCode: shop.currency,
        enabledPresentmentCurrencies: [shop.currency],
        shopifyPaymentsAccountId: null,
        supportedDigitalWallets: ["APPLE_PAY", "GOOGLE_PAY"],
      };
    },

    publicApiVersions: () => [
      { handle: "2026-01", displayName: "2026-01", supported: true },
      { handle: "2026-04", displayName: "2026-04", supported: true },
      { handle: "2026-07", displayName: "2026-07", supported: true },
      { handle: "2026-10", displayName: "2026-10", supported: true },
      { handle: "unstable", displayName: "Unstable", supported: true },
    ],

    node: (_src, args: { id: string }, ctx) => lookupNodeByGid(ctx, args.id),

    nodes: (_src, args: { ids: string[] }, ctx) => {
      if (args.ids.length > 250) {
        throw new GraphQLError(`Requesting ${args.ids.length} nodes exceeds the maximum allowed limit of 250.`, {
          extensions: { code: "MAX_COMPLEXITY_EXCEEDED" },
        });
      }
      chargeWork(ctx, args.ids.length);
      return args.ids.map((id) => lookupNodeByGid(ctx, id));
    },

    product: (_src, args: { handle?: string | null; id?: string | null }, ctx) => {
      const ss = getShopifyStore(ctx.store);
      let product = undefined;
      if (args.handle) {
        product = ss.products.findOneBy("handle", args.handle);
      } else if (args.id) {
        const parsed = parseGid(args.id);
        if (!parsed) {
          throw new GraphQLError(`Invalid global id '${args.id}'`, {
            extensions: { code: "INVALID_GLOBAL_ID" },
          });
        }
        if (parsed.type === "Product" && parsed.numericId !== null) {
          product = ss.products.get(parsed.numericId);
        }
      }
      if (!product || !isProductVisibleOnStorefront(ctx.store, product)) return null;
      return tagProduct(product);
    },

    productByHandle: (_src, args: { handle: string }, ctx) => {
      const product = getShopifyStore(ctx.store).products.findOneBy("handle", args.handle);
      if (!product || !isProductVisibleOnStorefront(ctx.store, product)) return null;
      return tagProduct(product);
    },

    products: (
      _src,
      args: ConnectionArgs & {
        query?: string | null;
        sortKey?: string | null;
        reverse?: boolean | null;
      },
      ctx,
    ) => {
      const visible = getVisibleStorefrontProducts(ctx.store);
      chargeWork(ctx, visible.length);
      const queried = filterProductsByQuery(ctx.store, visible, args.query, ctx.locale, { mode: "products" });
      if (preservesIncomingProductOrder(args.sortKey)) {
        queried.sort((a, b) => a.id - b.id);
      }
      const facets = computeProductFacets(ctx.store, queried, ctx.locale);
      const sorted = sortProducts(ctx.store, queried, args.sortKey, args.reverse, ctx.locale);
      const order = productKeysetOrder(ctx.store, sorted, args.sortKey, ctx.locale);
      const connection = paginateKeyset(sorted.map(tagProduct), args, (p) => String(p.entity.id), {
        order: {
          valuesOf: (p) => order.valuesOf(p.entity),
          compareValues: order.compareValues,
          direction: args.reverse ? "desc" : "asc",
        },
      });
      return {
        ...connection,
        filters: facets.map((f) => formatFilter(ctx, f)),
      };
    },

    productRecommendations: (
      _src,
      args: { productId?: string | null; productHandle?: string | null; intent?: string | null },
      ctx,
    ) => {
      const ss = getShopifyStore(ctx.store);
      let target = undefined;
      if (args.productHandle) {
        target = ss.products.findOneBy("handle", args.productHandle);
      } else if (args.productId) {
        const parsed = parseGid(args.productId);
        if (parsed && parsed.type === "Product" && parsed.numericId !== null) {
          target = ss.products.get(parsed.numericId);
        }
      }
      if (!target || !isProductVisibleOnStorefront(ctx.store, target)) return [];
      chargeWork(ctx, getVisibleStorefrontProducts(ctx.store).length);
      return getProductRecommendations(ctx.store, target, args.intent).map(tagProduct);
    },

    productTags: (_src, args: { first: number }, ctx) => {
      const visibleProducts = getVisibleStorefrontProducts(ctx.store);
      chargeWork(ctx, visibleProducts.length);
      const tags = Array.from(new Set(visibleProducts.flatMap((p) => p.tags))).sort((a, b) => a.localeCompare(b));
      return paginateKeyset(tags, { first: args.first }, (tag) => tag, {
        order: { valuesOf: (tag) => [tag], compareValues: compareTextOrderTuples, direction: "asc" },
      });
    },

    productTypes: (_src, args: { first: number }, ctx) => {
      const visibleProducts = getVisibleStorefrontProducts(ctx.store);
      chargeWork(ctx, visibleProducts.length);
      const types = Array.from(new Set(visibleProducts.map((p) => p.product_type).filter(Boolean))).sort((a, b) =>
        a.localeCompare(b),
      );
      return paginateKeyset(types, { first: args.first }, (t) => t, {
        order: { valuesOf: (type) => [type], compareValues: compareTextOrderTuples, direction: "asc" },
      });
    },

    collection: (_src, args: { handle?: string | null; id?: string | null }, ctx) => {
      const ss = getShopifyStore(ctx.store);
      let col = undefined;
      if (args.handle) {
        col = ss.collections.findOneBy("handle", args.handle);
      } else if (args.id) {
        const parsed = parseGid(args.id);
        if (!parsed) {
          throw new GraphQLError(`Invalid global id '${args.id}'`, {
            extensions: { code: "INVALID_GLOBAL_ID" },
          });
        }
        if (parsed.type === "Collection" && parsed.numericId !== null) {
          col = ss.collections.get(parsed.numericId);
        }
      }
      if (!col || !isCollectionVisibleOnStorefront(ctx.store, col)) return null;
      return tagCollection(col);
    },

    collectionByHandle: (_src, args: { handle: string }, ctx) => {
      const col = getShopifyStore(ctx.store).collections.findOneBy("handle", args.handle);
      if (!col || !isCollectionVisibleOnStorefront(ctx.store, col)) return null;
      return tagCollection(col);
    },

    collections: (
      _src,
      args: ConnectionArgs & {
        query?: string | null;
        sortKey?: string | null;
        reverse?: boolean | null;
      },
      ctx,
    ) => {
      let cols = getVisibleStorefrontCollections(ctx.store);
      chargeWork(ctx, cols.length);
      if (args.query?.trim()) {
        const q = args.query.trim().toLowerCase();
        cols = cols.filter(
          (c) =>
            c.title.toLowerCase().includes(q) ||
            c.handle.toLowerCase().includes(q) ||
            c.description.toLowerCase().includes(q),
        );
      }
      const sortKey = args.sortKey === "TITLE" || args.sortKey === "UPDATED_AT" ? args.sortKey : "ID";
      cols.sort((a, b) => {
        if (sortKey === "TITLE") return a.title.localeCompare(b.title) || a.id - b.id;
        if (sortKey === "UPDATED_AT")
          return compareTimestamps(a.updated_at_override, b.updated_at_override) || a.id - b.id;
        return a.id - b.id;
      });
      if (args.reverse) cols.reverse();
      const order = fieldKeysetOrder(
        (c: (typeof cols)[number]) => {
          if (sortKey === "TITLE") return [c.title];
          if (sortKey === "UPDATED_AT") return timestampSortKey(c.updated_at_override);
          return [c.id];
        },
        (c) => c.id,
      );
      return {
        ...paginateKeyset(cols.map(tagCollection), args, (c) => String(c.entity.id), {
          order: {
            valuesOf: (c) => order.valuesOf(c.entity),
            compareValues: order.compareValues,
            direction: args.reverse ? "desc" : "asc",
          },
        }),
        totalCount: cols.length,
      };
    },

    cart: (_src, args: { id: string }, ctx) => {
      const cart = getCartByGid(ctx.store, args.id);
      return cart ? tagCart(cart) : null;
    },

    menu: (_src, args: { handle: string }, ctx) => {
      const menu = getShopifyStore(ctx.store).menus.findOneBy("handle", args.handle);
      return menu ? tagMenu(menu) : null;
    },

    page: (_src, args: { handle?: string | null; id?: string | null }, ctx) => {
      const ss = getShopifyStore(ctx.store);
      let page = undefined;
      if (args.handle) {
        page = ss.pages.findOneBy("handle", args.handle);
      } else if (args.id) {
        const parsed = parseGid(args.id);
        if (parsed && parsed.type === "Page" && parsed.numericId !== null) {
          page = ss.pages.get(parsed.numericId);
        }
      }
      return page ? tagPage(page) : null;
    },

    pageByHandle: (_src, args: { handle: string }, ctx) => {
      const page = getShopifyStore(ctx.store).pages.findOneBy("handle", args.handle);
      return page ? tagPage(page) : null;
    },

    pages: (
      _src,
      args: ConnectionArgs & {
        query?: string | null;
        sortKey?: string | null;
        reverse?: boolean | null;
      },
      ctx,
    ) => {
      let pages = getShopifyStore(ctx.store).pages.all();
      chargeWork(ctx, pages.length);
      if (args.query?.trim()) {
        const q = args.query.trim().toLowerCase();
        pages = pages.filter((p) => p.title.toLowerCase().includes(q) || p.handle.toLowerCase().includes(q));
      }
      const sortKey = args.sortKey === "TITLE" || args.sortKey === "UPDATED_AT" ? args.sortKey : "ID";
      pages.sort((a, b) => {
        if (sortKey === "TITLE") return a.title.localeCompare(b.title) || a.id - b.id;
        if (sortKey === "UPDATED_AT")
          return compareTimestamps(a.updated_at_override, b.updated_at_override) || a.id - b.id;
        return a.id - b.id;
      });
      if (args.reverse) pages.reverse();
      const order = fieldKeysetOrder(
        (p: (typeof pages)[number]) => {
          if (sortKey === "TITLE") return [p.title];
          if (sortKey === "UPDATED_AT") return timestampSortKey(p.updated_at_override);
          return [p.id];
        },
        (p) => p.id,
      );
      return paginateKeyset(pages.map(tagPage), args, (p) => String(p.entity.id), {
        order: {
          valuesOf: (p) => order.valuesOf(p.entity),
          compareValues: order.compareValues,
          direction: args.reverse ? "desc" : "asc",
        },
      });
    },

    blog: (_src, args: { handle?: string | null; id?: string | null }, ctx) => {
      const ss = getShopifyStore(ctx.store);
      let blog = undefined;
      if (args.handle) {
        blog = ss.blogs.findOneBy("handle", args.handle);
      } else if (args.id) {
        const parsed = parseGid(args.id);
        if (parsed && parsed.type === "Blog" && parsed.numericId !== null) {
          blog = ss.blogs.get(parsed.numericId);
        }
      }
      return blog ? tagBlog(blog) : null;
    },

    blogByHandle: (_src, args: { handle: string }, ctx) => {
      const blog = getShopifyStore(ctx.store).blogs.findOneBy("handle", args.handle);
      return blog ? tagBlog(blog) : null;
    },

    blogs: (
      _src,
      args: ConnectionArgs & { query?: string | null; sortKey?: string | null; reverse?: boolean | null },
      ctx,
    ) => {
      let blogs = getShopifyStore(ctx.store).blogs.all();
      chargeWork(ctx, blogs.length);
      if (args.query?.trim()) {
        const q = args.query.trim().toLowerCase();
        blogs = blogs.filter((b) => b.title.toLowerCase().includes(q) || b.handle.toLowerCase().includes(q));
      }
      const sortKey = args.sortKey === "TITLE" || args.sortKey === "HANDLE" ? args.sortKey : "ID";
      blogs.sort((a, b) => {
        if (sortKey === "TITLE") return a.title.localeCompare(b.title) || a.id - b.id;
        if (sortKey === "HANDLE") return a.handle.localeCompare(b.handle) || a.id - b.id;
        return a.id - b.id;
      });
      if (args.reverse) blogs.reverse();
      const order = fieldKeysetOrder(
        (b: (typeof blogs)[number]) => {
          if (sortKey === "TITLE") return [b.title];
          if (sortKey === "HANDLE") return [b.handle];
          return [b.id];
        },
        (b) => b.id,
      );
      return paginateKeyset(blogs.map(tagBlog), args, (b) => String(b.entity.id), {
        order: {
          valuesOf: (b) => order.valuesOf(b.entity),
          compareValues: order.compareValues,
          direction: args.reverse ? "desc" : "asc",
        },
      });
    },

    article: (_src, args: { id: string }, ctx) => {
      const parsed = parseGid(args.id);
      if (!parsed || parsed.type !== "Article" || parsed.numericId === null) return null;
      const article = getShopifyStore(ctx.store).articles.get(parsed.numericId);
      return article && isArticleVisibleOnStorefront(ctx.store, article) ? tagArticle(article) : null;
    },

    articles: (
      _src,
      args: ConnectionArgs & { query?: string | null; sortKey?: string | null; reverse?: boolean | null },
      ctx,
    ) => {
      let articles = getVisibleStorefrontArticles(ctx.store);
      chargeWork(ctx, articles.length);
      if (args.query?.trim()) {
        const q = args.query.trim().toLowerCase();
        articles = articles.filter((a) => a.title.toLowerCase().includes(q) || a.content.toLowerCase().includes(q));
      }
      articles = sortArticles(ctx.store, articles, args.sortKey);
      if (args.reverse) articles.reverse();
      const order = articleKeysetOrder(ctx.store, args.sortKey);
      return paginateKeyset(articles.map(tagArticle), args, (a) => String(a.entity.id), {
        order: {
          valuesOf: (a) => order.valuesOf(a.entity),
          compareValues: order.compareValues,
          direction: args.reverse ? "desc" : "asc",
        },
      });
    },

    sitemap: (_src, args: { type: string }) => ({ type: args.type }),

    metaobject: (_src, args: { handle?: { handle: string; type: string } | null; id?: string | null }, ctx) => {
      const ss = getShopifyStore(ctx.store);
      if (args.handle) {
        const list = getStorefrontMetaobjects(ctx.store, args.handle.type);
        const found = list.find((m) => m.handle === args.handle!.handle);
        return found ? tagMetaobject(found) : null;
      }
      if (args.id) {
        const parsed = parseGid(args.id);
        if (parsed && parsed.type === "Metaobject" && parsed.numericId !== null) {
          const found = ss.metaobjects.get(parsed.numericId);
          if (!found) return null;
          const def = ss.metaobjectDefinitions.findOneBy("type", found.type);
          if (def && def.storefront_access !== "PUBLIC_READ") return null;
          return tagMetaobject(found);
        }
      }
      return null;
    },

    metaobjects: (
      _src,
      args: ConnectionArgs & { type: string; reverse?: boolean | null; sortKey?: string | null },
      ctx,
    ) => {
      const list = [...getStorefrontMetaobjects(ctx.store, args.type)];
      chargeWork(ctx, list.length);
      const byUpdatedAt = args.sortKey === "updated_at";
      if (byUpdatedAt) {
        list.sort((a, b) => compareTimestamps(a.updated_at_override, b.updated_at_override) || a.id - b.id);
      } else {
        list.sort((a, b) => a.id - b.id);
      }
      if (args.reverse) list.reverse();
      const order = fieldKeysetOrder(
        (m: (typeof list)[number]) => (byUpdatedAt ? timestampSortKey(m.updated_at_override) : [m.id]),
        (m) => m.id,
      );
      return paginateKeyset(list.map(tagMetaobject), args, (m) => String(m.entity.id), {
        order: {
          valuesOf: (m) => order.valuesOf(m.entity),
          compareValues: order.compareValues,
          direction: args.reverse ? "desc" : "asc",
        },
      });
    },

    search: (
      _src,
      args: ConnectionArgs & {
        query: string;
        types?: string[] | null;
        productFilters?: ProductFilterInput[] | null;
        sortKey?: string | null;
        reverse?: boolean | null;
        prefix?: string | null;
        unavailableProducts?: string | null;
      },
      ctx,
    ) => {
      const requestedTypes = args.types !== undefined && args.types !== null ? args.types : ["PRODUCT"];
      if (requestedTypes.length === 0) {
        return {
          edges: [],
          nodes: [],
          pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
          totalCount: 0,
          productFilters: [],
        };
      }
      const dedupedTypes = Array.from(new Set(requestedTypes));
      const allowedTypes = dedupedTypes.filter((t) => {
        const resource = t === "PRODUCT" ? "Product" : t === "PAGE" ? "Page" : "Article";
        return checkStorefrontResourceAccess(ctx.auth, ctx.store, resource) === null;
      });
      if (allowedTypes.length === 0) {
        throw new GraphQLError("Access denied for requested search resource types.", {
          extensions: { code: "ACCESS_DENIED" },
        });
      }
      const store = getShopifyStore(ctx.store);
      let scanCost = 0;
      if (allowedTypes.includes("PRODUCT")) {
        scanCost += getVisibleStorefrontProducts(ctx.store).length * (1 + (args.productFilters?.length ?? 0));
      }
      if (allowedTypes.includes("PAGE")) scanCost += store.pages.all().length;
      if (allowedTypes.includes("ARTICLE")) scanCost += getVisibleStorefrontArticles(ctx.store).length;
      chargeWork(ctx, scanCost);
      const { items, productFilters } = runSearch(
        ctx.store,
        { ...args, types: allowedTypes },
        ctx.locale,
        metafieldFilterAccess(ctx),
      );
      const tagged = items.map((item) => {
        if (item.kind === "Product") return tagProduct(item.entity);
        if (item.kind === "Page") return tagPage(item.entity);
        return tagArticle(item.entity);
      });
      // Availability can change between pages, so cursors store a fixed-width position for each
      // result: rank, kind, sort value, node id. Ranks always ascend (in-stock products, pages,
      // articles, sold-out products) while product sort values and ids follow `reverse`. Pages and
      // articles keep the id order in which they were emitted.
      const unavailableMode = args.unavailableProducts ?? "LAST";
      const reverse = Boolean(args.reverse);
      const productEntities = items.flatMap((item) => (item.kind === "Product" ? [item.entity] : []));
      const productOrder = productKeysetOrder(
        ctx.store,
        productEntities,
        args.sortKey === "PRICE" ? "PRICE" : "ID",
        ctx.locale,
      );
      const valuesOf = (item: (typeof tagged)[number]): OrderTuple => {
        if (item.__kind === "Page") return [1, 0, 0, item.entity.id];
        if (item.__kind === "Article") return [2, 0, 0, item.entity.id];
        const rank = unavailableMode === "LAST" && !isProductAvailableForSale(ctx.store, item.entity.id) ? 3 : 0;
        const [sortValue] = productOrder.valuesOf(item.entity);
        return [rank, 1, Number(sortValue ?? item.entity.id), item.entity.id];
      };
      const compareValues = (a: OrderTuple, b: OrderTuple): number => {
        const rank = Number(a[0]) - Number(b[0]);
        if (rank !== 0) return rank;
        const kind = Number(a[1]);
        const kindDiff = kind - Number(b[1]);
        if (kindDiff !== 0) return kindDiff;
        const directional = kind === 1 && reverse ? -1 : 1;
        const value = Number(a[2]) - Number(b[2]);
        if (value !== 0) return directional * value;
        return directional * (Number(a[3]) - Number(b[3]));
      };
      const ordered = [...tagged].sort((a, b) => compareValues(valuesOf(a), valuesOf(b)));
      const connection = paginateKeyset(ordered, args, (item) => `${item.__kind}:${item.entity.id}`, {
        // Bucket ranks ascend along the list; product values and ids already encode `reverse`, so
        // the comparator is ascending while cursors are minted for the requested direction only.
        order: { valuesOf, compareValues, direction: "asc", cursorDirection: reverse ? "desc" : "asc" },
      });
      return {
        ...connection,
        totalCount: items.length,
        productFilters: productFilters.map((f) => formatFilter(ctx, f)),
      };
    },

    predictiveSearch: (
      _src,
      args: {
        query: string;
        limit?: number | null;
        limitScope?: string | null;
        types?: string[] | null;
        searchableFields?: string[] | null;
        unavailableProducts?: string | null;
      },
      ctx,
    ) => {
      const requestedTypes =
        args.types !== undefined && args.types !== null
          ? args.types
          : ["PRODUCT", "COLLECTION", "PAGE", "ARTICLE", "QUERY"];
      if (requestedTypes.length === 0) {
        return { products: [], collections: [], pages: [], articles: [], queries: [] };
      }
      const dedupedTypes = Array.from(new Set(requestedTypes));
      const allowedTypes = dedupedTypes.filter((t) => {
        const resource =
          t === "PRODUCT" || t === "QUERY"
            ? "Product"
            : t === "COLLECTION"
              ? "Collection"
              : t === "PAGE"
                ? "Page"
                : "Article";
        return checkStorefrontResourceAccess(ctx.auth, ctx.store, resource) === null;
      });
      if (allowedTypes.length === 0) {
        throw new GraphQLError("Access denied for requested predictive search resource types.", {
          extensions: { code: "ACCESS_DENIED" },
        });
      }
      const searchableFields = args.searchableFields
        ? Array.from(new Set(args.searchableFields))
        : args.searchableFields;
      const store = getShopifyStore(ctx.store);
      let scanCost = 0;
      if (allowedTypes.includes("PRODUCT") || (allowedTypes.includes("QUERY") && args.query.trim())) {
        scanCost += getVisibleStorefrontProducts(ctx.store).length;
      }
      if (allowedTypes.includes("COLLECTION")) scanCost += getVisibleStorefrontCollections(ctx.store).length;
      if (allowedTypes.includes("PAGE")) scanCost += store.pages.all().length;
      if (allowedTypes.includes("ARTICLE")) scanCost += getVisibleStorefrontArticles(ctx.store).length;
      chargeWork(ctx, scanCost);
      const res = runPredictiveSearch(ctx.store, { ...args, types: allowedTypes, searchableFields }, ctx.locale);
      return {
        products: res.products.map(tagProduct),
        collections: res.collections.map(tagCollection),
        pages: res.pages.map(tagPage),
        articles: res.articles.map(tagArticle),
        queries: res.queries,
      };
    },

    locations: (_src, args: ConnectionArgs & { reverse?: boolean | null }, ctx) => {
      const locs = getShopifyStore(ctx.store)
        .locations.all()
        .filter((l) => l.active)
        .map((l) => ({
          id: `gid://shopify/Location/${l.id}`,
          name: l.name,
          address: {
            city: l.city,
            country: l.country_code,
            countryCode: l.country_code,
            formatted: [l.city, l.country_code].filter(Boolean),
          },
        }));
      if (args.reverse) locs.reverse();
      chargeWork(ctx, locs.length);
      return paginateKeyset(locs, args, (l) => l.id);
    },

    urlRedirects: () => ({
      edges: [],
      nodes: [],
      pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
    }),
  },
};
