import type { Context, Hono } from "@emulators/core";
import type { ServicePlugin, Store, WebhookDispatcher, TokenMap, AppEnv, RouteContext } from "@emulators/core";
import { getSlackStore } from "./store.js";
import {
  generateSlackId,
  isSlackStrictScopes,
  normalizeSlackBotEvents,
  parseSlackBasicAuth,
  parseSlackOriginUrl,
  parseSlackRequestUrl,
  slackAllowedEventOrigins,
  slackError,
  slackGrantedScopes,
  setSlackScopesHeader,
  SLACK_APP_SUBSCRIPTION_REPO_PREFIX,
} from "./helpers.js";
import { isSlackTokenInvalidated, isSlackTokenRevoked, slackRequestToken } from "./tokens.js";
import type {
  SlackEventSubscription,
  SlackOAuthApp,
  SlackPresence,
  SlackTokenType,
  SlackUserProfile,
} from "./entities.js";
import { authRoutes } from "./routes/auth.js";
import { appsRoutes } from "./routes/apps.js";
import { chatRoutes } from "./routes/chat.js";
import { conversationsRoutes } from "./routes/conversations.js";
import { usersRoutes } from "./routes/users.js";
import { reactionsRoutes } from "./routes/reactions.js";
import { teamRoutes } from "./routes/team.js";
import { oauthRoutes } from "./routes/oauth.js";
import { openidRoutes } from "./routes/openid.js";
import { webhookRoutes } from "./routes/webhooks.js";
import { filesRoutes } from "./routes/files.js";
import { pinsRoutes } from "./routes/pins.js";
import { bookmarksRoutes } from "./routes/bookmarks.js";
import { viewsRoutes } from "./routes/views.js";
import { searchRoutes } from "./routes/search.js";
import {
  isEligibleUsergroupMember,
  isUsergroupDisabled,
  syncUsergroupMembersToDefaultChannels,
  usergroupsRoutes,
  validateUsergroupFields,
} from "./routes/usergroups.js";
import { eventRetryRoutes } from "./routes/event-retries.js";
import { eventSubscriptionRoutes } from "./routes/event-subscriptions.js";
import { interactionRoutes } from "./routes/interactions.js";
import { slackRequestHeaders } from "./signing.js";
import { inspectorRoutes } from "./routes/inspector.js";

export { getSlackStore, type SlackStore } from "./store.js";
export * from "./entities.js";

export interface SlackSeedConfig {
  port?: number;
  team?: {
    name?: string;
    domain?: string;
  };
  users?: Array<{
    name: string;
    team_id?: string;
    is_stranger?: boolean;
    real_name?: string;
    email?: string;
    is_admin?: boolean;
    profile?: Partial<SlackUserProfile>;
    presence?: SlackPresence;
  }>;
  channels?: Array<{
    name: string;
    is_ext_shared?: boolean;
    topic?: string;
    purpose?: string;
    is_private?: boolean;
  }>;
  bots?: Array<{
    name: string;
  }>;
  usergroups?: Array<{
    name: string;
    handle?: string;
    description?: string;
    users?: string[];
    channels?: string[];
    disabled?: boolean;
  }>;
  oauth_apps?: Array<{
    app_id?: string;
    client_id: string;
    client_secret: string;
    name: string;
    redirect_uris: string[];
    scopes?: string[] | string;
    user_scopes?: string[] | string;
    bot_id?: string;
    bot_user_id?: string;
    bot_name?: string;
    interactivity_url?: string;
    event_subscriptions?: {
      request_url: string;
      bot_events?: string[] | string;
      signing_secret?: string;
    };
  }>;
  tokens?: Array<{
    token: string;
    type?: SlackTokenType;
    user?: string;
    user_id?: string;
    scopes?: string[] | string;
    app_id?: string;
    client_id?: string;
    team_id?: string;
    bot_id?: string;
    bot_user_id?: string;
    authed_user_id?: string;
  }>;
  incoming_webhooks?: Array<{
    channel: string;
    label?: string;
  }>;
  strict_scopes?: boolean;
  signing_secret?: string;
  verification_token?: string;
  response_url_base?: string;
  event_subscription_allowed_origins?: string[];
  view_trigger_ttl_seconds?: number;
}

