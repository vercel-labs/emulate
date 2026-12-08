import { createHmac } from "crypto";

export interface WebhookSubscription {
  id: number;
  url: string;
  events: string[];
  active: boolean;
  secret?: string;
  owner: string;
  repo?: string;
  /** The redirect policy this subscription uses, kept so a redelivery treats redirects the same way. */
  redirect?: WebhookRedirectPolicy;
}

export interface WebhookDelivery {
  id: number;
  hook_id: number;
  event: string;
  action?: string;
  payload: unknown;
  status_code: number | null;
  delivered_at: string;
  duration: number | null;
  success: boolean;
  redelivery_of?: number;
  redelivery_count?: number;
  /** The policy the attempt used, recorded when redirects were not followed, so a redelivery keeps refusing them. */
  redirect?: WebhookRedirectPolicy;
}

export interface WebhookHeaderContext {
  event: string;
  action?: string;
  body: string;
  subscription: Readonly<WebhookSubscription>;
  deliveryId: number;
}

export type WebhookHeaderFactory = (context: WebhookHeaderContext) => Record<string, string>;

/**
 * `redirect` decides how the delivery request treats a redirect. The default follows it, which suits receivers
 * that move their own endpoint. A receiver that must never be bounced to an unvalidated destination (for example
 * Slack app event subscriptions) passes `manual`, so the redirect is recorded as the delivery result instead.
 * The policy is kept on the subscription and the delivery, so a redelivery refuses redirects just as the first
 * attempt did.
 */
export type WebhookRedirectPolicy = "follow" | "manual";

export interface WebhookDispatchOptions {
  redirect?: WebhookRedirectPolicy;
}

const MAX_DELIVERIES = 1000;

function githubHeaders({ event, body, subscription, deliveryId }: WebhookHeaderContext): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-GitHub-Event": event,
    "X-GitHub-Delivery": String(deliveryId),
  };

  if (subscription.secret) {
    const hmac = createHmac("sha256", subscription.secret).update(body).digest("hex");
    headers["X-Hub-Signature-256"] = `sha256=${hmac}`;
  }

  return headers;
}

export class WebhookDispatcher {
  constructor(private readonly options: { signal?: AbortSignal; neutral?: boolean } = {}) {
    if (options.neutral) this.headerFactory = () => ({ "Content-Type": "application/json" });
  }
  private subscriptions: WebhookSubscription[] = [];
  private deliveries: WebhookDelivery[] = [];
  private subscriptionIdCounter = 1;
  private deliveryIdCounter = 1;
  private headerFactory: WebhookHeaderFactory = githubHeaders;

  setHeaderFactory(factory: WebhookHeaderFactory): void {
    this.headerFactory = factory;
  }

  register(sub: Omit<WebhookSubscription, "id"> & { id?: number }): WebhookSubscription {
    const { id: explicitId, ...rest } = sub;
    const id = explicitId !== undefined ? explicitId : this.subscriptionIdCounter++;
    if (id >= this.subscriptionIdCounter) {
      this.subscriptionIdCounter = id + 1;
    }
    const subscription: WebhookSubscription = { ...rest, id };
    this.subscriptions.push(subscription);
    return subscription;
  }

  unregister(id: number): boolean {
    const idx = this.subscriptions.findIndex((s) => s.id === id);
    if (idx === -1) return false;
    this.subscriptions.splice(idx, 1);
    return true;
  }

  getSubscription(id: number): WebhookSubscription | undefined {
    return this.subscriptions.find((s) => s.id === id);
  }

  getSubscriptions(owner?: string, repo?: string): WebhookSubscription[] {
    return this.subscriptions.filter((s) => {
      if (owner && s.owner !== owner) return false;
      if (repo !== undefined && s.repo !== repo) return false;
      return true;
    });
  }

