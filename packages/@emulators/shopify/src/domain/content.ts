import type { Store } from "@emulators/core";
import { getShopifyStore, insertRow, updateRow } from "../store/collections.js";
import type {
  ShopifyArticle,
  ShopifyBlog,
  ShopifyMenu,
  ShopifyMenuItemNode,
  ShopifyMetafield,
  ShopifyMetaobject,
  ShopifyPage,
  StorefrontAccess,
} from "../store/entities.js";
import { getVisibleStorefrontCollections, getVisibleStorefrontProducts, uniqueHandle } from "./catalog.js";
import { isAtOrBeforeNow, nowIso } from "./clock.js";
import { emitDomainEvent } from "./events.js";
import { formatGid } from "./ids.js";

export interface CreatePageInput {
  handle?: string;
  title: string;
  body: string;
  body_summary?: string;
  seo_title?: string | null;
  seo_description?: string | null;
  created_at?: string;
  updated_at?: string;
}

export function createPage(store: Store, input: CreatePageInput): ShopifyPage {
  const ss = getShopifyStore(store);
  const ts = nowIso(store);
  const existing = new Set(ss.pages.all().map((p) => p.handle));
  const handle = uniqueHandle(input.handle ?? input.title, existing);
  const plainSummary =
    input.body_summary ??
    input.body
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 160);

  return insertRow(ss.pages, {
    handle,
    title: input.title,
    body: input.body,
    body_summary: plainSummary,
    seo_title: input.seo_title ?? null,
    seo_description: input.seo_description ?? null,
    created_at_override: input.created_at ?? ts,
    updated_at_override: input.updated_at ?? input.created_at ?? ts,
  });
}

export interface CreateBlogInput {
  handle?: string;
  title: string;
  seo_title?: string | null;
  seo_description?: string | null;
}

export function createBlog(store: Store, input: CreateBlogInput): ShopifyBlog {
  const ss = getShopifyStore(store);
  const existing = new Set(ss.blogs.all().map((b) => b.handle));
  const handle = uniqueHandle(input.handle ?? input.title, existing);
  return insertRow(ss.blogs, {
    handle,
    title: input.title,
    seo_title: input.seo_title ?? null,
    seo_description: input.seo_description ?? null,
  });
}

export interface CreateArticleInput {
  blog_id: number;
  handle?: string;
  title: string;
  content?: string;
  content_html?: string;
  excerpt?: string | null;
  excerpt_html?: string | null;
  author_name?: string;
  author_email?: string;
  tags?: string[];
  image_url?: string | null;
  seo_title?: string | null;
  seo_description?: string | null;
  published_at?: string;
}

export function createArticle(store: Store, input: CreateArticleInput): ShopifyArticle {
  const ss = getShopifyStore(store);
  const existing = new Set(ss.articles.findBy("blog_id", input.blog_id).map((a) => a.handle));
  const handle = uniqueHandle(input.handle ?? input.title, existing);

  let imageMediaId: number | null = null;
  if (input.image_url) {
    const m = insertRow(ss.media, {
      product_id: null,
      kind: "IMAGE",
      url: input.image_url,
      alt: input.title,
      width: 1200,
      height: 675,
      position: 0,
      preview_url: input.image_url,
      sources: [],
    });
    imageMediaId = m.id;
  }

  const content = input.content ?? (input.content_html ? input.content_html.replace(/<[^>]+>/g, " ").trim() : "");
  const contentHtml = input.content_html ?? (content ? `<p>${content}</p>` : "");

  const authorName = input.author_name ?? "Editorial";
  const authorSlug =
    authorName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ".")
      .replace(/^\.+|\.+$/g, "") || "editorial";
  const authorEmail = input.author_email ?? `${authorSlug}@emulate.local`;

  return insertRow(ss.articles, {
    blog_id: input.blog_id,
    handle,
    title: input.title,
    content,
    content_html: contentHtml,
    excerpt: input.excerpt ?? null,
    excerpt_html: input.excerpt_html ?? (input.excerpt ? `<p>${input.excerpt}</p>` : null),
    author_name: authorName,
    author_email: authorEmail,
    tags: input.tags ?? [],
    image_media_id: imageMediaId,
    seo_title: input.seo_title ?? null,
    seo_description: input.seo_description ?? null,
    published_at: input.published_at ?? nowIso(store),
  });
}