const DEFAULT_SLACK_SCOPES = [
  "chat:write",
  "channels:read",
  "channels:history",
  "channels:join",
  "channels:manage",
  "channels:write",
  "groups:read",
  "groups:history",
  "groups:write",
  "im:read",
  "im:history",
  "im:write",
  "mpim:read",
  "mpim:history",
  "mpim:write",
  "users:read",
  "users:read.email",
  "users.profile:read",
  "users.profile:write",
  "users:write",
  "files:read",
  "files:write",
  "pins:read",
  "pins:write",
  "bookmarks:read",
  "bookmarks:write",
  "reactions:read",
  "reactions:write",
  "search:read",
  "team:read",
  "usergroups:read",
  "usergroups:write",
];

function seedDefaults(store: Store, _baseUrl: string): void {
  const ss = getSlackStore(store);

  const teamId = "T000000001";

  ss.teams.insert({
    team_id: teamId,
    name: "Emulate",
    domain: "emulate",
  });

  const userId = "U000000001";
  ss.users.insert({
    user_id: userId,
    team_id: teamId,
    name: "admin",
    real_name: "Admin User",
    email: "admin@emulate.dev",
    is_admin: true,
    is_bot: false,
    deleted: false,
    profile: {
      display_name: "admin",
      real_name: "Admin User",
      email: "admin@emulate.dev",
      image_48: "",
      image_192: "",
      real_name_normalized: "Admin User",
      display_name_normalized: "admin",
      status_text: "",
      status_emoji: "",
      status_emoji_display_info: [],
      status_expiration: 0,
    },
    presence: "active",
    manual_presence: "auto",
    connection_count: 1,
    last_activity: Math.floor(Date.now() / 1000),
  });

  ss.channels.insert({
    channel_id: "C000000001",
    team_id: teamId,
    name: "general",
    is_channel: true,
    is_private: false,
    is_archived: false,
    topic: { value: "General discussion", creator: userId, last_set: Math.floor(Date.now() / 1000) },
    purpose: { value: "A place for general discussion", creator: userId, last_set: Math.floor(Date.now() / 1000) },
    members: [userId],
    creator: userId,
    num_members: 1,
  });

  ss.channels.insert({
    channel_id: "C000000002",
    team_id: teamId,
    name: "random",
    is_channel: true,
    is_private: false,
    is_archived: false,
    topic: { value: "Random stuff", creator: userId, last_set: Math.floor(Date.now() / 1000) },
    purpose: {
      value: "A place for non-work-related chatter",
      creator: userId,
      last_set: Math.floor(Date.now() / 1000),
    },
    members: [userId],
    creator: userId,
    num_members: 1,
  });

  // Default incoming webhook for #general
  ss.incomingWebhooks.insert({
    token: "X000000001",
    team_id: teamId,
    bot_id: "B000000001",
    default_channel: "general",
    label: "Default Webhook",
    url: `/services/${teamId}/B000000001/X000000001`,
  });
}

