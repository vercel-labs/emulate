import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { AppEnv, Context, Hono, MiddlewareHandler, Store } from "@emulators/core";
import type { MicrosoftUser } from "./entities.js";
import { getMicrosoftStore, isMicrosoftStrictScopes } from "./store.js";
import { findAccessToken, canonicalScope, BOT_DEFAULT_SCOPE, GRAPH_DEFAULT_SCOPE } from "./tokens.js";
import { graphError, normalizeODataPath, strictBearerToken } from "./helpers.js";

const keyPairPromise = generateKeyPair("RS256");

/** Key identifier advertised in Microsoft JWKS endpoints. */
export const MICROSOFT_KID = "emulate-microsoft-1";

/** Bot Framework issuer advertised by Bot Framework OpenID metadata. */
export const BOT_FRAMEWORK_ISSUER = "https://api.botframework.com";

/** Exports the emulator's RSA public key as a JWK. */
export async function getMicrosoftPublicJwk() {
  const { publicKey } = await keyPairPromise;
  const jwk = await exportJWK(publicKey);
  return {
    ...jwk,
    kid: MICROSOFT_KID,
    use: "sig",
    alg: "RS256",
  };
}

/** Signs an Entra ID v2.0 RS256 ID token for the given user and client. */
export async function createMicrosoftIdToken(
  user: MicrosoftUser,
  clientId: string,
  nonce: string | null,
  baseUrl: string,
): Promise<string> {
  const { privateKey } = await keyPairPromise;
  const now = Math.floor(Date.now() / 1000);

  const builder = new SignJWT({
    sub: user.oid,
    email: user.email,
    name: user.name,
    given_name: user.given_name,
    family_name: user.family_name,
    preferred_username: user.preferred_username,
    oid: user.oid,
    tid: user.tenant_id,
    ver: "2.0",
    ...(user.xms_edov !== undefined ? { xms_edov: user.xms_edov } : {}),
    ...(nonce ? { nonce } : {}),
  })
    .setProtectedHeader({ alg: "RS256", kid: MICROSOFT_KID, typ: "JWT" })
    .setIssuer(`${baseUrl}/${user.tenant_id}/v2.0`)
    .setAudience(clientId)
    .setIssuedAt(now)
    .setExpirationTime("1h");

  return builder.sign(privateKey);
}

/** Signs a Bot Framework RS256 JWT for authenticating outbound activity webhooks. */
export async function createBotFrameworkToken(appId: string, serviceUrl: string): Promise<string> {
  const { privateKey } = await keyPairPromise;
  const now = Math.floor(Date.now() / 1000);

  return new SignJWT({
    serviceurl: serviceUrl,
    ver: "1.0",
  })
    .setProtectedHeader({ alg: "RS256", kid: MICROSOFT_KID, typ: "JWT" })
    .setIssuer(BOT_FRAMEWORK_ISSUER)
    .setAudience(appId)
    .setIssuedAt(now)
    .setExpirationTime("1h")
    .sign(privateKey);
}

const DEFAULT_APP_SCOPES = [GRAPH_DEFAULT_SCOPE];
const BOT_APP_SCOPES = [BOT_DEFAULT_SCOPE];
const SIMULATOR_SCOPES = [BOT_DEFAULT_SCOPE, GRAPH_DEFAULT_SCOPE];

