import type { Context, RouteContext } from "@emulators/core";
import type {
  MicrosoftBot,
  MicrosoftChannel,
  MicrosoftChat,
  MicrosoftTeam,
  MicrosoftTeamsMessage,
  MicrosoftUser,
} from "../entities.js";
import { SIMULATOR_ADMIN_ROLE, authed, resolveActingUser } from "../auth.js";
import {
  bearerToken,
  DEFAULT_TENANT_ID,
  channelMembersFor,
  generateChatId,
  generateMessageId,
  generateWebhookSenderId,
  graphError,
  insertChatMember,
  insertTeamsMessage,
  parseConversationRef,
  readJsonBody,
  readJsonObject,
  resolveChannelRef,
  resolveTeamRef,
  resolveUserRef,
} from "../helpers.js";
import { dispatchBotActivity, dispatchGraphChangeNotifications } from "../notifications.js";
import { getMicrosoftStore, isMicrosoftStrictScopes, type MicrosoftStore } from "../store.js";
import { canonicalScope, findAccessToken } from "../tokens.js";

type Store = RouteContext["store"];
type Handler = (c: Context) => Response | Promise<Response>;
type Method = "get" | "post" | "put" | "delete";
type ConnectorCaller =
  | { bot: MicrosoftBot; authenticated: true }
  | { bot: MicrosoftBot | undefined; authenticated: false };
type Conversation = { channel?: MicrosoftChannel; team?: MicrosoftTeam; chat?: MicrosoftChat };
type ConnectorConversation = Conversation & { caller: ConnectorCaller };
type ConnectorAccess = ConnectorConversation & { activity?: MicrosoftTeamsMessage };
type SimulatorContext = {
  user: MicrosoftUser;
  bot?: MicrosoftBot;
  conversation: Conversation;
  tokenBot?: MicrosoftBot;
};
type SimulatorContextOptions = {
  createDm?: boolean;
  missingDmMessage?: string;
  requireBot?: boolean;
};
type ActivityTextFormat = "plain" | "markdown" | "xml";
type ActivityBody = {
  content: string;
  contentType: "text" | "html";
  textFormat: ActivityTextFormat;
  attachments: Array<Record<string, unknown>>;
};

const denied = (c: Context, message: string) => graphError(c, 403, "Authorization_RequestDenied", message);

const notFound = (c: Context, message: string) => graphError(c, 404, "NotFound", message);

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function resolveBot(ms: MicrosoftStore, ref?: string): MicrosoftBot | undefined {
  if (ref) {
    return (
      ms.bots.findOneBy("app_id", ref) ?? ms.bots.findOneBy("bot_id", ref) ?? ms.bots.all().find((b) => b.name === ref)
    );
  }
  return ms.bots.all()[0];
}

function conversationMembers(ms: MicrosoftStore, conversation: Conversation) {
  const members = conversation.channel
    ? channelMembersFor(ms, conversation.channel)
    : ms.chatMembers.findBy("chat_id", conversation.chat!.chat_id);
  return members.map((member) => ({
    id: `29:${member.user_oid}`,
    name: member.display_name,
    aadObjectId: member.user_oid,
    email: member.email,
    userPrincipalName: member.email,
    userRole: member.roles.includes("owner") ? "owner" : "user",
  }));
}

function findBotDmChat(ms: MicrosoftStore, botAppId: string, userOid: string): MicrosoftChat | undefined {
  return ms.chats.all().find((chat) => {
    if (chat.chat_type !== "oneOnOne" || chat.bot_app_id !== botAppId) return false;
    const members = ms.chatMembers.findBy("chat_id", chat.chat_id);
    return members.length === 1 && members[0]?.user_oid === userOid;
  });
}

function resolveBotAuthorFromContext(c: Context, ms: MicrosoftStore, body: Record<string, unknown>) {
  const from = asObject(body.from);
  const fromId = text(from?.id);
  const fromName = text(from?.name);
  const authBot = ms.bots.findOneBy("app_id", c.get("authUser")?.login ?? "");
  if (authBot) return { botId: authBot.bot_id, displayName: authBot.name };
  const matched =
    fromId && (ms.bots.findOneBy("bot_id", fromId) ?? ms.bots.findOneBy("app_id", fromId.replace(/^28:/, "")));
  if (matched) return { botId: matched.bot_id, displayName: matched.name };
  if (fromId) return { botId: fromId, displayName: fromName ?? "Bot" };
  const first = ms.bots.all()[0];
  return first
    ? { botId: first.bot_id, displayName: first.name }
    : { botId: "28:emulate-bot", displayName: fromName ?? "Emulate Bot" };
}

function resolveBotKey(c: Context, ms: MicrosoftStore, explicitBotRef?: string): string {
  const authBot = ms.bots.findOneBy("app_id", c.get("authUser")?.login ?? "");
  if (authBot) return authBot.app_id;
  if (!explicitBotRef) return ms.bots.all()[0]?.app_id ?? "__default_bot__";
  const cleaned = explicitBotRef.replace(/^28:/, "");
  return resolveBot(ms, cleaned)?.app_id ?? cleaned;
}