export function seedFromConfig(store: Store, _baseUrl: string, config: SlackSeedConfig): void {
  const ss = getSlackStore(store);

  if (config.event_subscription_allowed_origins !== undefined) {
    const origins: string[] = [];
    for (const candidate of config.event_subscription_allowed_origins) {
      const origin = parseSlackOriginUrl(candidate);
      if (!origin) throw new Error("Slack event_subscription_allowed_origins must be absolute http(s) origins");
      origins.push(origin);
    }
    store.setData("slack.event_subscription_allowed_origins", origins);
  }

  if (config.team) {
    const existing = ss.teams.all()[0];
    if (existing) {
      ss.teams.update(existing.id, {
        name: config.team.name ?? existing.name,
        domain: config.team.domain ?? existing.domain,
      });
    }
  }

  const team = ss.teams.all()[0];
  const teamId = team?.team_id ?? "T000000001";

  if (config.users) {
    for (const u of config.users) {
      const existing = ss.users.all().find((eu) => eu.name === u.name);
      if (existing) continue;

      const userId = generateSlackId("U");
      const email = u.profile?.email ?? u.email ?? `${u.name}@emulate.dev`;
      const realName = u.real_name ?? u.name;
      const profile = normalizeSeedProfile({
        display_name: u.name,
        real_name: realName,
        email,
        image_48: "",
        image_192: "",
        ...u.profile,
      });
      ss.users.insert({
        user_id: userId,
        team_id: u.team_id ?? teamId,
        is_stranger: u.is_stranger ?? false,
        name: u.name,
        real_name: profile.real_name,
        email: profile.email,
        is_admin: u.is_admin ?? false,
        is_bot: false,
        deleted: false,
        profile,
        presence: u.presence ?? "active",
        manual_presence: u.presence === "away" ? "away" : "auto",
        connection_count: u.presence === "away" ? 0 : 1,
        last_activity: u.presence === "away" ? undefined : Math.floor(Date.now() / 1000),
      });
    }
  }

  if (config.channels) {
    for (const ch of config.channels) {
      const existing = ss.channels.findOneBy("name", ch.name);
      if (existing) continue;

      const creator = ss.users.all()[0]?.user_id ?? "U000000001";
      const now = Math.floor(Date.now() / 1000);
      const isPrivate = ch.is_private ?? false;

      ss.channels.insert({
        channel_id: generateSlackId("C"),
        team_id: teamId,
        name: ch.name,
        is_ext_shared: ch.is_ext_shared ?? false,
        is_channel: !isPrivate,
        is_private: isPrivate,
        is_archived: false,
        topic: { value: ch.topic ?? "", creator, last_set: now },
        purpose: { value: ch.purpose ?? "", creator, last_set: now },
        members: ss.users.all().map((u) => u.user_id),
        creator,
        num_members: ss.users.all().length,
      });
    }
  }

  if (config.usergroups) {
    const creator = ss.users.all().find((user) => !user.deleted && !user.is_bot)?.user_id ?? "U000000001";
    const now = Math.floor(Date.now() / 1000);
    for (const ug of config.usergroups) {
      const name = ug.name.trim();
      const handle = (ug.handle ?? "").trim();
      const channels = [...new Set((ug.channels ?? []).map((ref) => resolveSeedUsergroupChannel(ss, ug.name, ref)))];
      const users = [...new Set((ug.users ?? []).map((ref) => resolveSeedUsergroupUser(ss, teamId, ug.name, ref)))];
      const validationError = validateUsergroupFields(ss, { name, handle, channels });
      if (validationError) throw new Error(`Slack seed usergroup "${ug.name}" is invalid: ${validationError}`);

      const group = ss.usergroups.insert({
        usergroup_id: generateSlackId("S"),
        team_id: teamId,
        name,
        handle,
        description: ug.description ?? "",
        channels,
        users,
        date_create: now,
        date_update: now,
        date_delete: ug.disabled ? now : 0,
        created_by: creator,
        updated_by: creator,
        deleted_by: ug.disabled ? creator : null,
      });
      if (!isUsergroupDisabled(group)) syncUsergroupMembersToDefaultChannels(ss, group.users, group.channels);
    }
  }

  if (config.bots) {
    for (const b of config.bots) {
      const existing = ss.bots.all().find((eb) => eb.name === b.name);
      if (existing) continue;

      ss.bots.insert({
        bot_id: generateSlackId("B"),
        name: b.name,
        deleted: false,
        icons: { image_48: "" },
      });
    }
  }

  if (config.oauth_apps) {
    for (const oa of config.oauth_apps) {
      const existing = ss.oauthApps.findOneBy("client_id", oa.client_id);
      if (existing) {
        if (oa.interactivity_url !== undefined) {
          ss.oauthApps.update(existing.id, { interactivity_url: oa.interactivity_url });
        }
        if (oa.event_subscriptions !== undefined) {
          ss.oauthApps.update(existing.id, {
            event_subscriptions: seedEventSubscription(store, oa.event_subscriptions),
          });
        }
        if (!existing.app_id) {
          ss.oauthApps.update(existing.id, { app_id: oa.app_id ?? generateSlackId("A") });
        }
        continue;
      }

      ss.oauthApps.insert({
        app_id: oa.app_id ?? generateSlackId("A"),
        client_id: oa.client_id,
        client_secret: oa.client_secret,
        name: oa.name,
        redirect_uris: oa.redirect_uris,
        scopes: normalizeScopes(oa.scopes),
        user_scopes: normalizeScopes(oa.user_scopes),
        bot_id: oa.bot_id,
        bot_user_id: oa.bot_user_id,
        bot_name: oa.bot_name,
        interactivity_url: oa.interactivity_url,
        ...(oa.event_subscriptions
          ? { event_subscriptions: seedEventSubscription(store, oa.event_subscriptions) }
          : {}),
      });
    }

    const installer = ss.users.all().find((user) => !user.deleted && !user.is_bot) ?? ss.users.all()[0];
    for (const appRecord of ss.oauthApps.all()) {
      seedOAuthInstallation(ss, teamId, installer?.user_id ?? "U000000001", appRecord);
    }
  }

  if (config.tokens) {
    for (const token of config.tokens) {
      const value = token.token.trim();
      if (!value || ss.tokens.findOneBy("token", value)) continue;

      const userId =
        resolveSeedTokenUserId(ss, token.user_id ?? token.user) ?? ss.users.all()[0]?.user_id ?? "U000000001";
      ss.tokens.insert({
        token: value,
        token_type: token.type ?? "test",
        team_id: token.team_id ?? teamId,
        user_id: userId,
        scopes: normalizeScopes(token.scopes, DEFAULT_SLACK_SCOPES),
        app_id: token.app_id,
        client_id: token.client_id,
        bot_id: token.bot_id,
        bot_user_id: token.bot_user_id,
        authed_user_id: token.authed_user_id,
      });
    }
  }

  if (config.incoming_webhooks) {
    const firstBot = ss.bots.all()[0];
    const botId = firstBot?.bot_id ?? "B000000001";

    for (const wh of config.incoming_webhooks) {
      const token = generateSlackId("X");
      ss.incomingWebhooks.insert({
        token,
        team_id: teamId,
        bot_id: botId,
        default_channel: wh.channel,
        label: wh.label ?? wh.channel,
        url: `/services/${teamId}/${botId}/${token}`,
      });
    }
  }

  if (config.view_trigger_ttl_seconds !== undefined) {
    if (!Number.isFinite(config.view_trigger_ttl_seconds) || config.view_trigger_ttl_seconds <= 0) {
      throw new Error("Slack view_trigger_ttl_seconds must be a positive number");
    }
    store.setData("slack.view_trigger_ttl_seconds", config.view_trigger_ttl_seconds);
  }

  if (config.signing_secret !== undefined) {
    store.setData("slack.signing_secret", config.signing_secret);
  }

  if (config.response_url_base !== undefined) {
    // The base replaces Slack's public hooks host, so a path, query, or fragment would corrupt response URLs.
    const origin = parseSlackOriginUrl(config.response_url_base);
    if (!origin) {
      throw new Error("Slack response_url_base must be an absolute http(s) origin without a path, query, or fragment");
    }
    store.setData("slack.response_url_base", origin);
  }

  if (config.verification_token !== undefined) {
    store.setData("slack.verification_token", config.verification_token);
  }

  if (config.strict_scopes !== undefined) {
    store.setData("slack.strict_scopes", config.strict_scopes);
  }
}

