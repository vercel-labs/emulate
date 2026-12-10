import { createHmac } from "crypto";
import type { LookupOptions } from "node:dns";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";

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
  /**
   * Restricts the addresses the subscription may reach. Without it the subscription keeps the plain fetch
   * transport, so emulators that address receivers by name see no change.
   */
  egress?: WebhookEgressPolicy;
}

/** One address a subscription hostname resolved to before a connection opened. */
export interface WebhookResolvedAddress {
  address: string;
  family: number;
}

/** Resolves a subscription hostname to every address it answers with. */
export type WebhookAddressResolver = (hostname: string) => Promise<WebhookResolvedAddress[]>;

/**
 * Decides whether a subscription may connect to one resolved address. The dispatcher asks about every address
 * the hostname answered with, so a name that also points at a blocked address never receives the payload.
 */
export interface WebhookEgressPolicy {
  /**
   * The target URL is passed so a policy can match the exact origin (scheme, host, and port) rather than the
   * hostname alone, which would let any scheme or port reach a host that was allowlisted for another one.
   */
  allowsAddress(url: URL, address: string): boolean;
}

export interface WebhookTransportRequest {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body?: string;
  /** The validated address this attempt connects to, even when the hostname resolves elsewhere later. */
  address: WebhookResolvedAddress;
  signal: AbortSignal;
}

export interface WebhookTransportResponse {
  status: number;
  ok: boolean;
  /** Present when the receiver answered with a redirect the dispatcher may still follow. */
  location?: string;
}

/** Sends one delivery attempt to the pinned address of a validated subscription. */
export type WebhookTransport = (request: WebhookTransportRequest) => Promise<WebhookTransportResponse>;

export interface WebhookDispatcherOptions {
  signal?: AbortSignal;
  neutral?: boolean;
  /** Replaces DNS resolution for tests and for runtimes that supply their own resolver. */
  resolver?: WebhookAddressResolver;
  /** Replaces the HTTP client for tests and for runtimes that supply their own transport. */
  transport?: WebhookTransport;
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

/** One pinned callback delivery that does not need a registered subscription. */
export interface WebhookPinnedRequestOptions {
  url: URL;
  method?: string;
  headers: Record<string, string>;
  body?: string;
  policy: WebhookEgressPolicy;
  redirect?: WebhookRedirectPolicy;
  timeoutMs?: number;
}

const MAX_DELIVERIES = 1000;
const MAX_REDIRECTS = 20;
const DELIVERY_TIMEOUT_MS = 10_000;

function bareHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, "");
}

/** RFC 6761 reserves `localhost` and every `.localhost` name for the loopback interface. */
function isLocalhostName(hostname: string): boolean {
  const host = bareHostname(hostname).replace(/\.$/, "");
  return host === "localhost" || host.endsWith(".localhost");
}

/**
 * Both loopback families are returned so a receiver that only listens on one of them is still reached; the
 * dispatcher falls back to the next validated address when a connection fails.
 */
const LOOPBACK_ADDRESSES: ReadonlyArray<WebhookResolvedAddress> = [
  { address: "127.0.0.1", family: 4 },
  { address: "::1", family: 6 },
];

/** Resolution happens per attempt, so a delivery revalidates the name every time it retries. */
const resolveWithDns: WebhookAddressResolver = async (hostname) => {
  const host = bareHostname(hostname);
  const family = isIP(host);
  if (family !== 0) return [{ address: host, family }];
  // System resolvers commonly answer ENOTFOUND for arbitrary `.localhost` names, so answer them here.
  if (isLocalhostName(host)) return LOOPBACK_ADDRESSES.map((entry) => ({ ...entry }));
  const resolved = await lookup(host, { all: true });
  return resolved.map((entry) => ({ address: entry.address, family: entry.family }));
};

/**
 * Sends the attempt over `http`/`https` with a lookup that answers only with the validated address, so the
 * connection cannot land on a different address than the one the policy approved. TLS still names the
 * subscription host, which keeps certificate validation and SNI intact. A direct connection is used for each
 * attempt because a pooled socket is keyed by host and port only: a reused socket would skip the lookup and
 * could keep an address the current attempt did not validate.
 */
