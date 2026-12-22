import { getSitemapPage, getSitemapPagesCount, getVisibleStorefrontArticles } from "../../domain/content.js";
import { formatGid } from "../../domain/ids.js";
import { paginateKeyset, type ConnectionArgs } from "../../domain/pagination.js";
import { getCountryMeta, getCurrencyMeta, getLanguageMeta } from "../../domain/shop.js";
import { chargeWork, type FieldResolverMap } from "../../graphql/attach-resolvers.js";
import { getShopifyStore } from "../../store/collections.js";
import type {
  ShopifyArticle,
  ShopifyBlog,
  ShopifyMarket,
  ShopifyMenu,
  ShopifyMenuItemNode,
  ShopifyMetaobject,
  ShopifyPage,
  ShopifyPolicyRecord,
  ShopifyShop,
} from "../../store/entities.js";
import { tagArticle, tagBlog, tagMenuItem, tagMetafield, type StorefrontContext } from "../context.js";
import {
  articleKeysetOrder,
  mediaToImageRecord,
  resolveMetafield,
  resolveMetafieldList,
  resolveStoreUrl,
  sortArticles,
} from "./shared.js";

function formatPolicy(policy: ShopifyPolicyRecord | undefined, baseUrl: string) {
  if (!policy) return null;
  return {
    __kind: "ShopPolicy" as const,
    id: formatGid("ShopPolicy", policy.id_suffix),
    handle: policy.handle,
    title: policy.title,
    body: policy.body,
    url: resolveStoreUrl(baseUrl, policy.url_path),
  };
}

function formatCountry(countryCode: string, market: ShopifyMarket) {
  const cMeta = getCountryMeta(countryCode);
  const curMeta = getCurrencyMeta(market.currency);
  const langs = market.languages.map(getLanguageMeta);
  const defaultLang = langs[0] ?? getLanguageMeta("EN");
  return {
    isoCode: cMeta.isoCode,
    name: cMeta.name,
    unitSystem: cMeta.unitSystem,
    currency: curMeta,
    availableLanguages: langs,
    defaultLanguage: defaultLang,
    market: {
      id: formatGid("Market", market.id),
      handle: market.handle,
    },
  };
}

function formatArticleAuthor(article: ShopifyArticle) {
  const parts = article.author_name.trim().split(/\s+/).filter(Boolean);
  const firstName = parts[0] ?? article.author_name;
  const lastName = parts.slice(1).join(" ");
  return {
    name: article.author_name,
    firstName,
    lastName,
    bio: null,
    email: article.author_email,
  };
}

function truncateText(text: string, truncateAt?: number | null): string {
  if (!truncateAt || truncateAt <= 0 || text.length <= truncateAt) return text;
  if (truncateAt <= 3) return text.slice(0, truncateAt);
  return `${text.slice(0, truncateAt - 3)}...`;
}

/** Rows a sitemap page reads for one resource type. */
function sitemapScanRows(ctx: StorefrontContext, type: string): number {
  const ss = getShopifyStore(ctx.store);
  switch (type) {
    case "PRODUCT":
      return ss.products.all().length;
    case "COLLECTION":
      return ss.collections.all().length;
    case "PAGE":
      return ss.pages.all().length;
    case "BLOG":
      return ss.blogs.all().length;
    case "ARTICLE":
      return ss.articles.all().length;
    case "METAOBJECT":
      return ss.metaobjects.all().length;
    default:
      return 0;
  }
}

