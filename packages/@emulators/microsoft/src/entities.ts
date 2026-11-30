import type { Entity } from "@emulators/core";

export interface MicrosoftUser extends Entity {
  /** Object ID (oid), unique per-tenant user identifier. */
  oid: string;
  email: string;
  name: string;
  given_name: string;
  family_name: string;
  email_verified: boolean;
  /** Microsoft tenant ID. */
  tenant_id: string;
  /** User principal name (usually email). */
  preferred_username: string;
}

export interface MicrosoftOAuthClient extends Entity {
  client_id: string;
  client_secret: string;
  name: string;
  redirect_uris: string[];
  /** Tenant ID this app is registered in. */
  tenant_id: string;
}

export interface MicrosoftTeam extends Entity {
  team_id: string;
  display_name: string;
  description: string;
  visibility: "public" | "private";
  tenant_id: string;
  is_archived: boolean;
}

export interface MicrosoftTeamMember extends Entity {
  member_id: string;
  team_id: string;
  user_oid: string;
  display_name: string;
  email: string;
  roles: string[];
}

export interface MicrosoftChannel extends Entity {
  channel_id: string;
  team_id: string;
  display_name: string;
  description: string;
  membership_type: "standard" | "private" | "shared";
  is_archived: boolean;
}

export interface MicrosoftChannelMember extends Entity {
  member_id: string;
  team_id: string;
  channel_id: string;
  user_oid: string;
  display_name: string;
  email: string;
  roles: string[];
}

export interface MicrosoftTeamOperation extends Entity {
  operation_id: string;
  team_id: string;
  operation_type: "createTeam";
  status: "succeeded";
  attempts_count: number;
  target_resource_location: string;
  last_action_at: string;
}

export interface MicrosoftChat extends Entity {
  chat_id: string;
  chat_type: "oneOnOne" | "group" | "meeting";
  topic: string | null;
  tenant_id: string;
  bot_app_id?: string;
  last_updated_at: string;
}

export interface MicrosoftChatMember extends Entity {
  member_id: string;
  chat_id: string;
  user_oid: string;
  display_name: string;
  email: string;
  roles: string[];
}

export interface MicrosoftTeamsReaction {
  reaction_type: string;
  user_oid: string;
  created_at: string;
}

export interface MicrosoftTeamsMessage extends Entity {
  message_id: string;
  scope_type: "channel" | "chat";
  team_id?: string;
  channel_id?: string;
  chat_id?: string;
  reply_to_id: string | null;
  message_type: "message" | "systemEventMessage";
  subject: string | null;
  body: {
    contentType: "text" | "html";
    content: string;
  };
  from_user_oid?: string;
  from_bot_id?: string;
  from_display_name: string;
  attachments: Array<Record<string, unknown>>;
  mentions: Array<Record<string, unknown>>;
  reactions: MicrosoftTeamsReaction[];
  deleted: boolean;
  last_modified_at: string | null;
  last_edited_at: string | null;
  etag: string;
}

export interface MicrosoftBot extends Entity {
  app_id: string;
  app_secret: string;
  bot_id: string;
  name: string;
  messaging_endpoint?: string;
  tenant_id: string;
}

export interface MicrosoftIncomingWebhook extends Entity {
  webhook_id: string;
  team_id: string;
  channel_id: string;
  name: string;
  url: string;
}

export interface MicrosoftSubscription extends Entity {
  subscription_id: string;
  resource: string;
  change_type: string;
  notification_url: string;
  client_state?: string;
  expiration_date_time: string;
  creator_oid?: string;
  tenant_id: string;
}

export interface MicrosoftWebhookDelivery extends Entity {
  delivery_id: string;
  kind: "bot_activity" | "graph_notification";
  target_url: string;
  event_type: string;
  status_code: number | null;
  success: boolean;
  payload: unknown;
  response_body: unknown;
  delivered_at: string;
}
