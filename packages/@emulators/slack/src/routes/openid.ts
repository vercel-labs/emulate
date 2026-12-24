import { createHash, randomBytes } from "crypto";
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair, type CryptoKey, type JWK } from "jose";
import type { RouteContext, Store } from "@emulators/core";
import {
  bodyStr,
  constantTimeSecretEqual,
  debug,
  escapeHtml,
  normalizeUri,
  renderCardPage,
  renderErrorPage,
  renderFormPostPage,
  renderUserButton,
} from "@emulators/core";
import type { SlackOAuthApp, SlackTeam, SlackUser } from "../entities.js";
import { parseSlackBasicAuth, parseSlackBody, slackError, slackOk } from "../helpers.js";
import { getSlackStore } from "../store.js";

const SERVICE_LABEL = "Slack";
const PENDING_CODE_TTL_MS = 10 * 60 * 1000;
const OPENID_SCOPES = ["openid", "email", "profile"];
const ID_TOKEN_TTL_SECONDS = 5 * 60;
const PKCE_VERIFIER_MIN_LENGTH = 43;
const PKCE_VERIFIER_MAX_LENGTH = 128;

/** Claims that only a profile scope reveals, mirroring how Slack narrows its identity responses. */
const PROFILE_CLAIMS = new Set([
  "name",
  "picture",
  "given_name",
  "family_name",
  "locale",
  "https://slack.com/user_image_24",
  "https://slack.com/user_image_32",
  "https://slack.com/user_image_48",
  "https://slack.com/user_image_72",
  "https://slack.com/user_image_192",
  "https://slack.com/user_image_512",
]);

const EMAIL_CLAIMS = new Set(["email", "email_verified", "date_email_verified"]);

type CodeChallengeMethod = "S256" | "plain";
type ResponseMode = "query" | "form_post";

type OpenIdScope = { scopes: string[]; email: boolean; profile: boolean };

type PendingCode = {
  userId: string;
  scopes: string[];
  redirectUri: string;
  redirectUriProvided: boolean;
  clientId: string;
  nonce: string;
  codeChallenge?: string;
  codeChallengeMethod?: CodeChallengeMethod;
  created_at: number;
};

type RedirectResolution = { redirectUri: string; provided: boolean } | { error: { title: string; message: string } };

function getPendingCodes(store: Store): Map<string, PendingCode> {
  let map = store.getData<Map<string, PendingCode>>("slack.openid.pendingCodes");
  if (!map) {
    map = new Map();
    store.setData("slack.openid.pendingCodes", map);
  }
  return map;
}

function isPendingCodeExpired(p: PendingCode): boolean {
  return Date.now() - p.created_at > PENDING_CODE_TTL_MS;
}

/**
 * Reads the Sign in with Slack scopes. openid must be requested explicitly and only the three OpenID scopes are
 * honored, so a request cannot turn a sign-in grant into Slack API access.
 */
function parseOpenIdScope(value: string): OpenIdScope | undefined {
  const scopes = [...new Set(value.split(/[\s,]+/).map((scope) => scope.trim()))].filter(Boolean);
  if (!scopes.includes("openid")) return undefined;
  if (scopes.some((scope) => !OPENID_SCOPES.includes(scope))) return undefined;
  return { scopes, email: scopes.includes("email"), profile: scopes.includes("profile") };
}

function parseResponseMode(value: string): ResponseMode | undefined {
  if (value === "") return "query";
  return value === "query" || value === "form_post" ? value : undefined;
}

/**
 * The OpenID scopes a token's grant holds, which decide the claims it may read. A token that also carries Slack API
 * scopes still answers as a sign-in token, and simply reveals nothing beyond its OpenID scopes.
 */
function grantedOpenIdScope(scopes: string[]): OpenIdScope {
  const granted = scopes.filter((scope) => OPENID_SCOPES.includes(scope));
  return { scopes: granted, email: granted.includes("email"), profile: granted.includes("profile") };
}

function parseCodeChallengeMethod(value: string): CodeChallengeMethod | undefined {
  if (value === "") return "plain";
  return value === "S256" || value === "plain" ? value : undefined;
}

type AuthorizeParams = {
  clientId: string;
  redirectUri: string;
  scope: string;
  responseType: string;
  responseMode: string;
  codeChallenge: string;
  codeChallengeMethod: string;
};

