import type { Context, RouteContext } from "@emulators/core";
import type {
  MicrosoftBot,
  MicrosoftChannel,
  MicrosoftChat,
  MicrosoftTeam,
  MicrosoftTeamsMessage,
  MicrosoftUser,
} from "../entities.js";
import { authed, resolveActingUser } from "../auth.js";
import {
  DEFAULT_TENANT_ID,
  channelMembersFor,
  generateChatId,
  generateMessageId,
  graphError,
  insertChatMember,
  insertTeamsMessage,
  parseConversationRef,
  readJsonBody,
  readJsonObject,
  resolveChannelRef,
  resolveTeamRef,
  resolveUserRef,
  strictBearerToken,
} from "../helpers.js";
import { dispatchBotActivity, dispatchGraphChangeNotifications } from "../notifications.js";
import { getMicrosoftStore, isMicrosoftStrictScopes, type MicrosoftStore } from "../store.js";
import { findAccessToken } from "../tokens.js";

function resolveBot(ms: MicrosoftStore, ref?: string): MicrosoftBot | undefined {
  if (ref) {
    return (
      ms.bots.findOneBy("app_id", ref) ?? ms.bots.findOneBy("bot_id", ref) ?? ms.bots.all().find((b) => b.name === ref)
    );
  }
  return ms.bots.all()[0];
}

function getConversationMembers(ms: MicrosoftStore, baseConversationId: string) {
  const channel = ms.channels.findOneBy("channel_id", baseConversationId);
  const chat = channel ? undefined : ms.chats.findOneBy("chat_id", baseConversationId);
  if (!channel && !chat) return null;
  const members = channel ? channelMembersFor(ms, channel) : ms.chatMembers.findBy("chat_id", chat!.chat_id);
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
  const authUser = c.get("authUser");
  if (authUser) {
    const byAppId = ms.bots.findOneBy("app_id", authUser.login);
    if (byAppId) return { botId: byAppId.bot_id, displayName: byAppId.name };
  }
  const fromObj = body.from && typeof body.from === "object" ? (body.from as Record<string, unknown>) : undefined;
  const fromId = typeof fromObj?.id === "string" ? fromObj.id : undefined;
  const fromName = typeof fromObj?.name === "string" ? fromObj.name : undefined;
  if (fromId) {
    const matched = ms.bots.findOneBy("bot_id", fromId) ?? ms.bots.findOneBy("app_id", fromId.replace(/^28:/, ""));
    if (matched) return { botId: matched.bot_id, displayName: matched.name };
    return { botId: fromId, displayName: fromName ?? "Bot" };
  }
  const firstBot = ms.bots.all()[0];
  if (firstBot) return { botId: firstBot.bot_id, displayName: firstBot.name };
  return { botId: "28:emulate-bot", displayName: fromName ?? "Emulate Bot" };
}

function resolveBotKey(c: Context, ms: MicrosoftStore, explicitBotRef?: string): string {
  const authLogin = c.get("authUser")?.login;
  if (authLogin) {
    const byAuth = ms.bots.findOneBy("app_id", authLogin);
    if (byAuth) return byAuth.app_id;
  }
  if (explicitBotRef) {
    const cleaned = explicitBotRef.replace(/^28:/, "");
    return resolveBot(ms, cleaned)?.app_id ?? cleaned;
  }
  return ms.bots.all()[0]?.app_id ?? "__default_bot__";
}

type ConnectorCaller =
  | { bot: MicrosoftBot; authenticated: true }
  | { bot: MicrosoftBot | undefined; authenticated: false };

/** Resolves the bot behind a Connector request, rejecting delegated tokens and unregistered bot clients. */
function resolveConnectorBot(c: Context, store: RouteContext["store"], ms: MicrosoftStore): ConnectorCaller | Response {
  const token = strictBearerToken(c);
  const issued = token ? findAccessToken(store, token) : undefined;
  if (issued) {
    const bot =
      issued.tokenType === "application" && issued.botAppId ? ms.bots.findOneBy("app_id", issued.botAppId) : undefined;
    if (!bot) {
      return graphError(
        c,
        403,
        "Authorization_RequestDenied",
        "A registered bot token is required for this operation.",
      );
    }
    return { bot, authenticated: true };
  }
  if (isMicrosoftStrictScopes(store)) {
    return graphError(c, 401, "InvalidAuthenticationToken", "Authentication required.");
  }
  return { bot: resolveBot(ms, undefined), authenticated: false };
}

