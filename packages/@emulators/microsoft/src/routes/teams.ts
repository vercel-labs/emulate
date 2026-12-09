import { randomBytes, randomUUID } from "crypto";
import type { Context, RouteContext } from "@emulators/core";
import type { MicrosoftChat, MicrosoftTeamsMessage, MicrosoftUser } from "../entities.js";
import { requireMicrosoftAuth, resolveActingUser } from "../auth.js";
import {
  compareMessagesNewestFirst,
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
  normalizeODataPath,
  odataCollectionResponse,
  readJsonObject,
  resolveUserRef,
} from "../helpers.js";
import {
  dispatchGraphChangeNotifications,
  MAX_VALIDATION_RESPONSE_BYTES,
  postValidatedCallback,
} from "../notifications.js";
import { getMicrosoftStore, isMicrosoftStrictScopes, type MicrosoftStore } from "../store.js";
import { findAccessToken } from "../tokens.js";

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

type GraphCaller = { tokenType: "application" } | { tokenType: "delegated"; user: MicrosoftUser };

/** Reads the bearer token from the Authorization header. */
function bearerToken(c: Context): string {
  const match = /^(?:Bearer|token)\s+(.+)$/i.exec((c.req.header("Authorization") ?? "").trim());
  return match ? match[1].trim() : "";
}

/** Resolves the caller from an issued token, or from the acting user when strict scopes are disabled. */
function resolveGraphCaller(c: Context, store: RouteContext["store"], ms: MicrosoftStore): GraphCaller | Response {
  const presented = bearerToken(c);
  const issued = presented ? findAccessToken(store, presented) : undefined;
  if (issued) {
    if (issued.tokenType === "application") return { tokenType: "application" };
    const user =
      (issued.userOid ? ms.users.findOneBy("oid", issued.userOid) : undefined) ??
      (issued.userEmail ? resolveUserRef(ms, issued.userEmail) : undefined);
    if (!user) return graphError(c, 401, "InvalidAuthenticationToken", "The access token is invalid.");
    return { tokenType: "delegated", user };
  }
  if (isMicrosoftStrictScopes(store)) {
    return graphError(c, 401, "InvalidAuthenticationToken", "The access token is invalid.");
  }
  const fallback = resolveActingUser(c, store);
  if (!fallback) return graphError(c, 401, "InvalidAuthenticationToken", "The access token is invalid.");
  return { tokenType: "delegated", user: fallback };
}

/** Resolves a chat for the caller and enforces delegated chat membership. */
function requireChatAccess(
  c: Context,
  ms: MicrosoftStore,
  caller: GraphCaller,
  chatId: string,
): MicrosoftChat | Response {
  const chat = ms.chats.findOneBy("chat_id", chatId);
  if (!chat) return graphError(c, 404, "NotFound", "Chat not found.");
  if (caller.tokenType === "application") return chat;
  const isMember = ms.chatMembers.findBy("chat_id", chat.chat_id).some((member) => member.user_oid === caller.user.oid);
  if (!isMember) return graphError(c, 403, "ErrorAccessDenied", "The user is not a member of the chat.");
  return chat;
}

/** Finds a channel scoped to its team. */
function findChannel(ms: MicrosoftStore, teamId: string, channelId: string) {
  return ms.channels.findBy("team_id", teamId).find((channel) => channel.channel_id === channelId);
}

