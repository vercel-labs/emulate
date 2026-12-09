import { randomBytes, randomUUID } from "crypto";
import type { Context, RouteContext } from "@emulators/core";
import type {
  MicrosoftChannel,
  MicrosoftChat,
  MicrosoftSubscription,
  MicrosoftTeam,
  MicrosoftTeamsMessage,
  MicrosoftUser,
} from "../entities.js";
import { authed, resolveActingUser } from "../auth.js";
import {
  bearerToken,
  canonicalSubscriptionResource,
  channelMembersFor,
  DEFAULT_TENANT_ID,
  formatGraphChannel,
  formatGraphChat,
  formatGraphMember,
  formatGraphMessage,
  formatGraphSubscription,
  formatGraphTeam,
  formatGraphTeamOperation,
  generateChatId,
  generateMessageId,
  generateTeamsChannelId,
  graphError,
  insertChannelMember,
  insertChatMember,
  insertTeamMember,
  insertTeamsMessage,
  normalizeODataPath,
  odataCollectionResponse,
  readJsonBody,
  resolveUserRef,
  sortMessagesNewestFirst,
  strictBearerToken,
} from "../helpers.js";
import {
  dispatchGraphChangeNotifications,
  MAX_VALIDATION_RESPONSE_BYTES,
  postValidatedCallback,
} from "../notifications.js";
import { getMicrosoftStore, isMicrosoftStrictScopes, type MicrosoftStore } from "../store.js";
import { canonicalScope, findAccessToken, GRAPH_DEFAULT_SCOPE } from "../tokens.js";

