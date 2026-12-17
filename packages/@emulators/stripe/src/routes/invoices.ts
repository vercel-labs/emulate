import type { RouteContext } from "@emulators/core";
import { getStripeStore, type StripeStore } from "../store.js";
import { toUnixTimestamp, stripeError, stripeList, applyExpand, parseExpand } from "../helpers.js";
import { formatCustomer } from "../formatters.js";
import type { StripeInvoice, StripeInvoicePayment } from "../entities.js";

export function formatInvoice(ss: StripeStore, inv: StripeInvoice) {
  const subscription = inv.subscription_id ? ss.subscriptions.findOneBy("stripe_id", inv.subscription_id) : undefined;
  const customer = ss.customers.findOneBy("stripe_id", inv.customer_id);
  const total = inv.lines.reduce((sum, line) => sum + line.amount, 0);
  return {
    id: inv.stripe_id,
    object: "invoice" as const,
    customer: inv.customer_id,
    customer_email: customer?.email ?? null,
    customer_name: customer?.name ?? null,
    status: inv.status,
    billing_reason: inv.billing_reason,
    collection_method: "charge_automatically",
    currency: inv.currency,
    subtotal: total,
    total,
    amount_due: inv.amount_due,
    amount_paid: inv.amount_paid,
    amount_remaining: inv.amount_due - inv.amount_paid,
    attempted: inv.payment_intent_id !== null,
    attempt_count: inv.payment_intent_id ? 1 : 0,
    period_start: inv.lines[0]?.period.start ?? toUnixTimestamp(inv.created_at),
    period_end: inv.lines[0]?.period.end ?? toUnixTimestamp(inv.created_at),
    parent: subscription
      ? {
          type: "subscription_details",
          quote_details: null,
          subscription_details: { metadata: subscription.metadata, subscription: subscription.stripe_id },
        }
      : null,
    lines: {
      object: "list" as const,
      data: inv.lines.map((line) => {
        const price = ss.prices.findOneBy("stripe_id", line.price_id);
        return {
          id: line.id,
          object: "line_item" as const,
          amount: line.amount,
          currency: inv.currency,
          description: line.description,
          invoice: inv.stripe_id,
          livemode: false,
          metadata: {},
          parent: inv.subscription_id
            ? {
                type: "subscription_item_details",
                invoice_item_details: null,
                subscription_item_details: {
                  invoice_item: null,
                  proration: line.proration,
                  proration_details: { credited_items: null },
                  subscription: inv.subscription_id,
                  subscription_item: subscription?.item_id ?? null,
                },
              }
            : null,
          period: line.period,
          pricing: {
            type: "price_details",
            price_details: { price: line.price_id, product: price?.product_id ?? null },
            unit_amount_decimal: price?.unit_amount === null || price === undefined ? null : String(price.unit_amount),
          },
          quantity: 1,
          subtotal: line.amount,
        };
      }),
      has_more: false,
      total_count: inv.lines.length,
      url: `/v1/invoices/${inv.stripe_id}/lines`,
    },
    status_transitions: {
      finalized_at: toUnixTimestamp(inv.created_at),
      marked_uncollectible_at: null,
      paid_at: inv.status === "paid" ? toUnixTimestamp(inv.updated_at) : null,
      voided_at: null,
    },
    metadata: inv.metadata,
    created: toUnixTimestamp(inv.created_at),
    livemode: false,
  };
}

export function formatInvoicePayment(payment: StripeInvoicePayment) {
  return {
    id: payment.stripe_id,
    object: "invoice_payment" as const,
    amount_paid: payment.amount_paid,
    amount_requested: payment.amount_requested,
    currency: payment.currency,
    invoice: payment.invoice_id,
    is_default: true,
    livemode: false,
    payment: { type: "payment_intent", payment_intent: payment.payment_intent_id },
    status: payment.status,
    status_transitions: {
      canceled_at: null,
      paid_at: payment.status === "paid" ? toUnixTimestamp(payment.updated_at) : null,
    },
    created: toUnixTimestamp(payment.created_at),
  };
}

export function invoiceRoutes({ app, store }: RouteContext): void {
  const ss = getStripeStore(store);
  const format = (inv: StripeInvoice) => formatInvoice(ss, inv);

  const expandResolvers = {
    customer: (id: string) => {
      const customer = ss.customers.findOneBy("stripe_id", id);
      return customer ? formatCustomer(customer) : undefined;
    },
  };

  app.get("/v1/invoices/:id", (c) => {
    const invoice = ss.invoices.findOneBy("stripe_id", c.req.param("id"));
    if (!invoice)
      return stripeError(
        c,
        404,
        "invalid_request_error",
        `No such invoice: '${c.req.param("id")}'`,
        "resource_missing",
      );
    return c.json(applyExpand(format(invoice), parseExpand(c), expandResolvers));
  });

  app.get("/v1/invoices", (c) => {
    let items = ss.invoices.all();
    const customerId = c.req.query("customer");
    const subscriptionId = c.req.query("subscription");
    const status = c.req.query("status");
    if (customerId) items = items.filter((inv) => inv.customer_id === customerId);
    if (subscriptionId) items = items.filter((inv) => inv.subscription_id === subscriptionId);
    if (status) items = items.filter((inv) => inv.status === status);
    return stripeList(c, items, "/v1/invoices", format);
  });

  app.get("/v1/invoice_payments", (c) => {
    let items = ss.invoicePayments.all();
    const invoiceId = c.req.query("invoice");
    const paymentIntentId = c.req.query("payment[payment_intent]");
    if (invoiceId) items = items.filter((payment) => payment.invoice_id === invoiceId);
    if (paymentIntentId) items = items.filter((payment) => payment.payment_intent_id === paymentIntentId);
    return stripeList(c, items, "/v1/invoice_payments", formatInvoicePayment);
  });

  app.get("/v1/invoice_payments/:id", (c) => {
    const payment = ss.invoicePayments.findOneBy("stripe_id", c.req.param("id"));
    if (!payment)
      return stripeError(
        c,
        404,
        "invalid_request_error",
        `No such invoice_payment: '${c.req.param("id")}'`,
        "resource_missing",
      );
    return c.json(formatInvoicePayment(payment));
  });
}
