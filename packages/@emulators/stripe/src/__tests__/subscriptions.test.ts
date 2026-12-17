import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "@emulators/core";
import {
  Store,
  WebhookDispatcher,
  authMiddleware,
  createApiErrorHandler,
  createErrorHandler,
  type TokenMap,
} from "@emulators/core";
import { stripePlugin, getStripeStore, seedFromConfig } from "../index.js";

const base = "http://localhost:14000";

function createTestApp() {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map();
  tokenMap.set("sk_test_abc123", { login: "test-account", id: 1, scopes: [] });
  const app = new Hono();
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use("*", authMiddleware(tokenMap));
  stripePlugin.register(app as any, store, webhooks, base, tokenMap);
  return { app, store };
}

// The Stripe SDK sends form-encoded bodies, so these tests do too.
function form(params: Record<string, string>): RequestInit {
  return {
    method: "POST",
    headers: { Authorization: "Bearer sk_test_abc123", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  };
}

const get = { headers: { Authorization: "Bearer sk_test_abc123" } };

type Json = Record<string, any>;

describe("Stripe subscriptions and invoices", () => {
  let app: Hono;
  let store: Store;
  let customer: string;
  let monthly: string;
  let yearly: string;

  beforeEach(async () => {
    ({ app, store } = createTestApp());
    customer = ((await (await app.request(`${base}/v1/customers`, form({ email: "buyer@test.local" }))).json()) as Json)
      .id;
    const product = ((await (await app.request(`${base}/v1/products`, form({ name: "Pro" }))).json()) as Json).id;
    const price = (recurring: Record<string, string>, amount: string) =>
      app.request(`${base}/v1/prices`, form({ product, currency: "usd", unit_amount: amount, ...recurring }));
    monthly = ((await (await price({ "recurring[interval]": "month" }, "1000")).json()) as Json).id;
    yearly = ((await (await price({ "recurring[interval]": "year" }, "10000")).json()) as Json).id;
  });

  async function subscribe(priceId = monthly): Promise<Json> {
    const res = await app.request(
      `${base}/v1/subscriptions`,
      form({ customer, "items[0][price]": priceId, default_payment_method: "pm_card_visa", "metadata[plan]": "pro" }),
    );
    expect(res.status).toBe(200);
    return (await res.json()) as Json;
  }

  async function eventTypes(): Promise<string[]> {
    return getStripeStore(store)
      .events.all()
      .map((event) => event.type);
  }

  it("creates an active subscription with a paid first invoice and its events", async () => {
    const sub = await subscribe();
    expect(sub.id).toMatch(/^sub_/);
    expect(sub.status).toBe("active");
    expect(sub.items.data[0].price.id).toBe(monthly);
    expect(sub.items.data[0].price.recurring).toEqual({ interval: "month", interval_count: 1, usage_type: "licensed" });
    expect(sub.items.data[0].current_period_end).toBeGreaterThan(sub.items.data[0].current_period_start);

    const invoice = (await (await app.request(`${base}/v1/invoices/${sub.latest_invoice}`, get)).json()) as Json;
    expect(invoice).toMatchObject({
      status: "paid",
      billing_reason: "subscription_create",
      amount_paid: 1000,
      customer,
      customer_email: "buyer@test.local",
      parent: { subscription_details: { subscription: sub.id, metadata: { plan: "pro" } } },
    });
    expect(invoice.lines.data[0].pricing.price_details.price).toBe(monthly);

    const payments = (await (
      await app.request(`${base}/v1/invoice_payments?invoice=${invoice.id}`, get)
    ).json()) as Json;
    expect(payments.data).toHaveLength(1);
    expect(payments.data[0]).toMatchObject({ status: "paid", amount_paid: 1000, payment: { type: "payment_intent" } });

    expect(await eventTypes()).toEqual(
      expect.arrayContaining([
        "customer.subscription.created",
        "payment_intent.succeeded",
        "invoice_payment.paid",
        "invoice.created",
        "invoice.finalized",
        "invoice.paid",
        "invoice.payment_succeeded",
      ]),
    );
  });

  it("refuses a one-time price and an unknown customer", async () => {
    const product = ((await (await app.request(`${base}/v1/products`, form({ name: "Pack" }))).json()) as Json).id;
    const oneTime = (
      (await (
        await app.request(`${base}/v1/prices`, form({ product, currency: "usd", unit_amount: "500" }))
      ).json()) as Json
    ).id;
    const res = await app.request(`${base}/v1/subscriptions`, form({ customer, "items[0][price]": oneTime }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as Json).error.param).toBe("items[0][price]");

    const missing = await app.request(
      `${base}/v1/subscriptions`,
      form({ customer: "cus_missing", "items[0][price]": monthly }),
    );
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as Json).error.code).toBe("resource_missing");
  });

  it("schedules a cancel at period end and reports what changed", async () => {
    const sub = await subscribe();
    const res = await app.request(`${base}/v1/subscriptions/${sub.id}`, form({ cancel_at_period_end: "true" }));
    const updated = (await res.json()) as Json;
    expect(updated.cancel_at_period_end).toBe(true);
    expect(updated.cancel_at).toBe(sub.items.data[0].current_period_end);

    const event = getStripeStore(store)
      .events.all()
      .find((e) => e.type === "customer.subscription.updated");
    expect(event?.payload.data.previous_attributes).toMatchObject({ cancel_at_period_end: false, cancel_at: null });
  });

  it("moves to a new interval at once and bills it with a proration credit", async () => {
    const sub = await subscribe();
    const res = await app.request(
      `${base}/v1/subscriptions/${sub.id}`,
      form({ "items[0][id]": sub.items.data[0].id, "items[0][price]": yearly, "billing_cycle_anchor[type]": "now" }),
    );
    const updated = (await res.json()) as Json;
    expect(updated.items.data[0].price.id).toBe(yearly);
    expect(updated.latest_invoice).not.toBe(sub.latest_invoice);

    const invoice = (await (await app.request(`${base}/v1/invoices/${updated.latest_invoice}`, get)).json()) as Json;
    expect(invoice.billing_reason).toBe("subscription_update");
    const [credit, charge] = invoice.lines.data;
    expect(credit.amount).toBeLessThan(0);
    expect(credit.parent.subscription_item_details.proration).toBe(true);
    expect(charge.amount).toBe(10000);
    expect(invoice.amount_paid).toBe(10000 + credit.amount);
  });

  it("bills the new price in full when proration is off", async () => {
    const sub = await subscribe();
    const res = await app.request(
      `${base}/v1/subscriptions/${sub.id}`,
      form({ "items[0][id]": sub.items.data[0].id, "items[0][price]": yearly, proration_behavior: "none" }),
    );
    const invoice = (await (
      await app.request(`${base}/v1/invoices/${((await res.json()) as Json).latest_invoice}`, get)
    ).json()) as Json;
    expect(invoice.lines.data).toHaveLength(1);
    expect(invoice.amount_paid).toBe(10000);
  });

  it("cancels, hides canceled subscriptions from the default list and refuses changes after", async () => {
    const sub = await subscribe();
    const del = await app.request(`${base}/v1/subscriptions/${sub.id}`, { method: "DELETE", ...get });
    const canceled = (await del.json()) as Json;
    expect(canceled.status).toBe("canceled");
    expect(canceled.ended_at).toEqual(expect.any(Number));

    const active = (await (await app.request(`${base}/v1/subscriptions?customer=${customer}`, get)).json()) as Json;
    expect(active.data).toHaveLength(0);
    const all = (await (
      await app.request(`${base}/v1/subscriptions?customer=${customer}&status=all`, get)
    ).json()) as Json;
    expect(all.data.map((s: Json) => s.id)).toEqual([sub.id]);

    const update = await app.request(`${base}/v1/subscriptions/${sub.id}`, form({ cancel_at_period_end: "true" }));
    expect(update.status).toBe(400);
    expect(await eventTypes()).toContain("customer.subscription.deleted");
  });

  it("lists invoices by customer and subscription, newest first", async () => {
    const first = await subscribe();
    const second = await subscribe(yearly);
    const byCustomer = (await (await app.request(`${base}/v1/invoices?customer=${customer}`, get)).json()) as Json;
    expect(byCustomer.data.map((inv: Json) => inv.id)).toEqual([second.latest_invoice, first.latest_invoice]);
    const bySub = (await (await app.request(`${base}/v1/invoices?subscription=${first.id}`, get)).json()) as Json;
    expect(bySub.data.map((inv: Json) => inv.id)).toEqual([first.latest_invoice]);
  });

  it("subscribes to a recurring price from seed config", async () => {
    seedFromConfig(store, base, {
      products: [{ name: "Club" }],
      prices: [
        { id: "price_club", product_name: "Club", currency: "usd", unit_amount: 700, recurring: { interval: "week" } },
      ],
    });
    const sub = await subscribe("price_club");
    const item = sub.items.data[0];
    expect(item.price.recurring.interval).toBe("week");
    expect(item.current_period_end - item.current_period_start).toBe(7 * 24 * 60 * 60);
  });
});
