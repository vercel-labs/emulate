import { randomBytes, randomUUID } from "crypto";
import type { Context, InsertInput } from "@emulators/core";
import type {
  MicrosoftChannel,
  MicrosoftChannelMember,
  MicrosoftChat,
  MicrosoftChatMember,
  MicrosoftSubscription,
  MicrosoftTeam,
  MicrosoftTeamMember,
  MicrosoftTeamOperation,
  MicrosoftTeamsMessage,
  MicrosoftUser,
} from "./entities.js";
import type { MicrosoftStore } from "./store.js";

/** Default tenant ID used when none is configured. */
export const DEFAULT_TENANT_ID = "9188040d-6c67-4c5b-b112-36a304b66dad";

let lastMessageSeq = 0;

/** Generates a Microsoft-style object ID in UUID v4 format. */
export function generateOid(): string {
  return randomUUID();
}

/** Returns a non-secret UUID distinct from the incoming webhook capability id. */
export function generateWebhookSenderId(webhookId: string): string {
  let senderId = randomUUID();
  while (senderId === webhookId) senderId = randomUUID();
  return senderId;
}

/** Generates a Teams channel ID matching the 19:<hex>@thread.tacv2 format. */
export function generateTeamsChannelId(): string {
  return `19:${randomBytes(16).toString("hex")}@thread.tacv2`;
}

/** Generates a Teams chat ID for 1:1 or group chats. */
export function generateChatId(chatType: "oneOnOne" | "group" | "meeting", memberOids: string[] = []): string {
  if (chatType === "oneOnOne" && memberOids.length === 2) {
    const sorted = [...memberOids].sort();
    return `19:${sorted[0]}_${sorted[1]}@unq.gbl.spaces`;
  }
  return `19:${randomBytes(16).toString("hex")}@thread.v2`;
}

/** Generates a strictly increasing millisecond-string Teams message ID. */
export function generateMessageId(): string {
  const now = Date.now();
  lastMessageSeq = now > lastMessageSeq ? now : lastMessageSeq + 1;
  return String(lastMessageSeq);
}

/** Parses a Bot Framework conversation ID that may carry a `;messageid=` thread suffix. */
export function parseConversationRef(conversationId: string): { baseId: string; rootMessageId: string | null } {
  const idx = conversationId.indexOf(";messageid=");
  if (idx === -1) {
    return { baseId: conversationId, rootMessageId: null };
  }
  const baseId = conversationId.slice(0, idx);
  const rootMessageId = conversationId.slice(idx + ";messageid=".length).split(";")[0] || null;
  return { baseId, rootMessageId };
}

/** Parses a request body as a plain JSON object, returning null when missing, malformed, or non-object. */
export async function readJsonObject(c: Context): Promise<Record<string, unknown> | null> {
  const parsed: unknown = await c.req.json().catch(() => null);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}

/** Reads the authenticated token from the request context or Authorization header, matching core authMiddleware. */
export function bearerToken(c: Context): string {
  const ctxToken = c.get("authToken");
  if (typeof ctxToken === "string" && ctxToken.trim()) return ctxToken.trim();
  const authHeader = c.req.header("Authorization");
  return authHeader ? authHeader.replace(/^(Bearer|token)\s+/i, "").trim() : "";
}

/** Reads a strictly formatted `Bearer <token>` value from the Authorization header. */
export function strictBearerToken(c: Context): string | undefined {
  return c.req.header("Authorization")?.match(/^Bearer\s+(\S+)\s*$/i)?.[1];
}

/** Reads the request body as a JSON object, returning a Graph-shaped 400 response when it is not one. */
export async function readJsonBody(c: Context): Promise<Record<string, unknown> | Response> {
  return (await readJsonObject(c)) ?? graphError(c, 400, "BadRequest", "Request body must be a JSON object.");
}

