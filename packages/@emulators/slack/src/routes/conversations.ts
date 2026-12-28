import type { Context, RouteContext } from "@emulators/core";
import type { SlackChannel, SlackMessage, SlackUser } from "../entities.js";
import { dispatchSlackEvent, resolveSlackEventTeamId } from "../events.js";
import { isSlackConnectChannel } from "../connect.js";
import { getSlackStore } from "../store.js";
import { slackRequestToken } from "../tokens.js";
import {
  canReadSlackConversation,
  findSlackChannelMember,
  formatSlackMessage,
  formatSlackMessageForAuth,
  generateSlackId,
  generateTs,
  getSlackAuthUser,
  getSlackConversationOpenState,
  isSlackChannelMember,
  parseSlackBody,
  parseSlackPaginationCursor,
  parseSlackPaginationLimit,
  requireSlackScopes,
  setSlackConversationOpenState,
  slackConversationHistoryScope,
  slackConversationJoinScope,
  slackConversationReadScope,
  slackConversationWriteScope,
  slackError,
  slackMemberAliases,
  slackOk,
  slackTsMicros,
} from "../helpers.js";

export function conversationsRoutes(ctx: RouteContext): void {
  const { app, store, webhooks } = ctx;
  const ss = () => getSlackStore(store);
  const formatChannel = (channel: SlackChannel, viewer?: string, viewerName?: string) => {
    const shared = isSlackConnectChannel(store, channel);
    return { ...formatConversation(channel, viewer, viewerName), is_ext_shared: shared, is_shared: shared };
  };
  const getAuthSlackUser = (authUser: { login: string }) => getSlackAuthUser(store, authUser);
  const getAuthUserId = (authUser: { login: string }) => getAuthSlackUser(authUser)?.user_id ?? authUser.login;
  const memberAliases = slackMemberAliases;
  const getChannelMemberKey = findSlackChannelMember;
  const isChannelMember = isSlackChannelMember;
  const canReadConversation = canReadSlackConversation;
  const dispatchConversationEvent = async (
    c: Context,
    channel: SlackChannel,
    type: string,
    event: Record<string, unknown>,
  ) => {
    await dispatchSlackEvent(store, webhooks, resolveSlackEventTeamId(c, store, channel.team_id), { type, ...event });
  };
  const insertAndDispatchMessageEvent = async (
    c: Context,
    channel: SlackChannel,
    user: string,
    message: Pick<SlackMessage, "subtype" | "text"> &
      Partial<Pick<SlackMessage, "topic" | "purpose" | "old_name" | "name">>,
  ) => {
    const msg = ss().messages.insert({
      ts: generateTs(),
      channel_id: channel.channel_id,
      user,
      type: "message" as const,
      ...message,
      reply_count: 0,
      reply_users: [],
      reactions: [],
    });

    await dispatchSlackEvent(store, webhooks, resolveSlackEventTeamId(c, store, channel.team_id), {
      ...formatSlackMessage(msg),
      channel: channel.channel_id,
      event_ts: msg.ts,
    });
    return msg;
  };
  const dispatchMemberJoined = async (c: Context, channel: SlackChannel, user: string, inviter?: string) => {
    await dispatchConversationEvent(c, channel, "member_joined_channel", {
      user,
      channel: channel.channel_id,
      channel_type: channelTypeLetter(channel),
      team: channel.team_id,
      ...(inviter ? { inviter } : {}),
    });
  };
  const dispatchMemberLeft = async (c: Context, channel: SlackChannel, user: string) => {
    const eventTs = generateTs();
    await dispatchConversationEvent(c, channel, "member_left_channel", {
      user,
      channel: channel.channel_id,
      channel_type: channelTypeLetter(channel),
      team: channel.team_id,
      event_ts: eventTs,
    });
    for (const installation of ss().installations.findBy("team_id", channel.team_id)) {
      if (installation.bot_user_id !== user) continue;
      await dispatchSlackEvent(
        store,
        webhooks,
        channel.team_id,
        {
          type: channel.is_private ? "group_left" : "channel_left",
          channel: channel.channel_id,
          actor_id: getAuthUserId(c.get("authUser")!),
          event_ts: eventTs,
        },
        installation,
      );
    }
  };

  for (const [method, isPrivate] of [
    ["convertToPrivate", true],
    ["convertToPublic", false],
  ] as const) {
    app.post(`/api/admin.conversations.${method}`, async (c) => {
      const authUser = c.get("authUser");
      if (!authUser) return slackError(c, "not_authed");

      const token = await slackRequestToken(c);
      const tokenRecord = token ? ss().tokens.findOneBy("token", token) : undefined;
      const user = getAuthSlackUser(authUser);
      const isUserToken = tokenRecord ? tokenRecord.token_type === "user" : token?.startsWith("xoxp-");
      if (!isUserToken || user?.is_bot) return slackError(c, "not_allowed_token_type");

      const scopeError = requireSlackScopes(c, store, ["admin.conversations:write"]);
      if (scopeError) return scopeError;
      if (!user?.is_admin || user.deleted) {
        return c.json({
          ok: false,
          error: "missing_scope",
          needed: "admin.conversations:write",
          provided: (c.get("authScopes") ?? authUser.scopes ?? []).join(","),
        });
      }

      const body = await parseSlackBody(c);
      const channelId = typeof body.channel_id === "string" ? body.channel_id : "";
      const channel = ss().channels.findOneBy("channel_id", channelId);
      if (!channel) return slackError(c, "channel_not_found");
      if (
        isDirectConversation(channel) ||
        channel.is_private === isPrivate ||
        (isPrivate && isGeneralChannel(channel))
      ) {
        return slackError(c, isPrivate ? "channel_type_not_supported" : "not_supported");
      }

      const updated = ss().channels.update(channel.id, { is_private: isPrivate, is_channel: !isPrivate })!;
      for (const file of ss().files.all()) {
        if (!file.channels.includes(channelId) && !file.groups.includes(channelId)) continue;
        const channels = file.channels.filter((id) => id !== channelId);
        const groups = file.groups.filter((id) => id !== channelId);
        (isPrivate ? groups : channels).push(channelId);
        const shares = { ...file.shares };
        const source = isPrivate ? "public" : "private";
        const target = isPrivate ? "private" : "public";
        const channelShares = shares[source]?.[channelId];
        if (channelShares) {
          shares[source] = { ...shares[source] };
          delete shares[source]![channelId];
          if (Object.keys(shares[source]!).length === 0) delete shares[source];
          shares[target] = { ...shares[target], [channelId]: channelShares };
        }
        ss().files.update(file.id, { channels, groups, shares, is_public: channels.length > 0 });
      }
      await insertAndDispatchMessageEvent(c, updated, user.user_id, {
        subtype: isPrivate ? "channel_convert_to_private" : "channel_convert_to_public",
        text: isPrivate
          ? "made this channel *private*. Now, it can only be viewed or joined by invitation."
          : "made this channel *public*. Any member in this workspace can see and join it.",
      });
      return slackOk(c, {});
    });
  }

  // conversations.list
  app.post("/api/conversations.list", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const excludeArchived = isTruthySlackBoolean(body.exclude_archived);
    const types = parseConversationTypes(body.types);
    const scopeError = requireSlackScopes(c, store, readScopesForConversationTypes(types));
    if (scopeError) return scopeError;

    const limit = parseSlackPaginationLimit(body.limit, 100, 1000);
    const parsedCursor = parseSlackPaginationCursor(body.cursor);
    if (!parsedCursor.ok) return slackError(c, parsedCursor.error);
    const { cursor } = parsedCursor;

    const authSlackUser = getAuthSlackUser(authUser);
    const authUserId = getAuthUserId(authUser);

    const allChannels = ss()
      .channels.all()
      .filter((ch) => matchesConversationTypes(ch, types))
      .filter((ch) => canReadConversation(ch, authSlackUser, authUserId))
      .filter((ch) => !excludeArchived || !ch.is_archived);

    const startIndex = cursor ? allChannels.findIndex((ch) => ch.channel_id === cursor) : 0;
    if (startIndex < 0) return slackError(c, "invalid_cursor");

    const page = allChannels.slice(startIndex, startIndex + limit);
    const nextCursor = startIndex + limit < allChannels.length ? allChannels[startIndex + limit].channel_id : "";

    return slackOk(c, {
      channels: page.map((ch) => formatChannel(ch, authUserId, authSlackUser?.name)),
      response_metadata: { next_cursor: nextCursor },
    });
  });

  app.post("/api/users.conversations", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const limit = Math.min(Math.max(Math.trunc(Number(body.limit)) || 100, 1), 999);
    const cursor = typeof body.cursor === "string" ? body.cursor : "";
    const excludeArchived = isTruthySlackBoolean(body.exclude_archived);
    const types = parseConversationTypes(body.types);
    if ([...types].some((type) => !SLACK_CONVERSATION_TYPES.has(type))) return slackError(c, "invalid_types");
    const scopeError = requireSlackScopes(c, store, readScopesForConversationTypes(types));
    if (scopeError) return scopeError;
    const authSlackUser = getAuthSlackUser(authUser);
    const authUserId = getAuthUserId(authUser);

    const requestedUser = typeof body.user === "string" ? body.user : "";
    const targetUser = requestedUser
      ? (ss().users.findOneBy("user_id", requestedUser) ?? ss().users.findOneBy("name", requestedUser))
      : authSlackUser;
    if (requestedUser && !targetUser) return slackError(c, "user_not_found");
    const targetUserId = targetUser?.user_id ?? authUserId;

    const conversations = ss()
      .channels.all()
      .filter((ch) => matchesConversationTypes(ch, types))
      .filter((ch) => isChannelMember(ch, targetUser, targetUserId))
      .filter((ch) => canReadConversation(ch, authSlackUser, authUserId))
      .filter((ch) => !excludeArchived || !ch.is_archived);

    const startIndex = cursor ? conversations.findIndex((ch) => ch.channel_id === cursor) : 0;
    if (startIndex < 0) return slackError(c, "invalid_cursor");

    const page = conversations.slice(startIndex, startIndex + limit);
    const nextCursor = startIndex + limit < conversations.length ? conversations[startIndex + limit].channel_id : "";

    return slackOk(c, {
      channels: page.map((ch) => {
        const {
          is_member: _isMember,
          num_members: _numMembers,
          ...channel
        } = formatChannel(ch, authUserId, authSlackUser?.name);
        return channel;
      }),
      response_metadata: { next_cursor: nextCursor },
    });
  });

  // conversations.info
  app.post("/api/conversations.info", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const channel = typeof body.channel === "string" ? body.channel : "";

    const ch = ss().channels.findOneBy("channel_id", channel);
    if (!ch) return slackError(c, "channel_not_found");
    const scopeError = requireSlackScopes(c, store, [slackConversationReadScope(ch)]);
    if (scopeError) return scopeError;
    const authSlackUser = getAuthSlackUser(authUser);
    const authUserId = getAuthUserId(authUser);
    if (!canReadConversation(ch, authSlackUser, authUserId)) return slackError(c, "not_in_channel");

    return slackOk(c, { channel: formatChannel(ch, authUserId, authSlackUser?.name) });
  });

  // conversations.create
  app.post("/api/conversations.create", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const name = normalizeChannelName(typeof body.name === "string" ? body.name : "");
    const isPrivate = body.is_private === true || body.is_private === "true";
    const scopeError = requireSlackScopes(c, store, [
      isPrivate ? "groups:write" : ["channels:manage", "channels:write"],
    ]);
    if (scopeError) return scopeError;

    if (!name) return slackError(c, "invalid_name_specials");
    const nameError = validateChannelName(name);
    if (nameError) return slackError(c, nameError);

    const existing = findNamedChannel(ss().channels.all(), name);
    if (existing) return slackError(c, "name_taken");

    const team = ss().teams.all()[0];
    const channelId = generateSlackId("C");
    const now = Math.floor(Date.now() / 1000);
    const authSlackUser = getAuthSlackUser(authUser);
    const authUserId = getAuthUserId(authUser);

    const ch = ss().channels.insert({
      channel_id: channelId,
      team_id: team?.team_id ?? "T000000001",
      name,
      is_channel: !isPrivate,
      is_private: isPrivate,
      is_archived: false,
      topic: { value: "", creator: "", last_set: 0 },
      purpose: { value: "", creator: authUserId, last_set: now },
      members: [authUserId],
      creator: authUserId,
      num_members: 1,
    });

    return slackOk(c, { channel: formatChannel(ch, authUserId, authSlackUser?.name) });
  });

  // conversations.archive
  app.post("/api/conversations.archive", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const channel = typeof body.channel === "string" ? body.channel : "";
    if (!channel) return slackError(c, "channel_not_found");

    const ch = ss().channels.findOneBy("channel_id", channel);
    if (!ch) return slackError(c, "channel_not_found");
    const scopeError = requireSlackScopes(c, store, [slackConversationWriteScope(ch)]);
    if (scopeError) return scopeError;
    if (isDirectConversation(ch)) return slackError(c, "method_not_supported_for_channel_type");
    if (isGeneralChannel(ch)) return slackError(c, "cant_archive_general");
    if (ch.is_archived) return slackError(c, "already_archived");

    const authSlackUser = getAuthSlackUser(authUser);
    const authUserId = getAuthUserId(authUser);
    if (!isChannelMember(ch, authSlackUser, authUserId)) return slackError(c, "not_in_channel");

    const updated = ss().channels.update(ch.id, { is_archived: true })!;
    await dispatchConversationEvent(c, updated, lifecycleEventType(updated, "archive"), {
      channel: updated.channel_id,
      user: authUserId,
    });
    await insertAndDispatchMessageEvent(c, updated, authUserId, {
      subtype: lifecycleEventType(updated, "archive"),
      text: `<@${authUserId}> archived the ${conversationNoun(updated)}`,
    });

    return slackOk(c, {});
  });

  // conversations.unarchive
  app.post("/api/conversations.unarchive", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const channel = typeof body.channel === "string" ? body.channel : "";
    if (!channel) return slackError(c, "channel_not_found");

    const ch = ss().channels.findOneBy("channel_id", channel);
    if (!ch) return slackError(c, "channel_not_found");
    const scopeError = requireSlackScopes(c, store, [slackConversationWriteScope(ch)]);
    if (scopeError) return scopeError;
    if (isDirectConversation(ch)) return slackError(c, "method_not_supported_for_channel_type");
    if (!ch.is_archived) return slackError(c, "not_archived");

    const authSlackUser = getAuthSlackUser(authUser);
    const authUserId = getAuthUserId(authUser);
    const isMember = isChannelMember(ch, authSlackUser, authUserId);
    if (ch.is_private && !isMember) return slackError(c, "not_in_channel");

    const members = isMember ? ch.members : [...ch.members, authUserId];
    const updated = ss().channels.update(ch.id, {
      is_archived: false,
      members,
      num_members: members.length,
    })!;

    await dispatchConversationEvent(c, updated, lifecycleEventType(updated, "unarchive"), {
      channel: updated.channel_id,
      user: authUserId,
    });
    await insertAndDispatchMessageEvent(c, updated, authUserId, {
      subtype: lifecycleEventType(updated, "unarchive"),
      text: `<@${authUserId}> unarchived the ${conversationNoun(updated)}`,
    });

    return slackOk(c, {});
  });

  // conversations.rename
  app.post("/api/conversations.rename", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const channel = typeof body.channel === "string" ? body.channel : "";
    const name = normalizeChannelName(typeof body.name === "string" ? body.name : "");
    if (!channel) return slackError(c, "channel_not_found");

    const nameError = validateChannelName(name);
    if (nameError) return slackError(c, nameError);

    const ch = ss().channels.findOneBy("channel_id", channel);
    if (!ch) return slackError(c, "channel_not_found");
    const scopeError = requireSlackScopes(c, store, [slackConversationWriteScope(ch)]);
    if (scopeError) return scopeError;
    if (isDirectConversation(ch)) return slackError(c, "method_not_supported_for_channel_type");
    if (ch.is_archived) return slackError(c, "is_archived");

    const authSlackUser = getAuthSlackUser(authUser);
    const authUserId = getAuthUserId(authUser);
    if (!isChannelMember(ch, authSlackUser, authUserId)) return slackError(c, "not_in_channel");
    if (ch.creator !== authUserId && ch.creator !== authUser.login && !authSlackUser?.is_admin) {
      return slackError(c, "not_authorized");
    }

    const existing = findNamedChannel(ss().channels.all(), name);
    if (existing && existing.id !== ch.id) return slackError(c, "name_taken");
    if (name === ch.name) return slackOk(c, { channel: formatChannel(ch, authUserId, authSlackUser?.name) });

    const oldName = ch.name;
    const updated = ss().channels.update(ch.id, { name })!;
    await dispatchConversationEvent(c, updated, lifecycleEventType(updated, "rename"), {
      channel: {
        id: updated.channel_id,
        name: updated.name,
        created: createdSeconds(updated),
      },
    });
    await insertAndDispatchMessageEvent(c, updated, authUserId, {
      subtype: lifecycleMessageSubtype(updated, "name"),
      text: `<@${authUserId}> renamed the ${conversationNoun(updated)} from "${oldName}" to "${updated.name}"`,
      old_name: oldName,
      name: updated.name,
    });

    return slackOk(c, { channel: formatChannel(updated, authUserId, authSlackUser?.name) });
  });

  // conversations.setTopic
  app.post("/api/conversations.setTopic", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const channel = typeof body.channel === "string" ? body.channel : "";
    const topic = typeof body.topic === "string" ? body.topic : undefined;
    if (!channel) return slackError(c, "channel_not_found");
    if (topic === undefined) return slackError(c, "invalid_arguments");
    if (topic.length > 250) return slackError(c, "too_long");

    const ch = ss().channels.findOneBy("channel_id", channel);
    if (!ch) return slackError(c, "channel_not_found");
    const scopeError = requireSlackScopes(c, store, [slackConversationWriteScope(ch)]);
    if (scopeError) return scopeError;
    if (isDirectConversation(ch)) return slackError(c, "method_not_supported_for_channel_type");
    if (ch.is_archived) return slackError(c, "is_archived");

    const authSlackUser = getAuthSlackUser(authUser);
    const authUserId = getAuthUserId(authUser);
    if (!isChannelMember(ch, authSlackUser, authUserId)) return slackError(c, "not_in_channel");

    const now = Math.floor(Date.now() / 1000);
    const updated = ss().channels.update(ch.id, {
      topic: { value: topic, creator: authUserId, last_set: now },
    })!;

    await insertAndDispatchMessageEvent(c, updated, authUserId, {
      subtype: lifecycleMessageSubtype(updated, "topic"),
      text: `<@${authUserId}> set the ${conversationNoun(updated)} topic: ${topic}`,
      topic,
    });

    return slackOk(c, { channel: formatChannel(updated, authUserId, authSlackUser?.name) });
  });

  // conversations.setPurpose
  app.post("/api/conversations.setPurpose", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const channel = typeof body.channel === "string" ? body.channel : "";
    const purpose = typeof body.purpose === "string" ? body.purpose : undefined;
    if (!channel) return slackError(c, "channel_not_found");
    if (purpose === undefined) return slackError(c, "invalid_arguments");
    if (purpose.length > 250) return slackError(c, "too_long");

    const ch = ss().channels.findOneBy("channel_id", channel);
    if (!ch) return slackError(c, "channel_not_found");
    const scopeError = requireSlackScopes(c, store, [slackConversationWriteScope(ch)]);
    if (scopeError) return scopeError;
    if (isDirectConversation(ch)) return slackError(c, "method_not_supported_for_channel_type");
    if (ch.is_archived) return slackError(c, "is_archived");

    const authSlackUser = getAuthSlackUser(authUser);
    const authUserId = getAuthUserId(authUser);
    if (!isChannelMember(ch, authSlackUser, authUserId)) return slackError(c, "not_in_channel");

    const now = Math.floor(Date.now() / 1000);
    const updated = ss().channels.update(ch.id, {
      purpose: { value: purpose, creator: authUserId, last_set: now },
    })!;

    await insertAndDispatchMessageEvent(c, updated, authUserId, {
      subtype: lifecycleMessageSubtype(updated, "purpose"),
      text: `<@${authUserId}> set the ${conversationNoun(updated)} purpose: ${purpose}`,
      purpose,
    });

    return slackOk(c, { purpose, channel: formatChannel(updated, authUserId, authSlackUser?.name) });
  });

  // conversations.history
  app.post("/api/conversations.history", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const channel = typeof body.channel === "string" ? body.channel : "";

    if (!channel) return slackError(c, "channel_not_found");

    const ch = ss().channels.findOneBy("channel_id", channel);
    if (!ch) return slackError(c, "channel_not_found");
    const scopeError = requireSlackScopes(c, store, [slackConversationHistoryScope(ch)]);
    if (scopeError) return scopeError;
    const authSlackUser = getAuthSlackUser(authUser);
    const authUserId = getAuthUserId(authUser);
    if (!canReadConversation(ch, authSlackUser, authUserId)) return slackError(c, "not_in_channel");

    const range = parseSlackTimeRange(body);
    if (!range.ok) return slackError(c, range.error);

    const limit = parseSlackPaginationLimit(body.limit, 100, 1000);
    const parsedCursor = parseSlackPaginationCursor(body.cursor);
    if (!parsedCursor.ok) return slackError(c, parsedCursor.error);
    const { cursor } = parsedCursor;

    // Get top-level messages (no thread_ts or thread_ts === ts)
    const allMessages = ss()
      .messages.findBy("channel_id", channel)
      .filter((m) => !m.thread_ts || m.thread_ts === m.ts)
      .filter((m) => range.contains(m.ts))
      .sort((a, b) => (b.ts > a.ts ? 1 : -1));

    const startIndex = cursor ? allMessages.findIndex((m) => m.ts === cursor) : 0;
    if (startIndex < 0) return slackError(c, "invalid_cursor");

    const page = allMessages.slice(startIndex, startIndex + limit);
    const hasMore = startIndex + limit < allMessages.length;
    const nextCursor = hasMore ? allMessages[startIndex + limit].ts : "";

    return slackOk(c, {
      messages: page.map((message) => formatSlackMessageForAuth(store, message, authUser)),
      has_more: hasMore,
      pin_count: ss().pins.findBy("channel_id", channel).length,
      channel_actions_ts: null,
      channel_actions_count: 0,
      response_metadata: { next_cursor: nextCursor },
    });
  });

  // conversations.replies
  app.post("/api/conversations.replies", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const channel = typeof body.channel === "string" ? body.channel : "";
    const ts = typeof body.ts === "string" ? body.ts : "";

    if (!channel || !ts) return slackError(c, "channel_not_found");
    const ch = ss().channels.findOneBy("channel_id", channel);
    if (!ch) return slackError(c, "channel_not_found");
    const scopeError = requireSlackScopes(c, store, [slackConversationHistoryScope(ch)]);
    if (scopeError) return scopeError;
    const authSlackUser = getAuthSlackUser(authUser);
    const authUserId = getAuthUserId(authUser);
    if (!canReadConversation(ch, authSlackUser, authUserId)) return slackError(c, "not_in_channel");

    const range = parseSlackTimeRange(body);
    if (!range.ok) return slackError(c, range.error);

    const requestedLimit = typeof body.limit === "string" && body.limit.trim() !== "" ? Number(body.limit) : body.limit;
    const limit =
      typeof requestedLimit === "number" && Number.isFinite(requestedLimit)
        ? Math.min(Math.max(Math.trunc(requestedLimit), 1), 1000)
        : 1000;
    if (body.cursor === null || (body.cursor !== undefined && typeof body.cursor !== "string"))
      return slackError(c, "invalid_cursor");
    const cursor = typeof body.cursor === "string" ? body.cursor : "";

    const threadMessages = ss().messages.findBy("channel_id", channel);
    const parent = threadMessages.find((m) => m.ts === ts);
    const replies = threadMessages
      .filter((m) => m.ts !== ts && m.thread_ts === ts && range.contains(m.ts))
      .sort((a, b) => (a.ts > b.ts ? 1 : -1));

    // Slack starts at the newest replies when `oldest` is unset and pages toward older replies, and starts at the
    // oldest reply after `oldest` when it is set and pages toward newer ones. A page keeps chronological order, and
    // the cursor names the reply at its edge: the oldest one returned when paging back, the next one when paging on.
    let start = 0;
    let end = replies.length;
    if (range.hasOldest) {
      if (cursor) {
        start = replies.findIndex((m) => m.ts === cursor);
        if (start < 0) return slackError(c, "invalid_cursor");
      }
      end = Math.min(start + limit, replies.length);
    } else {
      if (cursor) {
        end = replies.findIndex((m) => m.ts === cursor);
        if (end < 0) return slackError(c, "invalid_cursor");
      }
      start = Math.max(end - limit, 0);
    }
    const page = replies.slice(start, end);
    let nextCursor = "";
    if (range.hasOldest) nextCursor = replies[end]?.ts ?? "";
    else if (start > 0) nextCursor = replies[start].ts;

    return slackOk(c, {
      messages: [...(parent ? [parent] : []), ...page].map((message) =>
        formatSlackMessageForAuth(store, message, authUser),
      ),
      has_more: nextCursor !== "",
      response_metadata: { next_cursor: nextCursor },
    });
  });

  // conversations.join
  app.post("/api/conversations.join", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const channel = typeof body.channel === "string" ? body.channel : "";

    const ch = ss().channels.findOneBy("channel_id", channel);
    if (!ch) return slackError(c, "channel_not_found");
    const scopeError = requireSlackScopes(c, store, [slackConversationJoinScope(ch)]);
    if (scopeError) return scopeError;
    if (ch.is_archived) return slackError(c, "is_archived");
    if (ch.is_im || ch.is_mpim) return slackError(c, "method_not_supported_for_channel_type");

    const authUserId = getAuthUserId(authUser);
    const authSlackUser = getAuthSlackUser(authUser);
    if (ch.is_private && !isChannelMember(ch, authSlackUser, authUserId)) {
      return slackError(c, "not_in_channel");
    }

    const memberKey = getChannelMemberKey(ch, authSlackUser, authUserId);
    if (!memberKey) {
      const updated = ss().channels.update(ch.id, {
        members: [...ch.members, authUserId],
        num_members: ch.num_members + 1,
      })!;
      await dispatchMemberJoined(c, updated, authUserId);
    }

    const updated = ss().channels.findOneBy("channel_id", channel)!;
    return slackOk(c, { channel: formatChannel(updated, authUserId, authSlackUser?.name) });
  });

  // conversations.leave
  app.post("/api/conversations.leave", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const channel = typeof body.channel === "string" ? body.channel : "";

    const ch = ss().channels.findOneBy("channel_id", channel);
    if (!ch) return slackError(c, "channel_not_found");
    const scopeError = requireSlackScopes(c, store, [slackConversationWriteScope(ch)]);
    if (scopeError) return scopeError;
    if (ch.is_im) return slackError(c, "method_not_supported_for_channel_type");
    if (isGeneralChannel(ch)) return slackError(c, "cant_leave_general");

    const authUserId = getAuthUserId(authUser);
    const authSlackUser = getAuthSlackUser(authUser);
    const memberKey = getChannelMemberKey(ch, authSlackUser, authUserId);
    if (!memberKey) return c.json({ ok: false, not_in_channel: true });

    const aliases = memberAliases(authSlackUser, authUserId);
    const updatedMembers = ch.members.filter((m) => !aliases.has(m));
    if (updatedMembers.length === 0) return slackError(c, "last_member");

    const updated = ss().channels.update(ch.id, {
      members: updatedMembers,
      is_ext_shared: isSlackConnectChannel(store, ch),
      num_members: updatedMembers.length,
    })!;
    await dispatchMemberLeft(c, updated, authUserId);

    return slackOk(c, {});
  });

  // conversations.invite
  app.post("/api/conversations.invite", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const channel = typeof body.channel === "string" ? body.channel : "";
    const users = parseUserList(body.users);
    if (!channel) return slackError(c, "channel_not_found");
    if (users.length === 0) return slackError(c, "user_not_found");
    if (users.length > 100) return slackError(c, "too_many_users");

    const ch = ss().channels.findOneBy("channel_id", channel);
    if (!ch) return slackError(c, "channel_not_found");
    const scopeError = requireSlackScopes(c, store, [slackConversationWriteScope(ch)]);
    if (scopeError) return scopeError;
    if (ch.is_archived) return slackError(c, "is_archived");
    if (ch.is_im) return slackError(c, "method_not_supported_for_channel_type");

    const authUserId = getAuthUserId(authUser);
    const authSlackUser = getAuthSlackUser(authUser);
    if (!isChannelMember(ch, authSlackUser, authUserId)) return slackError(c, "not_in_channel");

    const errors: Array<{ user: string; ok: false; error: string }> = [];
    const validUsers: string[] = [];
    for (const userId of users) {
      const user = ss().users.findOneBy("user_id", userId);
      if (!user || user.deleted) {
        errors.push({ user: userId, ok: false, error: "user_not_found" });
      } else if (userId === authUserId) {
        errors.push({ user: userId, ok: false, error: "cant_invite_self" });
      } else if (isChannelMember(ch, user, userId)) {
        errors.push({ user: userId, ok: false, error: "already_in_channel" });
      } else {
        validUsers.push(userId);
      }
    }

    if (errors.length > 0) {
      return c.json({ ok: false, error: errors[0].error, errors });
    }

    const updatedMembers = [...ch.members, ...validUsers];
    const updated = ss().channels.update(ch.id, {
      members: updatedMembers,
      is_ext_shared: isSlackConnectChannel(store, ch),
      num_members: updatedMembers.length,
    })!;

    for (const user of validUsers) {
      await dispatchMemberJoined(c, updated, user, authUserId);
    }

    return slackOk(c, { channel: formatChannel(updated, authUserId, authSlackUser?.name) });
  });

  // conversations.kick
  app.post("/api/conversations.kick", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const channel = typeof body.channel === "string" ? body.channel : "";
    const user = typeof body.user === "string" ? body.user : "";
    if (!channel) return slackError(c, "channel_not_found");
    if (!user) return slackError(c, "user_not_found");

    const ch = ss().channels.findOneBy("channel_id", channel);
    if (!ch) return slackError(c, "channel_not_found");
    const scopeError = requireSlackScopes(c, store, [slackConversationWriteScope(ch)]);
    if (scopeError) return scopeError;
    if (ch.is_archived) return slackError(c, "is_archived");
    if (isGeneralChannel(ch)) return slackError(c, "cant_kick_from_general");
    if (ch.is_im) return slackError(c, "method_not_supported_for_channel_type");

    const authUserId = getAuthUserId(authUser);
    const authSlackUser = getAuthSlackUser(authUser);
    if (!isChannelMember(ch, authSlackUser, authUserId)) return slackError(c, "not_in_channel");
    if (user === authUserId) return slackError(c, "cant_kick_self");
    const targetUser = ss().users.findOneBy("user_id", user);
    if (!targetUser) return slackError(c, "user_not_found");
    const targetMemberKey = getChannelMemberKey(ch, targetUser, user);
    if (!targetMemberKey) return slackError(c, "user_not_in_channel");

    const targetAliases = memberAliases(targetUser, user);
    const updatedMembers = ch.members.filter((member) => !targetAliases.has(member));
    const updated = ss().channels.update(ch.id, {
      members: updatedMembers,
      is_ext_shared: isSlackConnectChannel(store, ch),
      num_members: updatedMembers.length,
    })!;
    await dispatchMemberLeft(c, updated, user);

    return slackOk(c, { errors: {} });
  });

  // conversations.open
  app.post("/api/conversations.open", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const channel = typeof body.channel === "string" ? body.channel : "";
    const users = parseUserList(body.users);
    const returnIm = isTruthySlackBoolean(body.return_im);
    const preventCreation = isTruthySlackBoolean(body.prevent_creation);
    const authUserId = getAuthUserId(authUser);
    const authSlackUser = getAuthSlackUser(authUser);

    if (channel) {
      const existing = ss().channels.findOneBy("channel_id", channel);
      if (!existing || (!existing.is_im && !existing.is_mpim)) return slackError(c, "channel_not_found");
      const scopeError = requireSlackScopes(c, store, [slackConversationWriteScope(existing)]);
      if (scopeError) return scopeError;
      if (!isChannelMember(existing, authSlackUser, authUserId)) return slackError(c, "not_in_channel");
      const alreadyOpen = getSlackConversationOpenState(existing, authUserId);
      const updated = alreadyOpen
        ? existing
        : ss().channels.update(existing.id, setSlackConversationOpenState(existing, authUserId, true))!;
      if (!alreadyOpen)
        await dispatchConversationEvent(c, updated, openEventType(updated), { channel: updated.channel_id });
      return slackOk(c, {
        ...(alreadyOpen ? { no_op: true, already_open: true } : {}),
        channel: returnIm ? formatChannel(updated, authUserId, authSlackUser?.name) : { id: updated.channel_id },
      });
    }

    if (users.length === 0) return slackError(c, "users_list_not_supplied");
    if (users.length > 8) return slackError(c, "too_many_users");

    const targetUsers: SlackUser[] = [];
    for (const userId of users) {
      if (userId === authUserId) continue;
      const user = ss().users.findOneBy("user_id", userId);
      if (!user || user.deleted) return slackError(c, "user_not_found");
      targetUsers.push(user);
    }
    if (targetUsers.length === 0) return slackError(c, "users_list_not_supplied");

    const memberIds = [...new Set([authUserId, ...targetUsers.map((user) => user.user_id)])];
    const isMpim = memberIds.length > 2;
    const scopeError = requireSlackScopes(c, store, [isMpim ? "mpim:write" : "im:write"]);
    if (scopeError) return scopeError;
    const existing = findConversationByMembers(ss().channels.all(), memberIds, isMpim);
    if (existing) {
      const alreadyOpen = getSlackConversationOpenState(existing, authUserId);
      const updated = alreadyOpen
        ? existing
        : ss().channels.update(existing.id, setSlackConversationOpenState(existing, authUserId, true))!;
      if (!alreadyOpen)
        await dispatchConversationEvent(c, updated, openEventType(updated), { channel: updated.channel_id });
      return slackOk(c, {
        ...(alreadyOpen ? { no_op: true, already_open: true } : {}),
        channel: returnIm ? formatChannel(updated, authUserId, authSlackUser?.name) : { id: updated.channel_id },
      });
    }
    if (preventCreation) return slackError(c, "channel_not_found");

    const team = ss().teams.all()[0];
    const now = Math.floor(Date.now() / 1000);
    const created = ss().channels.insert({
      channel_id: generateSlackId(isMpim ? "G" : "D"),
      team_id: team?.team_id ?? "T000000001",
      name: isMpim
        ? `mpdm-${targetUsers.map((user) => user.name).join("-")}`
        : (targetUsers[0]?.name ?? "direct-message"),
      is_channel: false,
      is_private: true,
      is_im: !isMpim,
      is_mpim: isMpim,
      is_open_by_user: { [authUserId]: true },
      user: isMpim ? undefined : targetUsers[0]?.user_id,
      is_archived: false,
      topic: { value: "", creator: authUserId, last_set: now },
      purpose: { value: "", creator: authUserId, last_set: now },
      members: memberIds,
      creator: authUserId,
      num_members: memberIds.length,
      last_read: {},
    });

    await dispatchConversationEvent(c, created, created.is_im ? "im_created" : "group_joined", {
      channel: formatChannel(created, authUserId, authSlackUser?.name),
    });
    await dispatchConversationEvent(c, created, openEventType(created), { channel: created.channel_id });

    return slackOk(c, {
      channel: returnIm ? formatChannel(created, authUserId, authSlackUser?.name) : { id: created.channel_id },
    });
  });

  // conversations.close
  app.post("/api/conversations.close", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const channel = typeof body.channel === "string" ? body.channel : "";
    if (!channel) return slackError(c, "channel_not_found");

    const ch = ss().channels.findOneBy("channel_id", channel);
    if (!ch || (!ch.is_im && !ch.is_mpim)) return slackError(c, "channel_not_found");
    const scopeError = requireSlackScopes(c, store, [slackConversationWriteScope(ch)]);
    if (scopeError) return scopeError;
    const authUserId = getAuthUserId(authUser);
    const authSlackUser = getAuthSlackUser(authUser);
    if (!isChannelMember(ch, authSlackUser, authUserId)) return slackError(c, "not_in_channel");
    if (!getSlackConversationOpenState(ch, authUserId)) {
      return slackOk(c, { no_op: true, already_closed: true });
    }

    const updated = ss().channels.update(ch.id, setSlackConversationOpenState(ch, authUserId, false))!;
    await dispatchConversationEvent(c, updated, closeEventType(updated), { channel: updated.channel_id });
    return slackOk(c, {});
  });

  // conversations.mark
  app.post("/api/conversations.mark", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const channel = typeof body.channel === "string" ? body.channel : "";
    const ts = typeof body.ts === "string" ? body.ts : "";
    if (!channel) return slackError(c, "channel_not_found");
    if (!ts) return slackError(c, "invalid_ts");

    const ch = ss().channels.findOneBy("channel_id", channel);
    if (!ch) return slackError(c, "channel_not_found");
    const scopeError = requireSlackScopes(c, store, [slackConversationWriteScope(ch)]);
    if (scopeError) return scopeError;

    const authUserId = getAuthUserId(authUser);
    const authSlackUser = getAuthSlackUser(authUser);
    if (!isChannelMember(ch, authSlackUser, authUserId)) return slackError(c, "not_in_channel");

    ss().channels.update(ch.id, {
      last_read: { ...(ch.last_read ?? {}), [authUserId]: ts },
    });
    await dispatchConversationEvent(c, ch, markEventType(ch), { channel: ch.channel_id, ts });

    return slackOk(c, {});
  });

  // conversations.members
  app.post("/api/conversations.members", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const channel = typeof body.channel === "string" ? body.channel : "";

    const ch = ss().channels.findOneBy("channel_id", channel);
    if (!ch) return slackError(c, "channel_not_found");
    const scopeError = requireSlackScopes(c, store, [slackConversationReadScope(ch)]);
    if (scopeError) return scopeError;
    const authSlackUser = getAuthSlackUser(authUser);
    const authUserId = getAuthUserId(authUser);
    if (!canReadConversation(ch, authSlackUser, authUserId)) return slackError(c, "not_in_channel");

    const limit = Math.min(Math.max(Math.trunc(Number(body.limit)) || 100, 1), 1000);
    if (body.cursor !== undefined && body.cursor !== null && typeof body.cursor !== "string")
      return slackError(c, "invalid_cursor");
    const cursor = typeof body.cursor === "string" ? body.cursor : "";
    let start = 0;
    if (cursor) {
      const index = ch.members.indexOf(cursor);
      if (index < 0) return slackError(c, "invalid_cursor");
      start = index;
    }

    return slackOk(c, {
      members: ch.members.slice(start, start + limit),
      response_metadata: { next_cursor: ch.members[start + limit] ?? "" },
    });
  });
}

