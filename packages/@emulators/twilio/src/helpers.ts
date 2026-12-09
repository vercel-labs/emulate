import { createHmac, timingSafeEqual } from "node:crypto";
import type { Context, ContentfulStatusCode } from "@emulators/core";
import type { TwilioAccount } from "./entities.js";
import type { TwilioStore } from "./store.js";

export type TwilioBody = Record<string, string | string[]>;

export async function parseTwilioBody(c: Context): Promise<TwilioBody> {
  const contentType = c.req.header("Content-Type") ?? "";
  const rawText = await c.req.text();
  if (!rawText) return {};

  if (contentType.includes("application/json")) {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    const out: TwilioBody = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (Array.isArray(value)) out[key] = value.map(String);
      else if (value !== undefined && value !== null) out[key] = String(value);
    }
    return out;
  }

  const params = new URLSearchParams(rawText);
  const out: TwilioBody = {};
  for (const [key, value] of params) {
    const existing = out[key];
    if (Array.isArray(existing)) existing.push(value);
    else if (existing !== undefined) out[key] = [existing, value];
    else out[key] = value;
  }
  return out;
}

export function bodyString(body: TwilioBody, key: string): string | undefined {
  const direct = body[key];
  if (Array.isArray(direct)) return direct[0];
  if (direct !== undefined) return direct;

  const lower = key.toLowerCase();
  const found = Object.entries(body).find(([candidate]) => candidate.toLowerCase() === lower);
  if (!found) return undefined;
  return Array.isArray(found[1]) ? found[1][0] : found[1];
}

// A nullable string field is cleared when the request sends an empty value, and left
// alone when the field is absent, matching how Twilio treats an empty URL parameter.
export function bodyNullableString(body: TwilioBody, key: string): string | null | undefined {
  const value = bodyString(body, key);
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

export function bodyStrings(body: TwilioBody, key: string): string[] {
  const value = body[key] ?? body[`${key}[]`];
  if (Array.isArray(value)) return value;
  if (value !== undefined) return [value];
  return [];
}

export function twilioError(c: Context, status: number, message: string, code?: number) {
  return c.json(
    {
      code,
      message,
      more_info: code ? `https://www.twilio.com/docs/errors/${code}` : undefined,
      status,
    },
    status as ContentfulStatusCode,
  );
}

export function decodeBasicAuth(c: Context): { username: string; password: string } | null {
  const header = c.req.header("Authorization") ?? "";
  if (!header.toLowerCase().startsWith("basic ")) return null;
  try {
    const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
    const idx = decoded.indexOf(":");
    if (idx === -1) return null;
    return { username: decoded.slice(0, idx), password: decoded.slice(idx + 1) };
  } catch {
    return null;
  }
}

export function constantTimeEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}

export function requireTwilioAuth(c: Context, ts: TwilioStore): TwilioAccount | Response {
  const auth = decodeBasicAuth(c);
  if (!auth) return twilioError(c, 401, "Authenticate", 20003);

  const account = ts.accounts.findOneBy("sid", auth.username);
  if (account && constantTimeEqual(auth.password, account.auth_token)) return account;

  const key = ts.apiKeys.findOneBy("sid", auth.username);
  if (key && key.active && constantTimeEqual(auth.password, key.secret)) {
    const keyAccount = ts.accounts.findOneBy("sid", key.account_sid);
    if (keyAccount) return keyAccount;
  }

  return twilioError(c, 401, "Authenticate", 20003);
}

export function accountFromParam(c: Context, ts: TwilioStore, authenticated: TwilioAccount): TwilioAccount | Response {
  const accountSid = c.req.param("accountSid");
  const account = ts.accounts.findOneBy("sid", accountSid);
  if (!account) return twilioError(c, 404, "The requested resource was not found", 20404);
  if (account.sid !== authenticated.sid) return twilioError(c, 403, "Account access denied", 20003);
  return account;
}

export function twilioDate(iso: string | null): string | null {
  if (!iso) return null;
  return new Date(iso).toUTCString().replace("GMT", "+0000");
}

export function isoDate(): string {
  return new Date().toISOString();
}

export function normalizeMethod(method: string | undefined): string {
  return (method ?? "POST").toUpperCase();
}

