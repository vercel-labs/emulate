import { randomBytes } from "crypto";
import { isIP } from "node:net";
import type { Context } from "@emulators/core";
import type { ContentfulStatusCode } from "@emulators/core";
import type { Store } from "@emulators/core";
import type { WebhookEgressPolicy } from "@emulators/core";
import { getSlackStore } from "./store.js";
import type {
  SlackChannel,
  SlackEventSubscription,
  SlackFile,
  SlackFileShare,
  SlackJsonObject,
  SlackMessage,
  SlackScheduledMessage,
  SlackUser,
  SlackView,
} from "./entities.js";

export type SlackScopeRequirement = string | string[];

export const SLACK_MESSAGE_TEXT_LIMIT = 40_000;
export const SLACK_MESSAGE_TRUNCATED_WARNING = "message_truncated";

const SLACK_MESSAGE_TRUNCATED_MESSAGE = "[WARN] Your message was truncated but still posted";

export interface SlackResponseMetadata {
  warnings: string[];
  messages: string[];
}

export interface SlackMessageTextResult {
  text: string;
  warning?: typeof SLACK_MESSAGE_TRUNCATED_WARNING;
  responseMetadata?: SlackResponseMetadata;
}

let tsCounter = 0;

export type SlackRichMessageFieldName =
  | "blocks"
  | "attachments"
  | "metadata"
  | "mrkdwn"
  | "parse"
  | "link_names"
  | "unfurl_links"
  | "unfurl_media"
  | "username"
  | "icon_url"
  | "icon_emoji"
  | "bot_id"
  | "app_id"
  | "client_msg_id"
  | "reply_broadcast";

export type SlackRichMessageFields = Partial<Pick<SlackMessage, SlackRichMessageFieldName>>;

export interface SlackRichMessageParseResult {
  fields: SlackRichMessageFields;
  providedFields: SlackRichMessageFieldName[];
  error?: string;
}

interface ParsedField<T> {
  value?: T;
  error?: string;
}

export function generateSlackId(prefix: string): string {
  return prefix + randomBytes(5).toString("hex").toUpperCase();
}

export function generateTs(): string {
  const now = Math.floor(Date.now() / 1000);
  tsCounter++;
  return `${now}.${String(tsCounter).padStart(6, "0")}`;
}

export function slackOk<T extends Record<string, unknown>>(c: Context, data: T) {
  return c.json({ ok: true, ...data });
}

export function slackError(c: Context, error: string, status: ContentfulStatusCode = 200) {
  return c.json({ ok: false, error }, status);
}

export function normalizeSlackMessageText(text: string): SlackMessageTextResult {
  const characters = Array.from(text);
  if (characters.length <= SLACK_MESSAGE_TEXT_LIMIT) return { text };

  return {
    text: characters.slice(0, SLACK_MESSAGE_TEXT_LIMIT).join(""),
    warning: SLACK_MESSAGE_TRUNCATED_WARNING,
    responseMetadata: {
      warnings: [SLACK_MESSAGE_TRUNCATED_WARNING],
      messages: [SLACK_MESSAGE_TRUNCATED_MESSAGE],
    },
  };
}

export function slackMessageTextResponseMetadata(result: SlackMessageTextResult | undefined) {
  if (!result?.warning || !result.responseMetadata) return {};
  return {
    warning: result.warning,
    response_metadata: result.responseMetadata,
  };
}

export function isSlackStrictScopes(store: Store): boolean {
  return store.getData<boolean>("slack.strict_scopes") === true;
}

/**
 * Reads HTTP Basic client credentials, which the OAuth and OpenID token endpoints accept as the alternative to
 * client_id and client_secret arguments in the body. The scheme is matched case-insensitively, as RFC 7235 requires.
 */