  updateSubscription(
    id: number,
    data: Partial<Pick<WebhookSubscription, "url" | "events" | "active" | "secret">>,
  ): WebhookSubscription | undefined {
    const sub = this.subscriptions.find((s) => s.id === id);
    if (!sub) return undefined;
    Object.assign(sub, data);
    return sub;
  }

  async dispatch(
    event: string,
    action: string | undefined,
    payload: unknown,
    owner: string,
    repo?: string,
    options: WebhookDispatchOptions = {},
  ): Promise<void> {
    const matchingSubs = this.subscriptions.filter((s) => {
      if (!s.active) return false;
      if (s.owner !== owner) return false;
      if (repo !== undefined) {
        if (s.repo !== repo) return false;
      } else if (s.repo !== undefined) {
        return false;
      }
      return event === "ping" || s.events.includes("*") || s.events.includes(event);
    });

    for (const sub of matchingSubs) {
      await this.deliver(sub, event, action, payload, options);
    }
  }

  async redeliver(
    deliveryId: number,
    options: { headers?: Record<string, string> } = {},
  ): Promise<WebhookDelivery | undefined> {
    const original = this.deliveries.find((delivery) => delivery.id === deliveryId);
    if (!original) return undefined;
    const sub = this.getSubscription(original.hook_id);
    if (!sub?.active) return undefined;
    const policy = original.redirect ?? sub.redirect;
    return this.deliver(sub, original.event, original.action, original.payload, {
      headers: options.headers,
      redelivery_of: original.id,
      redelivery_count: (original.redelivery_count ?? 0) + 1,
      ...(policy ? { redirect: policy } : {}),
    });
  }

  private async deliver(
    sub: WebhookSubscription,
    event: string,
    action: string | undefined,
    payload: unknown,
    options: {
      headers?: Record<string, string>;
      redelivery_of?: number;
      redelivery_count?: number;
      redirect?: WebhookRedirectPolicy;
    } = {},
  ): Promise<WebhookDelivery> {
    const body = JSON.stringify(payload);
    // A caller that states a policy fixes it for the subscription, so later redeliveries keep the same stance.
    if (options.redirect) sub.redirect = options.redirect;
    const redirect = options.redirect ?? sub.redirect ?? "follow";
    const delivery: WebhookDelivery = {
      id: this.deliveryIdCounter++,
      hook_id: sub.id,
      event,
      action,
      payload: body === undefined ? undefined : JSON.parse(body),
      status_code: null,
      delivered_at: new Date().toISOString(),
      duration: null,
      success: false,
      ...(options.redelivery_of !== undefined
        ? { redelivery_of: options.redelivery_of, redelivery_count: options.redelivery_count }
        : {}),
      ...(redirect === "manual" ? { redirect } : {}),
    };

    // Reserve the attempt before sending so concurrent retries can see it.
    this.deliveries.push(delivery);
    if (this.deliveries.length > MAX_DELIVERIES) {
      this.deliveries.splice(0, this.deliveries.length - MAX_DELIVERIES);
    }

    try {
      const headers = {
        ...this.headerFactory({ event, action, body, subscription: sub, deliveryId: delivery.id }),
        ...options.headers,
      };
      const start = Date.now();
      const response = await fetch(sub.url, {
        method: "POST",
        headers,
        body,
        redirect,
        signal: this.options.signal
          ? AbortSignal.any([this.options.signal, AbortSignal.timeout(10000)])
          : AbortSignal.timeout(10000),
      });
      delivery.duration = Date.now() - start;
      delivery.status_code = response.status;
      delivery.success = response.ok;
    } catch {
      delivery.duration = 0;
      delivery.success = false;
    }
    return delivery;
  }

  getDeliveries(hookId?: number): WebhookDelivery[] {
    if (hookId !== undefined) {
      return this.deliveries.filter((d) => d.hook_id === hookId);
    }
    return [...this.deliveries];
  }

  clear(): void {
    this.subscriptions.length = 0;
    this.deliveries.length = 0;
    this.subscriptionIdCounter = 1;
    this.deliveryIdCounter = 1;
  }
}
