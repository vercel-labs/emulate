import { randomUUID } from "crypto";
import type { Context, RouteContext } from "@emulators/core";
import type {
  MicrosoftBot,
  MicrosoftChannel,
  MicrosoftChat,
  MicrosoftTeam,
  MicrosoftTeamsMessage,
  MicrosoftUser,
} from "../entities.js";
import { requireMicrosoftAuth, resolveActingUser } from "../auth.js";
import {
  DEFAULT_TENANT_ID,
  generateChatId,
  generateMessageId,
  graphError,
  parseConversationRef,
  readJsonObject,
  resolveChannelRef,
  resolveTeamRef,
  resolveUserRef,
} from "../helpers.js";
import { dispatchBotActivity, dispatchGraphChangeNotifications } from "../notifications.js";
import { getMicrosoftStore, type MicrosoftStore } from "../store.js";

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
  if (channel) {
    const members =
      channel.membership_type === "standard"
        ? ms.teamMembers.findBy("team_id", channel.team_id)
        : ms.channelMembers.findBy("channel_id", channel.channel_id);
    return members.map((m) => ({
      id: `29:${m.user_oid}`,
      name: m.display_name,
      aadObjectId: m.user_oid,
      email: m.email,
      userPrincipalName: m.email,
      userRole: m.roles.includes("owner") ? "owner" : "user",
    }));
  }

  const chat = ms.chats.findOneBy("chat_id", baseConversationId);
  if (chat) {
    return ms.chatMembers.findBy("chat_id", chat.chat_id).map((m) => ({
      id: `29:${m.user_oid}`,
      name: m.display_name,
      aadObjectId: m.user_oid,
      email: m.email,
      userPrincipalName: m.email,
      userRole: m.roles.includes("owner") ? "owner" : "user",
    }));
  }

  return null;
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

interface SimulatorConversation {
  channel?: MicrosoftChannel;
  team?: MicrosoftTeam;
  chat?: MicrosoftChat;
}

