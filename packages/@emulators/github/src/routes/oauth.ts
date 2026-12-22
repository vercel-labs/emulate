import { randomBytes } from "crypto";
import type { Context } from "@emulators/core";
import type { RouteContext, Store, AuthUser, AppEnv } from "@emulators/core";
import {
  ApiError,
  unauthorized,
  escapeHtml,
  escapeAttr,
  renderCardPage,
  renderErrorPage,
  renderSettingsPage,
  renderUserButton,
  callbackRegistrationError,
  matchesRedirectUri,
  constantTimeSecretEqual,
  parseCookies,
  debug,
} from "@emulators/core";
import { getGitHubStore } from "../store.js";
import { formatUser, formatUserFull } from "../helpers.js";
import { getTokenToClientId, revokeOAuthGrant, revokeOAuthToken } from "../tokens.js";

type PendingCode = {
  login: string;
  scope: string;
  redirectUri: string;
  clientId: string;
  created_at: number;
};

const PENDING_CODE_TTL_MS = 10 * 60 * 1000;

function getPendingCodes(store: Store): Map<string, PendingCode> {
  let map = store.getData<Map<string, PendingCode>>("github.oauth.pendingCodes");
  if (!map) {
    map = new Map();
    store.setData("github.oauth.pendingCodes", map);
  }
  return map;
}

function getSessionMap(store: Store): Map<string, string> {
  let map = store.getData<Map<string, string>>("github.oauth.sessionMap");
  if (!map) {
    map = new Map();
    store.setData("github.oauth.sessionMap", map);
  }
  return map;
}

/**
 * The personal account signed in to this browser through the emulator's sign-in
 * picker, identified by the `_emu_session` cookie.
 */
export function getBrowserSession(store: Store, c: Context<AppEnv>): { sessionId: string; login: string } | null {
  const sessionId = parseCookies(c.req.header("Cookie") ?? "")["_emu_session"];
  if (!sessionId) return null;
  const login = getSessionMap(store).get(sessionId);
  if (!login) return null;
  return { sessionId, login };
}

/** The personal account signed in to a browser session, by its `_emu_session` id. */
export function getBrowserSessionLogin(store: Store, sessionId: string): string | null {
  return getSessionMap(store).get(sessionId) ?? null;
}

/** Signs the browser in to a personal account: a new `_emu_session` cookie for `login`. */
export function openBrowserSession(store: Store, c: Context<AppEnv>, login: string): void {
  const sessionId = randomBytes(24).toString("base64url");
  getSessionMap(store).set(sessionId, login);
  c.header("Set-Cookie", `_emu_session=${sessionId}; Path=/; HttpOnly; SameSite=Lax`);
}

/** The sign-in picker: one button per seeded user, posting its login and `hiddenFields` to `formAction`. */
export function renderSignInPicker(
  store: Store,
  baseUrl: string,
  subtitle: string,
  formAction: string,
  hiddenFields: Record<string, string>,
): string {
  const gh = getGitHubStore(store);
  const users = [...gh.users.all()].sort((a, b) => a.login.localeCompare(b.login));

  const userButtons = users
    .map((u) => {
      const brief = formatUser(u, baseUrl);
      const full = formatUserFull(u, baseUrl);
      return renderUserButton({
        letter: (brief.login[0] ?? "?").toUpperCase(),
        login: full.login,
        name: full.name ?? undefined,
        email: full.email ?? undefined,
        formAction,
        hiddenFields: { login: u.login, ...hiddenFields },
      });
    })
    .join("\n");

  const body = users.length === 0 ? '<p class="empty">No users in the emulator store.</p>' : userButtons;

  return renderCardPage("Sign in to GitHub", subtitle, body, SERVICE_LABEL);
}

/** On read: drops entries older than {@link PENDING_CODE_TTL_MS}. */
function getPendingCodeIfValid(store: Store, code: string): PendingCode | undefined {
  const map = getPendingCodes(store);
  const pending = map.get(code);
  if (!pending) return undefined;
  if (Date.now() - pending.created_at > PENDING_CODE_TTL_MS) {
    map.delete(code);
    return undefined;
  }
  return pending;
}

const SERVICE_LABEL = "GitHub";