export function parseSlackBasicAuth(value: string | undefined): { clientId: string; clientSecret: string } | undefined {
  const match = /^basic\s+/i.exec(value ?? "");
  if (!match) return undefined;
  try {
    const decoded = Buffer.from(value!.slice(match[0].length), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    if (separator < 0) return undefined;
    return {
      clientId: decoded.slice(0, separator),
      clientSecret: decoded.slice(separator + 1),
    };
  } catch {
    return undefined;
  }
}

export function requireSlackScopes(c: Context, store: Store, requirements: SlackScopeRequirement[]) {
  if (!isSlackStrictScopes(store)) return undefined;

  const provided = slackGrantedScopes(c);
  const providedSet = new Set(provided);
  const missing = requirements.filter((requirement) => {
    if (Array.isArray(requirement)) {
      return !requirement.some((scope) => providedSet.has(scope));
    }
    return !providedSet.has(requirement);
  });

  if (missing.length === 0) return undefined;

  return c.json({
    ok: false,
    error: "missing_scope",
    needed: missing.map((requirement) => (Array.isArray(requirement) ? requirement.join("|") : requirement)).join(","),
    provided: provided.join(","),
  });
}

export function hasSlackScope(c: Context, scope: string): boolean {
  return slackGrantedScopes(c).includes(scope);
}

/**
 * Returns the scopes the calling credential grants. The auth middleware and the Slack token record both record them,
 * and Slack reports the same list in the `X-OAuth-Scopes` header and in the `provided` field of a `missing_scope` error.
 */
export function slackGrantedScopes(c: Context): string[] {
  return c.get("authScopes") ?? c.get("authUser")?.scopes ?? [];
}

/** Slack scope names are ASCII identifiers, so anything else cannot be a scope and cannot go in a header value. */
const SLACK_SCOPE_NAME = /^[A-Za-z0-9._:-]+$/;

/**
 * Builds the `X-OAuth-Scopes` value Slack sends: the granted scope names, comma separated. Entries that are not scope
 * names are left out, so a malformed seed value cannot turn a valid response into a header write error.
 */
export function slackScopeHeaderValue(scopes: string[]): string | undefined {
  const names = scopes.filter((scope) => SLACK_SCOPE_NAME.test(scope));
  return names.length > 0 ? names.join(",") : undefined;
}

/** Reports a request's granted scopes in `X-OAuth-Scopes`. Setting the header never changes the response status or body. */
export function setSlackScopesHeader(c: Context, scopes: string[]): void {
  const value = slackScopeHeaderValue(scopes);
  if (!value) return;
  try {
    c.header("X-OAuth-Scopes", value);
  } catch {
    // A response that can no longer take headers keeps its status and body: the scope list is only metadata.
  }
}

export function slackConversationReadScope(ch: SlackChannel): string {
  if (ch.is_im) return "im:read";
  if (ch.is_mpim) return "mpim:read";
  if (ch.is_private) return "groups:read";
  return "channels:read";
}

export function slackConversationHistoryScope(ch: SlackChannel): string {
  if (ch.is_im) return "im:history";
  if (ch.is_mpim) return "mpim:history";
  if (ch.is_private) return "groups:history";
  return "channels:history";
}

export function slackConversationWriteScope(ch: SlackChannel): SlackScopeRequirement {
  if (ch.is_im) return "im:write";
  if (ch.is_mpim) return "mpim:write";
  if (ch.is_private) return "groups:write";
  return ["channels:manage", "channels:write"];
}

export function slackConversationJoinScope(ch: SlackChannel): SlackScopeRequirement {
  if (ch.is_private) return "groups:write";
  return ["channels:join", "channels:write"];
}

const MAX_SLACK_TS_LENGTH = 32;

/** Parses a Slack timestamp into integer microseconds, so time bounds compare exactly instead of through floating point. */
export function slackTsMicros(ts: string): bigint | undefined {
  if (ts.length > MAX_SLACK_TS_LENGTH) return undefined;
  const match = /^(\d{1,15})(?:\.(\d{1,6}))?$/.exec(ts.trim());
  if (!match) return undefined;
  return BigInt(match[1]) * 1_000_000n + BigInt((match[2] ?? "").padEnd(6, "0"));
}

/** Finds the Slack user behind an authenticated token, matching the user id first and the display name second. */
export function getSlackAuthUser(store: Store, authUser: { login: string }): SlackUser | undefined {
  const ss = getSlackStore(store);
  return ss.users.findOneBy("user_id", authUser.login) ?? ss.users.findOneBy("name", authUser.login);
}

/** Returns the identifiers a channel member list may use for a user: the user id and the display name. */
export function slackMemberAliases(user: SlackUser | undefined, userId: string): Set<string> {
  return new Set([userId, user?.name].filter((value): value is string => Boolean(value)));
}

/** Returns the stored member entry for a user, accepting either the user id or the display name. */
export function findSlackChannelMember(
  channel: SlackChannel,
  user: SlackUser | undefined,
  userId: string,
): string | undefined {
  const aliases = slackMemberAliases(user, userId);
  return channel.members.find((member) => aliases.has(member));
}

/** Reports whether a user belongs to a channel, accepting either the user id or the display name. */
export function isSlackChannelMember(channel: SlackChannel, user: SlackUser | undefined, userId: string): boolean {
  return findSlackChannelMember(channel, user, userId) !== undefined;
}

/** A conversation is readable when it is public or the caller is a member, which covers private channels, DMs, and MPIMs. */
export function canReadSlackConversation(channel: SlackChannel, user: SlackUser | undefined, userId: string): boolean {
  return !channel.is_private || isSlackChannelMember(channel, user, userId);
}

/**
 * Reads Slack request arguments. Query arguments are part of the request unless a caller opts out with
 * `includeQuery: false`, which an endpoint that must not accept credentials or codes in a URL uses.
 */
export async function parseSlackBody(
  c: Context,
  options: { includeQuery?: boolean } = {},
): Promise<Record<string, unknown>> {
  const query = options.includeQuery === false ? {} : Object.fromEntries(new URL(c.req.url).searchParams.entries());
  // Slack rejects a GET or HEAD body. Query arguments are the whole request.
  if (c.req.method === "GET" || c.req.method === "HEAD") return query;

  const contentType = c.req.header("Content-Type") ?? "";
  const rawText = await c.req.text();
  // Body values win when the same argument is also in the query string.
  return { ...query, ...parseSlackEncodedBody(contentType, rawText) };
}

function parseSlackEncodedBody(contentType: string, rawText: string): Record<string, unknown> {
  if (contentType.includes("application/json")) {
    try {
      const parsed = JSON.parse(rawText) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return {};
    } catch {
      return {};
    }
  }

  // Slack SDKs send application/x-www-form-urlencoded by default
  const params = new URLSearchParams(rawText);
  const result: Record<string, unknown> = {};
  for (const [key, value] of params) {
    result[key] = value;
  }
  return result;
}

export function slackBotMessageFields(
  store: Store,
  botId: string,
  teamId: string,
  appId?: string,
): Partial<SlackMessage> {
  const bot = getSlackStore(store).bots.findOneBy("bot_id", botId);
  const resolvedAppId = appId ?? bot?.app_id;
  // Slack falls back to its stock bot avatars when a workspace leaves the icon empty.
  const botIcon = bot?.icons.image_48;
  return {
    bot_id: botId,
    ...(resolvedAppId ? { app_id: resolvedAppId } : {}),
    ...(bot
      ? {
          bot_profile: {
            id: botId,
            ...(resolvedAppId ? { app_id: resolvedAppId } : {}),
            name: bot.name,
            deleted: bot.deleted,
            updated: Math.floor(Date.parse(bot.updated_at) / 1000),
            team_id: teamId,
            icons: {
              image_36: botIcon || "https://a.slack-edge.com/80588/img/plugins/app/bot_36.png",
              image_48: botIcon || "https://a.slack-edge.com/80588/img/plugins/app/bot_48.png",
              image_72: botIcon || "https://a.slack-edge.com/80588/img/plugins/app/service_72.png",
            },
          },
        }
      : {}),
  };
}

/** Thread replies carry the root message author so apps can attribute the reply without re-reading the thread. */
export function findSlackThreadParent(
  store: Store,
  channelId: string,
  threadTs: string | undefined,
  ts?: string,
): SlackMessage | undefined {
  if (!threadTs || threadTs === ts) return undefined;
  return getSlackStore(store)
    .messages.all()
    .find((message) => message.ts === threadTs && message.channel_id === channelId);
}

export function formatSlackMessage(msg: SlackMessage) {
  return {
    type: msg.type,
    user: msg.user,
    text: msg.text,
    ts: msg.ts,
    ...(msg.subtype ? { subtype: msg.subtype } : {}),
    ...(msg.bot_id ? { bot_id: msg.bot_id } : {}),
    ...(msg.app_id ? { app_id: msg.app_id } : {}),
    ...(msg.bot_profile ? { bot_profile: msg.bot_profile } : {}),
    ...(msg.username ? { username: msg.username } : {}),
    ...(msg.icon_url ? { icon_url: msg.icon_url } : {}),
    ...(msg.icon_emoji ? { icon_emoji: msg.icon_emoji } : {}),
    ...(msg.client_msg_id ? { client_msg_id: msg.client_msg_id } : {}),
    ...(msg.topic !== undefined ? { topic: msg.topic } : {}),
    ...(msg.purpose !== undefined ? { purpose: msg.purpose } : {}),
    ...(msg.old_name !== undefined ? { old_name: msg.old_name } : {}),
    ...(msg.name !== undefined ? { name: msg.name } : {}),
    ...(msg.files !== undefined ? { files: msg.files.map(formatSlackFile) } : {}),
    ...(msg.upload !== undefined ? { upload: msg.upload } : {}),
    ...(msg.blocks !== undefined ? { blocks: msg.blocks } : {}),
    ...(msg.attachments !== undefined ? { attachments: msg.attachments } : {}),
    ...(msg.metadata !== undefined ? { metadata: msg.metadata } : {}),
    ...(msg.mrkdwn !== undefined ? { mrkdwn: msg.mrkdwn } : {}),
    ...(msg.parse !== undefined ? { parse: msg.parse } : {}),
    ...(msg.link_names !== undefined ? { link_names: msg.link_names } : {}),
    ...(msg.unfurl_links !== undefined ? { unfurl_links: msg.unfurl_links } : {}),
    ...(msg.unfurl_media !== undefined ? { unfurl_media: msg.unfurl_media } : {}),
    ...(msg.reply_broadcast !== undefined ? { reply_broadcast: msg.reply_broadcast } : {}),
    ...(msg.edited ? { edited: msg.edited } : {}),
    ...(msg.thread_ts ? { thread_ts: msg.thread_ts } : {}),
    ...(msg.parent_user_id ? { parent_user_id: msg.parent_user_id } : {}),
    ...(msg.reply_count > 0 ? { reply_count: msg.reply_count, reply_users: msg.reply_users } : {}),
    ...(msg.reactions.length > 0 ? { reactions: msg.reactions } : {}),
  };
}

export function formatSlackFile(file: SlackFile) {
  return {
    id: file.file_id,
    created: file.created,
    timestamp: file.timestamp,
    name: file.name,
    title: file.title,
    mimetype: file.mimetype,
    filetype: file.filetype,
    pretty_type: file.pretty_type,
    user: file.user,
    user_team: file.team_id,
    editable: file.editable,
    size: file.size,
    mode: file.mode,
    is_external: file.is_external,
    external_type: file.external_type,
    is_public: file.is_public,
    public_url_shared: file.public_url_shared,
    display_as_bot: file.display_as_bot,
    url_private: file.url_private,
    url_private_download: file.url_private_download,
    permalink: file.permalink,
    channels: file.channels,
    groups: file.groups,
    ims: file.ims,
    shares: file.shares,
    comments_count: 0,
    is_starred: false,
    has_rich_preview: false,
    ...(file.alt_txt ? { alt_txt: file.alt_txt } : {}),
    ...(file.initial_comment ? { initial_comment: file.initial_comment } : {}),
    ...(file.thread_ts ? { thread_ts: file.thread_ts } : {}),
  };
}

export function formatSlackPermalink(baseUrl: string, channel: string, msg: SlackMessage): string {
  const permalink = `${baseUrl.replace(/\/$/, "")}/archives/${channel}/p${msg.ts.replace(".", "")}`;
  if (!msg.thread_ts || msg.thread_ts === msg.ts) return permalink;

  const params = new URLSearchParams({ thread_ts: msg.thread_ts, cid: channel });
  return `${permalink}?${params.toString()}`;
}

function slackFileChannelIds(file: SlackFile): string[] {
  return [...file.channels, ...file.groups, ...file.ims];
}

function filterSlackVisibleShares(shares: Record<string, SlackFileShare[]> | undefined, visibleIds: Set<string>) {
  const entries = Object.entries(shares ?? {}).filter(([channelId]) => visibleIds.has(channelId));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** Formats a message for the caller, keeping only the file shares that live in conversations they can read. */
export function formatSlackMessageForAuth(store: Store, msg: SlackMessage, authUser: { login: string }) {
  const ss = getSlackStore(store);
  const authSlackUser = getSlackAuthUser(store, authUser);
  const authUserId = authSlackUser?.user_id ?? authUser.login;

  const visibleFileForAuth = (file: SlackFile): SlackFile => {
    const visibleIds = new Set(
      slackFileChannelIds(file).filter((channelId) => {
        const channel = ss.channels.findOneBy("channel_id", channelId);
        return channel ? canReadSlackConversation(channel, authSlackUser, authUserId) : false;
      }),
    );
    const publicShares = filterSlackVisibleShares(file.shares.public, visibleIds);
    const privateShares = filterSlackVisibleShares(file.shares.private, visibleIds);
    const shares: SlackFile["shares"] = {};
    if (publicShares) shares.public = publicShares;
    if (privateShares) shares.private = privateShares;

    return {
      ...file,
      channels: file.channels.filter((channelId) => visibleIds.has(channelId)),
      groups: file.groups.filter((channelId) => visibleIds.has(channelId)),
      ims: file.ims.filter((channelId) => visibleIds.has(channelId)),
      shares,
    };
  };

  return formatSlackMessage({
    ...msg,
    ...(msg.files
      ? {
          files: msg.files
            .map((file) => ss.files.findOneBy("file_id", file.file_id) ?? file)
            .filter((file) => !file.deleted)
            .map(visibleFileForAuth),
        }
      : {}),
  });
}

export const SLACK_APP_SUBSCRIPTION_REPO_PREFIX = "slack-app:";

export const SLACK_MESSAGE_SUBSCRIPTIONS = [
  "message.channels",
  "message.groups",
  "message.im",
  "message.mpim",
] as const;

/**
 * Slack app manifests use the `message` shorthand for all four conversation scopes. An omitted list
 * subscribes to every event, while an explicit empty list subscribes to none. Returns undefined when an
 * entry is blank or not a string, so callers can reject the request instead of guessing.
 */
export function normalizeSlackBotEvents(value: string[] | string | undefined): string[] | undefined {
  if (value === undefined) return ["*"];

  const entries: string[] = [];
  for (const item of Array.isArray(value) ? value : [value]) {
    if (typeof item !== "string") return undefined;
    // Seeded strings accept comma or whitespace separated lists; manifest arrays hold one event per entry.
    for (const part of Array.isArray(value) ? [item] : item.split(/[,\s]+/)) {
      const name = part.trim();
      if (!name) return undefined;
      entries.push(name);
    }
  }

  if (entries.includes("*")) return ["*"];
  const expanded = new Set<string>();
  for (const name of entries) {
    if (name === "message") {
      for (const subscription of SLACK_MESSAGE_SUBSCRIPTIONS) expanded.add(subscription);
    } else {
      expanded.add(name);
    }
  }
  return [...expanded];
}

const SLACK_BLOCKED_EGRESS_HOSTS = new Set(["0", "0.0.0.0", "metadata.google.internal"]);

function isBlockedSlackIpv4(host: string): boolean {
  const [a, b, c] = host.split(".").map((part) => Number.parseInt(part, 10));
  if (a === undefined || b === undefined || c === undefined) return true;
  // Loopback stays reachable so a local receiver needs no allowlist entry.
  if (a === 127) return false;
  // Unspecified and this-network, private, link-local (including 169.254.169.254 cloud metadata), aliyun
  // metadata, carrier-grade NAT, and multicast or reserved space never receive event callbacks.
  if (a === 0 || a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b === 100 && c === 100) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return a >= 224;
}

/**
 * Parses an IPv6 literal into its eight groups. A trailing dotted IPv4 suffix (`::ffff:127.0.0.1`) counts as the
 * last two groups, the same as the hexadecimal form (`::ffff:7f00:1`), so both spellings reach one comparison.
 */
function slackIpv6Groups(host: string): number[] | undefined {
  const [head = "", tail] = host.split("::");
  const parse = (part: string) =>
    part
      ? part.split(":").flatMap((group) => {
          const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(group);
          if (!ipv4) return [Number.parseInt(group, 16) || 0];
          const [a, b, c, d] = ipv4.slice(1).map((octet) => Number.parseInt(octet, 10));
          return [(a! << 8) | b!, (c! << 8) | d!];
        })
      : [];
  if (tail === undefined) {
    const groups = parse(head);
    return groups.length === 8 ? groups : undefined;
  }
  const left = parse(head);
  const right = parse(tail);
  const missing = 8 - left.length - right.length;
  if (missing < 0) return undefined;
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

function isBlockedSlackIpv6(host: string): boolean {
  const groups = slackIpv6Groups(host);
  if (!groups) return false;
  // Unspecified, in any written form.
  if (groups.every((group) => group === 0)) return true;
  // Loopback, in any written form.
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return false;
  const [first, sixth] = [groups[0]!, groups[5]!];
  if (groups.slice(0, 5).every((group) => group === 0) && sixth === 0xffff) {
    return isBlockedSlackIpv4([groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff].join("."));
  }
  if ((first & 0xffc0) === 0xfe80) return true; // link-local unicast fe80::/10
  if ((first & 0xfe00) === 0xfc00) return true; // unique local fc00::/7, including fd00:ec2::254
  return (first & 0xff00) === 0xff00; // multicast
}

/** Private, link-local, metadata, and unspecified destinations never receive event callbacks. */
function isBlockedSlackEgressAddress(address: string): boolean {
  const host = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || SLACK_BLOCKED_EGRESS_HOSTS.has(host)) return true;
  const version = isIP(host);
  if (version === 4) return isBlockedSlackIpv4(host);
  if (version === 6) return isBlockedSlackIpv6(host);
  return false;
}

function isSlackLoopbackAddress(address: string): boolean {
  const host = address.toLowerCase().replace(/^\[|\]$/g, "");
  const version = isIP(host);
  if (version === 4) return host.startsWith("127.");
  if (version !== 6) return false;
  const groups = slackIpv6Groups(host);
  if (groups === undefined) return false;
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return ((groups[6]! >> 8) & 0xff) === 127;
  }
  return groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1;
}

/** The names and literals that address a local receiver: `localhost`, a `.localhost` name, or a loopback IP. */
function isSlackLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const normalized = host.replace(/\.+$/, "");
  if (normalized === "localhost" || normalized.endsWith(".localhost")) return true;
  return isIP(host) !== 0 && isSlackLoopbackAddress(host);
}

function isBlockedSlackEgressHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || SLACK_BLOCKED_EGRESS_HOSTS.has(host)) return true;
  if (isIP(host) === 0) return false;
  return isBlockedSlackEgressAddress(host);
}

function parseSlackUrl(value: unknown): URL | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;

  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (url.username || url.password) return undefined;
    if (!url.hostname) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

/** Only absolute HTTP(S) URLs without embedded credentials can receive callbacks. */
export function parseSlackHttpUrl(value: unknown): string | undefined {
  return parseSlackUrl(value)?.toString();
}

/** The origins a workspace allowlists for event receivers, in addition to public and loopback hosts. */
export function slackAllowedEventOrigins(store: Store): string[] {
  return store.getData<string[]>("slack.event_subscription_allowed_origins") ?? [];
}

/**
 * The address policy for a workspace's event receivers. An allowlisted origin always passes, a local receiver
 * named `localhost`, a `.localhost` name, or a loopback address stays available, and every other destination must
 * be a public address. The dispatcher asks about each address a hostname resolves to, so a name that also answers
 * with a private, link-local, or metadata address is refused before a connection opens, and a public name cannot
 * point a callback at a local service. An allowlist entry is matched against the full origin, so it grants only
 * the scheme, host, and port it names.
 */
export function slackEventEgressPolicy(allowedOrigins: readonly string[] = []): WebhookEgressPolicy {
  const allowed = new Set(
    allowedOrigins.flatMap((origin) => {
      const parsed = parseSlackUrl(origin);
      return parsed ? [parsed.origin.toLowerCase()] : [];
    }),
  );

  return {
    allowsAddress(url: URL, address: string): boolean {
      if (allowed.has(url.origin.toLowerCase())) return true;
      if (isSlackLoopbackAddress(address)) return isSlackLoopbackHost(url.hostname);
      return !isBlockedSlackEgressAddress(address);
    },
  };
}

