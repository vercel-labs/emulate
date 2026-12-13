import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { AppEnv, Context, Hono, MiddlewareHandler, Store } from "@emulators/core";
import type { MicrosoftUser } from "./entities.js";
import { getMicrosoftStore, isMicrosoftStrictScopes } from "./store.js";
import {
  findAccessToken,
  pruneExpiredAccessTokens,
  canonicalScope,
  BOT_DEFAULT_SCOPE,
  GRAPH_DEFAULT_SCOPE,
} from "./tokens.js";
import { bearerToken, graphError, normalizeODataPath, strictBearerToken } from "./helpers.js";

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

const BOT_APP_SCOPES = [BOT_DEFAULT_SCOPE];

/** App role or delegated scope that authorizes simulator requests. */
export const SIMULATOR_ADMIN_ROLE = "Emulate.Simulator.Write";

const SIMULATOR_SCOPES = [SIMULATOR_ADMIN_ROLE];

function graphScopes(...scopes: string[]): string[] {
  return [...scopes, GRAPH_DEFAULT_SCOPE];
}

const DIRECTORY_READ = graphScopes("User.Read.All", "User.ReadBasic.All");
const TEAM_READ = graphScopes("Team.ReadBasic.All", "Team.ReadWrite.All");
const TEAM_OP = graphScopes("Team.ReadBasic.All", "Team.Create", "TeamSettings.Read.All", "TeamSettings.ReadWrite.All");
const TEAM_MEMBER_WRITE = graphScopes("TeamMember.ReadWrite.All");
const CHANNEL_READ = graphScopes("Channel.ReadBasic.All", "ChannelSettings.Read.All");
const CHANNEL_MEMBER_WRITE = graphScopes("ChannelMember.ReadWrite.All");
const CHANNEL_MSG_READ = graphScopes("ChannelMessage.Read.All", "ChannelMessage.Read.Group");
const CHANNEL_MSG_SEND = graphScopes("ChannelMessage.Send", "Group.ReadWrite.All");
const CHANNEL_MSG_EDIT = graphScopes(
  "ChannelMessage.ReadWrite",
  "ChannelMessage.UpdatePolicyViolation.All",
  "Group.ReadWrite.All",
);
const CHAT_READ = graphScopes(
  "Chat.Read",
  "Chat.ReadWrite",
  "Chat.ReadBasic",
  "Chat.ReadBasic.All",
  "Chat.Read.All",
  "Chat.ReadWrite.All",
);
const CHAT_MEMBER_WRITE = graphScopes(
  "ChatMember.ReadWrite",
  "Chat.ReadWrite",
  "ChatMember.ReadWrite.All",
  "Chat.ReadWrite.All",
);
const CHAT_MSG_READ = graphScopes(
  "ChatMessage.Read",
  "Chat.Read",
  "Chat.ReadWrite",
  "Chat.Read.All",
  "Chat.ReadWrite.All",
  "ChatMessage.Read.Chat",
);
const CHAT_MSG_SEND = graphScopes("ChatMessage.Send", "Chat.ReadWrite", "Group.ReadWrite.All");
const CHAT_MSG_EDIT = graphScopes("Chat.ReadWrite", "Chat.UpdatePolicyViolation.All", "Chat.ReadWrite.All");
const SUB_SCOPES = graphScopes(
  "ChannelMessage.Read.All",
  "ChannelMessage.Read.Group",
  "Chat.Read.All",
  "Chat.ReadWrite.All",
  "Chat.Read",
  "Chat.ReadWrite",
  "ChatMessage.Read.Chat",
);

