import { randomBytes, randomUUID } from "crypto";
import type { Context } from "@emulators/core";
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

/** Sorts Teams messages newest-first by lastModifiedDateTime, breaking ties with the monotonic etag sequence. */
export function compareMessagesNewestFirst(a: MicrosoftTeamsMessage, b: MicrosoftTeamsMessage): number {
  const timeDiff = Date.parse(b.last_modified_at ?? b.created_at) - Date.parse(a.last_modified_at ?? a.created_at);
  if (timeDiff !== 0) return timeDiff;
  const seqA = Number(a.etag.replace(/^"|"$/g, ""));
  const seqB = Number(b.etag.replace(/^"|"$/g, ""));
  return (Number.isFinite(seqB) ? seqB : Number(b.message_id)) - (Number.isFinite(seqA) ? seqA : Number(a.message_id));
}

/** Returns a Microsoft Graph-shaped error response. */
export function graphError(c: Context, status: 400 | 401 | 403 | 404 | 409, code: string, message: string) {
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
  const from = msg.from_bot_id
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

/** Builds an OData collection response with optional $top / $skiptoken pagination. */
export function odataCollectionResponse(
  c: Context,
  baseUrl: string,
  contextSuffix: string,
  items: Array<Record<string, unknown>>,
): Record<string, unknown> {
  const topRaw = c.req.query("$top");
  const skipRaw = c.req.query("$skiptoken");
  const top = topRaw ? Math.max(1, Math.min(100, Number.parseInt(topRaw, 10) || 50)) : undefined;
  const skip = skipRaw ? Math.max(0, Number.parseInt(skipRaw, 10) || 0) : 0;

  const sliced = top !== undefined ? items.slice(skip, skip + top) : items.slice(skip);
  const nextSkip = skip + sliced.length;
  const hasMore = top !== undefined && nextSkip < items.length;

  let nextLink: string | undefined;
  if (hasMore) {
    const url = new URL(c.req.url);
    url.searchParams.set("$top", String(top));
    url.searchParams.set("$skiptoken", String(nextSkip));
    nextLink = `${baseUrl}${url.pathname}${url.search}`;
  }

  return {
    "@odata.context": `${baseUrl}/v1.0/$metadata#${contextSuffix}`,
    "@odata.count": items.length,
    value: sliced,
    ...(nextLink ? { "@odata.nextLink": nextLink } : {}),
  };
}