/** Reports whether a subscription resource targets the given channel. */
function subscriptionTargetsChannel(resource: string, teamId: string, channelId: string): boolean {
  const canonical = resource.replace(/^\/+/, "").replace(/\/?\((['"])([^'"]+)\1\)/g, "/$2");
  const prefix = `teams/${teamId}/channels/${channelId}`;
  return canonical === prefix || canonical.startsWith(`${prefix}/`);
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
    if (normalized !== c.req.path) {
      const url = new URL(c.req.url);
      url.pathname = normalized;
      const method = c.req.method;
      const headers = new Headers(c.req.raw.headers);
      const body = method === "GET" || method === "HEAD" ? undefined : await c.req.arrayBuffer();
      return app.fetch(new Request(url.toString(), { method, headers, body }));
    }
    await next();
  });

  app.get("/v1.0/me/joinedTeams", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const caller = resolveGraphCaller(c, store, ms());
    if (caller instanceof Response) return caller;
    if (caller.tokenType !== "delegated") {
      return graphError(c, 403, "Authorization_RequestDenied", "Delegated user token is required for /me endpoints.");
    }
    const teams = getJoinedTeamsForUser(ms(), caller.user).map(formatGraphTeam);
    return c.json(odataCollectionResponse(c, baseUrl, "teams", teams));
  });

  app.get("/v1.0/users/:userId/joinedTeams", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const user = resolveUserRef(ms(), c.req.param("userId"));
    if (!user) return graphError(c, 404, "Request_ResourceNotFound", "User not found.");
    const teams = getJoinedTeamsForUser(ms(), user).map(formatGraphTeam);
    return c.json(odataCollectionResponse(c, baseUrl, "teams", teams));
  });

  app.get("/v1.0/teams", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const teams = ms().teams.all().map(formatGraphTeam);
    return c.json(odataCollectionResponse(c, baseUrl, "teams", teams));
  });

  app.post("/v1.0/teams", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const body = await readJsonObject(c);
    if (!body) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
    const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
    if (!displayName) {
      return graphError(c, 400, "BadRequest", "displayName is required.");
    }

    const resolved = resolveMemberEntries(ms(), Array.isArray(body.members) ? body.members : [], []);
    if (!resolved.ok) {
      return graphError(c, 404, "NotFound", `User '${resolved.unknownUserRef}' not found.`);
    }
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
    const tenantId = members[0]?.user.tenant_id ?? DEFAULT_TENANT_ID;

    ms().teams.insert({
      team_id: teamId,
      display_name: displayName,
      description: typeof body.description === "string" ? body.description : "",
      visibility: body.visibility === "private" ? "private" : "public",
      tenant_id: tenantId,
      is_archived: false,
    });

    const generalChannel = ms().channels.insert({
      channel_id: generateTeamsChannelId(),
      team_id: teamId,
      display_name: "General",
      description: "General channel",
      membership_type: "standard",
      is_archived: false,
    });

    for (const { user, roles } of members) {
      ms().teamMembers.insert({
        member_id: randomUUID(),
        team_id: teamId,
        user_oid: user.oid,
        display_name: user.name,
        email: user.email,
        roles,
      });
      ms().channelMembers.insert({
        member_id: randomUUID(),
        team_id: teamId,
        channel_id: generalChannel.channel_id,
        user_oid: user.oid,
        display_name: user.name,
        email: user.email,
        roles,
      });
    }

    const operationId = randomUUID();
    const now = new Date().toISOString();
    ms().teamOperations.insert({
      operation_id: operationId,
      team_id: teamId,
      operation_type: "createTeam",
      status: "succeeded",
      attempts_count: 1,
      target_resource_location: `/teams('${teamId}')`,
      last_action_at: now,
    });

    c.header("Location", `${baseUrl}/v1.0/teams('${teamId}')/operations('${operationId}')`);
    c.header("Content-Location", `${baseUrl}/v1.0/teams('${teamId}')`);
    return c.body(null, 202);
  });

  app.get("/v1.0/teams/:teamId/operations", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const team = ms().teams.findOneBy("team_id", c.req.param("teamId"));
    if (!team) return graphError(c, 404, "NotFound", "Team not found.");
    const ops = ms()
      .teamOperations.findBy("team_id", team.team_id)
      .map((op) => formatGraphTeamOperation(op, baseUrl));
    return c.json(odataCollectionResponse(c, baseUrl, `teams('${team.team_id}')/operations`, ops));
  });

  app.get("/v1.0/teams/:teamId/operations/:operationId", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const op = ms()
      .teamOperations.findBy("team_id", c.req.param("teamId"))
      .find((entry) => entry.operation_id === c.req.param("operationId"));
    if (!op) return graphError(c, 404, "NotFound", "Operation not found.");
    return c.json(formatGraphTeamOperation(op, baseUrl));
  });

  app.get("/v1.0/teams/:teamId", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const team = ms().teams.findOneBy("team_id", c.req.param("teamId"));
    if (!team) return graphError(c, 404, "NotFound", "Team not found.");
    return c.json({ "@odata.context": `${baseUrl}/v1.0/$metadata#teams/$entity`, ...formatGraphTeam(team) });
  });

  app.patch("/v1.0/teams/:teamId", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const team = ms().teams.findOneBy("team_id", c.req.param("teamId"));
    if (!team) return graphError(c, 404, "NotFound", "Team not found.");
    const body = await readJsonObject(c);
    if (!body) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
    const updated = ms().teams.update(team.id, {
      display_name: typeof body.displayName === "string" ? body.displayName : team.display_name,
      description: typeof body.description === "string" ? body.description : team.description,
      visibility: body.visibility === "private" || body.visibility === "public" ? body.visibility : team.visibility,
      is_archived: typeof body.isArchived === "boolean" ? body.isArchived : team.is_archived,
    });
    return c.json(formatGraphTeam(updated!));
  });

  app.get("/v1.0/teams/:teamId/members", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const team = ms().teams.findOneBy("team_id", c.req.param("teamId"));
    if (!team) return graphError(c, 404, "NotFound", "Team not found.");
    const members = ms()
      .teamMembers.findBy("team_id", team.team_id)
      .map((m) => formatGraphMember(m, team.tenant_id));
    return c.json(odataCollectionResponse(c, baseUrl, `teams('${team.team_id}')/members`, members));
  });

  app.post("/v1.0/teams/:teamId/members", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const team = ms().teams.findOneBy("team_id", c.req.param("teamId"));
    if (!team) return graphError(c, 404, "NotFound", "Team not found.");
    const body = await readJsonObject(c);
    if (!body) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
    const userRef = extractUserRefFromMemberPayload(body);
    if (!userRef) return graphError(c, 400, "BadRequest", "user@odata.bind or userId is required.");
    const user = resolveUserRef(ms(), userRef);
    if (!user) return graphError(c, 404, "NotFound", `User '${userRef}' not found.`);

    const existing = ms()
      .teamMembers.findBy("team_id", team.team_id)
      .find((m) => m.user_oid === user.oid);
    if (existing) return c.json(formatGraphMember(existing, team.tenant_id), 201);

    const roles = Array.isArray(body.roles) ? body.roles.filter((r): r is string => typeof r === "string") : [];
    const member = ms().teamMembers.insert({
      member_id: randomUUID(),
      team_id: team.team_id,
      user_oid: user.oid,
      display_name: user.name,
      email: user.email,
      roles,
    });
    return c.json(formatGraphMember(member, team.tenant_id), 201);
  });

  app.delete("/v1.0/teams/:teamId/members/:membershipId", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const member = ms()
      .teamMembers.findBy("team_id", c.req.param("teamId"))
      .find((m) => m.member_id === c.req.param("membershipId"));
    if (!member) return graphError(c, 404, "NotFound", "Team member not found.");
    ms().teamMembers.delete(member.id);
    for (const channelMember of ms().channelMembers.findBy("user_oid", member.user_oid)) {
      if (channelMember.team_id === member.team_id) ms().channelMembers.delete(channelMember.id);
    }
    return c.body(null, 204);
  });

  app.get("/v1.0/teams/:teamId/channels", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const team = ms().teams.findOneBy("team_id", c.req.param("teamId"));
    if (!team) return graphError(c, 404, "NotFound", "Team not found.");
    const channels = ms().channels.findBy("team_id", team.team_id).map(formatGraphChannel);
    return c.json(odataCollectionResponse(c, baseUrl, `teams('${team.team_id}')/channels`, channels));
  });

  app.post("/v1.0/teams/:teamId/channels", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const team = ms().teams.findOneBy("team_id", c.req.param("teamId"));
    if (!team) return graphError(c, 404, "NotFound", "Team not found.");
    const body = await readJsonObject(c);
    if (!body) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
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
    });

    const actingUser = resolveActingUser(c, store);
    if (actingUser) {
      ms().channelMembers.insert({
        member_id: randomUUID(),
        team_id: team.team_id,
        channel_id: channel.channel_id,
        user_oid: actingUser.oid,
        display_name: actingUser.name,
        email: actingUser.email,
        roles: ["owner"],
      });
    }

    return c.json(
      {
        "@odata.context": `${baseUrl}/v1.0/$metadata#teams('${team.team_id}')/channels/$entity`,
        ...formatGraphChannel(channel),
      },
      201,
    );
  });

  app.get("/v1.0/teams/:teamId/channels/:channelId", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const channel = ms()
      .channels.findBy("team_id", c.req.param("teamId"))
      .find((ch) => ch.channel_id === c.req.param("channelId"));
    if (!channel) return graphError(c, 404, "NotFound", "Channel not found.");
    return c.json({
      "@odata.context": `${baseUrl}/v1.0/$metadata#teams('${channel.team_id}')/channels/$entity`,
      ...formatGraphChannel(channel),
    });
  });

  app.patch("/v1.0/teams/:teamId/channels/:channelId", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const channel = ms()
      .channels.findBy("team_id", c.req.param("teamId"))
      .find((ch) => ch.channel_id === c.req.param("channelId"));
    if (!channel) return graphError(c, 404, "NotFound", "Channel not found.");
    const body = await readJsonObject(c);
    if (!body) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
    const updated = ms().channels.update(channel.id, {
      display_name: typeof body.displayName === "string" ? body.displayName : channel.display_name,
      description: typeof body.description === "string" ? body.description : channel.description,
    });
    return c.json(formatGraphChannel(updated!));
  });

  app.delete("/v1.0/teams/:teamId/channels/:channelId", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const channel = findChannel(ms(), c.req.param("teamId"), c.req.param("channelId"));
    if (!channel) return graphError(c, 404, "NotFound", "Channel not found.");
    if (channel.display_name === "General") {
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
  });

  app.get("/v1.0/teams/:teamId/channels/:channelId/members", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const team = ms().teams.findOneBy("team_id", c.req.param("teamId"));
    const channel = team
      ? ms()
          .channels.findBy("team_id", team.team_id)
          .find((ch) => ch.channel_id === c.req.param("channelId"))
      : undefined;
    if (!team || !channel) return graphError(c, 404, "NotFound", "Channel not found.");

    const members =
      channel.membership_type === "standard"
        ? ms().teamMembers.findBy("team_id", team.team_id)
        : ms().channelMembers.findBy("channel_id", channel.channel_id);

    return c.json(
      odataCollectionResponse(
        c,
        baseUrl,
        `teams('${team.team_id}')/channels('${channel.channel_id}')/members`,
        members.map((m) => formatGraphMember(m, team.tenant_id)),
      ),
    );
  });

  app.post("/v1.0/teams/:teamId/channels/:channelId/members", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const team = ms().teams.findOneBy("team_id", c.req.param("teamId"));
    const channel = team
      ? ms()
          .channels.findBy("team_id", team.team_id)
          .find((ch) => ch.channel_id === c.req.param("channelId"))
      : undefined;
    if (!team || !channel) return graphError(c, 404, "NotFound", "Channel not found.");
    if (channel.membership_type === "standard") {
      return graphError(
        c,
        400,
        "BadRequest",
        "Cannot modify members of a standard channel; membership is inherited from the team.",
      );
    }
    const body = await readJsonObject(c);
    if (!body) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
    const userRef = extractUserRefFromMemberPayload(body);
    if (!userRef) return graphError(c, 400, "BadRequest", "user@odata.bind or userId is required.");
    const user = resolveUserRef(ms(), userRef);
    if (!user) return graphError(c, 404, "NotFound", `User '${userRef}' not found.`);

    const existing = ms()
      .channelMembers.findBy("channel_id", channel.channel_id)
      .find((m) => m.user_oid === user.oid);
    if (existing) return c.json(formatGraphMember(existing, team.tenant_id), 201);

    const roles = Array.isArray(body.roles) ? body.roles.filter((r): r is string => typeof r === "string") : [];
    const member = ms().channelMembers.insert({
      member_id: randomUUID(),
      team_id: team.team_id,
      channel_id: channel.channel_id,
      user_oid: user.oid,
      display_name: user.name,
      email: user.email,
      roles,
    });
    return c.json(formatGraphMember(member, team.tenant_id), 201);
  });

  app.delete("/v1.0/teams/:teamId/channels/:channelId/members/:membershipId", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const channel = ms()
      .channels.findBy("team_id", c.req.param("teamId"))
      .find((ch) => ch.channel_id === c.req.param("channelId"));
    if (!channel) return graphError(c, 404, "NotFound", "Channel not found.");
    if (channel.membership_type === "standard") {
      return graphError(
        c,
        400,
        "BadRequest",
        "Cannot modify members of a standard channel; membership is inherited from the team.",
      );
    }
    const member = ms()
      .channelMembers.findBy("channel_id", c.req.param("channelId"))
      .find((m) => m.member_id === c.req.param("membershipId"));
    if (!member) return graphError(c, 404, "NotFound", "Channel member not found.");
    ms().channelMembers.delete(member.id);
    return c.body(null, 204);
  });

  app.get("/v1.0/teams/:teamId/channels/:channelId/messages", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const channel = ms()
      .channels.findBy("team_id", c.req.param("teamId"))
      .find((ch) => ch.channel_id === c.req.param("channelId"));
    if (!channel) return graphError(c, 404, "NotFound", "Channel not found.");

    const messages = ms()
      .teamsMessages.findBy("channel_id", channel.channel_id)
      .filter((m) => m.reply_to_id === null)
      .sort(compareMessagesNewestFirst)
      .map(formatGraphMessage);

    return c.json(
      odataCollectionResponse(
        c,
        baseUrl,
        `teams('${channel.team_id}')/channels('${channel.channel_id}')/messages`,
        messages,
      ),
    );
  });

  app.post("/v1.0/teams/:teamId/channels/:channelId/messages", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const channel = ms()
      .channels.findBy("team_id", c.req.param("teamId"))
      .find((ch) => ch.channel_id === c.req.param("channelId"));
    if (!channel) return graphError(c, 404, "NotFound", "Channel not found.");

    const raw = await readJsonObject(c);
    if (!raw) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
    const parsed = parseMessageBody(raw);
    if (!parsed) return graphError(c, 400, "BadRequest", "body.content or attachments is required.");

    const author = getMessageAuthor(c, store, ms());
    const messageId = generateMessageId();
    const msg = ms().teamsMessages.insert({
      message_id: messageId,
      scope_type: "channel",
      team_id: channel.team_id,
      channel_id: channel.channel_id,
      reply_to_id: null,
      message_type: "message",
      subject: parsed.subject,
      body: parsed.body,
      ...author,
      attachments: parsed.attachments,
      mentions: parsed.mentions,
      reactions: [],
      deleted: false,
      last_modified_at: null,
      last_edited_at: null,
      etag: `"${messageId}"`,
    });

    dispatchGraphChangeNotifications(store, msg, "created");

    return c.json(
      {
        "@odata.context": `${baseUrl}/v1.0/$metadata#teams('${channel.team_id}')/channels('${channel.channel_id}')/messages/$entity`,
        ...formatGraphMessage(msg),
      },
      201,
    );
  });

  app.get("/v1.0/teams/:teamId/channels/:channelId/messages/:messageId", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const channel = findChannel(ms(), c.req.param("teamId"), c.req.param("channelId"));
    if (!channel) return graphError(c, 404, "NotFound", "Channel not found.");
    const msg = ms()
      .teamsMessages.findBy("channel_id", c.req.param("channelId"))
      .find((m) => m.team_id === c.req.param("teamId") && m.message_id === c.req.param("messageId"));
    if (!msg) return graphError(c, 404, "NotFound", "Message not found.");
    return c.json({
      "@odata.context": `${baseUrl}/v1.0/$metadata#teams('${msg.team_id}')/channels('${msg.channel_id}')/messages/$entity`,
      ...formatGraphMessage(msg),
    });
  });

  app.patch("/v1.0/teams/:teamId/channels/:channelId/messages/:messageId", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const channel = findChannel(ms(), c.req.param("teamId"), c.req.param("channelId"));
    if (!channel) return graphError(c, 404, "NotFound", "Channel not found.");
    const msg = ms()
      .teamsMessages.findBy("channel_id", c.req.param("channelId"))
      .find((m) => m.team_id === c.req.param("teamId") && m.message_id === c.req.param("messageId"));
    if (!msg) return graphError(c, 404, "NotFound", "Message not found.");

    const raw = await readJsonObject(c);
    if (!raw) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
    const updated = updateMessageRecord(ms(), store, msg, raw);
    return patchMessageResponse(c, store, updated);
  });

  app.post("/v1.0/teams/:teamId/channels/:channelId/messages/:messageId/softDelete", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const channel = findChannel(ms(), c.req.param("teamId"), c.req.param("channelId"));
    if (!channel) return graphError(c, 404, "NotFound", "Channel not found.");
    const msg = ms()
      .teamsMessages.findBy("channel_id", c.req.param("channelId"))
      .find((m) => m.team_id === c.req.param("teamId") && m.message_id === c.req.param("messageId"));
    if (!msg) return graphError(c, 404, "NotFound", "Message not found.");

    const now = new Date().toISOString();
    const updated = ms().teamsMessages.update(msg.id, {
      deleted: true,
      body: { contentType: "html", content: "" },
      last_modified_at: now,
      etag: `"${generateMessageId()}"`,
    })!;
    dispatchGraphChangeNotifications(store, updated, "deleted");
    return c.body(null, 204);
  });

  app.get("/v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const channel = findChannel(ms(), c.req.param("teamId"), c.req.param("channelId"));
    if (!channel) return graphError(c, 404, "NotFound", "Channel not found.");
    const parent = ms()
      .teamsMessages.findBy("channel_id", c.req.param("channelId"))
      .find((m) => m.team_id === c.req.param("teamId") && m.message_id === c.req.param("messageId"));
    if (!parent) return graphError(c, 404, "NotFound", "Parent message not found.");

    const replies = ms()
      .teamsMessages.findBy("channel_id", parent.channel_id!)
      .filter((m) => m.reply_to_id === parent.message_id)
      .sort(compareMessagesNewestFirst)
      .map(formatGraphMessage);

    return c.json(
      odataCollectionResponse(
        c,
        baseUrl,
        `teams('${parent.team_id}')/channels('${parent.channel_id}')/messages('${parent.message_id}')/replies`,
        replies,
      ),
    );
  });

  app.post("/v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const channel = findChannel(ms(), c.req.param("teamId"), c.req.param("channelId"));
    if (!channel) return graphError(c, 404, "NotFound", "Channel not found.");
    const parent = ms()
      .teamsMessages.findBy("channel_id", c.req.param("channelId"))
      .find((m) => m.team_id === c.req.param("teamId") && m.message_id === c.req.param("messageId"));
    if (!parent) return graphError(c, 404, "NotFound", "Parent message not found.");

    const raw = await readJsonObject(c);
    if (!raw) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
    const parsed = parseMessageBody(raw);
    if (!parsed) return graphError(c, 400, "BadRequest", "body.content or attachments is required.");

    const author = getMessageAuthor(c, store, ms());
    const replyId = generateMessageId();
    const reply = ms().teamsMessages.insert({
      message_id: replyId,
      scope_type: "channel",
      team_id: parent.team_id,
      channel_id: parent.channel_id,
      reply_to_id: parent.message_id,
      message_type: "message",
      subject: parsed.subject,
      body: parsed.body,
      ...author,
      attachments: parsed.attachments,
      mentions: parsed.mentions,
      reactions: [],
      deleted: false,
      last_modified_at: null,
      last_edited_at: null,
      etag: `"${replyId}"`,
    });

    dispatchGraphChangeNotifications(store, reply, "created");

    return c.json(
      {
        "@odata.context": `${baseUrl}/v1.0/$metadata#teams('${parent.team_id}')/channels('${parent.channel_id}')/messages('${parent.message_id}')/replies/$entity`,
        ...formatGraphMessage(reply),
      },
      201,
    );
  });

  app.get("/v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies/:replyId", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const channel = findChannel(ms(), c.req.param("teamId"), c.req.param("channelId"));
    if (!channel) return graphError(c, 404, "NotFound", "Channel not found.");
    const reply = ms()
      .teamsMessages.findBy("channel_id", c.req.param("channelId"))
      .find(
        (m) =>
          m.team_id === c.req.param("teamId") &&
          m.reply_to_id === c.req.param("messageId") &&
          m.message_id === c.req.param("replyId"),
      );
    if (!reply) return graphError(c, 404, "NotFound", "Reply not found.");
    return c.json(formatGraphMessage(reply));
  });

  app.patch("/v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies/:replyId", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const channel = findChannel(ms(), c.req.param("teamId"), c.req.param("channelId"));
    if (!channel) return graphError(c, 404, "NotFound", "Channel not found.");
    const reply = ms()
      .teamsMessages.findBy("channel_id", c.req.param("channelId"))
      .find(
        (m) =>
          m.team_id === c.req.param("teamId") &&
          m.reply_to_id === c.req.param("messageId") &&
          m.message_id === c.req.param("replyId"),
      );
    if (!reply) return graphError(c, 404, "NotFound", "Reply not found.");

    const raw = await readJsonObject(c);
    if (!raw) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
    const updated = updateMessageRecord(ms(), store, reply, raw);
    return patchMessageResponse(c, store, updated);
  });

  app.post("/v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies/:replyId/softDelete", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const channel = findChannel(ms(), c.req.param("teamId"), c.req.param("channelId"));
    if (!channel) return graphError(c, 404, "NotFound", "Channel not found.");
    const reply = ms()
      .teamsMessages.findBy("channel_id", c.req.param("channelId"))
      .find(
        (m) =>
          m.team_id === c.req.param("teamId") &&
          m.reply_to_id === c.req.param("messageId") &&
          m.message_id === c.req.param("replyId"),
      );
    if (!reply) return graphError(c, 404, "NotFound", "Reply not found.");

    const now = new Date().toISOString();
    const updated = ms().teamsMessages.update(reply.id, {
      deleted: true,
      body: { contentType: "html", content: "" },
      last_modified_at: now,
      etag: `"${generateMessageId()}"`,
    })!;
    dispatchGraphChangeNotifications(store, updated, "deleted");
    return c.body(null, 204);
  });

  app.get("/v1.0/me/chats", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const caller = resolveGraphCaller(c, store, ms());
    if (caller instanceof Response) return caller;
    if (caller.tokenType !== "delegated") {
      return graphError(c, 403, "Authorization_RequestDenied", "Delegated user token is required for /me endpoints.");
    }
    const chats = getChatsForUser(ms(), caller.user).map(formatGraphChat);
    return c.json(odataCollectionResponse(c, baseUrl, "chats", chats));
  });

  app.get("/v1.0/users/:userId/chats", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const caller = resolveGraphCaller(c, store, ms());
    if (caller instanceof Response) return caller;
    const user = resolveUserRef(ms(), c.req.param("userId"));
    if (!user) return graphError(c, 404, "Request_ResourceNotFound", "User not found.");
    if (caller.tokenType === "delegated" && user.oid !== caller.user.oid) {
      return graphError(c, 403, "ErrorAccessDenied", "Access is denied. Check credentials and try again.");
    }
    const chats = getChatsForUser(ms(), user).map(formatGraphChat);
    return c.json(odataCollectionResponse(c, baseUrl, "chats", chats));
  });

  app.get("/v1.0/chats", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const caller = resolveGraphCaller(c, store, ms());
    if (caller instanceof Response) return caller;
    const chats = caller.tokenType === "delegated" ? getChatsForUser(ms(), caller.user) : ms().chats.all();
    return c.json(odataCollectionResponse(c, baseUrl, "chats", chats.map(formatGraphChat)));
  });

  app.post("/v1.0/chats", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const body = await readJsonObject(c);
    if (!body) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
    const chatType = body.chatType === "group" ? "group" : body.chatType === "meeting" ? "meeting" : "oneOnOne";
    const topic = typeof body.topic === "string" ? body.topic : null;
    const rawMembers = Array.isArray(body.members) ? body.members : [];

    const resolved = resolveMemberEntries(ms(), rawMembers, ["owner"]);
    if (!resolved.ok) {
      return graphError(c, 404, "NotFound", `User '${resolved.unknownUserRef}' not found.`);
    }
    const resolvedUsers = resolved.members;
    if (resolvedUsers.length === 0) {
      const acting = resolveActingUser(c, store);
      if (acting) resolvedUsers.push({ user: acting, roles: ["owner"] });
    }
    if (chatType === "oneOnOne" && resolvedUsers.length !== 2) {
      return graphError(c, 400, "BadRequest", "A oneOnOne chat requires exactly two distinct members.");
    }

    if (chatType === "oneOnOne") {
      const targetOids = new Set(resolvedUsers.map((u) => u.user.oid));
      const existingChat = ms()
        .chats.all()
        .find((ch) => {
          if (ch.chat_type !== "oneOnOne") return false;
          const members = ms().chatMembers.findBy("chat_id", ch.chat_id);
          return members.length === 2 && members.every((m) => targetOids.has(m.user_oid));
        });
      if (existingChat) {
        return c.json(
          { "@odata.context": `${baseUrl}/v1.0/$metadata#chats/$entity`, ...formatGraphChat(existingChat) },
          201,
        );
      }
    }

    const now = new Date().toISOString();
    const chatId = generateChatId(
      chatType,
      resolvedUsers.map((u) => u.user.oid),
    );
    const tenantId = resolvedUsers[0]?.user.tenant_id ?? DEFAULT_TENANT_ID;

    const chat = ms().chats.insert({
      chat_id: chatId,
      chat_type: chatType,
      topic: chatType === "oneOnOne" ? null : topic,
      tenant_id: tenantId,
      last_updated_at: now,
    });

    for (const { user, roles } of resolvedUsers) {
      ms().chatMembers.insert({
        member_id: randomUUID(),
        chat_id: chatId,
        user_oid: user.oid,
        display_name: user.name,
        email: user.email,
        roles,
      });
    }

    return c.json({ "@odata.context": `${baseUrl}/v1.0/$metadata#chats/$entity`, ...formatGraphChat(chat) }, 201);
  });

  app.get("/v1.0/chats/:chatId", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const caller = resolveGraphCaller(c, store, ms());
    if (caller instanceof Response) return caller;
    const chat = requireChatAccess(c, ms(), caller, c.req.param("chatId"));
    if (chat instanceof Response) return chat;
    return c.json({ "@odata.context": `${baseUrl}/v1.0/$metadata#chats/$entity`, ...formatGraphChat(chat) });
  });

  app.patch("/v1.0/chats/:chatId", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const caller = resolveGraphCaller(c, store, ms());
    if (caller instanceof Response) return caller;
    const chat = requireChatAccess(c, ms(), caller, c.req.param("chatId"));
    if (chat instanceof Response) return chat;
    const body = await readJsonObject(c);
    if (!body) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
    const updated = ms().chats.update(chat.id, {
      topic: typeof body.topic === "string" ? body.topic : chat.topic,
      last_updated_at: new Date().toISOString(),
    });
    return c.json(formatGraphChat(updated!));
  });

  app.get("/v1.0/chats/:chatId/members", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const caller = resolveGraphCaller(c, store, ms());
    if (caller instanceof Response) return caller;
    const chat = requireChatAccess(c, ms(), caller, c.req.param("chatId"));
    if (chat instanceof Response) return chat;
    const members = ms()
      .chatMembers.findBy("chat_id", chat.chat_id)
      .map((m) => formatGraphMember(m, chat.tenant_id));
    return c.json(odataCollectionResponse(c, baseUrl, `chats('${chat.chat_id}')/members`, members));
  });

  app.post("/v1.0/chats/:chatId/members", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const caller = resolveGraphCaller(c, store, ms());
    if (caller instanceof Response) return caller;
    const chat = requireChatAccess(c, ms(), caller, c.req.param("chatId"));
    if (chat instanceof Response) return chat;
    if (chat.chat_type === "oneOnOne") {
      return graphError(c, 400, "BadRequest", "Cannot modify members of a oneOnOne chat.");
    }
    const body = await readJsonObject(c);
    if (!body) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
    const userRef = extractUserRefFromMemberPayload(body);
    if (!userRef) return graphError(c, 400, "BadRequest", "user@odata.bind or userId is required.");
    const user = resolveUserRef(ms(), userRef);
    if (!user) return graphError(c, 404, "NotFound", `User '${userRef}' not found.`);

    const existing = ms()
      .chatMembers.findBy("chat_id", chat.chat_id)
      .find((m) => m.user_oid === user.oid);
    if (existing) return c.json(formatGraphMember(existing, chat.tenant_id), 201);

    const roles = Array.isArray(body.roles) ? body.roles.filter((r): r is string => typeof r === "string") : [];
    const member = ms().chatMembers.insert({
      member_id: randomUUID(),
      chat_id: chat.chat_id,
      user_oid: user.oid,
      display_name: user.name,
      email: user.email,
      roles,
    });
    return c.json(formatGraphMember(member, chat.tenant_id), 201);
  });

  app.delete("/v1.0/chats/:chatId/members/:membershipId", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const caller = resolveGraphCaller(c, store, ms());
    if (caller instanceof Response) return caller;
    const chat = requireChatAccess(c, ms(), caller, c.req.param("chatId"));
    if (chat instanceof Response) return chat;
    if (chat.chat_type === "oneOnOne") {
      return graphError(c, 400, "BadRequest", "Cannot modify members of a oneOnOne chat.");
    }
    const member = ms()
      .chatMembers.findBy("chat_id", chat.chat_id)
      .find((m) => m.member_id === c.req.param("membershipId"));
    if (!member) return graphError(c, 404, "NotFound", "Chat member not found.");
    ms().chatMembers.delete(member.id);
    return c.body(null, 204);
  });

  app.get("/v1.0/chats/:chatId/messages", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const caller = resolveGraphCaller(c, store, ms());
    if (caller instanceof Response) return caller;
    const chat = requireChatAccess(c, ms(), caller, c.req.param("chatId"));
    if (chat instanceof Response) return chat;

    const messages = ms()
      .teamsMessages.findBy("chat_id", chat.chat_id)
      .sort(compareMessagesNewestFirst)
      .map(formatGraphMessage);

    return c.json(odataCollectionResponse(c, baseUrl, `chats('${chat.chat_id}')/messages`, messages));
  });

  app.post("/v1.0/chats/:chatId/messages", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const caller = resolveGraphCaller(c, store, ms());
    if (caller instanceof Response) return caller;
    const chat = requireChatAccess(c, ms(), caller, c.req.param("chatId"));
    if (chat instanceof Response) return chat;

    const raw = await readJsonObject(c);
    if (!raw) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
    const parsed = parseMessageBody(raw);
    if (!parsed) return graphError(c, 400, "BadRequest", "body.content or attachments is required.");

    const author = getMessageAuthor(c, store, ms());
    const now = new Date().toISOString();
    const messageId = generateMessageId();
    const msg = ms().teamsMessages.insert({
      message_id: messageId,
      scope_type: "chat",
      chat_id: chat.chat_id,
      reply_to_id: null,
      message_type: "message",
      subject: parsed.subject,
      body: parsed.body,
      ...author,
      attachments: parsed.attachments,
      mentions: parsed.mentions,
      reactions: [],
      deleted: false,
      last_modified_at: null,
      last_edited_at: null,
      etag: `"${messageId}"`,
    });

    ms().chats.update(chat.id, { last_updated_at: now });
    dispatchGraphChangeNotifications(store, msg, "created");

    return c.json(
      {
        "@odata.context": `${baseUrl}/v1.0/$metadata#chats('${chat.chat_id}')/messages/$entity`,
        ...formatGraphMessage(msg),
      },
      201,
    );
  });

  app.get("/v1.0/chats/:chatId/messages/:messageId", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const caller = resolveGraphCaller(c, store, ms());
    if (caller instanceof Response) return caller;
    const chat = requireChatAccess(c, ms(), caller, c.req.param("chatId"));
    if (chat instanceof Response) return chat;
    const msg = ms()
      .teamsMessages.findBy("chat_id", chat.chat_id)
      .find((m) => m.message_id === c.req.param("messageId"));
    if (!msg) return graphError(c, 404, "NotFound", "Message not found.");
    return c.json(formatGraphMessage(msg));
  });

  app.patch("/v1.0/chats/:chatId/messages/:messageId", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const caller = resolveGraphCaller(c, store, ms());
    if (caller instanceof Response) return caller;
    const chat = requireChatAccess(c, ms(), caller, c.req.param("chatId"));
    if (chat instanceof Response) return chat;
    const msg = ms()
      .teamsMessages.findBy("chat_id", chat.chat_id)
      .find((m) => m.message_id === c.req.param("messageId"));
    if (!msg) return graphError(c, 404, "NotFound", "Message not found.");

    const raw = await readJsonObject(c);
    if (!raw) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
    const updated = updateMessageRecord(ms(), store, msg, raw);
    return patchMessageResponse(c, store, updated);
  });

  app.post("/v1.0/chats/:chatId/messages/:messageId/softDelete", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const caller = resolveGraphCaller(c, store, ms());
    if (caller instanceof Response) return caller;
    const chat = requireChatAccess(c, ms(), caller, c.req.param("chatId"));
    if (chat instanceof Response) return chat;
    const msg = ms()
      .teamsMessages.findBy("chat_id", chat.chat_id)
      .find((m) => m.message_id === c.req.param("messageId"));
    if (!msg) return graphError(c, 404, "NotFound", "Message not found.");

    const now = new Date().toISOString();
    const updated = ms().teamsMessages.update(msg.id, {
      deleted: true,
      body: { contentType: "html", content: "" },
      last_modified_at: now,
      etag: `"${generateMessageId()}"`,
    })!;
    dispatchGraphChangeNotifications(store, updated, "deleted");
    return c.body(null, 204);
  });

  app.get("/v1.0/subscriptions", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const subs = ms().subscriptions.all().map(formatGraphSubscription);
    return c.json(odataCollectionResponse(c, baseUrl, "subscriptions", subs));
  });

  app.post("/v1.0/subscriptions", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const body = await readJsonObject(c);
    if (!body) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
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

    const validationToken = randomBytes(16).toString("hex");
    let targetUrl: string;
    try {
      const target = new URL(notificationUrl);
      target.searchParams.set("validationToken", validationToken);
      targetUrl = target.toString();
    } catch {
      return graphError(c, 400, "InvalidRequest", "Invalid notificationUrl.");
    }

    const valRes = await postValidatedCallback(store, targetUrl, {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
      timeoutMs: 5000,
      maxResponseBytes: MAX_VALIDATION_RESPONSE_BYTES,
      description: "notificationUrl",
    });
    if (!valRes.ok) {
      if (valRes.kind === "validation") {
        return graphError(c, 400, "InvalidRequest", valRes.error);
      }
      return graphError(c, 400, "ValidationError", `Subscription validation request failed: ${valRes.error}`);
    }
    if (valRes.status < 200 || valRes.status >= 300 || valRes.text.trim() !== validationToken) {
      return graphError(
        c,
        400,
        "ValidationError",
        "Subscription validation request failed. Notification endpoint must return HTTP 200 with the validationToken.",
      );
    }

    const acting = resolveActingUser(c, store);
    const sub = ms().subscriptions.insert({
      subscription_id: randomUUID(),
      resource,
      change_type: changeType,
      notification_url: notificationUrl,
      client_state: typeof body.clientState === "string" ? body.clientState : undefined,
      expiration_date_time: expirationDateTime,
      creator_oid: acting?.oid,
      tenant_id: acting?.tenant_id ?? DEFAULT_TENANT_ID,
    });

    return c.json(
      { "@odata.context": `${baseUrl}/v1.0/$metadata#subscriptions/$entity`, ...formatGraphSubscription(sub) },
      201,
    );
  });

  app.patch("/v1.0/subscriptions/:id", async (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const sub = ms().subscriptions.findOneBy("subscription_id", c.req.param("id"));
    if (!sub) return graphError(c, 404, "ResourceNotFound", "Subscription not found.");
    const body = await readJsonObject(c);
    if (!body) return graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
    if (typeof body.expirationDateTime === "string") {
      const expMs = Date.parse(body.expirationDateTime);
      if (!Number.isFinite(expMs) || expMs <= Date.now()) {
        return graphError(c, 400, "InvalidRequest", "expirationDateTime must be a valid future ISO 8601 timestamp.");
      }
    }
    const updated = ms().subscriptions.update(sub.id, {
      expiration_date_time:
        typeof body.expirationDateTime === "string" ? body.expirationDateTime : sub.expiration_date_time,
    });
    return c.json(formatGraphSubscription(updated!));
  });

  app.delete("/v1.0/subscriptions/:id", (c) => {
    const denied = requireMicrosoftAuth(c);
    if (denied) return denied;
    const sub = ms().subscriptions.findOneBy("subscription_id", c.req.param("id"));
    if (!sub) return graphError(c, 404, "ResourceNotFound", "Subscription not found.");
    ms().subscriptions.delete(sub.id);
    return c.body(null, 204);
  });
}

