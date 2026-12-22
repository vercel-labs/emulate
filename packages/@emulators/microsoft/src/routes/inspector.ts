import type { InspectorTab, RouteContext } from "@emulators/core";
import { escapeHtml, renderInspectorPage, renderJsonDetails } from "@emulators/core";
import { sortMessagesNewestFirst } from "../helpers.js";
import { getMicrosoftStore } from "../store.js";

const SERVICE_LABEL = "Microsoft";

const INSPECTOR_TABS: InspectorTab[] = [
  { id: "messages", label: "Messages", href: "/?tab=messages" },
  { id: "teams", label: "Teams & Channels", href: "/?tab=teams" },
  { id: "chats", label: "Chats", href: "/?tab=chats" },
  { id: "users", label: "Users & Auth", href: "/?tab=users" },
  { id: "bots", label: "Bots & Webhooks", href: "/?tab=bots" },
  { id: "deliveries", label: "Deliveries", href: "/?tab=deliveries" },
];

type InspectorTabId = (typeof INSPECTOR_TABS)[number]["id"];

function renderSection(title: string, body: string): string {
  return `<section class="inspector-section">
  <h2>${escapeHtml(title)}</h2>
  ${body}
</section>`;
}

function renderTable(headers: string[], rows: string[][], empty: string): string {
  if (rows.length === 0) return `<p class="inspector-empty">${escapeHtml(empty)}</p>`;

  const headerHtml = headers.map((header) => `<th>${escapeHtml(header)}</th>`).join("");
  const rowsHtml = rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("\n");
  return `<div class="inspector-scroll"><table class="inspector-table">
  <thead><tr>${headerHtml}</tr></thead>
  <tbody>
${rowsHtml}
  </tbody>
</table></div>`;
}

function badge(label: string, tone: "granted" | "requested" | "denied" = "requested"): string {
  return `<span class="badge badge-${tone}">${escapeHtml(label)}</span>`;
}

function code(value: string): string {
  return `<code>${escapeHtml(value)}</code>`;
}

const REDACTED = "[redacted]";

function stripUrlSecrets(value: string): string {
  const cleaned = value.trim().replace(/[\t\n\r]/g, "");
  const prefixMatch = cleaned.match(/^(?:[a-zA-Z][a-zA-Z0-9+.-]*:)?[/\\]+/);
  const prefix = prefixMatch ? prefixMatch[0] : "";
  const rest = cleaned.slice(prefix.length);
  const queryIndex = rest.search(/[?#]/);
  const pathIndex = rest.search(/[/\\]/);
  const authorityEnd = queryIndex === -1 ? pathIndex : pathIndex === -1 ? queryIndex : Math.min(queryIndex, pathIndex);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  const withoutQuery = queryIndex === -1 ? rest : rest.slice(0, queryIndex);
  const pathPart = authorityEnd === -1 ? "" : withoutQuery.slice(authorityEnd);
  if (queryIndex !== -1 && (pathIndex === -1 || queryIndex < pathIndex) && rest.indexOf("@", queryIndex + 1) !== -1) {
    return REDACTED;
  }
  const at = authority.lastIndexOf("@");
  if (at === -1 && authority.includes(":") && pathPart.includes("@")) {
    return REDACTED;
  }
  const host = at === -1 ? authority : authority.slice(at + 1);
  if (prefix && !host.startsWith("[") && host.indexOf(":") !== host.lastIndexOf(":")) {
    return REDACTED;
  }
  return `${prefix}${host}${pathPart}`;
}

function sanitizeUrlForDisplay(value: string): string {
  try {
    const url = new URL(value);
    if (!url.host) return stripUrlSecrets(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return stripUrlSecrets(value);
  }
}

const DELIVERY_SECRET_KEY = /clientstate|client_state|secret|token|password|authorization|api[-_]?key/i;

function redactDeliveryPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactDeliveryPayload);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) =>
      DELIVERY_SECRET_KEY.test(key) ? [key, REDACTED] : [key, redactDeliveryPayload(item)],
    ),
  );
}

