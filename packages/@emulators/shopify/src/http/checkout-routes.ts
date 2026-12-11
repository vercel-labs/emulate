import type { Context, RouteContext } from "@emulators/core";
import {
  escapeHtml,
  renderCardPage,
  renderCheckoutPage,
  renderErrorPage,
  type CheckoutLineItem,
} from "@emulators/core";
import { completeCartCheckout, computeCartPricing, getCartByToken } from "../domain/cart.js";
import { currencyMinorDigits, formatStorefrontAmount } from "../domain/money.js";
import { getShop } from "../domain/shop.js";
import { getShopifyStore } from "../store/collections.js";

const SERVICE_LABEL = "Shopify";
const CHECKOUT_KEY_COOKIE = "shopify_checkout_key";
/** Name of the hidden form field that keeps the validated key when a cookie path cannot cover the mounted prefix. */
const CHECKOUT_KEY_FIELD = "shopify_checkout_key";
/** The checkout form carries an email and a key, so a small cap covers it and bounds the bytes read. */
const MAX_CHECKOUT_FORM_BYTES = 16 * 1024;

class CheckoutFormTooLarge extends Error {}

function checkoutCookiePath(basePath: string, token: string): string {
  return `${basePath}/checkout/${encodeURIComponent(token)}/complete`;
}

interface CheckoutForm {
  email: string | null;
  key: string | null;
}

const EMPTY_CHECKOUT_FORM: CheckoutForm = { email: null, key: null };

function nonEmptyText(value: unknown, trim = false): string | null {
  if (typeof value !== "string") return null;
  const text = trim ? value.trim() : value;
  return text === "" ? null : text;
}

/** Parses an already size-capped checkout body as a URL-encoded form, multipart form, or JSON object. */
async function parseCheckoutForm(c: Context, bytes: Uint8Array): Promise<CheckoutForm> {
  const contentType = c.req.header("content-type") ?? "";
  const type = contentType.toLowerCase();
  if (type.startsWith("application/x-www-form-urlencoded")) {
    const form = new URLSearchParams(new TextDecoder().decode(bytes));
    return { email: nonEmptyText(form.get("email"), true), key: nonEmptyText(form.get(CHECKOUT_KEY_FIELD)) };
  }
  if (type.startsWith("multipart/form-data")) {
    try {
      const form = await new Response(bytes, { headers: { "content-type": contentType } }).formData();
      return { email: nonEmptyText(form.get("email"), true), key: nonEmptyText(form.get(CHECKOUT_KEY_FIELD)) };
    } catch {
      return EMPTY_CHECKOUT_FORM;
    }
  }
  if (type.startsWith("application/json")) {
    try {
      const body = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown> | null;
      if (!body || typeof body !== "object") return EMPTY_CHECKOUT_FORM;
      return { email: nonEmptyText(body.email, true), key: nonEmptyText(body[CHECKOUT_KEY_FIELD]) };
    } catch {
      return EMPTY_CHECKOUT_FORM;
    }
  }
  return EMPTY_CHECKOUT_FORM;
}

/**
 * Reads the checkout form body under a hard byte cap, honoring a declared length before the stream
 * and stopping mid-stream when a chunked request omits one, so an oversized post cannot be buffered.
 */
async function readCheckoutForm(c: Context): Promise<CheckoutForm> {
  const declared = Number(c.req.header("content-length"));
  if (Number.isFinite(declared) && declared > MAX_CHECKOUT_FORM_BYTES) throw new CheckoutFormTooLarge();

  const stream = c.req.raw.body;
  if (!stream) return EMPTY_CHECKOUT_FORM;

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_CHECKOUT_FORM_BYTES) throw new CheckoutFormTooLarge();
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (chunks.length === 0) return EMPTY_CHECKOUT_FORM;

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return parseCheckoutForm(c, bytes);
}

function decodeCookieValue(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    // A malformed percent-encoded value is treated as an absent cookie rather than a server error.
    return null;
  }
}

function readCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return decodeCookieValue(part.slice(idx + 1).trim());
  }
  return null;
}