const SLACK_OPENID_TOKEN_PATH = "/api/openid.connect.token";
/** The OAuth and OpenID token endpoints take HTTP Basic client credentials instead of a Slack token. */
const SLACK_CLIENT_CREDENTIAL_PATHS = new Set(["/api/oauth.v2.access", SLACK_OPENID_TOKEN_PATH]);

function slackWebApiAcceptsGet(method: string, path: string): boolean {
  // The OpenID code exchange stays POST only: a token must never be minted by a URL a crawler can follow.
  if (path === SLACK_OPENID_TOKEN_PATH) return false;
  return method.toUpperCase() === "POST" && (path === "/api" || path.startsWith("/api/"));
}

export const slackPlugin: ServicePlugin = {
  name: "slack",
  register(app: Hono<AppEnv>, store: Store, webhooks: WebhookDispatcher, baseUrl: string, tokenMap?: TokenMap): void {
    webhooks.setHeaderFactory(({ body, subscription }) =>
      slackRequestHeaders(
        store,
        body,
        "application/json",
        subscription.repo?.startsWith(SLACK_APP_SUBSCRIPTION_REPO_PREFIX) ? subscription.secret : undefined,
      ),
    );

    app.use("*", async (c, next) => {
      const token = await slackRequestToken(c);
      // The OAuth and OpenID token endpoints take HTTP Basic client credentials rather than a Slack token, so a Basic
      // header there is not a credential whose granted scopes could be reported.
      const clientCredentialExchange =
        SLACK_CLIENT_CREDENTIAL_PATHS.has(c.req.path) && Boolean(parseSlackBasicAuth(c.req.header("Authorization")));
      if (c.req.path.startsWith("/api/") && token && isSlackTokenRevoked(store, token)) {
        return slackError(c, "token_revoked");
      }
      // auth.revoke leaves the token invalid in every mode, so the fallback user does not take over.
      if (c.req.path.startsWith("/api/") && token && isSlackTokenInvalidated(store, token)) {
        return slackError(c, "invalid_auth");
      }
      // In strict mode an unknown token is invalid credentials instead of the fallback user.
      if (
        c.req.path.startsWith("/api/") &&
        token &&
        isSlackStrictScopes(store) &&
        !clientCredentialExchange &&
        !getSlackStore(store).tokens.findOneBy("token", token) &&
        !tokenMap?.has(token)
      ) {
        return slackError(c, "invalid_auth");
      }
      applySlackTokenAuth(c, store, token);
      // Slack reports the calling token's granted scopes on every Web API response to it, error responses included, and
      // @slack/web-api reads them back as response_metadata.scopes. Setting the header before the routes run keeps it
      // on responses the error handler builds for a route that throws.
      if (c.req.path.startsWith("/api/") && token && c.get("authUser") && !clientCredentialExchange) {
        setSlackScopesHeader(c, slackGrantedScopes(c));
      }
      await next();
    });

    const ctx: RouteContext = { app, store, webhooks, baseUrl, tokenMap };
    // Slack accepts Web API arguments as a GET query string, a POST body, or both.
    // Mirror each /api POST route onto GET. Leave block-actions simulation and other non-API routes alone.
    const originalOn = app.on;
    app.on = ((
      method: string,
      path: string,
      ...handlers: Parameters<Hono<AppEnv>["on"]> extends [string, string, ...infer Rest] ? Rest : never
    ) => {
      const registered = originalOn.call(app, method, path, ...handlers);
      if (
        slackWebApiAcceptsGet(method, path) &&
        !app.routeTable.some((route) => route.method === "GET" && route.path === path)
      ) {
        originalOn.call(app, "GET", path, ...handlers);
      }
      return registered;
    }) as Hono<AppEnv>["on"];
    try {
      authRoutes(ctx);
      appsRoutes(ctx);
      chatRoutes(ctx);
      conversationsRoutes(ctx);
      usersRoutes(ctx);
      reactionsRoutes(ctx);
      teamRoutes(ctx);
      oauthRoutes(ctx);
      openidRoutes(ctx);
      webhookRoutes(ctx);
      filesRoutes(ctx);
      pinsRoutes(ctx);
      bookmarksRoutes(ctx);
      usergroupsRoutes(ctx);
      viewsRoutes(ctx);
      searchRoutes(ctx);
      interactionRoutes(ctx);
      eventRetryRoutes(ctx);
      eventSubscriptionRoutes(ctx);
      inspectorRoutes(ctx);
    } finally {
      app.on = originalOn;
    }
  },
  seed(store: Store, baseUrl: string): void {
    seedDefaults(store, baseUrl);
  },
  requestToken: slackRequestToken,
};

