import { randomUUID } from "crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import type { InsertInput, Store } from "@emulators/core";
import type {
  MicrosoftBot,
  MicrosoftSubscription,
  MicrosoftTeamsMessage,
  MicrosoftWebhookDelivery,
} from "./entities.js";
import { createBotFrameworkToken } from "./auth.js";
import { channelMembersFor, isChatMember, parseSubscriptionResource, resolveUserRef } from "./helpers.js";
import { getMicrosoftStore, type MicrosoftStore } from "./store.js";

const MAX_CONCURRENT_DELIVERIES = 4;
const MAX_DELIVERIES = 1000;

/** Largest callback or bot delivery response body the emulator will buffer. */
export const MAX_CALLBACK_RESPONSE_BYTES = 64 * 1024;

/** Largest subscription validation response body the emulator will buffer. */
export const MAX_VALIDATION_RESPONSE_BYTES = 4 * 1024;

export interface BotActivityDeliveryResult {
  delivery_id: string;
  status_code: number | null;
  success: boolean;
  response_body: unknown;
}

export type CallbackPostResult =
  | { ok: true; status: number; text: string }
  | { ok: false; kind: "validation" | "request"; error: string };

interface PinnedAddress {
  address: string;
  family: 4 | 6;
}

function canonicalizeHost(host: string): string {
  const lower = host.toLowerCase();
  if (isIP(lower) === 6) {
    try {
      return new URL(`http://[${lower}]`).hostname.slice(1, -1);
    } catch {
      return lower;
    }
  }
  return lower;
}

function ipv6GroupsFromSegment(segment: string): number[] {
  const [a = 0, b = 0, c = 0, d = 0] = segment.split(".").map((n) => Number.parseInt(n, 10));
  return [((a << 8) | b) & 0xffff, ((c << 8) | d) & 0xffff];
}

function ipv6GroupsFromPart(part: string): number[] {
  const groups: number[] = [];
  for (const segment of part.split(":")) {
    if (segment.includes(".")) {
      groups.push(...ipv6GroupsFromSegment(segment));
    } else {
      groups.push(Number.parseInt(segment, 16));
    }
  }
  return groups;
}