export function checkoutRoutes({ app, store, baseUrl }: RouteContext): void {
  // A mounted emulator, such as a Service Worker at /playground/emulate/shopify, serves checkout
  // under that prefix, so the cookie path and the form action must carry it too.
  const basePath = new URL(baseUrl).pathname.replace(/\/+$/, "");

  const renderCartCheckout = (c: Context) => {
    const token = c.req.param("token");
    const key = c.req.query("key") ?? null;
    const cart = getCartByToken(store, token, key);
    if (!cart) {
      return c.html(
        renderErrorPage(
          "Checkout unavailable",
          "This cart does not exist, requires a valid checkout key, or has already completed checkout.",
          SERVICE_LABEL,
        ),
        404,
      );
    }

    const ss = getShopifyStore(store);
    const shop = getShop(store);
    const pricing = computeCartPricing(store, cart);

    const lineItems: CheckoutLineItem[] = pricing.lines.map((item) => {
      const product = ss.products.get(item.variant.product_id);
      const label =
        item.variant.title && item.variant.title !== "Default Title"
          ? `${product?.title ?? "Product"} (${item.variant.title})`
          : (product?.title ?? item.variant.title);
      return {
        name: label,
        quantity: item.line.quantity,
        unitPrice: item.unitPriceMinor,
        totalPrice: item.totalMinor,
        currency: item.currency,
      };
    });

    // Bind the validated key to the checkout completion path both in an HttpOnly cookie and in a
    // hidden form field, so submitting the shared core checkout form preserves key authorization
    // even when the form action is served from a mounted prefix.
    c.header(
      "Set-Cookie",
      `${CHECKOUT_KEY_COOKIE}=${encodeURIComponent(cart.key)}; HttpOnly; SameSite=Lax; Path=${checkoutCookiePath(basePath, cart.token)}`,
    );

    return c.html(
      renderCheckoutPage(
        {
          merchantName: shop.name,
          lineItems,
          subtotal: pricing.subtotalMinor,
          total: pricing.totalMinor,
          currency: pricing.currency,
          minorDigits: currencyMinorDigits(pricing.currency),
          sessionId: cart.token,
          hiddenFields: { [CHECKOUT_KEY_FIELD]: cart.key },
        },
        SERVICE_LABEL,
      ),
    );
  };

  const handleComplete = async (c: Context) => {
    const token = c.req.param("token");
    const unauthorized = () =>
      c.html(
        renderErrorPage(
          "Checkout unauthorized",
          "Missing or invalid cart checkout key, or checkout already completed.",
          SERVICE_LABEL,
        ),
        404,
      );

    // An explicit key that cannot authorize is rejected before the body is touched at all.
    const queryKey = c.req.query("key") ?? null;
    const cookieKey = readCookie(c.req.header("Cookie"), CHECKOUT_KEY_COOKIE);
    const explicitKey = queryKey || cookieKey;
    if (explicitKey && !getCartByToken(store, token, explicitKey)) return unauthorized();

    let email: string | null = null;
    let formKey: string | null = null;
    try {
      const parsed = await readCheckoutForm(c);
      email = parsed.email;
      formKey = parsed.key;
    } catch (error) {
      if (error instanceof CheckoutFormTooLarge) {
        void c.req.raw.body?.cancel().catch(() => {});
        return c.html(renderErrorPage("Checkout failed", "The checkout form is too large.", SERVICE_LABEL), 413);
      }
    }

    const key = explicitKey || formKey;
    if (!key || !getCartByToken(store, token, key)) return unauthorized();

    const result = completeCartCheckout(store, token, { key, email });
    if (!result.ok || !result.pricing) {
      return c.html(
        renderErrorPage("Checkout failed", result.error ?? "Unable to complete checkout.", SERVICE_LABEL),
        400,
      );
    }

    c.header(
      "Set-Cookie",
      `${CHECKOUT_KEY_COOKIE}=; HttpOnly; SameSite=Lax; Max-Age=0; Path=${checkoutCookiePath(basePath, token)}`,
    );

    const totalFormatted = `${formatStorefrontAmount(result.pricing.totalMinor, result.pricing.currency)} ${result.pricing.currency}`;
    const body = `<div class="s-card">
  <p>Your local test checkout completed and tracked inventory was decremented.</p>
  <p><strong>Items:</strong> ${escapeHtml(String(result.pricing.totalQuantity))}</p>
  <p><strong>Total:</strong> ${escapeHtml(totalFormatted)}</p>
  ${email ? `<p><strong>Email:</strong> ${escapeHtml(email)}</p>` : ""}
</div>`;

    return c.html(renderCardPage("Order confirmed", "Local Shopify test checkout complete", body, SERVICE_LABEL));
  };

  app.get("/cart/c/:token", renderCartCheckout);
  app.get("/checkout/:token", renderCartCheckout);
  app.post("/checkout/:token/complete", handleComplete);
  app.post("/cart/c/:token/complete", handleComplete);
}
