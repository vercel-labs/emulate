import type { Entity } from "@emulators/core";

export interface StripeCustomer extends Entity {
  stripe_id: string;
  email: string | null;
  name: string | null;
  description: string | null;
  metadata: Record<string, string>;
}

export interface StripeProduct extends Entity {
  stripe_id: string;
  name: string;
  description: string | null;
  active: boolean;
  metadata: Record<string, string>;
}

export interface StripePrice extends Entity {
  stripe_id: string;
  product_id: string;
  currency: string;
  unit_amount: number | null;
  type: "one_time" | "recurring";
  recurring?: StripeRecurring | null;
  active: boolean;
  metadata: Record<string, string>;
}

export interface StripeRecurring {
  interval: "day" | "week" | "month" | "year";
  interval_count: number;
}

export type PaymentIntentStatus =
  | "requires_payment_method"
  | "requires_confirmation"
  | "requires_action"
  | "processing"
  | "succeeded"
  | "canceled";

export interface StripePaymentIntent extends Entity {
  stripe_id: string;
  amount: number;
  currency: string;
  status: PaymentIntentStatus;
  customer_id: string | null;
  description: string | null;
  payment_method: string | null;
  metadata: Record<string, string>;
}

export interface StripeCharge extends Entity {
  stripe_id: string;
  amount: number;
  currency: string;
  status: "succeeded" | "pending" | "failed";
  customer_id: string | null;
  payment_intent_id: string | null;
  description: string | null;
  metadata: Record<string, string>;
}

export interface StripeEventPayload {
  id: string;
  object: "event";
  api_version: string;
  created: number;
  data: {
    object: unknown;
    previous_attributes?: Record<string, unknown>;
  };
  livemode: false;
  pending_webhooks: number;
  request: {
    id: string | null;
    idempotency_key: string | null;
  };
  type: string;
}

export interface StripeEvent extends Entity {
  stripe_id: string;
  type: string;
  payload: StripeEventPayload;
}

export interface StripeCheckoutSession extends Entity {
  stripe_id: string;
  mode: "payment" | "setup" | "subscription";
  status: "open" | "complete" | "expired";
  payment_status: "paid" | "unpaid" | "no_payment_required";
  customer_id: string | null;
  success_url: string | null;
  cancel_url: string | null;
  line_items: Array<{ price: string; quantity: number }>;
  metadata: Record<string, string>;
}

export type SubscriptionStatus = "active" | "past_due" | "incomplete" | "canceled";

export interface StripeSubscription extends Entity {
  stripe_id: string;
  customer_id: string;
  status: SubscriptionStatus;
  item_id: string;
  price_id: string;
  quantity: number;
  current_period_start: number;
  current_period_end: number;
  billing_cycle_anchor: number;
  cancel_at_period_end: boolean;
  canceled_at: number | null;
  ended_at: number | null;
  default_payment_method: string | null;
  latest_invoice_id: string | null;
  metadata: Record<string, string>;
}

export interface StripeInvoiceLine {
  id: string;
  amount: number;
  description: string;
  price_id: string;
  proration: boolean;
  period: { start: number; end: number };
}

export interface StripeInvoice extends Entity {
  stripe_id: string;
  customer_id: string;
  subscription_id: string | null;
  status: "draft" | "open" | "paid";
  billing_reason: "subscription_create" | "subscription_update" | "subscription_cycle";
  currency: string;
  lines: StripeInvoiceLine[];
  amount_due: number;
  amount_paid: number;
  payment_intent_id: string | null;
  metadata: Record<string, string>;
}

export interface StripeInvoicePayment extends Entity {
  stripe_id: string;
  invoice_id: string;
  payment_intent_id: string;
  amount_requested: number;
  amount_paid: number | null;
  currency: string;
  status: "open" | "paid";
}