export const contentResolvers: FieldResolverMap<StorefrontContext> = {
  Shop: {
    id: (node: { entity: ShopifyShop }) => formatGid("Shop", node.entity.id),
    name: (node: { entity: ShopifyShop }) => node.entity.name,
    description: (node: { entity: ShopifyShop }) => node.entity.description,
    moneyFormat: (node: { entity: ShopifyShop }) => node.entity.money_format,
    shipsToCountries: (node: { entity: ShopifyShop }) => node.entity.ships_to_countries,
    customerAccountUrl: () => null,
    customerAccountTranslations: () => [],
    socialLoginProviders: () => [],
    shopPayInstallmentsPricing: () => null,
    primaryDomain: (_node: { entity: ShopifyShop }, _args, ctx) => {
      const parsed = new URL(ctx.baseUrl);
      return {
        url: ctx.baseUrl.replace(/\/+$/, ""),
        host: parsed.host,
        sslEnabled: parsed.protocol === "https:",
      };
    },
    brand: (node: { entity: ShopifyShop }) => ({
      slogan: node.entity.brand_slogan,
      shortDescription: node.entity.brand_short_description,
      logo: null,
      squareLogo: null,
      coverImage: null,
      colors: { primary: [], secondary: [] },
    }),
    paymentSettings: (node: { entity: ShopifyShop }) => ({
      acceptedCardBrands: ["VISA", "MASTERCARD", "AMERICAN_EXPRESS"],
      cardVaultUrl: "https://elb.deposit.shopifycs.com/sessions",
      countryCode: node.entity.ships_to_countries[0] ?? "US",
      currencyCode: node.entity.currency,
      enabledPresentmentCurrencies: [node.entity.currency],
      shopifyPaymentsAccountId: null,
      supportedDigitalWallets: ["APPLE_PAY", "GOOGLE_PAY"],
    }),
    privacyPolicy: (node: { entity: ShopifyShop }, _args, ctx) =>
      formatPolicy(node.entity.policies.privacyPolicy, ctx.baseUrl),
    refundPolicy: (node: { entity: ShopifyShop }, _args, ctx) =>
      formatPolicy(node.entity.policies.refundPolicy, ctx.baseUrl),
    shippingPolicy: (node: { entity: ShopifyShop }, _args, ctx) =>
      formatPolicy(node.entity.policies.shippingPolicy, ctx.baseUrl),
    termsOfService: (node: { entity: ShopifyShop }, _args, ctx) =>
      formatPolicy(node.entity.policies.termsOfService, ctx.baseUrl),
    termsOfSale: (node: { entity: ShopifyShop }, _args, ctx) =>
      formatPolicy(node.entity.policies.termsOfSale, ctx.baseUrl),
    legalNotice: (node: { entity: ShopifyShop }, _args, ctx) =>
      formatPolicy(node.entity.policies.legalNotice, ctx.baseUrl),
    contactInformation: (node: { entity: ShopifyShop }, _args, ctx) =>
      formatPolicy(node.entity.policies.contactInformation, ctx.baseUrl),
    subscriptionPolicy: () => null,
    metafield: (node: { entity: ShopifyShop }, args: { namespace?: string | null; key: string }, ctx) => {
      const mf = resolveMetafield(ctx, formatGid("Shop", node.entity.id), "SHOP", args.namespace, args.key);
      return mf ? tagMetafield(mf, "SHOP") : null;
    },
    metafields: (
      node: { entity: ShopifyShop },
      args: { identifiers: Array<{ namespace?: string | null; key: string }> },
      ctx,
    ) => {
      const gid = formatGid("Shop", node.entity.id);
      return resolveMetafieldList(ctx, gid, "SHOP", args.identifiers).map((mf) =>
        mf ? tagMetafield(mf, "SHOP") : null,
      );
    },
  },

  Localization: {
    country: (_src, _args, ctx) => formatCountry(ctx.locale.country, ctx.locale.market),
    language: (_src, _args, ctx) => getLanguageMeta(ctx.locale.language),
    market: (_src, _args, ctx) => ({
      id: formatGid("Market", ctx.locale.market.id),
      handle: ctx.locale.market.handle,
    }),
    availableCountries: (_src, _args, ctx) => {
      const markets = getShopifyStore(ctx.store).markets.all();
      const seen = new Set<string>();
      const result = [];
      for (const m of markets) {
        for (const c of m.countries) {
          if (seen.has(c)) continue;
          seen.add(c);
          result.push(formatCountry(c, m));
        }
      }
      return result;
    },
    availableLanguages: (_src, _args, ctx) => ctx.locale.market.languages.map(getLanguageMeta),
  },

  Menu: {
    id: (node: { entity: ShopifyMenu }) => formatGid("Menu", node.entity.id),
    handle: (node: { entity: ShopifyMenu }) => node.entity.handle,
    title: (node: { entity: ShopifyMenu }) => node.entity.title,
    items: (node: { entity: ShopifyMenu }) => node.entity.items.map(tagMenuItem),
    itemsCount: (node: { entity: ShopifyMenu }) => node.entity.items.length,
  },

  MenuItem: {
    id: (node: { entity: ShopifyMenuItemNode }) => formatGid("MenuItem", node.entity.id),
    title: (node: { entity: ShopifyMenuItemNode }) => node.entity.title,
    type: (node: { entity: ShopifyMenuItemNode }) => node.entity.type,
    url: (node: { entity: ShopifyMenuItemNode }, _args, ctx) => resolveStoreUrl(ctx.baseUrl, node.entity.url_path),
    resourceId: (node: { entity: ShopifyMenuItemNode }) => node.entity.resource_gid,
    resource: () => null,
    tags: (node: { entity: ShopifyMenuItemNode }) => node.entity.tags,
    items: (node: { entity: ShopifyMenuItemNode }) => node.entity.items.map(tagMenuItem),
  },

  Page: {
    id: (node: { entity: ShopifyPage }) => formatGid("Page", node.entity.id),
    handle: (node: { entity: ShopifyPage }) => node.entity.handle,
    title: (node: { entity: ShopifyPage }) => node.entity.title,
    body: (node: { entity: ShopifyPage }) => node.entity.body,
    bodySummary: (node: { entity: ShopifyPage }) => node.entity.body_summary,
    createdAt: (node: { entity: ShopifyPage }) => node.entity.created_at_override,
    updatedAt: (node: { entity: ShopifyPage }) => node.entity.updated_at_override,
    onlineStoreUrl: (node: { entity: ShopifyPage }, _args, ctx) =>
      resolveStoreUrl(ctx.baseUrl, `/pages/${node.entity.handle}`),
    trackingParameters: () => null,
    seo: (node: { entity: ShopifyPage }) => ({
      title: node.entity.seo_title,
      description: node.entity.seo_description,
    }),
    metafield: (node: { entity: ShopifyPage }, args: { namespace?: string | null; key: string }, ctx) => {
      const mf = resolveMetafield(ctx, formatGid("Page", node.entity.id), "PAGE", args.namespace, args.key);
      return mf ? tagMetafield(mf, "PAGE") : null;
    },
    metafields: (
      node: { entity: ShopifyPage },
      args: { identifiers: Array<{ namespace?: string | null; key: string }> },
      ctx,
    ) => {
      const gid = formatGid("Page", node.entity.id);
      return resolveMetafieldList(ctx, gid, "PAGE", args.identifiers).map((mf) =>
        mf ? tagMetafield(mf, "PAGE") : null,
      );
    },
  },

  Blog: {
    id: (node: { entity: ShopifyBlog }) => formatGid("Blog", node.entity.id),
    handle: (node: { entity: ShopifyBlog }) => node.entity.handle,
    title: (node: { entity: ShopifyBlog }) => node.entity.title,
    onlineStoreUrl: (node: { entity: ShopifyBlog }, _args, ctx) =>
      resolveStoreUrl(ctx.baseUrl, `/blogs/${node.entity.handle}`),
    seo: (node: { entity: ShopifyBlog }) => ({
      title: node.entity.seo_title,
      description: node.entity.seo_description,
    }),
    authors: (node: { entity: ShopifyBlog }, _args, ctx) => {
      const seen = new Set<string>();
      const authors = [];
      for (const article of getVisibleStorefrontArticles(ctx.store, node.entity.id)) {
        const key = `${article.author_name}\0${article.author_email}`;
        if (seen.has(key)) continue;
        seen.add(key);
        authors.push(formatArticleAuthor(article));
      }
      return authors;
    },
    articleByHandle: (node: { entity: ShopifyBlog }, args: { handle: string }, ctx) => {
      const article = getVisibleStorefrontArticles(ctx.store, node.entity.id).find((a) => a.handle === args.handle);
      return article ? tagArticle(article) : null;
    },
    articles: (
      node: { entity: ShopifyBlog },
      args: ConnectionArgs & { reverse?: boolean | null; sortKey?: string | null },
      ctx,
    ) => {
      const articles = sortArticles(ctx.store, getVisibleStorefrontArticles(ctx.store, node.entity.id), args.sortKey);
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
    metafield: (node: { entity: ShopifyBlog }, args: { namespace?: string | null; key: string }, ctx) => {
      const mf = resolveMetafield(ctx, formatGid("Blog", node.entity.id), "BLOG", args.namespace, args.key);
      return mf ? tagMetafield(mf, "BLOG") : null;
    },
    metafields: (
      node: { entity: ShopifyBlog },
      args: { identifiers: Array<{ namespace?: string | null; key: string }> },
      ctx,
    ) => {
      const gid = formatGid("Blog", node.entity.id);
      return resolveMetafieldList(ctx, gid, "BLOG", args.identifiers).map((mf) =>
        mf ? tagMetafield(mf, "BLOG") : null,
      );
    },
  },

  Article: {
    id: (node: { entity: ShopifyArticle }) => formatGid("Article", node.entity.id),
    handle: (node: { entity: ShopifyArticle }) => node.entity.handle,
    title: (node: { entity: ShopifyArticle }) => node.entity.title,
    content: (node: { entity: ShopifyArticle }, args: { truncateAt?: number | null }) =>
      truncateText(node.entity.content, args.truncateAt),
    contentHtml: (node: { entity: ShopifyArticle }) => node.entity.content_html,
    excerpt: (node: { entity: ShopifyArticle }, args: { truncateAt?: number | null }) =>
      node.entity.excerpt !== null ? truncateText(node.entity.excerpt, args.truncateAt) : null,
    excerptHtml: (node: { entity: ShopifyArticle }) => node.entity.excerpt_html,
    publishedAt: (node: { entity: ShopifyArticle }) => node.entity.published_at,
    tags: (node: { entity: ShopifyArticle }) => node.entity.tags,
    trackingParameters: () => null,
    onlineStoreUrl: (node: { entity: ShopifyArticle }, _args, ctx) => {
      const blog = getShopifyStore(ctx.store).blogs.get(node.entity.blog_id);
      return resolveStoreUrl(ctx.baseUrl, `/blogs/${blog?.handle ?? "blog"}/${node.entity.handle}`);
    },
    blog: (node: { entity: ShopifyArticle }, _args, ctx) => {
      const blog = getShopifyStore(ctx.store).blogs.get(node.entity.blog_id);
      if (!blog) throw new Error(`Blog ${node.entity.blog_id} not found for article ${node.entity.id}`);
      return tagBlog(blog);
    },
    author: (node: { entity: ShopifyArticle }) => formatArticleAuthor(node.entity),
    authorV2: (node: { entity: ShopifyArticle }) => formatArticleAuthor(node.entity),
    image: (node: { entity: ShopifyArticle }, _args, ctx) => {
      if (!node.entity.image_media_id) return null;
      const m = getShopifyStore(ctx.store).media.get(node.entity.image_media_id);
      return m ? mediaToImageRecord(m) : null;
    },
    seo: (node: { entity: ShopifyArticle }) => ({
      title: node.entity.seo_title,
      description: node.entity.seo_description,
    }),
    comments: () => ({
      edges: [],
      nodes: [],
      pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
    }),
    metafield: (node: { entity: ShopifyArticle }, args: { namespace?: string | null; key: string }, ctx) => {
      const mf = resolveMetafield(ctx, formatGid("Article", node.entity.id), "ARTICLE", args.namespace, args.key);
      return mf ? tagMetafield(mf, "ARTICLE") : null;
    },
    metafields: (
      node: { entity: ShopifyArticle },
      args: { identifiers: Array<{ namespace?: string | null; key: string }> },
      ctx,
    ) => {
      const gid = formatGid("Article", node.entity.id);
      return resolveMetafieldList(ctx, gid, "ARTICLE", args.identifiers).map((mf) =>
        mf ? tagMetafield(mf, "ARTICLE") : null,
      );
    },
  },

  Sitemap: {
    pagesCount: (src: { type: string }, _args, ctx) => {
      chargeWork(ctx, sitemapScanRows(ctx, src.type));
      return { count: getSitemapPagesCount(ctx.store, src.type), precision: "EXACT" };
    },
    resources: (src: { type: string }, args: { page: number }, ctx) => {
      chargeWork(ctx, sitemapScanRows(ctx, src.type));
      const page = getSitemapPage(ctx.store, src.type, args.page);
      return {
        hasNextPage: page.hasNextPage,
        // METAOBJECT entries must satisfy the SitemapResourceMetaobject inline fragment, so they
        // resolve with their own typename and expose the metaobject type and online store handle.
        items: page.items.map((item) =>
          item.type
            ? {
                __kind: "SitemapResourceMetaobject" as const,
                handle: item.handle,
                title: item.title,
                updatedAt: item.updatedAt,
                type: item.type,
                onlineStoreUrlHandle: item.onlineStoreUrlHandle ?? null,
                image: null,
              }
            : {
                __kind: "SitemapResource" as const,
                handle: item.handle,
                title: item.title,
                updatedAt: item.updatedAt,
                image: null,
              },
        ),
      };
    },
  },

  Metaobject: {
    id: (node: { entity: ShopifyMetaobject }) => formatGid("Metaobject", node.entity.id),
    type: (node: { entity: ShopifyMetaobject }) => node.entity.type,
    handle: (node: { entity: ShopifyMetaobject }) => node.entity.handle,
    updatedAt: (node: { entity: ShopifyMetaobject }) => node.entity.updated_at_override,
    onlineStoreUrl: () => null,
    seo: () => null,
    field: (node: { entity: ShopifyMetaobject }, args: { key: string }) => {
      const entry = node.entity.fields[args.key];
      if (!entry) return null;
      return {
        key: args.key,
        type: entry.type,
        value: entry.value,
        reference: null,
        references: {
          edges: [],
          nodes: [],
          pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
        },
      };
    },
    fields: (node: { entity: ShopifyMetaobject }) =>
      Object.entries(node.entity.fields).map(([key, entry]) => ({
        key,
        type: entry.type,
        value: entry.value,
        reference: null,
        references: {
          edges: [],
          nodes: [],
          pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
        },
      })),
  },
};