/**
 * Event subscription destinations must be HTTP(S) without credentials and must not point at unspecified,
 * private, link-local, or cloud metadata addresses. Loopback hosts stay available for local receivers, and
 * `allowedOrigins` lets a workspace point subscriptions at private hosts it trusts.
 */
export function parseSlackRequestUrl(value: unknown, allowedOrigins: readonly string[] = []): string | undefined {
  const url = parseSlackUrl(value);
  if (!url) return undefined;
  if (isAllowlistedSlackOrigin(url, allowedOrigins)) return url.toString();
  if (isBlockedSlackEgressHost(url.hostname)) return undefined;
  return url.toString();
}

function isAllowlistedSlackOrigin(url: URL, allowedOrigins: readonly string[]): boolean {
  return allowedOrigins.some((origin) => parseSlackUrl(origin)?.origin.toLowerCase() === url.origin.toLowerCase());
}

/** `response_url_base` stands in for Slack's hooks host, so only its origin is meaningful. */
export function parseSlackOriginUrl(value: unknown): string | undefined {
  const url = parseSlackUrl(value);
  if (!url) return undefined;
  if (url.pathname !== "/" || url.search || url.hash) return undefined;
  return url.origin;
}

export function normalizeSlackEventSubscription(
  input: {
    request_url: unknown;
    bot_events?: string[] | string;
    signing_secret?: string;
  },
  options: { allowedOrigins?: readonly string[] } = {},
): SlackEventSubscription | undefined {
  const requestUrl = parseSlackRequestUrl(input.request_url, options.allowedOrigins);
  if (!requestUrl) return undefined;
  const botEvents = normalizeSlackBotEvents(input.bot_events);
  if (!botEvents) return undefined;

  const signingSecret = typeof input.signing_secret === "string" ? input.signing_secret.trim() : "";
  return {
    request_url: requestUrl,
    bot_events: botEvents,
    ...(signingSecret ? { signing_secret: signingSecret } : {}),
  };
}