function botOwnsChat(c: Context, chat: MicrosoftChat | undefined, bot: MicrosoftBot | undefined): Response | null {
  if (!chat?.bot_app_id || !bot || chat.bot_app_id === bot.app_id) return null;
  return graphError(c, 403, "Authorization_RequestDenied", "This bot is not a participant in this conversation.");
}

function requireActivityOwnership(
  c: Context,
  caller: ConnectorCaller,
  message: MicrosoftTeamsMessage,
): Response | null {
  if (caller.authenticated && message.from_bot_id !== caller.bot.bot_id) {
    return graphError(c, 403, "Authorization_RequestDenied", "Bots can only modify or delete their own messages.");
  }
  return null;
}

interface SimulatorConversation {
  channel?: MicrosoftChannel;
  team?: MicrosoftTeam;
  chat?: MicrosoftChat;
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

/** Resolves the persisted conversation a simulator activity targets, creating the bot DM chat when none is given. */
function resolveSimulatorConversation(
  ms: MicrosoftStore,
  body: Record<string, unknown>,
  user: MicrosoftUser,
  bot: MicrosoftBot | undefined,
  message?: MicrosoftTeamsMessage,
): { conversation: SimulatorConversation } | { error: string } {
  if (message) {
    if (message.scope_type === "chat") {
      if (typeof body.team === "string" || typeof body.channel === "string") {
        return { error: `Message '${message.message_id}' does not belong to a team channel.` };
      }
      if (typeof body.chat_id === "string" && body.chat_id !== message.chat_id) {
        return { error: `Chat '${body.chat_id}' does not match message '${message.message_id}'.` };
      }
      const chat = message.chat_id ? ms.chats.findOneBy("chat_id", message.chat_id) : undefined;
      if (!chat) return { error: `Conversation '${message.chat_id}' not found.` };
      return { conversation: { chat } };
    }

    const channel = message.channel_id ? ms.channels.findOneBy("channel_id", message.channel_id) : undefined;
    if (!channel) return { error: `Conversation '${message.channel_id}' not found.` };
    if (typeof body.chat_id === "string") {
      return { error: `Message '${message.message_id}' does not belong to a chat.` };
    }
    if (typeof body.channel === "string") {
      const overriddenChannel = resolveChannelRef(ms, body.channel, message.team_id);
      if (!overriddenChannel || overriddenChannel.channel_id !== message.channel_id) {
        return { error: `Channel '${body.channel}' does not match message '${message.message_id}'.` };
      }
    }
    if (typeof body.team === "string") {
      const overriddenTeam = resolveTeamRef(ms, body.team);
      if (!overriddenTeam || overriddenTeam.team_id !== message.team_id) {
        return { error: `Team '${body.team}' does not match message '${message.message_id}'.` };
      }
    }
    const team = ms.teams.findOneBy("team_id", channel.team_id);
    return { conversation: { channel, team } };
  }

  let team = typeof body.team === "string" ? resolveTeamRef(ms, body.team) : undefined;
  if (typeof body.team === "string" && !team) return { error: `Team '${body.team}' not found.` };

  const channel = typeof body.channel === "string" ? resolveChannelRef(ms, body.channel, team?.team_id) : undefined;
  if (typeof body.channel === "string" && !channel) {
    return { error: `Channel '${body.channel}' not found.` };
  }

  let chat: MicrosoftChat | undefined;
  if (!channel) {
    if (typeof body.chat_id === "string") {
      chat = ms.chats.findOneBy("chat_id", body.chat_id);
      if (!chat) return { error: `Chat '${body.chat_id}' not found.` };
    }
  }

  if (channel && !team) team = ms.teams.findOneBy("team_id", channel.team_id);

  if (!channel && !chat) chat = findOrCreateBotDmChat(ms, user, bot?.app_id ?? "__default_bot__");

  return { conversation: { channel, team: channel ? team : undefined, chat } };
}

/** Resolves the recipient bot for a simulator call, binding bot tokens to their own bot. */
function resolveSimulatorBot(
  c: Context,
  store: RouteContext["store"],
  ms: MicrosoftStore,
  requestedBotRef?: string,
): MicrosoftBot | undefined | Response {
  const token = strictBearerToken(c);
  const issued = token ? findAccessToken(store, token) : undefined;
  if (issued?.botAppId) {
    const tokenBot = ms.bots.findOneBy("app_id", issued.botAppId);
    if (!tokenBot) {
      return graphError(
        c,
        403,
        "Authorization_RequestDenied",
        "A registered bot token is required for this operation.",
      );
    }
    if (requestedBotRef) {
      const requested = resolveBot(ms, requestedBotRef);
      if (!requested || requested.app_id !== tokenBot.app_id || requested.tenant_id !== issued.tenantId) {
        return graphError(
          c,
          403,
          "Authorization_RequestDenied",
          "Bot tokens can only simulate activities for their own bot.",
        );
      }
    }
    return tokenBot;
  }
  if (issued && issued.tokenType === "application") {
    const target = resolveBot(ms, requestedBotRef);
    if (target && target.tenant_id !== issued.tenantId) {
      return graphError(
        c,
        403,
        "Authorization_RequestDenied",
        "Application tokens can only simulate activities within their tenant.",
      );
    }
    return target;
  }
  return resolveBot(ms, requestedBotRef);
}

type SimulatorSender = { user: MicrosoftUser; delegated: boolean };

/** Resolves the simulated sender, keeping delegated tokens bound to their own user. */
function resolveSimulatorSender(
  c: Context,
  store: RouteContext["store"],
  ms: MicrosoftStore,
  body: Record<string, unknown>,
): SimulatorSender | Response {
  const token = strictBearerToken(c);
  const issued = token ? findAccessToken(store, token) : undefined;
  if (issued?.tokenType === "delegated") {
    const callerUser =
      (issued.userOid ? ms.users.findOneBy("oid", issued.userOid) : undefined) ??
      (issued.userEmail ? resolveUserRef(ms, issued.userEmail) : undefined);
    if (!callerUser) return graphError(c, 401, "InvalidAuthenticationToken", "The access token is invalid.");
    const requestedRef = typeof body.user === "string" ? body.user.trim() : "";
    if (requestedRef) {
      const requested = resolveUserRef(ms, requestedRef);
      if (!requested || requested.oid !== callerUser.oid) {
        return graphError(
          c,
          403,
          "Authorization_RequestDenied",
          "Delegated tokens cannot simulate activities as another user.",
        );
      }
    }
    return { user: callerUser, delegated: true };
  }

  const user =
    (typeof body.user === "string" ? resolveUserRef(ms, body.user) : undefined) ?? resolveActingUser(c, store);
  if (!user) return graphError(c, 404, "NotFound", "User not found.");
  return { user, delegated: false };
}

function requireSimulatorMembership(
  c: Context,
  ms: MicrosoftStore,
  conversation: SimulatorConversation,
  user: MicrosoftUser,
): Response | null {
  const allowed = conversation.channel
    ? channelMembersFor(ms, conversation.channel).some((member) => member.user_oid === user.oid)
    : conversation.chat
      ? ms.chatMembers.findBy("chat_id", conversation.chat.chat_id).some((member) => member.user_oid === user.oid)
      : false;
  return allowed ? null : graphError(c, 403, "ErrorAccessDenied", "The user is not a member of this conversation.");
}

function simulatorConversationId(conversation: SimulatorConversation, rootMessageId?: string | null): string {
  if (conversation.channel) {
    return rootMessageId
      ? `${conversation.channel.channel_id};messageid=${rootMessageId}`
      : conversation.channel.channel_id;
  }
  return conversation.chat!.chat_id;
}

function simulatorConversationView(
  conversation: SimulatorConversation,
  tenantId: string,
  rootMessageId?: string | null,
) {
  return {
    id: simulatorConversationId(conversation, rootMessageId),
    isGroup: Boolean(conversation.channel || conversation.chat?.chat_type === "group"),
    conversationType: conversation.channel
      ? "channel"
      : conversation.chat?.chat_type === "group"
        ? "groupChat"
        : "personal",
    tenantId,
  };
}

function simulatorChannelData(conversation: SimulatorConversation, tenantId: string) {
  return {
    tenant: { id: tenantId },
    ...(conversation.channel && conversation.team
      ? { team: { id: conversation.team.team_id, name: conversation.team.display_name } }
      : {}),
    ...(conversation.channel
      ? { channel: { id: conversation.channel.channel_id, name: conversation.channel.display_name } }
      : {}),
  };
}

function simulatorActivity(options: {
  baseUrl: string;
  conversation: SimulatorConversation;
  user: MicrosoftUser;
  bot?: MicrosoftBot;
  rootMessageId?: string | null;
  fields: Record<string, unknown>;
}) {
  return {
    serviceUrl: options.baseUrl,
    channelId: "msteams",
    from: { id: `29:${options.user.oid}`, name: options.user.name, aadObjectId: options.user.oid },
    recipient: options.bot
      ? { id: options.bot.bot_id, name: options.bot.name }
      : { id: "28:emulate-bot", name: "Emulate Bot" },
    conversation: simulatorConversationView(options.conversation, options.user.tenant_id, options.rootMessageId),
    channelData: simulatorChannelData(options.conversation, options.user.tenant_id),
    ...options.fields,
  };
}

function activityBodyPayload(body: Record<string, unknown>): {
  content: string;
  contentType: "text" | "html";
  attachments: Array<Record<string, unknown>>;
} {
  const text = typeof body.text === "string" ? body.text : "";
  const textFormat = body.textFormat === "xml" ? "html" : "text";
  const attachments = Array.isArray(body.attachments)
    ? (body.attachments.filter((a) => a && typeof a === "object") as Array<Record<string, unknown>>)
    : [];
  return { content: text, contentType: textFormat, attachments };
}

/** Registers Bot Framework v3 Connector routes, Teams incoming webhooks, and activity simulators. */
export function botFrameworkRoutes(ctx: RouteContext): void {
  const { app, store, baseUrl } = ctx;
  const ms = () => getMicrosoftStore(store);

  app.post(
    "/v3/conversations",
    authed(async (c) => {
      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      const caller = resolveConnectorBot(c, store, ms());
      if (caller instanceof Response) return caller;
      const bot = caller.bot;
      const channelData =
        body.channelData && typeof body.channelData === "object"
          ? (body.channelData as Record<string, unknown>)
          : undefined;
      const channelField =
        channelData?.channel && typeof channelData.channel === "object"
          ? (channelData.channel as Record<string, unknown>)
          : undefined;
      const teamField =
        channelData?.team && typeof channelData.team === "object"
          ? (channelData.team as Record<string, unknown>)
          : undefined;
      const channelRef = typeof channelField?.id === "string" ? channelField.id : undefined;
      const teamRef = typeof teamField?.id === "string" ? teamField.id : undefined;

      if (channelRef) {
        const team = teamRef ? resolveTeamRef(ms(), teamRef) : undefined;
        if (teamRef && !team) return graphError(c, 404, "NotFound", `Team '${teamRef}' not found.`);
        const channel = resolveChannelRef(ms(), channelRef, team?.team_id);
        if (!channel) return graphError(c, 404, "NotFound", `Channel '${channelRef}' not found.`);

        let activityId: string | undefined;
        if (body.activity && typeof body.activity === "object") {
          const activity = body.activity as Record<string, unknown>;
          const parsed = activityBodyPayload(activity);
          const author = bot
            ? { botId: bot.bot_id, displayName: bot.name }
            : resolveBotAuthorFromContext(c, ms(), activity);
          activityId = generateMessageId();
          const message = insertTeamsMessage(ms(), {
            message_id: activityId,
            scope_type: "channel",
            team_id: channel.team_id,
            channel_id: channel.channel_id,
            reply_to_id: null,
            subject: null,
            body: { contentType: parsed.contentType, content: parsed.content },
            from_bot_id: author.botId,
            from_display_name: author.displayName,
            attachments: parsed.attachments,
            mentions: [],
          });
          dispatchGraphChangeNotifications(store, message, "created");
        }

        return c.json(
          {
            id: activityId ? `${channel.channel_id};messageid=${activityId}` : channel.channel_id,
            ...(activityId ? { activityId } : {}),
            serviceUrl: baseUrl,
          },
          201,
        );
      }

      const isGroup = body.isGroup === true;
      const memberUsers: MicrosoftUser[] = [];
      for (const entry of Array.isArray(body.members) ? body.members : []) {
        if (!entry || typeof entry !== "object") continue;
        const record = entry as Record<string, unknown>;
        const ref =
          (typeof record.aadObjectId === "string" && record.aadObjectId) ||
          (typeof record.id === "string" && record.id.replace(/^29:/, "")) ||
          "";
        const user = ref ? resolveUserRef(ms(), ref) : undefined;
        if (user) memberUsers.push(user);
      }
      if (memberUsers.length === 0) {
        const acting = resolveActingUser(c, store);
        if (acting) memberUsers.push(acting);
      }

      const bodyBotId =
        body.bot && typeof body.bot === "object" && typeof (body.bot as Record<string, unknown>).id === "string"
          ? ((body.bot as Record<string, unknown>).id as string)
          : undefined;
      const botRef = bot?.app_id ?? resolveBotKey(c, ms(), bodyBotId);
      const chatType: "oneOnOne" | "group" = isGroup || memberUsers.length > 2 ? "group" : "oneOnOne";
      let chat =
        chatType === "oneOnOne" && memberUsers.length === 1
          ? findBotDmChat(ms(), botRef, memberUsers[0]!.oid)
          : undefined;
      if (chat) {
        const denied = botOwnsChat(c, chat, bot);
        if (denied) return denied;
      }

      if (!chat) {
        const chatId = generateChatId(
          chatType,
          memberUsers.map((user) => user.oid),
        );
        const tenantId =
          (channelData?.tenant && typeof channelData.tenant === "object"
            ? ((channelData.tenant as Record<string, unknown>).id as string | undefined)
            : undefined) ??
          memberUsers[0]?.tenant_id ??
          DEFAULT_TENANT_ID;
        chat = ms().chats.insert({
          chat_id: chatId,
          chat_type: chatType,
          topic: typeof body.topicName === "string" ? body.topicName : null,
          tenant_id: tenantId,
          ...(chatType === "oneOnOne" && memberUsers.length === 1 ? { bot_app_id: botRef } : {}),
          last_updated_at: new Date().toISOString(),
        });
        for (const user of memberUsers) {
          insertChatMember(ms(), chatId, user, ["owner"]);
        }
      }

      let activityId: string | undefined;
      if (body.activity && typeof body.activity === "object") {
        const activity = body.activity as Record<string, unknown>;
        const parsed = activityBodyPayload(activity);
        const author = bot
          ? { botId: bot.bot_id, displayName: bot.name }
          : resolveBotAuthorFromContext(c, ms(), activity);
        activityId = generateMessageId();
        const message = insertTeamsMessage(ms(), {
          message_id: activityId,
          scope_type: "chat",
          chat_id: chat.chat_id,
          reply_to_id: null,
          subject: null,
          body: { contentType: parsed.contentType, content: parsed.content },
          from_bot_id: author.botId,
          from_display_name: author.displayName,
          attachments: parsed.attachments,
          mentions: [],
        });
        ms().chats.update(chat.id, { last_updated_at: new Date().toISOString() });
        dispatchGraphChangeNotifications(store, message, "created");
      }

      return c.json({ id: chat.chat_id, ...(activityId ? { activityId } : {}), serviceUrl: baseUrl }, 201);
    }),
  );

  const handleSendActivity = authed(async (c) => {
    const { baseId, rootMessageId } = parseConversationRef(c.req.param("conversationId") ?? "");
    const paramActivityId = c.req.param("activityId");
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;

    const channel = ms().channels.findOneBy("channel_id", baseId);
    const chat = !channel ? ms().chats.findOneBy("chat_id", baseId) : undefined;
    if (!channel && !chat) {
      return graphError(c, 404, "NotFound", `Conversation '${baseId}' not found.`);
    }
    const caller = resolveConnectorBot(c, store, ms());
    if (caller instanceof Response) return caller;
    const bot = caller.bot;
    const denied = botOwnsChat(c, chat, bot);
    if (denied) return denied;

    if (body.type === "typing") {
      return c.json({ id: generateMessageId() });
    }

    const parsed = activityBodyPayload(body);
    const author = bot ? { botId: bot.bot_id, displayName: bot.name } : resolveBotAuthorFromContext(c, ms(), body);
    const replyToId =
      rootMessageId ??
      paramActivityId ??
      (typeof body.replyToId === "string" && body.replyToId ? body.replyToId : null);
    const message = insertTeamsMessage(ms(), {
      message_id: generateMessageId(),
      scope_type: channel ? "channel" : "chat",
      ...(channel ? { team_id: channel.team_id, channel_id: channel.channel_id } : {}),
      ...(chat ? { chat_id: chat.chat_id } : {}),
      reply_to_id: replyToId,
      subject: null,
      body: { contentType: parsed.contentType, content: parsed.content },
      from_bot_id: author.botId,
      from_display_name: author.displayName,
      attachments: parsed.attachments,
      mentions: Array.isArray(body.entities)
        ? (body.entities.filter(
            (entry) => entry && typeof entry === "object" && (entry as Record<string, unknown>).type === "mention",
          ) as Array<Record<string, unknown>>)
        : [],
    });
    if (chat) {
      ms().chats.update(chat.id, { last_updated_at: new Date().toISOString() });
    }
    dispatchGraphChangeNotifications(store, message, "created");
    return c.json({ id: message.message_id }, 200);
  });

  app.post("/v3/conversations/:conversationId/activities", handleSendActivity);
  app.post("/v3/conversations/:conversationId/activities/:activityId", handleSendActivity);

  app.put(
    "/v3/conversations/:conversationId/activities/:activityId",
    authed(async (c) => {
      const { baseId } = parseConversationRef(c.req.param("conversationId"));
      const activityId = c.req.param("activityId");
      const message = ms().teamsMessages.findOneBy("message_id", activityId);
      if (!message || (message.channel_id !== baseId && message.chat_id !== baseId)) {
        return graphError(c, 404, "NotFound", `Activity '${activityId}' not found.`);
      }
      const caller = resolveConnectorBot(c, store, ms());
      if (caller instanceof Response) return caller;
      const chat = message.chat_id ? ms().chats.findOneBy("chat_id", message.chat_id) : undefined;
      const chatDenied = botOwnsChat(c, chat, caller.bot);
      if (chatDenied) return chatDenied;
      const denied = requireActivityOwnership(c, caller, message);
      if (denied) return denied;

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
      return c.json({ id: activityId });
    }),
  );

  app.delete(
    "/v3/conversations/:conversationId/activities/:activityId",
    authed((c) => {
      const { baseId } = parseConversationRef(c.req.param("conversationId"));
      const activityId = c.req.param("activityId");
      const message = ms().teamsMessages.findOneBy("message_id", activityId);
      if (!message || (message.channel_id !== baseId && message.chat_id !== baseId)) {
        return graphError(c, 404, "NotFound", `Activity '${activityId}' not found.`);
      }
      const caller = resolveConnectorBot(c, store, ms());
      if (caller instanceof Response) return caller;
      const chat = message.chat_id ? ms().chats.findOneBy("chat_id", message.chat_id) : undefined;
      const chatDenied = botOwnsChat(c, chat, caller.bot);
      if (chatDenied) return chatDenied;
      const denied = requireActivityOwnership(c, caller, message);
      if (denied) return denied;

      const updated = ms().teamsMessages.update(message.id, {
        deleted: true,
        body: { contentType: "text", content: "" },
        last_modified_at: new Date().toISOString(),
        etag: `"${generateMessageId()}"`,
      })!;
      dispatchGraphChangeNotifications(store, updated, "deleted");
      return c.body(null, 200);
    }),
  );

  app.get(
    "/v3/conversations/:conversationId/members",
    authed((c) => {
      const { baseId } = parseConversationRef(c.req.param("conversationId"));
      const members = getConversationMembers(ms(), baseId);
      if (!members) return graphError(c, 404, "NotFound", `Conversation '${baseId}' not found.`);
      const caller = resolveConnectorBot(c, store, ms());
      if (caller instanceof Response) return caller;
      return c.json(members);
    }),
  );

  app.get(
    "/v3/conversations/:conversationId/pagedmembers",
    authed((c) => {
      const { baseId } = parseConversationRef(c.req.param("conversationId"));
      const members = getConversationMembers(ms(), baseId);
      if (!members) return graphError(c, 404, "NotFound", `Conversation '${baseId}' not found.`);
      const caller = resolveConnectorBot(c, store, ms());
      if (caller instanceof Response) return caller;
      return c.json({ members });
    }),
  );

  app.get(
    "/v3/conversations/:conversationId/activities/:activityId/members",
    authed((c) => {
      const { baseId } = parseConversationRef(c.req.param("conversationId"));
      const members = getConversationMembers(ms(), baseId);
      if (!members) return graphError(c, 404, "NotFound", `Conversation '${baseId}' not found.`);
      const caller = resolveConnectorBot(c, store, ms());
      if (caller instanceof Response) return caller;
      return c.json(members);
    }),
  );

  app.post("/webhooks/teams/:webhookId", async (c) => {
    const webhook = ms().incomingWebhooks.findOneBy("webhook_id", c.req.param("webhookId"));
    if (!webhook || !ms().channels.findOneBy("channel_id", webhook.channel_id)) {
      return c.text("Webhook not found.", 404);
    }

    const body = await readJsonObject(c);
    if (!body) return c.text("Bad payload: JSON object required.", 400);
    const text = typeof body.text === "string" ? body.text : typeof body.summary === "string" ? body.summary : "";
    const subject = typeof body.title === "string" ? body.title : null;
    const attachments = Array.isArray(body.attachments)
      ? (body.attachments.filter((a) => a && typeof a === "object") as Array<Record<string, unknown>>)
      : body["@type"] === "MessageCard" || body.type === "AdaptiveCard"
        ? [{ contentType: "application/vnd.microsoft.card.adaptive", content: body }]
        : [];

    if (!text && attachments.length === 0) {
      return c.text("Bad payload: text or attachments required.", 400);
    }

    const message = insertTeamsMessage(ms(), {
      message_id: generateMessageId(),
      scope_type: "channel",
      team_id: webhook.team_id,
      channel_id: webhook.channel_id,
      reply_to_id: null,
      subject,
      body: { contentType: "text", content: text },
      from_bot_id: `webhook:${webhook.webhook_id}`,
      from_display_name: webhook.name,
      attachments,
      mentions: [],
    });

    dispatchGraphChangeNotifications(store, message, "created");
    return c.text("1", 200);
  });

  app.post(
    "/_microsoft/simulate/message",
    authed(async (c) => {
      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      const text = typeof body.text === "string" ? body.text : "";
      const attachments = Array.isArray(body.attachments)
        ? (body.attachments.filter((entry) => entry && typeof entry === "object") as Array<Record<string, unknown>>)
        : [];
      if (!text && attachments.length === 0) {
        return graphError(c, 400, "BadRequest", "text or attachments is required.");
      }

      const sender = resolveSimulatorSender(c, store, ms(), body);
      if (sender instanceof Response) return sender;
      const user = sender.user;
      const bot = resolveSimulatorBot(c, store, ms(), typeof body.bot === "string" ? body.bot : undefined);
      if (bot instanceof Response) return bot;
      const resolved = resolveSimulatorConversation(ms(), body, user, bot);
      if ("error" in resolved) return graphError(c, 404, "NotFound", resolved.error);
      if (sender.delegated) {
        const denied = requireSimulatorMembership(c, ms(), resolved.conversation, user);
        if (denied) return denied;
      }
      const { channel, chat } = resolved.conversation;

      const replyToId = typeof body.reply_to_id === "string" && body.reply_to_id ? body.reply_to_id : null;
      const entities: Array<Record<string, unknown>> = [];
      const mentions: Array<Record<string, unknown>> = [];
      if (bot && (body.mention_bot === true || text.includes(`<at>${bot.name}</at>`))) {
        entities.push({
          type: "mention",
          text: `<at>${bot.name}</at>`,
          mentioned: { id: bot.bot_id, name: bot.name },
        });
        mentions.push({
          id: 0,
          mentionText: bot.name,
          mentioned: {
            application: {
              id: bot.app_id,
              displayName: bot.name,
              applicationIdentityType: "bot",
            },
          },
        });
      }

      const now = new Date().toISOString();
      const message = insertTeamsMessage(ms(), {
        message_id: generateMessageId(),
        scope_type: channel ? "channel" : "chat",
        ...(channel ? { team_id: channel.team_id, channel_id: channel.channel_id } : {}),
        ...(chat ? { chat_id: chat.chat_id } : {}),
        reply_to_id: replyToId,
        subject: null,
        body: { contentType: "text", content: text },
        from_user_oid: user.oid,
        from_display_name: user.name,
        attachments,
        mentions,
      });
      if (chat) {
        ms().chats.update(chat.id, { last_updated_at: now });
      }
      dispatchGraphChangeNotifications(store, message, "created");

      const conversationId = simulatorConversationId(resolved.conversation, replyToId);
      const activity = simulatorActivity({
        baseUrl,
        conversation: resolved.conversation,
        user,
        bot,
        rootMessageId: replyToId,
        fields: {
          type: "message",
          id: message.message_id,
          timestamp: now,
          text,
          attachments,
          entities,
          ...(replyToId ? { replyToId } : {}),
        },
      });

      const delivery = bot ? await dispatchBotActivity(store, baseUrl, bot, activity) : null;
      return c.json({ ok: true, message_id: message.message_id, conversation_id: conversationId, delivery });
    }),
  );

  app.post(
    "/_microsoft/simulate/invoke",
    authed(async (c) => {
      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      const sender = resolveSimulatorSender(c, store, ms(), body);
      if (sender instanceof Response) return sender;
      const user = sender.user;
      const bot = resolveSimulatorBot(c, store, ms(), typeof body.bot === "string" ? body.bot : undefined);
      if (bot instanceof Response) return bot;
      if (!bot) return graphError(c, 404, "NotFound", "No bot configured.");

      let message: MicrosoftTeamsMessage | undefined;
      if (typeof body.message_id === "string") {
        message = ms().teamsMessages.findOneBy("message_id", body.message_id);
        if (!message) return graphError(c, 404, "NotFound", `Message '${body.message_id}' not found.`);
      }

      const resolved = resolveSimulatorConversation(ms(), body, user, bot, message);
      if ("error" in resolved) return graphError(c, 404, "NotFound", resolved.error);
      if (sender.delegated) {
        const denied = requireSimulatorMembership(c, ms(), resolved.conversation, user);
        if (denied) return denied;
      }
      const conversation = resolved.conversation;
      const rootMessageId = message ? (message.reply_to_id ?? message.message_id) : null;
      const conversationId = simulatorConversationId(conversation, rootMessageId);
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
      return c.json({ ok: true, conversation_id: conversationId, delivery });
    }),
  );

  app.post(
    "/_microsoft/simulate/reaction",
    authed(async (c) => {
      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      const messageId = typeof body.message_id === "string" ? body.message_id : "";
      const reactionType = typeof body.reaction_type === "string" ? body.reaction_type : "";
      const action = body.action === "remove" ? "remove" : "add";
      if (!messageId || !reactionType) {
        return graphError(c, 400, "BadRequest", "message_id and reaction_type are required.");
      }

      const message = ms().teamsMessages.findOneBy("message_id", messageId);
      if (!message) return graphError(c, 404, "NotFound", `Message '${messageId}' not found.`);

      const sender = resolveSimulatorSender(c, store, ms(), body);
      if (sender instanceof Response) return sender;
      const user = sender.user;
      const bot = resolveSimulatorBot(c, store, ms(), typeof body.bot === "string" ? body.bot : undefined);
      if (bot instanceof Response) return bot;
      const resolved = resolveSimulatorConversation(ms(), body, user, bot, message);
      if ("error" in resolved) return graphError(c, 404, "NotFound", resolved.error);
      if (sender.delegated) {
        const denied = requireSimulatorMembership(c, ms(), resolved.conversation, user);
        if (denied) return denied;
      }

      const hasReaction = message.reactions.some(
        (reaction) => reaction.reaction_type === reactionType && reaction.user_oid === user.oid,
      );
      const changed = action === "add" ? !hasReaction : hasReaction;
      const now = new Date().toISOString();
      let reactions = message.reactions;
      if (changed) {
        reactions =
          action === "add"
            ? [...message.reactions, { reaction_type: reactionType, user_oid: user.oid, created_at: now }]
            : message.reactions.filter(
                (reaction) => !(reaction.reaction_type === reactionType && reaction.user_oid === user.oid),
              );
        const updated = ms().teamsMessages.update(message.id, {
          reactions,
          last_modified_at: now,
          etag: `"${generateMessageId()}"`,
        })!;
        dispatchGraphChangeNotifications(store, updated, "updated");
      }

      const rootMessageId = message.reply_to_id ?? message.message_id;
      const reactionEntry = { type: reactionType };
      const activity = simulatorActivity({
        baseUrl,
        conversation: resolved.conversation,
        user,
        bot,
        rootMessageId,
        fields: {
          type: "messageReaction",
          id: generateMessageId(),
          replyToId: message.message_id,
          timestamp: now,
          ...(action === "add" ? { reactionsAdded: [reactionEntry] } : { reactionsRemoved: [reactionEntry] }),
        },
      });

      const delivery = bot ? await dispatchBotActivity(store, baseUrl, bot, activity) : null;
      return c.json({
        ok: true,
        message_id: message.message_id,
        conversation_id: simulatorConversationId(resolved.conversation, rootMessageId),
        reactions,
        delivery,
      });
    }),
  );
}