/** Resolves the bot behind a Connector request, rejecting delegated tokens and unregistered bot clients. */
function resolveConnectorBot(c: Context, store: Store, ms: MicrosoftStore): ConnectorCaller | Response {
  const token = bearerToken(c);
  const issued = token ? findAccessToken(store, token) : undefined;
  if (issued) {
    const bot =
      issued.tokenType === "application" && issued.botAppId ? ms.bots.findOneBy("app_id", issued.botAppId) : undefined;
    if (!bot) return denied(c, "A registered bot token is required for this operation.");
    return { bot, authenticated: true };
  }
  if (token.startsWith("microsoft_")) {
    return graphError(c, 401, "InvalidAuthenticationToken", "The access token has expired or is invalid.");
  }
  if (isMicrosoftStrictScopes(store))
    return graphError(c, 401, "InvalidAuthenticationToken", "Authentication required.");
  return { bot: resolveBot(ms, undefined), authenticated: false };
}

function botOwnsChat(c: Context, chat: MicrosoftChat | undefined, bot: MicrosoftBot | undefined): Response | null {
  if (!chat) return null;
  if (!bot) {
    return chat.bot_app_id === "__default_bot__"
      ? null
      : denied(c, "This bot is not a participant in this conversation.");
  }
  if (chat.tenant_id !== bot.tenant_id || chat.bot_app_id !== bot.app_id) {
    return denied(c, "This bot is not a participant in this conversation.");
  }
  return null;
}

function botCanAccessTeam(
  c: Context,
  ms: MicrosoftStore,
  teamId: string,
  bot: MicrosoftBot | undefined,
): Response | null {
  if (!bot) return null;
  const team = ms.teams.findOneBy("team_id", teamId);
  if (team && team.tenant_id !== bot.tenant_id) {
    return denied(c, "This bot does not have access to teams in another tenant.");
  }
  return null;
}

function requireActivityOwnership(
  c: Context,
  caller: ConnectorCaller,
  message: MicrosoftTeamsMessage,
): Response | null {
  if (
    !caller.bot ||
    !message.from_bot_id ||
    message.from_bot_id.startsWith("webhook:") ||
    message.from_bot_id !== caller.bot.bot_id
  ) {
    return graphError(c, 403, "Authorization_RequestDenied", "Bots can only modify or delete their own messages.");
  }
  return null;
}

function findOrCreateBotDmChat(ms: MicrosoftStore, user: MicrosoftUser, botKey: string): MicrosoftChat {
  const existing = findBotDmChat(ms, botKey, user.oid);
  if (existing) return existing;
  const chat = ms.chats.insert({
    chat_id: generateChatId("oneOnOne", [user.oid]),
    chat_type: "oneOnOne",
    topic: null,
    tenant_id: user.tenant_id,
    bot_app_id: botKey,
    last_updated_at: new Date().toISOString(),
  });
  insertChatMember(ms, chat.chat_id, user, ["owner"]);
  return chat;
}

/** Resolves the persisted conversation a simulator activity targets, creating the bot DM chat when allowed. */
function resolveSimulatorConversation(
  ms: MicrosoftStore,
  body: Record<string, unknown>,
  user: MicrosoftUser,
  bot: MicrosoftBot | undefined,
  message?: MicrosoftTeamsMessage,
  options: SimulatorContextOptions = {},
): { conversation: Conversation } | { error: string } {
  if (message?.scope_type === "chat") {
    if (typeof body.team === "string" || typeof body.channel === "string") {
      return { error: `Message '${message.message_id}' does not belong to a team channel.` };
    }
    if (typeof body.chat_id === "string" && body.chat_id !== message.chat_id) {
      return { error: `Chat '${body.chat_id}' does not match message '${message.message_id}'.` };
    }
    const chat = message.chat_id ? ms.chats.findOneBy("chat_id", message.chat_id) : undefined;
    return chat ? { conversation: { chat } } : { error: `Conversation '${message.chat_id}' not found.` };
  }
  if (message) {
    const channel = message.channel_id ? ms.channels.findOneBy("channel_id", message.channel_id) : undefined;
    if (!channel) return { error: `Conversation '${message.channel_id}' not found.` };
    if (typeof body.chat_id === "string") {
      return { error: `Message '${message.message_id}' does not belong to a chat.` };
    }
    if (typeof body.channel === "string") {
      const overridden = resolveChannelRef(ms, body.channel, message.team_id);
      if (overridden?.channel_id !== message.channel_id) {
        return { error: `Channel '${body.channel}' does not match message '${message.message_id}'.` };
      }
    }
    if (typeof body.team === "string" && resolveTeamRef(ms, body.team)?.team_id !== message.team_id) {
      return { error: `Team '${body.team}' does not match message '${message.message_id}'.` };
    }
    return { conversation: { channel, team: ms.teams.findOneBy("team_id", channel.team_id) } };
  }

  const team = typeof body.team === "string" ? resolveTeamRef(ms, body.team) : undefined;
  if (typeof body.team === "string" && !team) return { error: `Team '${body.team}' not found.` };
  const channel = typeof body.channel === "string" ? resolveChannelRef(ms, body.channel, team?.team_id) : undefined;
  if (typeof body.channel === "string" && !channel) return { error: `Channel '${body.channel}' not found.` };
  if (channel) {
    return { conversation: { channel, team: team ?? ms.teams.findOneBy("team_id", channel.team_id) } };
  }
  if (typeof body.chat_id === "string") {
    const chat = ms.chats.findOneBy("chat_id", body.chat_id);
    return chat ? { conversation: { chat } } : { error: `Chat '${body.chat_id}' not found.` };
  }
  const botKey = bot?.app_id ?? "__default_bot__";
  const dmChat = findBotDmChat(ms, botKey, user.oid);
  if (dmChat) return { conversation: { chat: dmChat } };
  if (options.createDm === false) {
    return { error: options.missingDmMessage ?? "Bot conversation not found." };
  }
  return { conversation: { chat: findOrCreateBotDmChat(ms, user, botKey) } };
}