export function normalizePhoneNumber(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.startsWith("whatsapp:")) {
    const number = normalizePhoneNumber(trimmed.slice("whatsapp:".length));
    return number ? `whatsapp:${number}` : null;
  }
  if (/^\+[1-9]\d{6,14}$/.test(trimmed)) return trimmed;
  return null;
}

export function messageSegments(body: string | null): string {
  if (!body) return "0";
  return String(Math.max(1, Math.ceil(body.length / 160)));
}

/**
 * Drops a URL fragment, leaving scheme, host, port, path, and query untouched.
 *
 * Twilio signs the URL its servers request, and HTTP clients never send a fragment, so a
 * StatusCallback like `https://example.test/hook#rp=5xx` must be signed as
 * `https://example.test/hook`. Slicing the string keeps the rest of the URL byte for byte,
 * unlike parsing and re-serializing it.
 */
export function stripUrlFragment(url: string): string {
  const fragmentIndex = url.indexOf("#");
  return fragmentIndex === -1 ? url : url.slice(0, fragmentIndex);
}

export function signTwilioRequest(url: string, params: Record<string, string>, authToken: string): string {
  const sorted = Object.keys(params)
    .sort()
    .map((key) => `${key}${params[key]}`)
    .join("");
  return createHmac("sha1", authToken)
    .update(`${stripUrlFragment(url)}${sorted}`)
    .digest("base64");
}

export function pageSize(c: Context): number {
  const requested = Number(c.req.query("PageSize") ?? c.req.query("pageSize") ?? 50);
  if (!Number.isFinite(requested)) return 50;
  return Math.min(Math.max(1, requested), 1000);
}

export function pageNumber(c: Context): number {
  const requested = Number(c.req.query("Page") ?? c.req.query("page") ?? 0);
  if (!Number.isFinite(requested)) return 0;
  return Math.max(0, requested);
}

export function twilioList<T>(
  c: Context,
  key: string,
  items: T[],
  uri: string,
  formatter: (item: T) => Record<string, unknown>,
  filters: Record<string, string> = {},
) {
  const size = pageSize(c);
  const page = pageNumber(c);
  const start = page * size;
  const records = items.slice(start, start + size);
  const pageUri = (target: number) =>
    `${uri}?${new URLSearchParams({ ...filters, PageSize: String(size), Page: String(target) })}`;
  const firstPageUri = pageUri(0);
  const previousPageUri = page > 0 ? pageUri(page - 1) : null;
  const nextPageUri = start + size < items.length ? pageUri(page + 1) : null;
  return c.json({
    [key]: records.map(formatter),
    end: start + records.length,
    first_page_uri: firstPageUri,
    next_page_uri: nextPageUri,
    page,
    page_size: size,
    previous_page_uri: previousPageUri,
    start,
    uri,
  });
}

export interface TwilioWebhookDispatchOptions {
  /** Aborts an in-flight delivery, used to tear down background callbacks when a store closes. */
  signal?: AbortSignal;
}

export async function dispatchTwilioWebhook(
  ts: TwilioStore,
  account: TwilioAccount,
  event: string,
  url: string | null,
  method: string,
  params: Record<string, string>,
  options: TwilioWebhookDispatchOptions = {},
): Promise<void> {
  if (!url) return;
  const normalizedMethod = normalizeMethod(method);
  // A fragment is never part of the request, so it is left out of both the delivery record and the signature.
  let requestUrl = stripUrlFragment(url);
  let headers: Record<string, string> = {};
  let responseStatus: number | null = null;
  let responseBody: string | null = null;
  let success = false;
  let error: string | null = null;

  try {
    if (normalizedMethod === "GET") {
      const parsedUrl = new URL(requestUrl);
      for (const [key, value] of Object.entries(params)) parsedUrl.searchParams.append(key, value);
      requestUrl = parsedUrl.toString();
    }
    const signatureParams = normalizedMethod === "GET" ? {} : params;
    headers = {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Twilio-Signature": signTwilioRequest(requestUrl, signatureParams, account.auth_token),
    };
    const response = await fetch(requestUrl, {
      method: normalizedMethod,
      headers,
      body: normalizedMethod === "GET" ? undefined : new URLSearchParams(params).toString(),
      signal: options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(10_000)])
        : AbortSignal.timeout(10_000),
    });
    responseStatus = response.status;
    responseBody = await response.text();
    success = response.ok;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  ts.webhookDeliveries.insert({
    twilio_id: `TW${String(Date.now())}${String(ts.webhookDeliveries.all().length + 1).padStart(6, "0")}`,
    account_sid: account.sid,
    event,
    url: requestUrl,
    method: normalizedMethod,
    request_body: params,
    request_headers: headers,
    response_status: responseStatus,
    response_body: responseBody,
    success,
    error,
  });
}

