import { createHash, randomBytes } from "crypto";
import type { Context, RouteContext, Store } from "@emulators/core";
import {
  escapeHtml,
  renderCardPage,
  renderErrorPage,
  renderFormPostPage,
  renderUserButton,
  matchesRedirectUri,
  constantTimeSecretEqual,
  bodyStr,
  debug,
} from "@emulators/core";
import { getMicrosoftStore } from "../store.js";
import {
  DEFAULT_TENANT_ID,
  bearerToken,
  formatGraphUser,
  graphError,
  odataCollectionResponse,
  resolveUserRef,
} from "../helpers.js";
import { BOT_FRAMEWORK_ISSUER, createMicrosoftIdToken, getMicrosoftPublicJwk } from "../auth.js";
import {
  appRolesForClient,
  audienceForScopes,
  findAccessToken,
  isBotFrameworkScope,
  registerAccessToken,
  revokeAccessToken,
  BOT_DEFAULT_SCOPE,
  GRAPH_DEFAULT_SCOPE,
} from "../tokens.js";
import type { MicrosoftUser } from "../entities.js";

type PendingCode = {
  email: string;
  scope: string;
  redirectUri: string;
  clientId: string;
  nonce: string | null;
  codeChallenge: string | null;
  codeChallengeMethod: string | null;
  created_at: number;
};

type StoredRefreshToken = {
  email: string;
  clientId?: string;
  scope: string;
  nonce: string | null;
  created_at?: number;
};

const PENDING_CODE_TTL_MS = 10 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SERVICE_LABEL = "Microsoft";

function sweepExpired<K, V>(map: Map<K, V>, expired: (value: V) => boolean): void {
  for (const [key, value] of map) {
    if (expired(value)) map.delete(key);
  }
}

function getPendingCodes(store: Store): Map<string, PendingCode> {
  let map = store.getData<Map<string, PendingCode>>("microsoft.oauth.pendingCodes");
  if (!map) {
    map = new Map();
    store.setData("microsoft.oauth.pendingCodes", map);
  }
  sweepExpired(map, isPendingCodeExpired);
  return map;
}

function getRefreshTokens(store: Store): Map<string, StoredRefreshToken> {
  let map = store.getData<Map<string, StoredRefreshToken>>("microsoft.oauth.refreshTokens");
  if (!map) {
    map = new Map();
    store.setData("microsoft.oauth.refreshTokens", map);
  }
  sweepExpired(map, isRefreshTokenExpired);
  return map;
}

function isPendingCodeExpired(p: PendingCode): boolean {
  return Date.now() - p.created_at > PENDING_CODE_TTL_MS;
}

function isRefreshTokenExpired(token: StoredRefreshToken): boolean {
  return token.created_at !== undefined && Date.now() - token.created_at > REFRESH_TOKEN_TTL_MS;
}

function isDefaultScope(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized === ".default" || normalized === GRAPH_DEFAULT_SCOPE || normalized === BOT_DEFAULT_SCOPE;
}

async function readOAuthBody(c: Context): Promise<Record<string, string>> {
  const contentType = c.req.header("Content-Type") ?? "";
  const rawText = await c.req.text();
  if (!contentType.includes("application/json")) {
    return Object.fromEntries(new URLSearchParams(rawText));
  }

  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
  } catch {
    return {};
  }
}

