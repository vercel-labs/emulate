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
  /** Optional `xms_edov` claim: whether the tenant has verified the domain of the user's email */
  xms_edov?: boolean;
}

export interface MicrosoftOAuthClient extends Entity {
  client_id: string;
  client_secret: string;
  name: string;
  redirect_uris: string[];
  /** Tenant ID this app is registered in. */
  tenant_id: string;
  /** App roles granted to client credentials tokens, for example `Mail.ReadWrite` */
  app_roles?: string[];
}

export interface MicrosoftRecipient {
  name: string;
  address: string;
}

export interface MicrosoftAttachment {
  /** Graph attachment id */
  attachment_id: string;
  name: string;
  content_type: string;
  /** Size of the decoded content in bytes */
  size: number;
  /** Base64-encoded content, as Graph returns it in `contentBytes` */
  content_bytes: string;
  is_inline: boolean;
  content_id: string | null;
}

export interface MicrosoftMailFolder extends Entity {
  /** Mailbox owner email */
  user_email: string;
  /** Graph folder id */
  folder_id: string;
  display_name: string;
  /** Parent folder id, or null for top-level folders */
  parent_folder_id: string | null;
  /** Well-known folder name (`inbox`, `sentitems`, `drafts`) for default folders */
  well_known_name: string | null;
}

export interface MicrosoftMessage extends Entity {
  /** Mailbox owner email */
  user_email: string;
  /** Graph message id */
  graph_id: string;
  /** Folder the message currently lives in */
  folder_id: string;
  /** Opaque version token that changes on every mutation */
  change_key: string;
  /** Mailbox change sequence at the last mutation, used by delta sync */
  delta_seq: number;
  internet_message_id: string;
  conversation_id: string;
  subject: string;
  body_content_type: "text" | "html";
  body_content: string;
  body_preview: string;
  from_name: string;
  from_address: string;
  to_recipients: MicrosoftRecipient[];
  cc_recipients: MicrosoftRecipient[];
  bcc_recipients: MicrosoftRecipient[];
  received_at: string;
  sent_at: string;
  is_read: boolean;
  is_draft: boolean;
  has_attachments: boolean;
  importance: string;
  attachments: MicrosoftAttachment[];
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
  is_general?: boolean;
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
  from_connector_id?: string;
  from_display_name: string;
  attachments: Array<Record<string, unknown>>;
  mentions: Array<Record<string, unknown>>;
  reactions: MicrosoftTeamsReaction[];
  policy_violation?: Record<string, unknown> | null;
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
  sender_id: string;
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
  owner_client_id?: string;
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