/** The response payload for a subscription, which reports whether a signing secret is set without echoing it. */
export function formatSlackEventSubscription(subscription: SlackEventSubscription) {
  return {
    request_url: subscription.request_url,
    bot_events: subscription.bot_events,
    has_signing_secret: Boolean(subscription.signing_secret?.trim()),
  };
}

export function slackResponseUrl(store: Store, baseUrl: string, responseId: string): string {
  const configured = parseSlackOriginUrl(store.getData<string>("slack.response_url_base"));
  if (configured) return new URL(`/actions/${responseId}`, configured).toString();
  // A reverse proxy can mount the emulator under a path prefix, which the default URL has to keep.
  return `${baseUrl.replace(/\/+$/, "")}/_slack/response/${responseId}`;
}

export function slackMessageSubscriptionName(channel: SlackChannel | undefined): string | undefined {
  if (!channel) return undefined;
  if (channel.is_im) return "message.im";
  if (channel.is_mpim) return "message.mpim";
  if (channel.is_private) return "message.groups";
  return "message.channels";
}

export function formatSlackScheduledMessage(msg: SlackScheduledMessage) {
  return {
    text: msg.text,
    user: msg.user,
    ...(msg.team ? { team: msg.team } : {}),
    type: msg.type,
    subtype: msg.subtype,
    ...(msg.username ? { username: msg.username } : {}),
    ...(msg.bot_id ? { bot_id: msg.bot_id } : {}),
    ...(msg.app_id ? { app_id: msg.app_id } : {}),
    ...(msg.icon_url ? { icon_url: msg.icon_url } : {}),
    ...(msg.icon_emoji ? { icon_emoji: msg.icon_emoji } : {}),
    ...(msg.client_msg_id ? { client_msg_id: msg.client_msg_id } : {}),
    ...(msg.blocks !== undefined ? { blocks: msg.blocks } : {}),
    ...(msg.attachments !== undefined ? { attachments: msg.attachments } : {}),
    ...(msg.metadata !== undefined ? { metadata: msg.metadata } : {}),
    ...(msg.mrkdwn !== undefined ? { mrkdwn: msg.mrkdwn } : {}),
    ...(msg.parse !== undefined ? { parse: msg.parse } : {}),
    ...(msg.link_names !== undefined ? { link_names: msg.link_names } : {}),
    ...(msg.unfurl_links !== undefined ? { unfurl_links: msg.unfurl_links } : {}),
    ...(msg.unfurl_media !== undefined ? { unfurl_media: msg.unfurl_media } : {}),
    ...(msg.reply_broadcast !== undefined ? { reply_broadcast: msg.reply_broadcast } : {}),
    ...(msg.thread_ts ? { thread_ts: msg.thread_ts } : {}),
    ...(msg.parent_user_id ? { parent_user_id: msg.parent_user_id } : {}),
  };
}