export default slackPlugin;

function seedEventSubscription(
  store: Store,
  input: {
    request_url: string;
    bot_events?: string[] | string;
    signing_secret?: string;
  },
): SlackEventSubscription {
  const botEvents = normalizeSlackBotEvents(input.bot_events);
  if (!botEvents) {
    throw new Error("Slack event_subscriptions.bot_events must list subscription names without blank entries");
  }
  const requestUrl = parseSlackRequestUrl(input.request_url, slackAllowedEventOrigins(store));
  if (!requestUrl) {
    throw new Error(
      "Slack event_subscriptions.request_url must be an absolute http(s) URL without credentials or metadata addresses",
    );
  }
  const signingSecret = typeof input.signing_secret === "string" ? input.signing_secret.trim() : "";
  return {
    request_url: requestUrl,
    bot_events: botEvents,
    ...(signingSecret ? { signing_secret: signingSecret } : {}),
  };
}

export function normalizeScopes(value: string[] | string | undefined, fallback: string[] = []): string[] {
  if (Array.isArray(value)) return value.map((scope) => scope.trim()).filter(Boolean);
  if (typeof value === "string") {
    return value
      .split(/[,\s]+/)
      .map((scope) => scope.trim())
      .filter(Boolean);
  }
  return [...fallback];
}