const sendPinnedRequest: WebhookTransport = (request) =>
  new Promise((resolve, reject) => {
    const send = request.url.protocol === "https:" ? httpsRequest : httpRequest;
    const hostname = bareHostname(request.url.hostname);
    const pinned = request.address;
    const pinnedLookup: LookupFunction = (_host, options: LookupOptions, callback) => {
      if (options.all) callback(null, [{ address: pinned.address, family: pinned.family }]);
      else callback(null, pinned.address, pinned.family);
    };
    const headers = { ...request.headers };
    if (request.body !== undefined && !Object.keys(headers).some((name) => name.toLowerCase() === "content-length")) {
      headers["Content-Length"] = String(Buffer.byteLength(request.body));
    }

    const req = send(
      {
        protocol: request.url.protocol,
        hostname,
        port: request.url.port ? Number(request.url.port) : undefined,
        path: `${request.url.pathname}${request.url.search}`,
        method: request.method,
        headers,
        lookup: pinnedLookup,
        // A one-off agent opens a fresh socket for this attempt, so the pinned lookup always runs.
        agent: false,
        signal: request.signal,
        ...(request.url.protocol === "https:" && isIP(hostname) === 0 ? { servername: hostname } : {}),
      },
      (response) => {
        // The emulator records the result, so the body is discarded rather than buffered.
        response.resume();
        const status = response.statusCode ?? 0;
        const location = response.headers.location;
        resolve({
          status,
          ok: status >= 200 && status < 300,
          ...(location ? { location } : {}),
        });
      },
    );
    req.once("error", reject);
    req.end(request.body);
  });

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/**
 * Tries each address the policy already approved until one connection succeeds. A refused or unreachable
 * address (for example the family a local receiver is not listening on) does not stop the attempt from
 * reaching the next one; an HTTP response is always a result, so only connection failures fall through.
 */