export function formatSlackScheduledMessageListItem(msg: SlackScheduledMessage) {
  return {
    id: msg.scheduled_message_id,
    channel_id: msg.channel_id,
    post_at: msg.post_at,
    date_created: msg.date_created,
    text: msg.text,
  };
}

export function formatSlackView(view: SlackView) {
  return {
    id: view.view_id,
    team_id: view.team_id,
    type: view.type,
    title: view.title,
    close: view.close,
    submit: view.submit,
    blocks: view.blocks,
    private_metadata: view.private_metadata,
    callback_id: view.callback_id,
    external_id: view.external_id,
    state: view.state,
    hash: view.hash,
    clear_on_close: view.clear_on_close,
    notify_on_close: view.notify_on_close,
    root_view_id: view.root_view_id,
    previous_view_id: view.previous_view_id ?? null,
    app_id: view.app_id,
    bot_id: view.bot_id,
  };
}

export function getSlackConversationOpenState(ch: SlackChannel, userId?: string): boolean {
  if ((ch.is_im || ch.is_mpim) && userId && ch.is_open_by_user) {
    return ch.is_open_by_user[userId] === true;
  }
  return ch.is_open ?? false;
}

export function setSlackConversationOpenState(
  ch: SlackChannel,
  userId: string,
  isOpen: boolean,
): Partial<SlackChannel> {
  if (!ch.is_im && !ch.is_mpim) return { is_open: isOpen };
  return { is_open_by_user: { ...(ch.is_open_by_user ?? {}), [userId]: isOpen } };
}

