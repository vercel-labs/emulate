import type { Store, WebhookDispatcher } from "@emulators/core";
import type { StripeEventPayload } from "./entities.js";
import { stripeId } from "./helpers.js";
import { getStripeStore } from "./store.js";

/** API version the Stripe skill tells SDK clients to send. */
export const STRIPE_API_VERSION = "2024-12-18.acacia";

export function changedAttributes(before: object, after: object): Record<string, unknown> | undefined {
  const previous: Record<string, unknown> = {};
  const beforeRecord = before as Record<string, unknown>;
  const afterRecord = after as Record<string, unknown>;
  for (const key of Object.keys(afterRecord)) {
    if (JSON.stringify(beforeRecord[key]) !== JSON.stringify(afterRecord[key])) {
      previous[key] = beforeRecord[key];
    }
  }
  return Object.keys(previous).length > 0 ? previous : undefined;
}

function pendingWebhooks(webhooks: WebhookDispatcher, type: string): number {
  return webhooks.getSubscriptions("stripe").filter((sub) => {
    if (!sub.active) return false;
    return sub.events.includes("*") || sub.events.includes(type);
  }).length;
}

export function formatStripeEvent(
  type: string,
  object: unknown,
  options: {
    pendingWebhooks?: number;
    previousAttributes?: Record<string, unknown>;
  } = {},
): StripeEventPayload {
  const event: StripeEventPayload = {
    id: stripeId("evt"),
    object: "event",
    api_version: STRIPE_API_VERSION,
    created: Math.floor(Date.now() / 1000),
    data: { object },
    livemode: false,
    pending_webhooks: options.pendingWebhooks ?? 0,
    request: {
      id: stripeId("req"),
      idempotency_key: null,
    },
    type,
  };
  if (options.previousAttributes && Object.keys(options.previousAttributes).length > 0) {
    event.data.previous_attributes = options.previousAttributes;
  }
  return event;
}

export async function dispatchStripeEvent(
  webhooks: WebhookDispatcher,
  store: Store,
  type: string,
  object: unknown,
  options: { previousAttributes?: Record<string, unknown> } = {},
): Promise<StripeEventPayload> {
  const event = formatStripeEvent(type, object, {
    pendingWebhooks: pendingWebhooks(webhooks, type),
    previousAttributes: options.previousAttributes,
  });
  getStripeStore(store).events.insert({
    stripe_id: event.id,
    type: event.type,
    payload: event,
  });
  await webhooks.dispatch(type, undefined, event, "stripe");
  return event;
}