/** Resolves the thread root a parent activity belongs to, or null when the parent is outside the conversation. */
function resolveReplyParent(ms: MicrosoftStore, conversation: Conversation, parentId: string): string | null {
  const parent = ms.teamsMessages.findOneBy("message_id", parentId);
  if (!parent || parent.deleted) return null;
  if (conversation.channel) {
    return parent.channel_id === conversation.channel.channel_id ? (parent.reply_to_id ?? parent.message_id) : null;
  }
  return conversation.chat && parent.chat_id === conversation.chat.chat_id ? parent.message_id : null;
}

function resolveConnectorConversation(
  c: Context,
  store: Store,
  ms: MicrosoftStore,
  conversationId: string,
  activityId?: string,
): ConnectorAccess | Response {
  const { baseId } = parseConversationRef(conversationId);
  const channel = ms.channels.findOneBy("channel_id", baseId);
  const chat = channel ? undefined : ms.chats.findOneBy("chat_id", baseId);
  if (!channel && !chat) return notFound(c, `Conversation '${baseId}' not found.`);
  const activity = activityId ? conversationMessage(ms, { channel, chat }, activityId) : undefined;
  if (activityId && !activity) return notFound(c, `Activity '${activityId}' not found.`);
  const caller = resolveConnectorBot(c, store, ms);
  if (caller instanceof Response) return caller;
  const channelDenied = channel ? botCanAccessTeam(c, ms, channel.team_id, caller.bot) : null;
  if (channelDenied) return channelDenied;
  const chatDenied = botOwnsChat(c, chat, caller.bot);
  return chatDenied ?? { channel, chat, caller, activity };
}

function conversationMessage(
  ms: MicrosoftStore,
  conversation: Conversation,
  messageId: string,
): MicrosoftTeamsMessage | undefined {
  const message = ms.teamsMessages.findOneBy("message_id", messageId);
  if (!message) return undefined;
  const matches = conversation.channel
    ? message.channel_id === conversation.channel.channel_id
    : message.chat_id === conversation.chat?.chat_id;
  return matches ? message : undefined;
}

function ownedActivity(c: Context, target: ConnectorAccess): MicrosoftTeamsMessage | Response {
  const message = target.activity!;
  return requireActivityOwnership(c, target.caller, message) ?? message;
}