type AuthorizeRequest = {
  clientId: string;
  requestedRedirectUri: string;
  redirectUri: string;
  redirectUriProvided: boolean;
  scope: OpenIdScope;
  responseMode: ResponseMode;
  codeChallenge: string;
  codeChallengeMethod: CodeChallengeMethod | undefined;
};

type AuthorizeParse = { request: AuthorizeRequest } | { error: { title: string; message: string } };

/**
 * Validates an authorization request in one place, so the consent page and its callback cannot drift apart. The
 * callback receives the same fields back from the picker form's hidden inputs and walks the same checks in the same
 * order, with the same error copy.
 */
function parseAuthorizeRequest(params: AuthorizeParams, apps: SlackOAuthApp[]): AuthorizeParse {
  if (!params.clientId) {
    return { error: { title: "Application not found", message: "Sign in with Slack requires a client_id." } };
  }

  if (!params.responseType) {
    return {
      error: { title: "Unsupported response type", message: "Sign in with Slack requires response_type 'code'." },
    };
  }

  if (params.responseType !== "code") {
    return {
      error: {
        title: "Unsupported response type",
        message: `Sign in with Slack answers response_type 'code', not '${params.responseType}'.`,
      },
    };
  }

  const scope = parseOpenIdScope(params.scope);
  if (!scope) {
    return {
      error: {
        title: "Invalid scope",
        message: "Sign in with Slack requires an explicit openid scope and allows only openid, email, and profile.",
      },
    };
  }

  const responseMode = parseResponseMode(params.responseMode);
  if (!responseMode) {
    return {
      error: {
        title: "Unsupported response mode",
        message: "Sign in with Slack answers response_mode 'query' or 'form_post'.",
      },
    };
  }

  // PKCE applies only when the request carries a challenge, as Slack documents code_verifier as required only
  // for an authorization request that included code_challenge.
  const codeChallengeMethod = params.codeChallenge ? parseCodeChallengeMethod(params.codeChallengeMethod) : undefined;
  if (params.codeChallenge && !codeChallengeMethod) {
    return {
      error: {
        title: "Unsupported code challenge method",
        message: "Sign in with Slack supports the S256 and plain code challenge methods.",
      },
    };
  }

  const resolved = resolveRedirect(apps, params.clientId, params.redirectUri);
  if ("error" in resolved) return { error: resolved.error };

  return {
    request: {
      clientId: params.clientId,
      requestedRedirectUri: params.redirectUri,
      redirectUri: resolved.redirectUri,
      redirectUriProvided: resolved.provided,
      scope,
      responseMode,
      codeChallenge: params.codeChallenge,
      codeChallengeMethod,
    },
  };
}

/**
 * One redirect_uri policy for the authorize request, the consent callback, and the token exchange. A registered URI
 * matches itself or a subpath below it, which covers apps that add a callback route under a registered base. An app
 * that registers no URI accepts none, the same answer `/oauth/v2/authorize` gives, so a code never leaves for a
 * destination the app did not declare.
 */
function resolveRedirect(apps: SlackOAuthApp[], clientId: string, redirectUri: string): RedirectResolution {
  if (apps.length === 0) {
    if (!redirectUri) {
      return {
        error: {
          title: "Redirect URI missing",
          message: "The redirect_uri is required because the app registers no redirect URI.",
        },
      };
    }
    if (!isWebUrl(redirectUri)) return notWebUrlRedirect();
    return { redirectUri, provided: true };
  }

  const app = apps.find((candidate) => candidate.client_id === clientId);
  if (!app) {
    return {
      error: { title: "Application not found", message: `The client_id '${clientId}' is not registered.` },
    };
  }
  const registered = app.redirect_uris;

  if (!redirectUri) {
    if (registered.length === 1) {
      // The sole registered URI is the default a client may rely on, so a seed config that registers something other
      // than an absolute web URL is refused here rather than sent a code.
      const only = registered[0]!;
      if (!isWebUrl(only)) return invalidDefaultRedirect();
      return { redirectUri: only, provided: false };
    }
    return {
      error: {
        title: "Redirect URI missing",
        message:
          registered.length === 0
            ? "The redirect_uri is required because the app registers no redirect URI."
            : "The redirect_uri is required because the app registers more than one redirect URI.",
      },
    };
  }

  if (!isWebUrl(redirectUri)) return unregisteredRedirect();
  if (!matchesRegisteredRedirect(redirectUri, registered)) return unregisteredRedirect();

  return { redirectUri, provided: true };
}