function formatConversation(ch: SlackChannel, viewer?: string, viewerName?: string) {
  const imUser = ch.is_im && viewer ? ch.members.find((member) => member !== viewer) : ch.user;
  const isMember = viewer
    ? ch.members.includes(viewer) || (viewerName !== undefined && ch.members.includes(viewerName))
    : undefined;
  return {
    id: ch.channel_id,
    name: ch.name,
    name_normalized: ch.name,
    is_channel: ch.is_channel,
    is_group: Boolean(ch.is_mpim) || (ch.is_private && !ch.is_im),
    is_im: ch.is_im ?? false,
    is_mpim: ch.is_mpim ?? false,
    is_private: ch.is_private,
    is_archived: ch.is_archived,
    is_open: getSlackConversationOpenState(ch, viewer),
    ...(imUser ? { user: imUser } : {}),
    is_member: viewer ? isMember : undefined,
    last_read: viewer ? (ch.last_read?.[viewer] ?? "0000000000.000000") : undefined,
    topic: ch.topic,
    purpose: ch.purpose,
    creator: ch.creator,
    num_members: ch.num_members,
    created: createdSeconds(ch),
  };
}

function createdSeconds(ch: SlackChannel): number {
  return Math.floor(new Date(ch.created_at).getTime() / 1000);
}