async function sendToValidatedAddress(
  transport: WebhookTransport,
  request: Omit<WebhookTransportRequest, "address">,
  addresses: readonly WebhookResolvedAddress[],
): Promise<WebhookTransportResponse> {
  let lastError: unknown;
  for (const address of addresses) {
    try {
      return await transport({ ...request, address });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`no reachable address for ${request.url.hostname}`);
}

/** Settles a lookup with the signal so a stalled resolver cannot outlive the delivery timeout. */
async function resolveWithinSignal<T>(lookup: Promise<T>, signal: AbortSignal): Promise<T> {
  const reason = (): Error =>
    signal.reason instanceof Error ? signal.reason : new Error("The callback address lookup was aborted.");
  if (signal.aborted) throw reason();

  let onAbort = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(reason());
    signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    return await Promise.race([lookup, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

const BLOCKED_CALLBACK_HOSTS = new Set(["metadata", "metadata.google.internal"]);

/** Only absolute HTTP(S) URLs without embedded credentials can receive callbacks. */
export function parseCallbackHttpUrl(value: unknown): URL | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (url.username || url.password) return undefined;
    if (!url.hostname) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

function ipv4Octets(host: string): number[] | undefined {
  const parts = host.split(".");
  if (parts.length !== 4) return undefined;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  return octets.every((value) => Number.isInteger(value) && value >= 0 && value <= 255) ? octets : undefined;
}

function ipv6Part(part: string): number[] | undefined {
  if (!part) return [];
  const groups: number[] = [];
  for (const group of part.split(":")) {
    if (group.includes(".")) {
      const octets = ipv4Octets(group);
      if (!octets) return undefined;
      groups.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined;
    groups.push(parseInt(group, 16));
  }
  return groups;
}

function ipv6Groups(host: string): number[] | undefined {
  const halves = host.split("::");
  if (halves.length > 2) return undefined;
  const head = ipv6Part(halves[0] ?? "");
  if (!head) return undefined;
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  const tail = ipv6Part(halves[1] ?? "");
  if (!tail) return undefined;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return undefined;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

function ipv4MappedOctets(groups: readonly number[]): number[] | undefined {
  if (!groups.slice(0, 5).every((group) => group === 0) || groups[5] !== 0xffff) return undefined;
  const high = groups[6];
  const low = groups[7];
  if (high === undefined || low === undefined) return undefined;
  return [high >> 8, high & 0xff, low >> 8, low & 0xff];
}

function isLoopbackIpv4(octets: readonly number[]): boolean {
  return octets[0] === 127;
}

function isBlockedIpv4(octets: readonly number[]): boolean {
  const first = octets[0];
  const second = octets[1];
  if (first === undefined || second === undefined) return true;
  if (first === 0 || first === 10 || first === 127) return true;
  if (first === 100 && second >= 64 && second <= 127) return true;
  if (first === 169 && second === 254) return true;
  if (first === 172 && second >= 16 && second <= 31) return true;
  if (first === 192 && second === 168) return true;
  return first >= 224;
}

function isLoopbackAddress(address: string): boolean {
  const host = bareHostname(address);
  const version = isIP(host);
  if (version === 4) {
    const octets = ipv4Octets(host);
    return octets ? isLoopbackIpv4(octets) : false;
  }
  if (version !== 6) return false;
  const groups = ipv6Groups(host);
  if (!groups) return false;
  const mapped = ipv4MappedOctets(groups);
  if (mapped) return isLoopbackIpv4(mapped);
  return groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1;
}

/** Private, carrier-grade NAT, link-local, metadata, unspecified, multicast, and ULA destinations are refused. */
function isBlockedCallbackAddress(address: string): boolean {
  const host = bareHostname(address);
  if (!host || BLOCKED_CALLBACK_HOSTS.has(host)) return true;
  const version = isIP(host);
  if (version === 4) {
    const octets = ipv4Octets(host);
    return octets ? isBlockedIpv4(octets) : true;
  }
  if (version !== 6) return false;
  const groups = ipv6Groups(host);
  if (!groups) return true;
  const mapped = ipv4MappedOctets(groups);
  if (mapped) return isBlockedIpv4(mapped);
  if (groups.every((group) => group === 0)) return true;
  const first = groups[0]!;
  if ((first & 0xffc0) === 0xfe80) return true;
  if ((first & 0xfe00) === 0xfc00) return true;
  return (first & 0xff00) === 0xff00;
}

function isLoopbackHost(hostname: string): boolean {
  if (isLocalhostName(hostname)) return true;
  const host = bareHostname(hostname);
  return isIP(host) !== 0 && isLoopbackAddress(host);
}

/**
 * The address policy for callback receivers: an allowlisted origin always passes, a receiver named `localhost`,
 * a `.localhost` name, or a loopback literal stays reachable, and every other destination must be a public
 * address. Every resolved address is checked, so a public name that points at a private or metadata address is
 * refused before a connection opens.
 */
export function createCallbackEgressPolicy(allowedOrigins: readonly string[] = []): WebhookEgressPolicy {
  const allowed = new Set(
    allowedOrigins.flatMap((origin) => {
      const parsed = parseCallbackHttpUrl(origin);
      return parsed ? [parsed.origin.toLowerCase()] : [];
    }),
  );

  return {
    allowsAddress(url: URL, address: string): boolean {
      if (allowed.has(url.origin.toLowerCase())) return true;
      if (isLoopbackAddress(address)) return isLoopbackHost(url.hostname);
      return !isBlockedCallbackAddress(address);
    },
  };
}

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
  constructor(private readonly options: WebhookDispatcherOptions = {}) {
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
    data: Partial<Pick<WebhookSubscription, "url" | "events" | "active" | "secret" | "egress">>,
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
      const response = sub.egress
        ? await this.deliverPinned(sub, sub.egress, headers, body, redirect)
        : await this.deliverFetched(sub, headers, body, redirect);
      delivery.duration = Date.now() - start;
      delivery.status_code = response.status;
      delivery.success = response.ok;
    } catch {
      delivery.duration = 0;
      delivery.success = false;
    }
    return delivery;
  }

  private deliverySignal(timeoutMs: number = DELIVERY_TIMEOUT_MS): AbortSignal {
    const timeout = AbortSignal.timeout(timeoutMs);
    return this.options.signal ? AbortSignal.any([this.options.signal, timeout]) : timeout;
  }

  private async resolveAddresses(hostname: string): Promise<WebhookResolvedAddress[]> {
    const resolve = this.options.resolver ?? resolveWithDns;
    const addresses = await resolve(hostname);
    if (addresses.length === 0) throw new Error(`no address for ${hostname}`);
    return addresses;
  }

  /**
   * Reports the first resolved address the policy refuses, so a caller can turn away a request URL before it is
   * stored. An unresolvable or abandoned name is left to the delivery attempt, which refuses to connect without
   * an address.
   */
  async findBlockedAddress(url: URL, policy: WebhookEgressPolicy, signal?: AbortSignal): Promise<string | undefined> {
    let addresses: WebhookResolvedAddress[];
    try {
      const lookup = this.resolveAddresses(url.hostname);
      addresses = signal ? await resolveWithinSignal(lookup, signal) : await lookup;
    } catch {
      return undefined;
    }
    return addresses.find((resolved) => !policy.allowsAddress(url, resolved.address))?.address;
  }

  /**
   * Delivers one request to an address the policy approves without registering a subscription. The hostname is
   * resolved per attempt, every resolved address is checked, and the connection is pinned to an accepted address.
   */
  async sendPinned(options: WebhookPinnedRequestOptions): Promise<WebhookTransportResponse> {
    const transport = this.options.transport ?? sendPinnedRequest;
    const signal = this.deliverySignal(options.timeoutMs);
    const redirect = options.redirect ?? "follow";
    let target = options.url;
    let method = options.method ?? "POST";
    let body: string | undefined = options.body;

    for (let hop = 0; ; hop++) {
      const addresses = await resolveWithinSignal(this.resolveAddresses(target.hostname), signal);
      const refused = addresses.find((address) => !options.policy.allowsAddress(target, address.address));
      if (refused) throw new Error(`blocked egress address for ${target.hostname}`);

      const response = await sendToValidatedAddress(
        transport,
        { url: target, method, headers: options.headers, body, signal },
        addresses,
      );
      if (redirect !== "follow" || !isRedirectStatus(response.status) || !response.location) return response;
      if (hop >= MAX_REDIRECTS) throw new Error(`redirect limit reached for ${options.url.hostname}`);

      target = new URL(response.location, target);
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method !== "GET")) {
        method = "GET";
        body = undefined;
      }
    }
  }

  private async deliverFetched(
    sub: WebhookSubscription,
    headers: Record<string, string>,
    body: string,
    redirect: WebhookRedirectPolicy,
  ): Promise<WebhookTransportResponse> {
    const response = await fetch(sub.url, {
      method: "POST",
      headers,
      body,
      redirect,
      signal: this.deliverySignal(),
    });
    return { status: response.status, ok: response.ok };
  }

  /**
   * Every attempt resolves the hostname again and checks every resolved address before the connection opens, then
   * connects to one of those accepted addresses, trying the next one when a connection fails. Redirects are
   * followed here rather than inside the transport, so a followed hop is validated the same way, and a redelivery
   * repeats the whole check.
   */
  private async deliverPinned(
    sub: WebhookSubscription,
    policy: WebhookEgressPolicy,
    headers: Record<string, string>,
    body: string,
    redirect: WebhookRedirectPolicy,
  ): Promise<WebhookTransportResponse> {
    const transport = this.options.transport ?? sendPinnedRequest;
    const signal = this.deliverySignal();
    let target = new URL(sub.url);
    let method = "POST";
    let payload: string | undefined = body;

    for (let hop = 0; ; hop++) {
      const addresses = await this.resolveAddresses(target.hostname);
      const refused = addresses.find((address) => !policy.allowsAddress(target, address.address));
      if (refused) throw new Error(`blocked egress address for ${target.hostname}`);

      const response = await sendToValidatedAddress(
        transport,
        { url: target, method, headers, body: payload, signal },
        addresses,
      );
      if (redirect !== "follow" || !isRedirectStatus(response.status) || !response.location) return response;
      if (hop >= MAX_REDIRECTS) throw new Error(`redirect limit reached for ${sub.url}`);

      target = new URL(response.location, target);
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method !== "GET")) {
        method = "GET";
        payload = undefined;
      }
    }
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