function notWebUrlRedirect(): RedirectResolution {
  return {
    error: {
      title: "Redirect URI mismatch",
      message: "The redirect_uri must be an absolute http or https URL.",
    },
  };
}

function invalidDefaultRedirect(): RedirectResolution {
  return {
    error: {
      title: "Redirect URI mismatch",
      message: "The app's registered redirect_uri is not an absolute http or https URL.",
    },
  };
}

function unregisteredRedirect(): RedirectResolution {
  return {
    error: {
      title: "Redirect URI mismatch",
      message: "The redirect_uri is not registered for this application.",
    },
  };
}

function isWebUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function matchesRegisteredRedirect(redirectUri: string, registered: string[]): boolean {
  const candidate = normalizeUri(redirectUri);
  return registered.some((entry) => {
    const base = normalizeUri(entry);
    return candidate === base || candidate.startsWith(`${base}/`);
  });
}

/**
 * The identity claims that openid.connect.userInfo and the id_token share, in Slack's `https://slack.com/` names.
 * Fields Slack reports from the workspace or leaves blank when a user has no image still appear, so a client that
 * reads them unconditionally does not have to special case an emulator user.
 */
function openIdIdentity(user: SlackUser, team: SlackTeam | undefined): Record<string, unknown> {
  const profile = user.profile;
  const seconds = Math.floor(Date.parse(user.created_at) / 1000);
  return {
    sub: user.user_id,
    "https://slack.com/user_id": user.user_id,
    "https://slack.com/team_id": team?.team_id ?? user.team_id,
    email: user.email,
    email_verified: Boolean(user.email),
    date_email_verified: Number.isFinite(seconds) ? seconds : 0,
    name: user.name,
    picture: profile.image_192 || profile.image_48 || "",
    given_name: profile.first_name ?? "",
    family_name: profile.last_name ?? "",
    locale: "en-US",
    "https://slack.com/team_name": team?.name ?? "",
    "https://slack.com/team_domain": team?.domain ?? "",
    "https://slack.com/user_image_24": profile.image_24 ?? profile.image_48 ?? "",
    "https://slack.com/user_image_32": profile.image_32 ?? profile.image_48 ?? "",
    "https://slack.com/user_image_48": profile.image_48 ?? "",
    "https://slack.com/user_image_72": profile.image_72 ?? profile.image_48 ?? "",
    "https://slack.com/user_image_192": profile.image_192 ?? profile.image_48 ?? "",
    "https://slack.com/user_image_512": profile.image_512 ?? profile.image_192 ?? profile.image_48 ?? "",
    "https://slack.com/team_image_34": "",
    "https://slack.com/team_image_44": "",
    "https://slack.com/team_image_68": "",
    "https://slack.com/team_image_88": "",
    "https://slack.com/team_image_102": "",
    "https://slack.com/team_image_132": "",
    "https://slack.com/team_image_230": "",
    "https://slack.com/team_image_default": true,
  };
}

/** Drops the claims whose scopes the grant did not include. Slack only reveals what the scopes cover. */
function grantIdentity(identity: Record<string, unknown>, scope: OpenIdScope): Record<string, unknown> {
  const granted: Record<string, unknown> = {};
  for (const [claim, value] of Object.entries(identity)) {
    if (EMAIL_CLAIMS.has(claim) && !scope.email) continue;
    if (PROFILE_CLAIMS.has(claim) && !scope.profile) continue;
    granted[claim] = value;
  }
  return granted;
}

type SigningKey = { privateKey: CryptoKey; kid: string; publicJwk: JWK };

let signingKey: Promise<SigningKey> | undefined;

/** One RSA key per process, so the id_token signature matches the key the JWKS endpoint publishes. */
function getSigningKey(): Promise<SigningKey> {
  signingKey ??= (async () => {
    const { privateKey, publicKey } = await generateKeyPair("RS256", { modulusLength: 2048 });
    // The kid is the RFC 7638 thumbprint of the public key, which a client can recompute from the JWKS entry.
    const kid = await calculateJwkThumbprint(publicKey, "sha256");
    const publicJwk = await exportJWK(publicKey);
    return { privateKey, kid, publicJwk: { ...publicJwk, kid, alg: "RS256", use: "sig" } };
  })();
  return signingKey;
}