function normalizeChannelName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, "-");
}

function validateChannelName(name: string): string | undefined {
  if (!name) return "invalid_name_required";
  if (name.length > 80) return "invalid_name_maxlength";
  if (!/[a-z0-9]/.test(name)) return "invalid_name_punctuation";
  if (!/^[a-z0-9_-]+$/.test(name)) return "invalid_name_specials";
  return undefined;
}

function isTruthySlackBoolean(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value !== "string") return false;
  const normalized = value.toLowerCase();
  return normalized === "true" || normalized === "1";
}

function slackTsBound(value: unknown): { ok: true; micros: bigint | undefined } | { ok: false } {
  if (value === undefined || value === null || value === "") return { ok: true, micros: undefined };
  if (typeof value !== "string" && typeof value !== "number") return { ok: false };
  const micros = slackTsMicros(String(value));
  if (micros === undefined) return { ok: false };
  return { ok: true, micros: micros === 0n ? undefined : micros };
}

/**
 * Reads `oldest`, `latest`, and `inclusive` into a predicate over integer microseconds, so bounds compare exactly
 * instead of through floating point. Zero or empty bounds are unbounded, and each bound is exclusive unless
 * `inclusive` is set.
 */
function parseSlackTimeRange(
  body: Record<string, unknown>,
):
  | { ok: true; contains: (ts: string) => boolean; hasOldest: boolean }
  | { ok: false; error: "invalid_ts_oldest" | "invalid_ts_latest" } {
  const oldest = slackTsBound(body.oldest);
  if (!oldest.ok) return { ok: false, error: "invalid_ts_oldest" };
  const latest = slackTsBound(body.latest);
  if (!latest.ok) return { ok: false, error: "invalid_ts_latest" };
  const inclusive = isTruthySlackBoolean(body.inclusive);

  return {
    ok: true,
    hasOldest: oldest.micros !== undefined,
    contains: (ts) => {
      const micros = slackTsMicros(ts);
      if (micros === undefined) return true;
      if (oldest.micros !== undefined && (inclusive ? micros < oldest.micros : micros <= oldest.micros)) return false;
      if (latest.micros !== undefined && (inclusive ? micros > latest.micros : micros >= latest.micros)) return false;
      return true;
    },
  };
}