/** Registers the Microsoft Entra ID and Teams inspector UI at GET /. */
export function inspectorRoutes(ctx: RouteContext): void {
  const { app, store } = ctx;

  app.get("/", (c) => {
    const ms = getMicrosoftStore(store);
    const requestedTab = c.req.query("tab") ?? "messages";
    const activeTab: InspectorTabId = INSPECTOR_TABS.some((tab) => tab.id === requestedTab)
      ? (requestedTab as InspectorTabId)
      : "messages";

    let body = "";

    if (activeTab === "messages") {
      const teamsById = new Map(ms.teams.all().map((team) => [team.team_id, team.display_name]));
      const channelsById = new Map(ms.channels.all().map((channel) => [channel.channel_id, channel.display_name]));
      const chatsById = new Map(ms.chats.all().map((chat) => [chat.chat_id, chat.topic ?? chat.chat_type]));

      const rows = sortMessagesNewestFirst(ms.teamsMessages.all())
        .slice(0, 100)
        .map((message) => {
          const location =
            message.scope_type === "channel"
              ? `${teamsById.get(message.team_id ?? "") ?? message.team_id ?? ""} / #${channelsById.get(message.channel_id ?? "") ?? message.channel_id ?? ""}`
              : `Chat (${chatsById.get(message.chat_id ?? "") ?? message.chat_id ?? ""})`;
          const author =
            message.from_connector_id || message.from_bot_id?.startsWith("webhook:")
              ? `${escapeHtml(message.from_display_name)} ${badge("webhook", "granted")}`
              : message.from_bot_id
                ? `${escapeHtml(message.from_display_name)} ${badge("bot", "granted")}`
                : escapeHtml(message.from_display_name);
          const preview = message.deleted
            ? badge("deleted", "denied")
            : escapeHtml(
                message.body.content ||
                  (message.attachments.length ? `[${message.attachments.length} attachment(s)]` : ""),
              );
          const reactions = message.reactions.map((reaction) => badge(reaction.reaction_type, "granted")).join(" ");
          const reply = message.reply_to_id ? badge(`reply:${message.reply_to_id}`, "requested") : "";
          return [
            code(message.message_id),
            escapeHtml(location),
            author,
            [preview, reply, reactions].filter(Boolean).join(" "),
            escapeHtml(message.created_at),
          ];
        });

      body = renderSection(
        "Teams Messages",
        renderTable(["ID", "Location", "Author", "Content", "Created"], rows, "No messages yet."),
      );
    } else if (activeTab === "teams") {
      const teamRows = ms.teams
        .all()
        .map((team) => [
          code(team.team_id),
          escapeHtml(team.display_name),
          badge(team.visibility, team.visibility === "private" ? "requested" : "granted"),
          String(ms.channels.findBy("team_id", team.team_id).length),
          String(ms.teamMembers.findBy("team_id", team.team_id).length),
        ]);
      const teamsById = new Map(ms.teams.all().map((team) => [team.team_id, team.display_name]));
      const channelRows = ms.channels
        .all()
        .map((channel) => [
          code(channel.channel_id),
          escapeHtml(teamsById.get(channel.team_id) ?? channel.team_id),
          escapeHtml(channel.display_name),
          badge(channel.membership_type, "requested"),
          escapeHtml(channel.description),
        ]);

      body =
        renderSection(
          "Teams",
          renderTable(["Team ID", "Name", "Visibility", "Channels", "Members"], teamRows, "No teams seeded."),
        ) +
        renderSection(
          "Channels",
          renderTable(["Channel ID", "Team", "Name", "Membership", "Description"], channelRows, "No channels seeded."),
        );
    } else if (activeTab === "chats") {
      const chatRows = ms.chats.all().map((chat) => [
        code(chat.chat_id),
        badge(chat.chat_type, "granted"),
        escapeHtml(chat.topic ?? ""),
        escapeHtml(
          ms.chatMembers
            .findBy("chat_id", chat.chat_id)
            .map((member) => member.display_name)
            .join(", "),
        ),
        String(ms.teamsMessages.findBy("chat_id", chat.chat_id).length),
      ]);

      body = renderSection(
        "Chats",
        renderTable(["Chat ID", "Type", "Topic", "Members", "Messages"], chatRows, "No chats yet."),
      );
    } else if (activeTab === "users") {
      const userRows = ms.users
        .all()
        .map((user) => [code(user.oid), escapeHtml(user.name), escapeHtml(user.email), code(user.tenant_id)]);
      const clientRows = ms.oauthClients
        .all()
        .map((client) => [
          code(client.client_id),
          escapeHtml(client.name),
          escapeHtml(client.redirect_uris.map(sanitizeUrlForDisplay).join(", ")),
          code(client.tenant_id),
        ]);

      body =
        renderSection("Users", renderTable(["Object ID", "Name", "Email", "Tenant"], userRows, "No users seeded.")) +
        renderSection(
          "OAuth Clients",
          renderTable(["Client ID", "Name", "Redirect URIs", "Tenant"], clientRows, "No OAuth clients seeded."),
        );
    } else if (activeTab === "bots") {
      const botRows = ms.bots
        .all()
        .map((bot) => [
          code(bot.app_id),
          code(bot.bot_id),
          escapeHtml(bot.name),
          bot.messaging_endpoint ? code(sanitizeUrlForDisplay(bot.messaging_endpoint)) : badge("none", "requested"),
        ]);
      const channelsById = new Map(ms.channels.all().map((channel) => [channel.channel_id, channel.display_name]));
      const webhookRows = ms.incomingWebhooks
        .all()
        .map((webhook) => [
          code(REDACTED),
          escapeHtml(webhook.name),
          escapeHtml(channelsById.get(webhook.channel_id) ?? webhook.channel_id),
          code("/webhooks/teams/:webhookId"),
        ]);
      const subRows = ms.subscriptions
        .all()
        .map((subscription) => [
          code(subscription.subscription_id),
          code(subscription.resource),
          escapeHtml(subscription.change_type),
          code(sanitizeUrlForDisplay(subscription.notification_url)),
          escapeHtml(subscription.expiration_date_time),
        ]);

      body =
        renderSection(
          "Bots",
          renderTable(["App ID", "Bot ID", "Name", "Messaging Endpoint"], botRows, "No bots seeded."),
        ) +
        renderSection(
          "Incoming Webhooks",
          renderTable(["Webhook ID", "Name", "Channel", "Endpoint"], webhookRows, "No incoming webhooks seeded."),
        ) +
        renderSection(
          "Graph Subscriptions",
          renderTable(
            ["Subscription ID", "Resource", "Change Type", "Notification URL", "Expires"],
            subRows,
            "No active subscriptions.",
          ),
        );
    } else {
      const deliveryRows = ms.deliveries
        .all()
        .reverse()
        .slice(0, 100)
        .map((delivery) => [
          badge(delivery.kind, "requested"),
          escapeHtml(delivery.event_type),
          delivery.target_url ? code(sanitizeUrlForDisplay(delivery.target_url)) : "",
          delivery.success
            ? badge(String(delivery.status_code ?? "ok"), "granted")
            : badge(String(delivery.status_code ?? "failed"), "denied"),
          escapeHtml(delivery.delivered_at),
          renderJsonDetails("Payload", redactDeliveryPayload(delivery.payload)),
        ]);

      body = renderSection(
        "Outbound Deliveries",
        renderTable(
          ["Kind", "Event", "Target", "Status", "Time", "Details"],
          deliveryRows,
          "No webhook deliveries recorded.",
        ),
      );
    }

    return c.html(renderInspectorPage("Microsoft Inspector", INSPECTOR_TABS, activeTab, body, SERVICE_LABEL));
  });
}