export function isArticleVisibleOnStorefront(store: Store, article: ShopifyArticle): boolean {
  return isAtOrBeforeNow(store, article.published_at);
}

export function getVisibleStorefrontArticles(store: Store, blogId?: number): ShopifyArticle[] {
  const ss = getShopifyStore(store);
  const articles = blogId === undefined ? ss.articles.all() : ss.articles.findBy("blog_id", blogId);
  return articles.filter((a) => isArticleVisibleOnStorefront(store, a));
}

export interface CreateMenuItemInput {
  title: string;
  url: string;
  type?: ShopifyMenuItemNode["type"];
  resource_gid?: string | null;
  tags?: string[];
  items?: CreateMenuItemInput[];
}

export function createMenu(
  store: Store,
  input: { handle: string; title: string; items: CreateMenuItemInput[] },
): ShopifyMenu {
  const ss = getShopifyStore(store);
  let nextItemId = 1000 + ss.menus.all().length * 100;

  const buildNodes = (items: CreateMenuItemInput[]): ShopifyMenuItemNode[] =>
    items.map((item) => ({
      id: nextItemId++,
      title: item.title,
      type: item.type ?? inferMenuItemType(item.url),
      url_path: item.url,
      resource_gid: item.resource_gid ?? null,
      tags: item.tags ?? [],
      items: buildNodes(item.items ?? []),
    }));

  const existing = ss.menus.findOneBy("handle", input.handle);
  if (existing) {
    return updateRow(ss.menus, existing.id, {
      title: input.title,
      items: buildNodes(input.items),
    })!;
  }

  return insertRow(ss.menus, {
    handle: input.handle,
    title: input.title,
    items: buildNodes(input.items),
  });
}

function inferMenuItemType(url: string): ShopifyMenuItemNode["type"] {
  if (url === "/") return "FRONTPAGE";
  if (url.startsWith("/collections/")) return "COLLECTION";
  if (url === "/collections") return "COLLECTIONS";
  if (url.startsWith("/products/")) return "PRODUCT";
  if (url.startsWith("/pages/")) return "PAGE";
  if (url.startsWith("/blogs/")) return "BLOG";
  if (url.startsWith("/search")) return "SEARCH";
  return "HTTP";
}

export function upsertMetafieldDefinition(
  store: Store,
  input: {
    owner_type: string;
    namespace: string;
    key: string;
    type: string;
    storefront_access?: StorefrontAccess;
  },
): void {
  const ss = getShopifyStore(store);
  const nk = `${input.namespace}.${input.key}`;
  const existing = ss.metafieldDefinitions.findBy("owner_type", input.owner_type).find((d) => d.namespace_key === nk);
  if (existing) {
    updateRow(ss.metafieldDefinitions, existing.id, {
      type: input.type,
      storefront_access: input.storefront_access ?? existing.storefront_access,
    });
    return;
  }
  insertRow(ss.metafieldDefinitions, {
    owner_type: input.owner_type,
    namespace_key: nk,
    namespace: input.namespace,
    key: input.key,
    type: input.type,
    storefront_access: input.storefront_access ?? "PUBLIC_READ",
  });
}

