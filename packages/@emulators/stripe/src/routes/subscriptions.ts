import type { RouteContext, Store, WebhookDispatcher } from "@emulators/core";
import { getStripeStore, type StripeStore } from "../store.js";
import {
  stripeId,
  toUnixTimestamp,
  parseStripeBody,
  stripeError,
  stripeList,
  applyExpand,
  parseExpand,
} from "../helpers.js";
import { changedAttributes, dispatchStripeEvent } from "../events.js";
import { formatCustomer, formatPaymentIntent } from "../formatters.js";
import { formatPrice } from "./prices.js";
import { formatInvoice, formatInvoicePayment } from "./invoices.js";
import type { StripeInvoiceLine, StripePrice, StripeSubscription } from "../entities.js";

function formatSubscription(ss: StripeStore, sub: StripeSubscription) {
  const price = ss.prices.findOneBy("stripe_id", sub.price_id);
  const formattedPrice = price ? formatPrice(price) : null;
  return {
    id: sub.stripe_id,
    object: "subscription" as const,
    customer: sub.customer_id,
    status: sub.status,
    billing_cycle_anchor: sub.billing_cycle_anchor,
    cancel_at: sub.cancel_at_period_end ? sub.current_period_end : null,
    cancel_at_period_end: sub.cancel_at_period_end,
    canceled_at: sub.canceled_at,
    cancellation_details: { comment: null, feedback: null, reason: sub.canceled_at ? "cancellation_requested" : null },
    collection_method: "charge_automatically",
    currency: price?.currency ?? "usd",
    default_payment_method: sub.default_payment_method,
    ended_at: sub.ended_at,
    items: {
      object: "list" as const,
      data: [
        {
          id: sub.item_id,
          object: "subscription_item" as const,
          created: toUnixTimestamp(sub.created_at),
          current_period_start: sub.current_period_start,
          current_period_end: sub.current_period_end,
          metadata: {},
          price: formattedPrice,
          quantity: sub.quantity,
          subscription: sub.stripe_id,
        },
      ],
      has_more: false,
      total_count: 1,
      url: `/v1/subscription_items?subscription=${sub.stripe_id}`,
    },
    latest_invoice: sub.latest_invoice_id,
    metadata: sub.metadata,
    start_date: toUnixTimestamp(sub.created_at),
    created: toUnixTimestamp(sub.created_at),
    livemode: false,
  };
}

/** The end of the billing period that starts at `start`, by the price's interval. */
function periodEnd(price: StripePrice, start: number): number {
  const end = new Date(start * 1000);
  const count = price.recurring?.interval_count ?? 1;
  switch (price.recurring?.interval) {
    case "day":
      end.setUTCDate(end.getUTCDate() + count);
      break;
    case "week":
      end.setUTCDate(end.getUTCDate() + 7 * count);
      break;
    case "year":
      end.setUTCFullYear(end.getUTCFullYear() + count);
      break;
    default:
      end.setUTCMonth(end.getUTCMonth() + count);
  }
  return Math.floor(end.getTime() / 1000);
}

/**
 * Invoices the lines and pays the invoice at once, as a subscription on `charge_automatically` does: the invoice, its
 * payment intent, charge and invoice payment, with their events in the order Stripe sends them.
 */
async function invoiceAndPay(
  ss: StripeStore,
  webhooks: WebhookDispatcher,
  store: Store,
  sub: StripeSubscription,
  billingReason: "subscription_create" | "subscription_update",
  lines: StripeInvoiceLine[],
  currency: string,
) {
  const amount = Math.max(
    lines.reduce((sum, line) => sum + line.amount, 0),
    0,
  );
  const pi =
    amount > 0
      ? ss.paymentIntents.insert({
          stripe_id: stripeId("pi"),
          amount,
          currency,
          status: "succeeded",
          customer_id: sub.customer_id,
          description: billingReason === "subscription_create" ? "Subscription creation" : "Subscription update",
          payment_method: sub.default_payment_method,
          metadata: {},
        })
      : undefined;
  const invoice = ss.invoices.insert({
    stripe_id: stripeId("in"),
    customer_id: sub.customer_id,
    subscription_id: sub.stripe_id,
    status: "paid",
    billing_reason: billingReason,
    currency,
    lines,
    amount_due: amount,
    amount_paid: amount,
    payment_intent_id: pi?.stripe_id ?? null,
    metadata: {},
  });
  if (pi) {
    ss.charges.insert({
      stripe_id: stripeId("ch"),
      amount,
      currency,
      status: "succeeded",
      customer_id: sub.customer_id,
      payment_intent_id: pi.stripe_id,
      description: pi.description,
      metadata: {},
    });
    const payment = ss.invoicePayments.insert({
      stripe_id: stripeId("inpay"),
      invoice_id: invoice.stripe_id,
      payment_intent_id: pi.stripe_id,
      amount_requested: amount,
      amount_paid: amount,
      currency,
      status: "paid",
    });
    await dispatchStripeEvent(webhooks, store, "payment_intent.succeeded", formatPaymentIntent(pi));
    await dispatchStripeEvent(webhooks, store, "invoice_payment.paid", formatInvoicePayment(payment));
  }
  const formatted = formatInvoice(ss, invoice);
  for (const type of ["invoice.created", "invoice.finalized", "invoice.paid", "invoice.payment_succeeded"]) {
    await dispatchStripeEvent(webhooks, store, type, formatted);
  }
  return invoice;
}

