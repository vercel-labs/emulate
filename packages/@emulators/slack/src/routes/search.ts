import type { Context, RouteContext } from "@emulators/core";
import type { SlackChannel, SlackMessage } from "../entities.js";
import { isSlackConnectChannel } from "../connect.js";
import { getSlackStore } from "../store.js";
import {
  canReadSlackConversation,
  formatSlackMessageForAuth,
  formatSlackPermalink,
  getSlackAuthUser,
  parseSlackBody,
  requireSlackScopes,
  slackError,
  slackMemberAliases,
  slackOk,
  slackTsMicros,
} from "../helpers.js";
import { isSlackBotToken, slackRequestToken } from "../tokens.js";

const DEFAULT_SEARCH_COUNT = 20;
const MAX_SEARCH_COUNT = 100;
const MAX_SEARCH_PAGE = 100;
const DAY_MICROS = 86_400_000_000n;

export interface SlackSearchQuery {
  terms: string[];
  channels: string[];
  users: string[];
  after?: bigint;
  before?: bigint;
  on?: [bigint, bigint];
}

/** Parses a Slack search query into terms and the in:, from:, before:, after:, and on: modifiers this emulator supports. */
export function parseSlackSearchQuery(query: string): SlackSearchQuery {
  const parsed: SlackSearchQuery = { terms: [], channels: [], users: [] };
  const tokens = query.match(/"[^"]*"|\S+/g) ?? [];

  for (const raw of tokens) {
    const quoted = raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"');
    const token = quoted ? raw.slice(1, -1) : raw;
    if (!token.trim()) continue;

    const modifier = quoted ? null : /^(in|from|before|after|on):(.+)$/i.exec(token);
    if (!modifier) {
      parsed.terms.push(token.toLowerCase());
      continue;
    }

    const key = modifier[1].toLowerCase();
    const value = modifier[2];
    if (key === "in") {
      parsed.channels.push(stripSlackSearchReference(value));
      continue;
    }
    if (key === "from") {
      parsed.users.push(stripSlackSearchReference(value));
      continue;
    }

    const day = parseSlackSearchDay(value);
    if (day === undefined) {
      parsed.terms.push(token.toLowerCase());
    } else if (key === "after") {
      parsed.after = day + DAY_MICROS;
    } else if (key === "before") {
      parsed.before = day;
    } else {
      parsed.on = [day, day + DAY_MICROS];
    }
  }

  return parsed;
}

/** Reads a YYYY-MM-DD date modifier into the integer microseconds that start that UTC day. */
function parseSlackSearchDay(value: string): bigint | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const millis = Date.parse(`${value}T00:00:00Z`);
  if (Number.isNaN(millis)) return undefined;
  if (new Date(millis).toISOString().slice(0, 10) !== value) return undefined;
  return BigInt(millis) * 1000n;
}

