import { createHmac, timingSafeEqual } from "node:crypto";
import type { Context, ContentfulStatusCode, Store } from "@emulators/core";
import type { TwilioAccount, TwilioMessage, TwilioMessageStatus } from "./entities.js";
import { twilioStoreOwner, type TwilioStore } from "./store.js";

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

export function isFailedMessageStatus(status: TwilioMessageStatus): boolean {
  return status === "failed" || status === "undelivered";
}

export function messageStatusCallbackParams(account: TwilioAccount, message: TwilioMessage): Record<string, string> {
  return {
    AccountSid: account.sid,
    MessageSid: message.sid,
    SmsSid: message.sid,
    SmsStatus: message.status,
    MessageStatus: message.status,
    To: message.to,
    From: message.from ?? "",
    Body: message.body ?? "",
    NumMedia: message.num_media,
    NumSegments: message.num_segments,
    ApiVersion: message.api_version,
    ...(message.error_code === null ? {} : { ErrorCode: String(message.error_code) }),
  };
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
  /** Aborts an in-flight delivery, used to tear down background callbacks when a store closes or resets. */
  signal?: AbortSignal;
  /**
   * Checked right before the delivery is recorded. Returning false drops the record, so a callback
   * that outlives a store reset can't write into the fresh state.
   */
  shouldRecord?: () => boolean;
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

  if (options.shouldRecord && !options.shouldRecord()) return;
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
  /**
   * One delivery chain per message SID, each resolving after its most recently scheduled delivery
   * settles. Deliveries for one message run one at a time in order, while chains for different
   * messages run independently, so a hung receiver for one message never holds up another.
   * A chain removes its entry once it drains.
   */
  chains: Map<string, Promise<void>>;
  /** Bumped whenever a delivery is scheduled or the queue resets, so waiters know to look again. */
  version: number;
  abort: AbortController;
  disposed: boolean;
  /** Bumped on every store reset; deliveries scheduled under an older epoch are skipped and never recorded. */
  epoch: number;
  /** Deliveries from before the last reset that were aborted but may not have settled yet. */
  draining: Promise<void>;
  /** Removes the store's reset listener; set while one is registered, so it's registered at most once. */
  unwatchReset?: () => void;
}

// Queues are keyed by the owning `Store`, the one identity that `reset()`, `restore()`, wrappers
// from `getTwilioStore`, and `close()` all share. A collection would not do: `restore()` replaces
// or drops collections missing from the snapshot, which would orphan the queue holding in-flight
// callbacks. A hand-built wrapper with no owner falls back to its `accounts` collection.
const webhookQueues = new WeakMap<object, TwilioWebhookQueue>();

function isTwilioStore(value: TwilioStore | Store): value is TwilioStore {
  return "webhookDeliveries" in value;
}

function queueKey(ts: TwilioStore | Store): object {
  if (!isTwilioStore(ts)) return ts;
  return twilioStoreOwner(ts) ?? ts.accounts;
}

function webhookQueue(ts: TwilioStore | Store): TwilioWebhookQueue {
  const key = queueKey(ts);
  let queue = webhookQueues.get(key);
  if (!queue) {
    queue = {
      chains: new Map(),
      version: 0,
      abort: new AbortController(),
      disposed: false,
      epoch: 0,
      draining: Promise.resolve(),
    };
    webhookQueues.set(key, queue);
  }
  return queue;
}

function resetQueue(queue: TwilioWebhookQueue): void {
  queue.epoch += 1;
  queue.version += 1;
  queue.abort.abort();
  queue.draining = Promise.all([queue.draining, ...queue.chains.values()]).then(() => {});
  queue.abort = new AbortController();
  queue.chains = new Map();
}

/**
 * Cancels every status callback scheduled before a store reset, leaving the queue ready for new ones.
 *
 * In-flight deliveries are aborted, queued ones are skipped, and neither writes a delivery record, so
 * callbacks from before the reset can't reach the receiver or repopulate `webhook_deliveries`.
 * Unlike `closeTwilioWebhooks`, the queue keeps accepting callbacks afterwards.
 */