export function oauthRoutes({ app, store, baseUrl, tokenMap }: RouteContext): void {
  const gh = getGitHubStore(store);

  function resolveSessionUser(c: Context<AppEnv>): { login: string; id: number } | null {
    const authUser = c.get("authUser") as AuthUser | undefined;
    if (authUser) {
      const user = gh.users.findOneBy("login", authUser.login);
      if (user) return { login: user.login, id: user.id };
    }
    const session = getBrowserSession(store, c);
    if (session) {
      const user = gh.users.findOneBy("login", session.login);
      if (user) return { login: user.login, id: user.id };
    }
    return null;
  }

  // ---------- OAuth authorize page ----------

  app.get("/login/oauth/authorize", (c) => {
    const client_id = c.req.query("client_id") ?? "";
    const redirect_uri = c.req.query("redirect_uri") ?? "";
    const scope = c.req.query("scope") ?? "";
    const state = c.req.query("state") ?? "";

    const oauthAppsConfigured = gh.oauthApps.all().length > 0;
    let oauthAppForSubtitle: { name: string } | undefined;
    if (oauthAppsConfigured) {
      const oauthApp = gh.oauthApps.findOneBy("client_id", client_id);
      if (!oauthApp) {
        return c.html(
          renderErrorPage("Application not found", `The client_id '${client_id}' is not registered.`, SERVICE_LABEL),
          400,
        );
      }
      if (redirect_uri && !matchesRedirectUri(redirect_uri, oauthApp.redirect_uris)) {
        console.warn(
          `[OAuth] redirect_uri mismatch: got "${redirect_uri}", registered: ${JSON.stringify(oauthApp.redirect_uris)}`,
        );
        return c.html(
          renderErrorPage(
            "Redirect URI mismatch",
            "The redirect_uri is not registered for this application.",
            SERVICE_LABEL,
          ),
          400,
        );
      }
      oauthAppForSubtitle = oauthApp;
    }

    const subtitleText = oauthAppForSubtitle
      ? `Authorize <strong>${escapeHtml(oauthAppForSubtitle.name)}</strong> to access your account.`
      : "Choose a seeded user to authorize this application.";

    return c.html(
      renderSignInPicker(store, baseUrl, subtitleText, "/login/oauth/callback", {
        redirect_uri,
        scope,
        state,
        client_id,
      }),
    );
  });

  // ---------- OAuth callback (user selection) ----------

  app.post("/login/oauth/callback", async (c) => {
    const body = (await c.req.parseBody()) as Record<string, string>;
    const login = String(body.login ?? "");
    const redirect_uri = String(body.redirect_uri ?? "");
    const scope = String(body.scope ?? "");
    const state = String(body.state ?? "");
    const client_id = String(body.client_id ?? "");

    const rejection = callbackRegistrationError(client_id, redirect_uri, gh.oauthApps.all());
    if (rejection) return c.html(renderErrorPage(rejection.title, rejection.message, SERVICE_LABEL), 400);

    const code = randomBytes(20).toString("hex");
    getPendingCodes(store).set(code, {
      login,
      scope,
      redirectUri: redirect_uri,
      clientId: client_id,
      created_at: Date.now(),
    });

    debug(
      "github.oauth",
      `[OAuth callback] generated code: ${code.slice(0, 8)}... for login=${login}, pendingCodes size: ${getPendingCodes(store).size}`,
    );

    openBrowserSession(store, c, login);

    const sep = redirect_uri.includes("?") ? "&" : "?";
    const target = `${redirect_uri}${sep}code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
    debug("github.oauth", `[OAuth callback] redirecting to: ${target.slice(0, 120)}...`);
    return c.redirect(target, 302);
  });

  // ---------- Token exchange ----------

  app.post("/login/oauth/access_token", async (c) => {
    const contentType = c.req.header("Content-Type") ?? "";
    const accept = c.req.header("Accept") ?? "";
    debug("github.oauth", `[OAuth token] Content-Type: ${contentType}`);
    debug("github.oauth", `[OAuth token] Accept: ${accept}`);
    debug("github.oauth", `[OAuth token] pendingCodes size: ${getPendingCodes(store).size}`);
    debug(
      "github.oauth",
      `[OAuth token] pendingCodes keys: ${[...getPendingCodes(store).keys()].map((k) => k.slice(0, 8) + "...").join(", ")}`,
    );

    const rawText = await c.req.text();
    debug("github.oauth", `[OAuth token] raw body: ${rawText.slice(0, 500)}`);

    let raw: Record<string, unknown>;
    if (contentType.includes("application/json")) {
      try {
        raw = JSON.parse(rawText);
      } catch {
        raw = {};
      }
    } else {
      raw = Object.fromEntries(new URLSearchParams(rawText));
    }

    debug("github.oauth", `[OAuth token] parsed keys: ${Object.keys(raw).join(", ")}`);

    const code = String(raw.code ?? "");
    const bodyClientId = String(raw.client_id ?? "");
    const bodyClientSecret = String(raw.client_secret ?? "").slice(0, 4) + "****";

    debug("github.oauth", `[OAuth token] code: ${code.slice(0, 8)}... (len=${code.length})`);
    debug("github.oauth", `[OAuth token] client_id: ${bodyClientId}`);
    debug("github.oauth", `[OAuth token] client_secret: ${bodyClientSecret}`);

    const actualSecret = String(raw.client_secret ?? "");

    const incorrectClientCredentials = () => {
      debug("github.oauth", `[OAuth token] REJECTED: incorrect_client_credentials`);
      return c.json(
        {
          error: "incorrect_client_credentials",
          error_description: "The client_id and/or client_secret passed are incorrect.",
        },
        200,
      );
    };

    const oauthAppsConfigured = gh.oauthApps.all().length > 0;
    if (oauthAppsConfigured) {
      const oauthApp = gh.oauthApps.findOneBy("client_id", bodyClientId);
      if (!oauthApp) {
        debug("github.oauth", `[OAuth token] REJECTED: client_id not found in oauthApps`);
        return incorrectClientCredentials();
      }
      if (!constantTimeSecretEqual(actualSecret, oauthApp.client_secret)) {
        debug("github.oauth", `[OAuth token] REJECTED: client_secret mismatch`);
        return incorrectClientCredentials();
      }
      debug("github.oauth", `[OAuth token] client credentials OK (app: ${oauthApp.name})`);
    } else {
      debug("github.oauth", `[OAuth token] no oauth apps configured, skipping client validation`);
    }

    const badVerificationCode = () =>
      c.json({ error: "bad_verification_code", error_description: "The code passed is incorrect or expired." }, 200);

    const pending = getPendingCodeIfValid(store, code);
    if (!pending) {
      debug("github.oauth", `[OAuth token] REJECTED: code not found in pendingCodes or expired`);
      return badVerificationCode();
    }

    // A code issued to another app is an incorrect code for this one, and stays usable by its own app.
    if (oauthAppsConfigured && pending.clientId !== bodyClientId) {
      debug("github.oauth", `[OAuth token] REJECTED: code was issued to another client_id`);
      return badVerificationCode();
    }

    debug("github.oauth", `[OAuth token] code valid, login=${pending.login}, scope=${pending.scope}`);
    getPendingCodes(store).delete(code);

    const user = gh.users.findOneBy("login", pending.login);
    if (!user) {
      debug("github.oauth", `[OAuth token] REJECTED: user "${pending.login}" not found in store`);
      return badVerificationCode();
    }

    const token = "gho_" + randomBytes(20).toString("base64url");
    const scopes = pending.scope ? pending.scope.split(/[,\s]+/).filter(Boolean) : ["repo", "user"];

    if (tokenMap) {
      tokenMap.set(token, { login: user.login, id: user.id, scopes });
    }

    const oauthApp = gh.oauthApps.findOneBy("client_id", pending.clientId);
    if (oauthApp) {
      const existingGrant = gh.oauthGrants.all().find((g) => g.user_id === user.id && g.client_id === pending.clientId);
      const orgAccess: Record<string, "granted" | "denied" | "requested"> = {};
      for (const org of gh.orgs.all()) {
        const isMember = gh.teamMembers
          .all()
          .some((tm) => tm.user_id === user.id && gh.teams.get(tm.team_id)?.org_id === org.id);
        if (isMember) orgAccess[org.login] = "granted";
      }

      if (existingGrant) {
        gh.oauthGrants.update(existingGrant.id, { scopes, org_access: orgAccess });
      } else {
        gh.oauthGrants.insert({
          user_id: user.id,
          oauth_app_id: oauthApp.id,
          client_id: pending.clientId,
          scopes,
          org_access: orgAccess,
        });
      }
      getTokenToClientId(store).set(token, pending.clientId);
    }

    debug("github.oauth", `[OAuth token] SUCCESS: issued token for ${user.login} (scopes: ${scopes.join(",")})`);

    const wantsFormEncoded = accept.includes("application/x-www-form-urlencoded");
    const scopeOut = pending.scope;

    if (wantsFormEncoded) {
      const formBody = `access_token=${encodeURIComponent(token)}&token_type=bearer&scope=${encodeURIComponent(scopeOut)}`;
      c.header("Content-Type", "application/x-www-form-urlencoded");
      return c.body(formBody, 200);
    }

    return c.json({
      access_token: token,
      token_type: "bearer",
      scope: scopeOut,
    });
  });

  // ---------- User emails ----------

  app.get("/user/emails", (c) => {
    const authUser = c.get("authUser");
    if (!authUser) {
      throw unauthorized();
    }
    const user = gh.users.findOneBy("login", authUser.login);
    if (!user) {
      throw unauthorized();
    }
    const email = user.email || `${user.login}@users.noreply.localhost`;
    return c.json([
      {
        email,
        primary: true,
        verified: true,
        visibility: "public",
      },
    ]);
  });

  // ---------- Settings: list authorized apps ----------

  const SCOPE_LABELS: Record<string, string> = {
    repo: "Full control of private repositories",
    "read:user": "Read all user profile data",
    "user:email": "Access user email addresses (read-only)",
    user: "Full control of user profile",
    workflow: "Update GitHub action workflows",
    "admin:org": "Full control of orgs and teams",
    "admin:repo_hook": "Full control of repository hooks",
    "read:org": "Read org and team membership",
    "write:repo_hook": "Write repository hooks",
    "read:repo_hook": "Read repository hooks",
    delete_repo: "Delete repositories",
    gist: "Create gists",
    notifications: "Access notifications",
    "write:packages": "Upload packages",
    "read:packages": "Download packages",
    "admin:gpg_key": "Full control of GPG keys",
    "admin:public_key": "Full control of public keys",
  };

  function scopeLabel(scope: string): string {
    return SCOPE_LABELS[scope] ?? scope;
  }

  const sidebarHtml = `
    <a href="/settings/applications" class="active">Authorized Apps</a>`;

  app.get("/settings/applications", (c) => {
    const sessionUser = resolveSessionUser(c);
    if (!sessionUser) {
      return c.html(
        renderErrorPage("Unauthorized", "You must be authenticated to view this page.", SERVICE_LABEL),
        401,
      );
    }

    const grants = gh.oauthGrants.findBy("user_id", sessionUser.id);

    let bodyHtml: string;
    if (grants.length === 0) {
      bodyHtml = `
        <div class="section-heading">Authorized OAuth Apps</div>
        <div class="s-card">
          <p class="empty">No authorized applications. Apps you authorize will appear here.</p>
        </div>`;
    } else {
      const appLinks = grants
        .map((grant) => {
          const oauthApp = gh.oauthApps.findOneBy("client_id", grant.client_id);
          const name = oauthApp?.name ?? grant.client_id;
          const letter = escapeHtml((name[0] ?? "?").toUpperCase());
          const scopeText = grant.scopes.length > 0 ? grant.scopes.join(", ") : "No scopes";
          return `<a href="/settings/connections/applications/${escapeAttr(grant.client_id)}" class="app-link">
          <div class="s-icon">${letter}</div>
          <div>
            <div class="app-link-name">${escapeHtml(name)}</div>
            <div class="app-link-scopes">${escapeHtml(scopeText)}</div>
          </div>
        </a>`;
        })
        .join("\n");

      bodyHtml = `
        <div class="section-heading">Authorized OAuth Apps</div>
        <div class="s-card">${appLinks}</div>`;
    }

    return c.html(renderSettingsPage("Authorized OAuth Apps", sidebarHtml, bodyHtml, SERVICE_LABEL));
  });

  // ---------- Settings: app detail ----------

  app.get("/settings/connections/applications/:client_id", (c) => {
    const sessionUser = resolveSessionUser(c);
    if (!sessionUser) {
      return c.html(
        renderErrorPage("Unauthorized", "You must be authenticated to view this page.", SERVICE_LABEL),
        401,
      );
    }

    const clientId = c.req.param("client_id");

    const grant = gh.oauthGrants.all().find((g) => g.user_id === sessionUser.id && g.client_id === clientId);
    if (!grant) {
      return c.html(renderErrorPage("Not Found", "No authorization found for this application.", SERVICE_LABEL), 404);
    }

    const oauthApp = gh.oauthApps.findOneBy("client_id", clientId);
    const appName = oauthApp?.name ?? clientId;
    const appLetter = escapeHtml((appName[0] ?? "?").toUpperCase());
    const lastUsed = new Date(grant.updated_at).toLocaleDateString("en-US", {
      year: "numeric",
      month: "long",
      day: "numeric",
    });

    const permRows = grant.scopes
      .map((s) => `<li><span class="check">&#10003;</span> ${escapeHtml(scopeLabel(s))}</li>`)
      .join("\n");

    const orgRows = Object.entries(grant.org_access)
      .map(([org, status]) => {
        const letter = escapeHtml((org[0] ?? "?").toUpperCase());
        const badgeClass =
          status === "granted" ? "badge-granted" : status === "denied" ? "badge-denied" : "badge-requested";
        const icon = status === "granted" ? "&#10003;" : status === "denied" ? "&#10007;" : "&#8943;";
        return `<div class="org-row">
        <div class="org-icon">${letter}</div>
        <span class="org-name">${escapeHtml(org)}</span>
        <span class="badge ${badgeClass}">${icon}</span>
      </div>`;
      })
      .join("\n");

    const bodyHtml = `
      <div class="s-card">
        <div class="s-card-header">
          <div class="s-icon">${appLetter}</div>
          <div>
            <div class="s-title">${escapeHtml(appName)}</div>
            <div class="s-subtitle">Last used: ${escapeHtml(lastUsed)}</div>
          </div>
        </div>
      </div>

      <div class="s-card">
        <div class="section-heading">
          <span>Permissions</span>
          <form method="post" action="/settings/connections/applications/${escapeAttr(clientId)}/revoke" style="display:inline">
            <button type="submit" class="btn-revoke">Revoke access</button>
          </form>
        </div>
        <ul class="perm-list">
          ${permRows || '<li style="color:#1a8c00">No specific permissions granted.</li>'}
        </ul>
      </div>

      ${
        orgRows
          ? `<div class="s-card">
        <div class="section-heading">Organization access</div>
        ${orgRows}
        <p class="info-text">Applications act on your behalf. Organizations control which apps may access their private data.</p>
      </div>`
          : ""
      }`;

    return c.html(renderSettingsPage(appName, sidebarHtml, bodyHtml, SERVICE_LABEL));
  });

  // ---------- Settings: revoke ----------

  app.post("/settings/connections/applications/:client_id/revoke", (c) => {
    const sessionUser = resolveSessionUser(c);
    if (!sessionUser) {
      return c.html(
        renderErrorPage("Unauthorized", "You must be authenticated to perform this action.", SERVICE_LABEL),
        401,
      );
    }

    const clientId = c.req.param("client_id");

    revokeOAuthGrant(store, { login: sessionUser.login, id: sessionUser.id }, clientId, tokenMap);
    return c.redirect("/settings/applications", 302);
  });

  // ---------- OAuth app token and grant revocation (REST API) ----------
  // DELETE /applications/:client_id/token revokes one access token; /grant revokes the user's grant and every token
  // the app holds for that user. Both take the app's client_id and client_secret as HTTP Basic credentials.

  function authenticateOAuthApp(c: Context<AppEnv>, clientId: string): boolean {
    const header = c.req.header("Authorization") ?? "";
    if (!/^Basic\s/i.test(header)) return false;
    const decoded = Buffer.from(header.replace(/^Basic\s+/i, ""), "base64").toString();
    const separator = decoded.indexOf(":");
    if (separator < 0 || decoded.slice(0, separator) !== clientId) return false;
    const oauthApp = gh.oauthApps.findOneBy("client_id", clientId);
    return !!oauthApp && constantTimeSecretEqual(decoded.slice(separator + 1), oauthApp.client_secret);
  }

  async function appTokenOwner(
    c: Context<AppEnv>,
    clientId: string,
  ): Promise<{ token: string; login: string; id: number } | undefined> {
    const body = (await c.req.json().catch(() => ({}))) as { access_token?: unknown };
    const token = typeof body.access_token === "string" ? body.access_token.trim() : "";
    if (!token) return undefined;
    const tokenUser = tokenMap?.get(token);
    if (!tokenUser || getTokenToClientId(store).get(token) !== clientId) return undefined;
    return { token, login: tokenUser.login, id: tokenUser.id };
  }

  app.delete("/applications/:client_id/token", async (c) => {
    const clientId = c.req.param("client_id");
    if (!authenticateOAuthApp(c, clientId)) throw new ApiError(401, "Bad credentials");
    const owner = await appTokenOwner(c, clientId);
    if (!owner) throw new ApiError(422, "Validation Failed");
    revokeOAuthToken(store, tokenMap, owner.token);
    return c.body(null, 204);
  });

  app.delete("/applications/:client_id/grant", async (c) => {
    const clientId = c.req.param("client_id");
    if (!authenticateOAuthApp(c, clientId)) throw new ApiError(401, "Bad credentials");
    const owner = await appTokenOwner(c, clientId);
    if (!owner) throw new ApiError(422, "Validation Failed");
    revokeOAuthGrant(store, { login: owner.login, id: owner.id }, clientId, tokenMap);
    return c.body(null, 204);
  });
}