async function signIdToken(
  claims: Record<string, unknown>,
  key: SigningKey,
  registration: { issuer: string; audience: string; issuedAt: number },
): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: key.kid, typ: "JWT" })
    .setIssuer(registration.issuer)
    .setAudience(registration.audience)
    .setIssuedAt(registration.issuedAt)
    .setExpirationTime(registration.issuedAt + ID_TOKEN_TTL_SECONDS)
    .sign(key.privateKey);
}

/** The at_hash of the OpenID spec: the left half of the SHA-256 hash of the access token, base64url encoded. */
function accessTokenHash(accessToken: string): string {
  return createHash("sha256").update(accessToken).digest().subarray(0, 16).toString("base64url");
}

function codeChallengeMatches(verifier: string, challenge: string, method: CodeChallengeMethod): boolean {
  if (verifier.length < PKCE_VERIFIER_MIN_LENGTH || verifier.length > PKCE_VERIFIER_MAX_LENGTH) return false;
  const computed = method === "S256" ? createHash("sha256").update(verifier).digest("base64url") : verifier;
  return constantTimeSecretEqual(computed, challenge);
}

export function openidRoutes({ app, store, baseUrl, tokenMap }: RouteContext): void {
  const ss = () => getSlackStore(store);

  // OpenID discovery and the key set, at the paths Slack publishes them on
  app.get("/.well-known/openid-configuration", (c) =>
    c.json({
      issuer: baseUrl,
      authorization_endpoint: `${baseUrl}/openid/connect/authorize`,
      token_endpoint: `${baseUrl}/api/openid.connect.token`,
      userinfo_endpoint: `${baseUrl}/api/openid.connect.userInfo`,
      jwks_uri: `${baseUrl}/openid/connect/keys`,
      scopes_supported: ["openid", "profile", "email"],
      response_types_supported: ["code"],
      response_modes_supported: ["query", "form_post"],
      grant_types_supported: ["authorization_code"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
      claims_supported: ["sub", "auth_time", "iss"],
      claims_parameter_supported: false,
      request_parameter_supported: false,
      token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
      code_challenge_methods_supported: ["S256", "plain"],
    }),
  );

  app.get("/openid/connect/keys", async (c) => c.json({ keys: [(await getSigningKey()).publicJwk] }));

  // openid.connect.authorize - The consent page of the Sign in with Slack flow
  app.get("/openid/connect/authorize", (c) => {
    const parsed = parseAuthorizeRequest(
      {
        clientId: c.req.query("client_id") ?? "",
        redirectUri: c.req.query("redirect_uri") ?? "",
        scope: c.req.query("scope") ?? "",
        responseType: c.req.query("response_type") ?? "",
        responseMode: c.req.query("response_mode") ?? "",
        codeChallenge: c.req.query("code_challenge") ?? "",
        codeChallengeMethod: c.req.query("code_challenge_method") ?? "",
      },
      ss().oauthApps.all(),
    );
    if ("error" in parsed) {
      return c.html(renderErrorPage(parsed.error.title, parsed.error.message, SERVICE_LABEL), 400);
    }

    const { clientId, requestedRedirectUri, scope, responseMode, codeChallenge, codeChallengeMethod } = parsed.request;
    const state = c.req.query("state") ?? "";
    const nonce = c.req.query("nonce") ?? "";

    const oauthApp = ss().oauthApps.findOneBy("client_id", clientId);
    const subtitleText = oauthApp
      ? `Sign in to <strong>${escapeHtml(oauthApp.name)}</strong> with your Slack profile.`
      : "Choose a user to sign in with.";

    const users = ss()
      .users.all()
      .filter((user) => !user.deleted && !user.is_bot);
    const userButtons = users
      .map((user) =>
        renderUserButton({
          letter: (user.name[0] ?? "?").toUpperCase(),
          login: user.name,
          name: user.real_name,
          email: user.email,
          formAction: "/openid/connect/authorize/callback",
          hiddenFields: {
            user_id: user.user_id,
            // The request's own redirect_uri travels on, empty when it was omitted, so the callback can tell an
            // explicit choice from the app's default.
            redirect_uri: requestedRedirectUri,
            scope: scope.scopes.join(" "),
            state,
            nonce,
            client_id: clientId,
            response_type: "code",
            response_mode: responseMode,
            code_challenge: codeChallenge,
            code_challenge_method: codeChallengeMethod ?? "",
          },
        }),
      )
      .join("\n");

    const body = users.length === 0 ? '<p class="empty">No users in the emulator store.</p>' : userButtons;

    return c.html(renderCardPage("Sign in with Slack", subtitleText, body, SERVICE_LABEL));
  });

  // openid.connect.authorize callback - The picked user approves the request
  app.post("/openid/connect/authorize/callback", async (c) => {
    const body = await c.req.parseBody();
    const parsed = parseAuthorizeRequest(
      {
        clientId: bodyStr(body.client_id),
        redirectUri: bodyStr(body.redirect_uri),
        scope: bodyStr(body.scope),
        responseType: bodyStr(body.response_type),
        responseMode: bodyStr(body.response_mode),
        codeChallenge: bodyStr(body.code_challenge),
        codeChallengeMethod: bodyStr(body.code_challenge_method),
      },
      ss().oauthApps.all(),
    );
    if ("error" in parsed) {
      return c.html(renderErrorPage(parsed.error.title, parsed.error.message, SERVICE_LABEL), 400);
    }

    const { clientId, redirectUri, redirectUriProvided, scope, responseMode, codeChallenge, codeChallengeMethod } =
      parsed.request;
    const userId = bodyStr(body.user_id);
    const state = bodyStr(body.state);
    const nonce = bodyStr(body.nonce);

    // Only a human member can complete a sign-in, the same filter the consent page renders.
    const user = ss().users.findOneBy("user_id", userId);
    if (!user || user.deleted || user.is_bot) {
      return c.html(
        renderErrorPage("User not found", "The chosen user is not in the emulator store.", SERVICE_LABEL),
        400,
      );
    }

    const code = randomBytes(20).toString("hex");

    getPendingCodes(store).set(code, {
      userId: user.user_id,
      scopes: scope.scopes,
      redirectUri,
      redirectUriProvided,
      clientId,
      nonce,
      ...(codeChallenge && codeChallengeMethod ? { codeChallenge, codeChallengeMethod } : {}),
      created_at: Date.now(),
    });

    debug("slack.openid", `[Slack openid callback] code=${code.slice(0, 8)}... user=${user.user_id}`);

    if (responseMode === "form_post") {
      return c.html(renderFormPostPage(redirectUri, { code, ...(state ? { state } : {}) }, SERVICE_LABEL));
    }

    const redirect = new URL(redirectUri);
    redirect.searchParams.set("code", code);
    if (state) redirect.searchParams.set("state", state);

    return c.redirect(redirect.toString(), 302);
  });

  // openid.connect.token - exchanges the code for a user token and an id_token
  app.post("/api/openid.connect.token", async (c) => {
    // A code, a verifier, and client credentials belong in the body or in Basic auth, never in a URL.
    const body = await parseSlackBody(c, { includeQuery: false });
    const grantType = bodyStr(body.grant_type) || "authorization_code";

    if (grantType !== "authorization_code") {
      return slackError(c, grantType === "refresh_token" ? "invalid_refresh_token" : "unsupported_grant_type");
    }

    const basicAuth = parseSlackBasicAuth(c.req.header("Authorization"));
    const bodyClientId = bodyStr(body.client_id);
    const bodyClientSecret = bodyStr(body.client_secret);
    // Exactly one client authentication method: a Basic header excludes body credentials.
    if (basicAuth && (bodyClientId || bodyClientSecret)) {
      return slackError(c, "invalid_request");
    }
    const client_id = basicAuth?.clientId ?? bodyClientId;
    const client_secret = basicAuth?.clientSecret ?? bodyClientSecret;
    const redirect_uri = bodyStr(body.redirect_uri);
    const code = bodyStr(body.code);
    const code_verifier = bodyStr(body.code_verifier);

    const appsConfigured = ss().oauthApps.all().length > 0;
    let oauthApp: SlackOAuthApp | undefined;
    if (appsConfigured) {
      oauthApp = ss().oauthApps.findOneBy("client_id", client_id);
      if (!oauthApp) {
        return slackError(c, "invalid_client_id");
      }
      if (!constantTimeSecretEqual(client_secret, oauthApp.client_secret)) {
        return slackError(c, "bad_client_secret");
      }
    }

    const pendingMap = getPendingCodes(store);
    const pending = pendingMap.get(code);
    if (!pending) {
      return slackError(c, "invalid_code");
    }
    if (isPendingCodeExpired(pending)) {
      pendingMap.delete(code);
      return slackError(c, "invalid_code");
    }

    // Binding failures leave the code redeemable, so a client that retries with the right values still succeeds.
    // The exchange must name the same client the authorize request did, in seeded and unseeded mode alike.
    if (!client_id || client_id !== pending.clientId) {
      return slackError(c, "invalid_client_id");
    }
    // Slack requires the original redirect_uri once the authorize request carried one, and the resolved default
    // otherwise may only be repeated, not replaced.
    if (pending.redirectUriProvided) {
      if (redirect_uri !== pending.redirectUri) return slackError(c, "bad_redirect_uri");
    } else if (redirect_uri && redirect_uri !== pending.redirectUri) {
      return slackError(c, "bad_redirect_uri");
    }
    const granted = parseOpenIdScope(pending.scopes.join(" "));
    if (!granted) {
      return slackError(c, "invalid_request");
    }
    // PKCE is checked only for an authorize request that carried a challenge, as Slack documents.
    if (
      pending.codeChallenge &&
      pending.codeChallengeMethod &&
      (!code_verifier || !codeChallengeMatches(code_verifier, pending.codeChallenge, pending.codeChallengeMethod))
    ) {
      return slackError(c, "invalid_grant");
    }

    pendingMap.delete(code);

    const user = ss().users.findOneBy("user_id", pending.userId);
    if (!user || user.deleted) {
      return slackError(c, "invalid_code");
    }

    const team = ss().teams.findOneBy("team_id", user.team_id) ?? ss().teams.all()[0];
    const accessToken = "xoxp-" + randomBytes(24).toString("base64url");
    const clientId = pending.clientId;
    const issuedAt = Math.floor(Date.now() / 1000);
    const key = await getSigningKey();

    ss().tokens.insert({
      token: accessToken,
      token_type: "user",
      team_id: team?.team_id ?? user.team_id,
      user_id: user.user_id,
      scopes: granted.scopes,
      app_id: oauthApp?.app_id,
      client_id: clientId || undefined,
      authed_user_id: user.user_id,
    });
    tokenMap?.set(accessToken, { login: user.user_id, id: user.id, scopes: granted.scopes });

    const idToken = await signIdToken(
      {
        sub: user.user_id,
        auth_time: issuedAt,
        at_hash: accessTokenHash(accessToken),
        ...(pending.nonce ? { nonce: pending.nonce } : {}),
        ...grantIdentity(openIdIdentity(user, team), granted),
      },
      key,
      { issuer: baseUrl, audience: clientId, issuedAt },
    );

    debug("slack.openid", `[Slack openid token] issued a user token for ${user.name}`);

    return slackOk(c, {
      access_token: accessToken,
      token_type: "Bearer",
      id_token: idToken,
    });
  });

  // openid.connect.userInfo - the identity behind a Sign in with Slack user token
  app.post("/api/openid.connect.userInfo", (c) => {
    const token = c.get("authToken");
    if (!token) return slackError(c, "not_authed");

    // Only a token this emulator issued authenticates here, so a fallback identity never signs anyone in.
    const record = ss().tokens.findOneBy("token", token);
    if (!record) return slackError(c, "invalid_auth");
    if (record.token_type !== "user") return slackError(c, "not_allowed_token_type");

    // A token without openid cannot read identity. A token that also carries Slack API scopes still can, and only its
    // OpenID scopes decide which claims it reveals.
    if (!record.scopes.includes("openid")) {
      return c.json({
        ok: false,
        error: "missing_scope",
        needed: "openid",
        provided: record.scopes.join(","),
      });
    }

    const user = ss().users.findOneBy("user_id", record.user_id);
    if (!user || user.deleted) return slackError(c, "invalid_auth");

    const team = ss().teams.findOneBy("team_id", user.team_id) ?? ss().teams.all()[0];

    return slackOk(c, grantIdentity(openIdIdentity(user, team), grantedOpenIdScope(record.scopes)));
  });
}
