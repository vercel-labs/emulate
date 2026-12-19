import { Store, type Collection } from "@emulators/core";
import type {
  MicrosoftUser,
  MicrosoftOAuthClient,
  MicrosoftTeam,
  MicrosoftTeamMember,
  MicrosoftTeamOperation,
  MicrosoftChannel,
  MicrosoftChannelMember,
  MicrosoftChat,
  MicrosoftChatMember,
  MicrosoftTeamsMessage,
  MicrosoftBot,
  MicrosoftIncomingWebhook,
  MicrosoftSubscription,
  MicrosoftWebhookDelivery,
  MicrosoftMailFolder,
  MicrosoftMessage,
} from "./entities.js";

export interface MicrosoftStore {
  users: Collection<MicrosoftUser>;
  oauthClients: Collection<MicrosoftOAuthClient>;
  mailFolders: Collection<MicrosoftMailFolder>;
  messages: Collection<MicrosoftMessage>;
  teams: Collection<MicrosoftTeam>;
  teamMembers: Collection<MicrosoftTeamMember>;
  teamOperations: Collection<MicrosoftTeamOperation>;
  channels: Collection<MicrosoftChannel>;
  channelMembers: Collection<MicrosoftChannelMember>;
  chats: Collection<MicrosoftChat>;
  chatMembers: Collection<MicrosoftChatMember>;
  teamsMessages: Collection<MicrosoftTeamsMessage>;
  bots: Collection<MicrosoftBot>;
  incomingWebhooks: Collection<MicrosoftIncomingWebhook>;
  subscriptions: Collection<MicrosoftSubscription>;
  deliveries: Collection<MicrosoftWebhookDelivery>;
}

const storeCache = new WeakMap<Store, { generation: number; ms: MicrosoftStore }>();

/** Returns typed collections for the Microsoft emulator store, reusing the wrapper until the store is restored. */
export function getMicrosoftStore(store: Store): MicrosoftStore {
  const cached = storeCache.get(store);
  if (cached && cached.generation === store.generation) return cached.ms;

  const ms: MicrosoftStore = {
    users: store.collection<MicrosoftUser>("microsoft.users", ["oid", "email"]),
    oauthClients: store.collection<MicrosoftOAuthClient>("microsoft.oauth_clients", ["client_id"]),
    mailFolders: store.collection<MicrosoftMailFolder>("microsoft.mail_folders", ["user_email", "folder_id"]),
    messages: store.collection<MicrosoftMessage>("microsoft.messages", ["user_email", "graph_id", "folder_id"]),
    teams: store.collection<MicrosoftTeam>("microsoft.teams", ["team_id"]),
    teamMembers: store.collection<MicrosoftTeamMember>("microsoft.team_members", ["member_id", "team_id", "user_oid"]),
    teamOperations: store.collection<MicrosoftTeamOperation>("microsoft.team_operations", ["operation_id", "team_id"]),
    channels: store.collection<MicrosoftChannel>("microsoft.channels", ["channel_id", "team_id"]),
    channelMembers: store.collection<MicrosoftChannelMember>("microsoft.channel_members", [
      "member_id",
      "channel_id",
      "user_oid",
    ]),
    chats: store.collection<MicrosoftChat>("microsoft.chats", ["chat_id"]),
    chatMembers: store.collection<MicrosoftChatMember>("microsoft.chat_members", ["member_id", "chat_id", "user_oid"]),
    teamsMessages: store.collection<MicrosoftTeamsMessage>("microsoft.teams_messages", [
      "message_id",
      "team_id",
      "channel_id",
      "chat_id",
    ]),
    bots: store.collection<MicrosoftBot>("microsoft.bots", ["app_id", "bot_id"]),
    incomingWebhooks: store.collection<MicrosoftIncomingWebhook>("microsoft.incoming_webhooks", [
      "webhook_id",
      "channel_id",
    ]),
    subscriptions: store.collection<MicrosoftSubscription>("microsoft.subscriptions", ["subscription_id"]),
    deliveries: store.collection<MicrosoftWebhookDelivery>("microsoft.deliveries", ["delivery_id", "kind"]),
  };

  storeCache.set(store, { generation: store.generation, ms });
  return ms;
}

/** Returns whether strict scope and token validation is enabled for Microsoft endpoints. */
export function isMicrosoftStrictScopes(store: Store): boolean {
  return store.getData<boolean>("microsoft.strict_scopes") === true;
}
