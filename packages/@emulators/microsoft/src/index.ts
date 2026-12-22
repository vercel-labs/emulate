import { randomBytes, randomUUID } from "crypto";
import type { Hono } from "@emulators/core";
import type { ServicePlugin, Store, WebhookDispatcher, TokenMap, AppEnv, RouteContext } from "@emulators/core";
import { getMicrosoftStore, type MicrosoftStore } from "./store.js";
import type { MicrosoftChannel, MicrosoftChat, MicrosoftUser } from "./entities.js";
import {
  DEFAULT_TENANT_ID,
  generateChatId,
  generateMessageId,
  generateOid,
  generateTeamsChannelId,
  generateWebhookSenderId,
  insertChannelMember,
  insertChatMember,
  insertTeamMember,
  insertTeamsMessage,
  resolveChannelRef,
  resolveTeamRef,
  resolveUserRef,
} from "./helpers.js";
import { microsoftAuthMiddleware } from "./auth.js";
import { bindTokenMap } from "./tokens.js";
import { oauthRoutes } from "./routes/oauth.js";
import { teamsRoutes } from "./routes/teams.js";
import { botFrameworkRoutes } from "./routes/botframework.js";
import { inspectorRoutes } from "./routes/inspector.js";
import { mailRoutes } from "./routes/mail.js";

export { getMicrosoftStore, type MicrosoftStore } from "./store.js";
export * from "./entities.js";

export interface MicrosoftSeedTeam {
  id?: string;
  display_name: string;
  description?: string;
  visibility?: "public" | "private";
  tenant_id?: string;
  members?: Array<string | { email: string; roles?: string[] }>;
  channels?: Array<{
    id?: string;
    display_name: string;
    description?: string;
    membership_type?: "standard" | "private" | "shared";
    members?: Array<string | { user: string; roles?: string[] }>;
    incoming_webhooks?: Array<{
      id?: string;
      name?: string;
    }>;
  }>;
}

export interface MicrosoftSeedChat {
  id?: string;
  chat_type?: "oneOnOne" | "group" | "meeting";
  topic?: string;
  /** Bot application ID installed in the chat */
  bot_app_id?: string;
  members: string[];
  messages?: Array<{
    from?: string;
    content: string;
    content_type?: "text" | "html";
  }>;
}

export interface MicrosoftSeedMessage {
  team?: string;
  channel?: string;
  chat?: string;
  from?: string;
  subject?: string;
  content: string;
  content_type?: "text" | "html";
  reply_to_id?: string;
}

export interface MicrosoftSeedBot {
  app_id: string;
  app_secret: string;
  name: string;
  messaging_endpoint?: string;
  tenant_id?: string;
}

export interface MicrosoftSeedIncomingWebhook {
  id?: string;
  team?: string;
  channel: string;
  name?: string;
}

export interface MicrosoftSeedConfig {
  strict_scopes?: boolean;
  allowed_callback_hosts?: string[];
  users?: Array<{
    oid?: string;
    email: string;
    name?: string;
    given_name?: string;
    family_name?: string;
    tenant_id?: string;
    /** Adds the `xms_edov` optional claim to the user's ID tokens when set to a boolean */
    xms_edov?: boolean;
  }>;
  oauth_clients?: Array<{
    client_id: string;
    client_secret: string;
    name: string;
    redirect_uris: string[];
    tenant_id?: string;
    /** App roles granted to client credentials tokens, for example `Mail.ReadWrite` */
    app_roles?: string[];
  }>;
  teams?: MicrosoftSeedTeam[];
  chats?: MicrosoftSeedChat[];
  messages?: MicrosoftSeedMessage[];
  bots?: MicrosoftSeedBot[];
  incoming_webhooks?: MicrosoftSeedIncomingWebhook[];
}