function readItemPrice(body: Record<string, unknown>): string | undefined {
  const items = body.items;
  const first = Array.isArray(items) ? items[0] : undefined;
  if (!first || typeof first !== "object") return undefined;
  const price = (first as Record<string, unknown>).price;
  return typeof price === "string" ? price : undefined;
}

export function subscriptionRoutes({ app, store, webhooks }: RouteContext): void {
  const ss = getStripeStore(store);
  const format = (sub: StripeSubscription) => formatSubscription(ss, sub);

  const expandResolvers = {
    customer: (id: string) => {
      const customer = ss.customers.findOneBy("stripe_id", id);
      return customer ? formatCustomer(customer) : undefined;
    },
    latest_invoice: (id: string) => {
      const invoice = ss.invoices.findOneBy("stripe_id", id);
      return invoice ? formatInvoice(ss, invoice) : undefined;
    },
  };

  app.post("/v1/subscriptions", async (c) => {
    const body = await parseStripeBody(c);
    const customerId = body.customer as string | undefined;
    if (!customerId || !ss.customers.findOneBy("stripe_id", customerId)) {
      return stripeError(
        c,
        400,
        "invalid_request_error",
        `No such customer: '${customerId ?? ""}'`,
        "resource_missing",
        "customer",
      );
    }
    const priceId = readItemPrice(body);
    const price = priceId ? ss.prices.findOneBy("stripe_id", priceId) : undefined;
    if (!price) {
      return stripeError(
        c,
        400,
        "invalid_request_error",
        `No such price: '${priceId ?? ""}'`,
        "resource_missing",
        "items[0][price]",
      );
    }
    if (!price.recurring) {
      return stripeError(
        c,
        400,
        "invalid_request_error",
        "The price specified is set to `type=one_time` but this field only accepts prices with `type=recurring`.",
        undefined,
        "items[0][price]",
      );
    }
    const start = Math.floor(Date.now() / 1000);
    const sub = ss.subscriptions.insert({
      stripe_id: stripeId("sub"),
      customer_id: customerId,
      status: "active",
      item_id: stripeId("si"),
      price_id: price.stripe_id,
      quantity: 1,
      current_period_start: start,
      current_period_end: periodEnd(price, start),
      billing_cycle_anchor: start,
      cancel_at_period_end: false,
      canceled_at: null,
      ended_at: null,
      default_payment_method: (body.default_payment_method as string) ?? null,
      latest_invoice_id: null,
      metadata: (body.metadata as Record<string, string>) ?? {},
    });
    await dispatchStripeEvent(webhooks, store, "customer.subscription.created", format(sub));
    const invoice = await invoiceAndPay(
      ss,
      webhooks,
      store,
      sub,
      "subscription_create",
      [
        {
          id: stripeId("il"),
          amount: price.unit_amount ?? 0,
          description: `1 × ${price.product_id}`,
          price_id: price.stripe_id,
          proration: false,
          period: { start: sub.current_period_start, end: sub.current_period_end },
        },
      ],
      price.currency,
    );
    const created = ss.subscriptions.update(sub.id, { latest_invoice_id: invoice.stripe_id }) ?? sub;
    return c.json(applyExpand(format(created), parseExpand(c), expandResolvers));
  });

  app.get("/v1/subscriptions/:id", (c) => {
    const sub = ss.subscriptions.findOneBy("stripe_id", c.req.param("id"));
    if (!sub)
      return stripeError(
        c,
        404,
        "invalid_request_error",
        `No such subscription: '${c.req.param("id")}'`,
        "resource_missing",
      );
    return c.json(applyExpand(format(sub), parseExpand(c), expandResolvers));
  });

  app.get("/v1/subscriptions", (c) => {
    let items = ss.subscriptions.all();
    const customerId = c.req.query("customer");
    const price = c.req.query("price");
    const status = c.req.query("status");
    if (customerId) items = items.filter((sub) => sub.customer_id === customerId);
    if (price) items = items.filter((sub) => sub.price_id === price);
    // Stripe lists every status but canceled unless a status (or `all`) is asked for.
    if (status !== "all") items = items.filter((sub) => (status ? sub.status === status : sub.status !== "canceled"));
    return stripeList(c, items, "/v1/subscriptions", format);
  });

  app.post("/v1/subscriptions/:id", async (c) => {
    const sub = ss.subscriptions.findOneBy("stripe_id", c.req.param("id"));
    if (!sub)
      return stripeError(
        c,
        404,
        "invalid_request_error",
        `No such subscription: '${c.req.param("id")}'`,
        "resource_missing",
      );
    if (sub.status === "canceled") {
      return stripeError(
        c,
        400,
        "invalid_request_error",
        "A canceled subscription can only update its cancellation_details and metadata.",
      );
    }
    const body = await parseStripeBody(c);
    const before = format(sub);
    const patch: Partial<StripeSubscription> = {};
    if (body.cancel_at_period_end !== undefined) {
      const cancels = body.cancel_at_period_end === true || body.cancel_at_period_end === "true";
      patch.cancel_at_period_end = cancels;
      patch.canceled_at = cancels ? Math.floor(Date.now() / 1000) : null;
    }
    if (typeof body.default_payment_method === "string") patch.default_payment_method = body.default_payment_method;
    if (body.metadata && typeof body.metadata === "object") {
      patch.metadata = { ...sub.metadata, ...(body.metadata as Record<string, string>) };
    }

    const priceId = readItemPrice(body);
    const newPrice = priceId ? ss.prices.findOneBy("stripe_id", priceId) : undefined;
    if (priceId && !newPrice?.recurring) {
      return stripeError(
        c,
        400,
        "invalid_request_error",
        `No such price: '${priceId}'`,
        "resource_missing",
        "items[0][price]",
      );
    }
    const oldPrice = ss.prices.findOneBy("stripe_id", sub.price_id);
    const anchor = body.billing_cycle_anchor;
    const anchorNow =
      anchor === "now" ||
      (typeof anchor === "object" && anchor !== null && (anchor as Record<string, unknown>).type === "now");
    // A new interval always restarts the period, as it does on Stripe.
    const restarts =
      newPrice !== undefined &&
      (anchorNow ||
        newPrice.recurring?.interval !== oldPrice?.recurring?.interval ||
        newPrice.recurring?.interval_count !== oldPrice?.recurring?.interval_count);
    const now = Math.floor(Date.now() / 1000);
    if (newPrice) {
      patch.price_id = newPrice.stripe_id;
      if (restarts) {
        patch.billing_cycle_anchor = now;
        patch.current_period_start = now;
        patch.current_period_end = periodEnd(newPrice, now);
      }
    }
    const updated = ss.subscriptions.update(sub.id, patch) ?? sub;

    let latest = updated;
    if (newPrice && restarts) {
      // The unused time of the old price comes back as a credit line unless proration is turned off.
      const unusedShare =
        Math.max(0, sub.current_period_end - now) / Math.max(1, sub.current_period_end - sub.current_period_start);
      const credit = body.proration_behavior === "none" ? 0 : Math.round((oldPrice?.unit_amount ?? 0) * unusedShare);
      const lines: StripeInvoiceLine[] = [
        ...(credit > 0
          ? [
              {
                id: stripeId("il"),
                amount: -credit,
                description: `Unused time on ${oldPrice?.product_id ?? sub.price_id}`,
                price_id: sub.price_id,
                proration: true,
                period: { start: now, end: sub.current_period_end },
              },
            ]
          : []),
        {
          id: stripeId("il"),
          amount: newPrice.unit_amount ?? 0,
          description: `1 × ${newPrice.product_id}`,
          price_id: newPrice.stripe_id,
          proration: false,
          period: { start: updated.current_period_start, end: updated.current_period_end },
        },
      ];
      const invoice = await invoiceAndPay(
        ss,
        webhooks,
        store,
        updated,
        "subscription_update",
        lines,
        newPrice.currency,
      );
      latest = ss.subscriptions.update(sub.id, { latest_invoice_id: invoice.stripe_id }) ?? updated;
    }
    const after = format(latest);
    await dispatchStripeEvent(webhooks, store, "customer.subscription.updated", after, {
      previousAttributes: changedAttributes(before, after),
    });
    return c.json(applyExpand(after, parseExpand(c), expandResolvers));
  });

  app.delete("/v1/subscriptions/:id", async (c) => {
    const sub = ss.subscriptions.findOneBy("stripe_id", c.req.param("id"));
    if (!sub)
      return stripeError(
        c,
        404,
        "invalid_request_error",
        `No such subscription: '${c.req.param("id")}'`,
        "resource_missing",
      );
    const now = Math.floor(Date.now() / 1000);
    const canceled =
      ss.subscriptions.update(sub.id, {
        status: "canceled",
        canceled_at: sub.canceled_at ?? now,
        ended_at: now,
        cancel_at_period_end: false,
      }) ?? sub;
    await dispatchStripeEvent(webhooks, store, "customer.subscription.deleted", format(canceled));
    return c.json(format(canceled));
  });
}