function isGeneralChannel(ch: SlackChannel): boolean {
  return ch.channel_id === "C000000001" || ch.name === "general";
}

function isDirectConversation(ch: SlackChannel): boolean {
  return Boolean(ch.is_im || ch.is_mpim);
}

function lifecycleEventType(ch: SlackChannel, action: "archive" | "rename" | "unarchive"): string {
  return `${conversationEventPrefix(ch)}_${action}`;
}

function lifecycleMessageSubtype(ch: SlackChannel, action: "name" | "purpose" | "topic"): string {
  return `${conversationEventPrefix(ch)}_${action}`;
}

function conversationEventPrefix(ch: SlackChannel): "channel" | "group" {
  return ch.is_private ? "group" : "channel";
}

function conversationNoun(ch: SlackChannel): "channel" | "group" {
  return ch.is_private ? "group" : "channel";
}

const SLACK_CONVERSATION_TYPES = new Set(["public_channel", "private_channel", "mpim", "im"]);

function parseConversationTypes(value: unknown): Set<string> {
  const raw = typeof value === "string" && value.length > 0 ? value : "public_channel";
  return new Set(
    raw
      .split(",")
      .map((type) => type.trim())
      .filter(Boolean),
  );
}

function readScopesForConversationTypes(types: Set<string>): string[] {
  const scopes: string[] = [];
  if (types.has("public_channel")) scopes.push("channels:read");
  if (types.has("private_channel")) scopes.push("groups:read");
  if (types.has("im")) scopes.push("im:read");
  if (types.has("mpim")) scopes.push("mpim:read");
  return scopes.length > 0 ? scopes : ["channels:read"];
}

