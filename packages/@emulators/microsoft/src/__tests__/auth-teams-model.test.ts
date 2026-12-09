import { describe, expect, it } from "vitest";
import { getMicrosoftStore } from "../index.js";
import { DEFAULT_TENANT_ID } from "../helpers.js";
import {
  BASE,
  REDIRECT_URI,
  api,
  apiJson,
  createMicrosoftTestApp,
  issueClientCredentialsToken,
  issueDelegatedTokens,
  issueUserToken,
  revokeAccessToken,
} from "./test-helpers.js";

interface GraphUser {
  mail: string;
  displayName: string;
  userPrincipalName: string;
  businessPhones: unknown[];
  jobTitle: string | null;
  mobilePhone: string | null;
  officeLocation: string | null;
  preferredLanguage: string | null;
}

interface UsersPage {
  value: GraphUser[];
  "@odata.count": number;
  "@odata.nextLink"?: string;
}

const GRAPH_DEFAULT_SCOPE = "https://graph.microsoft.com/.default";
const BOT_DEFAULT_SCOPE = "https://api.botframework.com/.default";

describe("Microsoft Teams auth model", () => {
  it("lists Graph users with pagination and the documented default properties", async () => {
    const { app } = createMicrosoftTestApp({
      users: [
        { email: "alice@contoso.com", name: "Alice" },
        { email: "bob@contoso.com", name: "Bob" },
        { email: "carol@contoso.com", name: "Carol" },
      ],
    });

    const page1 = await apiJson<UsersPage>(app, "GET", "/v1.0/users?$top=2");
    expect(page1.status).toBe(200);
    expect(page1.data["@odata.count"]).toBe(4);
    expect(page1.data.value).toHaveLength(2);
    expect(page1.data.value.map((user) => user.mail)).toEqual(["testuser@outlook.com", "alice@contoso.com"]);

    const defaultUser = page1.data.value[0]!;
    expect(defaultUser.businessPhones).toEqual([]);
    expect(defaultUser.jobTitle).toBeNull();
    expect(defaultUser.mobilePhone).toBeNull();
    expect(defaultUser.officeLocation).toBeNull();
    expect(defaultUser.preferredLanguage).toBeNull();
    expect(defaultUser.displayName).toBe("Test User");
    expect(defaultUser.userPrincipalName).toBe("testuser@outlook.com");

    const nextLink = page1.data["@odata.nextLink"];
    expect(nextLink).toBeDefined();
    expect(new URL(nextLink!).searchParams.get("$skiptoken")).toBe("2");

    const page2 = await apiJson<UsersPage>(app, "GET", nextLink!);
    expect(page2.status).toBe(200);
    expect(page2.data.value.map((user) => user.mail)).toEqual(["bob@contoso.com", "carol@contoso.com"]);
    expect(page2.data["@odata.nextLink"]).toBeUndefined();
  });

  it("serves Bot Framework OpenID metadata and the shared JWKS", async () => {
    const { app } = createMicrosoftTestApp();

    for (const path of ["/v1/.well-known/openidconfiguration", "/botframework/v1/.well-known/openidconfiguration"]) {
      const { status, data } = await apiJson<Record<string, unknown>>(app, "GET", path);
      expect(status, path).toBe(200);
      expect(data.issuer).toBe("https://api.botframework.com");
      expect(data.jwks_uri).toBe(`${BASE}/v1/.well-known/keys`);
      expect(data.id_token_signing_alg_values_supported).toEqual(["RS256"]);
      expect(data.token_endpoint_auth_methods_supported).toEqual(["private_key_jwt"]);
    }

    const jwks = await apiJson<{ keys: Array<Record<string, unknown>> }>(app, "GET", "/v1/.well-known/keys");
    expect(jwks.status).toBe(200);
    expect(jwks.data.keys).toHaveLength(1);
    expect(jwks.data.keys[0]!.kid).toBe("emulate-microsoft-1");
    expect(jwks.data.keys[0]!.alg).toBe("RS256");
    expect(jwks.data.keys[0]!.use).toBe("sig");
    expect(jwks.data.keys[0]!.kty).toBe("RSA");
  });

  it("enforces strict_scopes for missing, forged, and insufficient tokens", async () => {
    const { app } = createMicrosoftTestApp({
      strict_scopes: true,
      oauth_clients: [
        {
          client_id: "strict-client",
          client_secret: "strict-secret",
          name: "Strict App",
          redirect_uris: [REDIRECT_URI],
        },
      ],
    });

    const missing = await api(app, "GET", "/v1.0/users");
    expect(missing.status).toBe(401);

    const forged = await api(app, "GET", "/v1.0/users", { token: "fabricated-token" });
    expect(forged.status).toBe(401);

    const insufficient = await issueUserToken(
      app,
      "testuser@outlook.com",
      "Mail.Read",
      "strict-client",
      "strict-secret",
    );
    const denied = await apiJson<{ error: { code: string } }>(app, "GET", "/v1.0/users", {
      token: insufficient,
    });
    expect(denied.status).toBe(403);
    expect(denied.data.error.code).toBe("Authorization_RequestDenied");

    const userReadOnly = await issueUserToken(
      app,
      "testuser@outlook.com",
      "User.Read",
      "strict-client",
      "strict-secret",
    );
    const me = await apiJson<{ mail: string }>(app, "GET", "/v1.0/me", { token: userReadOnly });
    expect(me.status).toBe(200);
    expect(me.data.mail).toBe("testuser@outlook.com");

    const userReadOnUsers = await apiJson<{ error: { code: string } }>(app, "GET", "/v1.0/users", {
      token: userReadOnly,
    });
    expect(userReadOnUsers.status).toBe(403);
    expect(userReadOnUsers.data.error.code).toBe("Authorization_RequestDenied");

    const userReadOnUser = await apiJson<{ error: { code: string } }>(app, "GET", "/v1.0/users/testuser@outlook.com", {
      token: userReadOnly,
    });
    expect(userReadOnUser.status).toBe(403);
    expect(userReadOnUser.data.error.code).toBe("Authorization_RequestDenied");

    const basicReader = await issueUserToken(
      app,
      "testuser@outlook.com",
      "User.ReadBasic.All",
      "strict-client",
      "strict-secret",
    );
    const users = await api(app, "GET", "/v1.0/users", { token: basicReader });
    expect(users.status).toBe(200);

    const user = await apiJson<{ mail: string }>(app, "GET", "/v1.0/users/testuser@outlook.com", {
      token: basicReader,
    });
    expect(user.status).toBe(200);
    expect(user.data.mail).toBe("testuser@outlook.com");
  });

  it("selects the credential registry by scope when a bot and an OAuth client share an app ID", async () => {
    const { app, store } = createMicrosoftTestApp({
      oauth_clients: [
        {
          client_id: "shared-app-id",
          client_secret: "graph-secret",
          name: "Shared Graph Client",
          redirect_uris: [REDIRECT_URI],
        },
      ],
    });
    getMicrosoftStore(store).bots.insert({
      app_id: "shared-app-id",
      app_secret: "bot-secret",
      bot_id: "28:shared-app-id",
      name: "Shared Bot",
      tenant_id: DEFAULT_TENANT_ID,
    });

    const graphToken = await issueClientCredentialsToken(app, "shared-app-id", "graph-secret", GRAPH_DEFAULT_SCOPE);
    expect(graphToken.status).toBe(200);
    expect(graphToken.access_token.startsWith("microsoft_")).toBe(true);

    const botToken = await issueClientCredentialsToken(app, "shared-app-id", "bot-secret", BOT_DEFAULT_SCOPE);
    expect(botToken.status).toBe(200);
    expect(botToken.access_token.startsWith("microsoft_")).toBe(true);

    const graphScopeWithBotSecret = await issueClientCredentialsToken(
      app,
      "shared-app-id",
      "bot-secret",
      GRAPH_DEFAULT_SCOPE,
    );
    expect(graphScopeWithBotSecret.status).toBe(401);

    const botScopeWithGraphSecret = await issueClientCredentialsToken(
      app,
      "shared-app-id",
      "graph-secret",
      BOT_DEFAULT_SCOPE,
    );
    expect(botScopeWithGraphSecret.status).toBe(401);
  });

  it("matches Graph resource-prefixed delegated scopes under strict scopes", async () => {
    const { app } = createMicrosoftTestApp({
      strict_scopes: true,
      oauth_clients: [
        {
          client_id: "scope-app",
          client_secret: "scope-secret",
          name: "Scope App",
          redirect_uris: [REDIRECT_URI],
        },
      ],
    });

    for (const scope of ["https://graph.microsoft.com/User.Read", "HTTPS://GRAPH.MICROSOFT.COM/user.read"]) {
      const token = await issueUserToken(app, "testuser@outlook.com", scope, "scope-app", "scope-secret");
      const me = await api(app, "GET", "/v1.0/me", { token });
      expect(me.status, scope).toBe(200);
    }

    const botScopeDelegated = await issueUserToken(
      app,
      "testuser@outlook.com",
      BOT_DEFAULT_SCOPE,
      "scope-app",
      "scope-secret",
    );
    const denied = await apiJson<{ error: { code: string } }>(app, "GET", "/v1.0/me", {
      token: botScopeDelegated,
    });
    expect(denied.status).toBe(403);
    expect(denied.data.error.code).toBe("Authorization_RequestDenied");
  });

  it("rejects Bot Framework application tokens on Graph routes under strict scopes", async () => {
    const { app, store } = createMicrosoftTestApp({
      strict_scopes: true,
      oauth_clients: [
        {
          client_id: "graph-client",
          client_secret: "graph-client-secret",
          name: "Graph Client",
          redirect_uris: [REDIRECT_URI],
        },
      ],
    });
    getMicrosoftStore(store).bots.insert({
      app_id: "scope-bot",
      app_secret: "scope-bot-secret",
      bot_id: "28:scope-bot",
      name: "Scope Bot",
      tenant_id: DEFAULT_TENANT_ID,
    });

    const botToken = await issueClientCredentialsToken(app, "scope-bot", "scope-bot-secret", BOT_DEFAULT_SCOPE);
    expect(botToken.status).toBe(200);
    const users = await apiJson<{ error: { code: string } }>(app, "GET", "/v1.0/users", {
      token: botToken.access_token,
    });
    expect(users.status).toBe(403);
    expect(users.data.error.code).toBe("Authorization_RequestDenied");
  });

  it("keeps Bot Framework credentials out of a shared OAuth client's mailbox", async () => {
    const { app, store } = createMicrosoftTestApp({
      oauth_clients: [
        {
          client_id: "shared-mail-app",
          client_secret: "graph-secret",
          name: "Shared Mail App",
          redirect_uris: [REDIRECT_URI],
          app_roles: ["Mail.ReadWrite", "Mail.Send"],
        },
        {
          client_id: "graph-only-app",
          client_secret: "graph-only-secret",
          name: "Graph Only App",
          redirect_uris: [REDIRECT_URI],
          app_roles: ["Mail.ReadWrite", "Mail.Send"],
        },
      ],
    });
    getMicrosoftStore(store).bots.insert({
      app_id: "shared-mail-app",
      app_secret: "bot-secret",
      bot_id: "28:shared-mail-app",
      name: "Shared Mail Bot",
      tenant_id: DEFAULT_TENANT_ID,
    });

    const botToken = await issueClientCredentialsToken(app, "shared-mail-app", "bot-secret", BOT_DEFAULT_SCOPE);
    expect(botToken.status).toBe(200);
    for (const route of [
      { path: "/v1.0/users/testuser@outlook.com/mailFolders", method: "GET" },
      { path: "/v1.0/users/testuser@outlook.com/messages", method: "POST" },
      { path: "/v1.0/users/testuser@outlook.com/sendMail", method: "POST" },
    ]) {
      const res = await apiJson<{ error: { code: string } }>(app, route.method, route.path, {
        token: botToken.access_token,
        body: route.method === "POST" ? {} : undefined,
      });
      expect(res.status, route.path).toBe(403);
      expect(res.data.error.code, route.path).toBe("ErrorAccessDenied");
    }

    const graphToken = await issueClientCredentialsToken(app, "shared-mail-app", "graph-secret", GRAPH_DEFAULT_SCOPE);
    expect(graphToken.status).toBe(200);
    const allowed = await api(app, "GET", "/v1.0/users/testuser@outlook.com/mailFolders", {
      token: graphToken.access_token,
    });
    expect(allowed.status).toBe(200);

    const botScopeClientToken = await issueClientCredentialsToken(
      app,
      "graph-only-app",
      "graph-only-secret",
      BOT_DEFAULT_SCOPE,
    );
    expect(botScopeClientToken.status).toBe(200);
    const botAudienceDenied = await apiJson<{ error: { code: string } }>(
      app,
      "GET",
      "/v1.0/users/testuser@outlook.com/mailFolders",
      { token: botScopeClientToken.access_token },
    );
    expect(botAudienceDenied.status).toBe(403);
    expect(botAudienceDenied.data.error.code).toBe("ErrorAccessDenied");
  });

  it("rejects application and bot tokens on /v1.0/me and revokes delegated tokens across Graph and Mail", async () => {
    const { app, store } = createMicrosoftTestApp({
      strict_scopes: true,
      users: [{ email: "alice@contoso.com", name: "Alice" }],
      oauth_clients: [
        {
          client_id: "principal-app",
          client_secret: "principal-app-secret",
          name: "Principal App",
          redirect_uris: [REDIRECT_URI],
        },
      ],
    });
    getMicrosoftStore(store).bots.insert({
      app_id: "principal-bot",
      app_secret: "principal-bot-secret",
      bot_id: "28:principal-bot",
      name: "Principal Bot",
      tenant_id: DEFAULT_TENANT_ID,
    });

    const appToken = await issueClientCredentialsToken(
      app,
      "principal-app",
      "principal-app-secret",
      GRAPH_DEFAULT_SCOPE,
    );
    expect(appToken.status).toBe(200);
    const appOnMe = await api(app, "GET", "/v1.0/me", { token: appToken.access_token });
    expect(appOnMe.status).toBe(403);

    const botToken = await issueClientCredentialsToken(app, "principal-bot", "principal-bot-secret", BOT_DEFAULT_SCOPE);
    expect(botToken.status).toBe(200);
    const botOnMe = await api(app, "GET", "/v1.0/me", { token: botToken.access_token });
    expect(botOnMe.status).toBe(403);

    const delegated = await issueDelegatedTokens(
      app,
      "alice@contoso.com",
      "User.Read Mail.Read",
      "principal-app",
      "principal-app-secret",
    );

    const meBefore = await api(app, "GET", "/v1.0/me", { token: delegated.access_token });
    expect(meBefore.status).toBe(200);

    const mailBefore = await api(app, "GET", "/v1.0/me/mailFolders", {
      token: delegated.access_token,
    });
    expect(mailBefore.status).toBe(200);

    const revoke = await revokeAccessToken(app, delegated.access_token);
    expect(revoke.status).toBe(200);

    const meAfter = await api(app, "GET", "/v1.0/me", { token: delegated.access_token });
    expect(meAfter.status).toBe(401);

    const mailAfter = await api(app, "GET", "/v1.0/me/mailFolders", {
      token: delegated.access_token,
    });
    expect(mailAfter.status).toBe(401);
  });

  it("rejects an encoded off-origin tenant in the authorize path", async () => {
    const { app } = createMicrosoftTestApp();

    const res = await api(app, "GET", `/%2F%2Fevil.com/oauth2/v2.0/authorize?client_id=x&redirect_uri=${REDIRECT_URI}`);
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("//evil.com");
  });
});
