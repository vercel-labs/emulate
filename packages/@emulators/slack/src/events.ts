import { randomUUID } from "node:crypto";
import type { Context, Store, WebhookDispatcher } from "@emulators/core";
import { isSlackConnectChannel } from "./connect.js";
import type { SlackChannel, SlackEventSubscription, SlackInstallation, SlackOAuthApp } from "./entities.js";
import {
  generateTs,
  normalizeSlackBotEvents,
  parseSlackRequestUrl,
  SLACK_APP_SUBSCRIPTION_REPO_PREFIX,
  slackAllowedEventOrigins,
  slackMessageSubscriptionName,
} from "./helpers.js";
import { getSlackStore } from "./store.js";

/**
 * Events Slack scopes to a single conversation namespace. Apps only receive them from conversations their
 * bot belongs to, so a DM between two people never reaches an app that was not added to it. File events are
 * scoped by the file's own sharing instead, which `slackFileInstallationEvent` handles.
 */
const CONVERSATION_SCOPED_EVENT_PREFIXES = [
  "message",
  "app_mention",
  "reaction_",
  "pin_",
  "member_",
  "group_",
  "channel_",
  "im_",
] as const;

/** Leave notices are addressed to the app that just lost membership, so membership no longer applies. */
const CONVERSATION_LEAVE_EVENTS = new Set(["channel_left", "group_left"]);

function appSubscriptionRepo(appId: string): string {
  return `${SLACK_APP_SUBSCRIPTION_REPO_PREFIX}${appId}`;
}

function appSubscriptions(store: Store): Array<{ app: SlackOAuthApp; subscription: SlackEventSubscription }> {
  return getSlackStore(store)
    .oauthApps.all()
    .flatMap((app) => (app.app_id && app.event_subscriptions ? [{ app, subscription: app.event_subscriptions }] : []));
}

/** Keeps the dispatcher's app subscriptions in sync with seeded and control-route config. */
export function syncSlackEventSubscriptions(store: Store, webhooks: WebhookDispatcher): void {
  const allowedOrigins = slackAllowedEventOrigins(store);
  const desired = new Map<string, SlackEventSubscription>();
  for (const { app, subscription } of appSubscriptions(store)) {
    const requestUrl = parseSlackRequestUrl(subscription.request_url, allowedOrigins);
    if (!app.app_id || !requestUrl) continue;
    desired.set(appSubscriptionRepo(app.app_id), { ...subscription, request_url: requestUrl });
  }

  for (const existing of webhooks.getSubscriptions("slack")) {
    if (!existing.repo?.startsWith(SLACK_APP_SUBSCRIPTION_REPO_PREFIX)) continue;
    if (!desired.has(existing.repo)) webhooks.unregister(existing.id);
  }

  for (const [repo, subscription] of desired) {
    const events = normalizeSlackBotEvents(subscription.bot_events) ?? [];
    const secret = subscription.signing_secret?.trim() || undefined;
    const current = webhooks.getSubscriptions("slack", repo);
    const existing = current.find((item) => item.active && item.url === subscription.request_url);
    if (existing) {
      webhooks.updateSubscription(existing.id, { events, secret });
      continue;
    }

    // A new request URL retires the old subscription instead of rewriting it, so retries of recorded
    // deliveries cannot be redirected to an endpoint that was configured afterwards.
    for (const stale of current) webhooks.updateSubscription(stale.id, { active: false });
    webhooks.register({
      url: subscription.request_url,
      events,
      active: true,
      ...(secret ? { secret } : {}),
      owner: "slack",
      repo,
    });
  }
}