const ROUTE_SCOPES: Record<string, string[]> = {
  "GET /v1.0/me": graphScopes("User.Read", "User.Read.All"),
  "GET /v1.0/users": DIRECTORY_READ,
  "GET /v1.0/users/:id": DIRECTORY_READ,
  "GET /v1.0/me/joinedTeams": TEAM_READ,
  "GET /v1.0/users/:userId/joinedTeams": TEAM_READ,
  "GET /v1.0/teams": TEAM_READ,
  "POST /v1.0/teams": graphScopes("Team.Create", "TeamSettings.ReadWrite.All"),
  "GET /v1.0/teams/:teamId": graphScopes("Team.ReadBasic.All", "TeamSettings.Read.All"),
  "PATCH /v1.0/teams/:teamId": graphScopes("TeamSettings.ReadWrite.All"),
  "GET /v1.0/teams/:teamId/operations": TEAM_OP,
  "GET /v1.0/teams/:teamId/operations/:operationId": TEAM_OP,
  "GET /v1.0/teams/:teamId/members": graphScopes("TeamMember.Read.All", "TeamMember.ReadWrite.All"),
  "POST /v1.0/teams/:teamId/members": TEAM_MEMBER_WRITE,
  "PATCH /v1.0/teams/:teamId/members/:membershipId": TEAM_MEMBER_WRITE,
  "DELETE /v1.0/teams/:teamId/members/:membershipId": TEAM_MEMBER_WRITE,
  "GET /v1.0/teams/:teamId/channels": CHANNEL_READ,
  "POST /v1.0/teams/:teamId/channels": graphScopes("Channel.Create", "ChannelSettings.ReadWrite.All"),
  "GET /v1.0/teams/:teamId/channels/:channelId": CHANNEL_READ,
  "PATCH /v1.0/teams/:teamId/channels/:channelId": graphScopes("ChannelSettings.ReadWrite.All"),
  "DELETE /v1.0/teams/:teamId/channels/:channelId": graphScopes(
    "Channel.Delete.All",
    "Channel.Delete.Group",
    "ChannelSettings.ReadWrite.All",
  ),
  "GET /v1.0/teams/:teamId/channels/:channelId/members": graphScopes(
    "ChannelMember.Read.All",
    "ChannelMember.ReadWrite.All",
  ),
  "POST /v1.0/teams/:teamId/channels/:channelId/members": CHANNEL_MEMBER_WRITE,
  "PATCH /v1.0/teams/:teamId/channels/:channelId/members/:membershipId": CHANNEL_MEMBER_WRITE,
  "DELETE /v1.0/teams/:teamId/channels/:channelId/members/:membershipId": CHANNEL_MEMBER_WRITE,
  "GET /v1.0/teams/:teamId/channels/:channelId/messages": CHANNEL_MSG_READ,
  "POST /v1.0/teams/:teamId/channels/:channelId/messages": CHANNEL_MSG_SEND,
  "GET /v1.0/teams/:teamId/channels/:channelId/messages/:messageId": CHANNEL_MSG_READ,
  "PATCH /v1.0/teams/:teamId/channels/:channelId/messages/:messageId": CHANNEL_MSG_EDIT,
  "POST /v1.0/teams/:teamId/channels/:channelId/messages/:messageId/softDelete": CHANNEL_MSG_EDIT,
  "GET /v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies": CHANNEL_MSG_READ,
  "POST /v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies": CHANNEL_MSG_SEND,
  "GET /v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies/:replyId": CHANNEL_MSG_READ,
  "PATCH /v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies/:replyId": CHANNEL_MSG_EDIT,
  "POST /v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies/:replyId/softDelete": CHANNEL_MSG_EDIT,
  "GET /v1.0/me/chats": CHAT_READ,
  "GET /v1.0/users/:userId/chats": CHAT_READ,
  "GET /v1.0/chats": CHAT_READ,
  "POST /v1.0/chats": graphScopes("Chat.Create", "Chat.ReadWrite", "Chat.ReadWrite.All"),
  "GET /v1.0/chats/:chatId": CHAT_READ,
  "PATCH /v1.0/chats/:chatId": graphScopes("Chat.ReadWrite", "Chat.ReadWrite.All"),
  "GET /v1.0/chats/:chatId/members": graphScopes(
    "ChatMember.Read",
    "ChatMember.ReadWrite",
    "ChatMember.Read.All",
    "ChatMember.ReadWrite.All",
    "Chat.Read",
    "Chat.ReadWrite",
    "Chat.Read.All",
    "Chat.ReadWrite.All",
  ),
  "POST /v1.0/chats/:chatId/members": CHAT_MEMBER_WRITE,
  "DELETE /v1.0/chats/:chatId/members/:membershipId": CHAT_MEMBER_WRITE,
  "GET /v1.0/chats/:chatId/messages": CHAT_MSG_READ,
  "POST /v1.0/chats/:chatId/messages": CHAT_MSG_SEND,
  "GET /v1.0/chats/:chatId/messages/:messageId": CHAT_MSG_READ,
  "PATCH /v1.0/chats/:chatId/messages/:messageId": CHAT_MSG_EDIT,
  "POST /v1.0/chats/:chatId/messages/:messageId/softDelete": CHAT_MSG_EDIT,
  "POST /v1.0/users/:userId/chats/:chatId/messages/:messageId/softDelete": CHAT_MSG_EDIT,
  "POST /v1.0/me/chats/:chatId/messages/:messageId/softDelete": CHAT_MSG_EDIT,
  "GET /v1.0/subscriptions": SUB_SCOPES,
  "POST /v1.0/subscriptions": SUB_SCOPES,
  "PATCH /v1.0/subscriptions/:id": SUB_SCOPES,
  "DELETE /v1.0/subscriptions/:id": SUB_SCOPES,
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

const APPLICATION_DELEGATED_ONLY_ROUTES = new Set([
  "POST /v1.0/teams/:teamId/channels/:channelId/messages",
  "POST /v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies",
  "POST /v1.0/chats/:chatId/messages",
  "POST /v1.0/teams/:teamId/channels/:channelId/messages/:messageId/softDelete",
  "POST /v1.0/teams/:teamId/channels/:channelId/messages/:messageId/replies/:replyId/softDelete",
  "POST /v1.0/chats/:chatId/messages/:messageId/softDelete",
  "POST /v1.0/users/:userId/chats/:chatId/messages/:messageId/softDelete",
  "POST /v1.0/me/chats/:chatId/messages/:messageId/softDelete",
]);

function allowsAny(granted: string[], allowed: string[]): boolean {
  const canonical = new Set(granted.map(canonicalScope));
  return allowed.some((scope) => canonical.has(canonicalScope(scope)));
}

function requiresStrictMicrosoftAuth(path: string): boolean {
  return (
    path === "/oidc/userinfo" || path.startsWith("/v1.0/") || path.startsWith("/v3/") || path.startsWith("/_microsoft/")
  );
}

/** Enforces strict issued-token, principal, and scope validation when `microsoft.strict_scopes` is true. */
export function microsoftAuthMiddleware(app: Hono<AppEnv>, store: Store): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    pruneExpiredAccessTokens(store);
    const normalizedPath = normalizeODataPath(c.req.path);
    const presented = bearerToken(c);
    if (
      presented.startsWith("microsoft_") &&
      !findAccessToken(store, presented) &&
      requiresStrictMicrosoftAuth(normalizedPath)
    ) {
      if (normalizedPath === "/oidc/userinfo") {
        return c.json(
          { error: "invalid_token", error_description: "The access token has expired or is invalid." },
          401,
        );
      }
      return graphError(c, 401, "InvalidAuthenticationToken", "The access token has expired or is invalid.");
    }

    if (!isMicrosoftStrictScopes(store)) {
      await next();
      return;
    }

    const route = app.matchedRoute(c.req.method, normalizedPath);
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
      if (route.path.startsWith("/v1.0/") && (issued.audience !== "graph" || issued.botAppId)) {
        return graphError(c, 403, "Authorization_RequestDenied", "A Microsoft Graph token is required.");
      }
      if (USER_DELEGATED_ONLY_PATHS.has(route.path) && issued.tokenType !== "delegated") {
        return graphError(c, 403, "Authorization_RequestDenied", "Delegated user token is required for /me endpoints.");
      }
      if (route.path.startsWith("/v3/") && (issued.tokenType !== "application" || issued.audience !== "botframework")) {
        return graphError(
          c,
          403,
          "Authorization_RequestDenied",
          "Bot or application token is required for Bot Connector endpoints.",
        );
      }
      const grantedScopes = new Set(issued.scopes.map(canonicalScope));
      const isSimulatorRoute = route.path.startsWith("/_microsoft/simulate/");
      const isGraphApplicationToken = issued.tokenType === "application" && route.path.startsWith("/v1.0/");
      let hasScope: boolean;
      if (isSimulatorRoute) {
        if (issued.tokenType === "application") {
          hasScope = issued.botAppId
            ? issued.audience === "botframework" && grantedScopes.has(canonicalScope(BOT_DEFAULT_SCOPE))
            : issued.audience === "graph" && allowsAny(issued.roles, required);
        } else {
          hasScope = allowsAny(issued.scopes, required);
        }
      } else if (isGraphApplicationToken) {
        if (route.path.startsWith("/v1.0/me") || APPLICATION_DELEGATED_ONLY_ROUTES.has(routeKey)) {
          return graphError(
            c,
            403,
            "Authorization_RequestDenied",
            "Delegated user token is required for this operation.",
          );
        }
        hasScope = allowsAny(
          issued.roles,
          required.filter((scope) => canonicalScope(scope) !== canonicalScope(GRAPH_DEFAULT_SCOPE)),
        );
      } else {
        hasScope = required.some((scope) => grantedScopes.has(canonicalScope(scope)));
      }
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
