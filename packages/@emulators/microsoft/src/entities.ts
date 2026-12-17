import type { Entity } from "@emulators/core";

export interface MicrosoftUser extends Entity {
  /** Object ID (oid) — unique per-tenant user identifier */
  oid: string;
  email: string;
  name: string;
  given_name: string;
  family_name: string;
  email_verified: boolean;
  /** Microsoft tenant ID */
  tenant_id: string;
  /** User principal name (usually email) */
  preferred_username: string;
  /** Optional `xms_edov` claim: whether the tenant has verified the domain of the user's email */
  xms_edov?: boolean;
}

export interface MicrosoftOAuthClient extends Entity {
  client_id: string;
  client_secret: string;
  name: string;
  redirect_uris: string[];
  /** Tenant ID this app is registered in */
  tenant_id: string;
  /** App roles granted to client credentials tokens, for example `Mail.ReadWrite` */
  app_roles?: string[];
}

export interface MicrosoftOrganization extends Entity {
  /** Tenant ID, which Graph also returns as the organization `id` */
  tenant_id: string;
  display_name: string;
  /** Verified domain names, default domain first; empty means the users' email domains */
  verified_domains: string[];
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

export interface MicrosoftInternetMessageHeader {
  name: string;
  value: string;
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
  // Optional so mailbox state saved before these fields existed still restores.
  reply_to?: MicrosoftRecipient[];
  /** Custom `x-` headers set when the message was created */
  internet_message_headers?: MicrosoftInternetMessageHeader[];
  /** Message-ID this message answers, set on replies */
  in_reply_to?: string | null;
  /** Message-IDs of the earlier messages in the thread, oldest first */
  references?: string[];
}