export async function dispatchSlackEvent(
  store: Store,
  webhooks: WebhookDispatcher,
  teamId: string,
  event: Record<string, unknown>,
  recipient?: SlackInstallation,
) {
  syncSlackEventSubscriptions(store, webhooks);

  const ss = getSlackStore(store);
  const installations = recipient ? [recipient] : ss.installations.findBy("team_id", teamId);
  const normalizedEvent: Record<string, unknown> = {
    event_ts: event.type === "message" && typeof event.ts === "string" ? event.ts : generateTs(),
    ...event,
  };
  const channel = resolveSlackEventChannel(store, normalizedEvent);
  const legacyEventName = String(normalizedEvent.type);
  const appEventName =
    normalizedEvent.type === "message" ? (slackMessageSubscriptionName(channel) ?? "message") : legacyEventName;

  for (const installation of installations.length > 0 ? installations : [undefined]) {
    // Registered webhook subscriptions stay unfiltered and keep receiving the original event. Slack never follows
    // a redirect from an event receiver, so a 3xx is the delivery result rather than a hop to an unvalidated host.
    await webhooks.dispatch(
      legacyEventName,
      undefined,
      buildSlackEventEnvelope(store, teamId, normalizedEvent, installation),
      "slack",
      undefined,
      { redirect: "manual" },
    );

    if (!installation) continue;
    const app = ss.oauthApps.findOneBy("app_id", installation.app_id);
    if (!app?.event_subscriptions) continue;
    const appEvent = slackInstallationEvent(store, installation, normalizedEvent, channel);
    if (!appEvent) continue;
    await webhooks.dispatch(
      appEventName,
      undefined,
      buildSlackEventEnvelope(store, teamId, appEvent, installation),
      "slack",
      appSubscriptionRepo(installation.app_id),
      { redirect: "manual" },
    );
  }
}

function isConversationScopedEvent(type: string): boolean {
  return CONVERSATION_SCOPED_EVENT_PREFIXES.some((prefix) => type.startsWith(prefix));
}

function isSlackPrivateConversation(channel: SlackChannel): boolean {
  return channel.is_im || channel.is_mpim || channel.is_private;
}

function slackChannelHasBot(channel: SlackChannel, installation: SlackInstallation): boolean {
  return channel.members.includes(installation.bot_user_id);
}

/**
 * The event an installed app receives, or undefined when the app may not see it. Conversation scoped
 * events, and any event naming a DM, MPIM, or private channel, require the app's bot to be a member.
 * File events carry their own sharing, so they are scoped by the file instead.
 */
function slackInstallationEvent(
  store: Store,
  installation: SlackInstallation,
  event: Record<string, unknown>,
  channel: SlackChannel | undefined,
): Record<string, unknown> | undefined {
  const type = String(event.type);
  if (CONVERSATION_LEAVE_EVENTS.has(type)) return event;
  // Slack still tells a bot that it left the conversation.
  if (type === "member_left_channel" && event.user === installation.bot_user_id) return event;

  if (type.startsWith("file_")) return slackFileInstallationEvent(store, installation, event, channel);

  if (!isConversationScopedEvent(type) && !(channel && isSlackPrivateConversation(channel))) return event;
  if (!channel || !slackChannelHasBot(channel, installation)) return undefined;
  return event;
}

type SlackFileSharing = {
  user?: unknown;
  channels?: unknown;
  groups?: unknown;
  ims?: unknown;
  shares?: unknown;
};

/**
 * File events reach an app only when it can reach that file: the bot uploaded it, the event names a
 * conversation the bot belongs to, or the file is shared into one. Every other share of the file is removed
 * before delivery, so a private channel the bot is not in never shows up in the payload.
 */
function slackFileInstallationEvent(
  store: Store,
  installation: SlackInstallation,
  event: Record<string, unknown>,
  channel: SlackChannel | undefined,
): Record<string, unknown> | undefined {
  const visible = slackVisibleConversationIds(store, installation);
  // A share names the conversation it happened in, so that conversation alone decides delivery.
  if (channel && slackChannelHasBot(channel, installation)) return redactSlackFile(event, visible);
  if (String(event.type) === "file_shared") return undefined;

  const file = slackEventFileSharing(store, event);
  if (!file || !slackFileIsReachable(file, installation, visible)) return undefined;

  return redactSlackFile(event, visible);
}

/** The file an event describes, falling back to the stored record when the payload carries only an id. */
function slackEventFileSharing(store: Store, event: Record<string, unknown>): SlackFileSharing | undefined {
  const file = event.file;
  if (file && typeof file === "object" && !Array.isArray(file)) return file as SlackFileSharing;

  const fileId = typeof event.file_id === "string" ? event.file_id : undefined;
  const stored = fileId ? getSlackStore(store).files.findOneBy("file_id", fileId) : undefined;
  return stored
    ? { user: stored.user, channels: stored.channels, groups: stored.groups, ims: stored.ims, shares: stored.shares }
    : undefined;
}

function slackFileIsReachable(file: SlackFileSharing, installation: SlackInstallation, visible: Set<string>): boolean {
  if (typeof file.user === "string" && file.user === installation.bot_user_id) return true;
  return slackFileConversationIds(file).some((id) => visible.has(id));
}