function findOrCreateBotDmChat(ms: MicrosoftStore, user: MicrosoftUser, botKey: string): MicrosoftChat {
  const existing = ms.chats.all().find((ch) => {
    if (ch.chat_type !== "oneOnOne" || ch.bot_app_id !== botKey) return false;
    const members = ms.chatMembers.findBy("chat_id", ch.chat_id);
    return members.length === 1 && members[0]?.user_oid === user.oid;
  });
  if (existing) return existing;

  const now = new Date().toISOString();
  const chatId = generateChatId("oneOnOne", [user.oid]);
  const chat = ms.chats.insert({
    chat_id: chatId,
    chat_type: "oneOnOne",
    topic: null,
    tenant_id: user.tenant_id,
    bot_app_id: botKey,
    last_updated_at: now,
  });
  ms.chatMembers.insert({
    member_id: randomUUID(),
    chat_id: chatId,
    user_oid: user.oid,
    display_name: user.name,
    email: user.email,
    roles: ["owner"],
  });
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
  let team = typeof body.team === "string" ? resolveTeamRef(ms, body.team) : undefined;
  if (typeof body.team === "string" && !team) return { error: `Team '${body.team}' not found.` };

  const explicitChannel =
    typeof body.channel === "string" ? resolveChannelRef(ms, body.channel, team?.team_id) : undefined;
  if (typeof body.channel === "string" && !explicitChannel) {
    return { error: `Channel '${body.channel}' not found.` };
  }

  const explicitChat = typeof body.chat_id === "string" ? ms.chats.findOneBy("chat_id", body.chat_id) : undefined;
  if (typeof body.chat_id === "string" && !explicitChat) return { error: `Chat '${body.chat_id}' not found.` };

  let channel = explicitChannel;
  if (message?.channel_id) {
    channel = ms.channels.findOneBy("channel_id", message.channel_id);
    if (!channel) return { error: `Conversation '${message.channel_id}' not found.` };
  }

  let chat: MicrosoftChat | undefined;
  if (!channel) {
    const messageChat = message?.chat_id ? ms.chats.findOneBy("chat_id", message.chat_id) : undefined;
    if (message?.chat_id && !messageChat) return { error: `Conversation '${message.chat_id}' not found.` };
    chat = messageChat ?? explicitChat;
  }

  if (channel && !team) team = ms.teams.findOneBy("team_id", channel.team_id);

  if (!channel && !chat) chat = findOrCreateBotDmChat(ms, user, bot?.app_id ?? "__default_bot__");

  return { conversation: { channel, team: channel ? team : undefined, chat } };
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

  app.post("/v3/conversations", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const body = await readJsonObject(c);
    if (!body) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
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
        const author = resolveBotAuthorFromContext(c, ms(), activity);
        activityId = generateMessageId();
        const msg = ms().teamsMessages.insert({
          message_id: activityId,
          scope_type: "channel",
          team_id: channel.team_id,
          channel_id: channel.channel_id,
          reply_to_id: null,
          message_type: "message",
          subject: null,
          body: { contentType: parsed.contentType, content: parsed.content },
          from_bot_id: author.botId,
          from_display_name: author.displayName,
          attachments: parsed.attachments,
          mentions: [],
          reactions: [],
          deleted: false,
          last_modified_at: null,
          last_edited_at: null,
          etag: `"${activityId}"`,
        });
        dispatchGraphChangeNotifications(store, msg, "created");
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
    const rawMembers = Array.isArray(body.members) ? body.members : [];
    const memberUsers: MicrosoftUser[] = [];
    for (const entry of rawMembers) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const ref =
        (typeof rec.aadObjectId === "string" && rec.aadObjectId) ||
        (typeof rec.id === "string" && rec.id.replace(/^29:/, "")) ||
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
    const botRef = resolveBotKey(c, ms(), bodyBotId);

    const chatType: "oneOnOne" | "group" = isGroup || memberUsers.length > 2 ? "group" : "oneOnOne";
    let chat =
      chatType === "oneOnOne" && memberUsers.length === 1
        ? ms()
            .chats.all()
            .find((ch) => {
              if (ch.chat_type !== "oneOnOne" || ch.bot_app_id !== botRef) return false;
              const members = ms().chatMembers.findBy("chat_id", ch.chat_id);
              return members.length === 1 && members[0]?.user_oid === memberUsers[0]!.oid;
            })
        : undefined;

    if (!chat) {
      const now = new Date().toISOString();
      const chatId = generateChatId(
        chatType,
        memberUsers.map((u) => u.oid),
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
        last_updated_at: now,
      });

      for (const user of memberUsers) {
        ms().chatMembers.insert({
          member_id: randomUUID(),
          chat_id: chatId,
          user_oid: user.oid,
          display_name: user.name,
          email: user.email,
          roles: ["owner"],
        });
      }
    }

    let activityId: string | undefined;
    if (body.activity && typeof body.activity === "object") {
      const activity = body.activity as Record<string, unknown>;
      const parsed = activityBodyPayload(activity);
      const author = resolveBotAuthorFromContext(c, ms(), activity);
      const now = new Date().toISOString();
      activityId = generateMessageId();
      const msg = ms().teamsMessages.insert({
        message_id: activityId,
        scope_type: "chat",
        chat_id: chat.chat_id,
        reply_to_id: null,
        message_type: "message",
        subject: null,
        body: { contentType: parsed.contentType, content: parsed.content },
        from_bot_id: author.botId,
        from_display_name: author.displayName,
        attachments: parsed.attachments,
        mentions: [],
        reactions: [],
        deleted: false,
        last_modified_at: null,
        last_edited_at: null,
        etag: `"${activityId}"`,
      });
      ms().chats.update(chat.id, { last_updated_at: now });
      dispatchGraphChangeNotifications(store, msg, "created");
    }

    return c.json({ id: chat.chat_id, ...(activityId ? { activityId } : {}), serviceUrl: baseUrl }, 201);
  });

  const handleSendActivity = async (c: Context) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const { baseId, rootMessageId } = parseConversationRef(c.req.param("conversationId") ?? "");
    const paramActivityId = c.req.param("activityId");
    const body = await readJsonObject(c);
    if (!body) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");

    const channel = ms().channels.findOneBy("channel_id", baseId);
    const chat = !channel ? ms().chats.findOneBy("chat_id", baseId) : undefined;
    if (!channel && !chat) {
      return graphError(c, 404, "NotFound", `Conversation '${baseId}' not found.`);
    }

    if (body.type === "typing") {
      return c.json({ id: generateMessageId() });
    }

    const parsed = activityBodyPayload(body);
    const author = resolveBotAuthorFromContext(c, ms(), body);
    const replyToId =
      rootMessageId ??
      paramActivityId ??
      (typeof body.replyToId === "string" && body.replyToId ? body.replyToId : null);

    const now = new Date().toISOString();
    const messageId = generateMessageId();
    const msg = ms().teamsMessages.insert({
      message_id: messageId,
      scope_type: channel ? "channel" : "chat",
      team_id: channel?.team_id,
      channel_id: channel?.channel_id,
      chat_id: chat?.chat_id,
      reply_to_id: replyToId,
      message_type: "message",
      subject: null,
      body: { contentType: parsed.contentType, content: parsed.content },
      from_bot_id: author.botId,
      from_display_name: author.displayName,
      attachments: parsed.attachments,
      mentions: Array.isArray(body.entities)
        ? (body.entities.filter(
            (e) => e && typeof e === "object" && (e as Record<string, unknown>).type === "mention",
          ) as Array<Record<string, unknown>>)
        : [],
      reactions: [],
      deleted: false,
      last_modified_at: null,
      last_edited_at: null,
      etag: `"${messageId}"`,
    });

    if (chat) {
      ms().chats.update(chat.id, { last_updated_at: now });
    }
    dispatchGraphChangeNotifications(store, msg, "created");
    return c.json({ id: messageId }, 200);
  };

  app.post("/v3/conversations/:conversationId/activities", handleSendActivity);
  app.post("/v3/conversations/:conversationId/activities/:activityId", handleSendActivity);

  app.put("/v3/conversations/:conversationId/activities/:activityId", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const { baseId } = parseConversationRef(c.req.param("conversationId"));
    const activityId = c.req.param("activityId");
    const msg = ms()
      .teamsMessages.all()
      .find((m) => m.message_id === activityId && (m.channel_id === baseId || m.chat_id === baseId));
    if (!msg) return graphError(c, 404, "NotFound", `Activity '${activityId}' not found.`);

    const body = await readJsonObject(c);
    if (!body) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
    const hasText = typeof body.text === "string";
    const parsed = activityBodyPayload(body);
    const now = new Date().toISOString();
    const updated = ms().teamsMessages.update(msg.id, {
      ...(hasText ? { body: { contentType: parsed.contentType, content: body.text as string } } : {}),
      attachments: Array.isArray(body.attachments) ? parsed.attachments : msg.attachments,
      last_modified_at: now,
      last_edited_at: now,
      etag: `"${generateMessageId()}"`,
    })!;
    dispatchGraphChangeNotifications(store, updated, "updated");
    return c.json({ id: activityId });
  });

  app.delete("/v3/conversations/:conversationId/activities/:activityId", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const { baseId } = parseConversationRef(c.req.param("conversationId"));
    const activityId = c.req.param("activityId");
    const msg = ms()
      .teamsMessages.all()
      .find((m) => m.message_id === activityId && (m.channel_id === baseId || m.chat_id === baseId));
    if (!msg) return graphError(c, 404, "NotFound", `Activity '${activityId}' not found.`);

    const now = new Date().toISOString();
    const updated = ms().teamsMessages.update(msg.id, {
      deleted: true,
      body: { contentType: "text", content: "" },
      last_modified_at: now,
      etag: `"${generateMessageId()}"`,
    })!;
    dispatchGraphChangeNotifications(store, updated, "deleted");
    return c.body(null, 200);
  });

  app.get("/v3/conversations/:conversationId/members", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const { baseId } = parseConversationRef(c.req.param("conversationId"));
    const members = getConversationMembers(ms(), baseId);
    if (!members) return graphError(c, 404, "NotFound", `Conversation '${baseId}' not found.`);
    return c.json(members);
  });

  app.get("/v3/conversations/:conversationId/pagedmembers", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const { baseId } = parseConversationRef(c.req.param("conversationId"));
    const members = getConversationMembers(ms(), baseId);
    if (!members) return graphError(c, 404, "NotFound", `Conversation '${baseId}' not found.`);
    return c.json({ members });
  });

  app.get("/v3/conversations/:conversationId/activities/:activityId/members", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const { baseId } = parseConversationRef(c.req.param("conversationId"));
    const members = getConversationMembers(ms(), baseId);
    if (!members) return graphError(c, 404, "NotFound", `Conversation '${baseId}' not found.`);
    return c.json(members);
  });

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

    const messageId = generateMessageId();
    const msg = ms().teamsMessages.insert({
      message_id: messageId,
      scope_type: "channel",
      team_id: webhook.team_id,
      channel_id: webhook.channel_id,
      reply_to_id: null,
      message_type: "message",
      subject,
      body: { contentType: "text", content: text },
      from_bot_id: `webhook:${webhook.webhook_id}`,
      from_display_name: webhook.name,
      attachments,
      mentions: [],
      reactions: [],
      deleted: false,
      last_modified_at: null,
      last_edited_at: null,
      etag: `"${messageId}"`,
    });

    dispatchGraphChangeNotifications(store, msg, "created");
    return c.text("1", 200);
  });

  app.post("/_microsoft/simulate/message", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const body = await readJsonObject(c);
    if (!body) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
    const text = typeof body.text === "string" ? body.text : "";
    const attachments = Array.isArray(body.attachments)
      ? (body.attachments.filter((a) => a && typeof a === "object") as Array<Record<string, unknown>>)
      : [];
    if (!text && attachments.length === 0) {
      return graphError(c, 400, "BadRequest", "text or attachments is required.");
    }

    const user =
      (typeof body.user === "string" ? resolveUserRef(ms(), body.user) : undefined) ?? resolveActingUser(c, store);
    if (!user) return graphError(c, 404, "NotFound", "User not found.");

    const bot = resolveBot(ms(), typeof body.bot === "string" ? body.bot : undefined);

    const resolved = resolveSimulatorConversation(ms(), body, user, bot);
    if ("error" in resolved) return graphError(c, 404, "NotFound", resolved.error);
    const { channel, chat } = resolved.conversation;

    const replyToId = typeof body.reply_to_id === "string" && body.reply_to_id ? body.reply_to_id : null;
    const mentionBot = body.mention_bot === true;
    const entities: Array<Record<string, unknown>> = [];
    const mentions: Array<Record<string, unknown>> = [];
    if (bot && (mentionBot || text.includes(`<at>${bot.name}</at>`))) {
      entities.push({
        type: "mention",
        text: `<at>${bot.name}</at>`,
        mentioned: {
          id: bot.bot_id,
          name: bot.name,
        },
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
    const messageId = generateMessageId();
    const msg = ms().teamsMessages.insert({
      message_id: messageId,
      scope_type: channel ? "channel" : "chat",
      team_id: channel?.team_id,
      channel_id: channel?.channel_id,
      chat_id: chat?.chat_id,
      reply_to_id: replyToId,
      message_type: "message",
      subject: null,
      body: { contentType: "text", content: text },
      from_user_oid: user.oid,
      from_display_name: user.name,
      attachments,
      mentions,
      reactions: [],
      deleted: false,
      last_modified_at: null,
      last_edited_at: null,
      etag: `"${messageId}"`,
    });

    if (chat) {
      ms().chats.update(chat.id, { last_updated_at: now });
    }

    dispatchGraphChangeNotifications(store, msg, "created");

    const conversationId = simulatorConversationId(resolved.conversation, replyToId);

    const activity = {
      type: "message",
      id: messageId,
      timestamp: now,
      serviceUrl: baseUrl,
      channelId: "msteams",
      from: {
        id: `29:${user.oid}`,
        name: user.name,
        aadObjectId: user.oid,
      },
      conversation: simulatorConversationView(resolved.conversation, user.tenant_id, replyToId),
      recipient: bot ? { id: bot.bot_id, name: bot.name } : { id: "28:emulate-bot", name: "Emulate Bot" },
      text,
      attachments,
      entities,
      ...(replyToId ? { replyToId } : {}),
      channelData: simulatorChannelData(resolved.conversation, user.tenant_id),
    };

    const delivery = bot ? await dispatchBotActivity(store, baseUrl, bot, activity) : null;

    return c.json({
      ok: true,
      message_id: messageId,
      conversation_id: conversationId,
      delivery,
    });
  });

  app.post("/_microsoft/simulate/invoke", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const body = await readJsonObject(c);
    if (!body) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
    const bot = resolveBot(ms(), typeof body.bot === "string" ? body.bot : undefined);
    if (!bot) return graphError(c, 404, "NotFound", "No bot configured.");

    const user =
      (typeof body.user === "string" ? resolveUserRef(ms(), body.user) : undefined) ?? resolveActingUser(c, store);
    if (!user) return graphError(c, 404, "NotFound", "User not found.");

    let message: MicrosoftTeamsMessage | undefined;
    if (typeof body.message_id === "string") {
      message = ms().teamsMessages.findOneBy("message_id", body.message_id);
      if (!message) return graphError(c, 404, "NotFound", `Message '${body.message_id}' not found.`);
    }

    const resolved = resolveSimulatorConversation(ms(), body, user, bot, message);
    if ("error" in resolved) return graphError(c, 404, "NotFound", resolved.error);
    const conversation = resolved.conversation;
    const rootMessageId = message ? (message.reply_to_id ?? message.message_id) : null;
    const conversationId = simulatorConversationId(conversation, rootMessageId);
    const now = new Date().toISOString();
    const activity = {
      type: "invoke",
      name: typeof body.name === "string" && body.name ? body.name : "adaptiveCard/action",
      id: generateMessageId(),
      timestamp: now,
      serviceUrl: baseUrl,
      channelId: "msteams",
      from: {
        id: `29:${user.oid}`,
        name: user.name,
        aadObjectId: user.oid,
      },
      conversation: simulatorConversationView(conversation, user.tenant_id, rootMessageId),
      recipient: {
        id: bot.bot_id,
        name: bot.name,
      },
      ...(message ? { replyToId: message.message_id } : {}),
      value: body.value && typeof body.value === "object" ? body.value : {},
      channelData: simulatorChannelData(conversation, user.tenant_id),
    };

    const delivery = await dispatchBotActivity(store, baseUrl, bot, activity);
    return c.json({ ok: true, conversation_id: conversationId, delivery });
  });

  app.post("/_microsoft/simulate/reaction", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const body = await readJsonObject(c);
    if (!body) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
    const messageId = typeof body.message_id === "string" ? body.message_id : "";
    const reactionType = typeof body.reaction_type === "string" ? body.reaction_type : "";
    const action = body.action === "remove" ? "remove" : "add";
    if (!messageId || !reactionType) {
      return graphError(c, 400, "BadRequest", "message_id and reaction_type are required.");
    }

    const msg = ms().teamsMessages.findOneBy("message_id", messageId);
    if (!msg) return graphError(c, 404, "NotFound", `Message '${messageId}' not found.`);

    const user =
      (typeof body.user === "string" ? resolveUserRef(ms(), body.user) : undefined) ?? resolveActingUser(c, store);
    if (!user) return graphError(c, 404, "NotFound", "User not found.");

    const now = new Date().toISOString();
    let nextReactions = [...msg.reactions];
    if (action === "add") {
      if (!nextReactions.some((r) => r.reaction_type === reactionType && r.user_oid === user.oid)) {
        nextReactions.push({ reaction_type: reactionType, user_oid: user.oid, created_at: now });
      }
    } else {
      nextReactions = nextReactions.filter((r) => !(r.reaction_type === reactionType && r.user_oid === user.oid));
    }

    const updated = ms().teamsMessages.update(msg.id, {
      reactions: nextReactions,
      last_modified_at: now,
      etag: `"${generateMessageId()}"`,
    })!;
    dispatchGraphChangeNotifications(store, updated, "updated");

    const bot = resolveBot(ms(), typeof body.bot === "string" ? body.bot : undefined);
    const resolved = resolveSimulatorConversation(ms(), body, user, bot, msg);
    if ("error" in resolved) return graphError(c, 404, "NotFound", resolved.error);
    const rootMessageId = msg.reply_to_id ?? msg.message_id;
    const reactionEntry = { type: reactionType };
    const activity = {
      type: "messageReaction",
      id: generateMessageId(),
      replyToId: msg.message_id,
      timestamp: now,
      serviceUrl: baseUrl,
      channelId: "msteams",
      from: {
        id: `29:${user.oid}`,
        name: user.name,
        aadObjectId: user.oid,
      },
      conversation: simulatorConversationView(resolved.conversation, user.tenant_id, rootMessageId),
      recipient: bot ? { id: bot.bot_id, name: bot.name } : { id: "28:emulate-bot", name: "Emulate Bot" },
      ...(action === "add" ? { reactionsAdded: [reactionEntry] } : { reactionsRemoved: [reactionEntry] }),
      channelData: simulatorChannelData(resolved.conversation, user.tenant_id),
    };

    const delivery = bot ? await dispatchBotActivity(store, baseUrl, bot, activity) : null;
    return c.json({ ok: true, message_id: msg.message_id, reactions: updated.reactions, delivery });
  });
}

export type { MicrosoftTeamsMessage };
