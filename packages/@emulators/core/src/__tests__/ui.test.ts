import { describe, expect, it } from "vitest";
import { callbackRegistrationError } from "../oauth-helpers.js";
import { renderCheckoutPage, renderFormPostPage } from "../ui.js";

describe("addresses placed in emulator pages", () => {
  it("posts a form_post response only to an http or https address", () => {
    const page = renderFormPostPage("https://app.example.com/callback", { code: "c" }, "Apple");
    expect(page).toContain('action="https://app.example.com/callback"');

    for (const target of ["javascript:alert(1)", "data:text/html,x", "not a url"]) {
      const refused = renderFormPostPage(target, { code: "c" }, "Apple");
      expect(refused).not.toContain("<form");
      expect(refused).toContain("Invalid redirect URI");
    }
  });

  it("leaves out a checkout cancel link that is not an http or https address", () => {
    const order = { lineItems: [], subtotal: 0, total: 0, currency: "usd", sessionId: "cs_1" };
    const safe = renderCheckoutPage({ ...order, cancelUrl: "https://shop.example.com/cart" }, "Stripe");
    const unsafe = renderCheckoutPage({ ...order, cancelUrl: "javascript:alert(1)" }, "Stripe");

    expect(safe).toContain('href="https://shop.example.com/cart"');
    expect(unsafe).not.toContain("javascript:");
  });

  it("formats zero-, two-, and three-decimal checkout currencies accurately and escapes currency labels", () => {
    const jpy = renderCheckoutPage(
      {
        lineItems: [{ name: "Matcha", quantity: 1, unitPrice: 3500, totalPrice: 3500, currency: "JPY" }],
        subtotal: 3500,
        total: 3500,
        currency: "JPY",
        minorDigits: 0,
        sessionId: "tok_jpy",
      },
      "Shopify",
    );
    expect(jpy).toContain("¥3500");
    expect(jpy).toContain("Pay ¥3500");
    expect(jpy).not.toContain("$35.00");

    const kwd = renderCheckoutPage(
      {
        lineItems: [{ name: "Tea", quantity: 1, unitPrice: 1255, totalPrice: 1255, currency: "KWD" }],
        subtotal: 1255,
        total: 1255,
        currency: "KWD",
        minorDigits: 3,
        sessionId: "tok_kwd",
      },
      "Shopify",
    );
    expect(kwd).toContain("1.255 KWD");
    expect(kwd).toContain("Pay 1.255 KWD");

    // Default minorDigits (2) preserves Stripe's two-decimal UGX representation
    const ugxStripe = renderCheckoutPage(
      {
        lineItems: [{ name: "Plan", quantity: 1, unitPrice: 50000, totalPrice: 50000, currency: "UGX" }],
        subtotal: 50000,
        total: 50000,
        currency: "UGX",
        sessionId: "cs_ugx",
      },
      "Stripe",
    );
    expect(ugxStripe).toContain("500.00 UGX");

    const escaped = renderCheckoutPage(
      { lineItems: [], subtotal: 100, total: 100, currency: "<b>", sessionId: "tok_esc" },
      "Shopify",
    );
    expect(escaped).not.toContain("<b>");
    expect(escaped).toContain("&lt;B&gt;");
  });
});

describe("callbackRegistrationError", () => {
  const clients = [{ client_id: "app", redirect_uris: ["https://app.example.com/callback"] }];

  it("accepts anything while no client is registered", () => {
    expect(callbackRegistrationError("whoever", "https://anywhere.example.com", [])).toBeNull();
  });

  it("accepts a registered client only at one of its own redirect URIs", () => {
    expect(callbackRegistrationError("app", "https://app.example.com/callback", clients)).toBeNull();
    expect(callbackRegistrationError("other", "https://app.example.com/callback", clients)?.title).toBe(
      "Application not found",
    );
    for (const target of ["https://evil.example.com/callback", "javascript:alert(1)", ""]) {
      expect(callbackRegistrationError("app", target, clients)?.title).toBe("Redirect URI mismatch");
    }
  });
});