function applySlackTokenAuth(c: Context, store: Store, token: string | undefined): void {
  if (!token) return;

  const record = getSlackStore(store).tokens.findOneBy("token", token);
  if (!record) return;

  c.set("authToken", record.token);
  c.set("authScopes", record.scopes);
  c.set("authUser", {
    login: record.user_id,
    id: record.id,
    scopes: record.scopes,
  });
}

function seedOAuthInstallation(
  ss: ReturnType<typeof getSlackStore>,
  teamId: string,
  installerUserId: string,
  app: SlackOAuthApp,
): void {
  const appId = app.app_id ?? generateSlackId("A");
  if (!app.app_id) ss.oauthApps.update(app.id, { app_id: appId });

  const botName = app.bot_name ?? slugifySlackBotName(app.name);
  const explicitBot = app.bot_id ? ss.bots.findOneBy("bot_id", app.bot_id) : undefined;
  // Two apps never share a bot identity: an explicit id owned by another app is a configuration error.
  if (explicitBot?.app_id && explicitBot.app_id !== appId) {
    throw new Error(`Slack bot ${explicitBot.bot_id} already belongs to app ${explicitBot.app_id}`);
  }
  if (app.bot_user_id) {
    const owner = ss.bots.all().find((bot) => bot.user_id === app.bot_user_id && bot.app_id && bot.app_id !== appId);
    if (owner) throw new Error(`Slack bot user ${app.bot_user_id} already belongs to app ${owner.app_id}`);
  }
  // Display names only adopt unowned legacy bots, so same-name apps keep separate bots.
  const legacyBot = ss.bots.all().find((bot) => bot.name === botName && !bot.app_id);
  const existingBot = explicitBot ?? legacyBot;
  if (existingBot?.user_id && app.bot_user_id && existingBot.user_id !== app.bot_user_id) {
    throw new Error(`Slack bot ${existingBot.bot_id} already uses bot user ${existingBot.user_id}`);
  }
  const botId = app.bot_id ?? existingBot?.bot_id ?? generateSlackId("B");
  const botUserId = app.bot_user_id ?? existingBot?.user_id ?? generateSlackId("U");
  const bot =
    existingBot ??
    ss.bots.insert({
      bot_id: botId,
      app_id: appId,
      user_id: botUserId,
      name: botName,
      deleted: false,
      icons: { image_48: "" },
    });

  if (bot.app_id !== appId || bot.user_id !== botUserId) {
    ss.bots.update(bot.id, { app_id: appId, user_id: botUserId });
  }
  if (!app.bot_id || !app.bot_user_id || !app.bot_name) {
    ss.oauthApps.update(app.id, {
      bot_id: botId,
      bot_user_id: botUserId,
      bot_name: botName,
    });
  }

  if (!ss.users.findOneBy("user_id", botUserId)) {
    ss.users.insert({
      user_id: botUserId,
      team_id: teamId,
      name: botName,
      real_name: app.name,
      email: `${botName}@bots.emulate.dev`,
      is_admin: false,
      is_bot: true,
      deleted: false,
      profile: {
        display_name: botName,
        real_name: app.name,
        email: `${botName}@bots.emulate.dev`,
        image_48: "",
        image_192: "",
        real_name_normalized: app.name,
        display_name_normalized: botName,
        status_text: "",
        status_emoji: "",
        status_emoji_display_info: [],
        status_expiration: 0,
      },
      presence: "active",
      manual_presence: "auto",
      connection_count: 1,
      last_activity: Math.floor(Date.now() / 1000),
    });
  }

  const existingInstallation = ss.installations
    .all()
    .find((installation) => installation.app_id === appId && installation.team_id === teamId);
  const data = {
    app_id: appId,
    client_id: app.client_id,
    team_id: teamId,
    app_name: app.name,
    installer_user_id: installerUserId,
    bot_id: botId,
    bot_user_id: botUserId,
    scopes: app.scopes ?? [],
    user_scopes: app.user_scopes ?? [],
  };

  if (existingInstallation) {
    ss.installations.update(existingInstallation.id, data);
  } else {
    ss.installations.insert({
      installation_id: generateSlackId("I"),
      ...data,
    });
  }
}

