import { describe, expect, it } from "vitest";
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
  seedBot,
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

function oauthClient(client_id: string, client_secret: string, name: string, app_roles?: string[]) {
  return { client_id, client_secret, name, redirect_uris: [REDIRECT_URI], ...(app_roles ? { app_roles } : {}) };
}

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
      oauth_clients: [oauthClient("strict-client", "strict-secret", "Strict App")],
    });

    const missing = await api(app, "GET", "/v1.0/users");
    expect(missing.status).toBe(401);

    const forged = await api(app, "GET", "/v1.0/users", { token: "fabricated-token" });
    expect(forged.status).toBe(401);

    const strictToken = (scope: string) =>
      issueUserToken(app, "testuser@outlook.com", scope, "strict-client", "strict-secret");
    const insufficient = await strictToken("Mail.Read");
    const denied = await apiJson<{ error: { code: string } }>(app, "GET", "/v1.0/users", { token: insufficient });
    expect(denied.status).toBe(403);
    expect(denied.data.error.code).toBe("Authorization_RequestDenied");

    const userReadOnly = await strictToken("User.Read");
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

    const basicReader = await strictToken("User.ReadBasic.All");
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
      oauth_clients: [oauthClient("shared-app-id", "graph-secret", "Shared Graph Client")],
    });
    seedBot(store, "shared-app-id", "bot-secret", "Shared Bot");

    const graphToken = await issueClientCredentialsToken(app, "shared-app-id", "graph-secret", GRAPH_DEFAULT_SCOPE);
    expect(graphToken.status).toBe(200);
    expect(graphToken.access_token.startsWith("microsoft_")).toBe(true);

    const botToken = await issueClientCredentialsToken(app, "shared-app-id", "bot-secret", BOT_DEFAULT_SCOPE);
    expect(botToken.status).toBe(200);
    expect(botToken.access_token.startsWith("microsoft_")).toBe(true);

    for (const [secret, scope] of [
      ["bot-secret", GRAPH_DEFAULT_SCOPE],
      ["graph-secret", BOT_DEFAULT_SCOPE],
    ] as const) {
      const mismatch = await issueClientCredentialsToken(app, "shared-app-id", secret, scope);
      expect(mismatch.status, secret).toBe(401);
    }
  });

  it("matches Graph resource-prefixed delegated scopes under strict scopes", async () => {
    const { app } = createMicrosoftTestApp({
      strict_scopes: true,
      oauth_clients: [oauthClient("scope-app", "scope-secret", "Scope App")],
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
    const denied = await apiJson<{ error: { code: string } }>(app, "GET", "/v1.0/me", { token: botScopeDelegated });
    expect(denied.status).toBe(403);
    expect(denied.data.error.code).toBe("Authorization_RequestDenied");
  });

  it("rejects Bot Framework application tokens on Graph routes under strict scopes", async () => {
    const { app, store } = createMicrosoftTestApp({
      strict_scopes: true,
      oauth_clients: [oauthClient("graph-client", "graph-client-secret", "Graph Client")],
    });
    seedBot(store, "scope-bot", "scope-bot-secret", "Scope Bot");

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
        oauthClient("shared-mail-app", "graph-secret", "Shared Mail App", ["Mail.ReadWrite", "Mail.Send"]),
        oauthClient("graph-only-app", "graph-only-secret", "Graph Only App", ["Mail.ReadWrite", "Mail.Send"]),
      ],
    });
    seedBot(store, "shared-mail-app", "bot-secret", "Shared Mail Bot");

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
      oauth_clients: [oauthClient("principal-app", "principal-app-secret", "Principal App")],
    });
    seedBot(store, "principal-bot", "principal-bot-secret", "Principal Bot");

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

  it("rejects client credentials that mix Graph and Bot Framework scopes", async () => {
    const { app, store } = createMicrosoftTestApp();
    seedBot(store, "mixed-scope-bot", "mixed-scope-bot-secret", "Mixed Scope Bot");

    for (const scope of [`${BOT_DEFAULT_SCOPE} ChannelMessage.Send`, `${BOT_DEFAULT_SCOPE} ${GRAPH_DEFAULT_SCOPE}`]) {
      const res = await issueClientCredentialsToken(app, "mixed-scope-bot", "mixed-scope-bot-secret", scope);
      expect(res.status, scope).toBe(400);
      expect(res.body.error, scope).toBe("invalid_scope");
      expect(res.access_token, scope).toBe("");
    }
  });

  it("rejects client_credentials scopes other than a single /.default resource", async () => {
    const { app } = createMicrosoftTestApp({
      oauth_clients: [oauthClient("scope-rule-app", "scope-rule-secret", "Scope Rule App")],
    });

    for (const scope of ["User.Read.All", "ChannelMessage.Send"]) {
      const res = await issueClientCredentialsToken(app, "scope-rule-app", "scope-rule-secret", scope);
      expect(res.status, scope).toBe(400);
      expect(res.body.error, scope).toBe("invalid_scope");
      expect(res.access_token, scope).toBe("");
    }
  });

  it("restricts Graph application tokens to the app roles on the OAuth client", async () => {
    const { app } = createMicrosoftTestApp({
      strict_scopes: true,
      oauth_clients: [
        oauthClient("directory-app", "directory-secret", "Directory App", ["User.Read.All"]),
        oauthClient("mail-role-app", "mail-role-secret", "Mail Role App", ["Mail.Read"]),
        oauthClient("no-role-app", "no-role-secret", "No Role App"),
      ],
    });

    const directoryToken = await issueClientCredentialsToken(
      app,
      "directory-app",
      "directory-secret",
      GRAPH_DEFAULT_SCOPE,
    );
    expect(directoryToken.status).toBe(200);
    const users = await api(app, "GET", "/v1.0/users", { token: directoryToken.access_token });
    expect(users.status).toBe(200);

    const mailToken = await issueClientCredentialsToken(app, "mail-role-app", "mail-role-secret", GRAPH_DEFAULT_SCOPE);
    expect(mailToken.status).toBe(200);
    const denied = await apiJson<{ error: { code: string } }>(app, "GET", "/v1.0/users", {
      token: mailToken.access_token,
    });
    expect(denied.status).toBe(403);
    expect(denied.data.error.code).toBe("Authorization_RequestDenied");

    const noRoleToken = await issueClientCredentialsToken(app, "no-role-app", "no-role-secret", GRAPH_DEFAULT_SCOPE);
    expect(noRoleToken.status).toBe(200);
    for (const path of ["/v1.0/users", "/v1.0/users/testuser@outlook.com"]) {
      const noRoleDenied = await apiJson<{ error: { code: string } }>(app, "GET", path, {
        token: noRoleToken.access_token,
      });
      expect(noRoleDenied.status, path).toBe(403);
      expect(noRoleDenied.data.error.code, path).toBe("Authorization_RequestDenied");
    }
  });

  it("keeps a bot secret on a shared app ID from minting a Graph token", async () => {
    const { app, store } = createMicrosoftTestApp({
      oauth_clients: [oauthClient("shared-bot-app", "graph-only-secret", "Shared Bot App")],
    });
    seedBot(store, "shared-bot-app", "shared-bot-secret", "Shared Bot");

    const botSecretOnGraph = await issueClientCredentialsToken(
      app,
      "shared-bot-app",
      "shared-bot-secret",
      GRAPH_DEFAULT_SCOPE,
    );
    expect(botSecretOnGraph.status).toBe(401);
    expect(botSecretOnGraph.body.error).toBe("invalid_client");
    expect(botSecretOnGraph.access_token).toBe("");

    seedBot(store, "bot-only-app", "bot-only-secret", "Bot Only");
    const botOnly = await issueClientCredentialsToken(app, "bot-only-app", "bot-only-secret", GRAPH_DEFAULT_SCOPE);
    expect(botOnly.status).toBe(401);
    expect(botOnly.body.error).toBe("invalid_client");
    expect(botOnly.access_token).toBe("");
  });

  it("scopes Graph directory reads to the token tenant", async () => {
    const { app } = createMicrosoftTestApp({
      strict_scopes: true,
      users: [
        { email: "alice@tenant-a.example", name: "Alice", tenant_id: "tenant-a" },
        { email: "bob@tenant-b.example", name: "Bob", tenant_id: "tenant-b" },
      ],
      oauth_clients: [
        {
          client_id: "tenant-a-app",
          client_secret: "tenant-a-secret",
          name: "Tenant A App",
          redirect_uris: [REDIRECT_URI],
          tenant_id: "tenant-a",
          app_roles: ["User.Read.All"],
        },
      ],
    });

    const token = await issueClientCredentialsToken(app, "tenant-a-app", "tenant-a-secret", GRAPH_DEFAULT_SCOPE);
    expect(token.status).toBe(200);

    const users = await apiJson<UsersPage>(app, "GET", "/v1.0/users", { token: token.access_token });
    expect(users.status).toBe(200);
    expect(users.data.value.map((user) => user.mail)).toEqual(["alice@tenant-a.example"]);

    const otherTenant = await apiJson<{ error: { code: string } }>(app, "GET", "/v1.0/users/bob@tenant-b.example", {
      token: token.access_token,
    });
    expect(otherTenant.status).toBe(403);
    expect(otherTenant.data.error.code).toBe("ErrorAccessDenied");

    const { app: permissiveApp } = createMicrosoftTestApp({
      users: [
        { email: "alice@tenant-a.example", name: "Alice", tenant_id: "tenant-a" },
        { email: "bob@tenant-b.example", name: "Bob", tenant_id: "tenant-b" },
      ],
      oauth_clients: [
        {
          client_id: "tenant-a-app",
          client_secret: "tenant-a-secret",
          name: "Tenant A App",
          redirect_uris: [REDIRECT_URI],
          tenant_id: "tenant-a",
          app_roles: ["User.Read.All"],
        },
      ],
    });
    const permissiveToken = await issueClientCredentialsToken(
      permissiveApp,
      "tenant-a-app",
      "tenant-a-secret",
      GRAPH_DEFAULT_SCOPE,
    );
    const tokenSchemeRes = await permissiveApp.request("/v1.0/users/bob@tenant-b.example", {
      headers: { Authorization: `token ${permissiveToken.access_token}` },
    });
    expect(tokenSchemeRes.status).toBe(403);
    const bareTokenRes = await permissiveApp.request("/v1.0/users/bob@tenant-b.example", {
      headers: { Authorization: permissiveToken.access_token },
    });
    expect(bareTokenRes.status).toBe(403);
  });

  it("rejects an encoded off-origin tenant in the authorize path", async () => {
    const { app } = createMicrosoftTestApp();

    const res = await api(app, "GET", `/%2F%2Fevil.com/oauth2/v2.0/authorize?client_id=x&redirect_uri=${REDIRECT_URI}`);
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("//evil.com");
  });

  it("evicts expired issued tokens from both Microsoft metadata and the core TokenMap in permissive mode", async () => {
    const { app, store, tokenMap } = createMicrosoftTestApp({
      users: [{ email: "alice@contoso.com", name: "Alice" }],
      oauth_clients: [oauthClient("expiry-app", "expiry-secret", "Expiry App")],
    });
    const issued = await issueDelegatedTokens(app, "alice@contoso.com", "User.Read", "expiry-app", "expiry-secret");
    expect(tokenMap.has(issued.access_token)).toBe(true);

    const tokens = store.getData<Map<string, { expiresAt: number }>>("microsoft.oauth.accessTokens")!;
    tokens.get(issued.access_token)!.expiresAt = Date.now() - 1000;

    const meRes = await api(app, "GET", "/v1.0/me", { token: issued.access_token });
    expect(meRes.status).toBe(401);
    expect(tokenMap.has(issued.access_token)).toBe(false);
    const usersRes = await api(app, "GET", "/v1.0/users", { token: issued.access_token });
    expect(usersRes.status).toBe(401);
  });
});