function slackFileConversationIds(file: SlackFileSharing): string[] {
  const ids = new Set<string>();
  for (const value of [file.channels, file.groups, file.ims]) {
    if (!Array.isArray(value)) continue;
    for (const id of value) if (typeof id === "string") ids.add(id);
  }
  if (file.shares && typeof file.shares === "object" && !Array.isArray(file.shares)) {
    for (const bucket of Object.values(file.shares as Record<string, unknown>)) {
      if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) continue;
      for (const id of Object.keys(bucket)) ids.add(id);
    }
  }
  return [...ids];
}

/** A file reaches an app with only the conversations its bot can see. */
function redactSlackFile(event: Record<string, unknown>, visible: Set<string>): Record<string, unknown> {
  const filterIds = (value: unknown) =>
    Array.isArray(value) ? value.filter((id) => typeof id === "string" && visible.has(id)) : value;
  if (!event.file || typeof event.file !== "object" || Array.isArray(event.file)) return event;
  const file = event.file as Record<string, unknown>;

  return {
    ...event,
    file: {
      ...file,
      channels: filterIds(file.channels),
      groups: filterIds(file.groups),
      ims: filterIds(file.ims),
      shares: filterSlackFileShares(file.shares, visible),
    },
  };
}

function slackVisibleConversationIds(store: Store, installation: SlackInstallation): Set<string> {
  return new Set(
    getSlackStore(store)
      .channels.all()
      .filter((channel) => slackChannelHasBot(channel, installation))
      .map((channel) => channel.channel_id),
  );
}

function filterSlackFileShares(shares: unknown, visible: Set<string>): Record<string, unknown> {
  if (!shares || typeof shares !== "object" || Array.isArray(shares)) return {};
  const result: Record<string, unknown> = {};
  for (const [bucket, value] of Object.entries(shares as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const entries = Object.entries(value as Record<string, unknown>).filter(([channelId]) => visible.has(channelId));
    if (entries.length > 0) result[bucket] = Object.fromEntries(entries);
  }
  return result;
}

function resolveSlackEventChannel(store: Store, event: Record<string, unknown>): SlackChannel | undefined {
  const channelId =
    typeof event.channel === "string"
      ? event.channel
      : ((event.channel as { id?: string } | undefined)?.id ??
        (event.item as { channel?: string } | undefined)?.channel ??
        (typeof event.channel_id === "string" ? event.channel_id : undefined));
  return channelId ? getSlackStore(store).channels.findOneBy("channel_id", channelId) : undefined;
}

function buildSlackEventEnvelope(
  store: Store,
  teamId: string,
  event: Record<string, unknown>,
  installation?: SlackInstallation,
) {
  const ss = getSlackStore(store);
  const user = ss.users.all().find((user) => user.team_id === teamId && !user.deleted);
  const channel = resolveSlackEventChannel(store, event);
  const shared = channel ? isSlackConnectChannel(store, channel) : false;
  const author = typeof event.user === "string" ? ss.users.findOneBy("user_id", event.user) : undefined;
  return {
    type: "event_callback" as const,
    token: store.getData<string>("slack.verification_token") ?? "emulate-verification-token",
    team_id: teamId,
    api_app_id: installation?.app_id ?? "A000000001",
    authorizations: [
      {
        enterprise_id: null,
        team_id: teamId,
        user_id: installation?.bot_user_id ?? user?.user_id ?? "U000000001",
        is_bot: installation ? true : (user?.is_bot ?? false),
        is_enterprise_install: false,
      },
    ],
    event_id: `Ev${randomUUID().replaceAll("-", "")}`,
    event_time: Math.floor(Date.now() / 1000),
    ...(channel ? { is_ext_shared_channel: shared } : {}),
    event: {
      ...(event.type === "message" && channel
        ? { channel_type: channel.is_im ? "im" : channel.is_mpim ? "mpim" : channel.is_private ? "group" : "channel" }
        : {}),
      ...event,
      ...(shared && event.type === "app_mention" && author && author.team_id !== teamId
        ? { user_team: author.team_id, source_team: author.team_id }
        : {}),
    },
  };
}

export function resolveSlackEventTeamId(c: Context, store: Store, fallbackTeamId?: string): string {
  const slackStore = getSlackStore(store);
  const token = c.get("authToken");
  const tokenTeamId = token ? slackStore.tokens.findOneBy("token", token)?.team_id : undefined;
  return tokenTeamId ?? fallbackTeamId ?? slackStore.teams.all()[0]?.team_id ?? "T000000001";
}