function resolveSeedTokenUserId(ss: ReturnType<typeof getSlackStore>, userRef: string | undefined): string | undefined {
  if (!userRef) return undefined;
  return ss.users.findOneBy("user_id", userRef)?.user_id ?? ss.users.findOneBy("name", userRef)?.user_id ?? userRef;
}

/** Resolves a seeded user group member by user ID or name, rejecting unknown, inactive, and ineligible users. */
function resolveSeedUsergroupUser(
  ss: ReturnType<typeof getSlackStore>,
  teamId: string,
  groupName: string,
  ref: string,
): string {
  const user = ss.users.findOneBy("user_id", ref) ?? ss.users.findOneBy("name", ref);
  if (!user) throw new Error(`Slack seed usergroup "${groupName}" references unknown user "${ref}"`);
  if (user.deleted) throw new Error(`Slack seed usergroup "${groupName}" references inactive user "${ref}"`);
  if (!isEligibleUsergroupMember(user, teamId)) {
    throw new Error(`Slack seed usergroup "${groupName}" references ineligible user "${ref}"`);
  }
  return user.user_id;
}

/** Resolves a seeded user group default channel by channel ID or name, rejecting unknown channels. */
function resolveSeedUsergroupChannel(ss: ReturnType<typeof getSlackStore>, groupName: string, ref: string): string {
  const channel = ss.channels.findOneBy("channel_id", ref) ?? ss.channels.findOneBy("name", ref);
  if (!channel) throw new Error(`Slack seed usergroup "${groupName}" references unknown channel "${ref}"`);
  return channel.channel_id;
}

function slugifySlackBotName(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "slack-app";
}

function normalizeSeedProfile(profile: SlackUserProfile): SlackUserProfile {
  return {
    ...profile,
    real_name_normalized: profile.real_name_normalized ?? profile.real_name,
    display_name_normalized: profile.display_name_normalized ?? profile.display_name,
    status_text: profile.status_text ?? "",
    status_emoji: profile.status_emoji ?? "",
    status_emoji_display_info: profile.status_emoji_display_info ?? [],
    status_expiration: profile.status_expiration ?? 0,
  };
}
