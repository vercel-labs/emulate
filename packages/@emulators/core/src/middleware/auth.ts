import type { Context, Next } from "../http.js";
import { ApiError, unauthorized } from "./error-handler.js";
import { createPublicKey } from "crypto";
import { jwtVerify } from "jose";
import { debug } from "../debug.js";

export interface AuthUser {
  login: string;
  id: number;
  scopes: string[];
  installation?: AuthInstallation;
}

export interface AuthApp {
  appId: number;
  slug: string;
  name: string;
}

export interface AuthInstallation {
  installationId: number;
  appId: number;
  accountId: number;
  accountType: "User" | "Organization";
  permissions: Record<string, string>;
  repositoryIds: number[];
  repositorySelection: "all" | "selected";
}

export type TokenMap = Map<string, AuthUser>;

export interface TokenEntry {
  token: string;
  login: string;
  id: number;
  scopes: string[];
  installation?: AuthInstallation;
}

export function serializeTokenMap(tokenMap: TokenMap): TokenEntry[] {
  return [...tokenMap.entries()].map(([token, user]) => ({
    token,
    login: user.login,
    id: user.id,
    scopes: user.scopes,
    ...(user.installation ? { installation: user.installation } : {}),
  }));
}

export function restoreTokenMap(tokenMap: TokenMap, tokens: TokenEntry[]): void {
  tokenMap.clear();
  for (const t of tokens) {
    tokenMap.set(t.token, {
      login: t.login,
      id: t.id,
      scopes: t.scopes,
      ...(t.installation ? { installation: t.installation } : {}),
    });
  }
}

export type AppEnv = {
  Variables: {
    authUser?: AuthUser;
    authApp?: AuthApp;
    authToken?: string;
    authScopes?: string[];
    docsUrl?: string;
  };
};

export interface AppKeyResolver {
  (appId: number): { privateKey: string; slug: string; name: string } | null;
}

export interface AuthFallback {
  login: string;
  id: number;
  scopes: string[];
}

/**
 * Reads a token an API accepts somewhere other than the Authorization header, such as a form body.
 * The shared auth middleware consults it only when the header is absent.
 */
export type RequestTokenReader = (c: Context) => string | undefined | Promise<string | undefined>;

export function authMiddleware(
  tokens: TokenMap,
  appKeyResolver?: AppKeyResolver,
  fallbackUser?: AuthFallback,
  readRequestToken?: RequestTokenReader,
) {
  return async (c: Context, next: Next) => {
    const authHeader = c.req.header("Authorization");
    const token = authHeader
      ? authHeader.replace(/^(Bearer|token)\s+/i, "").trim()
      : ((await readRequestToken?.(c))?.trim() ?? "");
    if (token) {
      if (token.startsWith("eyJ") && appKeyResolver) {
        try {
          const [, payloadB64] = token.split(".");
          const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString());
          const appId = typeof payload.iss === "string" ? parseInt(payload.iss, 10) : payload.iss;

          if (typeof appId === "number" && !isNaN(appId)) {
            const appInfo = appKeyResolver(appId);
            if (appInfo) {
              const publicKey = createPublicKey(appInfo.privateKey);
              await jwtVerify(token, publicKey, { algorithms: ["RS256"] });
              c.set("authApp", {
                appId,
                slug: appInfo.slug,
                name: appInfo.name,
              } satisfies AuthApp);
            }
          }
        } catch {
          // JWT verification failed
        }
      } else {
        let user = tokens.get(token);
        if (!user && fallbackUser && token.length > 0) {
          debug("auth", "fallback user for unknown token", { login: fallbackUser.login, id: fallbackUser.id });
          user = { login: fallbackUser.login, id: fallbackUser.id, scopes: fallbackUser.scopes };
        }
        if (user) {
          c.set("authUser", user);
          c.set("authToken", token);
          c.set("authScopes", user.scopes);
        }
      }
    }
    await next();
  };
}

/** Throws a 401 to the app error handler when the request has no authenticated user. */
export function requireAuth() {
  return async (c: Context, next: Next) => {
    if (!c.get("authUser")) throw unauthorized();
    await next();
  };
}

/** Throws a 401 to the app error handler when the request has no verified GitHub App JWT. */
export function requireAppAuth() {
  return async (c: Context, next: Next) => {
    if (!c.get("authApp")) throw new ApiError(401, "A JSON web token could not be decoded");
    await next();
  };
}
