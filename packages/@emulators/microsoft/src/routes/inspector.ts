import type { InspectorTab, RouteContext } from "@emulators/core";
import { escapeAttr, escapeHtml, renderInspectorPage, renderJsonDetails } from "@emulators/core";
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

  const headerHtml = headers.map((h) => `<th>${escapeHtml(h)}</th>`).join("");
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

function sanitizeUrlForDisplay(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    const cut = value.search(/[?#]/);
    return cut === -1 ? value : value.slice(0, cut);
  }
}

const DELIVERY_SECRET_KEY = /clientstate|client_state|secret|token|password|authorization|api[-_]?key/i;

function redactDeliveryPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactDeliveryPayload);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) =>
      DELIVERY_SECRET_KEY.test(key) ? [key, "[redacted]"] : [key, redactDeliveryPayload(item)],
    ),
  );
}

/** Registers the Microsoft Entra ID and Teams inspector UI at GET /. */
export function inspectorRoutes(ctx: RouteContext): void {
  const { app, store } = ctx;
  const ms = () => getMicrosoftStore(store);

  app.get("/", (c) => {
    const requestedTab = c.req.query("tab") ?? "messages";
    const activeTab: InspectorTabId = INSPECTOR_TABS.some((t) => t.id === requestedTab)
      ? (requestedTab as InspectorTabId)
      : "messages";

    let body = "";

    if (activeTab === "messages") {
      const teamsById = new Map(
        ms()
          .teams.all()
          .map((t) => [t.team_id, t.display_name]),
      );
      const channelsById = new Map(
        ms()
          .channels.all()
          .map((ch) => [ch.channel_id, ch.display_name]),
      );
      const chatsById = new Map(
        ms()
          .chats.all()
          .map((ch) => [ch.chat_id, ch.topic ?? ch.chat_type]),
      );

      const rows = [...ms().teamsMessages.all()]
        .sort((a, b) => Number(b.message_id) - Number(a.message_id))
        .slice(0, 100)
        .map((m) => {
          const location =
            m.scope_type === "channel"
              ? `${teamsById.get(m.team_id ?? "") ?? m.team_id ?? ""} / #${channelsById.get(m.channel_id ?? "") ?? m.channel_id ?? ""}`
              : `Chat (${chatsById.get(m.chat_id ?? "") ?? m.chat_id ?? ""})`;
          const author = m.from_bot_id
            ? `${escapeHtml(m.from_display_name)} ${badge("bot", "granted")}`
            : escapeHtml(m.from_display_name);
          const preview = m.deleted
            ? badge("deleted", "denied")
            : escapeHtml(m.body.content || (m.attachments.length ? `[${m.attachments.length} attachment(s)]` : ""));
          const reactions =
            m.reactions.length > 0 ? m.reactions.map((r) => badge(`${r.reaction_type}`, "granted")).join(" ") : "";
          const replyBadge = m.reply_to_id ? ` ${badge(`reply:${m.reply_to_id}`, "requested")}` : "";
          return [
            `<code>${escapeHtml(m.message_id)}</code>`,
            escapeHtml(location),
            author,
            `${preview}${replyBadge} ${reactions}`.trim(),
            escapeHtml(m.created_at),
          ];
        });

      body = renderSection(
        "Teams Messages",
        renderTable(["ID", "Location", "Author", "Content", "Created"], rows, "No messages yet."),
      );
    } else if (activeTab === "teams") {
      const teamRows = ms()
        .teams.all()
        .map((t) => {
          const memberCount = ms().teamMembers.findBy("team_id", t.team_id).length;
          const channelCount = ms().channels.findBy("team_id", t.team_id).length;
          return [
            `<code>${escapeHtml(t.team_id)}</code>`,
            escapeHtml(t.display_name),
            badge(t.visibility, t.visibility === "private" ? "requested" : "granted"),
            String(channelCount),
            String(memberCount),
          ];
        });

      const teamsById = new Map(
        ms()
          .teams.all()
          .map((t) => [t.team_id, t.display_name]),
      );
      const channelRows = ms()
        .channels.all()
        .map((ch) => [
          `<code>${escapeHtml(ch.channel_id)}</code>`,
          escapeHtml(teamsById.get(ch.team_id) ?? ch.team_id),
          escapeHtml(ch.display_name),
          badge(ch.membership_type, "requested"),
          escapeHtml(ch.description),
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
      const chatRows = ms()
        .chats.all()
        .map((ch) => {
          const members = ms()
            .chatMembers.findBy("chat_id", ch.chat_id)
            .map((m) => m.display_name);
          const msgCount = ms().teamsMessages.findBy("chat_id", ch.chat_id).length;
          return [
            `<code>${escapeHtml(ch.chat_id)}</code>`,
            badge(ch.chat_type, "granted"),
            escapeHtml(ch.topic ?? ""),
            escapeHtml(members.join(", ")),
            String(msgCount),
          ];
        });

      body = renderSection(
        "Chats",
        renderTable(["Chat ID", "Type", "Topic", "Members", "Messages"], chatRows, "No chats yet."),
      );
    } else if (activeTab === "users") {
      const userRows = ms()
        .users.all()
        .map((u) => [
          `<code>${escapeHtml(u.oid)}</code>`,
          escapeHtml(u.name),
          escapeHtml(u.email),
          `<code>${escapeHtml(u.tenant_id)}</code>`,
        ]);
      const clientRows = ms()
        .oauthClients.all()
        .map((cl) => [
          `<code>${escapeHtml(cl.client_id)}</code>`,
          escapeHtml(cl.name),
          escapeHtml(cl.redirect_uris.map(sanitizeUrlForDisplay).join(", ")),
          `<code>${escapeHtml(cl.tenant_id)}</code>`,
        ]);

      body =
        renderSection("Users", renderTable(["Object ID", "Name", "Email", "Tenant"], userRows, "No users seeded.")) +
        renderSection(
          "OAuth Clients",
          renderTable(["Client ID", "Name", "Redirect URIs", "Tenant"], clientRows, "No OAuth clients seeded."),
        );
    } else if (activeTab === "bots") {
      const botRows = ms()
        .bots.all()
        .map((b) => [
          `<code>${escapeHtml(b.app_id)}</code>`,
          `<code>${escapeHtml(b.bot_id)}</code>`,
          escapeHtml(b.name),
          b.messaging_endpoint
            ? `<code>${escapeHtml(sanitizeUrlForDisplay(b.messaging_endpoint))}</code>`
            : badge("none", "requested"),
        ]);

      const channelsById = new Map(
        ms()
          .channels.all()
          .map((ch) => [ch.channel_id, ch.display_name]),
      );
      const webhookRows = ms()
        .incomingWebhooks.all()
        .map((wh) => [
          `<code>[redacted]</code>`,
          escapeHtml(wh.name),
          escapeHtml(channelsById.get(wh.channel_id) ?? wh.channel_id),
          `<code>/webhooks/teams/:webhookId</code>`,
        ]);

      const subRows = ms()
        .subscriptions.all()
        .map((s) => [
          `<code>${escapeHtml(s.subscription_id)}</code>`,
          `<code>${escapeHtml(s.resource)}</code>`,
          escapeHtml(s.change_type),
          `<code>${escapeHtml(sanitizeUrlForDisplay(s.notification_url))}</code>`,
          escapeHtml(s.expiration_date_time),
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
      const deliveryRows = [...ms().deliveries.all()]
        .reverse()
        .slice(0, 100)
        .map((d) => [
          badge(d.kind, "requested"),
          escapeHtml(d.event_type),
          d.target_url ? `<code>${escapeHtml(sanitizeUrlForDisplay(d.target_url))}</code>` : "",
          d.success
            ? badge(String(d.status_code ?? "ok"), "granted")
            : badge(String(d.status_code ?? "failed"), "denied"),
          escapeHtml(d.delivered_at),
          renderJsonDetails("Payload", redactDeliveryPayload(d.payload)),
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

    const html = renderInspectorPage("Microsoft Inspector", INSPECTOR_TABS, activeTab, body, SERVICE_LABEL);
    return c.html(html);
  });
}

export { escapeAttr };
