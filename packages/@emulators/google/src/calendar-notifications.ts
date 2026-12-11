import type { Context, RouteContext, Store, WebhookDispatcher } from "@emulators/core";
import { createCallbackEgressPolicy, parseCallbackHttpUrl } from "@emulators/core";
import { getCalendarById } from "./calendar-helpers.js";
import type { GoogleCalendarChannel } from "./entities.js";
import { googleApiError } from "./helpers.js";
import { parseGoogleBody, requireGoogleAuth } from "./route-helpers.js";
import { getGoogleStore, observeCalendarEventChanges, type GoogleStore } from "./store.js";

const channelIdLimit = 64;
const channelTokenLimit = 256;
const channelLifetimeMs = 7 * 24 * 60 * 60 * 1000;
const deliveryTimeoutMs = 5000;
const callbackEgressPolicy = createCallbackEgressPolicy();
const notifiedStores = new WeakSet<Store>();

function createResourceId(userEmail: string, calendarId: string): string {
  const input = `${userEmail}\n${calendarId}`;
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= BigInt(input.charCodeAt(index));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

function isLoopbackCallbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host.startsWith("::ffff:127.")) return true;
  return /^127(?:\.\d{1,3}){3}$/.test(host);
}

function channelHeaders(
  channel: GoogleCalendarChannel,
  state: "sync" | "exists",
  messageNumber: number,
): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Goog-Channel-ID": channel.channel_id,
    "X-Goog-Message-Number": String(messageNumber),
    "X-Goog-Resource-ID": channel.resource_id,
    "X-Goog-Resource-State": state,
    "X-Goog-Resource-URI": channel.resource_uri,
    "X-Goog-Channel-Expiration": new Date(channel.expiration).toUTCString(),
  };
  if (channel.token) headers["X-Goog-Channel-Token"] = channel.token;
  return headers;
}

/** Sends one notification and records the outcome, never failing the committed event write. */
async function deliverChannelChange(
  webhooks: WebhookDispatcher,
  gs: GoogleStore,
  channel: GoogleCalendarChannel,
  state: "sync" | "exists",
  messageNumber: number,
): Promise<void> {
  const url = parseCallbackHttpUrl(channel.address);
  let status: number | null = null;
  if (url) {
    try {
      const response = await webhooks.sendPinned({
        url,
        method: "POST",
        headers: channelHeaders(channel, state, messageNumber),
        policy: callbackEgressPolicy,
        redirect: "manual",
        timeoutMs: deliveryTimeoutMs,
      });
      status = response.status;
    } catch {
      status = null;
    }
  }
  const current = gs.calendarChannels.get(channel.id);
  if (current?.resource_id === channel.resource_id) {
    gs.calendarChannels.update(channel.id, { last_delivery_status: status });
  }
}

async function notifyCalendarChange(
  webhooks: WebhookDispatcher,
  store: Store,
  userEmail: string,
  calendarId: string,
): Promise<void> {
  const gs = getGoogleStore(store);
  const now = Date.now();
  const channels = gs.calendarChannels
    .findBy("user_email", userEmail)
    .filter((channel) => channel.calendar_google_id === calendarId && channel.expiration > now);

  await Promise.all(
    channels.map(async (channel) => {
      const messageNumber = channel.message_number + 1;
      gs.calendarChannels.update(channel.id, { message_number: messageNumber });
      await deliverChannelChange(webhooks, gs, channel, "exists", messageNumber);
    }),
  );
}

function requestedExpiration(body: Record<string, unknown>, now: number): number | undefined {
  const params = body.params;
  if (params && typeof params === "object" && !Array.isArray(params)) {
    const ttl = (params as Record<string, unknown>).ttl;
    if (typeof ttl === "number" || typeof ttl === "string") return now + Number(ttl) * 1000;
  }
  const value = body.expiration;
  if (typeof value === "number" || typeof value === "string") return Number(value);
  return undefined;
}

