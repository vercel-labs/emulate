import { describe, expect, it } from "vitest";
import { Hono, Store, WebhookDispatcher, authMiddleware, type TokenMap } from "@emulators/core";
import { getMicrosoftStore, microsoftPlugin, seedFromConfig, type MicrosoftSeedConfig } from "../index.js";
import { DEFAULT_TENANT_ID } from "../helpers.js";

const base = "http://localhost:4005";
const redirectUri = "http://localhost:3000/callback";

function createAuthApp(seedConfig?: MicrosoftSeedConfig) {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map();
  const app = new Hono();
  app.use("*", authMiddleware(tokenMap));
  microsoftPlugin.register(app as any, store, webhooks, base, tokenMap);
  microsoftPlugin.seed?.(store, base);
  if (seedConfig) {
    seedFromConfig(store, base, seedConfig);
  }
  return { app, store, tokenMap };
}

function requestClientCredentials(app: Hono, clientId: string, clientSecret: string, scope: string) {
  return app.request(`${base}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
      scope,
    }).toString(),
  });
}

async function issueClientCredentialsToken(
  app: Hono,
  clientId: string,
  clientSecret: string,
  scope: string,
): Promise<string> {
  const res = await requestClientCredentials(app, clientId, clientSecret, scope);
  expect(res.status).toBe(200);
  return ((await res.json()) as { access_token: string }).access_token;
}

async function issueDelegatedToken(
  app: Hono,
  email: string,
  scope: string,
  clientId: string,
  clientSecret: string,
): Promise<string> {
  const callbackRes = await app.request(`${base}/oauth2/v2.0/authorize/callback`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      email,
      redirect_uri: redirectUri,
      scope,
      state: "test-state",
      nonce: "",
      client_id: clientId,
      response_mode: "query",
      code_challenge: "",
      code_challenge_method: "",
    }).toString(),
  });
  expect(callbackRes.status).toBe(302);
  const code = new URL(callbackRes.headers.get("location")!).searchParams.get("code")!;

  const tokenRes = await app.request(`${base}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  return ((await tokenRes.json()) as { access_token: string }).access_token;
}

describe("Microsoft Teams auth model", () => {
  it("lists Graph users with pagination and the documented default properties", async () => {
    const { app } = createAuthApp({
      users: [
        { email: "alice@contoso.com", name: "Alice" },
        { email: "bob@contoso.com", name: "Bob" },
        { email: "carol@contoso.com", name: "Carol" },
      ],
    });

    const firstRes = await app.request(`${base}/v1.0/users?$top=2`);
    expect(firstRes.status).toBe(200);
    const page1 = (await firstRes.json()) as {
      value: Array<Record<string, unknown>>;
      "@odata.count": number;
      "@odata.nextLink"?: string;
    };
    expect(page1["@odata.count"]).toBe(4);
    expect(page1.value).toHaveLength(2);
    expect(page1.value.map((user) => user.mail)).toEqual(["testuser@outlook.com", "alice@contoso.com"]);

    const defaultUser = page1.value[0]!;
    expect(defaultUser.businessPhones).toEqual([]);
    expect(defaultUser.jobTitle).toBeNull();
    expect(defaultUser.mobilePhone).toBeNull();
    expect(defaultUser.officeLocation).toBeNull();
    expect(defaultUser.preferredLanguage).toBeNull();
    expect(defaultUser.displayName).toBe("Test User");
    expect(defaultUser.userPrincipalName).toBe("testuser@outlook.com");

    const nextLink = page1["@odata.nextLink"];
    expect(nextLink).toBeDefined();
    expect(new URL(nextLink!).searchParams.get("$skiptoken")).toBe("2");

    const secondRes = await app.request(nextLink!);
    expect(secondRes.status).toBe(200);
    const page2 = (await secondRes.json()) as {
      value: Array<Record<string, unknown>>;
      "@odata.nextLink"?: string;
    };
    expect(page2.value.map((user) => user.mail)).toEqual(["bob@contoso.com", "carol@contoso.com"]);
    expect(page2["@odata.nextLink"]).toBeUndefined();
  });

  it("serves Bot Framework OpenID metadata and the shared JWKS", async () => {
    const { app } = createAuthApp();

    for (const path of ["/v1/.well-known/openidconfiguration", "/botframework/v1/.well-known/openidconfiguration"]) {
      const res = await app.request(`${base}${path}`);
      expect(res.status, path).toBe(200);
      const metadata = (await res.json()) as Record<string, unknown>;
      expect(metadata.issuer).toBe("https://api.botframework.com");
      expect(metadata.jwks_uri).toBe(`${base}/v1/.well-known/keys`);
      expect(metadata.id_token_signing_alg_values_supported).toEqual(["RS256"]);
      expect(metadata.token_endpoint_auth_methods_supported).toEqual(["private_key_jwt"]);
    }

    const jwksRes = await app.request(`${base}/v1/.well-known/keys`);
    expect(jwksRes.status).toBe(200);
    const jwks = (await jwksRes.json()) as { keys: Array<Record<string, unknown>> };
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]!.kid).toBe("emulate-microsoft-1");
    expect(jwks.keys[0]!.alg).toBe("RS256");
    expect(jwks.keys[0]!.use).toBe("sig");
    expect(jwks.keys[0]!.kty).toBe("RSA");
  });

  it("enforces strict_scopes for missing, forged, and insufficient tokens", async () => {
    const { app } = createAuthApp({
      strict_scopes: true,
      oauth_clients: [
        {
          client_id: "strict-client",
          client_secret: "strict-secret",
          name: "Strict App",
          redirect_uris: [redirectUri],
        },
      ],
    });

    const missing = await app.request(`${base}/v1.0/users`);
    expect(missing.status).toBe(401);

    const forged = await app.request(`${base}/v1.0/users`, {
      headers: { Authorization: "Bearer fabricated-token" },
    });
    expect(forged.status).toBe(401);

    const insufficient = await issueDelegatedToken(
      app,
      "testuser@outlook.com",
      "Mail.Read",
      "strict-client",
      "strict-secret",
    );
    const denied = await app.request(`${base}/v1.0/users`, {
      headers: { Authorization: `Bearer ${insufficient}` },
    });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe("Authorization_RequestDenied");

    const valid = await issueDelegatedToken(app, "testuser@outlook.com", "User.Read", "strict-client", "strict-secret");
    const users = await app.request(`${base}/v1.0/users`, {
      headers: { Authorization: `Bearer ${valid}` },
    });
    expect(users.status).toBe(200);

    const meRes = await app.request(`${base}/v1.0/me`, {
      headers: { Authorization: `Bearer ${valid}` },
    });
    expect(meRes.status).toBe(200);
    expect(((await meRes.json()) as { mail: string }).mail).toBe("testuser@outlook.com");
  });

  it("selects the credential registry by scope when a bot and an OAuth client share an app ID", async () => {
    const { app, store } = createAuthApp({
      oauth_clients: [
        {
          client_id: "shared-app-id",
          client_secret: "graph-secret",
          name: "Shared Graph Client",
          redirect_uris: [redirectUri],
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

    const graphToken = await issueClientCredentialsToken(
      app,
      "shared-app-id",
      "graph-secret",
      "https://graph.microsoft.com/.default",
    );
    expect(graphToken.startsWith("microsoft_")).toBe(true);

    const botToken = await issueClientCredentialsToken(
      app,
      "shared-app-id",
      "bot-secret",
      "https://api.botframework.com/.default",
    );
    expect(botToken.startsWith("microsoft_")).toBe(true);

    const graphScopeWithBotSecret = await requestClientCredentials(
      app,
      "shared-app-id",
      "bot-secret",
      "https://graph.microsoft.com/.default",
    );
    expect(graphScopeWithBotSecret.status).toBe(401);

    const botScopeWithGraphSecret = await requestClientCredentials(
      app,
      "shared-app-id",
      "graph-secret",
      "https://api.botframework.com/.default",
    );
    expect(botScopeWithGraphSecret.status).toBe(401);
  });

  it("matches Graph resource-prefixed delegated scopes under strict scopes", async () => {
    const { app } = createAuthApp({
      strict_scopes: true,
      oauth_clients: [
        {
          client_id: "scope-app",
          client_secret: "scope-secret",
          name: "Scope App",
          redirect_uris: [redirectUri],
        },
      ],
    });

    for (const scope of ["https://graph.microsoft.com/User.Read", "HTTPS://GRAPH.MICROSOFT.COM/user.read"]) {
      const token = await issueDelegatedToken(app, "testuser@outlook.com", scope, "scope-app", "scope-secret");
      const me = await app.request(`${base}/v1.0/me`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(me.status, scope).toBe(200);
    }

    const botScopeDelegated = await issueDelegatedToken(
      app,
      "testuser@outlook.com",
      "https://api.botframework.com/.default",
      "scope-app",
      "scope-secret",
    );
    const denied = await app.request(`${base}/v1.0/me`, {
      headers: { Authorization: `Bearer ${botScopeDelegated}` },
    });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe("Authorization_RequestDenied");
  });

  it("rejects Bot Framework application tokens on Graph routes under strict scopes", async () => {
    const { app, store } = createAuthApp({
      strict_scopes: true,
      oauth_clients: [
        {
          client_id: "graph-client",
          client_secret: "graph-client-secret",
          name: "Graph Client",
          redirect_uris: [redirectUri],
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

    const botToken = await issueClientCredentialsToken(
      app,
      "scope-bot",
      "scope-bot-secret",
      "https://api.botframework.com/.default",
    );
    const users = await app.request(`${base}/v1.0/users`, {
      headers: { Authorization: `Bearer ${botToken}` },
    });
    expect(users.status).toBe(403);
    expect(((await users.json()) as { error: { code: string } }).error.code).toBe("Authorization_RequestDenied");
  });

  it("keeps Bot Framework credentials out of a shared OAuth client's mailbox", async () => {
    const { app, store } = createAuthApp({
      oauth_clients: [
        {
          client_id: "shared-mail-app",
          client_secret: "graph-secret",
          name: "Shared Mail App",
          redirect_uris: [redirectUri],
          app_roles: ["Mail.ReadWrite", "Mail.Send"],
        },
        {
          client_id: "graph-only-app",
          client_secret: "graph-only-secret",
          name: "Graph Only App",
          redirect_uris: [redirectUri],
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

    const botToken = await issueClientCredentialsToken(
      app,
      "shared-mail-app",
      "bot-secret",
      "https://api.botframework.com/.default",
    );
    for (const request of [
      { path: "/v1.0/users/testuser@outlook.com/mailFolders", method: "GET" },
      { path: "/v1.0/users/testuser@outlook.com/messages", method: "POST" },
      { path: "/v1.0/users/testuser@outlook.com/sendMail", method: "POST" },
    ]) {
      const res = await app.request(`${base}${request.path}`, {
        method: request.method,
        headers: { Authorization: `Bearer ${botToken}`, "Content-Type": "application/json" },
        body: request.method === "POST" ? JSON.stringify({}) : undefined,
      });
      expect(res.status, request.path).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code, request.path).toBe("ErrorAccessDenied");
    }

    const graphToken = await issueClientCredentialsToken(
      app,
      "shared-mail-app",
      "graph-secret",
      "https://graph.microsoft.com/.default",
    );
    const allowed = await app.request(`${base}/v1.0/users/testuser@outlook.com/mailFolders`, {
      headers: { Authorization: `Bearer ${graphToken}` },
    });
    expect(allowed.status).toBe(200);

    const botScopeClientToken = await issueClientCredentialsToken(
      app,
      "graph-only-app",
      "graph-only-secret",
      "https://api.botframework.com/.default",
    );
    const botAudienceDenied = await app.request(`${base}/v1.0/users/testuser@outlook.com/mailFolders`, {
      headers: { Authorization: `Bearer ${botScopeClientToken}` },
    });
    expect(botAudienceDenied.status).toBe(403);
    expect(((await botAudienceDenied.json()) as { error: { code: string } }).error.code).toBe("ErrorAccessDenied");
  });

  it("rejects application tokens on /v1.0/me and revokes delegated tokens across Graph and Mail", async () => {
    const { app } = createAuthApp({
      strict_scopes: true,
      users: [{ email: "alice@contoso.com", name: "Alice" }],
      oauth_clients: [
        {
          client_id: "principal-app",
          client_secret: "principal-app-secret",
          name: "Principal App",
          redirect_uris: [redirectUri],
        },
      ],
    });

    const appToken = await issueClientCredentialsToken(
      app,
      "principal-app",
      "principal-app-secret",
      "https://graph.microsoft.com/.default",
    );
    const appOnMe = await app.request(`${base}/v1.0/me`, {
      headers: { Authorization: `Bearer ${appToken}` },
    });
    expect(appOnMe.status).toBe(403);

    const delegated = await issueDelegatedToken(
      app,
      "alice@contoso.com",
      "User.Read Mail.Read",
      "principal-app",
      "principal-app-secret",
    );

    const meBefore = await app.request(`${base}/v1.0/me`, {
      headers: { Authorization: `Bearer ${delegated}` },
    });
    expect(meBefore.status).toBe(200);

    const mailBefore = await app.request(`${base}/v1.0/me/mailFolders`, {
      headers: { Authorization: `Bearer ${delegated}` },
    });
    expect(mailBefore.status).toBe(200);

    const revoke = await app.request(`${base}/oauth2/v2.0/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: delegated }).toString(),
    });
    expect(revoke.status).toBe(200);

    const meAfter = await app.request(`${base}/v1.0/me`, {
      headers: { Authorization: `Bearer ${delegated}` },
    });
    expect(meAfter.status).toBe(401);

    const mailAfter = await app.request(`${base}/v1.0/me/mailFolders`, {
      headers: { Authorization: `Bearer ${delegated}` },
    });
    expect(mailAfter.status).toBe(401);
  });

  it("rejects an encoded off-origin tenant in the authorize path", async () => {
    const { app } = createAuthApp();

    const res = await app.request(
      `${base}/%2F%2Fevil.com/oauth2/v2.0/authorize?client_id=x&redirect_uri=${redirectUri}`,
    );
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("//evil.com");
  });
});