/** Expands an IPv6 address into its eight 16-bit groups, handling :: compression and embedded IPv4. */
function parseIpv6Groups(ip: string): number[] | null {
  const canonical = canonicalizeHost(ip);
  if (isIP(canonical) !== 6) return null;
  const compressed = canonical.split("::");
  if (compressed.length > 2) return null;
  const head = compressed[0] ? ipv6GroupsFromPart(compressed[0]) : [];
  const tail = compressed.length === 2 && compressed[1] ? ipv6GroupsFromPart(compressed[1]) : [];
  if (compressed.length === 1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

function ipv4MappedOctets(groups: number[]): number[] | null {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  if (g0 !== 0 || g1 !== 0 || g2 !== 0 || g3 !== 0 || g4 !== 0 || g5 !== 0xffff) return null;
  return [(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff];
}

function isAlwaysBlockedIpv6(groups: number[]): boolean {
  const [h0 = 0] = groups;
  if (groups.every((group) => group === 0)) return true;
  if ((h0 & 0xffc0) === 0xfe80) return true;
  if ((h0 & 0xff00) === 0xff00) return true;
  return false;
}

function isGloballyRoutableIpv6(groups: number[]): boolean {
  const [h0 = 0, h1 = 0, h2 = 0] = groups;
  if ((h0 & 0xe000) !== 0x2000) return false;
  if (h0 === 0x2001) {
    if (h1 === 0x0000) return false;
    if (h1 === 0x0002 && h2 === 0x0000) return false;
    if ((h1 & 0xfff0) === 0x0010) return false;
    if ((h1 & 0xfff0) === 0x0020) return false;
    if (h1 === 0x0db8) return false;
  }
  if (h0 === 0x2002) return false;
  return true;
}

function isAlwaysBlockedIpv4Octets(octets: number[]): boolean {
  const [a = 0, b = 0] = octets;
  return a === 0 || (a === 169 && b === 254);
}

function isDisallowedIpv4Octets(octets: number[], allowPrivate: boolean): boolean {
  if (isAlwaysBlockedIpv4Octets(octets)) return true;
  if (allowPrivate) return false;
  const [a = 0, b = 0, c = 0] = octets;
  if (a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function isDisallowedIp(ip: string, allowPrivate: boolean): boolean {
  const canonical = canonicalizeHost(ip);
  const version = isIP(canonical);
  if (version === 4) {
    return isDisallowedIpv4Octets(
      canonical.split(".").map((n) => Number.parseInt(n, 10)),
      allowPrivate,
    );
  }
  if (version === 6) {
    const groups = parseIpv6Groups(canonical);
    if (!groups) return true;
    const mapped = ipv4MappedOctets(groups);
    if (mapped) return isDisallowedIpv4Octets(mapped, allowPrivate);
    if (isAlwaysBlockedIpv6(groups)) return true;
    if (allowPrivate) return false;
    return !isGloballyRoutableIpv6(groups);
  }
  return false;
}

function parseAllowlistEntry(raw: string): { host: string; port?: string } | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed.startsWith("[")) {
    const match = trimmed.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (!match) return null;
    return { host: canonicalizeHost(match[1]!), port: match[2] };
  }
  if (isIP(trimmed) === 6) {
    return { host: canonicalizeHost(trimmed) };
  }
  const portMatch = trimmed.match(/^([^:]+):(\d+)$/);
  if (portMatch) {
    return { host: portMatch[1]!, port: portMatch[2]! };
  }
  return { host: trimmed };
}

function matchesAllowedHost(url: URL, allowlist: string[]): boolean {
  const hostname = canonicalizeHost(url.hostname.replace(/^\[|\]$/g, ""));
  const effectivePort = url.port || (url.protocol === "https:" ? "443" : "80");
  for (const raw of allowlist) {
    const entry = parseAllowlistEntry(raw);
    if (!entry) continue;
    if (entry.port !== undefined && entry.port !== effectivePort) continue;
    if (entry.host === hostname) return true;
    if (
      entry.host.startsWith("*.") &&
      hostname.endsWith(entry.host.slice(1)) &&
      hostname.length > entry.host.length - 1
    ) {
      return true;
    }
  }
  return false;
}

async function resolveValidatedCallback(
  store: Store,
  rawUrl: string,
  label = "notificationUrl",
): Promise<{ ok: true; url: URL; targets: PinnedAddress[] } | { ok: false; error: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: `Invalid ${label}.` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: `${label} must use http or https.` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: `${label} cannot contain credentials.` };
  }

  const hostname = canonicalizeHost(parsed.hostname.replace(/^\[|\]$/g, ""));
  const allowlist = store.getData<string[]>("microsoft.allowed_callback_hosts");

  let allowPrivate = false;
  if (allowlist !== undefined) {
    if (!matchesAllowedHost(parsed, allowlist)) {
      return { ok: false, error: `${label} host is not permitted by microsoft.allowed_callback_hosts.` };
    }
    allowPrivate = true;
  } else if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    return {
      ok: false,
      error: `Localhost ${label} requires explicit configuration in microsoft.allowed_callback_hosts.`,
    };
  }

  const ipVersion = isIP(hostname);
  if (ipVersion !== 0) {
    if (isDisallowedIp(hostname, allowPrivate)) {
      return { ok: false, error: `${label} points to a disallowed private or loopback address.` };
    }
    return { ok: true, url: parsed, targets: [{ address: hostname, family: ipVersion as 4 | 6 }] };
  }

  let resolved: Array<{ address: string; family: number }>;
  try {
    resolved = await lookup(hostname, { all: true });
  } catch {
    return { ok: false, error: `Could not resolve ${label} hostname.` };
  }
  if (resolved.length === 0 || resolved.some((entry) => isDisallowedIp(entry.address, allowPrivate))) {
    return { ok: false, error: `${label} resolves to a disallowed private or loopback address.` };
  }

  return {
    ok: true,
    url: parsed,
    targets: resolved.map((entry) => ({ address: entry.address, family: entry.family as 4 | 6 })),
  };
}

function sendPinnedRequest(
  url: URL,
  targets: PinnedAddress[],
  options: {
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
    maxResponseBytes: number;
  },
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === "https:";
    const transport = isHttps ? httpsRequest : httpRequest;
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };

    const pinnedLookup: LookupFunction = (_host, lookupOpts, cb) => {
      if (typeof lookupOpts === "object" && lookupOpts?.all) {
        cb(
          null,
          targets.map((t) => ({ address: t.address, family: t.family })),
        );
        return;
      }
      const first = targets[0]!;
      cb(null, first.address, first.family);
    };

    const req = transport(
      url,
      {
        method: "POST",
        agent: false,
        headers: options.headers,
        signal: AbortSignal.timeout(options.timeoutMs),
        lookup: pinnedLookup,
        ...(isHttps && isIP(hostname) === 0 ? { servername: hostname } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          finish(() => reject(new Error("Redirects are not allowed.")));
          return;
        }
        const limit = options.maxResponseBytes;
        const overLimit = () => new Error(`Callback response exceeded the ${limit}-byte limit.`);
        const declaredHeader = res.headers["content-length"];
        const declared = Number(Array.isArray(declaredHeader) ? declaredHeader[0] : declaredHeader);
        if (Number.isFinite(declared) && declared > limit) {
          finish(() => reject(overLimit()));
          res.destroy();
          req.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer | string) => {
          if (settled) return;
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          total += buf.byteLength;
          if (total > limit) {
            finish(() => reject(overLimit()));
            res.destroy();
            req.destroy();
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => finish(() => resolve({ status, text: Buffer.concat(chunks).toString("utf8") })));
        res.on("error", (err) => finish(() => reject(err)));
      },
    );

    req.on("error", (err) => finish(() => reject(err)));

    if (options.body !== undefined) {
      req.end(options.body);
    } else {
      req.end();
    }
  });
}