const DEFAULT_TEAM_ID = "00000000-0000-4000-8000-000000000001";
const DEFAULT_GENERAL_CHANNEL_ID = "19:general@thread.tacv2";
const DEFAULT_RANDOM_CHANNEL_ID = "19:random@thread.tacv2";

type SeedChannel = NonNullable<MicrosoftSeedTeam["channels"]>[number];

/** Returns a high-entropy capability id for a seeded incoming webhook. */
function generateIncomingWebhookId(): string {
  return `wh_${randomBytes(16).toString("hex")}`;
}

/** Inserts an incoming webhook with an independent non-secret sender identity. */
function insertIncomingWebhook(
  ms: MicrosoftStore,
  channel: MicrosoftChannel,
  wh: { id?: string; name?: string },
): void {
  const webhookId = wh.id ?? generateIncomingWebhookId();
  const existing = ms.incomingWebhooks.findOneBy("webhook_id", webhookId);
  if (existing) {
    if (
      !existing.sender_id ||
      existing.sender_id === existing.webhook_id ||
      existing.sender_id.startsWith("webhook:")
    ) {
      ms.incomingWebhooks.update(existing.id, { sender_id: generateWebhookSenderId(existing.webhook_id) });
    }
    return;
  }
  ms.incomingWebhooks.insert({
    webhook_id: webhookId,
    sender_id: generateWebhookSenderId(webhookId),
    team_id: channel.team_id,
    channel_id: channel.channel_id,
    name: wh.name ?? `${channel.display_name} Webhook`,
    url: `/webhooks/teams/${webhookId}`,
  });
}

function seedChannelMembers(ms: MicrosoftStore, channel: MicrosoftChannel, specs: SeedChannel["members"]): void {
  if (channel.membership_type === "standard") return;
  const explicit = (specs ?? []).flatMap((spec) => {
    const user = resolveUserRef(ms, typeof spec === "string" ? spec : spec.user);
    if (!user) return [];
    return [{ user, roles: typeof spec === "string" ? [] : (spec.roles ?? []) }];
  });
  const teamMembers = ms.teamMembers.findBy("team_id", channel.team_id);
  const owners = teamMembers.filter((member) => member.roles.includes("owner"));
  const fallback = owners.length > 0 ? owners : teamMembers.slice(0, 1);
  const seeds =
    explicit.length > 0
      ? explicit
      : fallback.length > 0
        ? fallback.flatMap((member) => {
            const user = ms.users.findOneBy("oid", member.user_oid);
            return user ? [{ user, roles: ["owner"] }] : [];
          })
        : ms.users
            .all()
            .slice(0, 1)
            .map((user) => ({ user, roles: ["owner"] }));
  const first = seeds[0];
  if (first && !seeds.some((seed) => seed.roles.includes("owner"))) {
    seeds[0] = { user: first.user, roles: ["owner", ...first.roles] };
  }
  const seen = new Set(ms.channelMembers.findBy("channel_id", channel.channel_id).map((member) => member.user_oid));
  for (const { user, roles } of seeds) {
    if (seen.has(user.oid)) continue;
    seen.add(user.oid);
    insertChannelMember(ms, { teamId: channel.team_id, channelId: channel.channel_id }, user, roles);
  }
}

function insertSeedMessage(
  ms: MicrosoftStore,
  target: { channel?: MicrosoftChannel; chat?: MicrosoftChat },
  message: MicrosoftSeedMessage,
  fallbackSender: MicrosoftUser | undefined,
): void {
  const sender = (message.from ? resolveUserRef(ms, message.from) : undefined) ?? fallbackSender;
  insertTeamsMessage(ms, {
    message_id: generateMessageId(),
    scope_type: target.channel ? "channel" : "chat",
    ...(target.channel ? { team_id: target.channel.team_id, channel_id: target.channel.channel_id } : {}),
    ...(target.chat ? { chat_id: target.chat.chat_id } : {}),
    reply_to_id: message.reply_to_id ?? null,
    subject: message.subject ?? null,
    body: { contentType: message.content_type ?? "text", content: message.content },
    ...(sender ? { from_user_oid: sender.oid } : {}),
    from_display_name: sender?.name ?? "System",
    attachments: [],
    mentions: [],
  });
}

