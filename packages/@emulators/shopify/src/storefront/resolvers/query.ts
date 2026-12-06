import { GraphQLError } from "graphql";
import { checkStorefrontResourceAccess } from "../../auth/storefront.js";
import { getCartByGid } from "../../domain/cart.js";
import {
  getVisibleStorefrontCollections,
  getVisibleStorefrontProducts,
  isCollectionVisibleOnStorefront,
  isProductVisibleOnStorefront,
} from "../../domain/catalog.js";
import {
  getStorefrontMetaobjects,
  getVisibleStorefrontArticles,
  isArticleVisibleOnStorefront,
} from "../../domain/content.js";
import { parseGid } from "../../domain/ids.js";
import { paginateKeyset, type ConnectionArgs } from "../../domain/pagination.js";
import {
  computeProductFacets,
  filterProductsByQuery,
  getProductRecommendations,
  runPredictiveSearch,
  runSearch,
  sortProducts,
  type ProductFilterInput,
} from "../../domain/search.js";
import { getShop } from "../../domain/shop.js";
import type { FieldResolverMap } from "../../graphql/attach-resolvers.js";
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
import { formatFilter, metafieldFilterAccess } from "./shared.js";

type MediaOwnerType = "Product" | "Article" | "Collection";

interface MediaOwner {
  type: MediaOwnerType;
  id: number;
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

  for (const media of ss.media.all()) {
    if (media.product_id !== null) addOwner(media.id, { type: "Product", id: media.product_id });
  }
  for (const optionValue of ss.productOptionValues.all()) {
    addOwner(optionValue.swatch?.image_media_id, { type: "Product", id: optionValue.product_id });
  }
  for (const article of ss.articles.all()) {
    addOwner(article.image_media_id, { type: "Article", id: article.id });
  }
  for (const collection of ss.collections.all()) {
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
      const queried = filterProductsByQuery(ctx.store, visible, args.query, ctx.locale, { mode: "products" });
      const facets = computeProductFacets(ctx.store, queried, ctx.locale);
      const sorted = sortProducts(ctx.store, queried, args.sortKey, args.reverse, ctx.locale);
      const connection = paginateKeyset(sorted.map(tagProduct), args, (p) => String(p.entity.id));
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
      return getProductRecommendations(ctx.store, target, args.intent).map(tagProduct);
    },

    productTags: (_src, args: { first: number }, ctx) => {
      const tags = Array.from(new Set(getVisibleStorefrontProducts(ctx.store).flatMap((p) => p.tags))).sort((a, b) =>
        a.localeCompare(b),
      );
      return paginateKeyset(tags, { first: args.first }, (tag) => tag);
    },

    productTypes: (_src, args: { first: number }, ctx) => {
      const types = Array.from(
        new Set(
          getVisibleStorefrontProducts(ctx.store)
            .map((p) => p.product_type)
            .filter(Boolean),
        ),
      ).sort((a, b) => a.localeCompare(b));
      return paginateKeyset(types, { first: args.first }, (t) => t);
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
      if (args.query?.trim()) {
        const q = args.query.trim().toLowerCase();
        cols = cols.filter(
          (c) =>
            c.title.toLowerCase().includes(q) ||
            c.handle.toLowerCase().includes(q) ||
            c.description.toLowerCase().includes(q),
        );
      }
      cols.sort((a, b) => {
        if (args.sortKey === "TITLE") return a.title.localeCompare(b.title) || a.id - b.id;
        if (args.sortKey === "UPDATED_AT")
          return a.updated_at_override.localeCompare(b.updated_at_override) || a.id - b.id;
        return a.id - b.id;
      });
      if (args.reverse) cols.reverse();
      return {
        ...paginateKeyset(cols.map(tagCollection), args, (c) => String(c.entity.id)),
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
      if (args.query?.trim()) {
        const q = args.query.trim().toLowerCase();
        pages = pages.filter((p) => p.title.toLowerCase().includes(q) || p.handle.toLowerCase().includes(q));
      }
      pages.sort((a, b) => {
        if (args.sortKey === "TITLE") return a.title.localeCompare(b.title) || a.id - b.id;
        if (args.sortKey === "UPDATED_AT")
          return a.updated_at_override.localeCompare(b.updated_at_override) || a.id - b.id;
        return a.id - b.id;
      });
      if (args.reverse) pages.reverse();
      return paginateKeyset(pages.map(tagPage), args, (p) => String(p.entity.id));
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
      if (args.query?.trim()) {
        const q = args.query.trim().toLowerCase();
        blogs = blogs.filter((b) => b.title.toLowerCase().includes(q) || b.handle.toLowerCase().includes(q));
      }
      blogs.sort((a, b) => (args.sortKey === "TITLE" ? a.title.localeCompare(b.title) : a.id - b.id));
      if (args.reverse) blogs.reverse();
      return paginateKeyset(blogs.map(tagBlog), args, (b) => String(b.entity.id));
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
      if (args.query?.trim()) {
        const q = args.query.trim().toLowerCase();
        articles = articles.filter((a) => a.title.toLowerCase().includes(q) || a.content.toLowerCase().includes(q));
      }
      articles.sort((a, b) => {
        if (args.sortKey === "PUBLISHED_AT") return a.published_at.localeCompare(b.published_at) || a.id - b.id;
        if (args.sortKey === "UPDATED_AT") return a.updated_at.localeCompare(b.updated_at) || a.id - b.id;
        if (args.sortKey === "TITLE") return a.title.localeCompare(b.title) || a.id - b.id;
        return a.id - b.id;
      });
      if (args.reverse) articles.reverse();
      return paginateKeyset(articles.map(tagArticle), args, (a) => String(a.entity.id));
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
      if (args.sortKey === "updated_at") {
        list.sort((a, b) => a.updated_at_override.localeCompare(b.updated_at_override) || a.id - b.id);
      }
      if (args.reverse) list.reverse();
      return paginateKeyset(list.map(tagMetaobject), args, (m) => String(m.entity.id));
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
      const allowedTypes = requestedTypes.filter((t) => {
        const resource = t === "PRODUCT" ? "Product" : t === "PAGE" ? "Page" : "Article";
        return checkStorefrontResourceAccess(ctx.auth, ctx.store, resource) === null;
      });
      if (allowedTypes.length === 0) {
        throw new GraphQLError("Access denied for requested search resource types.", {
          extensions: { code: "ACCESS_DENIED" },
        });
      }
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
      const connection = paginateKeyset(tagged, args, (item) => `${item.__kind}:${item.entity.id}`);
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
        types?: string[] | null;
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
      const allowedTypes = requestedTypes.filter((t) => {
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
      const res = runPredictiveSearch(ctx.store, { ...args, types: allowedTypes }, ctx.locale);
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
      return paginateKeyset(locs, args, (l) => l.id);
    },

    urlRedirects: () => ({
      edges: [],
      nodes: [],
      pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
    }),
  },
};