export function parseSlackRichMessageFields(body: Record<string, unknown>): SlackRichMessageParseResult {
  const fields: SlackRichMessageFields = {};
  const providedFields: SlackRichMessageFieldName[] = [];

  const blocks = parseSlackObjectArray(body.blocks, "invalid_blocks");
  if (blocks.error) return { fields, providedFields, error: blocks.error };
  if (hasBodyField(body, "blocks")) {
    providedFields.push("blocks");
    if (blocks.value !== undefined) fields.blocks = blocks.value;
  }

  const attachments = parseSlackObjectArray(body.attachments, "invalid_attachments");
  if (attachments.error) return { fields, providedFields, error: attachments.error };
  if (hasBodyField(body, "attachments")) {
    providedFields.push("attachments");
    if (attachments.value !== undefined) fields.attachments = attachments.value;
  }

  const metadata = parseSlackObject(body.metadata, "invalid_metadata_format");
  if (metadata.error) return { fields, providedFields, error: metadata.error };
  if (hasBodyField(body, "metadata")) {
    providedFields.push("metadata");
    if (metadata.value !== undefined) fields.metadata = metadata.value;
  }

  setOptionalStringField(body, fields, providedFields, "parse");
  setOptionalStringField(body, fields, providedFields, "username");
  setOptionalStringField(body, fields, providedFields, "icon_url");
  setOptionalStringField(body, fields, providedFields, "icon_emoji");
  setOptionalStringField(body, fields, providedFields, "bot_id");
  setOptionalStringField(body, fields, providedFields, "app_id");
  setOptionalStringField(body, fields, providedFields, "client_msg_id");

  setOptionalBooleanField(body, fields, providedFields, "mrkdwn");
  setOptionalBooleanField(body, fields, providedFields, "link_names");
  setOptionalBooleanField(body, fields, providedFields, "unfurl_links");
  setOptionalBooleanField(body, fields, providedFields, "unfurl_media");
  setOptionalBooleanField(body, fields, providedFields, "reply_broadcast");

  return { fields, providedFields };
}