function seedDefaults(store: Store, _baseUrl: string): void {
  const ms = getMicrosoftStore(store);

  const defaultUser = ms.users.insert({
    oid: generateOid(),
    email: "testuser@outlook.com",
    name: "Test User",
    given_name: "Test",
    family_name: "User",
    email_verified: true,
    tenant_id: DEFAULT_TENANT_ID,
    preferred_username: "testuser@outlook.com",
  });

  ms.teams.insert({
    team_id: DEFAULT_TEAM_ID,
    display_name: "Engineering",
    description: "Default engineering team",
    visibility: "public",
    tenant_id: DEFAULT_TENANT_ID,
    is_archived: false,
  });

  insertTeamMember(ms, DEFAULT_TEAM_ID, defaultUser, ["owner"]);

  ms.channels.insert({
    channel_id: DEFAULT_GENERAL_CHANNEL_ID,
    team_id: DEFAULT_TEAM_ID,
    display_name: "General",
    description: "General team channel",
    membership_type: "standard",
    is_archived: false,
    is_general: true,
  });

  ms.channels.insert({
    channel_id: DEFAULT_RANDOM_CHANNEL_ID,
    team_id: DEFAULT_TEAM_ID,
    display_name: "Random",
    description: "Random discussions",
    membership_type: "standard",
    is_archived: false,
  });
}

function validateSeedConfig(ms: MicrosoftStore, config: MicrosoftSeedConfig): void {
  if (config.users) {
    const oidOwners = new Map(ms.users.all().map((user) => [user.oid, user.email]));
    for (const u of config.users) {
      if (u.xms_edov !== undefined && typeof u.xms_edov !== "boolean") {
        throw new Error(`Microsoft user "${u.email}" xms_edov must be a boolean`);
      }
      if (!u.oid) continue;
      const existingEmail = oidOwners.get(u.oid);
      if (existingEmail !== undefined && existingEmail !== u.email) {
        throw new Error(
          `Duplicate Microsoft user oid "${u.oid}" for "${u.email}"; it already belongs to "${existingEmail}".`,
        );
      }
      oidOwners.set(u.oid, u.email);
    }
  }

  if (config.teams) {
    const channelOwners = new Map(
      ms.channels
        .all()
        .map((channel) => [channel.channel_id, { key: `id:${channel.team_id}`, label: channel.team_id }]),
    );
    const teamKeyByName = new Map<string, { key: string; label: string }>();
    for (const t of config.teams) {
      const existingTeamId = t.id
        ? (ms.teams.findOneBy("team_id", t.id)?.team_id ?? t.id)
        : resolveTeamRef(ms, t.display_name)?.team_id;
      const teamRef = existingTeamId
        ? { key: `id:${existingTeamId}`, label: existingTeamId }
        : (teamKeyByName.get(t.display_name.toLowerCase()) ?? {
            key: `display:${t.display_name.toLowerCase()}`,
            label: t.display_name,
          });
      if (!teamKeyByName.has(t.display_name.toLowerCase())) {
        teamKeyByName.set(t.display_name.toLowerCase(), teamRef);
      }
      for (const ch of t.channels ?? []) {
        if (!ch.id) continue;
        const owner = channelOwners.get(ch.id);
        if (owner && owner.key !== teamRef.key) {
          throw new Error(
            `Duplicate Microsoft channel id "${ch.id}" cannot be seeded in team "${t.id ?? t.display_name}"; it already belongs to team "${owner.label}".`,
          );
        }
        channelOwners.set(ch.id, teamRef);
      }
    }
  }
}

