import type { InspectorTab, RouteContext } from "@emulators/core";
import { escapeHtml, renderInspectorPage } from "@emulators/core";
import { computeCartPricing } from "../domain/cart.js";
import { getCollectionProducts, getProductVariants, isProductVisibleOnStorefront } from "../domain/catalog.js";
import { formatStorefrontAmount } from "../domain/money.js";
import { getShop } from "../domain/shop.js";
import { getCoverageLedger, getRuntimeSettings, getShopifyStore } from "../store/collections.js";

const SERVICE_LABEL = "Shopify";

const TABS: InspectorTab[] = [
  { id: "overview", label: "Overview", href: "/?tab=overview" },
  { id: "products", label: "Products", href: "/?tab=products" },
  { id: "collections", label: "Collections", href: "/?tab=collections" },
  { id: "carts", label: "Carts", href: "/?tab=carts" },
  { id: "markets", label: "Markets", href: "/?tab=markets" },
  { id: "tokens", label: "Tokens", href: "/?tab=tokens" },
  { id: "coverage", label: "Coverage", href: "/?tab=coverage" },
];

type TabId = (typeof TABS)[number]["id"];

function table(headers: string[], rows: string[][], emptyText: string): string {
  if (rows.length === 0) return `<p class="empty">${escapeHtml(emptyText)}</p>`;
  const head = headers.map((h) => `<th>${escapeHtml(h)}</th>`).join("");
  const body = rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("");
  return `<table class="inspector-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

function section(title: string, content: string): string {
  return `<div class="s-card"><h3>${escapeHtml(title)}</h3>${content}</div>`;
}

function redactSecret(token: string): string {
  if (token.length <= 8) return "[redacted]";
  return `${token.slice(0, 6)}...${token.slice(-4)} (redacted)`;
}

export function inspectorRoutes({ app, store, baseUrl }: RouteContext): void {
  const ss = () => getShopifyStore(store);

  app.get("/", (c) => {
    const requested = c.req.query("tab") ?? "overview";
    const active: TabId = TABS.some((t) => t.id === requested) ? (requested as TabId) : "overview";

    const body =
      active === "products"
        ? productsView()
        : active === "collections"
          ? collectionsView()
          : active === "carts"
            ? cartsView()
            : active === "markets"
              ? marketsView()
              : active === "tokens"
                ? tokensView()
                : active === "coverage"
                  ? coverageView()
                  : overviewView();

    return c.html(renderInspectorPage("Shopify Inspector", TABS, active, body, SERVICE_LABEL));
  });

  function overviewView(): string {
    const shop = getShop(store);
    const settings = getRuntimeSettings(store);
    const parsedUrl = new URL(baseUrl);
    const isHttps = parsedUrl.protocol === "https:";
    const publicToken =
      ss()
        .accessTokens.all()
        .find((t) => t.kind === "sf_public")?.token ?? "shptka_emulate_public";

    const hydrogenDomain = isHttps ? parsedUrl.host : baseUrl.replace(/\/+$/, "");
    const commerceNote = isHttps
      ? `SHOPIFY_STORE_DOMAIN="${parsedUrl.host}"`
      : `# Start with 'npx emulate --service shopify --portless' for HTTPS (vercel/commerce prefixes https://)\nSHOPIFY_STORE_DOMAIN="shopify.emulate.localhost"`;

    const envSnippet = `# Storefront GraphQL endpoint
${baseUrl}/api/2026-10/graphql.json

# @shopify/hydrogen / vercel/shop (.env.local)
NEXT_PUBLIC_SHOPIFY_STORE_DOMAIN="${hydrogenDomain}"
NEXT_PUBLIC_SHOPIFY_STOREFRONT_ACCESS_TOKEN="${publicToken}"
SHOPIFY_API_VERSION="2026-10"

# vercel/commerce (.env.local)
${commerceNote}
SHOPIFY_STOREFRONT_ACCESS_TOKEN="${publicToken}"`;

    const nextConfigSnippet = `// next.config.ts (required for emulator-hosted /cdn/shop/files/* PNGs)
images: {
  unoptimized: true,
  remotePatterns: [
    { protocol: "${parsedUrl.protocol.replace(":", "")}", hostname: "${parsedUrl.hostname}" },
  ],
}`;

    const summary = table(
      ["Setting", "Value"],
      [
        ["Shop", escapeHtml(shop.name)],
        ["Base URL", `<code>${escapeHtml(baseUrl)}</code>`],
        ["Currency", escapeHtml(shop.currency)],
        ["Products", escapeHtml(String(ss().products.all().length))],
        ["Collections", escapeHtml(String(ss().collections.all().length))],
        [
          "Active Carts",
          escapeHtml(
            String(
              ss()
                .carts.all()
                .filter((c) => !c.completed_at).length,
            ),
          ),
        ],
        [
          "Strict flags",
          escapeHtml(
            `tokens=${settings.strictTokens}, scopes=${settings.strictScopes}, coverage=${settings.strictCoverage}`,
          ),
        ],
      ],
      "No shop seeded.",
    );

    return (
      section("Storefront Summary", summary) +
      section("Client Environment", `<pre><code>${escapeHtml(envSnippet)}</code></pre>`) +
      section("Next.js Image Config", `<pre><code>${escapeHtml(nextConfigSnippet)}</code></pre>`)
    );
  }

  function productsView(): string {
    const shop = getShop(store);
    const rows = ss()
      .products.all()
      .sort((a, b) => a.id - b.id)
      .map((product) => {
        const variants = getProductVariants(store, product.id);
        const visible = isProductVisibleOnStorefront(store, product);
        const minPrice =
          variants.length > 0
            ? `${formatStorefrontAmount(Math.min(...variants.map((v) => v.price_minor)), shop.currency)} ${shop.currency}`
            : "-";
        return [
          `<code>${escapeHtml(product.handle)}</code>`,
          escapeHtml(product.title),
          escapeHtml(product.vendor),
          escapeHtml(product.status),
          `<span class="badge">${visible ? "published" : "hidden"}</span>`,
          escapeHtml(String(variants.length)),
          escapeHtml(minPrice),
        ];
      });
    return section(
      "Products",
      table(["Handle", "Title", "Vendor", "Status", "Storefront", "Variants", "From"], rows, "No products."),
    );
  }

  function collectionsView(): string {
    const rows = ss()
      .collections.all()
      .sort((a, b) => a.id - b.id)
      .map((col) => [
        `<code>${escapeHtml(col.handle)}</code>`,
        escapeHtml(col.title),
        escapeHtml(col.rules ? "smart" : "manual"),
        escapeHtml(String(getCollectionProducts(store, col).length)),
      ]);
    return section("Collections", table(["Handle", "Title", "Kind", "Visible Products"], rows, "No collections."));
  }

  function cartsView(): string {
    const rows = ss()
      .carts.all()
      .sort((a, b) => b.id - a.id)
      .map((cart) => {
        const pricing = computeCartPricing(store, cart);
        const total = `${formatStorefrontAmount(pricing.totalMinor, pricing.currency)} ${pricing.currency}`;
        return [
          `<code>${escapeHtml(cart.token.slice(0, 8))}...</code>`,
          escapeHtml(String(pricing.totalQuantity)),
          escapeHtml(total),
          escapeHtml(cart.country_code),
          escapeHtml(cart.discount_codes.join(", ") || "-"),
          cart.completed_at ? '<span class="badge">completed</span>' : '<span class="badge">open</span>',
        ];
      });
    return section("Carts", table(["Cart", "Qty", "Total", "Country", "Discounts", "Status"], rows, "No carts."));
  }

  function marketsView(): string {
    const rows = ss()
      .markets.all()
      .map((m) => [
        `<code>${escapeHtml(m.handle)}</code>`,
        escapeHtml(m.name),
        escapeHtml(m.countries.join(", ")),
        escapeHtml(m.currency),
        escapeHtml(m.languages.join(", ")),
        m.primary ? '<span class="badge">primary</span>' : "",
      ]);
    return section(
      "Markets",
      table(["Handle", "Name", "Countries", "Currency", "Languages", "Primary"], rows, "No markets."),
    );
  }

  function tokensView(): string {
    const rows = ss()
      .accessTokens.all()
      .map((t) => [
        `<code>${escapeHtml(t.kind === "sf_public" ? t.token : redactSecret(t.token))}</code>`,
        escapeHtml(t.kind),
        escapeHtml(t.scopes.join(", ")),
        t.revoked ? '<span class="badge">revoked</span>' : '<span class="badge">active</span>',
      ]);
    return section("Access Tokens", table(["Token", "Kind", "Scopes", "Status"], rows, "No tokens."));
  }

  function coverageView(): string {
    const hits = getCoverageLedger(store);
    const rows = hits.map((hit) => [
      `<code>${escapeHtml(hit.coordinate)}</code>`,
      escapeHtml(hit.kind),
      escapeHtml(String(hit.count)),
      escapeHtml(hit.last_seen_at),
    ]);
    return section(
      "Unimplemented Field Ledger",
      table(["Field", "Behavior", "Hits", "Last Seen"], rows, "No unimplemented fields have been queried."),
    );
  }
}