/** Sorts Teams messages newest-first by lastModifiedDateTime, breaking ties with the monotonic etag sequence. */
export function compareMessagesNewestFirst(a: MicrosoftTeamsMessage, b: MicrosoftTeamsMessage): number {
  const timeDiff = Date.parse(b.last_modified_at ?? b.created_at) - Date.parse(a.last_modified_at ?? a.created_at);
  if (timeDiff !== 0) return timeDiff;
  const seqA = Number(a.etag.replace(/^"|"$/g, ""));
  const seqB = Number(b.etag.replace(/^"|"$/g, ""));
  return (Number.isFinite(seqB) ? seqB : Number(b.message_id)) - (Number.isFinite(seqA) ? seqA : Number(a.message_id));
}

/** Returns a newest-first copy of the messages, computing each sort key once. */
export function sortMessagesNewestFirst(messages: MicrosoftTeamsMessage[]): MicrosoftTeamsMessage[] {
  return messages
    .map((message) => {
      const sequence = Number(message.etag.replace(/^"|"$/g, ""));
      return {
        message,
        time: Date.parse(message.last_modified_at ?? message.created_at),
        sequence: Number.isFinite(sequence) ? sequence : Number(message.message_id),
      };
    })
    .sort((a, b) => {
      const timeDiff = b.time - a.time;
      return timeDiff !== 0 ? timeDiff : b.sequence - a.sequence;
    })
    .map((entry) => entry.message);
}

/** Returns a Microsoft Graph-shaped error response. */
export function graphError(
  c: Context,
  status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 422,
  code: string,
  message: string,
) {
  return c.json({ error: { code, message } }, status);
}

/** Resolves a user by oid, email, or preferred_username. */
export function resolveUserRef(ms: MicrosoftStore, ref: string): MicrosoftUser | undefined {
  return (
    ms.users.findOneBy("oid", ref) ?? ms.users.findOneBy("email", ref) ?? ms.users.findOneBy("preferred_username", ref)
  );
}

/** Resolves a team by team_id or display_name. */
export function resolveTeamRef(ms: MicrosoftStore, ref: string): MicrosoftTeam | undefined {
  return ms.teams.findOneBy("team_id", ref) ?? ms.teams.all().find((t) => t.display_name === ref);
}

/** Resolves a channel by channel_id (optionally scoped to a team) or display_name within a team. */
export function resolveChannelRef(
  ms: MicrosoftStore,
  channelRef: string,
  teamId?: string,
): MicrosoftChannel | undefined {
  if (teamId) {
    return ms.channels
      .findBy("team_id", teamId)
      .find((ch) => ch.channel_id === channelRef || ch.display_name === channelRef);
  }
  return ms.channels.findOneBy("channel_id", channelRef);
}

/** Returns the members of a channel, inheriting the team roster for standard channels. */
export function channelMembersFor(
  ms: MicrosoftStore,
  channel: MicrosoftChannel,
): MicrosoftTeamMember[] | MicrosoftChannelMember[] {
  return channel.membership_type === "standard"
    ? ms.teamMembers.findBy("team_id", channel.team_id)
    : ms.channelMembers.findBy("channel_id", channel.channel_id);
}

/** Returns true when the user is a member of the chat. */
export function isChatMember(ms: MicrosoftStore, chatId: string, userOid: string): boolean {
  return ms.chatMembers.findBy("chat_id", chatId).some((member) => member.user_oid === userOid);
}

/** Formats a MicrosoftUser into a Graph user resource. */
export function formatGraphUser(
  user: MicrosoftUser,
  baseUrl?: string,
  includeContext = false,
): Record<string, unknown> {
  return {
    ...(includeContext && baseUrl ? { "@odata.context": `${baseUrl}/v1.0/$metadata#users/$entity` } : {}),
    businessPhones: [],
    displayName: user.name,
    givenName: user.given_name,
    jobTitle: null,
    mail: user.email,
    mobilePhone: null,
    officeLocation: null,
    preferredLanguage: null,
    surname: user.family_name,
    userPrincipalName: user.preferred_username,
    id: user.oid,
  };
}