/** Seeds Microsoft users, OAuth clients, Teams, channels, chats, bots, and webhooks from config. */
export function seedFromConfig(store: Store, _baseUrl: string, config: MicrosoftSeedConfig): void {
  const ms = getMicrosoftStore(store);
  validateSeedConfig(ms, config);
  const now = new Date().toISOString();

  if (config.strict_scopes !== undefined) {
    store.setData("microsoft.strict_scopes", config.strict_scopes);
  }

  if (config.allowed_callback_hosts !== undefined) {
    store.setData(
      "microsoft.allowed_callback_hosts",
      config.allowed_callback_hosts.map((h) => h.trim().toLowerCase()).filter(Boolean),
    );
  }

  if (config.users) {
    for (const u of config.users) {
      const existing = ms.users.findOneBy("email", u.email);
      if (existing) continue;

      const nameParts = (u.name ?? "").split(/\s+/);
      ms.users.insert({
        oid: u.oid ?? generateOid(),
        email: u.email,
        name: u.name ?? u.email.split("@")[0],
        given_name: u.given_name ?? nameParts[0] ?? "",
        family_name: u.family_name ?? nameParts.slice(1).join(" ") ?? "",
        email_verified: true,
        tenant_id: u.tenant_id ?? DEFAULT_TENANT_ID,
        preferred_username: u.email,
        ...(u.xms_edov !== undefined ? { xms_edov: u.xms_edov } : {}),
      });
    }
  }

  if (config.oauth_clients) {
    for (const client of config.oauth_clients) {
      const existing = ms.oauthClients.findOneBy("client_id", client.client_id);
      if (existing) continue;
      ms.oauthClients.insert({
        client_id: client.client_id,
        client_secret: client.client_secret,
        name: client.name,
        redirect_uris: client.redirect_uris,
        tenant_id: client.tenant_id ?? DEFAULT_TENANT_ID,
        ...(client.app_roles ? { app_roles: client.app_roles } : {}),
      });
    }
  }

  if (config.bots) {
    for (const bot of config.bots) {
      if (ms.bots.findOneBy("app_id", bot.app_id)) continue;
      ms.bots.insert({
        app_id: bot.app_id,
        app_secret: bot.app_secret,
        bot_id: `28:${bot.app_id}`,
        name: bot.name,
        messaging_endpoint: bot.messaging_endpoint,
        tenant_id: bot.tenant_id ?? DEFAULT_TENANT_ID,
      });
    }
  }

  if (config.teams) {
    const allUsers = ms.users.all();
    for (const t of config.teams) {
      let team = t.id ? ms.teams.findOneBy("team_id", t.id) : resolveTeamRef(ms, t.display_name);
      if (!team) {
        const teamId = t.id ?? randomUUID();
        team = ms.teams.insert({
          team_id: teamId,
          display_name: t.display_name,
          description: t.description ?? "",
          visibility: t.visibility ?? "public",
          tenant_id: t.tenant_id ?? DEFAULT_TENANT_ID,
          is_archived: false,
        });
      }

      const memberSpecs =
        t.members && t.members.length > 0
          ? t.members
          : allUsers.map((u, i) => ({ email: u.email, roles: i === 0 ? ["owner"] : [] }));
      const memberOids = new Set(ms.teamMembers.findBy("team_id", team.team_id).map((member) => member.user_oid));
      for (const spec of memberSpecs) {
        const ref = typeof spec === "string" ? spec : spec.email;
        const user = resolveUserRef(ms, ref);
        if (!user || memberOids.has(user.oid)) continue;
        memberOids.add(user.oid);
        insertTeamMember(ms, team.team_id, user, typeof spec === "string" ? [] : (spec.roles ?? []));
      }

      const configuredChannels = t.channels && t.channels.length > 0 ? t.channels : null;
      const channelSpecs = configuredChannels ?? [{ display_name: "General", description: "General channel" }];
      for (const ch of channelSpecs) {
        let channel = ch.id
          ? ms.channels.findOneBy("channel_id", ch.id)
          : resolveChannelRef(ms, ch.display_name, team.team_id);
        if (channel && channel.team_id !== team.team_id) {
          throw new Error(
            `Duplicate Microsoft channel id "${channel.channel_id}" cannot be seeded in team "${team.team_id}"; it already belongs to team "${channel.team_id}".`,
          );
        }
        if (!channel) {
          channel = ms.channels.insert({
            channel_id: ch.id ?? generateTeamsChannelId(),
            team_id: team.team_id,
            display_name: ch.display_name,
            description: ch.description ?? "",
            membership_type: ch.membership_type ?? "standard",
            is_archived: false,
            is_general: configuredChannels === null || ch.id === DEFAULT_GENERAL_CHANNEL_ID,
          });
        }
        seedChannelMembers(ms, channel, ch.members);
        if (ch.incoming_webhooks) {
          for (const wh of ch.incoming_webhooks) insertIncomingWebhook(ms, channel, wh);
        }
      }
    }
  }

  if (config.chats) {
    for (const ch of config.chats) {
      const resolved = ch.members
        .map((ref) => resolveUserRef(ms, ref))
        .filter((u): u is NonNullable<typeof u> => Boolean(u));
      if (resolved.length === 0) continue;
      const chatType = ch.chat_type ?? (resolved.length === 2 ? "oneOnOne" : "group");
      const chatId =
        ch.id ??
        generateChatId(
          chatType,
          resolved.map((u) => u.oid),
        );
      if (ms.chats.findOneBy("chat_id", chatId)) continue;
      const chat = ms.chats.insert({
        chat_id: chatId,
        chat_type: chatType,
        topic: chatType === "oneOnOne" ? null : (ch.topic ?? null),
        tenant_id: resolved[0]!.tenant_id,
        ...(ch.bot_app_id ? { bot_app_id: ch.bot_app_id } : {}),
        last_updated_at: now,
      });
      for (const user of resolved) {
        insertChatMember(ms, chatId, user, ["owner"]);
      }
      for (const msg of ch.messages ?? []) insertSeedMessage(ms, { chat }, msg, resolved[0]);
    }
  }

  if (config.incoming_webhooks) {
    const defaultTeam = ms.teams.all()[0];
    for (const wh of config.incoming_webhooks) {
      const team = wh.team ? resolveTeamRef(ms, wh.team) : defaultTeam;
      const channel = resolveChannelRef(ms, wh.channel, team?.team_id);
      if (!channel) continue;
      insertIncomingWebhook(ms, channel, wh);
    }
  }

  if (config.messages) {
    const defaultTeam = ms.teams.all()[0];
    const defaultUser = ms.users.all()[0];
    for (const msg of config.messages) {
      const team = msg.team ? resolveTeamRef(ms, msg.team) : defaultTeam;
      const channel = msg.channel ? resolveChannelRef(ms, msg.channel, team?.team_id) : undefined;
      const chat = msg.chat ? ms.chats.findOneBy("chat_id", msg.chat) : undefined;
      if (!channel && !chat) continue;
      insertSeedMessage(ms, { channel, chat }, msg, defaultUser);
    }
  }
}

export const microsoftPlugin: ServicePlugin = {
  name: "microsoft",
  register(app: Hono<AppEnv>, store: Store, webhooks: WebhookDispatcher, baseUrl: string, tokenMap?: TokenMap): void {
    const ctx: RouteContext = { app, store, webhooks, baseUrl, tokenMap };
    bindTokenMap(store, tokenMap);
    app.use("*", microsoftAuthMiddleware(app, store));
    oauthRoutes(ctx);
    mailRoutes(ctx);
    teamsRoutes(ctx);
    botFrameworkRoutes(ctx);
    inspectorRoutes(ctx);
  },
  seed(store: Store, baseUrl: string): void {
    seedDefaults(store, baseUrl);
  },
};

export default microsoftPlugin;