const ROUTE_SCOPES: Record<string, string[]> = {
  "GET /v1.0/me": ["User.Read", "User.Read.All", ...DEFAULT_APP_SCOPES],
  "GET /v1.0/users": ["User.Read.All", "User.ReadBasic.All", "User.Read", ...DEFAULT_APP_SCOPES],
  "GET /v1.0/users/:id": ["User.Read.All", "User.ReadBasic.All", "User.Read", ...DEFAULT_APP_SCOPES],
  "GET /v1.0/me/joinedTeams": ["Team.ReadBasic.All", "Team.ReadWrite.All", ...DEFAULT_APP_SCOPES],
  "GET /v1.0/users/:userId/joinedTeams": ["Team.ReadBasic.All", "Team.ReadWrite.All", ...DEFAULT_APP_SCOPES],
  "GET /v1.0/teams": ["Team.ReadBasic.All", "Team.ReadWrite.All", ...DEFAULT_APP_SCOPES],
  "POST /v1.0/teams": ["Team.Create", "TeamSettings.ReadWrite.All", ...DEFAULT_APP_SCOPES],
  "GET /v1.0/teams/:teamId": ["Team.ReadBasic.All", "TeamSettings.Read.All", ...DEFAULT_APP_SCOPES],
  "PATCH /v1.0/teams/:teamId": ["TeamSettings.ReadWrite.All", ...DEFAULT_APP_SCOPES],
  "GET /v1.0/teams/:teamId/operations": [
    "Team.ReadBasic.All",
    "Team.Create",
    "TeamSettings.Read.All",
    "TeamSettings.ReadWrite.All",
    ...DEFAULT_APP_SCOPES,
  ],
  "GET /v1.0/teams/:teamId/operations/:operationId": [
    "Team.ReadBasic.All",
    "Team.Create",
    "TeamSettings.Read.All",
    "TeamSettings.ReadWrite.All",
    ...DEFAULT_APP_SCOPES,
  ],
  "GET /v1.0/teams/:teamId/members": ["TeamMember.Read.All", "TeamMember.ReadWrite.All", ...DEFAULT_APP_SCOPES],
  "POST /v1.0/teams/:teamId/members": ["TeamMember.ReadWrite.All", ...DEFAULT_APP_SCOPES],
  "DELETE /v1.0/teams/:teamId/members/:membershipId": ["TeamMember.ReadWrite.All", ...DEFAULT_APP_SCOPES],
  "GET /v1.0/teams/:teamId/channels": ["Channel.ReadBasic.All", "ChannelSettings.Read.All", ...DEFAULT_APP_SCOPES],
  "POST /v1.0/teams/:teamId/channels": ["Channel.Create", "ChannelSettings.ReadWrite.All", ...DEFAULT_APP_SCOPES],
  "GET /v1.0/teams/:teamId/channels/:channelId": [
    "Channel.ReadBasic.All",
    "ChannelSettings.Read.All",
    ...DEFAULT_APP_SCOPES,
  ],
  "PATCH /v1.0/teams/:teamId/channels/:channelId": ["ChannelSettings.ReadWrite.All", ...DEFAULT_APP_SCOPES],
  "DELETE /v1.0/teams/:teamId/channels/:channelId": [
    "Channel.Delete.All",
    "ChannelSettings.ReadWrite.All",
    ...DEFAULT_APP_SCOPES,
  ],
  "GET /v1.0/teams/:teamId/channels/:channelId/members": [
    "ChannelMember.Read.All",
    "ChannelMember.ReadWrite.All",
    ...DEFAULT_APP_SCOPES,
  ],
  "POST /v1.0/teams/:teamId/channels/:channelId/members": ["ChannelMember.ReadWrite.All", ...DEFAULT_APP_SCOPES],
  "DELETE /v1.0/teams/:teamId/channels/:channelId/members/:membershipId": [
    "ChannelMember.ReadWrite.All",
    ...DEFAULT_APP_SCOPES,
  ],
  "GET /v1.0/teams/:teamId/channels/:channelId/messages": [
    "ChannelMessage.Read.All",
    "ChannelMessage.Send",
    ...DEFAULT_APP_SCOPES,
  ],
  "POST /v1.0/teams/:teamId/channels/:channelId/messages": [
    "ChannelMessage.Send",
    "ChannelMessage.ReadWrite",
    ...DEFAULT_APP_SCOPES,
  ],
  "GET /v1.0/teams/:teamId/channels/:channelId/messages/:messageId": [
    "ChannelMessage.Read.All",
    "ChannelMessage.Send",
    ...DEFAULT_APP_SCOPES,
  ],
  "PATCH /v1.0/teams/:teamId/channels/:channelId/messages/:messageId": [
    "ChannelMessage.Send",
    "ChannelMessage.ReadWrite",
    ...DEFAULT_APP_SCOPES,
  ],
  "POST /v1.0/teams/:teamId/channels/:channelId/messages/:messageId/softDelete": [
    "ChannelMessage.Send",
    "ChannelMessage.ReadWrite",
    ...DEFAULT_APP_SCOPES,
  ],
  "GET /v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies": [
    "ChannelMessage.Read.All",
    "ChannelMessage.Send",
    ...DEFAULT_APP_SCOPES,
  ],
  "POST /v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies": [
    "ChannelMessage.Send",
    "ChannelMessage.ReadWrite",
    ...DEFAULT_APP_SCOPES,
  ],
  "GET /v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies/:replyId": [
    "ChannelMessage.Read.All",
    "ChannelMessage.Send",
    ...DEFAULT_APP_SCOPES,
  ],
  "PATCH /v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies/:replyId": [
    "ChannelMessage.Send",
    "ChannelMessage.ReadWrite",
    ...DEFAULT_APP_SCOPES,
  ],
  "POST /v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies/:replyId/softDelete": [
    "ChannelMessage.Send",
    "ChannelMessage.ReadWrite",
    ...DEFAULT_APP_SCOPES,
  ],
  "GET /v1.0/me/chats": ["Chat.Read", "Chat.ReadWrite", "Chat.ReadBasic", ...DEFAULT_APP_SCOPES],
  "GET /v1.0/users/:userId/chats": ["Chat.Read", "Chat.ReadWrite", "Chat.ReadBasic", ...DEFAULT_APP_SCOPES],
  "GET /v1.0/chats": ["Chat.Read", "Chat.ReadWrite", "Chat.ReadBasic", ...DEFAULT_APP_SCOPES],
  "POST /v1.0/chats": ["Chat.Create", "Chat.ReadWrite", ...DEFAULT_APP_SCOPES],
  "GET /v1.0/chats/:chatId": ["Chat.Read", "Chat.ReadWrite", "Chat.ReadBasic", ...DEFAULT_APP_SCOPES],
  "PATCH /v1.0/chats/:chatId": ["Chat.ReadWrite", ...DEFAULT_APP_SCOPES],
  "GET /v1.0/chats/:chatId/members": [
    "ChatMember.Read",
    "ChatMember.ReadWrite",
    "Chat.Read",
    "Chat.ReadWrite",
    ...DEFAULT_APP_SCOPES,
  ],
  "POST /v1.0/chats/:chatId/members": ["ChatMember.ReadWrite", "Chat.ReadWrite", ...DEFAULT_APP_SCOPES],
  "DELETE /v1.0/chats/:chatId/members/:membershipId": ["ChatMember.ReadWrite", "Chat.ReadWrite", ...DEFAULT_APP_SCOPES],
  "GET /v1.0/chats/:chatId/messages": ["ChatMessage.Read", "Chat.Read", "Chat.ReadWrite", ...DEFAULT_APP_SCOPES],
  "POST /v1.0/chats/:chatId/messages": ["ChatMessage.Send", "Chat.ReadWrite", ...DEFAULT_APP_SCOPES],
  "GET /v1.0/chats/:chatId/messages/:messageId": [
    "ChatMessage.Read",
    "Chat.Read",
    "Chat.ReadWrite",
    ...DEFAULT_APP_SCOPES,
  ],
  "PATCH /v1.0/chats/:chatId/messages/:messageId": ["ChatMessage.Send", "Chat.ReadWrite", ...DEFAULT_APP_SCOPES],
  "POST /v1.0/chats/:chatId/messages/:messageId/softDelete": [
    "ChatMessage.Send",
    "Chat.ReadWrite",
    ...DEFAULT_APP_SCOPES,
  ],
  "GET /v1.0/subscriptions": ["ChannelMessage.Read.All", "Chat.Read", "Chat.ReadWrite", ...DEFAULT_APP_SCOPES],
  "POST /v1.0/subscriptions": ["ChannelMessage.Read.All", "Chat.Read", "Chat.ReadWrite", ...DEFAULT_APP_SCOPES],
  "PATCH /v1.0/subscriptions/:id": ["ChannelMessage.Read.All", "Chat.Read", "Chat.ReadWrite", ...DEFAULT_APP_SCOPES],
  "DELETE /v1.0/subscriptions/:id": ["ChannelMessage.Read.All", "Chat.Read", "Chat.ReadWrite", ...DEFAULT_APP_SCOPES],
  "POST /v3/conversations": BOT_APP_SCOPES,
  "POST /v3/conversations/:conversationId/activities": BOT_APP_SCOPES,
  "POST /v3/conversations/:conversationId/activities/:activityId": BOT_APP_SCOPES,
  "PUT /v3/conversations/:conversationId/activities/:activityId": BOT_APP_SCOPES,
  "DELETE /v3/conversations/:conversationId/activities/:activityId": BOT_APP_SCOPES,
  "GET /v3/conversations/:conversationId/members": BOT_APP_SCOPES,
  "GET /v3/conversations/:conversationId/pagedmembers": BOT_APP_SCOPES,
  "GET /v3/conversations/:conversationId/activities/:activityId/members": BOT_APP_SCOPES,
  "POST /_microsoft/simulate/message": SIMULATOR_SCOPES,
  "POST /_microsoft/simulate/invoke": SIMULATOR_SCOPES,
  "POST /_microsoft/simulate/reaction": SIMULATOR_SCOPES,
};