/** Validates a subscription callback destination, pins its resolved IP addresses, and sends a POST without redirects. */
export async function postValidatedCallback(
  store: Store,
  rawUrl: string,
  options: {
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
    maxResponseBytes?: number;
    description?: string;
  },
): Promise<CallbackPostResult> {
  const resolved = await resolveValidatedCallback(store, rawUrl, options.description);
  if (!resolved.ok) {
    return { ok: false, kind: "validation", error: resolved.error };
  }
  try {
    const response = await sendPinnedRequest(resolved.url, resolved.targets, {
      headers: options.headers,
      body: options.body,
      timeoutMs: options.timeoutMs,
      maxResponseBytes: options.maxResponseBytes ?? MAX_CALLBACK_RESPONSE_BYTES,
    });
    return { ok: true, status: response.status, text: response.text };
  } catch (error) {
    return {
      ok: false,
      kind: "request",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Parses a delivery response body as JSON, falling back to the raw text. */
function parseResponseText(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function recordDelivery(store: Store, delivery: InsertInput<MicrosoftWebhookDelivery>): void {
  const ms = getMicrosoftStore(store);
  ms.deliveries.insert(delivery);
  ms.deliveries.trim(MAX_DELIVERIES);
}

/** Dispatches a signed Bot Framework Activity payload to a bot messaging endpoint and records the delivery. */
export async function dispatchBotActivity(
  store: Store,
  baseUrl: string,
  bot: MicrosoftBot,
  activity: Record<string, unknown>,
): Promise<BotActivityDeliveryResult> {
  const deliveryId = randomUUID();
  const deliveredAt = new Date().toISOString();
  const eventType = String(activity.type ?? "message");

  if (!bot.messaging_endpoint) {
    const responseBody = { error: "Bot has no messaging_endpoint configured" };
    recordDelivery(store, {
      delivery_id: deliveryId,
      kind: "bot_activity",
      target_url: "",
      event_type: eventType,
      status_code: null,
      success: false,
      payload: activity,
      response_body: responseBody,
      delivered_at: deliveredAt,
    });
    return { delivery_id: deliveryId, status_code: null, success: false, response_body: responseBody };
  }

  let statusCode: number | null = null;
  let success = false;
  let responseBody: unknown = null;

  try {
    const jwt = await createBotFrameworkToken(bot.app_id, baseUrl);
    const result = await postValidatedCallback(store, bot.messaging_endpoint, {
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify(activity),
      timeoutMs: 10000,
      description: "messaging_endpoint",
    });
    if (result.ok) {
      statusCode = result.status;
      success = result.status >= 200 && result.status < 300;
      responseBody = parseResponseText(result.text);
    } else {
      responseBody = { error: result.error };
    }
  } catch (error) {
    success = false;
    responseBody = { error: error instanceof Error ? error.message : String(error) };
  }

  recordDelivery(store, {
    delivery_id: deliveryId,
    kind: "bot_activity",
    target_url: bot.messaging_endpoint,
    event_type: eventType,
    status_code: statusCode,
    success,
    payload: activity,
    response_body: responseBody,
    delivered_at: deliveredAt,
  });

  return {
    delivery_id: deliveryId,
    status_code: statusCode,
    success,
    response_body: responseBody,
  };
}

function matchesSubscriptionResource(ms: MicrosoftStore, resource: string, message: MicrosoftTeamsMessage): boolean {
  const parsed = parseSubscriptionResource(resource);
  if (!parsed) return false;

  if (parsed.kind === "chat") {
    if (message.scope_type !== "chat") return false;
    if (parsed.aggregate === "all") return true;
    if (parsed.aggregate === "user") {
      const user = resolveUserRef(ms, parsed.userId);
      return user !== undefined && message.chat_id !== undefined && isChatMember(ms, message.chat_id, user.oid);
    }
    return parsed.chatId === message.chat_id;
  }

  if (message.scope_type !== "channel") return false;
  if (parsed.aggregate === "all") return true;
  return parsed.teamId === message.team_id && parsed.channelId === message.channel_id;
}

function isAggregateSubscription(resource: string): boolean {
  const parsed = parseSubscriptionResource(resource);
  return parsed !== null && parsed.aggregate === "all";
}

function creatorCanSeeMessage(ms: MicrosoftStore, creatorOid: string, message: MicrosoftTeamsMessage): boolean {
  if (message.scope_type === "chat" && message.chat_id) {
    return isChatMember(ms, message.chat_id, creatorOid);
  }
  if (message.scope_type === "channel" && message.channel_id) {
    const channel = ms.channels.findOneBy("channel_id", message.channel_id);
    return Boolean(channel && channelMembersFor(ms, channel).some((member) => member.user_oid === creatorOid));
  }
  return false;
}

async function deliverSingleNotification(
  store: Store,
  sub: MicrosoftSubscription,
  changeType: "created" | "updated" | "deleted",
  resourcePath: string,
  messageId: string,
): Promise<void> {
  const payload = {
    value: [
      {
        subscriptionId: sub.subscription_id,
        subscriptionExpirationDateTime: sub.expiration_date_time,
        changeType,
        resource: resourcePath,
        clientState: sub.client_state ?? null,
        tenantId: sub.tenant_id,
        resourceData: {
          "@odata.type": "#Microsoft.Graph.chatMessage",
          "@odata.id": resourcePath,
          id: messageId,
        },
      },
    ],
  };

  const result = await postValidatedCallback(store, sub.notification_url, {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    timeoutMs: 10000,
  });

  recordDelivery(store, {
    delivery_id: randomUUID(),
    kind: "graph_notification",
    target_url: sub.notification_url,
    event_type: `chatMessage.${changeType}`,
    status_code: result.ok ? result.status : null,
    success: result.ok && result.status >= 200 && result.status < 300,
    payload,
    response_body: result.ok ? null : { error: result.error },
    delivered_at: new Date().toISOString(),
  });
}

async function deliverNotificationsBounded(
  store: Store,
  subs: MicrosoftSubscription[],
  changeType: "created" | "updated" | "deleted",
  resourcePath: string,
  messageId: string,
): Promise<void> {
  let index = 0;
  const workerCount = Math.min(MAX_CONCURRENT_DELIVERIES, subs.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (index < subs.length) {
      const sub = subs[index++]!;
      await deliverSingleNotification(store, sub, changeType, resourcePath, messageId);
    }
  });
  await Promise.all(workers);
}

/** Schedules non-blocking Microsoft Graph change notification delivery with bounded concurrency. */
export function dispatchGraphChangeNotifications(
  store: Store,
  message: MicrosoftTeamsMessage,
  changeType: "created" | "updated" | "deleted",
): void {
  const ms = getMicrosoftStore(store);
  const now = Date.now();
  const messageTenantId =
    message.scope_type === "channel" && message.team_id
      ? ms.teams.findOneBy("team_id", message.team_id)?.tenant_id
      : message.scope_type === "chat" && message.chat_id
        ? ms.chats.findOneBy("chat_id", message.chat_id)?.tenant_id
        : undefined;

  const matching = ms.subscriptions.all().filter((sub) => {
    const exp = Date.parse(sub.expiration_date_time);
    if (Number.isFinite(exp) && exp <= now) return false;
    const types = sub.change_type.split(",").map((t) => t.trim().toLowerCase());
    if (!types.includes(changeType)) return false;
    if (sub.tenant_id && messageTenantId && sub.tenant_id !== messageTenantId) return false;
    if (!matchesSubscriptionResource(ms, sub.resource, message)) return false;
    if (!sub.creator_oid) return true;
    const parsed = parseSubscriptionResource(sub.resource);
    if (parsed?.aggregate === "user" && resolveUserRef(ms, parsed.userId)?.oid !== sub.creator_oid) return false;
    if (isAggregateSubscription(sub.resource)) return false;
    return creatorCanSeeMessage(ms, sub.creator_oid, message);
  });

  if (matching.length === 0) return;

  const resourcePath =
    message.scope_type === "channel" && message.team_id && message.channel_id
      ? message.reply_to_id
        ? `teams('${message.team_id}')/channels('${message.channel_id}')/messages('${message.reply_to_id}')/replies('${message.message_id}')`
        : `teams('${message.team_id}')/channels('${message.channel_id}')/messages('${message.message_id}')`
      : `chats('${message.chat_id}')/messages('${message.message_id}')`;

  void deliverNotificationsBounded(store, matching, changeType, resourcePath, message.message_id);
}