function resolveSimulatorContext(
  c: Context,
  store: Store,
  ms: MicrosoftStore,
  body: Record<string, unknown>,
  message?: MicrosoftTeamsMessage,
  options: SimulatorContextOptions = {},
): SimulatorContext | Response {
  const token = bearerToken(c);
  const issued = token ? findAccessToken(store, token) : undefined;
  if (issued?.tokenType === "application" && !issued.botAppId) {
    const isSimulatorAdmin = issued.roles.some((role) => canonicalScope(role) === canonicalScope(SIMULATOR_ADMIN_ROLE));
    if (!isSimulatorAdmin) {
      return denied(c, `A registered bot token or an application token with ${SIMULATOR_ADMIN_ROLE} is required.`);
    }
  }
  if (issued?.tokenType === "application" && issued.botAppId && issued.audience !== "botframework") {
    return denied(c, "A Bot Framework token is required for bot simulator requests.");
  }
  const callerTenantId = issued ? issued.tenantId : undefined;
  const requestedUser = text(body.user);
  let user: MicrosoftUser | undefined;
  let delegated = false;
  if (issued?.tokenType === "delegated") {
    user =
      (issued.userOid ? ms.users.findOneBy("oid", issued.userOid) : undefined) ??
      (issued.userEmail ? resolveUserRef(ms, issued.userEmail) : undefined);
    if (!user) return graphError(c, 401, "InvalidAuthenticationToken", "The access token is invalid.");
    if (requestedUser && resolveUserRef(ms, requestedUser)?.oid !== user.oid) {
      return denied(c, "Delegated tokens cannot simulate activities as another user.");
    }
    delegated = true;
  } else if (requestedUser) {
    user = resolveUserRef(ms, requestedUser);
    if (!user) return notFound(c, `User '${requestedUser}' not found.`);
    if (callerTenantId && user.tenant_id !== callerTenantId) {
      return denied(c, "Cannot simulate activities as a user in another tenant.");
    }
  } else if (callerTenantId) {
    user = ms.users.all().find((entry) => entry.tenant_id === callerTenantId);
    if (!user) return denied(c, "No user exists in the token's tenant.");
  } else {
    user = resolveActingUser(c, store);
    if (!user) return notFound(c, "User not found.");
  }

  const requestedBot = typeof body.bot === "string" ? body.bot.trim() : "";
  const tokenBot = issued?.botAppId ? ms.bots.findOneBy("app_id", issued.botAppId) : undefined;
  if (issued?.botAppId && !tokenBot) {
    return denied(c, "A registered bot token is required for this operation.");
  }
  let bot = tokenBot;
  if (tokenBot) {
    const requested = requestedBot ? resolveBot(ms, requestedBot) : undefined;
    if (
      requestedBot &&
      (!requested || requested.app_id !== tokenBot.app_id || requested.tenant_id !== issued!.tenantId)
    ) {
      return denied(c, "Bot tokens can only simulate activities for their own bot.");
    }
  } else if (callerTenantId) {
    if (requestedBot) {
      bot = resolveBot(ms, requestedBot);
      if (!bot) return notFound(c, `Bot '${requestedBot}' not found.`);
      if (bot.tenant_id !== callerTenantId) {
        return denied(c, "Cannot simulate activities for a bot in another tenant.");
      }
    } else {
      bot = ms.bots.all().find((entry) => entry.tenant_id === callerTenantId);
      if (!bot && ms.bots.count() > 0) {
        return denied(c, "Cannot simulate activities for a bot in another tenant.");
      }
    }
  } else {
    bot = resolveBot(ms, requestedBot);
    if (requestedBot && !bot) return notFound(c, `Bot '${requestedBot}' not found.`);
  }
  if (bot && callerTenantId && bot.tenant_id !== callerTenantId) {
    return denied(c, "Cannot simulate activities for a bot in another tenant.");
  }
  if (options.requireBot && !bot) return notFound(c, "No bot configured.");

  const resolved = resolveSimulatorConversation(ms, body, user, bot, message, options);
  if ("error" in resolved) return graphError(c, 404, "NotFound", resolved.error);
  const { conversation } = resolved;
  if (delegated) {
    const membershipDenied = requireSimulatorMembership(c, ms, conversation, user);
    if (membershipDenied) return membershipDenied;
  }
  if (conversation.chat) {
    if (callerTenantId && conversation.chat.tenant_id !== callerTenantId) {
      return denied(c, "This token cannot simulate activities in another tenant.");
    }
    if (bot && issued) {
      const chatDenied = botOwnsChat(c, conversation.chat, bot);
      if (chatDenied) return chatDenied;
    }
  }
  if (conversation.channel) {
    const teamTenantId = ms.teams.findOneBy("team_id", conversation.channel.team_id)?.tenant_id;
    if (callerTenantId && teamTenantId && teamTenantId !== callerTenantId) {
      return denied(c, "This token cannot simulate activities in another tenant.");
    }
    if (bot) {
      const teamDenied = botCanAccessTeam(c, ms, conversation.channel.team_id, bot);
      if (teamDenied) return teamDenied;
    }
  }
  return { user, bot, conversation, tokenBot };
}

function requireSimulatorMembership(
  c: Context,
  ms: MicrosoftStore,
  conversation: Conversation,
  user: MicrosoftUser,
): Response | null {
  const allowed = conversation.channel
    ? channelMembersFor(ms, conversation.channel).some((member) => member.user_oid === user.oid)
    : conversation.chat
      ? ms.chatMembers.findBy("chat_id", conversation.chat.chat_id).some((member) => member.user_oid === user.oid)
      : false;
  return allowed ? null : graphError(c, 403, "ErrorAccessDenied", "The user is not a member of this conversation.");
}

function simulatorConversationId(conversation: Conversation, rootMessageId?: string | null): string {
  const channelId = conversation.channel?.channel_id;
  return channelId
    ? rootMessageId
      ? `${channelId};messageid=${rootMessageId}`
      : channelId
    : conversation.chat!.chat_id;
}