const USER_DELEGATED_ONLY_PATHS = new Set(["/v1.0/me", "/v1.0/me/joinedTeams", "/v1.0/me/chats"]);

function requiresStrictMicrosoftAuth(path: string): boolean {
  return (
    path === "/oidc/userinfo" || path.startsWith("/v1.0/") || path.startsWith("/v3/") || path.startsWith("/_microsoft/")
  );
}

/** Enforces strict issued-token, principal, and scope validation when `microsoft.strict_scopes` is true. */
export function microsoftAuthMiddleware(app: Hono<AppEnv>, store: Store): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!isMicrosoftStrictScopes(store)) {
      await next();
      return;
    }

    const route = app.matchedRoute(c.req.method, normalizeODataPath(c.req.path));
    if (!route || !requiresStrictMicrosoftAuth(route.path)) {
      await next();
      return;
    }

    const token = strictBearerToken(c);
    const issued = token ? findAccessToken(store, token) : undefined;
    if (!token || !issued) {
      if (route.path === "/oidc/userinfo") {
        return c.json({ error: "invalid_token", error_description: "Authentication required." }, 401);
      }
      return graphError(c, 401, "InvalidAuthenticationToken", "CompactToken parsing failed with error code: 80049217");
    }

    const routeKey = `${route.method} ${route.path}`;
    const required = ROUTE_SCOPES[routeKey];
    if (route.path !== "/oidc/userinfo" && required) {
      if (USER_DELEGATED_ONLY_PATHS.has(route.path) && issued.tokenType !== "delegated") {
        return graphError(c, 403, "Authorization_RequestDenied", "Delegated user token is required for /me endpoints.");
      }
      if (route.path.startsWith("/v3/") && issued.tokenType === "delegated") {
        return graphError(
          c,
          403,
          "Authorization_RequestDenied",
          "Bot or application token is required for Bot Connector endpoints.",
        );
      }
      const grantedScopes = new Set(issued.scopes.map(canonicalScope));
      const hasScope = required.some((scope) => grantedScopes.has(canonicalScope(scope)));
      if (!hasScope) {
        return graphError(c, 403, "Authorization_RequestDenied", "Insufficient privileges to complete the operation.");
      }
    }

    c.set("authToken", token);
    c.set("authScopes", issued.scopes);
    c.set("authUser", { login: issued.userEmail ?? issued.clientId, id: 1, scopes: issued.scopes });
    await next();
  };
}

/** Resolves the acting user from the request context or falls back to the first seeded user when allowed. */
export function resolveActingUser(c: Context<AppEnv>, store: Store): MicrosoftUser | undefined {
  const ms = getMicrosoftStore(store);
  const authUser = c.get("authUser");
  if (authUser) {
    const byEmail = ms.users.findOneBy("email", authUser.login) ?? ms.users.findOneBy("oid", authUser.login);
    if (byEmail) return byEmail;
  }
  return ms.users.all()[0];
}

/** Checks that a request has an authenticated token for protected Microsoft endpoints. */
export function requireMicrosoftAuth(c: Context<AppEnv>) {
  if (!c.get("authUser")) {
    return graphError(c, 401, "InvalidAuthenticationToken", "Authentication required.");
  }
  return null;
}

/** Wraps a handler with the authenticated-user check for protected Microsoft endpoints. */
export function authed(handler: (c: Context<AppEnv>) => Response | Promise<Response>) {
  return (c: Context<AppEnv>) => requireMicrosoftAuth(c) ?? handler(c);
}