/** Registers Entra ID OAuth 2.0, OIDC discovery, Bot Framework JWKS, Graph user, and mail routes. */
export function oauthRoutes({ app, store, baseUrl, tokenMap }: RouteContext): void {
  const ms = getMicrosoftStore(store);

  const oidcConfig = (tenantId: string) => ({
    issuer: `${baseUrl}/${tenantId}/v2.0`,
    authorization_endpoint: `${baseUrl}/oauth2/v2.0/authorize`,
    token_endpoint: `${baseUrl}/oauth2/v2.0/token`,
    userinfo_endpoint: `${baseUrl}/oidc/userinfo`,
    end_session_endpoint: `${baseUrl}/oauth2/v2.0/logout`,
    jwks_uri: `${baseUrl}/discovery/v2.0/keys`,
    response_types_supported: ["code"],
    response_modes_supported: ["query", "fragment", "form_post"],
    subject_types_supported: ["pairwise"],
    id_token_signing_alg_values_supported: ["RS256"],
    scopes_supported: [
      "openid",
      "email",
      "profile",
      "offline_access",
      "User.Read",
      "User.Read.All",
      "Mail.Read",
      "Mail.ReadWrite",
      "Mail.Send",
      "Team.ReadBasic.All",
      "Channel.ReadBasic.All",
      "ChannelMessage.Read.All",
      "ChannelMessage.Send",
      "Chat.Read",
      "Chat.ReadWrite",
      "ChatMessage.Send",
      ".default",
    ],
    grant_types_supported: ["authorization_code", "refresh_token", "client_credentials"],
    token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
    claims_supported: [
      "sub",
      "iss",
      "aud",
      "exp",
      "iat",
      "nonce",
      "name",
      "email",
      "given_name",
      "family_name",
      "preferred_username",
      "oid",
      "tid",
      "ver",
    ],
    code_challenge_methods_supported: ["plain", "S256"],
  });

  app.get("/.well-known/openid-configuration", (c) => {
    return c.json(oidcConfig(DEFAULT_TENANT_ID));
  });

  app.get("/:tenant/v2.0/.well-known/openid-configuration", (c) => {
    const tenant = c.req.param("tenant");
    if (!/^[A-Za-z0-9._-]+$/.test(tenant)) {
      return c.json({ error: "invalid_tenant", error_description: "Invalid tenant identifier." }, 400);
    }
    return c.json(
      oidcConfig(
        tenant === "common" || tenant === "organizations" || tenant === "consumers" ? DEFAULT_TENANT_ID : tenant,
      ),
    );
  });

  const botFrameworkOidc = () => ({
    issuer: BOT_FRAMEWORK_ISSUER,
    authorization_endpoint: `${baseUrl}/oauth2/v2.0/authorize`,
    jwks_uri: `${baseUrl}/v1/.well-known/keys`,
    id_token_signing_alg_values_supported: ["RS256"],
    token_endpoint_auth_methods_supported: ["private_key_jwt"],
  });

  app.get("/v1/.well-known/openidconfiguration", (c) => c.json(botFrameworkOidc()));
  app.get("/botframework/v1/.well-known/openidconfiguration", (c) => c.json(botFrameworkOidc()));

  const serveJwks = async (c: Context) => {
    const jwk = await getMicrosoftPublicJwk();
    return c.json({ keys: [jwk] });
  };

  app.get("/discovery/v2.0/keys", serveJwks);
  app.get("/v1/.well-known/keys", serveJwks);

  const handleAuthorizeGet = (c: Context) => {
    const client_id = c.req.query("client_id") ?? "";
    const redirect_uri = c.req.query("redirect_uri") ?? "";
    const scope = c.req.query("scope") ?? "";
    const state = c.req.query("state") ?? "";
    const nonce = c.req.query("nonce") ?? "";
    const response_mode = c.req.query("response_mode") ?? "query";
    const code_challenge = c.req.query("code_challenge") ?? "";
    const code_challenge_method = c.req.query("code_challenge_method") ?? "";

    const clientsConfigured = ms.oauthClients.all().length > 0;
    let clientName = "";
    if (clientsConfigured) {
      const client = ms.oauthClients.findOneBy("client_id", client_id);
      if (!client) {
        return c.html(
          renderErrorPage("Application not found", `The client_id '${client_id}' is not registered.`, SERVICE_LABEL),
          400,
        );
      }
      if (redirect_uri && !matchesRedirectUri(redirect_uri, client.redirect_uris)) {
        return c.html(
          renderErrorPage(
            "Redirect URI mismatch",
            "The redirect_uri is not registered for this application.",
            SERVICE_LABEL,
          ),
          400,
        );
      }
      clientName = client.name;
    }

    const subtitleText = clientName
      ? `Sign in to <strong>${escapeHtml(clientName)}</strong> with your Microsoft account.`
      : "Choose a seeded user to continue.";

    const params = c.req.param();
    const tenant = "tenant" in params ? params.tenant : undefined;
    if (tenant !== undefined && !/^[A-Za-z0-9._-]+$/.test(tenant)) {
      return c.html(renderErrorPage("Invalid tenant", "The tenant identifier is invalid.", SERVICE_LABEL), 400);
    }
    const callbackAction = tenant
      ? `/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize/callback`
      : "/oauth2/v2.0/authorize/callback";

    const users = ms.users.all();
    const userButtons = users
      .map((user) => {
        return renderUserButton({
          letter: (user.email[0] ?? "?").toUpperCase(),
          login: user.email,
          name: user.name,
          email: user.email,
          formAction: callbackAction,
          hiddenFields: {
            email: user.email,
            redirect_uri,
            scope,
            state,
            nonce,
            client_id,
            response_mode,
            code_challenge,
            code_challenge_method,
          },
        });
      })
      .join("\n");

    const body = users.length === 0 ? '<p class="empty">No users in the emulator store.</p>' : userButtons;

    return c.html(renderCardPage("Sign in with Microsoft", subtitleText, body, SERVICE_LABEL));
  };

  app.get("/oauth2/v2.0/authorize", handleAuthorizeGet);
  app.get("/:tenant/oauth2/v2.0/authorize", handleAuthorizeGet);

  const handleAuthorizeCallback = async (c: Context) => {
    const params = c.req.param();
    const tenant = "tenant" in params ? params.tenant : undefined;
    if (tenant !== undefined && !/^[A-Za-z0-9._-]+$/.test(tenant)) {
      return c.html(renderErrorPage("Invalid tenant", "The tenant identifier is invalid.", SERVICE_LABEL), 400);
    }
    const body = await c.req.parseBody();
    const email = bodyStr(body.email);
    const redirect_uri = bodyStr(body.redirect_uri);
    const scope = bodyStr(body.scope);
    const state = bodyStr(body.state);
    const client_id = bodyStr(body.client_id);
    const nonce = bodyStr(body.nonce);
    const response_mode = bodyStr(body.response_mode) || "query";
    const code_challenge = bodyStr(body.code_challenge);
    const code_challenge_method = bodyStr(body.code_challenge_method);

    const clientsConfigured = ms.oauthClients.all().length > 0;
    if (clientsConfigured) {
      const client = ms.oauthClients.findOneBy("client_id", client_id);
      if (!client) {
        return c.html(
          renderErrorPage("Application not found", `The client_id '${client_id}' is not registered.`, SERVICE_LABEL),
          400,
        );
      }
      if (redirect_uri && !matchesRedirectUri(redirect_uri, client.redirect_uris)) {
        return c.html(
          renderErrorPage(
            "Redirect URI mismatch",
            "The redirect_uri is not registered for this application.",
            SERVICE_LABEL,
          ),
          400,
        );
      }
    }

    const code = randomBytes(20).toString("hex");

    getPendingCodes(store).set(code, {
      email,
      scope,
      redirectUri: redirect_uri,
      clientId: client_id,
      nonce: nonce || null,
      codeChallenge: code_challenge || null,
      codeChallengeMethod: code_challenge_method || null,
      created_at: Date.now(),
    });

    debug("microsoft.oauth", `[Microsoft callback] code=${code.slice(0, 8)}... email=${email}`);

    if (response_mode === "form_post") {
      return c.html(renderFormPostPage(redirect_uri, { code, state }, SERVICE_LABEL));
    }

    const url = new URL(redirect_uri);
    url.searchParams.set("code", code);
    if (state) url.searchParams.set("state", state);

    return c.redirect(url.toString(), 302);
  };

  app.post("/oauth2/v2.0/authorize/callback", handleAuthorizeCallback);
  app.post("/:tenant/oauth2/v2.0/authorize/callback", handleAuthorizeCallback);

  const handleTokenExchange = async (c: Context) => {
    const body = await readOAuthBody(c);

    const grant_type = body.grant_type ?? "";
    const code = body.code ?? "";
    let client_id = body.client_id ?? "";
    let client_secret = body.client_secret ?? "";
    const refresh_token = body.refresh_token ?? "";
    const redirect_uri = body.redirect_uri ?? "";
    const code_verifier = body.code_verifier;
    const scope = body.scope ?? "";

    const authHeader = c.req.header("Authorization") ?? "";
    if (authHeader.startsWith("Basic ")) {
      const decoded = Buffer.from(authHeader.slice(6), "base64").toString();
      const sep = decoded.indexOf(":");
      if (sep !== -1) {
        const headerId = decodeURIComponent(decoded.slice(0, sep));
        const headerSecret = decodeURIComponent(decoded.slice(sep + 1));
        if (!client_id) client_id = headerId;
        if (!client_secret) client_secret = headerSecret;
      }
    }

    const invalidClientSecret = () => ({
      error: c.json({ error: "invalid_client", error_description: "The client_secret is incorrect." }, 401),
      bot: undefined,
    });
    const matchBot = () => {
      const bot = ms.bots.findOneBy("app_id", client_id);
      if (!bot) return undefined;
      return constantTimeSecretEqual(client_secret, bot.app_secret) ? { error: null, bot } : invalidClientSecret();
    };
    const matchClient = () => {
      const client = ms.oauthClients.findOneBy("client_id", client_id);
      if (!client) return undefined;
      return constantTimeSecretEqual(client_secret, client.client_secret)
        ? { error: null, bot: undefined }
        : invalidClientSecret();
    };

    const requestedScopes = scope.split(/\s+/).filter(Boolean);
    const wantsBotFramework = requestedScopes.some(isBotFrameworkScope);

    const validateClientCredentials = (allowBots = false) => {
      const botScopeOnly =
        wantsBotFramework ||
        requestedScopes.length === 0 ||
        requestedScopes.every((value) => value.trim().toLowerCase() === ".default");
      const candidates =
        allowBots && botScopeOnly
          ? wantsBotFramework
            ? [matchBot, matchClient]
            : [matchClient, matchBot]
          : [matchClient];

      for (const candidate of candidates) {
        const result = candidate();
        if (result) return result;
      }

      if (ms.oauthClients.count() === 0 && (!allowBots || ms.bots.count() === 0)) {
        return { error: null, bot: undefined };
      }

      return {
        error: c.json({ error: "invalid_client", error_description: "The client_id is incorrect." }, 401),
        bot: undefined,
      };
    };

    if (grant_type === "authorization_code") {
      const { error: clientError } = validateClientCredentials();
      if (clientError) return clientError;

      const pendingMap = getPendingCodes(store);
      const pending = pendingMap.get(code);
      if (!pending || isPendingCodeExpired(pending)) {
        if (pending) pendingMap.delete(code);
        return c.json({ error: "invalid_grant", error_description: "The code is incorrect or expired." }, 400);
      }

      if (pending.redirectUri && redirect_uri && pending.redirectUri !== redirect_uri) {
        pendingMap.delete(code);
        return c.json(
          {
            error: "invalid_grant",
            error_description: "The redirect_uri does not match the one used in the authorization request.",
          },
          400,
        );
      }

      if (pending.codeChallenge !== null) {
        if (code_verifier === undefined) {
          return c.json({ error: "invalid_grant", error_description: "PKCE verification failed." }, 400);
        }
        const method = (pending.codeChallengeMethod ?? "plain").toLowerCase();
        if (method === "s256") {
          const expected = createHash("sha256").update(code_verifier).digest("base64url");
          if (expected !== pending.codeChallenge) {
            return c.json({ error: "invalid_grant", error_description: "PKCE verification failed." }, 400);
          }
        } else if (method === "plain") {
          if (code_verifier !== pending.codeChallenge) {
            return c.json({ error: "invalid_grant", error_description: "PKCE verification failed." }, 400);
          }
        } else {
          return c.json({ error: "invalid_grant", error_description: "PKCE verification failed." }, 400);
        }
      }

      pendingMap.delete(code);

      const user = ms.users.findOneBy("email", pending.email as MicrosoftUser["email"]);
      if (!user) {
        return c.json({ error: "invalid_grant", error_description: "User not found." }, 400);
      }

      const accessToken = "microsoft_" + randomBytes(20).toString("base64url");
      const refreshToken = "r_microsoft_" + randomBytes(20).toString("base64url");
      const scopes = pending.scope ? pending.scope.split(/\s+/).filter(Boolean) : [];

      if (tokenMap) {
        tokenMap.set(accessToken, { login: user.email, id: user.id, scopes });
      }
      registerAccessToken(store, {
        token: accessToken,
        tokenType: "delegated",
        audience: "graph",
        clientId: pending.clientId,
        tenantId: user.tenant_id,
        userOid: user.oid,
        userEmail: user.email,
        scopes,
        roles: [],
      });

      getRefreshTokens(store).set(refreshToken, {
        email: user.email,
        clientId: pending.clientId,
        scope: pending.scope,
        nonce: pending.nonce,
        created_at: Date.now(),
      });

      const idToken = await createMicrosoftIdToken(user, pending.clientId, pending.nonce, baseUrl);

      debug("microsoft.oauth", `[Microsoft token] issued token for ${user.email}`);

      return c.json({
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: 3600,
        scope: pending.scope || "openid email profile",
        refresh_token: refreshToken,
        id_token: idToken,
      });
    }

    if (grant_type === "refresh_token") {
      const { error: clientError } = validateClientCredentials();
      if (clientError) return clientError;

      const refreshMap = getRefreshTokens(store);
      const stored = refreshMap.get(refresh_token);
      if (!stored || (stored.clientId && stored.clientId !== client_id)) {
        return c.json({ error: "invalid_grant", error_description: "The refresh_token is invalid." }, 400);
      }

      const user = ms.users.findOneBy("email", stored.email as MicrosoftUser["email"]);
      if (!user) {
        return c.json({ error: "invalid_grant", error_description: "User not found." }, 400);
      }

      const accessToken = "microsoft_" + randomBytes(20).toString("base64url");
      const newRefreshToken = "r_microsoft_" + randomBytes(20).toString("base64url");
      const scopes = stored.scope ? stored.scope.split(/\s+/).filter(Boolean) : [];

      if (tokenMap) {
        tokenMap.set(accessToken, { login: user.email, id: user.id, scopes });
      }
      registerAccessToken(store, {
        token: accessToken,
        tokenType: "delegated",
        audience: "graph",
        clientId: stored.clientId || client_id,
        tenantId: user.tenant_id,
        userOid: user.oid,
        userEmail: user.email,
        scopes,
        roles: [],
      });

      refreshMap.delete(refresh_token);
      refreshMap.set(newRefreshToken, {
        email: stored.email,
        clientId: stored.clientId,
        scope: stored.scope,
        nonce: stored.nonce,
        created_at: Date.now(),
      });

      const idToken = await createMicrosoftIdToken(user, stored.clientId || client_id, stored.nonce, baseUrl);

      debug("microsoft.oauth", `[Microsoft refresh] issued new token for ${user.email}`);

      return c.json({
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: 3600,
        scope: stored.scope || "openid email profile",
        refresh_token: newRefreshToken,
        id_token: idToken,
      });
    }

    if (grant_type === "client_credentials") {
      if (requestedScopes.length > 1 || (requestedScopes.length === 1 && !isDefaultScope(requestedScopes[0]!))) {
        return c.json(
          {
            error: "invalid_scope",
            error_description:
              "AADSTS70011: The scope parameter for client_credentials must be a single resource identifier suffixed with '/.default'.",
          },
          400,
        );
      }

      const { error: clientError, bot } = validateClientCredentials(true);
      if (clientError) return clientError;

      const accessToken = "microsoft_" + randomBytes(20).toString("base64url");
      const client = bot ? undefined : ms.oauthClients.findOneBy("client_id", client_id);
      const scopes = bot
        ? [BOT_DEFAULT_SCOPE]
        : requestedScopes.length
          ? requestedScopes.map((value) => (value.trim().toLowerCase() === ".default" ? GRAPH_DEFAULT_SCOPE : value))
          : [GRAPH_DEFAULT_SCOPE];
      const audience = bot ? "botframework" : audienceForScopes(scopes);

      if (tokenMap) {
        tokenMap.set(accessToken, { login: client_id, id: 0, scopes });
      }
      registerAccessToken(store, {
        token: accessToken,
        tokenType: "application",
        audience,
        clientId: client_id,
        tenantId: bot?.tenant_id ?? client?.tenant_id ?? DEFAULT_TENANT_ID,
        ...(bot ? { botAppId: bot.app_id } : {}),
        scopes,
        roles: audience === "graph" ? appRolesForClient(client) : [],
      });

      debug("microsoft.oauth", `[Microsoft client_credentials] issued token for ${client_id}`);

      return c.json({
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: 3600,
        scope: scope || ".default",
      });
    }

    return c.json(
      {
        error: "unsupported_grant_type",
        error_description: "Only authorization_code, refresh_token, and client_credentials are supported.",
      },
      400,
    );
  };

  app.post("/oauth2/v2.0/token", handleTokenExchange);
  app.post("/:tenant/oauth2/v2.0/token", handleTokenExchange);

  app.get("/oidc/userinfo", (c) => {
    const authUser = c.get("authUser");
    if (!authUser) {
      return c.json({ error: "invalid_token", error_description: "Authentication required." }, 401);
    }

    const user = ms.users.findOneBy("email", authUser.login as MicrosoftUser["email"]);
    if (!user) {
      return c.json({ error: "invalid_token", error_description: "User not found." }, 401);
    }

    return c.json({
      sub: user.oid,
      email: user.email,
      name: user.name,
      given_name: user.given_name,
      family_name: user.family_name,
      preferred_username: user.preferred_username,
    });
  });

  app.get("/v1.0/me", (c) => {
    const authUser = c.get("authUser");
    if (!authUser) {
      return graphError(c, 401, "InvalidAuthenticationToken", "Authentication required.");
    }

    const user = ms.users.findOneBy("email", authUser.login as MicrosoftUser["email"]);
    if (!user) {
      return graphError(c, 404, "Request_ResourceNotFound", "User not found.");
    }

    return c.json(formatGraphUser(user, baseUrl, true));
  });

  app.post("/:tenant/oauth2/token", async (c) => {
    const body = await readOAuthBody(c);

    const resource = body.resource ?? "";
    if (resource && !body.scope) {
      const normalized = resource.endsWith("/") ? resource : resource + "/";
      body.scope = normalized + ".default";
    }

    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(body)) {
      if (key !== "resource") {
        params.set(key, value);
      }
    }

    const v2Req = new Request(`${baseUrl}/oauth2/v2.0/token`, {
      method: "POST",
      headers: new Headers({
        "Content-Type": "application/x-www-form-urlencoded",
        ...(c.req.header("Authorization") ? { Authorization: c.req.header("Authorization")! } : {}),
      }),
      body: params.toString(),
    });

    return app.fetch(v2Req);
  });

  app.get("/v1.0/users", (c) => {
    const token = bearerToken(c);
    const issued = token ? findAccessToken(store, token) : undefined;
    const users = issued ? ms.users.all().filter((user) => user.tenant_id === issued.tenantId) : ms.users.all();
    return c.json(odataCollectionResponse(c, baseUrl, "users", users, (user) => formatGraphUser(user)));
  });

  app.get("/v1.0/users/:id", (c) => {
    const userId = c.req.param("id");
    const token = bearerToken(c);
    const issued = token ? findAccessToken(store, token) : undefined;
    const user = resolveUserRef(ms, userId);
    if (!user) {
      return graphError(
        c,
        404,
        "Request_ResourceNotFound",
        `Resource '${userId}' does not exist or one of its queried reference-property objects are not present.`,
      );
    }
    if (issued && user.tenant_id !== issued.tenantId) {
      return graphError(c, 403, "ErrorAccessDenied", "Access to resources in another tenant is denied.");
    }

    return c.json(formatGraphUser(user, baseUrl, true));
  });

  app.get("/oauth2/v2.0/logout", (c) => {
    const post_logout_redirect_uri = c.req.query("post_logout_redirect_uri");
    if (post_logout_redirect_uri) {
      if (ms.oauthClients.count() > 0) {
        const allowed = ms.oauthClients
          .all()
          .some((client) => matchesRedirectUri(post_logout_redirect_uri, client.redirect_uris));
        if (!allowed) {
          return c.text("Invalid post_logout_redirect_uri", 400);
        }
      }
      return c.redirect(post_logout_redirect_uri, 302);
    }
    return c.text("Logged out", 200);
  });

  app.post("/oauth2/v2.0/revoke", async (c) => {
    const token = (await readOAuthBody(c)).token ?? "";

    if (token) {
      tokenMap?.delete(token);
      revokeAccessToken(store, token);
      getRefreshTokens(store).delete(token);
    }

    return c.body(null, 200);
  });
}