/** Registers the Calendar watch channel routes and one committed-write listener for the store. */
export function calendarNotificationRoutes({ app, store, webhooks, baseUrl }: RouteContext): void {
  const gs = getGoogleStore(store);
  const resourceBase = baseUrl.replace(/\/+$/, "");

  if (!notifiedStores.has(store)) {
    notifiedStores.add(store);
    observeCalendarEventChanges(store, async (change) => {
      await notifyCalendarChange(webhooks, store, change.userEmail, change.calendarId);
    });
  }

  const readBody = async (c: Context) => {
    try {
      return await parseGoogleBody(c);
    } catch {
      return googleApiError(c, 400, "Malformed request body.", "invalidArgument", "INVALID_ARGUMENT");
    }
  };

  app.post("/calendar/v3/calendars/:calendarId/events/watch", async (c) => {
    const email = requireGoogleAuth(c);
    if (email instanceof Response) return email;

    const calendar = getCalendarById(gs, email, c.req.param("calendarId"));
    if (!calendar) {
      return googleApiError(c, 404, "Requested entity was not found.", "notFound", "NOT_FOUND");
    }

    const body = await readBody(c);
    if (body instanceof Response) return body;

    const channelId = typeof body.id === "string" ? body.id.trim() : "";
    if (!channelId || channelId.length > channelIdLimit) {
      return googleApiError(c, 400, "Channel ID must be 1 to 64 characters.", "invalidArgument", "INVALID_ARGUMENT");
    }

    const type = typeof body.type === "string" ? body.type : "";
    if (type !== "web_hook" && type !== "webhook") {
      return googleApiError(c, 400, "Channel type must be web_hook or webhook.", "invalidArgument", "INVALID_ARGUMENT");
    }

    const token = typeof body.token === "string" ? body.token : null;
    if (token !== null && token.length > channelTokenLimit) {
      return googleApiError(
        c,
        400,
        "Channel token must be at most 256 characters.",
        "invalidArgument",
        "INVALID_ARGUMENT",
      );
    }

    const address = parseCallbackHttpUrl(body.address);
    if (!address) {
      return googleApiError(
        c,
        400,
        "Callback address must be an absolute HTTP or HTTPS URL without credentials.",
        "invalidArgument",
        "INVALID_ARGUMENT",
      );
    }
    if (address.protocol === "http:" && !isLoopbackCallbackHost(address.hostname)) {
      return googleApiError(
        c,
        400,
        "Remote callback addresses must use HTTPS; HTTP is allowed on loopback hosts only.",
        "invalidArgument",
        "INVALID_ARGUMENT",
      );
    }
    if (await webhooks.findBlockedAddress(address, callbackEgressPolicy, AbortSignal.timeout(deliveryTimeoutMs))) {
      return googleApiError(
        c,
        400,
        "Callback address must not point at a private, link-local, or metadata address.",
        "invalidArgument",
        "INVALID_ARGUMENT",
      );
    }

    const now = Date.now();
    const requested = requestedExpiration(body, now);
    if (requested !== undefined && (!Number.isFinite(requested) || requested <= now)) {
      return googleApiError(
        c,
        400,
        "Channel expiration must be a future timestamp in milliseconds.",
        "invalidArgument",
        "INVALID_ARGUMENT",
      );
    }

    const existingChannels = gs.calendarChannels.findBy("channel_id", channelId);
    if (existingChannels.some((channel) => channel.expiration > now)) {
      return googleApiError(c, 400, "Channel ID is already in use.", "channelIdNotUnique", "INVALID_ARGUMENT");
    }
    for (const expired of existingChannels) {
      gs.calendarChannels.delete(expired.id);
    }

    const channel = gs.calendarChannels.insert({
      channel_id: channelId,
      resource_id: createResourceId(email, calendar.google_id),
      resource_uri: `${resourceBase}/calendar/v3/calendars/${calendar.google_id}/events`,
      user_email: email,
      calendar_google_id: calendar.google_id,
      address: address.href,
      token,
      expiration: Math.min(requested ?? now + channelLifetimeMs, now + channelLifetimeMs),
      message_number: 1,
      last_delivery_status: null,
    });

    await deliverChannelChange(webhooks, gs, channel, "sync", channel.message_number);

    return c.json({
      kind: "api#channel",
      id: channel.channel_id,
      resourceId: channel.resource_id,
      resourceUri: channel.resource_uri,
      expiration: String(channel.expiration),
      ...(channel.token ? { token: channel.token } : {}),
    });
  });

  app.post("/calendar/v3/channels/stop", async (c) => {
    const email = requireGoogleAuth(c);
    if (email instanceof Response) return email;

    const body = await readBody(c);
    if (body instanceof Response) return body;

    const channelId = typeof body.id === "string" ? body.id : "";
    const resourceId = typeof body.resourceId === "string" ? body.resourceId : "";
    if (!channelId || !resourceId) {
      return googleApiError(c, 400, "id and resourceId are required.", "invalidArgument", "INVALID_ARGUMENT");
    }

    const matching = gs.calendarChannels
      .findBy("user_email", email)
      .filter((entry) => entry.channel_id === channelId && entry.resource_id === resourceId);
    if (matching.length === 0) {
      return googleApiError(c, 404, "Channel not found.", "notFound", "NOT_FOUND");
    }

    for (const channel of matching) {
      gs.calendarChannels.delete(channel.id);
    }
    return c.body(null, 204);
  });
}