export function setMetafield(
  store: Store,
  input: {
    owner_gid: string;
    owner_type: string;
    namespace: string;
    key: string;
    type: string;
    value: string;
    description?: string | null;
    storefront_access?: StorefrontAccess;
  },
): ShopifyMetafield {
  const ss = getShopifyStore(store);
  const nk = `${input.namespace}.${input.key}`;

  const existingDef = ss.metafieldDefinitions
    .findBy("owner_type", input.owner_type)
    .find((d) => d.namespace_key === nk);
  if (existingDef) {
    if (input.storefront_access !== undefined && existingDef.storefront_access !== input.storefront_access) {
      throw new Error(
        `Conflicting storefront_access for metafield definition '${input.owner_type}.${nk}': existing '${existingDef.storefront_access}' vs '${input.storefront_access}'.`,
      );
    }
  } else {
    upsertMetafieldDefinition(store, {
      owner_type: input.owner_type,
      namespace: input.namespace,
      key: input.key,
      type: input.type,
      storefront_access: input.storefront_access ?? "PUBLIC_READ",
    });
  }

  const existing = ss.metafields.findBy("owner_gid", input.owner_gid).find((m) => m.namespace_key === nk);
  if (existing) {
    return updateRow(ss.metafields, existing.id, {
      type: input.type,
      value: input.value,
      description: input.description ?? existing.description,
    })!;
  }

  return insertRow(ss.metafields, {
    owner_gid: input.owner_gid,
    namespace_key: nk,
    namespace: input.namespace,
    key: input.key,
    type: input.type,
    value: input.value,
    description: input.description ?? null,
  });
}

export function getStorefrontMetafield(
  store: Store,
  ownerGid: string,
  ownerType: string,
  namespace: string | null | undefined,
  key: string,
): ShopifyMetafield | null {
  const ss = getShopifyStore(store);
  const ns = namespace ?? "custom";
  const nk = `${ns}.${key}`;
  const def = ss.metafieldDefinitions.findBy("owner_type", ownerType).find((d) => d.namespace_key === nk);
  if (def && def.storefront_access !== "PUBLIC_READ") return null;
  return ss.metafields.findBy("owner_gid", ownerGid).find((m) => m.namespace_key === nk) ?? null;
}

export function upsertMetaobjectDefinition(
  store: Store,
  input: {
    type: string;
    name?: string;
    field_keys: string[];
    storefront_access?: StorefrontAccess;
    renderable?: boolean;
    online_store_url_handle?: string | null;
  },
): void {
  const ss = getShopifyStore(store);
  const existing = ss.metaobjectDefinitions.findOneBy("type", input.type);
  if (existing) {
    updateRow(ss.metaobjectDefinitions, existing.id, {
      name: input.name ?? existing.name,
      field_keys: input.field_keys,
      storefront_access: input.storefront_access ?? existing.storefront_access,
      renderable: input.renderable ?? existing.renderable,
      online_store_url_handle:
        input.online_store_url_handle !== undefined ? input.online_store_url_handle : existing.online_store_url_handle,
    });
    return;
  }
  insertRow(ss.metaobjectDefinitions, {
    type: input.type,
    name: input.name ?? input.type,
    field_keys: input.field_keys,
    storefront_access: input.storefront_access ?? "PUBLIC_READ",
    // Renderable defaults on so seeds written before the capability existed keep publishing their
    // metaobjects to the sitemap; definitions opt out with an explicit `renderable: false`.
    renderable: input.renderable ?? true,
    online_store_url_handle: input.online_store_url_handle ?? null,
  });
}

export function upsertMetaobject(
  store: Store,
  input: {
    type: string;
    handle: string;
    fields: Record<string, { type?: string; value: string } | string>;
    storefront_access?: StorefrontAccess;
    updated_at?: string;
  },
): ShopifyMetaobject {
  const ss = getShopifyStore(store);
  const normalizedFields: Record<string, { type: string; value: string }> = {};
  for (const [k, v] of Object.entries(input.fields)) {
    if (typeof v === "string") {
      normalizedFields[k] = { type: "single_line_text_field", value: v };
    } else {
      normalizedFields[k] = { type: v.type ?? "single_line_text_field", value: v.value };
    }
  }

  if (!ss.metaobjectDefinitions.findOneBy("type", input.type)) {
    upsertMetaobjectDefinition(store, {
      type: input.type,
      field_keys: Object.keys(normalizedFields),
      storefront_access: input.storefront_access ?? "PUBLIC_READ",
    });
  }

  const ts = input.updated_at ?? nowIso(store);
  const existing = ss.metaobjects.findBy("type", input.type).find((m) => m.handle === input.handle);
  if (existing) {
    const updated = updateRow(ss.metaobjects, existing.id, {
      fields: normalizedFields,
      updated_at_override: ts,
    })!;
    emitDomainEvent(store, {
      topic: "metaobjects/update",
      gid: formatGid("Metaobject", updated.id),
      before: existing,
      after: updated,
    });
    return updated;
  }

  const created = insertRow(ss.metaobjects, {
    type: input.type,
    handle: input.handle,
    fields: normalizedFields,
    updated_at_override: ts,
  });
  emitDomainEvent(store, {
    topic: "metaobjects/create",
    gid: formatGid("Metaobject", created.id),
    after: created,
  });
  return created;
}