export function resetTwilioWebhooks(ts: TwilioStore | Store): void {
  resetQueue(webhookQueue(ts));
}

/**
 * Resets the store's status callback queue whenever the store itself is reset or restored.
 *
 * The listener is registered at most once per store: later calls reuse it. `closeTwilioWebhooks`
 * removes it, and a closed store is never watched again. Returns a function that removes the
 * registration it was handed; calling it again, or after a later call registered a replacement,
 * does nothing. On a closed store it returns a no-op.
 */
export function watchTwilioStoreResets(store: Store): () => void {
  const queue = webhookQueue(store);
  if (queue.disposed) return () => {};
  if (!queue.unwatchReset) {
    const unsubscribe = store.onReset(() => resetQueue(queue));
    let active = true;
    const unwatch = () => {
      if (!active) return;
      active = false;
      unsubscribe();
      if (queue.unwatchReset === unwatch) queue.unwatchReset = undefined;
    };
    queue.unwatchReset = unwatch;
  }
  return queue.unwatchReset;
}

/**
 * Delivers a webhook in the background, in the order callbacks for `chainKey` were scheduled.
 *
 * Every status callback for one message uses the message SID as its key, so a later callback can
 * never overtake an earlier one that is still blocked on a slow receiver. Callbacks for other
 * messages use their own chains and are not delayed. Callers answer their HTTP request first: a
 * slow or unreachable receiver only delays later callbacks for the same key, never the response,
 * so a receiver that calls back into the emulator from inside a callback cannot stall its own call.
 *
 * Failures are already captured on the delivery record, so nothing here rejects.
 */
export function dispatchTwilioWebhookAsync(
  ts: TwilioStore,
  account: TwilioAccount,
  chainKey: string,
  event: string,
  url: string | null,
  method: string,
  params: Record<string, string>,
): void {
  if (!url) return;
  const queue = webhookQueue(ts);
  if (queue.disposed) return;
  // Capture the epoch, signal, and chain map now: a reset before this job runs must cancel it,
  // not the work scheduled after the reset.
  const { epoch, chains } = queue;
  const { signal } = queue.abort;
  const isCurrent = () => queue.epoch === epoch;
  const previous = chains.get(chainKey) ?? Promise.resolve();
  const job: Promise<void> = previous
    .then(() => {
      // A reset or close while this job waited behind its chain cancels it before any request starts.
      if (!isCurrent() || queue.disposed) return;
      return dispatchTwilioWebhook(ts, account, event, url, method, params, { signal, shouldRecord: isCurrent });
    })
    .catch(() => {
      // The delivery record holds the error; a failed callback must not surface as an unhandled rejection.
    })
    .finally(() => {
      // Drop the entry once this message's chain is idle, so the map only holds active messages.
      if (chains.get(chainKey) === job) chains.delete(chainKey);
      // The delivery record was written after the scheduling request answered, so let the host
      // persist it without waiting for another request.
      twilioStoreOwner(ts)?.backgroundWriteSettled();
    });
  chains.set(chainKey, job);
  queue.version += 1;
}

/** Waits for every background callback scheduled on this store, across all messages, to settle. */
export async function waitForTwilioWebhooks(ts: TwilioStore | Store): Promise<void> {
  const queue = webhookQueues.get(queueKey(ts));
  if (!queue) return;
  for (;;) {
    const { version } = queue;
    await Promise.all([queue.draining, ...queue.chains.values()]);
    if (version === queue.version) return;
  }
}

/**
 * Aborts pending callbacks and waits for them to settle, so a closed store leaves no live requests,
 * timers, or promises behind. Exposed for tests and embedders that own the store lifecycle.
 *
 * The disposed queue stays registered for the store, even when no callback was ever scheduled, so
 * a callback scheduled during or after close is skipped instead of starting a fetch nobody aborts.
 * Closing also removes the store's reset listener.
 */
export async function closeTwilioWebhooks(ts: TwilioStore | Store): Promise<void> {
  const queue = webhookQueue(ts);
  queue.disposed = true;
  queue.unwatchReset?.();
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
