import { Store, type Collection } from "@emulators/core";
import type {
  MicrosoftUser,
  MicrosoftOAuthClient,
  MicrosoftMailFolder,
  MicrosoftMessage,
  MicrosoftOrganization,
} from "./entities.js";

export interface MicrosoftStore {
  users: Collection<MicrosoftUser>;
  oauthClients: Collection<MicrosoftOAuthClient>;
  mailFolders: Collection<MicrosoftMailFolder>;
  messages: Collection<MicrosoftMessage>;
  organizations: Collection<MicrosoftOrganization>;
}

export function getMicrosoftStore(store: Store): MicrosoftStore {
  return {
    users: store.collection<MicrosoftUser>("microsoft.users", ["oid", "email"]),
    oauthClients: store.collection<MicrosoftOAuthClient>("microsoft.oauth_clients", ["client_id"]),
    mailFolders: store.collection<MicrosoftMailFolder>("microsoft.mail_folders", ["user_email", "folder_id"]),
    messages: store.collection<MicrosoftMessage>("microsoft.messages", ["user_email", "graph_id", "folder_id"]),
    organizations: store.collection<MicrosoftOrganization>("microsoft.organizations", ["tenant_id"]),
  };
}