function simulatorActivity(options: {
  baseUrl: string;
  conversation: Conversation;
  user: MicrosoftUser;
  bot?: MicrosoftBot;
  rootMessageId?: string | null;
  fields: Record<string, unknown>;
}) {
  const { conversation, user, bot } = options;
  const group = conversation.chat?.chat_type === "group";
  return {
    serviceUrl: options.baseUrl,
    channelId: "msteams",
    from: { id: `29:${user.oid}`, name: user.name, aadObjectId: user.oid },
    recipient: bot ? { id: bot.bot_id, name: bot.name } : { id: "28:emulate-bot", name: "Emulate Bot" },
    conversation: {
      id: simulatorConversationId(conversation, options.rootMessageId),
      isGroup: Boolean(conversation.channel || group),
      conversationType: conversation.channel ? "channel" : group ? "groupChat" : "personal",
      tenantId: user.tenant_id,
    },
    channelData: {
      tenant: { id: user.tenant_id },
      ...(conversation.channel && conversation.team
        ? { team: { id: conversation.team.team_id, name: conversation.team.display_name } }
        : {}),
      ...(conversation.channel
        ? { channel: { id: conversation.channel.channel_id, name: conversation.channel.display_name } }
        : {}),
    },
    ...options.fields,
  };
}

function parseActivityTextFormat(value: unknown): ActivityTextFormat {
  if (typeof value !== "string") return "plain";
  const normalized = value.toLowerCase();
  if (normalized === "xml" || normalized === "markdown" || normalized === "plain") {
    return normalized;
  }
  return "plain";
}

function activityBodyPayload(body: Record<string, unknown>): ActivityBody {
  const attachments = Array.isArray(body.attachments)
    ? (body.attachments.filter((entry) => entry && typeof entry === "object") as Array<Record<string, unknown>>)
    : [];
  const textFormat = parseActivityTextFormat(body.textFormat);
  return {
    content: typeof body.text === "string" ? body.text : "",
    contentType: textFormat === "xml" ? "html" : "text",
    textFormat,
    attachments,
  };
}

function insertMessage(
  store: Store,
  ms: MicrosoftStore,
  scope: { team_id: string; channel_id: string } | { chat_id: string },
  author: { botId: string; displayName: string } | MicrosoftUser,
  parsed: ActivityBody,
  replyToId: string | null = null,
  mentions: Array<Record<string, unknown>> = [],
): string {
  const from =
    "botId" in author
      ? { from_bot_id: author.botId, from_display_name: author.displayName }
      : { from_user_oid: author.oid, from_display_name: author.name };
  const message = insertTeamsMessage(ms, {
    message_id: generateMessageId(),
    ...("chat_id" in scope
      ? { scope_type: "chat" as const, chat_id: scope.chat_id }
      : { scope_type: "channel" as const, team_id: scope.team_id, channel_id: scope.channel_id }),
    reply_to_id: replyToId,
    subject: null,
    body: { contentType: parsed.contentType, content: parsed.content },
    ...from,
    attachments: parsed.attachments,
    mentions,
  });
  dispatchGraphChangeNotifications(store, message, "created");
  return message.message_id;
}

