import { randomUUID } from "node:crypto";
import type { Context, Store, WebhookDispatcher, WebhookEgressPolicy } from "@emulators/core";
import { isSlackConnectChannel } from "./connect.js";
import type { SlackChannel, SlackEventSubscription, SlackInstallation, SlackOAuthApp } from "./entities.js";
import {
  generateTs,
  normalizeSlackBotEvents,
  parseSlackRequestUrl,
  SLACK_APP_SUBSCRIPTION_REPO_PREFIX,
  slackAllowedEventOrigins,
  slackEventEgressPolicy,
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

/**
 * The configuration revision each app was last reconciled at. A rejected endpoint and an empty event list are
 * recorded too, so an unchanged configuration is settled once instead of repeating its address lookup on every
 * event the workspace emits. A changed URL, event list, secret, or allowlist produces a new revision.
 */
const reconciledRevisions = new WeakMap<Store, { generation: number; revisions: Map<string, string> }>();

function storeReconciledRevisions(store: Store, create = false): Map<string, string> | undefined {
  const entry = reconciledRevisions.get(store);
  if (entry && entry.generation === store.generation) return entry.revisions;
  if (!create) {
    if (entry) reconciledRevisions.delete(store);
    return undefined;
  }
  const revisions = new Map<string, string>();
  reconciledRevisions.set(store, { generation: store.generation, revisions });
  return revisions;
}

function appSubscriptionRevision(subscription: SlackEventSubscription, allowedOrigins: readonly string[]): string {
  return JSON.stringify([
    subscription.request_url,
    subscription.bot_events ?? null,
    subscription.signing_secret ?? null,
    allowedOrigins,
  ]);
}

function appRevisionSettled(store: Store, repo: string, revision: string): boolean {
  return storeReconciledRevisions(store)?.get(repo) === revision;
}

function markAppRevisionSettled(store: Store, repo: string, revision: string): void {
  storeReconciledRevisions(store, true)!.set(repo, revision);
}

/** A configuration that was removed settles nothing, so restoring the same revision reconciles it again. */
function clearAppRevision(store: Store, repo: string): void {
  storeReconciledRevisions(store)?.delete(repo);
}

/** Removes the app's dispatcher subscriptions, so a receiver that is no longer usable stops receiving events. */
function unregisterAppSubscriptions(webhooks: WebhookDispatcher, repo: string): void {
  for (const subscription of webhooks.getSubscriptions("slack", repo)) webhooks.unregister(subscription.id);
}

/** Drops the subscriptions of apps whose configuration is gone. It reads stored state only, so no lookup runs. */
function pruneAppSubscriptions(store: Store, webhooks: WebhookDispatcher, configuredRepos: Set<string>): void {
  for (const existing of webhooks.getSubscriptions("slack")) {
    if (!existing.repo?.startsWith(SLACK_APP_SUBSCRIPTION_REPO_PREFIX)) continue;
    if (configuredRepos.has(existing.repo)) continue;
    webhooks.unregister(existing.id);
    clearAppRevision(store, existing.repo);
  }
  const revisions = storeReconciledRevisions(store);
  if (revisions) {
    for (const repo of revisions.keys()) {
      if (!configuredRepos.has(repo)) revisions.delete(repo);
    }
  }
}

/** Reads one app's current subscription, applying the same request URL checks the registration uses. */
function desiredAppSubscription(
  store: Store,
  appId: string,
  allowedOrigins: readonly string[],
): SlackEventSubscription | undefined {
  const app = getSlackStore(store).oauthApps.findOneBy("app_id", appId);
  const subscription = app?.event_subscriptions;
  if (!app?.app_id || !subscription) return undefined;
  const requestUrl = parseSlackRequestUrl(subscription.request_url, allowedOrigins);
  return requestUrl ? { ...subscription, request_url: requestUrl } : undefined;
}

/**
 * Serializes reconciliation per app. Two syncs for the same app never run together, so a parallel first sync
 * updates the subscription the previous one registered instead of adding a second active one.
 */
const appSyncQueues = new Map<string, Promise<void>>();

function queueAppSync(repo: string, task: () => Promise<void>): Promise<void> {
  const previous = appSyncQueues.get(repo) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  appSyncQueues.set(repo, tail);
  void tail.then(() => {
    if (appSyncQueues.get(repo) === tail) appSyncQueues.delete(repo);
  });
  return run;
}

/**
 * Reconciles one app's dispatcher subscription. The desired revision is read again after the DNS lookup, so a
 * concurrent delete or replacement retires this snapshot instead of registering an endpoint that is no longer
 * configured. The reads and the registration stay in one synchronous block inside the per-app queue, which
 * makes the comparison atomic with the write.
 *
 * `recheck` marks the reconciliation an explicit save asked for. It is queued behind every reconciliation that
 * started earlier, so it looks the endpoint up again instead of reusing a result those settled after the save.
 */
async function reconcileAppSubscription(
  store: Store,
  webhooks: WebhookDispatcher,
  repo: string,
  snapshot: SlackEventSubscription,
  allowedOrigins: readonly string[],
  egress: WebhookEgressPolicy,
  recheck = false,
): Promise<void> {
  const appId = repo.slice(SLACK_APP_SUBSCRIPTION_REPO_PREFIX.length);

  const desired = desiredAppSubscription(store, appId, allowedOrigins);
  // A previous sync already retired this snapshot, or the app no longer has a usable subscription.
  if (!desired) {
    clearAppRevision(store, repo);
    return;
  }
  if (desired.request_url !== snapshot.request_url) return;

  const revision = appSubscriptionRevision(desired, allowedOrigins);
  // This revision was already settled, as a registered receiver, an empty event list, or a refused endpoint,
  // so neither subscription updates nor DNS lookups repeat until the configuration changes. An explicit save
  // asked for this reconciliation, so it checks the endpoint itself instead of trusting a settled result.
  if (!recheck && appRevisionSettled(store, repo, revision)) return;

  const events = normalizeSlackBotEvents(desired.bot_events) ?? [];
  const secret = desired.signing_secret?.trim() || undefined;
  // An explicit empty event list subscribes to nothing, so no receiver stays active and no lookup is needed.
  if (events.length === 0) {
    unregisterAppSubscriptions(webhooks, repo);
    markAppRevisionSettled(store, repo, revision);
    return;
  }

  const current = webhooks.getSubscriptions("slack", repo);
  const existing = current.find((item) => item.active && item.url === desired.request_url);
  if (existing) {
    webhooks.updateSubscription(existing.id, { events, secret, egress });
    markAppRevisionSettled(store, repo, revision);
    return;
  }

  // A name that answers with a blocked address is left unregistered, the same way every delivery refuses it. The
  // receiver that was active for the previous configuration is removed with it, so a rejected replacement cannot
  // leave an endpoint running that the app no longer configures.
  if (await webhooks.findBlockedAddress(new URL(desired.request_url), egress)) {
    unregisterAppSubscriptions(webhooks, repo);
    markAppRevisionSettled(store, repo, revision);
    return;
  }

  // The lookup suspended this reconciliation; only register if the desired revision did not change meanwhile.
  const settled = desiredAppSubscription(store, appId, allowedOrigins);
  if (!settled || settled.request_url !== desired.request_url) return;

  // A new request URL retires the old subscription instead of rewriting it, so retries of recorded
  // deliveries cannot be redirected to an endpoint that was configured afterwards.
  const settledEvents = normalizeSlackBotEvents(settled.bot_events) ?? [];
  const settledSecret = settled.signing_secret?.trim() || undefined;
  for (const stale of webhooks.getSubscriptions("slack", repo)) {
    webhooks.updateSubscription(stale.id, { active: false });
  }
  webhooks.register({
    url: settled.request_url,
    events: settledEvents,
    active: true,
    ...(settledSecret ? { secret: settledSecret } : {}),
    owner: "slack",
    repo,
    egress,
  });
  markAppRevisionSettled(store, repo, appSubscriptionRevision(settled, allowedOrigins));
}

/**
 * Settles one app's configuration: an endpoint that cannot be used or an empty event list removes its
 * subscriptions without a lookup, and an unchanged revision is not looked up again.
 *
 * `recheck` drops this app's settled revision inside the per-app queue and reconciles the stored configuration
 * again, so an explicit save is never answered by a result that a reconciliation already in flight settled after
 * the save passed its own checks.
 */
async function syncAppSubscription(
  store: Store,
  webhooks: WebhookDispatcher,
  appId: string,
  subscription: SlackEventSubscription,
  allowedOrigins: readonly string[],
  egress: WebhookEgressPolicy,
  recheck = false,
): Promise<void> {
  const repo = appSubscriptionRepo(appId);
  const rawRevision = appSubscriptionRevision(subscription, allowedOrigins);
  const requestUrl = parseSlackRequestUrl(subscription.request_url, allowedOrigins);
  const events = normalizeSlackBotEvents(subscription.bot_events) ?? [];
  if (!requestUrl || events.length === 0) {
    if (!recheck && appRevisionSettled(store, repo, rawRevision)) return;
    unregisterAppSubscriptions(webhooks, repo);
    markAppRevisionSettled(store, repo, rawRevision);
    return;
  }
  const normalized = { ...subscription, request_url: requestUrl };
  if (!recheck && appRevisionSettled(store, repo, appSubscriptionRevision(normalized, allowedOrigins))) return;

  await queueAppSync(repo, async () => {
    // The invalidation runs after every reconciliation queued earlier, so none of them can settle this revision
    // again behind the save, and the reconciliation this save queued owns the result it settles.
    if (recheck) clearAppRevision(store, repo);
    await reconcileAppSubscription(store, webhooks, repo, normalized, allowedOrigins, egress, recheck);
  });
}

/** Options for a sync. `recheckAppId` reconciles that app again even when its revision was already settled. */
export interface SlackEventSubscriptionSyncOptions {
  recheckAppId?: string;
}

/** Keeps the dispatcher's app subscriptions in sync with seeded and control-route config. */
export async function syncSlackEventSubscriptions(
  store: Store,
  webhooks: WebhookDispatcher,
  options: SlackEventSubscriptionSyncOptions = {},
): Promise<void> {
  const allowedOrigins = slackAllowedEventOrigins(store);
  // Each registered subscription carries the address policy its deliveries are checked against.
  const egress = slackEventEgressPolicy(allowedOrigins);
  const apps = appSubscriptions(store);
  const configuredRepos = new Set(apps.flatMap(({ app }) => (app.app_id ? [appSubscriptionRepo(app.app_id)] : [])));

  pruneAppSubscriptions(store, webhooks, configuredRepos);

  await Promise.all(
    apps.map(({ app, subscription }) =>
      app.app_id
        ? syncAppSubscription(
            store,
            webhooks,
            app.app_id,
            subscription,
            allowedOrigins,
            egress,
            app.app_id === options.recheckAppId,
          )
        : undefined,
    ),
  );
}

export async function dispatchSlackEvent(
  store: Store,
  webhooks: WebhookDispatcher,
  teamId: string,
  event: Record<string, unknown>,
  recipient?: SlackInstallation,
) {
  const ss = getSlackStore(store);
  const allowedOrigins = slackAllowedEventOrigins(store);
  // Each registered subscription carries the address policy its deliveries are checked against.
  const egress = slackEventEgressPolicy(allowedOrigins);
  // A removed configuration stops receiving events even before the next control-route sync, and this reads
  // stored state only, so it costs no address lookup.
  pruneAppSubscriptions(
    store,
    webhooks,
    new Set(appSubscriptions(store).flatMap(({ app }) => (app.app_id ? [appSubscriptionRepo(app.app_id)] : []))),
  );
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
    const subscription = app?.event_subscriptions;
    if (!app?.app_id || !subscription) continue;

    // Dispatch reconciles only an app that can receive this event. A configuration with no subscribed events
    // retires its subscriptions without a lookup, and an app subscribed to other events is left untouched, so
    // neither repeats address validation on events it never receives.
    const subscribedEvents = normalizeSlackBotEvents(subscription.bot_events) ?? [];
    if (subscribedEvents.length === 0) {
      unregisterAppSubscriptions(webhooks, appSubscriptionRepo(app.app_id));
      continue;
    }
    if (!subscribedEvents.includes("*") && !subscribedEvents.includes(appEventName)) continue;

    const appEvent = slackInstallationEvent(store, installation, normalizedEvent, channel);
    if (!appEvent) continue;
    await syncAppSubscription(store, webhooks, app.app_id, subscription, allowedOrigins, egress);
    await webhooks.dispatch(
      appEventName,
      undefined,
      buildSlackEventEnvelope(store, teamId, appEvent, installation),
      "slack",
      appSubscriptionRepo(app.app_id),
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
  // A message the bot can read can still share a file into conversations the bot cannot.
  return redactSlackMessageFiles(event, slackVisibleConversationIds(store, installation));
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

const SLACK_FILE_SHARE_FIELDS = ["channels", "groups", "ims", "shares"] as const;
const SLACK_FILE_SHARE_ID_FIELDS = ["channels", "groups", "ims"] as const;

/** The message a nested payload holds: the changed message, the replaced one, or the item a pin names. */
const SLACK_NESTED_MESSAGE_FIELDS = ["message", "previous_message", "item"] as const;
const SLACK_NESTED_MESSAGE_DEPTH = 3;

/** A file reaches an app with only the conversations its bot can see. */
function redactSlackFile(event: Record<string, unknown>, visible: Set<string>): Record<string, unknown> {
  if (!event.file || typeof event.file !== "object" || Array.isArray(event.file)) return event;
  const file = event.file as Record<string, unknown>;

  return {
    ...event,
    file: {
      ...file,
      channels: filterSlackFileShareIds(file.channels, visible),
      groups: filterSlackFileShareIds(file.groups, visible),
      ims: filterSlackFileShareIds(file.ims, visible),
      shares: filterSlackFileShares(file.shares, visible),
    },
  };
}

function filterSlackFileShareIds(value: unknown, visible: Set<string>): unknown {
  return Array.isArray(value) ? value.filter((id) => typeof id === "string" && visible.has(id)) : value;
}

/** The same scoping for a file embedded in a message, which keeps whichever share fields the payload carries. */
function redactSlackNestedFile(file: Record<string, unknown>, visible: Set<string>): Record<string, unknown> {
  const redacted: Record<string, unknown> = { ...file };
  for (const field of SLACK_FILE_SHARE_ID_FIELDS) {
    if (Array.isArray(redacted[field])) redacted[field] = filterSlackFileShareIds(redacted[field], visible);
  }
  if (redacted.shares !== undefined) redacted.shares = filterSlackFileShares(redacted.shares, visible);
  return redacted;
}

function isSlackRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A file object carries an id and at least one share field, which leaves other `files` data untouched. */
function isSlackFileShare(value: unknown): value is Record<string, unknown> {
  return (
    isSlackRecord(value) && typeof value.id === "string" && SLACK_FILE_SHARE_FIELDS.some((field) => field in value)
  );
}

/**
 * A message event can carry file shares at the top of the event, on the message it changed, on the message it
 * replaced, and on the item a pin names. Each share is scoped to the conversations the app's bot can see before
 * the envelope leaves the emulator.
 */
function redactSlackMessageFiles(
  message: Record<string, unknown>,
  visible: Set<string>,
  depth = 0,
): Record<string, unknown> {
  const redacted: Record<string, unknown> = { ...message };
  if (Array.isArray(message.files)) {
    redacted.files = message.files.map((file) =>
      isSlackFileShare(file) ? redactSlackNestedFile(file, visible) : file,
    );
  }
  if (isSlackFileShare(message.file)) redacted.file = redactSlackNestedFile(message.file, visible);
  if (depth >= SLACK_NESTED_MESSAGE_DEPTH) return redacted;
  for (const field of SLACK_NESTED_MESSAGE_FIELDS) {
    const nested = message[field];
    if (isSlackRecord(nested)) redacted[field] = redactSlackMessageFiles(nested, visible, depth + 1);
  }
  return redacted;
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
    // Slack event IDs are "Ev" followed by upper-case letters and digits, so receivers that validate the format
    // accept emulated callbacks.
    event_id: `Ev${randomUUID().replaceAll("-", "").toUpperCase()}`,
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
