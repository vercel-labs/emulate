import type { Hono } from "@emulators/core";
import type { ServicePlugin, Store, WebhookDispatcher, TokenMap, AppEnv, RouteContext } from "@emulators/core";
import { getMicrosoftStore } from "./store.js";
import { generateOid, DEFAULT_TENANT_ID } from "./helpers.js";
import { microsoftAuthMiddleware } from "./auth.js";
import { bindTokenMap } from "./tokens.js";
import { oauthRoutes } from "./routes/oauth.js";
import { mailRoutes } from "./routes/mail.js";

export { getMicrosoftStore, type MicrosoftStore } from "./store.js";
export * from "./entities.js";

export interface MicrosoftSeedTeam {
  id?: string;
  display_name: string;
  description?: string;
  visibility?: "public" | "private";
  tenant_id?: string;
  members?: Array<string | { email: string; roles?: string[] }>;
  channels?: Array<{
    id?: string;
    display_name: string;
    description?: string;
    membership_type?: "standard" | "private" | "shared";
    members?: Array<string | { user: string; roles?: string[] }>;
    incoming_webhooks?: Array<{
      id?: string;
      name?: string;
    }>;
  }>;
}

export interface MicrosoftSeedChat {
  id?: string;
  chat_type?: "oneOnOne" | "group" | "meeting";
  topic?: string;
  /** Bot application ID installed in the chat */
  bot_app_id?: string;
  members: string[];
  messages?: Array<{
    from?: string;
    content: string;
    content_type?: "text" | "html";
  }>;
}

export interface MicrosoftSeedMessage {
  team?: string;
  channel?: string;
  chat?: string;
  from?: string;
  subject?: string;
  content: string;
  content_type?: "text" | "html";
  reply_to_id?: string;
}

export interface MicrosoftSeedBot {
  app_id: string;
  app_secret: string;
  name: string;
  messaging_endpoint?: string;
  tenant_id?: string;
}

export interface MicrosoftSeedIncomingWebhook {
  id?: string;
  team?: string;
  channel: string;
  name?: string;
}

export interface MicrosoftSeedConfig {
  strict_scopes?: boolean;
  allowed_callback_hosts?: string[];
  users?: Array<{
    oid?: string;
    email: string;
    name?: string;
    given_name?: string;
    family_name?: string;
    tenant_id?: string;
    /** Adds the `xms_edov` optional claim to the user's ID tokens when set to a boolean */
    xms_edov?: boolean;
  }>;
  oauth_clients?: Array<{
    client_id: string;
    client_secret: string;
    name: string;
    redirect_uris: string[];
    tenant_id?: string;
    /** App roles granted to client credentials tokens, for example `Mail.ReadWrite` */
    app_roles?: string[];
  }>;
  teams?: MicrosoftSeedTeam[];
  chats?: MicrosoftSeedChat[];
  messages?: MicrosoftSeedMessage[];
  bots?: MicrosoftSeedBot[];
  incoming_webhooks?: MicrosoftSeedIncomingWebhook[];
}

function seedDefaults(store: Store, _baseUrl: string): void {
  const ms = getMicrosoftStore(store);

  ms.users.insert({
    oid: generateOid(),
    email: "testuser@outlook.com",
    name: "Test User",
    given_name: "Test",
    family_name: "User",
    email_verified: true,
    tenant_id: DEFAULT_TENANT_ID,
    preferred_username: "testuser@outlook.com",
  });
}

/** Seeds Microsoft users and OAuth clients from config. */
export function seedFromConfig(store: Store, _baseUrl: string, config: MicrosoftSeedConfig): void {
  const ms = getMicrosoftStore(store);

  if (config.strict_scopes !== undefined) {
    store.setData("microsoft.strict_scopes", config.strict_scopes);
  }

  if (config.allowed_callback_hosts !== undefined) {
    store.setData(
      "microsoft.allowed_callback_hosts",
      config.allowed_callback_hosts.map((h) => h.trim().toLowerCase()).filter(Boolean),
    );
  }

  if (config.users) {
    for (const u of config.users) {
      if (u.xms_edov !== undefined && typeof u.xms_edov !== "boolean") {
        throw new Error(`Microsoft user "${u.email}" xms_edov must be a boolean`);
      }

      const existing = ms.users.findOneBy("email", u.email);
      if (existing) continue;

      const nameParts = (u.name ?? "").split(/\s+/);
      ms.users.insert({
        oid: u.oid ?? generateOid(),
        email: u.email,
        name: u.name ?? u.email.split("@")[0],
        given_name: u.given_name ?? nameParts[0] ?? "",
        family_name: u.family_name ?? nameParts.slice(1).join(" ") ?? "",
        email_verified: true,
        tenant_id: u.tenant_id ?? DEFAULT_TENANT_ID,
        preferred_username: u.email,
        ...(u.xms_edov !== undefined ? { xms_edov: u.xms_edov } : {}),
      });
    }
  }

  if (config.oauth_clients) {
    for (const client of config.oauth_clients) {
      const existing = ms.oauthClients.findOneBy("client_id", client.client_id);
      if (existing) continue;
      ms.oauthClients.insert({
        client_id: client.client_id,
        client_secret: client.client_secret,
        name: client.name,
        redirect_uris: client.redirect_uris,
        tenant_id: client.tenant_id ?? DEFAULT_TENANT_ID,
        ...(client.app_roles ? { app_roles: client.app_roles } : {}),
      });
    }
  }
}

export const microsoftPlugin: ServicePlugin = {
  name: "microsoft",
  register(app: Hono<AppEnv>, store: Store, webhooks: WebhookDispatcher, baseUrl: string, tokenMap?: TokenMap): void {
    const ctx: RouteContext = { app, store, webhooks, baseUrl, tokenMap };
    bindTokenMap(store, tokenMap);
    app.use("*", microsoftAuthMiddleware(app, store));
    oauthRoutes(ctx);
    mailRoutes(ctx);
  },
  seed(store: Store, baseUrl: string): void {
    seedDefaults(store, baseUrl);
  },
};

export default microsoftPlugin;