function extractUserRefFromMemberPayload(entry: Record<string, unknown>): string | undefined {
  if (typeof entry.userId === "string" && entry.userId) return entry.userId;
  if (typeof entry.email === "string" && entry.email) return entry.email;
  const bind = entry["user@odata.bind"];
  if (typeof bind === "string" && bind) {
    const parenMatch = bind.match(/\/users\(['"]?([^'")]+)['"]?\)/i);
    if (parenMatch?.[1]) return parenMatch[1];
    const slashMatch = bind.match(/\/users\/([^/?#]+)$/i);
    if (slashMatch?.[1]) return slashMatch[1];
    return bind;
  }
  return undefined;
}

/** Resolves a Graph members array into users with their requested roles. */
function resolveMemberEntries(
  ms: MicrosoftStore,
  rawMembers: unknown[],
  defaultRoles: string[],
): { ok: true; members: Array<{ user: MicrosoftUser; roles: string[] }> } | { ok: false; unknownUserRef: string } {
  const members: Array<{ user: MicrosoftUser; roles: string[] }> = [];
  for (const entry of rawMembers) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const ref = extractUserRefFromMemberPayload(record);
    if (!ref) continue;
    const user = resolveUserRef(ms, ref);
    if (!user) return { ok: false, unknownUserRef: ref };
    const roles = Array.isArray(record.roles)
      ? record.roles.filter((role): role is string => typeof role === "string")
      : [...defaultRoles];
    if (!members.some((member) => member.user.oid === user.oid)) members.push({ user, roles });
  }
  return { ok: true, members };
}

function parseMessageBody(raw: Record<string, unknown>): {
  subject: string | null;
  body: { contentType: "text" | "html"; content: string };
  attachments: Array<Record<string, unknown>>;
  mentions: Array<Record<string, unknown>>;
} | null {
  const rawBody = raw.body;
  if (!rawBody || typeof rawBody !== "object") return null;
  const bodyObj = rawBody as Record<string, unknown>;
  const content = typeof bodyObj.content === "string" ? bodyObj.content : "";
  const contentType = bodyObj.contentType === "html" ? "html" : "text";
  const subject = typeof raw.subject === "string" ? raw.subject : null;
  const attachments = Array.isArray(raw.attachments)
    ? (raw.attachments.filter((a) => a && typeof a === "object") as Array<Record<string, unknown>>)
    : [];
  const mentions = Array.isArray(raw.mentions)
    ? (raw.mentions.filter((m) => m && typeof m === "object") as Array<Record<string, unknown>>)
    : [];

  if (!content && attachments.length === 0) return null;
  return { subject, body: { contentType, content }, attachments, mentions };
}

function getJoinedTeamsForUser(ms: MicrosoftStore, user: MicrosoftUser) {
  const memberships = ms.teamMembers.findBy("user_oid", user.oid);
  const teamIds = new Set(memberships.map((m) => m.team_id));
  return ms.teams.all().filter((t) => teamIds.has(t.team_id));
}

function getChatsForUser(ms: MicrosoftStore, user: MicrosoftUser) {
  const memberships = ms.chatMembers.findBy("user_oid", user.oid);
  const chatIds = new Set(memberships.map((m) => m.chat_id));
  return ms.chats.all().filter((ch) => chatIds.has(ch.chat_id));
}

type GraphCaller = (
  | { tokenType: "application"; clientId: string; tenantId: string }
  | { tokenType: "delegated"; user: MicrosoftUser; clientId: string; tenantId: string }
) & { scopes?: string[] };

function resolveGraphCaller(c: Context, store: RouteContext["store"], ms: MicrosoftStore): GraphCaller | Response {
  const presented = bearerToken(c);
  const issued = presented ? findAccessToken(store, presented) : undefined;
  if (issued) {
    if (issued.tokenType === "application") {
      return {
        tokenType: "application",
        clientId: issued.clientId,
        tenantId: issued.tenantId,
        scopes: issued.scopes,
      };
    }
    const user =
      (issued.userOid ? ms.users.findOneBy("oid", issued.userOid) : undefined) ??
      (issued.userEmail ? resolveUserRef(ms, issued.userEmail) : undefined);
    if (!user) return graphError(c, 401, "InvalidAuthenticationToken", "The access token is invalid.");
    return {
      tokenType: "delegated",
      user,
      clientId: issued.clientId,
      tenantId: issued.tenantId,
      scopes: issued.scopes,
    };
  }
  if (isMicrosoftStrictScopes(store)) {
    return graphError(c, 401, "InvalidAuthenticationToken", "The access token is invalid.");
  }
  const fallback = resolveActingUser(c, store);
  if (!fallback) return graphError(c, 401, "InvalidAuthenticationToken", "The access token is invalid.");
  return { tokenType: "delegated", user: fallback, clientId: "__permissive__", tenantId: fallback.tenant_id };
}

/** Resolves the caller and a channel the caller may access. */
function requireChannelAccess(
  c: Context,
  store: RouteContext["store"],
  ms: MicrosoftStore,
  teamId: string,
  channelId: string,
): { channel: MicrosoftChannel; caller: GraphCaller } | Response {
  const caller = resolveGraphCaller(c, store, ms);
  if (caller instanceof Response) return caller;
  const channel = findChannel(ms, teamId, channelId);
  if (!channel) return graphError(c, 404, "NotFound", "Channel not found.");
  if (caller.tokenType === "delegated" && !isChannelMember(ms, channel, caller.user.oid)) {
    return graphError(c, 403, "ErrorAccessDenied", "The user is not a member of this channel.");
  }
  return { channel, caller };
}

/** Resolves the caller and a chat the caller may access. */
function requireChatAccess(
  c: Context,
  store: RouteContext["store"],
  ms: MicrosoftStore,
  chatId: string,
): { chat: MicrosoftChat; caller: GraphCaller } | Response {
  const caller = resolveGraphCaller(c, store, ms);
  if (caller instanceof Response) return caller;
  const chat = ms.chats.findOneBy("chat_id", chatId);
  if (!chat) return graphError(c, 404, "NotFound", "Chat not found.");
  if (caller.tokenType === "delegated") {
    const isMember = ms.chatMembers
      .findBy("chat_id", chat.chat_id)
      .some((member) => member.user_oid === caller.user.oid);
    if (!isMember) return graphError(c, 403, "ErrorAccessDenied", "The user is not a member of the chat.");
  }
  return { chat, caller };
}

/** Resolves the caller and team, requiring an owner or member role for delegated tokens. */
function requireTeamRole(
  c: Context,
  store: RouteContext["store"],
  ms: MicrosoftStore,
  teamId: string,
  role: "owner" | "member",
): { team: MicrosoftTeam; caller: GraphCaller } | Response {
  const caller = resolveGraphCaller(c, store, ms);
  if (caller instanceof Response) return caller;
  const team = ms.teams.findOneBy("team_id", teamId);
  if (!team) return graphError(c, 404, "NotFound", "Team not found.");
  if (caller.tokenType === "delegated") {
    const member = ms.teamMembers.findBy("team_id", team.team_id).find((entry) => entry.user_oid === caller.user.oid);
    if (role === "owner" && !member?.roles.includes("owner")) {
      return graphError(c, 403, "ErrorAccessDenied", "Team owner permissions are required for this operation.");
    }
    if (role === "member" && !member) {
      return graphError(c, 403, "ErrorAccessDenied", "The user is not a member of this team.");
    }
  }
  return { team, caller };
}

function requireChannelOwner(
  c: Context,
  ms: MicrosoftStore,
  channel: MicrosoftChannel,
  caller: GraphCaller,
): Response | null {
  if (caller.tokenType !== "delegated") return null;
  const isOwner = channelMembersFor(ms, channel).some(
    (member) => member.user_oid === caller.user.oid && member.roles.includes("owner"),
  );
  return isOwner
    ? null
    : graphError(c, 403, "ErrorAccessDenied", "Channel owner permissions are required for this operation.");
}

function requireMessageAuthor(c: Context, caller: GraphCaller, message: MicrosoftTeamsMessage): Response | null {
  if (caller.tokenType === "delegated" && message.from_user_oid !== caller.user.oid) {
    return graphError(c, 403, "ErrorAccessDenied", "Only the message author can modify or delete this message.");
  }
  return null;
}

type ChannelRouteHandler = (c: Context, channel: MicrosoftChannel, caller: GraphCaller) => Response | Promise<Response>;

function channelRoute(store: RouteContext["store"], handler: ChannelRouteHandler) {
  return authed((c) => {
    const ms = getMicrosoftStore(store);
    const access = requireChannelAccess(c, store, ms, c.req.param("teamId"), c.req.param("channelId"));
    if (access instanceof Response) return access;
    return handler(c, access.channel, access.caller);
  });
}

type ChatRouteHandler = (c: Context, chat: MicrosoftChat, caller: GraphCaller) => Response | Promise<Response>;

function chatRoute(store: RouteContext["store"], handler: ChatRouteHandler) {
  return authed((c) => {
    const ms = getMicrosoftStore(store);
    const access = requireChatAccess(c, store, ms, c.req.param("chatId"));
    if (access instanceof Response) return access;
    return handler(c, access.chat, access.caller);
  });
}

function findChannelMessage(ms: MicrosoftStore, teamId: string, channelId: string, messageId: string) {
  return ms.teamsMessages
    .findBy("channel_id", channelId)
    .find((message) => message.team_id === teamId && message.message_id === messageId && message.reply_to_id === null);
}

function findChannelReply(ms: MicrosoftStore, teamId: string, channelId: string, messageId: string, replyId: string) {
  return ms.teamsMessages
    .findBy("channel_id", channelId)
    .find(
      (message) => message.team_id === teamId && message.reply_to_id === messageId && message.message_id === replyId,
    );
}

function findChatMessage(ms: MicrosoftStore, chatId: string, messageId: string) {
  return ms.teamsMessages.findBy("chat_id", chatId).find((message) => message.message_id === messageId);
}

function isChannelMember(ms: MicrosoftStore, channel: MicrosoftChannel, oid: string): boolean {
  return channelMembersFor(ms, channel).some((member) => member.user_oid === oid);
}

function teamTenantId(ms: MicrosoftStore, teamId: string): string {
  return ms.teams.findOneBy("team_id", teamId)?.tenant_id ?? DEFAULT_TENANT_ID;
}

/** Finds a channel scoped to its team. */
function findChannel(ms: MicrosoftStore, teamId: string, channelId: string) {
  return ms.channels.findBy("team_id", teamId).find((channel) => channel.channel_id === channelId);
}

/** Reports whether a subscription resource targets the given channel. */
function subscriptionTargetsChannel(resource: string, teamId: string, channelId: string): boolean {
  const canonical = canonicalSubscriptionResource(resource);
  const prefix = `teams/${teamId}/channels/${channelId}`;
  return canonical === prefix || canonical.startsWith(`${prefix}/`);
}

function subscriptionBelongsToCaller(sub: MicrosoftSubscription, caller: GraphCaller): boolean {
  return (
    sub.owner_client_id === caller.clientId &&
    sub.tenant_id === caller.tenantId &&
    (caller.tokenType === "delegated" ? sub.creator_oid === caller.user.oid : !sub.creator_oid)
  );
}

function authorizeSubscriptionResource(
  c: Context,
  store: RouteContext["store"],
  ms: MicrosoftStore,
  caller: GraphCaller,
  resource: string,
): Response | null {
  const canonical = canonicalSubscriptionResource(resource);
  const delegatedOid = caller.tokenType === "delegated" ? caller.user.oid : null;
  let scopeKind: "channel" | "chat" | null = null;

  if (canonical === "chats/getAllMessages" || canonical === "teams/getAllMessages") {
    if (delegatedOid) {
      return graphError(c, 403, "ErrorAccessDenied", "Delegated subscriptions cannot target tenant-wide messages.");
    }
    scopeKind = canonical.startsWith("teams/") ? "channel" : "chat";
  } else if (/^teams\/[^/]+\/channels\/getAllMessages$/.test(canonical)) {
    scopeKind = "channel";
  } else {
    const replyMatch = canonical.match(/^teams\/([^/]+)\/channels\/([^/]+)\/messages\/([^/]+)\/replies$/);
    const channelMatch = canonical.match(/^teams\/([^/]+)\/channels\/([^/]+)\/messages$/);
    const chatMatch = canonical.match(/^chats\/([^/]+)\/messages$/);
    if (replyMatch) {
      const [, teamId, channelId, messageId] = replyMatch;
      const channel = findChannel(ms, teamId!, channelId!);
      if (!channel) return graphError(c, 404, "NotFound", "Channel not found.");
      if (!findChannelMessage(ms, teamId!, channelId!, messageId!)) {
        return graphError(c, 404, "NotFound", "Parent message not found.");
      }
      if (delegatedOid && !isChannelMember(ms, channel, delegatedOid)) {
        return graphError(c, 403, "ErrorAccessDenied", "The user is not a member of this channel.");
      }
      scopeKind = "channel";
    } else if (channelMatch) {
      const channel = findChannel(ms, channelMatch[1]!, channelMatch[2]!);
      if (!channel) return graphError(c, 404, "NotFound", "Channel not found.");
      if (delegatedOid && !isChannelMember(ms, channel, delegatedOid)) {
        return graphError(c, 403, "ErrorAccessDenied", "The user is not a member of this channel.");
      }
      scopeKind = "channel";
    } else if (chatMatch) {
      const chat = ms.chats.findOneBy("chat_id", chatMatch[1]!);
      if (!chat) return graphError(c, 404, "NotFound", "Chat not found.");
      if (delegatedOid) {
        const isMember = ms.chatMembers
          .findBy("chat_id", chat.chat_id)
          .some((member) => member.user_oid === delegatedOid);
        if (!isMember) return graphError(c, 403, "ErrorAccessDenied", "The user is not a member of the chat.");
      }
      scopeKind = "chat";
    }
  }

  if (!scopeKind || !isMicrosoftStrictScopes(store) || !caller.scopes) return null;
  const granted = new Set(caller.scopes.map(canonicalScope));
  const hasDefault = granted.has(canonicalScope(GRAPH_DEFAULT_SCOPE));
  const allowed =
    scopeKind === "channel"
      ? hasDefault || granted.has(canonicalScope("ChannelMessage.Read.All"))
      : hasDefault ||
        granted.has(canonicalScope("Chat.Read")) ||
        granted.has(canonicalScope("Chat.ReadWrite")) ||
        granted.has(canonicalScope("ChatMessage.Read"));
  return allowed
    ? null
    : graphError(c, 403, "Authorization_RequestDenied", "Insufficient privileges to complete the operation.");
}

function visibleChannel(ms: MicrosoftStore, channel: MicrosoftChannel, caller: GraphCaller): boolean {
  if (caller.tokenType === "application" || channel.membership_type === "standard") return true;
  return isChannelMember(ms, channel, caller.user.oid);
}

type MemberTarget =
  | { kind: "team"; teamId: string; tenantId: string }
  | { kind: "channel"; teamId: string; channelId: string; tenantId: string }
  | { kind: "chat"; chatId: string; tenantId: string };

function addConversationMember(
  c: Context,
  ms: MicrosoftStore,
  target: MemberTarget,
  body: Record<string, unknown>,
): Response {
  const userRef = extractUserRefFromMemberPayload(body);
  if (!userRef) return graphError(c, 400, "BadRequest", "user@odata.bind or userId is required.");
  const user = resolveUserRef(ms, userRef);
  if (!user) return graphError(c, 404, "NotFound", `User '${userRef}' not found.`);
  const roles = Array.isArray(body.roles) ? body.roles.filter((role): role is string => typeof role === "string") : [];

  if (target.kind === "team") {
    const existing = ms.teamMembers.findBy("team_id", target.teamId).find((member) => member.user_oid === user.oid);
    if (existing) return c.json(formatGraphMember(existing, target.tenantId), 201);
    return c.json(formatGraphMember(insertTeamMember(ms, target.teamId, user, roles), target.tenantId), 201);
  }
  if (target.kind === "channel") {
    const existing = ms.channelMembers
      .findBy("channel_id", target.channelId)
      .find((member) => member.user_oid === user.oid);
    if (existing) return c.json(formatGraphMember(existing, target.tenantId), 201);
    const scope = { teamId: target.teamId, channelId: target.channelId };
    return c.json(formatGraphMember(insertChannelMember(ms, scope, user, roles), target.tenantId), 201);
  }
  const existing = ms.chatMembers.findBy("chat_id", target.chatId).find((member) => member.user_oid === user.oid);
  if (existing) return c.json(formatGraphMember(existing, target.tenantId), 201);
  return c.json(formatGraphMember(insertChatMember(ms, target.chatId, user, roles), target.tenantId), 201);
}

function softDeleteMessage(store: RouteContext["store"], ms: MicrosoftStore, message: MicrosoftTeamsMessage): void {
  const updated = ms.teamsMessages.update(message.id, {
    deleted: true,
    body: { contentType: "html", content: "" },
    last_modified_at: new Date().toISOString(),
    etag: `"${generateMessageId()}"`,
  })!;
  dispatchGraphChangeNotifications(store, updated, "deleted");
}

function odataEntity(
  c: Context,
  baseUrl: string,
  suffix: string,
  resource: Record<string, unknown>,
  status: 200 | 201 = 200,
) {
  return c.json({ "@odata.context": `${baseUrl}/v1.0/$metadata#${suffix}`, ...resource }, status);
}

function getMessageAuthor(c: Context, store: RouteContext["store"], ms: MicrosoftStore) {
  const authUser = c.get("authUser");
  if (authUser) {
    const bot = ms.bots.findOneBy("app_id", authUser.login);
    if (bot) {
      return { from_bot_id: bot.bot_id, from_display_name: bot.name };
    }
  }
  const user = resolveActingUser(c, store);
  if (user) {
    return { from_user_oid: user.oid, from_display_name: user.name };
  }
  return { from_display_name: "Unknown User" };
}

/** Registers Microsoft Graph Teams, Channels, Chats, Messages, and Subscriptions routes. */
export function teamsRoutes(ctx: RouteContext): void {
  const { app, store, baseUrl } = ctx;
  const ms = () => getMicrosoftStore(store);

  app.use("/v1.0/*", async (c, next) => {
    const normalized = normalizeODataPath(c.req.path);
    if (normalized === c.req.path) return next();
    if (!app.matchedRoute(c.req.method, normalized)) return next();
    const url = new URL(c.req.url);
    url.pathname = normalized;
    const method = c.req.method;
    const headers = new Headers(c.req.raw.headers);
    const init: RequestInit & { duplex?: "half" } =
      method === "GET" || method === "HEAD"
        ? { method, headers }
        : { method, headers, body: c.req.raw.body, duplex: "half" };
    return app.fetch(new Request(url.toString(), init));
  });

  app.get(
    "/v1.0/me/joinedTeams",
    authed((c) => {
      const caller = resolveGraphCaller(c, store, ms());
      if (caller instanceof Response) return caller;
      if (caller.tokenType !== "delegated") {
        return graphError(c, 403, "Authorization_RequestDenied", "Delegated user token is required for /me endpoints.");
      }
      return c.json(
        odataCollectionResponse(c, baseUrl, "teams", getJoinedTeamsForUser(ms(), caller.user), formatGraphTeam),
      );
    }),
  );

  app.get(
    "/v1.0/users/:userId/joinedTeams",
    authed((c) => {
      const user = resolveUserRef(ms(), c.req.param("userId"));
      if (!user) return graphError(c, 404, "Request_ResourceNotFound", "User not found.");
      return c.json(odataCollectionResponse(c, baseUrl, "teams", getJoinedTeamsForUser(ms(), user), formatGraphTeam));
    }),
  );

  app.get(
    "/v1.0/teams",
    authed((c) => {
      return c.json(odataCollectionResponse(c, baseUrl, "teams", ms().teams.all(), formatGraphTeam));
    }),
  );

  app.post(
    "/v1.0/teams",
    authed(async (c) => {
      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
      if (!displayName) return graphError(c, 400, "BadRequest", "displayName is required.");

      const resolved = resolveMemberEntries(ms(), Array.isArray(body.members) ? body.members : [], []);
      if (!resolved.ok) return graphError(c, 404, "NotFound", `User '${resolved.unknownUserRef}' not found.`);
      const members = resolved.members;
      const actingUser = resolveActingUser(c, store);
      if (members.length === 0 && actingUser) {
        members.push({ user: actingUser, roles: ["owner"] });
      }
      if (members.length > 0 && !members.some((member) => member.roles.includes("owner"))) {
        const first = members[0]!;
        members[0] = { user: first.user, roles: ["owner", ...first.roles] };
      }

      const teamId = randomUUID();
      ms().teams.insert({
        team_id: teamId,
        display_name: displayName,
        description: typeof body.description === "string" ? body.description : "",
        visibility: body.visibility === "private" ? "private" : "public",
        tenant_id: members[0]?.user.tenant_id ?? DEFAULT_TENANT_ID,
        is_archived: false,
      });
      const generalChannel = ms().channels.insert({
        channel_id: generateTeamsChannelId(),
        team_id: teamId,
        display_name: "General",
        description: "General channel",
        membership_type: "standard",
        is_archived: false,
        is_general: true,
      });
      for (const { user, roles } of members) {
        insertTeamMember(ms(), teamId, user, roles);
        insertChannelMember(ms(), { teamId, channelId: generalChannel.channel_id }, user, roles);
      }

      const operationId = randomUUID();
      ms().teamOperations.insert({
        operation_id: operationId,
        team_id: teamId,
        operation_type: "createTeam",
        status: "succeeded",
        attempts_count: 1,
        target_resource_location: `/teams('${teamId}')`,
        last_action_at: new Date().toISOString(),
      });

      c.header("Location", `${baseUrl}/v1.0/teams('${teamId}')/operations('${operationId}')`);
      c.header("Content-Location", `${baseUrl}/v1.0/teams('${teamId}')`);
      return c.body(null, 202);
    }),
  );

  app.get(
    "/v1.0/teams/:teamId/operations",
    authed((c) => {
      const team = ms().teams.findOneBy("team_id", c.req.param("teamId"));
      if (!team) return graphError(c, 404, "NotFound", "Team not found.");
      return c.json(
        odataCollectionResponse(
          c,
          baseUrl,
          `teams('${team.team_id}')/operations`,
          ms().teamOperations.findBy("team_id", team.team_id),
          (operation) => formatGraphTeamOperation(operation, baseUrl),
        ),
      );
    }),
  );

  app.get(
    "/v1.0/teams/:teamId/operations/:operationId",
    authed((c) => {
      const operation = ms()
        .teamOperations.findBy("team_id", c.req.param("teamId"))
        .find((entry) => entry.operation_id === c.req.param("operationId"));
      if (!operation) return graphError(c, 404, "NotFound", "Operation not found.");
      return c.json(formatGraphTeamOperation(operation, baseUrl));
    }),
  );

  app.get(
    "/v1.0/teams/:teamId",
    authed((c) => {
      const team = ms().teams.findOneBy("team_id", c.req.param("teamId"));
      if (!team) return graphError(c, 404, "NotFound", "Team not found.");
      return odataEntity(c, baseUrl, "teams/$entity", formatGraphTeam(team));
    }),
  );

  app.patch(
    "/v1.0/teams/:teamId",
    authed(async (c) => {
      const access = requireTeamRole(c, store, ms(), c.req.param("teamId"), "owner");
      if (access instanceof Response) return access;
      const { team } = access;
      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      const next = {
        display_name: typeof body.displayName === "string" ? body.displayName : team.display_name,
        description: typeof body.description === "string" ? body.description : team.description,
        visibility: body.visibility === "private" || body.visibility === "public" ? body.visibility : team.visibility,
        is_archived: typeof body.isArchived === "boolean" ? body.isArchived : team.is_archived,
      };
      if (
        next.display_name !== team.display_name ||
        next.description !== team.description ||
        next.visibility !== team.visibility ||
        next.is_archived !== team.is_archived
      ) {
        ms().teams.update(team.id, next);
      }
      return c.body(null, 204);
    }),
  );

  app.get(
    "/v1.0/teams/:teamId/members",
    authed((c) => {
      const team = ms().teams.findOneBy("team_id", c.req.param("teamId"));
      if (!team) return graphError(c, 404, "NotFound", "Team not found.");
      return c.json(
        odataCollectionResponse(
          c,
          baseUrl,
          `teams('${team.team_id}')/members`,
          ms().teamMembers.findBy("team_id", team.team_id),
          (member) => formatGraphMember(member, team.tenant_id),
        ),
      );
    }),
  );

  app.post(
    "/v1.0/teams/:teamId/members",
    authed(async (c) => {
      const access = requireTeamRole(c, store, ms(), c.req.param("teamId"), "owner");
      if (access instanceof Response) return access;
      const { team } = access;
      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      return addConversationMember(c, ms(), { kind: "team", teamId: team.team_id, tenantId: team.tenant_id }, body);
    }),
  );

  app.delete(
    "/v1.0/teams/:teamId/members/:membershipId",
    authed((c) => {
      const access = requireTeamRole(c, store, ms(), c.req.param("teamId"), "owner");
      if (access instanceof Response) return access;
      const member = ms()
        .teamMembers.findBy("team_id", c.req.param("teamId"))
        .find((entry) => entry.member_id === c.req.param("membershipId"));
      if (!member) return graphError(c, 404, "NotFound", "Team member not found.");
      ms().teamMembers.delete(member.id);
      for (const channelMember of ms().channelMembers.findBy("user_oid", member.user_oid)) {
        if (channelMember.team_id === member.team_id) ms().channelMembers.delete(channelMember.id);
      }
      return c.body(null, 204);
    }),
  );

  app.get(
    "/v1.0/teams/:teamId/channels",
    authed((c) => {
      const caller = resolveGraphCaller(c, store, ms());
      if (caller instanceof Response) return caller;
      const team = ms().teams.findOneBy("team_id", c.req.param("teamId"));
      if (!team) return graphError(c, 404, "NotFound", "Team not found.");
      const channels = ms()
        .channels.findBy("team_id", team.team_id)
        .filter((channel) => visibleChannel(ms(), channel, caller));
      return c.json(
        odataCollectionResponse(c, baseUrl, `teams('${team.team_id}')/channels`, channels, formatGraphChannel),
      );
    }),
  );

  app.post(
    "/v1.0/teams/:teamId/channels",
    authed(async (c) => {
      const access = requireTeamRole(c, store, ms(), c.req.param("teamId"), "member");
      if (access instanceof Response) return access;
      const { team } = access;
      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
      if (!displayName) return graphError(c, 400, "BadRequest", "displayName is required.");

      const membershipType =
        body.membershipType === "private" || body.membershipType === "shared" ? body.membershipType : "standard";
      const channel = ms().channels.insert({
        channel_id: generateTeamsChannelId(),
        team_id: team.team_id,
        display_name: displayName,
        description: typeof body.description === "string" ? body.description : "",
        membership_type: membershipType,
        is_archived: false,
        is_general: false,
      });
      const actingUser = resolveActingUser(c, store);
      if (actingUser) {
        insertChannelMember(ms(), { teamId: team.team_id, channelId: channel.channel_id }, actingUser, ["owner"]);
      }

      return odataEntity(c, baseUrl, `teams('${team.team_id}')/channels/$entity`, formatGraphChannel(channel), 201);
    }),
  );

  app.get(
    "/v1.0/teams/:teamId/channels/:channelId",
    channelRoute(store, (c, channel) => {
      return odataEntity(c, baseUrl, `teams('${channel.team_id}')/channels/$entity`, formatGraphChannel(channel));
    }),
  );

  app.patch(
    "/v1.0/teams/:teamId/channels/:channelId",
    channelRoute(store, async (c, channel) => {
      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      const displayName = typeof body.displayName === "string" ? body.displayName : channel.display_name;
      const description = typeof body.description === "string" ? body.description : channel.description;
      if (displayName !== channel.display_name || description !== channel.description) {
        ms().channels.update(channel.id, { display_name: displayName, description });
      }
      return c.body(null, 204);
    }),
  );

  app.delete(
    "/v1.0/teams/:teamId/channels/:channelId",
    channelRoute(store, (c, channel) => {
      if (channel.is_general) {
        return graphError(c, 400, "BadRequest", "General channel cannot be deleted.");
      }
      for (const message of ms().teamsMessages.findBy("channel_id", channel.channel_id)) {
        ms().teamsMessages.delete(message.id);
      }
      for (const member of ms().channelMembers.findBy("channel_id", channel.channel_id)) {
        ms().channelMembers.delete(member.id);
      }
      for (const webhook of ms().incomingWebhooks.findBy("channel_id", channel.channel_id)) {
        ms().incomingWebhooks.delete(webhook.id);
      }
      for (const subscription of ms().subscriptions.all()) {
        if (subscriptionTargetsChannel(subscription.resource, channel.team_id, channel.channel_id)) {
          ms().subscriptions.delete(subscription.id);
        }
      }
      ms().channels.delete(channel.id);
      return c.body(null, 204);
    }),
  );

  app.get(
    "/v1.0/teams/:teamId/channels/:channelId/members",
    channelRoute(store, (c, channel) => {
      return c.json(
        odataCollectionResponse(
          c,
          baseUrl,
          `teams('${channel.team_id}')/channels('${channel.channel_id}')/members`,
          channelMembersFor(ms(), channel),
          (member) => formatGraphMember(member, teamTenantId(ms(), channel.team_id)),
        ),
      );
    }),
  );

  app.post(
    "/v1.0/teams/:teamId/channels/:channelId/members",
    channelRoute(store, async (c, channel, caller) => {
      if (channel.membership_type === "standard") {
        return graphError(
          c,
          400,
          "BadRequest",
          "Cannot modify members of a standard channel; membership is inherited from the team.",
        );
      }
      const denied = requireChannelOwner(c, ms(), channel, caller);
      if (denied) return denied;
      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      return addConversationMember(
        c,
        ms(),
        {
          kind: "channel",
          teamId: channel.team_id,
          channelId: channel.channel_id,
          tenantId: teamTenantId(ms(), channel.team_id),
        },
        body,
      );
    }),
  );

  app.delete(
    "/v1.0/teams/:teamId/channels/:channelId/members/:membershipId",
    channelRoute(store, (c, channel, caller) => {
      if (channel.membership_type === "standard") {
        return graphError(
          c,
          400,
          "BadRequest",
          "Cannot modify members of a standard channel; membership is inherited from the team.",
        );
      }
      const denied = requireChannelOwner(c, ms(), channel, caller);
      if (denied) return denied;
      const member = ms()
        .channelMembers.findBy("channel_id", channel.channel_id)
        .find((entry) => entry.member_id === c.req.param("membershipId"));
      if (!member) return graphError(c, 404, "NotFound", "Channel member not found.");
      ms().channelMembers.delete(member.id);
      return c.body(null, 204);
    }),
  );

  app.get(
    "/v1.0/teams/:teamId/channels/:channelId/messages",
    channelRoute(store, (c, channel) => {
      const messages = sortMessagesNewestFirst(
        ms()
          .teamsMessages.findBy("channel_id", channel.channel_id)
          .filter((message) => message.reply_to_id === null),
      );
      return c.json(
        odataCollectionResponse(
          c,
          baseUrl,
          `teams('${channel.team_id}')/channels('${channel.channel_id}')/messages`,
          messages,
          formatGraphMessage,
        ),
      );
    }),
  );

  app.post(
    "/v1.0/teams/:teamId/channels/:channelId/messages",
    channelRoute(store, async (c, channel) => {
      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      const parsed = parseMessageBody(body);
      if (!parsed) return graphError(c, 400, "BadRequest", "body.content or attachments is required.");

      const message = insertTeamsMessage(ms(), {
        message_id: generateMessageId(),
        scope_type: "channel",
        team_id: channel.team_id,
        channel_id: channel.channel_id,
        reply_to_id: null,
        subject: parsed.subject,
        body: parsed.body,
        ...getMessageAuthor(c, store, ms()),
        attachments: parsed.attachments,
        mentions: parsed.mentions,
      });
      dispatchGraphChangeNotifications(store, message, "created");

      return odataEntity(
        c,
        baseUrl,
        `teams('${channel.team_id}')/channels('${channel.channel_id}')/messages/$entity`,
        formatGraphMessage(message),
        201,
      );
    }),
  );

  app.get(
    "/v1.0/teams/:teamId/channels/:channelId/messages/:messageId",
    channelRoute(store, (c, channel) => {
      const message = findChannelMessage(ms(), channel.team_id, channel.channel_id, c.req.param("messageId"));
      if (!message) return graphError(c, 404, "NotFound", "Message not found.");
      return odataEntity(
        c,
        baseUrl,
        `teams('${message.team_id}')/channels('${message.channel_id}')/messages/$entity`,
        formatGraphMessage(message),
      );
    }),
  );

  app.patch(
    "/v1.0/teams/:teamId/channels/:channelId/messages/:messageId",
    channelRoute(store, async (c, channel, caller) => {
      const message = findChannelMessage(ms(), channel.team_id, channel.channel_id, c.req.param("messageId"));
      if (!message) return graphError(c, 404, "NotFound", "Message not found.");
      const denied = requireMessageAuthor(c, caller, message);
      if (denied) return denied;
      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      return patchMessageResponse(c, store, updateMessageRecord(ms(), store, message, body));
    }),
  );

  app.post(
    "/v1.0/teams/:teamId/channels/:channelId/messages/:messageId/softDelete",
    channelRoute(store, (c, channel, caller) => {
      const message = findChannelMessage(ms(), channel.team_id, channel.channel_id, c.req.param("messageId"));
      if (!message) return graphError(c, 404, "NotFound", "Message not found.");
      const denied = requireMessageAuthor(c, caller, message);
      if (denied) return denied;
      softDeleteMessage(store, ms(), message);
      return c.body(null, 204);
    }),
  );

  app.get(
    "/v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies",
    channelRoute(store, (c, channel) => {
      const parent = findChannelMessage(ms(), channel.team_id, channel.channel_id, c.req.param("messageId"));
      if (!parent) return graphError(c, 404, "NotFound", "Parent message not found.");
      const replies = sortMessagesNewestFirst(
        ms()
          .teamsMessages.findBy("channel_id", channel.channel_id)
          .filter((message) => message.reply_to_id === parent.message_id),
      );
      return c.json(
        odataCollectionResponse(
          c,
          baseUrl,
          `teams('${parent.team_id}')/channels('${parent.channel_id}')/messages('${parent.message_id}')/replies`,
          replies,
          formatGraphMessage,
        ),
      );
    }),
  );

  app.post(
    "/v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies",
    channelRoute(store, async (c, channel) => {
      const parent = findChannelMessage(ms(), channel.team_id, channel.channel_id, c.req.param("messageId"));
      if (!parent) return graphError(c, 404, "NotFound", "Parent message not found.");
      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      const parsed = parseMessageBody(body);
      if (!parsed) return graphError(c, 400, "BadRequest", "body.content or attachments is required.");

      const reply = insertTeamsMessage(ms(), {
        message_id: generateMessageId(),
        scope_type: "channel",
        team_id: parent.team_id,
        channel_id: parent.channel_id,
        reply_to_id: parent.message_id,
        subject: parsed.subject,
        body: parsed.body,
        ...getMessageAuthor(c, store, ms()),
        attachments: parsed.attachments,
        mentions: parsed.mentions,
      });
      dispatchGraphChangeNotifications(store, reply, "created");

      return odataEntity(
        c,
        baseUrl,
        `teams('${parent.team_id}')/channels('${parent.channel_id}')/messages('${parent.message_id}')/replies/$entity`,
        formatGraphMessage(reply),
        201,
      );
    }),
  );

  app.get(
    "/v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies/:replyId",
    channelRoute(store, (c, channel) => {
      const parent = findChannelMessage(ms(), channel.team_id, channel.channel_id, c.req.param("messageId"));
      if (!parent) return graphError(c, 404, "NotFound", "Parent message not found.");
      const reply = findChannelReply(
        ms(),
        channel.team_id,
        channel.channel_id,
        parent.message_id,
        c.req.param("replyId"),
      );
      if (!reply) return graphError(c, 404, "NotFound", "Reply not found.");
      return c.json(formatGraphMessage(reply));
    }),
  );

  app.patch(
    "/v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies/:replyId",
    channelRoute(store, async (c, channel, caller) => {
      const parent = findChannelMessage(ms(), channel.team_id, channel.channel_id, c.req.param("messageId"));
      if (!parent) return graphError(c, 404, "NotFound", "Parent message not found.");
      const reply = findChannelReply(
        ms(),
        channel.team_id,
        channel.channel_id,
        parent.message_id,
        c.req.param("replyId"),
      );
      if (!reply) return graphError(c, 404, "NotFound", "Reply not found.");
      const denied = requireMessageAuthor(c, caller, reply);
      if (denied) return denied;
      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      return patchMessageResponse(c, store, updateMessageRecord(ms(), store, reply, body));
    }),
  );

  app.post(
    "/v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies/:replyId/softDelete",
    channelRoute(store, (c, channel, caller) => {
      const parent = findChannelMessage(ms(), channel.team_id, channel.channel_id, c.req.param("messageId"));
      if (!parent) return graphError(c, 404, "NotFound", "Parent message not found.");
      const reply = findChannelReply(
        ms(),
        channel.team_id,
        channel.channel_id,
        parent.message_id,
        c.req.param("replyId"),
      );
      if (!reply) return graphError(c, 404, "NotFound", "Reply not found.");
      const denied = requireMessageAuthor(c, caller, reply);
      if (denied) return denied;
      softDeleteMessage(store, ms(), reply);
      return c.body(null, 204);
    }),
  );

  app.get(
    "/v1.0/me/chats",
    authed((c) => {
      const caller = resolveGraphCaller(c, store, ms());
      if (caller instanceof Response) return caller;
      if (caller.tokenType !== "delegated") {
        return graphError(c, 403, "Authorization_RequestDenied", "Delegated user token is required for /me endpoints.");
      }
      return c.json(odataCollectionResponse(c, baseUrl, "chats", getChatsForUser(ms(), caller.user), formatGraphChat));
    }),
  );

  app.get(
    "/v1.0/users/:userId/chats",
    authed((c) => {
      const caller = resolveGraphCaller(c, store, ms());
      if (caller instanceof Response) return caller;
      const user = resolveUserRef(ms(), c.req.param("userId"));
      if (!user) return graphError(c, 404, "Request_ResourceNotFound", "User not found.");
      if (caller.tokenType === "delegated" && user.oid !== caller.user.oid) {
        return graphError(c, 403, "ErrorAccessDenied", "Access is denied. Check credentials and try again.");
      }
      return c.json(odataCollectionResponse(c, baseUrl, "chats", getChatsForUser(ms(), user), formatGraphChat));
    }),
  );

  app.get(
    "/v1.0/chats",
    authed((c) => {
      const caller = resolveGraphCaller(c, store, ms());
      if (caller instanceof Response) return caller;
      const chats = caller.tokenType === "delegated" ? getChatsForUser(ms(), caller.user) : ms().chats.all();
      return c.json(odataCollectionResponse(c, baseUrl, "chats", chats, formatGraphChat));
    }),
  );

  app.post(
    "/v1.0/chats",
    authed(async (c) => {
      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      const chatType = body.chatType === "group" ? "group" : body.chatType === "meeting" ? "meeting" : "oneOnOne";
      const topic = typeof body.topic === "string" ? body.topic : null;
      const resolved = resolveMemberEntries(ms(), Array.isArray(body.members) ? body.members : [], ["owner"]);
      if (!resolved.ok) return graphError(c, 404, "NotFound", `User '${resolved.unknownUserRef}' not found.`);
      const resolvedUsers = resolved.members;
      if (resolvedUsers.length === 0) {
        const acting = resolveActingUser(c, store);
        if (acting) resolvedUsers.push({ user: acting, roles: ["owner"] });
      }
      if (chatType === "oneOnOne" && resolvedUsers.length !== 2) {
        return graphError(c, 400, "BadRequest", "A oneOnOne chat requires exactly two distinct members.");
      }

      if (chatType === "oneOnOne") {
        const targetOids = new Set(resolvedUsers.map((entry) => entry.user.oid));
        const existingChat = ms()
          .chats.all()
          .find((chat) => {
            if (chat.chat_type !== "oneOnOne") return false;
            const members = ms().chatMembers.findBy("chat_id", chat.chat_id);
            return members.length === 2 && members.every((member) => targetOids.has(member.user_oid));
          });
        if (existingChat) {
          return odataEntity(c, baseUrl, "chats/$entity", formatGraphChat(existingChat), 201);
        }
      }

      const chat = ms().chats.insert({
        chat_id: generateChatId(
          chatType,
          resolvedUsers.map((entry) => entry.user.oid),
        ),
        chat_type: chatType,
        topic: chatType === "oneOnOne" ? null : topic,
        tenant_id: resolvedUsers[0]?.user.tenant_id ?? DEFAULT_TENANT_ID,
        last_updated_at: new Date().toISOString(),
      });
      for (const { user, roles } of resolvedUsers) {
        insertChatMember(ms(), chat.chat_id, user, roles);
      }
      return odataEntity(c, baseUrl, "chats/$entity", formatGraphChat(chat), 201);
    }),
  );

  app.get(
    "/v1.0/chats/:chatId",
    chatRoute(store, (c, chat) => {
      return odataEntity(c, baseUrl, "chats/$entity", formatGraphChat(chat));
    }),
  );

  app.patch(
    "/v1.0/chats/:chatId",
    chatRoute(store, async (c, chat) => {
      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      const topic = typeof body.topic === "string" ? body.topic : chat.topic;
      if (topic === chat.topic) return c.json(formatGraphChat(chat));
      const updated = ms().chats.update(chat.id, { topic, last_updated_at: new Date().toISOString() })!;
      return c.json(formatGraphChat(updated));
    }),
  );

  app.get(
    "/v1.0/chats/:chatId/members",
    chatRoute(store, (c, chat) => {
      return c.json(
        odataCollectionResponse(
          c,
          baseUrl,
          `chats('${chat.chat_id}')/members`,
          ms().chatMembers.findBy("chat_id", chat.chat_id),
          (member) => formatGraphMember(member, chat.tenant_id),
        ),
      );
    }),
  );

  app.post(
    "/v1.0/chats/:chatId/members",
    chatRoute(store, async (c, chat) => {
      if (chat.chat_type === "oneOnOne") {
        return graphError(c, 400, "BadRequest", "Cannot modify members of a oneOnOne chat.");
      }
      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      return addConversationMember(c, ms(), { kind: "chat", chatId: chat.chat_id, tenantId: chat.tenant_id }, body);
    }),
  );

  app.delete(
    "/v1.0/chats/:chatId/members/:membershipId",
    chatRoute(store, (c, chat) => {
      if (chat.chat_type === "oneOnOne") {
        return graphError(c, 400, "BadRequest", "Cannot modify members of a oneOnOne chat.");
      }
      const member = ms()
        .chatMembers.findBy("chat_id", chat.chat_id)
        .find((entry) => entry.member_id === c.req.param("membershipId"));
      if (!member) return graphError(c, 404, "NotFound", "Chat member not found.");
      ms().chatMembers.delete(member.id);
      return c.body(null, 204);
    }),
  );

  app.get(
    "/v1.0/chats/:chatId/messages",
    chatRoute(store, (c, chat) => {
      const messages = sortMessagesNewestFirst(ms().teamsMessages.findBy("chat_id", chat.chat_id));
      return c.json(
        odataCollectionResponse(c, baseUrl, `chats('${chat.chat_id}')/messages`, messages, formatGraphMessage),
      );
    }),
  );

  app.post(
    "/v1.0/chats/:chatId/messages",
    chatRoute(store, async (c, chat) => {
      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      const parsed = parseMessageBody(body);
      if (!parsed) return graphError(c, 400, "BadRequest", "body.content or attachments is required.");

      const message = insertTeamsMessage(ms(), {
        message_id: generateMessageId(),
        scope_type: "chat",
        chat_id: chat.chat_id,
        reply_to_id: null,
        subject: parsed.subject,
        body: parsed.body,
        ...getMessageAuthor(c, store, ms()),
        attachments: parsed.attachments,
        mentions: parsed.mentions,
      });
      ms().chats.update(chat.id, { last_updated_at: new Date().toISOString() });
      dispatchGraphChangeNotifications(store, message, "created");

      return odataEntity(c, baseUrl, `chats('${chat.chat_id}')/messages/$entity`, formatGraphMessage(message), 201);
    }),
  );

  app.get(
    "/v1.0/chats/:chatId/messages/:messageId",
    chatRoute(store, (c, chat) => {
      const message = findChatMessage(ms(), chat.chat_id, c.req.param("messageId"));
      if (!message) return graphError(c, 404, "NotFound", "Message not found.");
      return c.json(formatGraphMessage(message));
    }),
  );

  app.patch(
    "/v1.0/chats/:chatId/messages/:messageId",
    chatRoute(store, async (c, chat, caller) => {
      const message = findChatMessage(ms(), chat.chat_id, c.req.param("messageId"));
      if (!message) return graphError(c, 404, "NotFound", "Message not found.");
      const denied = requireMessageAuthor(c, caller, message);
      if (denied) return denied;
      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      return patchMessageResponse(c, store, updateMessageRecord(ms(), store, message, body));
    }),
  );

  app.post(
    "/v1.0/chats/:chatId/messages/:messageId/softDelete",
    chatRoute(store, (c, chat, caller) => {
      const message = findChatMessage(ms(), chat.chat_id, c.req.param("messageId"));
      if (!message) return graphError(c, 404, "NotFound", "Message not found.");
      const denied = requireMessageAuthor(c, caller, message);
      if (denied) return denied;
      softDeleteMessage(store, ms(), message);
      return c.body(null, 204);
    }),
  );

  app.get(
    "/v1.0/subscriptions",
    authed((c) => {
      const caller = resolveGraphCaller(c, store, ms());
      if (caller instanceof Response) return caller;
      const subscriptions = ms()
        .subscriptions.all()
        .filter((subscription) => subscriptionBelongsToCaller(subscription, caller));
      return c.json(odataCollectionResponse(c, baseUrl, "subscriptions", subscriptions, formatGraphSubscription));
    }),
  );

  app.post(
    "/v1.0/subscriptions",
    authed(async (c) => {
      const caller = resolveGraphCaller(c, store, ms());
      if (caller instanceof Response) return caller;
      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      const resource = typeof body.resource === "string" ? body.resource.trim() : "";
      const changeType = typeof body.changeType === "string" ? body.changeType.trim() : "";
      const notificationUrl = typeof body.notificationUrl === "string" ? body.notificationUrl.trim() : "";
      const expirationDateTime = typeof body.expirationDateTime === "string" ? body.expirationDateTime.trim() : "";

      if (!resource || !changeType || !notificationUrl || !expirationDateTime) {
        return graphError(
          c,
          400,
          "InvalidRequest",
          "resource, changeType, notificationUrl, and expirationDateTime are required.",
        );
      }
      const expMs = Date.parse(expirationDateTime);
      if (!Number.isFinite(expMs) || expMs <= Date.now()) {
        return graphError(c, 400, "InvalidRequest", "expirationDateTime must be a valid future ISO 8601 timestamp.");
      }

      const denied = authorizeSubscriptionResource(c, store, ms(), caller, resource);
      if (denied) return denied;

      const validationToken = randomBytes(16).toString("hex");
      let targetUrl: string;
      try {
        const target = new URL(notificationUrl);
        target.searchParams.set("validationToken", validationToken);
        targetUrl = target.toString();
      } catch {
        return graphError(c, 400, "InvalidRequest", "Invalid notificationUrl.");
      }

      const validation = await postValidatedCallback(store, targetUrl, {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        timeoutMs: 5000,
        maxResponseBytes: MAX_VALIDATION_RESPONSE_BYTES,
        description: "notificationUrl",
      });
      if (!validation.ok) {
        if (validation.kind === "validation") {
          return graphError(c, 400, "InvalidRequest", validation.error);
        }
        return graphError(c, 400, "ValidationError", `Subscription validation request failed: ${validation.error}`);
      }
      if (validation.status < 200 || validation.status >= 300 || validation.text.trim() !== validationToken) {
        return graphError(
          c,
          400,
          "ValidationError",
          "Subscription validation request failed. Notification endpoint must return HTTP 200 with the validationToken.",
        );
      }

      const subscription = ms().subscriptions.insert({
        subscription_id: randomUUID(),
        resource,
        change_type: changeType,
        notification_url: notificationUrl,
        client_state: typeof body.clientState === "string" ? body.clientState : undefined,
        expiration_date_time: expirationDateTime,
        owner_client_id: caller.clientId,
        creator_oid: caller.tokenType === "delegated" ? caller.user.oid : undefined,
        tenant_id: caller.tenantId,
      });
      return odataEntity(c, baseUrl, "subscriptions/$entity", formatGraphSubscription(subscription), 201);
    }),
  );

  app.patch(
    "/v1.0/subscriptions/:id",
    authed(async (c) => {
      const caller = resolveGraphCaller(c, store, ms());
      if (caller instanceof Response) return caller;
      const subscription = ms().subscriptions.findOneBy("subscription_id", c.req.param("id"));
      if (!subscription) return graphError(c, 404, "ResourceNotFound", "Subscription not found.");
      if (!subscriptionBelongsToCaller(subscription, caller)) {
        return graphError(c, 403, "ErrorAccessDenied", "The subscription belongs to another caller.");
      }
      const body = await readJsonBody(c);
      if (body instanceof Response) return body;
      if (typeof body.expirationDateTime === "string") {
        const expMs = Date.parse(body.expirationDateTime);
        if (!Number.isFinite(expMs) || expMs <= Date.now()) {
          return graphError(c, 400, "InvalidRequest", "expirationDateTime must be a valid future ISO 8601 timestamp.");
        }
      }
      const updated = ms().subscriptions.update(subscription.id, {
        expiration_date_time:
          typeof body.expirationDateTime === "string" ? body.expirationDateTime : subscription.expiration_date_time,
      });
      return c.json(formatGraphSubscription(updated!));
    }),
  );

  app.delete(
    "/v1.0/subscriptions/:id",
    authed((c) => {
      const caller = resolveGraphCaller(c, store, ms());
      if (caller instanceof Response) return caller;
      const subscription = ms().subscriptions.findOneBy("subscription_id", c.req.param("id"));
      if (!subscription) return graphError(c, 404, "ResourceNotFound", "Subscription not found.");
      if (!subscriptionBelongsToCaller(subscription, caller)) {
        return graphError(c, 403, "ErrorAccessDenied", "The subscription belongs to another caller.");
      }
      ms().subscriptions.delete(subscription.id);
      return c.body(null, 204);
    }),
  );
}

function updateMessageRecord(
  ms: MicrosoftStore,
  store: RouteContext["store"],
  message: MicrosoftTeamsMessage,
  raw: Record<string, unknown>,
): MicrosoftTeamsMessage {
  const now = new Date().toISOString();
  const rawBody = raw.body && typeof raw.body === "object" ? (raw.body as Record<string, unknown>) : undefined;
  const nextBody = rawBody
    ? {
        contentType: (rawBody.contentType === "html" ? "html" : "text") as "text" | "html",
        content: typeof rawBody.content === "string" ? rawBody.content : message.body.content,
      }
    : message.body;

  const updated = ms.teamsMessages.update(message.id, {
    subject: typeof raw.subject === "string" ? raw.subject : message.subject,
    body: nextBody,
    attachments: Array.isArray(raw.attachments)
      ? (raw.attachments.filter((attachment) => attachment && typeof attachment === "object") as Array<
          Record<string, unknown>
        >)
      : message.attachments,
    last_modified_at: now,
    last_edited_at: now,
    etag: `"${generateMessageId()}"`,
  })!;
  dispatchGraphChangeNotifications(store, updated, "updated");
  return updated;
}

function patchMessageResponse(c: Context, store: RouteContext["store"], updated: MicrosoftTeamsMessage) {
  const token = strictBearerToken(c);
  if (token && findAccessToken(store, token)?.tokenType === "application") {
    return c.json(formatGraphMessage(updated));
  }
  return c.body(null, 204);
}
