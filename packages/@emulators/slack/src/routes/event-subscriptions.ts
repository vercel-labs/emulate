import type { Context, RouteContext, Store } from "@emulators/core";
import { syncSlackEventSubscriptions } from "../events.js";
import type { SlackOAuthApp, SlackToken } from "../entities.js";
import {
  formatSlackEventSubscription,
  normalizeSlackBotEvents,
  normalizeSlackEventSubscription,
  parseSlackBody,
  slackAllowedEventOrigins,
  slackError,
  slackEventEgressPolicy,
  slackOk,
} from "../helpers.js";
import { getSlackStore } from "../store.js";
import { isSlackTokenInvalidated, isSlackTokenRevoked, slackRequestToken } from "../tokens.js";

/**
 * Management routes only accept a credential the emulator issued. The development fallback principal
 * that authenticates other routes is not enough to reconfigure where an app's events are sent.
 */
async function slackManagementToken(c: Context, store: Store): Promise<SlackToken | string> {
  const token = await slackRequestToken(c);
  if (!token) return "not_authed";
  if (isSlackTokenRevoked(store, token)) return "token_revoked";
  if (isSlackTokenInvalidated(store, token)) return "invalid_auth";
  return getSlackStore(store).tokens.findOneBy("token", token) ?? "invalid_auth";
}

/** A token may manage an app when it was issued for that app, or when it belongs to a workspace admin. */
function slackTokenManagesApp(store: Store, token: SlackToken, app: SlackOAuthApp): boolean {
  if (token.app_id && app.app_id && token.app_id === app.app_id) return true;
  if (token.client_id && token.client_id === app.client_id) return true;
  const user = getSlackStore(store).users.findOneBy("user_id", token.user_id);
  return user?.is_admin === true && !user.deleted;
}

export function eventSubscriptionRoutes({ app, store, webhooks }: RouteContext): void {
  const ss = () => getSlackStore(store);

  /** Credentials are checked before the app lookup, and app ownership before the write. */
  async function manage(c: Context, appId: string): Promise<{ target: SlackOAuthApp } | Response> {
    const token = await slackManagementToken(c, store);
    if (typeof token === "string") return slackError(c, token);
    const target = ss().oauthApps.findOneBy("app_id", appId);
    if (!target) return slackError(c, "app_not_found", 404);
    if (!slackTokenManagesApp(store, token, target)) return slackError(c, "not_authorized");
    return { target };
  }

  app.post("/_slack/apps/:appId/event-subscriptions", async (c) => {
    const appId = c.req.param("appId");
    const managed = await manage(c, appId);
    if (managed instanceof Response) return managed;

    const body = await parseSlackBody(c);
    const botEvents = body.bot_events;
    if (botEvents !== undefined && typeof botEvents !== "string" && !Array.isArray(botEvents)) {
      return slackError(c, "invalid_arguments");
    }
    if (Array.isArray(botEvents) && botEvents.some((event) => typeof event !== "string")) {
      return slackError(c, "invalid_arguments");
    }
    if (body.signing_secret !== undefined && typeof body.signing_secret !== "string") {
      return slackError(c, "invalid_arguments");
    }
    if (normalizeSlackBotEvents(botEvents as string[] | string | undefined) === undefined) {
      return slackError(c, "invalid_arguments");
    }

    const subscription = normalizeSlackEventSubscription(
      {
        request_url: body.request_url,
        bot_events: botEvents as string[] | string | undefined,
        signing_secret: body.signing_secret as string | undefined,
      },
      { allowedOrigins: slackAllowedEventOrigins(store) },
    );
    if (!subscription) return slackError(c, "invalid_request_url");

    // A hostname that answers with a blocked address is refused here, the same way each delivery refuses it.
    const blocked = await webhooks.findBlockedAddress(
      new URL(subscription.request_url),
      slackEventEgressPolicy(slackAllowedEventOrigins(store)),
    );
    if (blocked) return slackError(c, "invalid_request_url");

    ss().oauthApps.update(managed.target.id, { event_subscriptions: subscription });
    // An explicit save reconciles the stored configuration again, so re-saving the identical subscription after a
    // hostname change registers the receiver instead of reusing the result of an earlier attempt.
    await syncSlackEventSubscriptions(store, webhooks, { recheckAppId: appId });
    return slackOk(c, { event_subscriptions: formatSlackEventSubscription(subscription) });
  });

  app.delete("/_slack/apps/:appId/event-subscriptions", async (c) => {
    const managed = await manage(c, c.req.param("appId"));
    if (managed instanceof Response) return managed;

    ss().oauthApps.update(managed.target.id, { event_subscriptions: undefined });
    await syncSlackEventSubscriptions(store, webhooks);
    return slackOk(c, {});
  });
}
