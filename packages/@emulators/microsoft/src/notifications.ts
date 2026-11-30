import { randomUUID } from "crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Store } from "@emulators/core";
import type { MicrosoftBot, MicrosoftSubscription, MicrosoftTeamsMessage } from "./entities.js";
import { createBotFrameworkToken } from "./auth.js";
import { getMicrosoftStore } from "./store.js";

const MAX_CONCURRENT_DELIVERIES = 4;

export interface BotActivityDeliveryResult {
  delivery_id: string;
  status_code: number | null;
  success: boolean;
  response_body: unknown;
}

function isLoopbackIp(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === "::1") return true;
  if (lower.startsWith("::ffff:")) {
    const mapped = lower.slice(7);
    if (isIP(mapped) === 4) return isLoopbackIp(mapped);
    const hexMatch = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1]!, 16);
      return hi >> 8 === 127;
    }
  }
  if (isIP(lower) === 4) {
    return lower.startsWith("127.");
  }
  return false;
}

function parseIpv4Mapped(ip: string): number[] | null {
  const lower = ip.toLowerCase();
  if (!lower.startsWith("::ffff:")) return null;
  const rest = lower.slice(7);
  if (isIP(rest) === 4) {
    return rest.split(".").map((n) => Number.parseInt(n, 10));
  }
  const hexMatch = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMatch) {
    const hi = Number.parseInt(hexMatch[1]!, 16);
    const lo = Number.parseInt(hexMatch[2]!, 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  }
  return null;
}

function isDisallowedIpv4Octets(octets: number[]): boolean {
  const [a = 0, b = 0, c = 0] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function isDisallowedIp(ip: string, allowLoopback: boolean): boolean {
  if (allowLoopback && isLoopbackIp(ip)) return false;
  const version = isIP(ip);
  if (version === 4) {
    return isDisallowedIpv4Octets(ip.split(".").map((n) => Number.parseInt(n, 10)));
  }
  if (version === 6) {
    const mapped = parseIpv4Mapped(ip);
    if (mapped) return isDisallowedIpv4Octets(mapped);
    const lower = ip.toLowerCase();
    if (lower === "::" || lower === "::1") return true;
    if (lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("ff")) {
      return true;
    }
    if (lower.startsWith("100::")) return true;
  }
  return false;
}

function matchesAllowedHost(url: URL, allowlist: string[]): string | undefined {
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const effectivePort = url.port || (url.protocol === "https:" ? "443" : "80");
  const hostWithPort = `${hostname}:${effectivePort}`;
  for (const entry of allowlist) {
    const normalized = entry.toLowerCase().replace(/^\[|\]$/g, "");
    if (normalized === hostWithPort || normalized === hostname) {
      return normalized;
    }
    if (
      normalized.startsWith("*.") &&
      hostname.endsWith(normalized.slice(1)) &&
      hostname.length > normalized.length - 1
    ) {
      return normalized;
    }
  }
  return undefined;
}

function isLoopbackAllowlistEntry(entry: string): boolean {
  const host = entry.split(":")[0] ?? entry;
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

/** Validates basic callback URL syntax and blocks credentialed or link-local metadata URLs. */
export function validateCallbackUrl(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "Invalid notificationUrl.";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "notificationUrl must use http or https.";
  }
  if (parsed.username || parsed.password) {
    return "notificationUrl cannot contain credentials.";
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "0.0.0.0" || host.startsWith("169.254.") || host.startsWith("fe80:")) {
    return "notificationUrl points to a disallowed address.";
  }
  return null;
}

/** Validates a subscription callback destination against the operator allowlist and resolved IP policy. */
export async function validateCallbackDestination(store: Store, rawUrl: string): Promise<string | null> {
  const basicError = validateCallbackUrl(rawUrl);
  if (basicError) return basicError;

  const parsed = new URL(rawUrl);
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const allowlist = store.getData<string[]>("microsoft.allowed_callback_hosts");

  let allowLoopback = false;
  if (allowlist !== undefined) {
    const matched = matchesAllowedHost(parsed, allowlist);
    if (!matched) {
      return "notificationUrl host is not permitted by microsoft.allowed_callback_hosts.";
    }
    allowLoopback = isLoopbackAllowlistEntry(matched);
  } else if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    return "Localhost notificationUrl requires explicit configuration in microsoft.allowed_callback_hosts.";
  }

  if (isIP(hostname) !== 0) {
    if (isDisallowedIp(hostname, allowLoopback)) {
      return "notificationUrl points to a disallowed private or loopback address.";
    }
    return null;
  }

  let resolved: Array<{ address: string }>;
  try {
    resolved = await lookup(hostname, { all: true });
  } catch {
    return "Could not resolve notificationUrl hostname.";
  }
  if (resolved.length === 0 || resolved.some((entry) => isDisallowedIp(entry.address, allowLoopback))) {
    return "notificationUrl resolves to a disallowed private or loopback address.";
  }

  return null;
}