/** Registers Bot Framework v3 Connector routes, Teams incoming webhooks, and activity simulators. */
export function botFrameworkRoutes(ctx: RouteContext): void {
  const { app, store, baseUrl } = ctx;
  const ms = () => getMicrosoftStore(store);

  function route(method: Method, path: string, handler: Handler): void {
    if (method === "get") app.get(path, authed(handler));
    else if (method === "post") app.post(path, authed(handler));
    else if (method === "put") app.put(path, authed(handler));
    else app.delete(path, authed(handler));
  }

  const connector = (
    method: Method,
    path: string,
    handler: (c: Context, target: ConnectorAccess) => Response | Promise<Response>,
  ): void =>
    route(method, path, (c) => {
      const conversationId = c.req.param("conversationId");
      const target = resolveConnectorConversation(c, store, ms(), conversationId, c.req.param("activityId"));
      return target instanceof Response ? target : handler(c, target);
    });

  route("post", "/v3/conversations", async (c) => {
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    const caller = resolveConnectorBot(c, store, ms());
    if (caller instanceof Response) return caller;
    const bot = caller.bot;
    const channelData = asObject(body.channelData);
    const channelRef = text(asObject(channelData?.channel)?.id);
    const teamRef = text(asObject(channelData?.team)?.id);
    const activity = asObject(body.activity);
    const parsed = activity ? activityBodyPayload(activity) : undefined;
    const author = bot
      ? { botId: bot.bot_id, displayName: bot.name }
      : resolveBotAuthorFromContext(c, ms(), activity ?? {});
    let scope: { team_id: string; channel_id: string } | { chat_id: string };
    let conversationId: string;
    let chat: MicrosoftChat | undefined;

    if (channelRef) {
      const team = teamRef ? resolveTeamRef(ms(), teamRef) : undefined;
      if (teamRef && !team) return notFound(c, `Team '${teamRef}' not found.`);
      const channel = resolveChannelRef(ms(), channelRef, team?.team_id);
      if (!channel) return notFound(c, `Channel '${channelRef}' not found.`);
      const teamDenied = botCanAccessTeam(c, ms(), channel.team_id, bot);
      if (teamDenied) return teamDenied;
      scope = { team_id: channel.team_id, channel_id: channel.channel_id };
      conversationId = channel.channel_id;
    } else {
      const memberUsers: MicrosoftUser[] = [];
      const suppliedMembers = Array.isArray(body.members) ? body.members : [];
      for (const entry of suppliedMembers) {
        const record = asObject(entry);
        const ref =
          text(record?.aadObjectId) ??
          text(record?.id)?.replace(/^29:/, "") ??
          text(record?.email) ??
          text(record?.userPrincipalName);
        const user = ref ? resolveUserRef(ms(), ref) : undefined;
        if (!user) return notFound(c, "Conversation member not found.");
        memberUsers.push(user);
      }
      if (suppliedMembers.length === 0) {
        const defaultUser = bot
          ? ms()
              .users.all()
              .find((user) => user.tenant_id === bot.tenant_id)
          : resolveActingUser(c, store);
        if (bot && !defaultUser) return denied(c, "No user exists in the bot's tenant.");
        if (defaultUser) memberUsers.push(defaultUser);
      }
      if (body.isGroup === true || memberUsers.length > 1) {
        return graphError(
          c,
          400,
          "BadRequest",
          "Proactive messaging cannot create a new group chat in Microsoft Teams.",
        );
      }
      const member = memberUsers[0]!;
      const botRef = bot?.app_id ?? resolveBotKey(c, ms(), text(asObject(body.bot)?.id));
      if (bot) {
        const requestedTenant = text(asObject(channelData?.tenant)?.id);
        if (requestedTenant && requestedTenant !== bot.tenant_id) {
          return denied(c, "This bot does not have access to conversations in another tenant.");
        }
        if (member.tenant_id !== bot.tenant_id) {
          return denied(c, "This bot is not a participant in this conversation.");
        }
      }
      chat = findBotDmChat(ms(), botRef, member.oid);
      if (chat) {
        const chatDenied = botOwnsChat(c, chat, bot);
        if (chatDenied) return chatDenied;
      } else {
        let newChatId = generateChatId("oneOnOne", [member.oid]);
        while (ms().chats.findOneBy("chat_id", newChatId)) {
          newChatId = generateChatId("oneOnOne", [member.oid]);
        }
        chat = ms().chats.insert({
          chat_id: newChatId,
          chat_type: "oneOnOne",
          topic: null,
          tenant_id: bot
            ? bot.tenant_id
            : (text(asObject(channelData?.tenant)?.id) ?? member.tenant_id ?? DEFAULT_TENANT_ID),
          bot_app_id: botRef,
          last_updated_at: new Date().toISOString(),
        });
        insertChatMember(ms(), chat.chat_id, member, ["owner"]);
      }
      scope = { chat_id: chat.chat_id };
      conversationId = chat.chat_id;
    }

    const activityId = parsed && insertMessage(store, ms(), scope, author, parsed);
    if (activityId && chat) ms().chats.update(chat.id, { last_updated_at: new Date().toISOString() });
    return c.json(
      {
        id: activityId && !chat ? `${conversationId};messageid=${activityId}` : conversationId,
        ...(activityId ? { activityId } : {}),
        serviceUrl: baseUrl,
      },
      201,
    );
  });

  const sendActivity = async (c: Context, target: ConnectorConversation) => {
    const { rootMessageId } = parseConversationRef(c.req.param("conversationId") ?? "");
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    if (body.type === "typing") return c.json({ id: generateMessageId() });
    const parents = [rootMessageId, c.req.param("activityId"), text(body.replyToId)].filter((id): id is string => !!id);
    const roots = parents.map((id) => resolveReplyParent(ms(), target, id));
    const missingParent = parents.find((_, index) => roots[index] === null);
    if (missingParent) return notFound(c, `Activity '${missingParent}' not found.`);
    const threadRoots = new Set(roots.filter((root): root is string => root !== null));
    if (target.channel && threadRoots.size > 1) {
      return notFound(c, "Activity parents belong to different threads.");
    }
    const replyToId = roots[0] ?? null;
    const author = target.caller.bot
      ? { botId: target.caller.bot.bot_id, displayName: target.caller.bot.name }
      : resolveBotAuthorFromContext(c, ms(), body);
    const mentions = Array.isArray(body.entities)
      ? (body.entities.filter(
          (entry) => entry && typeof entry === "object" && asObject(entry)?.type === "mention",
        ) as Array<Record<string, unknown>>)
      : [];
    const scope = target.channel
      ? { team_id: target.channel.team_id, channel_id: target.channel.channel_id }
      : { chat_id: target.chat!.chat_id };
    const id = insertMessage(store, ms(), scope, author, activityBodyPayload(body), replyToId, mentions);
    if (target.chat) ms().chats.update(target.chat.id, { last_updated_at: new Date().toISOString() });
    return c.json({ id }, 200);
  };

  connector("post", "/v3/conversations/:conversationId/activities", sendActivity);
  connector("post", "/v3/conversations/:conversationId/activities/:activityId", sendActivity);

  connector("put", "/v3/conversations/:conversationId/activities/:activityId", async (c, target) => {
    const message = ownedActivity(c, target);
    if (message instanceof Response) return message;
    if (message.deleted) return graphError(c, 400, "BadRequest", "Cannot update a deleted activity.");
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    const hasText = typeof body.text === "string";
    const parsed = activityBodyPayload(body);
    const now = new Date().toISOString();
    const updated = ms().teamsMessages.update(message.id, {
      ...(hasText ? { body: { contentType: parsed.contentType, content: body.text as string } } : {}),
      attachments: Array.isArray(body.attachments) ? parsed.attachments : message.attachments,
      last_modified_at: now,
      last_edited_at: now,
      etag: `"${generateMessageId()}"`,
    })!;
    dispatchGraphChangeNotifications(store, updated, "updated");
    return c.json({ id: message.message_id });
  });

  connector("delete", "/v3/conversations/:conversationId/activities/:activityId", (c, target) => {
    const message = ownedActivity(c, target);
    if (message instanceof Response) return message;
    const updated = ms().teamsMessages.update(message.id, {
      deleted: true,
      body: { contentType: "text", content: "" },
      last_modified_at: new Date().toISOString(),
      etag: `"${generateMessageId()}"`,
    })!;
    dispatchGraphChangeNotifications(store, updated, "deleted");
    return c.body(null, 200);
  });

  const connectorMembers = (paged: boolean) => (c: Context, target: ConnectorAccess) => {
    const members = conversationMembers(ms(), target);
    return c.json(paged ? { members } : members);
  };

  connector("get", "/v3/conversations/:conversationId/members", connectorMembers(false));
  connector("get", "/v3/conversations/:conversationId/pagedmembers", connectorMembers(true));
  connector("get", "/v3/conversations/:conversationId/activities/:activityId/members", connectorMembers(false));

  app.post("/webhooks/teams/:webhookId", async (c) => {
    const webhook = ms().incomingWebhooks.findOneBy("webhook_id", c.req.param("webhookId"));
    if (!webhook || !ms().channels.findOneBy("channel_id", webhook.channel_id)) {
      return c.text("Webhook not found.", 404);
    }
    const body = await readJsonObject(c);
    if (!body) return c.text("Bad payload: JSON object required.", 400);
    const content = typeof body.text === "string" ? body.text : typeof body.summary === "string" ? body.summary : "";
    const attachments = Array.isArray(body.attachments)
      ? (body.attachments.filter((entry) => entry && typeof entry === "object") as Array<Record<string, unknown>>)
      : body["@type"] === "MessageCard" || body.type === "AdaptiveCard"
        ? [{ contentType: "application/vnd.microsoft.card.adaptive", content: body }]
        : [];
    if (!content && attachments.length === 0) return c.text("Bad payload: text or attachments required.", 400);
    let senderId = webhook.sender_id;
    if (!senderId || senderId === webhook.webhook_id || senderId.startsWith("webhook:")) {
      senderId = generateWebhookSenderId(webhook.webhook_id);
      ms().incomingWebhooks.update(webhook.id, { sender_id: senderId });
    }
    const message = insertTeamsMessage(ms(), {
      message_id: generateMessageId(),
      scope_type: "channel",
      team_id: webhook.team_id,
      channel_id: webhook.channel_id,
      reply_to_id: null,
      subject: typeof body.title === "string" ? body.title : null,
      body: { contentType: "text", content },
      from_connector_id: senderId,
      from_display_name: webhook.name,
      attachments,
      mentions: [],
    });
    dispatchGraphChangeNotifications(store, message, "created");
    return c.text("1", 200);
  });

  route("post", "/_microsoft/simulate/message", async (c) => {
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    const parsed = activityBodyPayload(body);
    if (!parsed.content && parsed.attachments.length === 0) {
      return graphError(c, 400, "BadRequest", "text or attachments is required.");
    }
    const parentId = text(body.reply_to_id) ?? null;
    const context = resolveSimulatorContext(c, store, ms(), body, undefined, {
      createDm: parentId === null,
      missingDmMessage: parentId ? `Message '${parentId}' not found.` : undefined,
    });
    if (context instanceof Response) return context;
    const { user, bot, conversation } = context;
    const replyToId = parentId ? resolveReplyParent(ms(), conversation, parentId) : null;
    if (parentId && !replyToId) {
      return notFound(c, `Message '${parentId}' not found.`);
    }
    const mention =
      bot && (body.mention_bot === true || parsed.content.includes(`<at>${bot.name}</at>`)) ? bot : undefined;
    const application = mention
      ? { id: mention.app_id, displayName: mention.name, applicationIdentityType: "bot" }
      : undefined;
    const entities = mention
      ? [{ type: "mention", text: `<at>${mention.name}</at>`, mentioned: { id: mention.bot_id, name: mention.name } }]
      : [];
    const mentions = mention && application ? [{ id: 0, mentionText: mention.name, mentioned: { application } }] : [];
    const now = new Date().toISOString();
    const scope = conversation.channel
      ? { team_id: conversation.channel.team_id, channel_id: conversation.channel.channel_id }
      : { chat_id: conversation.chat!.chat_id };
    if (conversation.chat) ms().chats.update(conversation.chat.id, { last_updated_at: now });
    const messageId = insertMessage(store, ms(), scope, user, parsed, replyToId, mentions);
    const threadRootId = replyToId ?? messageId;
    const activity = simulatorActivity({
      baseUrl,
      conversation,
      user,
      bot,
      rootMessageId: threadRootId,
      fields: {
        type: "message",
        id: messageId,
        timestamp: now,
        text: parsed.content,
        textFormat: parsed.textFormat,
        attachments: parsed.attachments,
        entities,
        ...(replyToId ? { replyToId } : {}),
      },
    });
    const delivery = bot ? await dispatchBotActivity(store, baseUrl, bot, activity) : null;
    return c.json({
      ok: true,
      message_id: messageId,
      conversation_id: simulatorConversationId(conversation, threadRootId),
      delivery,
    });
  });

  route("post", "/_microsoft/simulate/invoke", async (c) => {
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    const messageId = text(body.message_id);
    const message = messageId ? ms().teamsMessages.findOneBy("message_id", messageId) : undefined;
    if (messageId && !message) return notFound(c, `Message '${messageId}' not found.`);
    const context = resolveSimulatorContext(c, store, ms(), body, message, { requireBot: true });
    if (context instanceof Response) return context;
    const { user, bot, conversation } = context;
    if (!bot) return notFound(c, "No bot configured.");
    if (message?.deleted) {
      return graphError(c, 400, "BadRequest", "Cannot invoke an action on a deleted message.");
    }
    const rootMessageId = message ? (message.reply_to_id ?? message.message_id) : null;
    const activity = simulatorActivity({
      baseUrl,
      conversation,
      user,
      bot,
      rootMessageId,
      fields: {
        type: "invoke",
        name: typeof body.name === "string" && body.name ? body.name : "adaptiveCard/action",
        id: generateMessageId(),
        timestamp: new Date().toISOString(),
        ...(message ? { replyToId: message.message_id } : {}),
        value: body.value && typeof body.value === "object" ? body.value : {},
      },
    });
    const delivery = await dispatchBotActivity(store, baseUrl, bot, activity);
    return c.json({ ok: true, conversation_id: simulatorConversationId(conversation, rootMessageId), delivery });
  });

  route("post", "/_microsoft/simulate/reaction", async (c) => {
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    const messageId = text(body.message_id);
    const reactionType = text(body.reaction_type);
    if (!messageId || !reactionType) {
      return graphError(c, 400, "BadRequest", "message_id and reaction_type are required.");
    }
    const message = ms().teamsMessages.findOneBy("message_id", messageId);
    if (!message) return graphError(c, 404, "NotFound", `Message '${messageId}' not found.`);
    const context = resolveSimulatorContext(c, store, ms(), body, message);
    if (context instanceof Response) return context;
    const { user, bot, conversation } = context;
    if (message.deleted) {
      return graphError(c, 400, "BadRequest", "Cannot react to a deleted message.");
    }
    const action = body.action === "remove" ? "remove" : "add";
    const matches = (reaction: { reaction_type: string; user_oid: string }) =>
      reaction.reaction_type === reactionType && reaction.user_oid === user.oid;
    const now = new Date().toISOString();
    let reactions = message.reactions;
    if ((action === "add") !== message.reactions.some(matches)) {
      reactions =
        action === "add"
          ? [...message.reactions, { reaction_type: reactionType, user_oid: user.oid, created_at: now }]
          : message.reactions.filter((reaction) => !matches(reaction));
      const updated = ms().teamsMessages.update(message.id, {
        reactions,
        last_modified_at: now,
        etag: `"${generateMessageId()}"`,
      })!;
      dispatchGraphChangeNotifications(store, updated, "updated");
    }
    const rootMessageId = message.reply_to_id ?? message.message_id;
    const activity = simulatorActivity({
      baseUrl,
      conversation,
      user,
      bot,
      rootMessageId,
      fields: {
        type: "messageReaction",
        id: generateMessageId(),
        replyToId: message.message_id,
        timestamp: now,
        ...(action === "add"
          ? { reactionsAdded: [{ type: reactionType }] }
          : { reactionsRemoved: [{ type: reactionType }] }),
      },
    });
    const delivery = bot ? await dispatchBotActivity(store, baseUrl, bot, activity) : null;
    return c.json({
      ok: true,
      message_id: message.message_id,
      conversation_id: simulatorConversationId(conversation, rootMessageId),
      reactions,
      delivery,
    });
  });
}