function updateMessageRecord(
  ms: MicrosoftStore,
  store: RouteContext["store"],
  msg: MicrosoftTeamsMessage,
  raw: Record<string, unknown>,
): MicrosoftTeamsMessage {
  const now = new Date().toISOString();
  const nextBody =
    raw.body && typeof raw.body === "object"
      ? {
          contentType: ((raw.body as Record<string, unknown>).contentType === "html" ? "html" : "text") as
            | "text"
            | "html",
          content:
            typeof (raw.body as Record<string, unknown>).content === "string"
              ? ((raw.body as Record<string, unknown>).content as string)
              : msg.body.content,
        }
      : msg.body;

  const updated = ms.teamsMessages.update(msg.id, {
    subject: typeof raw.subject === "string" ? raw.subject : msg.subject,
    body: nextBody,
    attachments: Array.isArray(raw.attachments)
      ? (raw.attachments.filter((a) => a && typeof a === "object") as Array<Record<string, unknown>>)
      : msg.attachments,
    last_modified_at: now,
    last_edited_at: now,
    etag: `"${generateMessageId()}"`,
  })!;

  dispatchGraphChangeNotifications(store, updated, "updated");
  return updated;
}

function patchMessageResponse(c: Context, store: RouteContext["store"], updated: MicrosoftTeamsMessage) {
  const token = c.req.header("Authorization")?.match(/^Bearer\s+(\S+)\s*$/i)?.[1];
  const isAppToken = token ? findAccessToken(store, token)?.tokenType === "application" : false;
  if (isAppToken) {
    return c.json(formatGraphMessage(updated));
  }
  return c.body(null, 204);
}