interface TwilioWebhookQueue {
  /** Resolves after the most recently scheduled delivery settles. Deliveries run one at a time in order. */
  tail: Promise<void>;
  abort: AbortController;
  disposed: boolean;
}

// `getTwilioStore` returns a new wrapper on every call, so the queue is keyed by one of the
// store's collections, which is the same instance for every wrapper around that store.
const webhookQueues = new WeakMap<object, TwilioWebhookQueue>();

function webhookQueue(ts: TwilioStore): TwilioWebhookQueue {
  const key = ts.accounts;
  let queue = webhookQueues.get(key);
  if (!queue) {
    queue = { tail: Promise.resolve(), abort: new AbortController(), disposed: false };
    webhookQueues.set(key, queue);
  }
  return queue;
}

/**
 * Delivers a webhook through the store's FIFO queue and resolves when that delivery settles.
 *
 * Every status callback for a message goes through this one queue, so a later callback can never
 * overtake an earlier one that is still blocked on a slow receiver. Callers that must answer after
 * their callback is delivered await the returned promise; fire-and-forget callers ignore it.
 *
 * Failures are already captured on the delivery record, so the promise never rejects.
 */
export function dispatchTwilioWebhookQueued(
  ts: TwilioStore,
  account: TwilioAccount,
  event: string,
  url: string | null,
  method: string,
  params: Record<string, string>,
): Promise<void> {
  if (!url) return Promise.resolve();
  const queue = webhookQueue(ts);
  if (queue.disposed) return Promise.resolve();
  const job = queue.tail
    .then(() => dispatchTwilioWebhook(ts, account, event, url, method, params, { signal: queue.abort.signal }))
    .catch(() => {
      // The delivery record holds the error; a failed callback must not surface as an unhandled rejection.
    });
  queue.tail = job;
  return job;
}

/**
 * Delivers a webhook in the background, in the order callbacks were scheduled.
 *
 * Callers answer their HTTP request first: the slow or unreachable receiver only delays later callbacks.
 */
export function dispatchTwilioWebhookAsync(
  ts: TwilioStore,
  account: TwilioAccount,
  event: string,
  url: string | null,
  method: string,
  params: Record<string, string>,
): void {
  void dispatchTwilioWebhookQueued(ts, account, event, url, method, params);
}

/** Waits for every background callback scheduled on this store to settle. */
export async function waitForTwilioWebhooks(ts: TwilioStore): Promise<void> {
  const queue = webhookQueues.get(ts.accounts);
  if (!queue) return;
  let tail = queue.tail;
  while (tail) {
    await tail;
    if (tail === queue.tail) return;
    tail = queue.tail;
  }
}

/**
 * Aborts pending callbacks and waits for them to settle, so a closed store leaves no live requests,
 * timers, or promises behind. Exposed for tests and embedders that own the store lifecycle.
 *
 * The disposed queue stays registered for the store, even when no callback was ever scheduled, so
 * a callback scheduled during or after close is skipped instead of starting a fetch nobody aborts.
 */
export async function closeTwilioWebhooks(ts: TwilioStore): Promise<void> {
  const queue = webhookQueue(ts);
  queue.disposed = true;
  queue.abort.abort();
  await waitForTwilioWebhooks(ts);
}

export function maskSecret(value: string): string {
  if (value.length <= 8) return "****";
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

// Suspended and closed accounts can't send messages or place calls on Twilio.
export function requireActiveAccount(c: Context, account: TwilioAccount): Response | undefined {
  if (account.status === "active") return undefined;
  return twilioError(c, 401, "Account not active", 20005);
}