/** Formats a MicrosoftTeamOperation into a Graph teamsAsyncOperation resource. */
export function formatGraphTeamOperation(op: MicrosoftTeamOperation, baseUrl: string): Record<string, unknown> {
  return {
    "@odata.context": `${baseUrl}/v1.0/$metadata#teams('${op.team_id}')/operations/$entity`,
    id: op.operation_id,
    operationType: op.operation_type,
    createdDateTime: op.created_at,
    status: op.status,
    lastActionDateTime: op.last_action_at,
    attemptsCount: op.attempts_count,
    targetResourceId: op.team_id,
    targetResourceLocation: op.target_resource_location,
  };
}

/** Rewrites OData entity-key segments such as /teams('id') to /teams/id for Hono route matching. */
export function normalizeODataPath(pathname: string): string {
  return pathname.replace(
    /\/(teams|channels|messages|replies|chats|users|operations|subscriptions)\('([^']+)'\)/gi,
    (_full, entity: string, rawId: string) => {
      let decoded = rawId;
      try {
        decoded = decodeURIComponent(rawId);
      } catch {}
      return `/${entity}/${encodeURIComponent(decoded)}`;
    },
  );
}

/** Canonicalizes a subscription resource path so OData key segments compare as plain paths. */
export function canonicalSubscriptionResource(resource: string): string {
  return resource.replace(/^\/+/, "").replace(/\/?\((['"])([^'"]+)\1\)/g, "/$2");
}

/** A Graph change-notification resource the emulator accepts, narrowed to Teams channels and chats. */
export type ParsedSubscriptionResource =
  | { kind: "channel"; aggregate: "all" }
  | { kind: "channel"; aggregate: "none"; teamId: string; channelId: string }
  | { kind: "chat"; aggregate: "all" }
  | { kind: "chat"; aggregate: "none"; chatId: string }
  | { kind: "chat"; aggregate: "user"; userId: string };

/** Parses a subscription resource into one of the five supported Teams scopes, returning null otherwise. */
export function parseSubscriptionResource(resource: string): ParsedSubscriptionResource | null {
  const path = canonicalSubscriptionResource(resource);
  if (path === "teams/getAllMessages") return { kind: "channel", aggregate: "all" };

  const channelMessages = /^teams\/([^/]+)\/channels\/([^/]+)\/messages$/.exec(path);
  if (channelMessages) {
    return { kind: "channel", aggregate: "none", teamId: channelMessages[1]!, channelId: channelMessages[2]! };
  }

  if (path === "chats/getAllMessages") return { kind: "chat", aggregate: "all" };

  const chatMessages = /^chats\/([^/]+)\/messages$/.exec(path);
  if (chatMessages) return { kind: "chat", aggregate: "none", chatId: chatMessages[1]! };

  const userChats = /^users\/([^/]+)\/chats\/getAllMessages$/.exec(path);
  if (userChats) return { kind: "chat", aggregate: "user", userId: userChats[1]! };

  return null;
}

/** Formats a MicrosoftTeam into a Graph team resource. */
export function formatGraphTeam(team: MicrosoftTeam): Record<string, unknown> {
  return {
    id: team.team_id,
    createdDateTime: team.created_at,
    displayName: team.display_name,
    description: team.description,
    visibility: team.visibility,
    isArchived: team.is_archived,
    tenantId: team.tenant_id,
  };
}

/** Formats a MicrosoftChannel into a Graph channel resource. */
export function formatGraphChannel(channel: MicrosoftChannel): Record<string, unknown> {
  return {
    id: channel.channel_id,
    createdDateTime: channel.created_at,
    displayName: channel.display_name,
    description: channel.description,
    membershipType: channel.membership_type,
    isArchived: channel.is_archived,
  };
}

/** Formats a team, channel, or chat member into a Graph aadUserConversationMember resource. */
export function formatGraphMember(
  member: MicrosoftTeamMember | MicrosoftChannelMember | MicrosoftChatMember,
  tenantId: string,
): Record<string, unknown> {
  return {
    "@odata.type": "#microsoft.graph.aadUserConversationMember",
    id: member.member_id,
    roles: member.roles,
    displayName: member.display_name,
    userId: member.user_oid,
    email: member.email,
    tenantId,
  };
}

/** Formats a MicrosoftChat into a Graph chat resource. */
export function formatGraphChat(chat: MicrosoftChat): Record<string, unknown> {
  return {
    id: chat.chat_id,
    topic: chat.topic,
    createdDateTime: chat.created_at,
    lastUpdatedDateTime: chat.last_updated_at,
    chatType: chat.chat_type,
    tenantId: chat.tenant_id,
  };
}

/** Formats a MicrosoftTeamsMessage into a Graph chatMessage resource. */
export function formatGraphMessage(msg: MicrosoftTeamsMessage): Record<string, unknown> {
  const connectorId =
    msg.from_connector_id && !msg.from_connector_id.startsWith("webhook:") ? msg.from_connector_id : undefined;
  const from =
    connectorId !== undefined
      ? {
          application: {
            id: connectorId,
            displayName: msg.from_display_name,
            applicationIdentityType: "office365Connector",
          },
          user: null,
        }
      : msg.from_connector_id || msg.from_bot_id?.startsWith("webhook:")
        ? {
            application: {
              id: "",
              displayName: msg.from_display_name,
              applicationIdentityType: "office365Connector",
            },
            user: null,
          }
        : msg.from_bot_id
          ? {
              application: {
                id: msg.from_bot_id.replace(/^28:/, ""),
                displayName: msg.from_display_name,
                applicationIdentityType: "bot",
              },
              user: null,
            }
          : {
              user: {
                id: msg.from_user_oid ?? "",
                displayName: msg.from_display_name,
                userIdentityType: "aadUser",
              },
              application: null,
            };

  return {
    id: msg.message_id,
    replyToId: msg.reply_to_id,
    etag: msg.etag,
    messageType: msg.message_type,
    createdDateTime: msg.created_at,
    lastModifiedDateTime: msg.last_modified_at ?? msg.created_at,
    lastEditedDateTime: msg.last_edited_at,
    deletedDateTime: msg.deleted ? (msg.last_modified_at ?? msg.created_at) : null,
    subject: msg.subject,
    body: msg.body,
    from,
    attachments: msg.attachments,
    mentions: msg.mentions,
    policyViolation: msg.policy_violation ?? null,
    reactions: msg.reactions.map((r) => ({
      reactionType: r.reaction_type,
      createdDateTime: r.created_at,
      user: {
        user: {
          id: r.user_oid,
          userIdentityType: "aadUser",
        },
      },
    })),
    channelIdentity:
      msg.scope_type === "channel" && msg.team_id && msg.channel_id
        ? { teamId: msg.team_id, channelId: msg.channel_id }
        : null,
    chatId: msg.scope_type === "chat" ? (msg.chat_id ?? null) : null,
  };
}

/** Formats a MicrosoftSubscription into a Graph subscription resource. */
export function formatGraphSubscription(sub: MicrosoftSubscription): Record<string, unknown> {
  return {
    id: sub.subscription_id,
    resource: sub.resource,
    changeType: sub.change_type,
    clientState: sub.client_state ?? null,
    notificationUrl: sub.notification_url,
    expirationDateTime: sub.expiration_date_time,
    creatorId: sub.creator_oid ?? null,
  };
}

/** Inserts a team membership for the given user. */
export function insertTeamMember(
  ms: MicrosoftStore,
  teamId: string,
  user: MicrosoftUser,
  roles: string[],
): MicrosoftTeamMember {
  return ms.teamMembers.insert({
    member_id: randomUUID(),
    team_id: teamId,
    user_oid: user.oid,
    display_name: user.name,
    email: user.email,
    roles,
  });
}

/** Inserts a channel membership for the given user. */
export function insertChannelMember(
  ms: MicrosoftStore,
  scope: { teamId: string; channelId: string },
  user: MicrosoftUser,
  roles: string[],
): MicrosoftChannelMember {
  return ms.channelMembers.insert({
    member_id: randomUUID(),
    team_id: scope.teamId,
    channel_id: scope.channelId,
    user_oid: user.oid,
    display_name: user.name,
    email: user.email,
    roles,
  });
}

/** Inserts a chat membership for the given user. */
export function insertChatMember(
  ms: MicrosoftStore,
  chatId: string,
  user: MicrosoftUser,
  roles: string[],
): MicrosoftChatMember {
  return ms.chatMembers.insert({
    member_id: randomUUID(),
    chat_id: chatId,
    user_oid: user.oid,
    display_name: user.name,
    email: user.email,
    roles,
  });
}

type TeamsMessageFields = Omit<
  InsertInput<MicrosoftTeamsMessage>,
  "message_type" | "reactions" | "deleted" | "last_modified_at" | "last_edited_at" | "etag"
>;

/** Inserts a Teams message with the default message type, reactions, timestamps, and quoted message etag. */
export function insertTeamsMessage(ms: MicrosoftStore, fields: TeamsMessageFields): MicrosoftTeamsMessage {
  return ms.teamsMessages.insert({
    message_id: fields.message_id,
    scope_type: fields.scope_type,
    ...(fields.team_id !== undefined ? { team_id: fields.team_id } : {}),
    ...(fields.channel_id !== undefined ? { channel_id: fields.channel_id } : {}),
    ...(fields.chat_id !== undefined ? { chat_id: fields.chat_id } : {}),
    reply_to_id: fields.reply_to_id,
    message_type: "message",
    subject: fields.subject,
    body: fields.body,
    ...(fields.from_user_oid !== undefined ? { from_user_oid: fields.from_user_oid } : {}),
    ...(fields.from_bot_id !== undefined ? { from_bot_id: fields.from_bot_id } : {}),
    ...(fields.from_connector_id !== undefined ? { from_connector_id: fields.from_connector_id } : {}),
    from_display_name: fields.from_display_name,
    attachments: fields.attachments,
    mentions: fields.mentions,
    ...(fields.policy_violation !== undefined ? { policy_violation: fields.policy_violation } : {}),
    reactions: [],
    deleted: false,
    last_modified_at: null,
    last_edited_at: null,
    etag: `"${fields.message_id}"`,
  });
}

/** Builds an OData collection response with optional $top / $skiptoken pagination, mapping only the requested page. */
export function odataCollectionResponse<T, R = Record<string, unknown>>(
  c: Context,
  baseUrl: string,
  contextSuffix: string,
  items: T[],
  map?: (item: T) => R,
): Record<string, unknown> {
  const url = new URL(c.req.url);
  const topRaw = url.searchParams.get("$top");
  const skipRaw = url.searchParams.get("$skiptoken");
  const top = topRaw ? Math.max(1, Math.min(100, Number.parseInt(topRaw, 10) || 50)) : undefined;
  const skip = skipRaw ? Math.max(0, Number.parseInt(skipRaw, 10) || 0) : 0;

  const sliced = top !== undefined ? items.slice(skip, skip + top) : items.slice(skip);
  const nextSkip = skip + sliced.length;
  const hasMore = top !== undefined && nextSkip < items.length;

  let nextLink: string | undefined;
  if (hasMore) {
    url.searchParams.set("$top", String(top));
    url.searchParams.set("$skiptoken", String(nextSkip));
    nextLink = `${baseUrl}${url.pathname}${url.search}`;
  }

  return {
    "@odata.context": `${baseUrl}/v1.0/$metadata#${contextSuffix}`,
    "@odata.count": items.length,
    value: map ? sliced.map(map) : sliced,
    ...(nextLink ? { "@odata.nextLink": nextLink } : {}),
  };
}