function matchesConversationTypes(ch: SlackChannel, types: Set<string>): boolean {
  if (types.has("public_channel") && !ch.is_private && !ch.is_im && !ch.is_mpim) return true;
  if (types.has("private_channel") && ch.is_private && !ch.is_im && !ch.is_mpim) return true;
  if (types.has("im") && ch.is_im) return true;
  if (types.has("mpim") && ch.is_mpim) return true;
  return false;
}

function parseUserList(value: unknown): string[] {
  const users = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return [...new Set(users.map((user) => String(user).trim()).filter(Boolean))];
}

function sameMembers(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const leftKey = [...left].sort().join(",");
  const rightKey = [...right].sort().join(",");
  return leftKey === rightKey;
}

function findConversationByMembers(
  channels: SlackChannel[],
  members: string[],
  isMpim: boolean,
): SlackChannel | undefined {
  return channels.find(
    (ch) => Boolean(ch.is_mpim) === isMpim && Boolean(ch.is_im) === !isMpim && sameMembers(ch.members, members),
  );
}

function findNamedChannel(channels: SlackChannel[], name: string): SlackChannel | undefined {
  return channels.find((ch) => !ch.is_im && !ch.is_mpim && ch.name === name);
}

function channelTypeLetter(ch: SlackChannel): "C" | "D" | "G" {
  if (ch.is_im) return "D";
  if (ch.is_private || ch.is_mpim) return "G";
  return "C";
}

function openEventType(ch: SlackChannel): "group_open" | "im_open" {
  return ch.is_im ? "im_open" : "group_open";
}

function closeEventType(ch: SlackChannel): "group_close" | "im_close" {
  return ch.is_im ? "im_close" : "group_close";
}

function markEventType(ch: SlackChannel): "channel_marked" | "group_marked" | "im_marked" {
  if (ch.is_im) return "im_marked";
  if (ch.is_private || ch.is_mpim) return "group_marked";
  return "channel_marked";
}
