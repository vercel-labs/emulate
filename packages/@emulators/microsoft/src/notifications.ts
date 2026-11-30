import { randomUUID } from "crypto";
import type { Store } from "@emulators/core";
import type { MicrosoftBot, MicrosoftTeamsMessage } from "./entities.js";
import { createBotFrameworkToken } from "./auth.js";
import { getMicrosoftStore } from "./store.js";

export interface BotActivityDeliveryResult {
  delivery_id: string;
  status_code: number | null;
  success: boolean;
  response_body: unknown;
}

/** Dispatches a signed Bot Framework Activity payload to a bot messaging endpoint and records the delivery. */
export async function dispatchBotActivity(
  store: Store,
  baseUrl: string,
  bot: MicrosoftBot,
  activity: Record<string, unknown>,
): Promise<BotActivityDeliveryResult> {
  const ms = getMicrosoftStore(store);
  const deliveryId = randomUUID();
  const deliveredAt = new Date().toISOString();

  if (!bot.messaging_endpoint) {
    ms.deliveries.insert({
      delivery_id: deliveryId,
      kind: "bot_activity",
      target_url: "",
      event_type: String(activity.type ?? "message"),
      status_code: null,
      success: false,
      payload: activity,
      response_body: { error: "Bot has no messaging_endpoint configured" },
      delivered_at: deliveredAt,
    });
    return {
      delivery_id: deliveryId,
      status_code: null,
      success: false,
      response_body: { error: "Bot has no messaging_endpoint configured" },
    };
  }

  let statusCode: number | null = null;
  let success = false;
  let responseBody: unknown = null;

  try {
    const jwt = await createBotFrameworkToken(bot.app_id, baseUrl);
    const response = await fetch(bot.messaging_endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify(activity),
      signal: AbortSignal.timeout(10000),
    });
    statusCode = response.status;
    success = response.ok;
    const text = await response.text();
    if (text) {
      try {
        responseBody = JSON.parse(text);
      } catch {
        responseBody = text;
      }
    }
  } catch (error) {
    responseBody = { error: error instanceof Error ? error.message : String(error) };
  }

  ms.deliveries.insert({
    delivery_id: deliveryId,
    kind: "bot_activity",
    target_url: bot.messaging_endpoint,
    event_type: String(activity.type ?? "message"),
    status_code: statusCode,
    success,
    payload: activity,
    response_body: responseBody,
    delivered_at: deliveredAt,
  });

  return {
    delivery_id: deliveryId,
    status_code: statusCode,
    success,
    response_body: responseBody,
  };
}

function matchesSubscriptionResource(subResource: string, message: MicrosoftTeamsMessage): boolean {
  const normalized = subResource.replace(/^\/+/, "");
  if (message.scope_type === "channel" && message.team_id && message.channel_id) {
    return (
      normalized === `teams/${message.team_id}/channels/${message.channel_id}/messages` ||
      normalized === `teams/${message.team_id}/channels/getAllMessages` ||
      normalized === "teams/getAllMessages"
    );
  }
  if (message.scope_type === "chat" && message.chat_id) {
    return normalized === `chats/${message.chat_id}/messages` || normalized === "chats/getAllMessages";
  }
  return false;
}

/** Dispatches Microsoft Graph change notifications to matching active subscriptions. */
export async function dispatchGraphChangeNotifications(
  store: Store,
  message: MicrosoftTeamsMessage,
  changeType: "created" | "updated" | "deleted",
): Promise<void> {
  const ms = getMicrosoftStore(store);
  const now = Date.now();

  const matching = ms.subscriptions.all().filter((sub) => {
    const exp = Date.parse(sub.expiration_date_time);
    if (Number.isFinite(exp) && exp <= now) return false;
    const types = sub.change_type.split(",").map((t) => t.trim().toLowerCase());
    if (!types.includes(changeType)) return false;
    return matchesSubscriptionResource(sub.resource, message);
  });

  if (matching.length === 0) return;

  const resourcePath =
    message.scope_type === "channel" && message.team_id && message.channel_id
      ? message.reply_to_id
        ? `teams('${message.team_id}')/channels('${message.channel_id}')/messages('${message.reply_to_id}')/replies('${message.message_id}')`
        : `teams('${message.team_id}')/channels('${message.channel_id}')/messages('${message.message_id}')`
      : `chats('${message.chat_id}')/messages('${message.message_id}')`;

  for (const sub of matching) {
    const payload = {
      value: [
        {
          subscriptionId: sub.subscription_id,
          subscriptionExpirationDateTime: sub.expiration_date_time,
          changeType,
          resource: resourcePath,
          clientState: sub.client_state ?? null,
          tenantId: sub.tenant_id,
          resourceData: {
            "@odata.type": "#Microsoft.Graph.chatMessage",
            "@odata.id": resourcePath,
            id: message.message_id,
          },
        },
      ],
    };

    let statusCode: number | null = null;
    let success = false;
    let responseBody: unknown = null;

    try {
      const response = await fetch(sub.notification_url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10000),
      });
      statusCode = response.status;
      success = response.ok;
      const text = await response.text();
      if (text) {
        try {
          responseBody = JSON.parse(text);
        } catch {
          responseBody = text;
        }
      }
    } catch (error) {
      responseBody = { error: error instanceof Error ? error.message : String(error) };
    }

    ms.deliveries.insert({
      delivery_id: randomUUID(),
      kind: "graph_notification",
      target_url: sub.notification_url,
      event_type: `chatMessage.${changeType}`,
      status_code: statusCode,
      success,
      payload,
      response_body: responseBody,
      delivered_at: new Date().toISOString(),
    });
  }
}
