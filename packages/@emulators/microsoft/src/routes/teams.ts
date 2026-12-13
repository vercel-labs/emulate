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
  isChatMember,
  normalizeODataPath,
  odataCollectionResponse,
  parseSubscriptionResource,
  readJsonBody,
  resolveTeamRef,
  resolveUserRef,
  sortMessagesNewestFirst,
} from "../helpers.js";
import {
  dispatchGraphChangeNotifications,
  MAX_VALIDATION_RESPONSE_BYTES,
  postValidatedCallback,
} from "../notifications.js";
import { getMicrosoftStore, isMicrosoftStrictScopes, type MicrosoftStore } from "../store.js";
import { canonicalScope, findAccessToken, GRAPH_DEFAULT_SCOPE } from "../tokens.js";

type Store = RouteContext["store"];
type Handler = (c: Context) => Response | Promise<Response>;
type CallerHandler = (c: Context, caller: GraphCaller) => Response | Promise<Response>;
type ChannelHandler = (c: Context, channel: MicrosoftChannel, caller: GraphCaller) => Response | Promise<Response>;
type ChatHandler = (c: Context, chat: MicrosoftChat, caller: GraphCaller) => Response | Promise<Response>;
type TeamHandler = (c: Context, team: MicrosoftTeam, caller: GraphCaller) => Response | Promise<Response>;
type Method = "get" | "post" | "patch" | "delete";
type MemberRoles = { user: MicrosoftUser; roles: string[] };
type InitialMembers =
  | { ok: true; members: MemberRoles[] }
  | { ok: false; unknownUserRef: string }
  | { ok: false; response: Response };
type AnyMember = Parameters<typeof formatGraphMember>[0];
type MessageTarget =
  | { scope: "channel"; teamId: string; channelId: string; replyTo?: MicrosoftTeamsMessage }
  | { scope: "chat"; chat: MicrosoftChat };

type GraphCaller = (
  | { tokenType: "application"; clientId: string; tenantId: string }
  | { tokenType: "delegated"; user: MicrosoftUser; clientId: string; tenantId: string }
) & { scopes?: string[]; roles: string[] };

const CHANNEL_MESSAGE_APP_EDIT_SCOPES = ["ChannelMessage.UpdatePolicyViolation.All", "Group.ReadWrite.All"];

const CHAT_MESSAGE_APP_EDIT_SCOPES = ["Chat.UpdatePolicyViolation.All", "Chat.ReadWrite.All"];

const CHANNEL_SUBSCRIPTION_SCOPES = ["ChannelMessage.Read.All"];

const CHAT_ALL_SUBSCRIPTION_ROLES = ["Chat.Read.All"];

const CHAT_SUBSCRIPTION_SCOPES = ["Chat.Read", "Chat.ReadWrite", "ChatMessage.Read"];

const CHANNEL_SUBSCRIPTION_ROLES = ["ChannelMessage.Read.All", "ChannelMessage.Read.Group"];

const CHAT_SUBSCRIPTION_ROLES = ["Chat.Read.All", "ChatMessage.Read.Chat"];

const USER_CHAT_SUBSCRIPTION_SCOPES = ["Chat.Read", "Chat.ReadWrite"];

const USER_CHAT_SUBSCRIPTION_ROLES = ["Chat.Read.All", "Chat.ReadWrite.All"];

const inFlightSubscriptions = new WeakMap<Store, Set<string>>();

function inFlightSubscriptionKeys(store: Store): Set<string> {
  let keys = inFlightSubscriptions.get(store);
  if (!keys) {
    keys = new Set();
    inFlightSubscriptions.set(store, keys);
  }
  return keys;
}

function normalizeChangeType(value: string): string {
  return value
    .split(",")
    .map((type) => type.trim().toLowerCase())
    .sort()
    .join(",");
}

function findDuplicateSubscription(
  ms: MicrosoftStore,
  caller: GraphCaller,
  resource: string,
  normalizedChanges: string,
) {
  return ms.subscriptions.all().find((subscription) => {
    const expires = Date.parse(subscription.expiration_date_time);
    if (Number.isFinite(expires) && expires <= Date.now()) return false;
    return (
      subscription.tenant_id === caller.tenantId &&
      subscription.owner_client_id === caller.clientId &&
      canonicalSubscriptionResource(subscription.resource) === canonicalSubscriptionResource(resource) &&
      normalizeChangeType(subscription.change_type) === normalizedChanges
    );
  });
}

function duplicateSubscriptionError(c: Context, subscription: MicrosoftSubscription): Response {
  return graphError(
    c,
    409,
    "Conflict",
    `Subscription Id ${subscription.subscription_id} already exists for the requested combination.`,
  );
}

function requireSameTenant(c: Context, caller: GraphCaller, resourceTenantId: string | undefined): Response | null {
  if (caller.clientId === "__permissive__" || !resourceTenantId || resourceTenantId === caller.tenantId) return null;
  return graphError(c, 403, "ErrorAccessDenied", "Access to resources in another tenant is denied.");
}