/** Accepts #name, @name, <#C123|name>, <#C123>, and <@U123>, returning the id or name inside. */
function stripSlackSearchReference(value: string): string {
  const link = /^<[#@]([A-Z0-9]+)(?:\|[^>]*)?>$/i.exec(value);
  if (link) return link[1];
  return value.replace(/^[#@]/, "");
}

const SLACK_SEARCH_TERM_SPECIAL = /[.*+?^${}()|[\]\\]/g;

/** Builds the pattern for one search term, which matches a word prefix after a word boundary and treats a trailing * as a prefix marker. */
function slackSearchTermPattern(term: string): RegExp {
  const value = term.endsWith("*") && term.length > 1 ? term.slice(0, -1) : term;
  return new RegExp(`(^|[^\\p{L}\\p{N}_])${value.replace(SLACK_SEARCH_TERM_SPECIAL, "\\$&")}`, "gu");
}

function slackSearchText(message: ReturnType<typeof formatSlackMessageForAuth>): string {
  const parts = [message.text ?? ""];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
    } else if (node && typeof node === "object") {
      const record = node as Record<string, unknown>;
      if (typeof record.text === "string") parts.push(record.text);
      for (const value of Object.values(record)) {
        if (value && typeof value === "object") walk(value);
      }
    }
  };
  walk(message.blocks ?? []);
  walk(message.attachments ?? []);
  return parts.join("\n").toLowerCase();
}

function slackSearchPaging(total: number, count: number, page: number) {
  const pages = Math.ceil(total / count);
  return {
    pagination: {
      total_count: total,
      page,
      per_page: count,
      page_count: pages,
      first: total === 0 ? 0 : (page - 1) * count + 1,
      last: Math.min(page * count, total),
    },
    paging: { count, total, page, pages },
  };
}

interface SlackSearchHit {
  message: SlackMessage;
  channel: SlackChannel;
  formatted: ReturnType<typeof formatSlackMessageForAuth>;
  score: number;
  micros: bigint | undefined;
}

type SlackSearchMessages = ReturnType<typeof slackSearchPaging> & {
  total: number;
  matches: Record<string, unknown>[];
};

type SlackSearchOutcome =
  | { ok: false; response: Response }
  | { ok: true; query: string; count: number; page: number; messages: SlackSearchMessages };

/** Registers search.messages and search.all, which search the messages the caller can read. */
export function searchRoutes(ctx: RouteContext): void {
  const { app, store, baseUrl } = ctx;
  const ss = () => getSlackStore(store);

  const runSearch = async (c: Context): Promise<SlackSearchOutcome> => {
    const authUser = c.get("authUser");
    if (!authUser) return { ok: false, response: slackError(c, "not_authed") };

    if (isSlackBotToken(store, await slackRequestToken(c))) {
      return { ok: false, response: slackError(c, "not_allowed_token_type") };
    }

    const scopeError = requireSlackScopes(c, store, ["search:read"]);
    if (scopeError) return { ok: false, response: scopeError };

    const body = await parseSlackBody(c);
    const query = typeof body.query === "string" ? body.query : "";
    if (!query.trim()) return { ok: false, response: slackError(c, "no_query") };

    const count = Math.min(Math.max(Math.trunc(Number(body.count)) || DEFAULT_SEARCH_COUNT, 1), MAX_SEARCH_COUNT);
    const page = Math.min(Math.max(Math.trunc(Number(body.page)) || 1, 1), MAX_SEARCH_PAGE);
    const sort = body.sort === "timestamp" ? "timestamp" : "score";
    const ascending = body.sort_dir === "asc";

    const authSlackUser = getSlackAuthUser(store, authUser);
    const authUserId = authSlackUser?.user_id ?? authUser.login;
    const parsed = parseSlackSearchQuery(query);
    const termPatterns = parsed.terms.map(slackSearchTermPattern);

    const channels = new Map(
      ss()
        .channels.all()
        .map((ch) => [ch.channel_id, ch]),
    );
    const users = ss().users.all();
    const callerAliases = slackMemberAliases(authSlackUser, authUserId);
    const channelFilters = parsed.channels.map((value) => {
      const ids = new Set(
        [...channels.values()]
          .filter((ch) => ch.channel_id === value || ch.name.toLowerCase() === value.toLowerCase())
          .map((ch) => ch.channel_id),
      );
      const target = users.find((user) => user.user_id === value || user.name.toLowerCase() === value.toLowerCase());
      if (target) {
        for (const channel of channels.values()) {
          const members = new Set(channel.members);
          if (!channel.is_im || !members.has(target.user_id)) continue;
          if (![...callerAliases].some((alias) => members.has(alias))) continue;
          ids.add(channel.channel_id);
        }
      }
      return ids;
    });
    const userFilters = parsed.users.map(
      (value) =>
        new Set(
          users
            .filter((user) => user.user_id === value || user.name.toLowerCase() === value.toLowerCase())
            .map((user) => user.user_id),
        ),
    );

    const hits: SlackSearchHit[] = [];
    for (const message of ss().messages.all()) {
      const channel = channels.get(message.channel_id);
      if (!channel || !canReadSlackConversation(channel, authSlackUser, authUserId)) continue;
      if (channelFilters.some((ids) => !ids.has(message.channel_id))) continue;
      if (userFilters.some((ids) => !ids.has(message.user))) continue;

      const micros = slackTsMicros(message.ts);
      if (micros !== undefined) {
        if (parsed.after !== undefined && micros < parsed.after) continue;
        if (parsed.before !== undefined && micros >= parsed.before) continue;
        if (parsed.on && (micros < parsed.on[0] || micros >= parsed.on[1])) continue;
      }

      const formatted = formatSlackMessageForAuth(store, message, authUser);
      const text = slackSearchText(formatted);
      const counts = termPatterns.map((pattern) => text.match(pattern)?.length ?? 0);
      if (counts.some((count) => count === 0)) continue;

      const score = counts.reduce((total, count) => total + count, 0);
      hits.push({ message, channel, formatted, score, micros });
    }

    hits.sort((left, right) => {
      if (sort === "score") {
        const byScore = ascending ? left.score - right.score : right.score - left.score;
        if (byScore !== 0) return byScore;
      }
      if (left.micros === undefined || right.micros === undefined) {
        const byText = left.message.ts.localeCompare(right.message.ts);
        return ascending ? byText : -byText;
      }
      if (left.micros === right.micros) return 0;
      const byTime = left.micros < right.micros ? -1 : 1;
      return ascending ? byTime : -byTime;
    });

    const matches = hits.slice((page - 1) * count, page * count).map((hit) => {
      const { message, channel, formatted, score } = hit;
      const shared = isSlackConnectChannel(store, channel);
      const isIm = Boolean(channel.is_im);
      const directUserId =
        channel.members.find((member) => member !== authUserId && member !== authSlackUser?.name) ??
        channel.user ??
        channel.name;
      const author = users.find((user) => user.user_id === message.user);

      return {
        iid: `${channel.channel_id}-${message.ts}`,
        team: channel.team_id,
        score,
        type: isIm ? "im" : channel.is_private && !channel.is_mpim ? "group" : "message",
        user: message.user,
        username: author?.name ?? "",
        ts: message.ts,
        text: formatted.text,
        channel: {
          id: channel.channel_id,
          name: isIm ? directUserId : channel.name,
          is_channel: Boolean(channel.is_channel) && !channel.is_private,
          is_group: Boolean(channel.is_mpim) || (Boolean(channel.is_private) && !channel.is_im),
          is_im: Boolean(channel.is_im),
          is_mpim: Boolean(channel.is_mpim),
          is_private: Boolean(channel.is_private),
          is_shared: shared,
          is_ext_shared: shared,
          is_org_shared: false,
          is_pending_ext_shared: false,
          pending_shared: [],
        },
        ...(formatted.blocks !== undefined ? { blocks: formatted.blocks } : {}),
        ...(formatted.attachments !== undefined ? { attachments: formatted.attachments } : {}),
        ...(formatted.thread_ts ? { thread_ts: formatted.thread_ts } : {}),
        permalink: formatSlackPermalink(baseUrl, channel.channel_id, message),
      };
    });

    return {
      ok: true,
      query,
      count,
      page,
      messages: {
        total: hits.length,
        ...slackSearchPaging(hits.length, count, page),
        matches,
      },
    };
  };

  app.post("/api/search.messages", async (c) => {
    const outcome = await runSearch(c);
    if (!outcome.ok) return outcome.response;
    return slackOk(c, { query: outcome.query, messages: { ...outcome.messages } });
  });

  app.post("/api/search.all", async (c) => {
    const outcome = await runSearch(c);
    if (!outcome.ok) return outcome.response;
    return slackOk(c, {
      query: outcome.query,
      messages: { ...outcome.messages },
      files: { total: 0, ...slackSearchPaging(0, outcome.count, outcome.page), matches: [] },
      posts: { total: 0, matches: [] },
    });
  });
}