export function getStorefrontMetaobjects(store: Store, type: string): ShopifyMetaobject[] {
  const ss = getShopifyStore(store);
  const def = ss.metaobjectDefinitions.findOneBy("type", type);
  if (def && def.storefront_access !== "PUBLIC_READ") return [];
  return ss.metaobjects.findBy("type", type).sort((a, b) => a.id - b.id);
}

export interface SitemapItem {
  handle: string;
  title: string;
  updatedAt: string;
  /** Set only for METAOBJECT entries, which resolve as SitemapResourceMetaobject. */
  type?: string;
  onlineStoreUrlHandle?: string | null;
}

const SITEMAP_PAGE_SIZE = 250;

export function getSitemapItems(store: Store, type: string): SitemapItem[] {
  const ss = getShopifyStore(store);
  switch (type) {
    case "PRODUCT":
      return getVisibleStorefrontProducts(store).map((p) => ({
        handle: p.handle,
        title: p.title,
        updatedAt: p.updated_at_override,
      }));
    case "COLLECTION":
      return getVisibleStorefrontCollections(store).map((c) => ({
        handle: c.handle,
        title: c.title,
        updatedAt: c.updated_at_override,
      }));
    case "PAGE":
      return ss.pages.all().map((p) => ({
        handle: p.handle,
        title: p.title,
        updatedAt: p.updated_at_override,
      }));
    case "BLOG":
      return ss.blogs.all().map((b) => ({
        handle: b.handle,
        title: b.title,
        updatedAt: b.updated_at,
      }));
    case "ARTICLE":
      return getVisibleStorefrontArticles(store).map((a) => ({
        handle: a.handle,
        title: a.title,
        updatedAt: a.published_at,
      }));
    case "METAOBJECT": {
      // Only metaobjects whose definition has the `renderable` capability are published to the
      // sitemap, and `onlineStoreUrlHandle` is the definition's Online Store urlHandle rather
      // than the entry's own handle. Entries without a stored definition stay publishable.
      const items: SitemapItem[] = [];
      for (const m of ss.metaobjects.all()) {
        const def = ss.metaobjectDefinitions.findOneBy("type", m.type);
        if (def && (def.storefront_access !== "PUBLIC_READ" || !def.renderable)) continue;
        items.push({
          handle: m.handle,
          title: m.handle,
          updatedAt: m.updated_at_override,
          type: m.type,
          onlineStoreUrlHandle: def?.online_store_url_handle ?? null,
        });
      }
      return items;
    }
    default:
      return [];
  }
}

export function getSitemapPage(
  store: Store,
  type: string,
  page: number,
): { items: SitemapItem[]; hasNextPage: boolean } {
  const all = getSitemapItems(store, type);
  if (page < 1) return { items: [], hasNextPage: false };
  const start = (page - 1) * SITEMAP_PAGE_SIZE;
  const slice = all.slice(start, start + SITEMAP_PAGE_SIZE);
  return {
    items: slice,
    hasNextPage: start + SITEMAP_PAGE_SIZE < all.length,
  };
}

export function getSitemapPagesCount(store: Store, type: string): number {
  const total = getSitemapItems(store, type).length;
  return total === 0 ? 0 : Math.ceil(total / SITEMAP_PAGE_SIZE);
}
