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

export function checkoutRoutes({ app, store }: RouteContext): void {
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

    // Bind the validated key to the checkout completion path via an HttpOnly cookie so
    // submitting the shared core checkout form preserves key authorization.
    c.header(
      "Set-Cookie",
      `${CHECKOUT_KEY_COOKIE}=${encodeURIComponent(cart.key)}; HttpOnly; SameSite=Lax; Path=/checkout/${encodeURIComponent(cart.token)}/complete`,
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
        },
        SERVICE_LABEL,
      ),
    );
  };

  const handleComplete = async (c: Context) => {
    const token = c.req.param("token");
    const queryKey = c.req.query("key") ?? null;
    const cookieKey = readCookie(c.req.header("Cookie"), CHECKOUT_KEY_COOKIE);
    const key = queryKey || cookieKey;

    if (!getCartByToken(store, token, key)) {
      return c.html(
        renderErrorPage(
          "Checkout unauthorized",
          "Missing or invalid cart checkout key, or checkout already completed.",
          SERVICE_LABEL,
        ),
        404,
      );
    }

    let email: string | null = null;
    try {
      const form = await c.req.parseBody();
      if (typeof form.email === "string" && form.email.trim()) {
        email = form.email.trim();
      }
    } catch {
      // Optional form body
    }

    const result = completeCartCheckout(store, token, { key, email });
    if (!result.ok || !result.pricing) {
      return c.html(
        renderErrorPage("Checkout failed", result.error ?? "Unable to complete checkout.", SERVICE_LABEL),
        400,
      );
    }

    c.header(
      "Set-Cookie",
      `${CHECKOUT_KEY_COOKIE}=; HttpOnly; SameSite=Lax; Max-Age=0; Path=/checkout/${encodeURIComponent(token)}/complete`,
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