/**
 * Reads the message text from `text`, or from `markdown_text`, which Slack accepts in place of
 * `text` and `blocks` and rejects alongside either with markdown_text_conflict. `text` is
 * undefined when the request sets neither.
 */
export function parseSlackMessageText(
  body: Record<string, unknown>,
  fields: SlackRichMessageFields,
): { text?: string; error?: string } {
  const text = typeof body.text === "string" ? body.text : undefined;
  const markdownText = typeof body.markdown_text === "string" ? body.markdown_text : "";
  if (!markdownText) return { text };
  if (text || (fields.blocks?.length ?? 0) > 0) return { error: "markdown_text_conflict" };
  return { text: markdownText };
}

export function hasSlackMessageContent(text: string, fields: SlackRichMessageFields): boolean {
  return text.length > 0 || (fields.blocks?.length ?? 0) > 0 || (fields.attachments?.length ?? 0) > 0;
}

export function resetTsCounter(): void {
  tsCounter = 0;
}

function hasBodyField(body: Record<string, unknown>, field: string): boolean {
  return Object.prototype.hasOwnProperty.call(body, field);
}

function isSlackJsonObject(value: unknown): value is SlackJsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseSlackJsonString(value: string): ParsedField<unknown> {
  if (value.length === 0) return {};
  try {
    return { value: JSON.parse(value) as unknown };
  } catch {
    return { error: "invalid_json" };
  }
}

function parseSlackObjectArray(value: unknown, error: string): ParsedField<SlackJsonObject[]> {
  let parsed = value;
  if (parsed === undefined || parsed === null || parsed === "") return {};
  if (typeof parsed === "string") {
    const result = parseSlackJsonString(parsed);
    if (result.error) return { error };
    parsed = result.value;
  }

  if (!Array.isArray(parsed) || !parsed.every(isSlackJsonObject)) {
    return { error };
  }
  return { value: parsed };
}

function parseSlackObject(value: unknown, error: string): ParsedField<SlackJsonObject> {
  let parsed = value;
  if (parsed === undefined || parsed === null || parsed === "") return {};
  if (typeof parsed === "string") {
    const result = parseSlackJsonString(parsed);
    if (result.error) return { error };
    parsed = result.value;
  }

  if (!isSlackJsonObject(parsed)) {
    return { error };
  }
  return { value: parsed };
}

export function parseSlackBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
  }
  if (typeof value === "string") {
    const normalized = value.toLowerCase();
    if (normalized === "true" || normalized === "1") return true;
    if (normalized === "false" || normalized === "0") return false;
  }
  return undefined;
}

function setOptionalStringField<K extends Extract<SlackRichMessageFieldName, keyof SlackRichMessageFields>>(
  body: Record<string, unknown>,
  fields: SlackRichMessageFields,
  providedFields: SlackRichMessageFieldName[],
  field: K,
): void {
  if (!hasBodyField(body, field)) return;
  providedFields.push(field);
  const value = body[field];
  if (typeof value === "string" && value.length > 0) {
    fields[field] = value as SlackRichMessageFields[K];
  }
}

function setOptionalBooleanField<K extends Extract<SlackRichMessageFieldName, keyof SlackRichMessageFields>>(
  body: Record<string, unknown>,
  fields: SlackRichMessageFields,
  providedFields: SlackRichMessageFieldName[],
  field: K,
): void {
  if (!hasBodyField(body, field)) return;
  providedFields.push(field);
  const value = parseSlackBoolean(body[field]);
  if (value !== undefined) {
    fields[field] = value as SlackRichMessageFields[K];
  }
}