async function readDeliveryResponse(response: Response): Promise<{
  statusCode: number;
  success: boolean;
  responseBody: unknown;
}> {
  const statusCode = response.status;
  const text = await response.text();
  let responseBody: unknown = null;
  if (text) {
    try {
      responseBody = JSON.parse(text);
    } catch {
      responseBody = text;
    }
  }
  return {
    statusCode,
    success: response.ok,
    responseBody,
  };
}

/** Dispatches a signed Bot Framework Activity payload to a bot messaging endpoint and records the delivery. */
export async function dispatchBotActivity(
  store: Store,
  baseUrl: string,
  bot: MicrosoftBot,
  activity: Record<string, unknown>,
): Promise<BotActivityDeliveryResult> {
  const ms = getMicrosoftStore(store);
  const deliveryId = randomUUID();
  const deliveredAt = new Date().toISOString();

  if (!bot.messaging_endpoint) {
    ms.deliveries.insert({
      delivery_id: deliveryId,
      kind: "bot_activity",
      target_url: "",
      event_type: String(activity.type ?? "message"),
      status_code: null,
      success: false,
      payload: activity,
      response_body: { error: "Bot has no messaging_endpoint configured" },
      delivered_at: deliveredAt,
    });
    return {
      delivery_id: deliveryId,
      status_code: null,
      success: false,
      response_body: { error: "Bot has no messaging_endpoint configured" },
    };
  }

  let statusCode: number | null = null;
  let success = false;
  let responseBody: unknown = null;

  try {
    const jwt = await createBotFrameworkToken(bot.app_id, baseUrl);
    const response = await fetch(bot.messaging_endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify(activity),
      signal: AbortSignal.timeout(10000),
    });
    statusCode = response.status;
    const parsed = await readDeliveryResponse(response);
    success = parsed.success;
    responseBody = parsed.responseBody;
  } catch (error) {
    success = false;
    responseBody = { error: error instanceof Error ? error.message : String(error) };
  }

  ms.deliveries.insert({
    delivery_id: deliveryId,
    kind: "bot_activity",
    target_url: bot.messaging_endpoint,
    event_type: String(activity.type ?? "message"),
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

function matchesSubscriptionResource(subResource: string, message: MicrosoftTeamsMessage): boolean {
  const normalized = subResource.replace(/^\/+/, "");
  if (message.scope_type === "channel" && message.team_id && message.channel_id) {
    return (
      normalized === `teams/${message.team_id}/channels/${message.channel_id}/messages` ||
      normalized === `teams/${message.team_id}/channels/getAllMessages` ||
      normalized === "teams/getAllMessages"
    );
  }
  if (message.scope_type === "chat" && message.chat_id) {
    return normalized === `chats/${message.chat_id}/messages` || normalized === "chats/getAllMessages";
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

  let statusCode: number | null = null;
  let success = false;
  let deliveryInfo: unknown = null;

  const urlError = await validateCallbackDestination(store, sub.notification_url);
  if (urlError) {
    deliveryInfo = { error: urlError };
  } else {
    try {
      const response = await fetch(sub.notification_url, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000),
      });
      statusCode = response.status;
      await response.text();
      success = response.ok;
    } catch (error) {
      success = false;
      deliveryInfo = { error: error instanceof Error ? error.message : String(error) };
    }
  }

  getMicrosoftStore(store).deliveries.insert({
    delivery_id: randomUUID(),
    kind: "graph_notification",
    target_url: sub.notification_url,
    event_type: `chatMessage.${changeType}`,
    status_code: statusCode,
    success,
    payload,
    response_body: deliveryInfo,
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

  const matching = ms.subscriptions.all().filter((sub) => {
    const exp = Date.parse(sub.expiration_date_time);
    if (Number.isFinite(exp) && exp <= now) return false;
    const types = sub.change_type.split(",").map((t) => t.trim().toLowerCase());
    if (!types.includes(changeType)) return false;
    return matchesSubscriptionResource(sub.resource, message);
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