function extractUserRefFromMemberPayload(entry: Record<string, unknown>): string | undefined {
  if (typeof entry.userId === "string" && entry.userId) return entry.userId;
  if (typeof entry.email === "string" && entry.email) return entry.email;
  const bind = entry["user@odata.bind"];
  if (typeof bind !== "string" || !bind) return undefined;
  const parenMatch = bind.match(/\/users\(['"]?([^'")]+)['"]?\)/i);
  if (parenMatch?.[1]) return parenMatch[1];
  const slashMatch = bind.match(/\/users\/([^/?#]+)$/i);
  return slashMatch?.[1] ?? bind;
}

function resolveInitialMembers(
  c: Context,
  ms: MicrosoftStore,
  caller: GraphCaller,
  rawMembers: unknown,
  { defaultRoles = [], ensureOwner = true }: { defaultRoles?: string[]; ensureOwner?: boolean } = {},
): InitialMembers {
  const members: MemberRoles[] = [];
  for (const entry of Array.isArray(rawMembers) ? rawMembers : []) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const ref = extractUserRefFromMemberPayload(record);
    if (!ref) continue;
    const user = resolveUserRef(ms, ref);
    if (!user) return { ok: false, unknownUserRef: ref };
    if (members.some((member) => member.user.oid === user.oid)) continue;
    const roles = Array.isArray(record.roles)
      ? record.roles.filter((role): role is string => typeof role === "string")
      : [...defaultRoles];
    members.push({ user, roles });
  }
  const fallback = caller.tokenType === "delegated" ? caller.user : undefined;
  if (members.length === 0 && fallback) members.push({ user: fallback, roles: ["owner"] });
  const first = members[0];
  if (ensureOwner && first && !members.some((member) => member.roles.includes("owner"))) {
    members[0] = { user: first.user, roles: ["owner", ...first.roles] };
  }
  for (const member of members) {
    const denied = requireSameTenant(c, caller, member.user.tenant_id);
    if (denied) return { ok: false, response: denied };
  }
  return { ok: true, members };
}

function objectList(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter((item) => item && typeof item === "object") : [];
}

function parseMessageBody(raw: Record<string, unknown>) {
  const rawBody = raw.body && typeof raw.body === "object" ? (raw.body as Record<string, unknown>) : null;
  if (!rawBody) return null;
  const content = typeof rawBody.content === "string" ? rawBody.content : "";
  const attachments = objectList(raw.attachments);
  if (!content && attachments.length === 0) return null;
  return {
    subject: typeof raw.subject === "string" ? raw.subject : null,
    body: { contentType: rawBody.contentType === "html" ? ("html" as const) : ("text" as const), content },
    attachments,
    mentions: objectList(raw.mentions),
  };
}

function getJoinedTeamsForUser(ms: MicrosoftStore, user: MicrosoftUser) {
  const teamIds = new Set(ms.teamMembers.findBy("user_oid", user.oid).map((member) => member.team_id));
  return ms.teams.all().filter((team) => teamIds.has(team.team_id));
}

function sameTenantTeams(caller: GraphCaller, teams: MicrosoftTeam[]): MicrosoftTeam[] {
  return caller.clientId === "__permissive__" ? teams : teams.filter((team) => team.tenant_id === caller.tenantId);
}

function getChatsForUser(ms: MicrosoftStore, user: MicrosoftUser) {
  const chatIds = new Set(ms.chatMembers.findBy("user_oid", user.oid).map((member) => member.chat_id));
  return ms.chats.all().filter((chat) => chatIds.has(chat.chat_id));
}

function resolveGraphCaller(c: Context, store: Store, ms: MicrosoftStore): GraphCaller | Response {
  const presented = bearerToken(c);
  const issued = presented ? findAccessToken(store, presented) : undefined;
  if (issued) {
    if (issued.audience !== "graph" || issued.botAppId) {
      return graphError(c, 403, "ErrorAccessDenied", "A Microsoft Graph token is required.");
    }
    if (issued.tokenType === "application") {
      return {
        tokenType: "application",
        clientId: issued.clientId,
        tenantId: issued.tenantId,
        scopes: issued.scopes,
        roles: issued.roles,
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
      roles: issued.roles,
    };
  }
  if (isMicrosoftStrictScopes(store)) {
    return graphError(c, 401, "InvalidAuthenticationToken", "The access token is invalid.");
  }
  const fallback = resolveActingUser(c, store);
  if (!fallback) return graphError(c, 401, "InvalidAuthenticationToken", "The access token is invalid.");
  return {
    tokenType: "delegated",
    user: fallback,
    clientId: "__permissive__",
    tenantId: fallback.tenant_id,
    roles: [],
  };
}

function delegatedUser(c: Context, caller: GraphCaller): MicrosoftUser | Response {
  return caller.tokenType === "delegated"
    ? caller.user
    : graphError(c, 403, "Authorization_RequestDenied", "Delegated user token is required for /me endpoints.");
}

function withCaller(c: Context, store: Store, handler: CallerHandler): Response | Promise<Response> {
  const caller = resolveGraphCaller(c, store, getMicrosoftStore(store));
  return caller instanceof Response ? caller : handler(c, caller);
}

/** Resolves the caller and a channel the caller may access. */
function requireChannelAccess(
  c: Context,
  store: Store,
  ms: MicrosoftStore,
  teamId: string,
  channelId: string,
): { channel: MicrosoftChannel; caller: GraphCaller } | Response {
  const caller = resolveGraphCaller(c, store, ms);
  if (caller instanceof Response) return caller;
  const channel = findChannel(ms, teamId, channelId);
  if (!channel) return graphError(c, 404, "NotFound", "Channel not found.");
  const tenantDenied = requireSameTenant(c, caller, teamTenantId(ms, teamId));
  if (tenantDenied) return tenantDenied;
  if (caller.tokenType === "delegated" && !isChannelMember(ms, channel, caller.user.oid)) {
    return graphError(c, 403, "ErrorAccessDenied", "The user is not a member of this channel.");
  }
  return { channel, caller };
}

/** Resolves the caller and a chat the caller may access. */
function requireChatAccess(
  c: Context,
  store: Store,
  ms: MicrosoftStore,
  chatId: string,
): { chat: MicrosoftChat; caller: GraphCaller } | Response {
  const caller = resolveGraphCaller(c, store, ms);
  if (caller instanceof Response) return caller;
  const chat = ms.chats.findOneBy("chat_id", chatId);
  if (!chat) return graphError(c, 404, "NotFound", "Chat not found.");
  const tenantDenied = requireSameTenant(c, caller, chat.tenant_id);
  if (tenantDenied) return tenantDenied;
  if (caller.tokenType === "delegated" && !isChatMember(ms, chatId, caller.user.oid)) {
    return graphError(c, 403, "ErrorAccessDenied", "The user is not a member of the chat.");
  }
  return { chat, caller };
}

/** Resolves the caller and team, requiring an owner or member role for delegated tokens. */
function requireTeamRole(
  c: Context,
  store: Store,
  ms: MicrosoftStore,
  teamId: string,
  role: "owner" | "member",
): { team: MicrosoftTeam; caller: GraphCaller } | Response {
  const caller = resolveGraphCaller(c, store, ms);
  if (caller instanceof Response) return caller;
  const team = ms.teams.findOneBy("team_id", teamId);
  if (!team) return graphError(c, 404, "NotFound", "Team not found.");
  const tenantDenied = requireSameTenant(c, caller, team.tenant_id);
  if (tenantDenied) return tenantDenied;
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

function channelMemberIsOwner(ms: MicrosoftStore, channel: MicrosoftChannel, oid: string): boolean {
  return channelMembersFor(ms, channel).some((member) => member.user_oid === oid && member.roles.includes("owner"));
}

function requireChannelOwner(
  c: Context,
  ms: MicrosoftStore,
  channel: MicrosoftChannel,
  caller: GraphCaller,
): Response | null {
  if (caller.tokenType !== "delegated") return null;
  return channelMemberIsOwner(ms, channel, caller.user.oid)
    ? null
    : graphError(c, 403, "ErrorAccessDenied", "Channel owner permissions are required for this operation.");
}

function requireMessageAuthor(c: Context, caller: GraphCaller, message: MicrosoftTeamsMessage): Response | null {
  if (caller.tokenType === "delegated" && message.from_user_oid !== caller.user.oid) {
    return graphError(c, 403, "ErrorAccessDenied", "Only the message author can modify or delete this message.");
  }
  return null;
}

function requireMessageEditScope(
  c: Context,
  store: Store,
  caller: GraphCaller,
  message: MicrosoftTeamsMessage,
): Response | null {
  if (caller.tokenType !== "application") return null;
  if (caller.roles.length === 0 && !isMicrosoftStrictScopes(store)) return null;
  const allowed = message.scope_type === "chat" ? CHAT_MESSAGE_APP_EDIT_SCOPES : CHANNEL_MESSAGE_APP_EDIT_SCOPES;
  const granted = new Set(caller.roles.map(canonicalScope));
  return allowed.some((scope) => granted.has(canonicalScope(scope)))
    ? null
    : graphError(c, 403, "Authorization_RequestDenied", "Insufficient privileges to complete the operation.");
}

function requireApplicationRoles(c: Context, store: Store, caller: GraphCaller, allowed: string[]): Response | null {
  if (caller.tokenType !== "application") return null;
  if (caller.roles.length === 0 && !isMicrosoftStrictScopes(store)) return null;
  const granted = new Set(caller.roles.map(canonicalScope));
  return allowed.some((scope) => granted.has(canonicalScope(scope)))
    ? null
    : graphError(c, 403, "Authorization_RequestDenied", "Insufficient privileges to complete the operation.");
}

function requireDelegatedScopes(c: Context, store: Store, caller: GraphCaller, allowed: string[]): Response | null {
  if (caller.tokenType !== "delegated" || !isMicrosoftStrictScopes(store) || !caller.scopes) return null;
  const granted = new Set(caller.scopes.map(canonicalScope));
  return allowed.some((scope) => granted.has(canonicalScope(scope)))
    ? null
    : graphError(c, 403, "Authorization_RequestDenied", "Insufficient privileges to complete the operation.");
}

function standardChannelMembersError(c: Context): Response {
  return graphError(
    c,
    400,
    "BadRequest",
    "Cannot modify members of a standard channel; membership is inherited from the team.",
  );
}

function oneOnOneMembersError(c: Context): Response {
  return graphError(c, 400, "BadRequest", "Cannot modify members of a oneOnOne chat.");
}

function findChannelMessage(ms: MicrosoftStore, teamId: string, channelId: string, messageId: string) {
  return ms.teamsMessages
    .findBy("channel_id", channelId)
    .find((message) => message.team_id === teamId && message.message_id === messageId && message.reply_to_id === null);
}

function findChannelReply(ms: MicrosoftStore, channel: MicrosoftChannel, parentId: string, replyId: string) {
  const match = (message: MicrosoftTeamsMessage) =>
    message.team_id === channel.team_id && message.reply_to_id === parentId && message.message_id === replyId;
  return ms.teamsMessages.findBy("channel_id", channel.channel_id).find(match);
}

function findChatMessage(ms: MicrosoftStore, chatId: string, messageId: string) {
  return ms.teamsMessages.findBy("chat_id", chatId).find((message) => message.message_id === messageId);
}

function isChannelMember(ms: MicrosoftStore, channel: MicrosoftChannel, oid: string): boolean {
  return channelMembersFor(ms, channel).some((member) => member.user_oid === oid);
}

function isTeamMember(ms: MicrosoftStore, teamId: string, userOid: string): boolean {
  return ms.teamMembers.findBy("team_id", teamId).some((member) => member.user_oid === userOid);
}

function teamTenantId(ms: MicrosoftStore, teamId: string): string {
  return ms.teams.findOneBy("team_id", teamId)?.tenant_id ?? DEFAULT_TENANT_ID;
}

/** Finds a channel scoped to its team. */
function findChannel(ms: MicrosoftStore, teamId: string, channelId: string) {
  return ms.channels.findBy("team_id", teamId).find((channel) => channel.channel_id === channelId);
}

function findTeam(
  c: Context,
  ms: MicrosoftStore,
  caller: GraphCaller,
  teamId = c.req.param("teamId"),
): MicrosoftTeam | Response {
  const team = ms.teams.findOneBy("team_id", teamId);
  if (!team) return graphError(c, 404, "NotFound", "Team not found.");
  const denied = requireSameTenant(c, caller, team.tenant_id);
  return denied ?? team;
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

function requireSubscription(c: Context, ms: MicrosoftStore, caller: GraphCaller): MicrosoftSubscription | Response {
  const subscription = ms.subscriptions.findOneBy("subscription_id", c.req.param("id"));
  if (!subscription) return graphError(c, 404, "ResourceNotFound", "Subscription not found.");
  if (!subscriptionBelongsToCaller(subscription, caller)) {
    return graphError(c, 403, "ErrorAccessDenied", "The subscription belongs to another caller.");
  }
  return subscription;
}

function authorizeSubscriptionResource(
  c: Context,
  store: Store,
  ms: MicrosoftStore,
  caller: GraphCaller,
  resource: string,
): Response | null {
  const parsed = parseSubscriptionResource(resource);
  if (!parsed) return graphError(c, 400, "InvalidRequest", "Unsupported subscription resource.");

  if (parsed.aggregate === "all") {
    if (caller.tokenType === "delegated") {
      return graphError(c, 403, "ErrorAccessDenied", "Delegated tokens cannot subscribe to tenant-wide message feeds.");
    }
    return requireApplicationRoles(
      c,
      store,
      caller,
      parsed.kind === "channel" ? CHANNEL_SUBSCRIPTION_SCOPES : CHAT_ALL_SUBSCRIPTION_ROLES,
    );
  }

  if (parsed.aggregate === "user") {
    const user = resolveUserRef(ms, parsed.userId);
    if (!user) return graphError(c, 404, "NotFound", "User not found.");
    const denied = requireSameTenant(c, caller, user.tenant_id);
    if (denied) return denied;
    if (caller.tokenType === "delegated") {
      if (user.oid !== caller.user.oid) {
        return graphError(c, 403, "ErrorAccessDenied", "Access is denied. Check credentials and try again.");
      }
      const granted = new Set((caller.scopes ?? []).map(canonicalScope));
      return USER_CHAT_SUBSCRIPTION_SCOPES.some((scope) => granted.has(canonicalScope(scope)))
        ? null
        : graphError(c, 403, "Authorization_RequestDenied", "Insufficient privileges to complete the operation.");
    }
    return requireApplicationRoles(c, store, caller, USER_CHAT_SUBSCRIPTION_ROLES);
  }

  if (parsed.kind === "channel") {
    const team = resolveTeamRef(ms, parsed.teamId);
    if (!team) return graphError(c, 404, "NotFound", "Team not found.");
    const teamDenied = requireSameTenant(c, caller, team.tenant_id);
    if (teamDenied) return teamDenied;
    const channel = findChannel(ms, parsed.teamId, parsed.channelId);
    if (!channel) return graphError(c, 404, "NotFound", "Channel not found.");
    if (caller.tokenType === "delegated") {
      if (!isChannelMember(ms, channel, caller.user.oid)) {
        return graphError(c, 403, "ErrorAccessDenied", "The user is not a member of the channel.");
      }
      return requireDelegatedScopes(c, store, caller, [...CHANNEL_SUBSCRIPTION_SCOPES, GRAPH_DEFAULT_SCOPE]);
    }
    return requireApplicationRoles(c, store, caller, CHANNEL_SUBSCRIPTION_ROLES);
  }

  const chat = ms.chats.findOneBy("chat_id", parsed.chatId);
  if (!chat) return graphError(c, 404, "NotFound", "Chat not found.");
  const chatDenied = requireSameTenant(c, caller, chat.tenant_id);
  if (chatDenied) return chatDenied;
  if (caller.tokenType === "delegated") {
    if (!isChatMember(ms, chat.chat_id, caller.user.oid)) {
      return graphError(c, 403, "ErrorAccessDenied", "The user is not a member of the chat.");
    }
    return requireDelegatedScopes(c, store, caller, [...CHAT_SUBSCRIPTION_SCOPES, GRAPH_DEFAULT_SCOPE]);
  }
  return requireApplicationRoles(c, store, caller, CHAT_SUBSCRIPTION_ROLES);
}

function visibleChannel(ms: MicrosoftStore, channel: MicrosoftChannel, caller: GraphCaller): boolean {
  if (caller.tokenType === "application" || channel.membership_type === "standard") return true;
  return isChannelMember(ms, channel, caller.user.oid);
}

type MemberTarget =
  | { kind: "team"; teamId: string; tenantId: string }
  | { kind: "channel"; teamId: string; channelId: string; tenantId: string }
  | { kind: "chat"; chatId: string; tenantId: string };

const ALLOWED_NON_OWNER_CHAT_ROLES = new Set(["guest"]);

function addConversationMember(
  c: Context,
  caller: GraphCaller,
  ms: MicrosoftStore,
  target: MemberTarget,
  body: Record<string, unknown>,
) {
  const userRef = extractUserRefFromMemberPayload(body);
  if (!userRef) return graphError(c, 400, "BadRequest", "user@odata.bind or userId is required.");
  const user = resolveUserRef(ms, userRef);
  if (!user) return graphError(c, 404, "NotFound", `User '${userRef}' not found.`);
  const tenantDenied = requireSameTenant(c, caller, user.tenant_id);
  if (tenantDenied) return tenantDenied;
  if (target.kind === "channel") {
    const channel = findChannel(ms, target.teamId, target.channelId);
    if (channel?.membership_type === "private" && !isTeamMember(ms, channel.team_id, user.oid)) {
      return graphError(c, 400, "BadRequest", "Private channel members must be members of the parent team.");
    }
  }
  let roles = Array.isArray(body.roles) ? body.roles.filter((role): role is string => typeof role === "string") : [];
  const rows: AnyMember[] =
    target.kind === "team"
      ? ms.teamMembers.findBy("team_id", target.teamId)
      : target.kind === "channel"
        ? ms.channelMembers.findBy("channel_id", target.channelId)
        : ms.chatMembers.findBy("chat_id", target.chatId);
  if (target.kind === "chat" && caller.tokenType !== "application") {
    const callerMember = rows.find((member) => member.user_oid === caller.user.oid);
    const callerIsOwner = callerMember?.roles.includes("owner") ?? false;
    if (!callerIsOwner) {
      if (roles.some((role) => !ALLOWED_NON_OWNER_CHAT_ROLES.has(role.toLowerCase()))) {
        return graphError(c, 403, "ErrorAccessDenied", "Only chat owners can assign owner or privileged roles.");
      }
      roles = roles.map((role) => role.toLowerCase());
    }
  }
  const existing = rows.find((member) => member.user_oid === user.oid);
  if (existing) return c.json(formatGraphMember(existing, target.tenantId), 201);
  const inserted =
    target.kind === "team"
      ? insertTeamMember(ms, target.teamId, user, roles)
      : target.kind === "channel"
        ? insertChannelMember(ms, { teamId: target.teamId, channelId: target.channelId }, user, roles)
        : insertChatMember(ms, target.chatId, user, roles);
  return c.json(formatGraphMember(inserted, target.tenantId), 201);
}

function removeMember<M extends AnyMember>(
  c: Context,
  rows: M[],
  membershipId: string,
  remove: (id: number) => void,
  missing: string,
): Response {
  const member = rows.find((entry) => entry.member_id === membershipId);
  if (!member) return graphError(c, 404, "NotFound", missing);
  remove(member.id);
  return c.body(null, 204);
}

function ensureNotLastOwner(
  c: Context,
  memberships: Array<{ roles: string[] }>,
  target: { roles: string[] },
): Response | null {
  if (!target.roles.includes("owner")) return null;
  if (memberships.filter((member) => member.roles.includes("owner")).length <= 1) {
    return graphError(c, 400, "BadRequest", "Cannot remove the last owner.");
  }
  return null;
}

function softDeleteMessage(store: Store, ms: MicrosoftStore, message: MicrosoftTeamsMessage): void {
  const updated = ms.teamsMessages.update(message.id, {
    deleted: true,
    body: { contentType: "html", content: "" },
    last_modified_at: new Date().toISOString(),
    etag: `"${generateMessageId()}"`,
  })!;
  dispatchGraphChangeNotifications(store, updated, "deleted");
}

async function editMessage(
  c: Context,
  store: Store,
  ms: MicrosoftStore,
  caller: GraphCaller,
  message: MicrosoftTeamsMessage,
) {
  if (message.deleted) return graphError(c, 400, "BadRequest", "Cannot update a deleted message.");
  if (caller.tokenType === "application") {
    const denied = requireMessageEditScope(c, store, caller, message);
    if (denied) return denied;
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    const keys = Object.keys(body);
    const policyViolation = body.policyViolation;
    const policyOnly =
      keys.length === 1 &&
      keys[0] === "policyViolation" &&
      (policyViolation === null || (typeof policyViolation === "object" && !Array.isArray(policyViolation)));
    if (!policyOnly) {
      return graphError(
        c,
        403,
        "ErrorAccessDenied",
        "Application permissions can only update the policyViolation property of a chatMessage.",
      );
    }
    return c.json(
      formatGraphMessage(
        updateMessagePolicyViolation(ms, store, message, policyViolation as Record<string, unknown> | null),
      ),
    );
  }

  const denied = requireMessageAuthor(c, caller, message);
  if (denied) return denied;
  const body = await readJsonBody(c);
  if (body instanceof Response) return body;
  if ("policyViolation" in body) {
    return graphError(
      c,
      403,
      "ErrorAccessDenied",
      "Delegated permissions cannot update the policyViolation property of a chatMessage.",
    );
  }
  return patchMessageResponse(c, store, updateMessageRecord(ms, store, message, body));
}

function softDeleteTargetMessage(
  c: Context,
  store: Store,
  ms: MicrosoftStore,
  caller: GraphCaller,
  message: MicrosoftTeamsMessage,
): Response {
  if (caller.tokenType === "application") {
    return graphError(c, 403, "ErrorAccessDenied", "Application permissions are not supported for softDelete.");
  }
  const denied = requireMessageAuthor(c, caller, message);
  if (denied) return denied;
  softDeleteMessage(store, ms, message);
  return c.body(null, 204);
}

function listPagedMessages(c: Context, baseUrl: string, resource: string, rows: MicrosoftTeamsMessage[]) {
  return c.json(odataCollectionResponse(c, baseUrl, resource, sortMessagesNewestFirst(rows), formatGraphMessage));
}

interface MessageSortKey {
  time: number;
  sequence: number;
}

function messageSortKey(message: MicrosoftTeamsMessage): MessageSortKey {
  const time = Date.parse(message.last_modified_at ?? message.created_at);
  const etagSequence = Number(message.etag.replace(/^"|"$/g, ""));
  return {
    time: Number.isFinite(time) ? time : 0,
    sequence: Number.isFinite(etagSequence) ? etagSequence : Number(message.message_id),
  };
}

function compareSortKeysNewestFirst(a: MessageSortKey, b: MessageSortKey): number {
  return b.time - a.time || b.sequence - a.sequence;
}

/** Sorts root channel messages newest-first by the last modification of their whole reply chain. */
function sortChannelMessagesByReplyChain(channelMessages: MicrosoftTeamsMessage[]): MicrosoftTeamsMessage[] {
  const latestByRoot = new Map<string, MessageSortKey>();
  for (const message of channelMessages) {
    const rootId = message.reply_to_id ?? message.message_id;
    const key = messageSortKey(message);
    const current = latestByRoot.get(rootId);
    if (!current || compareSortKeysNewestFirst(key, current) < 0) latestByRoot.set(rootId, key);
  }
  return channelMessages
    .filter((message) => message.reply_to_id === null)
    .sort((a, b) => compareSortKeysNewestFirst(latestByRoot.get(a.message_id)!, latestByRoot.get(b.message_id)!));
}

function listMembers(c: Context, baseUrl: string, suffix: string, members: AnyMember[], tenantId: string) {
  return c.json(odataCollectionResponse(c, baseUrl, suffix, members, (member) => formatGraphMember(member, tenantId)));
}

async function createMessage(
  c: Context,
  store: Store,
  baseUrl: string,
  caller: GraphCaller,
  target: MessageTarget,
): Promise<Response> {
  if (caller.tokenType === "application") {
    return graphError(
      c,
      403,
      "ErrorAccessDenied",
      "Application permissions are not supported for sending Teams messages. Use delegated permissions or a Bot Framework bot.",
    );
  }
  const body = await readJsonBody(c);
  if (body instanceof Response) return body;
  const parsed = parseMessageBody(body);
  if (!parsed) return graphError(c, 400, "BadRequest", "body.content or attachments is required.");
  const ms = getMicrosoftStore(store);
  const message = insertTeamsMessage(ms, {
    message_id: generateMessageId(),
    scope_type: target.scope,
    ...(target.scope === "chat"
      ? { chat_id: target.chat.chat_id }
      : { team_id: target.teamId, channel_id: target.channelId }),
    reply_to_id: target.scope === "channel" ? (target.replyTo?.message_id ?? null) : null,
    subject: parsed.subject,
    body: parsed.body,
    from_user_oid: caller.user.oid,
    from_display_name: caller.user.name,
    attachments: parsed.attachments,
    mentions: parsed.mentions,
  });
  if (target.scope === "chat") ms.chats.update(target.chat.id, { last_updated_at: new Date().toISOString() });
  dispatchGraphChangeNotifications(store, message, "created");
  const thread =
    target.scope === "channel" && target.replyTo ? `/messages('${target.replyTo.message_id}')/replies` : "";
  const resource =
    target.scope === "chat"
      ? `chats('${target.chat.chat_id}')/messages/$entity`
      : `teams('${target.teamId}')/channels('${target.channelId}')${thread || "/messages"}/$entity`;
  return odataEntity(c, baseUrl, resource, formatGraphMessage(message), 201);
}

function validExpiration(value: string): boolean {
  const expMs = Date.parse(value);
  return Number.isFinite(expMs) && expMs > Date.now();
}

function withValidationToken(c: Context, notificationUrl: string, token: string): string | Response {
  try {
    const target = new URL(notificationUrl);
    target.searchParams.set("validationToken", token);
    return target.toString();
  } catch {
    return graphError(c, 400, "InvalidRequest", "Invalid notificationUrl.");
  }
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

/** Registers Microsoft Graph Teams, Channels, Chats, Messages, and Subscriptions routes. */
export function teamsRoutes(ctx: RouteContext): void {
  const { app, store, baseUrl } = ctx;
  const ms = () => getMicrosoftStore(store);

  function route(method: Method, path: string, handler: Handler): void {
    if (method === "get") app.get(path, authed(handler));
    else if (method === "post") app.post(path, authed(handler));
    else if (method === "patch") app.patch(path, authed(handler));
    else app.delete(path, authed(handler));
  }

  const asCaller = (method: Method, path: string, handler: CallerHandler) =>
    route(method, path, (c) => withCaller(c, store, handler));

  const asChannel = (method: Method, path: string, handler: ChannelHandler) =>
    route(method, path, (c) => {
      const access = requireChannelAccess(c, store, ms(), c.req.param("teamId"), c.req.param("channelId"));
      return access instanceof Response ? access : handler(c, access.channel, access.caller);
    });

  const asChat = (method: Method, path: string, handler: ChatHandler) =>
    route(method, path, (c) => {
      const access = requireChatAccess(c, store, ms(), c.req.param("chatId"));
      return access instanceof Response ? access : handler(c, access.chat, access.caller);
    });

  const asTeam = (role: "owner" | "member", method: Method, path: string, handler: TeamHandler) =>
    route(method, path, (c) => {
      const access = requireTeamRole(c, store, ms(), c.req.param("teamId"), role);
      return access instanceof Response ? access : handler(c, access.team, access.caller);
    });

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

  asCaller("get", "/v1.0/me/joinedTeams", (c, caller) => {
    const user = delegatedUser(c, caller);
    if (user instanceof Response) return user;
    const teams = sameTenantTeams(caller, getJoinedTeamsForUser(ms(), user));
    return c.json(odataCollectionResponse(c, baseUrl, "teams", teams, formatGraphTeam));
  });

  asCaller("get", "/v1.0/users/:userId/joinedTeams", (c, caller) => {
    const user = resolveUserRef(ms(), c.req.param("userId"));
    if (!user) return graphError(c, 404, "Request_ResourceNotFound", "User not found.");
    const denied = requireSameTenant(c, caller, user.tenant_id);
    if (denied) return denied;
    const teams = sameTenantTeams(caller, getJoinedTeamsForUser(ms(), user));
    return c.json(odataCollectionResponse(c, baseUrl, "teams", teams, formatGraphTeam));
  });

  asCaller("get", "/v1.0/teams", (c, caller) =>
    c.json(odataCollectionResponse(c, baseUrl, "teams", sameTenantTeams(caller, ms().teams.all()), formatGraphTeam)),
  );

  asCaller("post", "/v1.0/teams", async (c, caller) => {
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
    if (!displayName) return graphError(c, 400, "BadRequest", "displayName is required.");
    const members = resolveInitialMembers(c, ms(), caller, body.members);
    if (!members.ok) {
      return "response" in members
        ? members.response
        : graphError(c, 404, "NotFound", `User '${members.unknownUserRef}' not found.`);
    }
    const teamId = randomUUID();
    ms().teams.insert({
      team_id: teamId,
      display_name: displayName,
      description: typeof body.description === "string" ? body.description : "",
      visibility: body.visibility === "private" ? "private" : "public",
      tenant_id:
        caller.clientId !== "__permissive__"
          ? caller.tenantId
          : (members.members[0]?.user.tenant_id ?? DEFAULT_TENANT_ID),
      is_archived: false,
    });
    const general = ms().channels.insert({
      channel_id: generateTeamsChannelId(),
      team_id: teamId,
      display_name: "General",
      description: "General channel",
      membership_type: "standard",
      is_archived: false,
      is_general: true,
    });
    for (const { user, roles } of members.members) {
      insertTeamMember(ms(), teamId, user, roles);
      insertChannelMember(ms(), { teamId, channelId: general.channel_id }, user, roles);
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
  });

  asCaller("get", "/v1.0/teams/:teamId/operations", (c, caller) => {
    const team = findTeam(c, ms(), caller);
    if (team instanceof Response) return team;
    return c.json(
      odataCollectionResponse(
        c,
        baseUrl,
        `teams('${team.team_id}')/operations`,
        ms().teamOperations.findBy("team_id", team.team_id),
        (operation) => formatGraphTeamOperation(operation, baseUrl),
      ),
    );
  });

  asCaller("get", "/v1.0/teams/:teamId/operations/:operationId", (c, caller) => {
    const team = findTeam(c, ms(), caller);
    if (team instanceof Response) return team;
    const operationId = c.req.param("operationId");
    const operation = ms()
      .teamOperations.findBy("team_id", team.team_id)
      .find((entry) => entry.operation_id === operationId);
    if (!operation) return graphError(c, 404, "NotFound", "Operation not found.");
    return c.json(formatGraphTeamOperation(operation, baseUrl));
  });

  asCaller("get", "/v1.0/teams/:teamId", (c, caller) => {
    const team = findTeam(c, ms(), caller);
    return team instanceof Response ? team : odataEntity(c, baseUrl, "teams/$entity", formatGraphTeam(team));
  });

  asTeam("owner", "patch", "/v1.0/teams/:teamId", async (c, team) => {
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    const next = {
      display_name: typeof body.displayName === "string" ? body.displayName : team.display_name,
      description: typeof body.description === "string" ? body.description : team.description,
      visibility: body.visibility === "private" || body.visibility === "public" ? body.visibility : team.visibility,
      is_archived: typeof body.isArchived === "boolean" ? body.isArchived : team.is_archived,
    };
    if (Object.entries(next).some(([key, value]) => value !== team[key as keyof typeof next])) {
      ms().teams.update(team.id, next);
    }
    return c.body(null, 204);
  });

  asCaller("get", "/v1.0/teams/:teamId/members", (c, caller) => {
    const team = findTeam(c, ms(), caller);
    if (team instanceof Response) return team;
    const members = ms().teamMembers.findBy("team_id", team.team_id);
    return listMembers(c, baseUrl, `teams('${team.team_id}')/members`, members, team.tenant_id);
  });

  asTeam("owner", "post", "/v1.0/teams/:teamId/members", async (c, team, caller) => {
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    return addConversationMember(
      c,
      caller,
      ms(),
      { kind: "team", teamId: team.team_id, tenantId: team.tenant_id },
      body,
    );
  });

  asTeam("owner", "delete", "/v1.0/teams/:teamId/members/:membershipId", (c, team) => {
    const membershipId = c.req.param("membershipId");
    const members = ms().teamMembers.findBy("team_id", team.team_id);
    const member = members.find((entry) => entry.member_id === membershipId);
    if (!member) return graphError(c, 404, "NotFound", "Team member not found.");
    const denied = ensureNotLastOwner(c, members, member);
    if (denied) return denied;
    const channelMembershipsToDelete: number[] = [];
    for (const channel of ms().channels.findBy("team_id", team.team_id)) {
      if (channel.membership_type === "standard") continue;
      const channelMembers = ms().channelMembers.findBy("channel_id", channel.channel_id);
      const targetChannelMember = channelMembers.find((entry) => entry.user_oid === member.user_oid);
      if (!targetChannelMember) continue;
      if (ensureNotLastOwner(c, channelMembers, targetChannelMember)) {
        return graphError(
          c,
          400,
          "BadRequest",
          `Cannot remove a team member who is the last owner of a ${channel.membership_type} channel.`,
        );
      }
      channelMembershipsToDelete.push(targetChannelMember.id);
    }
    ms().teamMembers.delete(member.id);
    for (const channelMemberId of channelMembershipsToDelete) {
      ms().channelMembers.delete(channelMemberId);
    }
    return c.body(null, 204);
  });

  asCaller("get", "/v1.0/teams/:teamId/channels", (c, caller) => {
    const team = findTeam(c, ms(), caller);
    if (team instanceof Response) return team;
    const channels = ms()
      .channels.findBy("team_id", team.team_id)
      .filter((channel) => visibleChannel(ms(), channel, caller));
    return c.json(
      odataCollectionResponse(c, baseUrl, `teams('${team.team_id}')/channels`, channels, formatGraphChannel),
    );
  });

  asTeam("member", "post", "/v1.0/teams/:teamId/channels", async (c, team, caller) => {
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
    if (!displayName) return graphError(c, 400, "BadRequest", "displayName is required.");
    const membershipType =
      body.membershipType === "private" || body.membershipType === "shared" ? body.membershipType : "standard";
    const initial = membershipType === "standard" ? null : resolveInitialMembers(c, ms(), caller, body.members);
    if (initial && !initial.ok) {
      return "response" in initial
        ? initial.response
        : graphError(c, 404, "NotFound", `User '${initial.unknownUserRef}' not found.`);
    }
    if (membershipType === "private") {
      const outsider = initial?.members.some((member) => !isTeamMember(ms(), team.team_id, member.user.oid));
      if (outsider) {
        return graphError(c, 400, "BadRequest", "Private channel members must be members of the parent team.");
      }
    }
    const channel = ms().channels.insert({
      channel_id: generateTeamsChannelId(),
      team_id: team.team_id,
      display_name: displayName,
      description: typeof body.description === "string" ? body.description : "",
      membership_type: membershipType,
      is_archived: false,
      is_general: false,
    });
    for (const { user, roles } of initial?.members ?? []) {
      insertChannelMember(ms(), { teamId: team.team_id, channelId: channel.channel_id }, user, roles);
    }
    return odataEntity(c, baseUrl, `teams('${team.team_id}')/channels/$entity`, formatGraphChannel(channel), 201);
  });

  asChannel("get", "/v1.0/teams/:teamId/channels/:channelId", (c, channel) =>
    odataEntity(c, baseUrl, `teams('${channel.team_id}')/channels/$entity`, formatGraphChannel(channel)),
  );

  asChannel("patch", "/v1.0/teams/:teamId/channels/:channelId", async (c, channel) => {
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    const displayName = typeof body.displayName === "string" ? body.displayName : channel.display_name;
    const description = typeof body.description === "string" ? body.description : channel.description;
    if (displayName !== channel.display_name || description !== channel.description) {
      ms().channels.update(channel.id, { display_name: displayName, description });
    }
    return c.body(null, 204);
  });

  asCaller("delete", "/v1.0/teams/:teamId/channels/:channelId", (c, caller) => {
    const team = findTeam(c, ms(), caller);
    if (team instanceof Response) return team;
    const channel = findChannel(ms(), team.team_id, c.req.param("channelId"));
    if (!channel) return graphError(c, 404, "NotFound", "Channel not found.");
    if (channel.is_general) return graphError(c, 400, "BadRequest", "General channel cannot be deleted.");
    if (caller.tokenType !== "application") {
      const isTeamOwner = ms()
        .teamMembers.findBy("team_id", team.team_id)
        .some((member) => member.user_oid === caller.user.oid && member.roles.includes("owner"));
      const isChannelOwner =
        channel.membership_type !== "standard" && channelMemberIsOwner(ms(), channel, caller.user.oid);
      if (!isTeamOwner && !isChannelOwner) {
        return graphError(c, 403, "ErrorAccessDenied", "Only owners can delete a channel.");
      }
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

  asChannel("get", "/v1.0/teams/:teamId/channels/:channelId/members", (c, channel) =>
    listMembers(
      c,
      baseUrl,
      `teams('${channel.team_id}')/channels('${channel.channel_id}')/members`,
      channelMembersFor(ms(), channel),
      teamTenantId(ms(), channel.team_id),
    ),
  );

  asChannel("post", "/v1.0/teams/:teamId/channels/:channelId/members", async (c, channel, caller) => {
    if (channel.membership_type === "standard") return standardChannelMembersError(c);
    const denied = requireChannelOwner(c, ms(), channel, caller);
    if (denied) return denied;
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    const target: MemberTarget = {
      kind: "channel",
      teamId: channel.team_id,
      channelId: channel.channel_id,
      tenantId: teamTenantId(ms(), channel.team_id),
    };
    return addConversationMember(c, caller, ms(), target, body);
  });

  asChannel("delete", "/v1.0/teams/:teamId/channels/:channelId/members/:membershipId", (c, channel, caller) => {
    if (channel.membership_type === "standard") return standardChannelMembersError(c);
    const denied = requireChannelOwner(c, ms(), channel, caller);
    if (denied) return denied;
    const members = ms().channelMembers.findBy("channel_id", channel.channel_id);
    const member = members.find((entry) => entry.member_id === c.req.param("membershipId"));
    if (!member) return graphError(c, 404, "NotFound", "Channel member not found.");
    const lastOwnerDenied = ensureNotLastOwner(c, members, member);
    if (lastOwnerDenied) return lastOwnerDenied;
    return removeMember(
      c,
      members,
      c.req.param("membershipId"),
      (id) => ms().channelMembers.delete(id),
      "Channel member not found.",
    );
  });

  asChannel("get", "/v1.0/teams/:teamId/channels/:channelId/messages", (c, channel) =>
    c.json(
      odataCollectionResponse(
        c,
        baseUrl,
        `teams('${channel.team_id}')/channels('${channel.channel_id}')/messages`,
        sortChannelMessagesByReplyChain(ms().teamsMessages.findBy("channel_id", channel.channel_id)),
        formatGraphMessage,
      ),
    ),
  );

  asChannel("post", "/v1.0/teams/:teamId/channels/:channelId/messages", (c, channel, caller) =>
    createMessage(c, store, baseUrl, caller, {
      scope: "channel",
      teamId: channel.team_id,
      channelId: channel.channel_id,
    }),
  );

  asChannel("get", "/v1.0/teams/:teamId/channels/:channelId/messages/:messageId", (c, channel) => {
    const message = findChannelMessage(ms(), channel.team_id, channel.channel_id, c.req.param("messageId"));
    if (!message) return graphError(c, 404, "NotFound", "Message not found.");
    const suffix = `teams('${message.team_id}')/channels('${message.channel_id}')/messages/$entity`;
    return odataEntity(c, baseUrl, suffix, formatGraphMessage(message));
  });

  asChannel("patch", "/v1.0/teams/:teamId/channels/:channelId/messages/:messageId", async (c, channel, caller) => {
    const message = findChannelMessage(ms(), channel.team_id, channel.channel_id, c.req.param("messageId"));
    if (!message) return graphError(c, 404, "NotFound", "Message not found.");
    return editMessage(c, store, ms(), caller, message);
  });

  asChannel("post", "/v1.0/teams/:teamId/channels/:channelId/messages/:messageId/softDelete", (c, channel, caller) => {
    const message = findChannelMessage(ms(), channel.team_id, channel.channel_id, c.req.param("messageId"));
    if (!message) return graphError(c, 404, "NotFound", "Message not found.");
    return softDeleteTargetMessage(c, store, ms(), caller, message);
  });

  asChannel("get", "/v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies", (c, channel) => {
    const parent = findChannelMessage(ms(), channel.team_id, channel.channel_id, c.req.param("messageId"));
    if (!parent) return graphError(c, 404, "NotFound", "Parent message not found.");
    const replies = ms()
      .teamsMessages.findBy("channel_id", channel.channel_id)
      .filter((message) => message.reply_to_id === parent.message_id);
    const suffix = `teams('${parent.team_id}')/channels('${parent.channel_id}')/messages('${parent.message_id}')/replies`;
    return listPagedMessages(c, baseUrl, suffix, replies);
  });

  asChannel("post", "/v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies", (c, channel, caller) => {
    const parent = findChannelMessage(ms(), channel.team_id, channel.channel_id, c.req.param("messageId"));
    if (!parent) return graphError(c, 404, "NotFound", "Parent message not found.");
    if (parent.deleted) return graphError(c, 400, "BadRequest", "Cannot reply to a deleted message.");
    return createMessage(c, store, baseUrl, caller, {
      scope: "channel",
      teamId: channel.team_id,
      channelId: channel.channel_id,
      replyTo: parent,
    });
  });

  asChannel("get", "/v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies/:replyId", (c, channel) => {
    const parent = findChannelMessage(ms(), channel.team_id, channel.channel_id, c.req.param("messageId"));
    if (!parent) return graphError(c, 404, "NotFound", "Parent message not found.");
    const reply = findChannelReply(ms(), channel, parent.message_id, c.req.param("replyId"));
    if (!reply) return graphError(c, 404, "NotFound", "Reply not found.");
    return c.json(formatGraphMessage(reply));
  });

  asChannel(
    "patch",
    "/v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies/:replyId",
    async (c, channel, caller) => {
      const parent = findChannelMessage(ms(), channel.team_id, channel.channel_id, c.req.param("messageId"));
      if (!parent) return graphError(c, 404, "NotFound", "Parent message not found.");
      const reply = findChannelReply(ms(), channel, parent.message_id, c.req.param("replyId"));
      if (!reply) return graphError(c, 404, "NotFound", "Reply not found.");
      return editMessage(c, store, ms(), caller, reply);
    },
  );

  asChannel(
    "post",
    "/v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies/:replyId/softDelete",
    (c, channel, caller) => {
      const parent = findChannelMessage(ms(), channel.team_id, channel.channel_id, c.req.param("messageId"));
      if (!parent) return graphError(c, 404, "NotFound", "Parent message not found.");
      const reply = findChannelReply(ms(), channel, parent.message_id, c.req.param("replyId"));
      if (!reply) return graphError(c, 404, "NotFound", "Reply not found.");
      return softDeleteTargetMessage(c, store, ms(), caller, reply);
    },
  );

  const sameTenantChats = (caller: GraphCaller, chats: MicrosoftChat[]) =>
    chats.filter((chat) => caller.clientId === "__permissive__" || chat.tenant_id === caller.tenantId);

  asCaller("get", "/v1.0/me/chats", (c, caller) => {
    const user = delegatedUser(c, caller);
    if (user instanceof Response) return user;
    return c.json(
      odataCollectionResponse(
        c,
        baseUrl,
        "chats",
        sameTenantChats(caller, getChatsForUser(ms(), user)),
        formatGraphChat,
      ),
    );
  });

  asCaller("get", "/v1.0/users/:userId/chats", (c, caller) => {
    const user = resolveUserRef(ms(), c.req.param("userId"));
    if (!user) return graphError(c, 404, "Request_ResourceNotFound", "User not found.");
    const denied = requireSameTenant(c, caller, user.tenant_id);
    if (denied) return denied;
    if (caller.tokenType === "delegated" && user.oid !== caller.user.oid) {
      return graphError(c, 403, "ErrorAccessDenied", "Access is denied. Check credentials and try again.");
    }
    return c.json(
      odataCollectionResponse(
        c,
        baseUrl,
        "chats",
        sameTenantChats(caller, getChatsForUser(ms(), user)),
        formatGraphChat,
      ),
    );
  });

  asCaller("get", "/v1.0/chats", (c, caller) => {
    const chats = sameTenantChats(
      caller,
      caller.tokenType === "delegated" ? getChatsForUser(ms(), caller.user) : ms().chats.all(),
    );
    return c.json(odataCollectionResponse(c, baseUrl, "chats", chats, formatGraphChat));
  });

  asCaller("post", "/v1.0/chats", async (c, caller) => {
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    const chatType = body.chatType === "group" ? "group" : body.chatType === "meeting" ? "meeting" : "oneOnOne";
    const topic = typeof body.topic === "string" ? body.topic : null;
    const resolved = resolveInitialMembers(c, ms(), caller, body.members, {
      defaultRoles: ["owner"],
      ensureOwner: false,
    });
    if (!resolved.ok) {
      return "response" in resolved
        ? resolved.response
        : graphError(c, 404, "NotFound", `User '${resolved.unknownUserRef}' not found.`);
    }
    const members = resolved.members;
    if (caller.tokenType === "delegated" && !members.some((member) => member.user.oid === caller.user.oid)) {
      return graphError(c, 403, "ErrorAccessDenied", "The signed-in user must be included in the chat members.");
    }
    const tenantId =
      caller.clientId !== "__permissive__" ? caller.tenantId : (members[0]?.user.tenant_id ?? DEFAULT_TENANT_ID);
    if (chatType === "oneOnOne" && members.length !== 2) {
      return graphError(c, 400, "BadRequest", "A oneOnOne chat requires exactly two distinct members.");
    }
    if (chatType === "oneOnOne") {
      const targetOids = new Set(members.map((entry) => entry.user.oid));
      const existing = ms()
        .chats.all()
        .find((chat) => {
          const chatMembers = ms().chatMembers.findBy("chat_id", chat.chat_id);
          return (
            chat.chat_type === "oneOnOne" &&
            !chat.bot_app_id &&
            chat.tenant_id === tenantId &&
            chatMembers.length === 2 &&
            chatMembers.every((member) => targetOids.has(member.user_oid))
          );
        });
      if (existing) {
        if (caller.tokenType === "delegated" && !isChatMember(ms(), existing.chat_id, caller.user.oid)) {
          return graphError(c, 403, "ErrorAccessDenied", "The signed-in user must be included in the chat members.");
        }
        return odataEntity(c, baseUrl, "chats/$entity", formatGraphChat(existing), 201);
      }
    }
    const chat = ms().chats.insert({
      chat_id: generateChatId(
        chatType,
        members.map((entry) => entry.user.oid),
      ),
      chat_type: chatType,
      topic: chatType === "oneOnOne" ? null : topic,
      tenant_id: tenantId,
      last_updated_at: new Date().toISOString(),
    });
    for (const { user, roles } of members) insertChatMember(ms(), chat.chat_id, user, roles);
    return odataEntity(c, baseUrl, "chats/$entity", formatGraphChat(chat), 201);
  });

  asChat("get", "/v1.0/chats/:chatId", (c, chat) => odataEntity(c, baseUrl, "chats/$entity", formatGraphChat(chat)));

  asChat("patch", "/v1.0/chats/:chatId", async (c, chat) => {
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    const topic = typeof body.topic === "string" ? body.topic : chat.topic;
    if (topic === chat.topic) return c.json(formatGraphChat(chat));
    const updated = ms().chats.update(chat.id, { topic, last_updated_at: new Date().toISOString() })!;
    return c.json(formatGraphChat(updated));
  });

  asChat("get", "/v1.0/chats/:chatId/members", (c, chat) =>
    listMembers(
      c,
      baseUrl,
      `chats('${chat.chat_id}')/members`,
      ms().chatMembers.findBy("chat_id", chat.chat_id),
      chat.tenant_id,
    ),
  );

  asChat("post", "/v1.0/chats/:chatId/members", async (c, chat, caller) => {
    if (chat.chat_type === "oneOnOne") return oneOnOneMembersError(c);
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    return addConversationMember(
      c,
      caller,
      ms(),
      { kind: "chat", chatId: chat.chat_id, tenantId: chat.tenant_id },
      body,
    );
  });

  asChat("delete", "/v1.0/chats/:chatId/members/:membershipId", (c, chat, caller) => {
    if (chat.chat_type === "oneOnOne") return oneOnOneMembersError(c);
    const members = ms().chatMembers.findBy("chat_id", chat.chat_id);
    const target = members.find((entry) => entry.member_id === c.req.param("membershipId"));
    if (!target) return graphError(c, 404, "NotFound", "Chat member not found.");
    if (caller.tokenType !== "application") {
      const callerMember = members.find((entry) => entry.user_oid === caller.user.oid);
      if (target.user_oid !== caller.user.oid && !callerMember?.roles.includes("owner")) {
        return graphError(c, 403, "ErrorAccessDenied", "Only chat owners can remove other chat members.");
      }
    }
    const denied = ensureNotLastOwner(c, members, target);
    if (denied) return denied;
    ms().chatMembers.delete(target.id);
    return c.body(null, 204);
  });

  asChat("get", "/v1.0/chats/:chatId/messages", (c, chat) =>
    listPagedMessages(
      c,
      baseUrl,
      `chats('${chat.chat_id}')/messages`,
      ms().teamsMessages.findBy("chat_id", chat.chat_id),
    ),
  );

  asChat("post", "/v1.0/chats/:chatId/messages", (c, chat, caller) =>
    createMessage(c, store, baseUrl, caller, { scope: "chat", chat }),
  );

  asChat("get", "/v1.0/chats/:chatId/messages/:messageId", (c, chat) => {
    const message = findChatMessage(ms(), chat.chat_id, c.req.param("messageId"));
    return message ? c.json(formatGraphMessage(message)) : graphError(c, 404, "NotFound", "Message not found.");
  });

  asChat("patch", "/v1.0/chats/:chatId/messages/:messageId", async (c, chat, caller) => {
    const message = findChatMessage(ms(), chat.chat_id, c.req.param("messageId"));
    if (!message) return graphError(c, 404, "NotFound", "Message not found.");
    return editMessage(c, store, ms(), caller, message);
  });

  asChat("post", "/v1.0/chats/:chatId/messages/:messageId/softDelete", (c, chat, caller) => {
    const message = findChatMessage(ms(), chat.chat_id, c.req.param("messageId"));
    if (!message) return graphError(c, 404, "NotFound", "Message not found.");
    return softDeleteTargetMessage(c, store, ms(), caller, message);
  });

  asCaller("post", "/v1.0/users/:userId/chats/:chatId/messages/:messageId/softDelete", (c, caller) => {
    const current = delegatedUser(c, caller);
    if (current instanceof Response) return current;
    const target = resolveUserRef(ms(), c.req.param("userId"));
    if (!target) return graphError(c, 404, "Request_ResourceNotFound", "User not found.");
    const tenantDenied = requireSameTenant(c, caller, target.tenant_id);
    if (tenantDenied) return tenantDenied;
    if (target.oid !== current.oid) {
      return graphError(c, 403, "ErrorAccessDenied", "Access is denied. Check credentials and try again.");
    }
    const access = requireChatAccess(c, store, ms(), c.req.param("chatId"));
    if (access instanceof Response) return access;
    if (!isChatMember(ms(), access.chat.chat_id, target.oid)) {
      return graphError(c, 403, "ErrorAccessDenied", "The user is not a member of the chat.");
    }
    const message = findChatMessage(ms(), access.chat.chat_id, c.req.param("messageId"));
    if (!message) return graphError(c, 404, "NotFound", "Message not found.");
    return softDeleteTargetMessage(c, store, ms(), caller, message);
  });

  asCaller("post", "/v1.0/me/chats/:chatId/messages/:messageId/softDelete", (c, caller) => {
    const current = delegatedUser(c, caller);
    if (current instanceof Response) return current;
    const access = requireChatAccess(c, store, ms(), c.req.param("chatId"));
    if (access instanceof Response) return access;
    const message = findChatMessage(ms(), access.chat.chat_id, c.req.param("messageId"));
    if (!message) return graphError(c, 404, "NotFound", "Message not found.");
    return softDeleteTargetMessage(c, store, ms(), caller, message);
  });

  asCaller("get", "/v1.0/subscriptions", (c, caller) => {
    const subscriptions = ms()
      .subscriptions.all()
      .filter((subscription) => subscriptionBelongsToCaller(subscription, caller));
    return c.json(odataCollectionResponse(c, baseUrl, "subscriptions", subscriptions, formatGraphSubscription));
  });

  asCaller("post", "/v1.0/subscriptions", async (c, caller) => {
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    const field = (name: string) => (typeof body[name] === "string" ? (body[name] as string).trim() : "");
    const resource = field("resource");
    const changeType = field("changeType");
    const notificationUrl = field("notificationUrl");
    const expirationDateTime = field("expirationDateTime");
    if (!resource || !changeType || !notificationUrl || !expirationDateTime) {
      return graphError(
        c,
        400,
        "InvalidRequest",
        "resource, changeType, notificationUrl, and expirationDateTime are required.",
      );
    }
    if (!validExpiration(expirationDateTime)) {
      return graphError(c, 400, "InvalidRequest", "expirationDateTime must be a valid future ISO 8601 timestamp.");
    }
    if (body.includeResourceData === true && (!field("encryptionCertificate") || !field("encryptionCertificateId"))) {
      return graphError(
        c,
        400,
        "InvalidRequest",
        "encryptionCertificate and encryptionCertificateId are required when includeResourceData is true.",
      );
    }
    const denied = authorizeSubscriptionResource(c, store, ms(), caller, resource);
    if (denied) return denied;
    const normalizedChanges = normalizeChangeType(changeType);
    const duplicate = findDuplicateSubscription(ms(), caller, resource, normalizedChanges);
    if (duplicate) return duplicateSubscriptionError(c, duplicate);
    const dedupeKey = `${caller.tenantId ?? ""}|${caller.clientId ?? ""}|${canonicalSubscriptionResource(resource)}|${normalizedChanges}`;
    const inFlight = inFlightSubscriptionKeys(store);
    if (inFlight.has(dedupeKey)) {
      return graphError(c, 409, "Conflict", "A subscription for the requested combination is already being created.");
    }
    inFlight.add(dedupeKey);
    try {
      const validationToken = randomBytes(16).toString("hex");
      const targetUrl = withValidationToken(c, notificationUrl, validationToken);
      if (targetUrl instanceof Response) return targetUrl;
      const validation = await postValidatedCallback(store, targetUrl, {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        timeoutMs: 5000,
        maxResponseBytes: MAX_VALIDATION_RESPONSE_BYTES,
        description: "notificationUrl",
      });
      if (!validation.ok) {
        if (validation.kind === "validation") return graphError(c, 400, "InvalidRequest", validation.error);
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
      const raced = findDuplicateSubscription(ms(), caller, resource, normalizedChanges);
      if (raced) return duplicateSubscriptionError(c, raced);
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
    } finally {
      inFlight.delete(dedupeKey);
    }
  });

  asCaller("patch", "/v1.0/subscriptions/:id", async (c, caller) => {
    const subscription = requireSubscription(c, ms(), caller);
    if (subscription instanceof Response) return subscription;
    const body = await readJsonBody(c);
    if (body instanceof Response) return body;
    if (typeof body.expirationDateTime === "string" && !validExpiration(body.expirationDateTime)) {
      return graphError(c, 400, "InvalidRequest", "expirationDateTime must be a valid future ISO 8601 timestamp.");
    }
    const expiration =
      typeof body.expirationDateTime === "string" ? body.expirationDateTime : subscription.expiration_date_time;
    return c.json(
      formatGraphSubscription(ms().subscriptions.update(subscription.id, { expiration_date_time: expiration })!),
    );
  });

  asCaller("delete", "/v1.0/subscriptions/:id", (c, caller) => {
    const subscription = requireSubscription(c, ms(), caller);
    if (subscription instanceof Response) return subscription;
    ms().subscriptions.delete(subscription.id);
    return c.body(null, 204);
  });
}

function updateMessagePolicyViolation(
  ms: MicrosoftStore,
  store: Store,
  message: MicrosoftTeamsMessage,
  policyViolation: Record<string, unknown> | null,
): MicrosoftTeamsMessage {
  const updated = ms.teamsMessages.update(message.id, {
    policy_violation: policyViolation,
    last_modified_at: new Date().toISOString(),
    etag: `"${generateMessageId()}"`,
  })!;
  dispatchGraphChangeNotifications(store, updated, "updated");
  return updated;
}

function updateMessageRecord(
  ms: MicrosoftStore,
  store: Store,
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
    attachments: Array.isArray(raw.attachments) ? objectList(raw.attachments) : message.attachments,
    last_modified_at: now,
    last_edited_at: now,
    etag: `"${generateMessageId()}"`,
  })!;
  dispatchGraphChangeNotifications(store, updated, "updated");
  return updated;
}

function patchMessageResponse(c: Context, store: Store, updated: MicrosoftTeamsMessage) {
  const token = bearerToken(c);
  const issued = token ? findAccessToken(store, token) : undefined;
  if (issued?.tokenType === "application" && issued.audience === "graph" && !issued.botAppId) {
    return c.json(formatGraphMessage(updated));
  }
  return c.body(null, 204);
}
