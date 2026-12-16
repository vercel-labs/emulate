import type { ShopifySeedConfig } from "../config.js";

const SEED_TIMESTAMP = "2026-01-15T12:00:00.000Z";

/**
 * Rich default demo shop seeded when no explicit shopify config is provided.
 * Includes:
 * - A sparse 2-option product with color swatches and an out-of-stock variant
 * - A single-variant product using Shopify's canonical Title / Default Title option
 * - Collection & menu handles expected out of the box by vercel/commerce and vercel/shop
 * - Explicit deterministic timestamps so snapshot diffs stay stable
 */
export function defaultShopifySeedConfig(): ShopifySeedConfig {
  return {
    shop: {
      name: "Emulate Demo Store",
      myshopify_domain: "emulate-demo.myshopify.com",
      description: "Local Shopify storefront powered by emulate.",
      currency: "USD",
      money_format: "${{amount}}",
      primary_locale: "EN",
      ships_to_countries: ["US", "CA", "DE", "GB"],
      brand_slogan: "Ship commerce locally",
      brand_short_description: "Deterministic local Shopify catalog for dev, CI, and sandboxes.",
      policies: {
        privacyPolicy: {
          title: "Privacy Policy",
          body: "<p>Your local test data stays in memory and never leaves your machine.</p>",
        },
        refundPolicy: {
          title: "Refund Policy",
          body: "<p>Returns accepted within 30 days on unworn items.</p>",
        },
        shippingPolicy: {
          title: "Shipping Policy",
          body: "<p>Orders ship within 1 to 2 business days.</p>",
        },
        termsOfService: {
          title: "Terms of Service",
          body: "<p>Standard local emulator terms of service.</p>",
        },
      },
    },
    markets: [
      {
        handle: "us",
        name: "United States",
        countries: ["US"],
        currency: "USD",
        languages: ["EN"],
        primary: true,
      },
    ],
    products: [
      {
        title: "Acme Heavyweight Hoodie",
        handle: "acme-heavyweight-hoodie",
        vendor: "Acme",
        product_type: "Apparel",
        tags: ["hoodie", "apparel", "featured", "winter"],
        description: "480gsm organic cotton fleece pullover hoodie with double-lined hood.",
        description_html: "<p>480gsm organic cotton fleece pullover hoodie with double-lined hood.</p>",
        seo_title: "Acme Heavyweight Hoodie",
        seo_description: "Heavyweight organic cotton hoodie in Obsidian and Chalk.",
        created_at: SEED_TIMESTAMP,
        updated_at: SEED_TIMESTAMP,
        published_at: SEED_TIMESTAMP,
        category: {
          id: "gid://shopify/TaxonomyCategory/aa-1-13-13",
          name: "Hoodies",
          ancestors: [
            { id: "gid://shopify/TaxonomyCategory/aa", name: "Apparel & Accessories" },
            { id: "gid://shopify/TaxonomyCategory/aa-1", name: "Clothing" },
          ],
        },
        images: [
          {
            url: "/cdn/shop/files/acme-hoodie-obsidian.png",
            alt: "Acme Heavyweight Hoodie in Obsidian",
            width: 1200,
            height: 1200,
          },
          {
            url: "/cdn/shop/files/acme-hoodie-chalk.png",
            alt: "Acme Heavyweight Hoodie in Chalk",
            width: 1200,
            height: 1200,
          },
        ],
        options: [
          {
            name: "Color",
            values: [
              { name: "Obsidian", swatch_color: "#111111" },
              { name: "Chalk", swatch_color: "#f4f4f0" },
            ],
          },
          {
            name: "Size",
            values: ["S", "M", "L"],
          },
        ],
        // Intentionally sparse: Chalk / S does not exist, Obsidian / L is out of stock.
        variants: [
          {
            selected_options: { Color: "Obsidian", Size: "S" },
            sku: "ACME-HD-OBS-S",
            price: "88.00",
            compare_at_price: "110.00",
            inventory_quantity: 12,
            image_url: "/cdn/shop/files/acme-hoodie-obsidian.png",
          },
          {
            selected_options: { Color: "Obsidian", Size: "M" },
            sku: "ACME-HD-OBS-M",
            price: "88.00",
            compare_at_price: "110.00",
            inventory_quantity: 8,
            image_url: "/cdn/shop/files/acme-hoodie-obsidian.png",
          },
          {
            selected_options: { Color: "Obsidian", Size: "L" },
            sku: "ACME-HD-OBS-L",
            price: "88.00",
            compare_at_price: "110.00",
            inventory_quantity: 0,
            image_url: "/cdn/shop/files/acme-hoodie-obsidian.png",
          },
          {
            selected_options: { Color: "Chalk", Size: "M" },
            sku: "ACME-HD-CHK-M",
            price: "92.00",
            inventory_quantity: 5,
            image_url: "/cdn/shop/files/acme-hoodie-chalk.png",
          },
          {
            selected_options: { Color: "Chalk", Size: "L" },
            sku: "ACME-HD-CHK-L",
            price: "92.00",
            inventory_quantity: 3,
            image_url: "/cdn/shop/files/acme-hoodie-chalk.png",
          },
        ],
        metafields: [{ namespace: "custom", key: "fabric_weight", value: "480gsm" }],
      },
      {
        title: "Acme Graphic Tee",
        handle: "acme-graphic-tee",
        vendor: "Acme",
        product_type: "Apparel",
        tags: ["shirt", "apparel", "featured"],
        description: "Relaxed-fit combed cotton crewneck t-shirt.",
        seo_title: "Acme Graphic Tee",
        seo_description: "Relaxed-fit combed cotton tee.",
        created_at: SEED_TIMESTAMP,
        updated_at: SEED_TIMESTAMP,
        published_at: SEED_TIMESTAMP,
        images: [
          { url: "/cdn/shop/files/acme-tee-black.png", alt: "Acme Graphic Tee in Black", width: 1200, height: 1200 },
        ],
        options: [
          {
            name: "Color",
            values: [
              { name: "Black", swatch_color: "#000000" },
              { name: "White", swatch_color: "#ffffff" },
            ],
          },
          {
            name: "Size",
            values: ["S", "M", "L"],
          },
        ],
        price: "34.00",
        inventory_quantity: 20,
      },
      {
        title: "Acme Ripstop Cap",
        handle: "acme-ripstop-cap",
        vendor: "Acme",
        product_type: "Accessories",
        tags: ["hat", "accessories", "featured"],
        description: "Six-panel unstructured nylon ripstop cap with tonal embroidery.",
        created_at: SEED_TIMESTAMP,
        updated_at: SEED_TIMESTAMP,
        published_at: SEED_TIMESTAMP,
        images: [{ url: "/cdn/shop/files/acme-cap.png", alt: "Acme Ripstop Cap", width: 1200, height: 1200 }],
        // No options -> canonical Title / Default Title single variant.
        price: "28.00",
        inventory_quantity: 15,
      },
      {
        title: "Acme Insulated Tumbler",
        handle: "acme-insulated-tumbler",
        vendor: "Northwind",
        product_type: "Drinkware",
        tags: ["drinkware", "accessories", "bottle"],
        description: "Double-wall vacuum insulated stainless steel 16oz tumbler.",
        created_at: SEED_TIMESTAMP,
        updated_at: SEED_TIMESTAMP,
        published_at: SEED_TIMESTAMP,
        images: [{ url: "/cdn/shop/files/acme-tumbler.png", alt: "Acme Insulated Tumbler", width: 1200, height: 1200 }],
        price: "32.00",
        compare_at_price: "38.00",
        inventory_quantity: 18,
      },
      {
        title: "Acme Canvas Tote",
        handle: "acme-canvas-tote",
        vendor: "Northwind",
        product_type: "Accessories",
        tags: ["bag", "accessories"],
        description: "Heavy 16oz brushed cotton canvas everyday carry tote.",
        created_at: SEED_TIMESTAMP,
        updated_at: SEED_TIMESTAMP,
        published_at: SEED_TIMESTAMP,
        images: [{ url: "/cdn/shop/files/acme-tote.png", alt: "Acme Canvas Tote", width: 1200, height: 1200 }],
        price: "24.00",
        inventory_quantity: 25,
      },
    ],
    collections: [
      {
        title: "All Products",
        handle: "all",
        description: "Every product in the demo catalog.",
        product_handles: [
          "acme-heavyweight-hoodie",
          "acme-graphic-tee",
          "acme-ripstop-cap",
          "acme-insulated-tumbler",
          "acme-canvas-tote",
        ],
        updated_at: SEED_TIMESTAMP,
      },
      {
        title: "Apparel",
        handle: "apparel",
        description: "Hoodies and tees.",
        rules: [{ column: "TYPE", relation: "EQUALS", condition: "Apparel" }],
        updated_at: SEED_TIMESTAMP,
      },
      {
        title: "Accessories",
        handle: "accessories",
        description: "Caps, totes, and drinkware.",
        rules: [{ column: "TAG", relation: "EQUALS", condition: "accessories" }],
        updated_at: SEED_TIMESTAMP,
      },
      {
        title: "Homepage Featured Items",
        handle: "hidden-homepage-featured-items",
        description: "Featured items for homepage grid.",
        product_handles: ["acme-heavyweight-hoodie", "acme-graphic-tee", "acme-ripstop-cap"],
        updated_at: SEED_TIMESTAMP,
      },
      {
        title: "Homepage Carousel",
        handle: "hidden-homepage-carousel",
        description: "Carousel items for homepage.",
        product_handles: ["acme-insulated-tumbler", "acme-canvas-tote", "acme-ripstop-cap"],
        updated_at: SEED_TIMESTAMP,
      },
    ],
    discounts: [
      {
        code: "SAVE10",
        kind: "PERCENTAGE",
        value: 10,
      },
      {
        code: "FLAT5",
        kind: "FIXED_AMOUNT",
        value: "5.00",
      },
    ],
    pages: [
      {
        handle: "about",
        title: "About",
        body: "<p>Emulate Demo Store is a local Shopify storefront for fast offline testing.</p>",
        created_at: SEED_TIMESTAMP,
        updated_at: SEED_TIMESTAMP,
      },
      {
        handle: "faq",
        title: "Frequently Asked Questions",
        body: "<p>All products, carts, and checkouts run locally against emulate.</p>",
        created_at: SEED_TIMESTAMP,
        updated_at: SEED_TIMESTAMP,
      },
    ],
    blogs: [
      {
        handle: "journal",
        title: "Journal",
        articles: [
          {
            handle: "welcome-to-local-commerce",
            title: "Welcome to Local Commerce",
            content: "Build and test Shopify storefronts locally without hitting live APIs.",
            content_html: "<p>Build and test Shopify storefronts locally without hitting live APIs.</p>",
            excerpt: "Build and test Shopify storefronts locally.",
            author_name: "Emulate Team",
            tags: ["launch", "guide"],
            image_url: "/cdn/shop/files/journal-welcome.png",
            published_at: SEED_TIMESTAMP,
          },
        ],
      },
    ],
    menus: [
      {
        handle: "main-menu",
        title: "Main menu",
        items: [
          { title: "All", url: "/collections/all" },
          { title: "Apparel", url: "/collections/apparel" },
          { title: "Accessories", url: "/collections/accessories" },
        ],
      },
      {
        handle: "next-js-frontend-header-menu",
        title: "Header menu",
        items: [
          { title: "All", url: "/collections/all" },
          { title: "Apparel", url: "/collections/apparel" },
          { title: "Accessories", url: "/collections/accessories" },
        ],
      },
      {
        handle: "next-js-frontend-footer-menu",
        title: "Footer menu",
        items: [
          { title: "Home", url: "/" },
          { title: "About", url: "/pages/about" },
          { title: "FAQ", url: "/pages/faq" },
        ],
      },
      {
        handle: "footer",
        title: "Footer",
        items: [
          { title: "About", url: "/pages/about" },
          { title: "FAQ", url: "/pages/faq" },
        ],
      },
    ],
    metaobjects: [
      {
        type: "announcement",
        handle: "local-dev-banner",
        fields: {
          heading: "Running against emulate",
          cta_label: "Shop apparel",
          cta_url: "/collections/apparel",
        },
        updated_at: SEED_TIMESTAMP,
      },
    ],
    storefront_tokens: [
      { token: "shptka_emulate_public", kind: "sf_public" },
      { token: "shptka_emulate_private", kind: "sf_private" },
    ],
  };
}
