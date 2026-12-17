import type { RouteContext } from "@emulators/core";
import { escapeHtml, renderCardPage, renderErrorPage, renderFormPostPage, renderUserButton } from "@emulators/core";
import { getGitHubStore } from "../store.js";
import { getBrowserSession, getBrowserSessionLogin, openBrowserSession, renderSignInPicker } from "./oauth.js";
import {
  SamlResponseError,
  createAuthnRequest,
  createPendingRelink,
  getOrgSamlConfig,
  linkSamlIdentity,
  openSamlSession,
  relinkSamlIdentity,
  renderSpMetadata,
  deletePendingAuthnRequest,
  findPendingAuthnRequest,
  takePendingRelink,
  validateSamlResponse,
} from "../saml.js";

const SERVICE_LABEL = "GitHub";

/**
 * A path on this host, so that a redirect after sign-in cannot leave the emulator: a single leading
 * "/", no backslash, no ASCII control or whitespace character, and a URL that resolves to the
 * emulator's own origin with a path that still starts with a single "/" once dot segments are
 * removed (`/a/..//evil.example/` normalizes to `//evil.example/`). Returns the normalized path,
 * query, and fragment.
 */
export function localPath(value: string | undefined, baseUrl: string): string | null {
  if (!value || !value.startsWith("/") || value.startsWith("//")) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u0020\u007f]/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value, baseUrl);
  } catch {
    return null;
  }
  if (url.origin !== new URL(baseUrl).origin || url.pathname.startsWith("//")) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

export function samlRoutes({ app, store, baseUrl }: RouteContext): void {
  const gh = getGitHubStore(store);

  function findSamlOrg(login: string) {
    const org = gh.orgs.findOneBy("login", login);
    if (!org) return null;
    const config = getOrgSamlConfig(store, org.id);
    if (!config) return null;
    return { org, config };
  }

  function notConfigured() {
    return renderErrorPage("Not Found", "This organization does not use SAML single sign-on.", SERVICE_LABEL);
  }

  app.get("/orgs/:org/saml/metadata", (c) => {
    const found = findSamlOrg(c.req.param("org"));
    if (!found) return c.html(notConfigured(), 404);
    c.header("Content-Type", "application/xml; charset=utf-8");
    return c.body(renderSpMetadata(baseUrl, found.org), 200);
  });

  app.get("/orgs/:org/sso", (c) => {
    const found = findSamlOrg(c.req.param("org"));
    if (!found) return c.html(notConfigured(), 404);
    const { org, config } = found;
    const returnTo = localPath(c.req.query("return_to"), baseUrl);

    const session = getBrowserSession(store, c);
    if (!session || !gh.users.findOneBy("login", session.login)) {
      return c.html(
        renderSignInPicker(
          store,
          baseUrl,
          `Sign in to your personal account to continue to ${org.login}.`,
          `/orgs/${org.login}/sso`,
          returnTo ? { return_to: returnTo } : {},
        ),
      );
    }

    const request = createAuthnRequest(store, baseUrl, org, config, session.sessionId);
    const fields: Record<string, string> = { SAMLRequest: Buffer.from(request.xml, "utf8").toString("base64") };
    if (returnTo) fields.RelayState = returnTo;
    return c.html(renderFormPostPage(config.sign_on_url, fields, SERVICE_LABEL));
  });

  // SAML SSO does not replace GitHub's normal sign-in: the picker signs the browser in to a personal
  // account, not an OAuth app, and the browser then starts single sign-on again.
  app.post("/orgs/:org/sso", async (c) => {
    const found = findSamlOrg(c.req.param("org"));
    if (!found) return c.html(notConfigured(), 404);
    const { org } = found;

    const body = (await c.req.parseBody()) as Record<string, string>;
    const user = typeof body.login === "string" ? gh.users.findOneBy("login", body.login) : undefined;
    if (!user) {
      return c.html(renderErrorPage("Bad Request", "Choose an account to sign in with.", SERVICE_LABEL), 400);
    }
    openBrowserSession(store, c, user.login);

    const returnTo = typeof body.return_to === "string" ? localPath(body.return_to, baseUrl) : null;
    return c.redirect(`/orgs/${org.login}/sso${returnTo ? `?return_to=${encodeURIComponent(returnTo)}` : ""}`, 302);
  });

  app.post("/orgs/:org/saml/consume", async (c) => {
    const found = findSamlOrg(c.req.param("org"));
    if (!found) return c.html(notConfigured(), 404);
    const { org, config } = found;

    const body = (await c.req.parseBody()) as Record<string, string>;
    const samlResponse = typeof body.SAMLResponse === "string" ? body.SAMLResponse : "";
    if (!samlResponse) {
      return c.html(renderErrorPage("Bad Request", "The SAMLResponse parameter is missing.", SERVICE_LABEL), 400);
    }

    const relayState = typeof body.RelayState === "string" ? localPath(body.RelayState, baseUrl) : null;
    const notThisRequest = "The SAML response does not answer a sign-in request from this browser.";

    try {
      const assertion = validateSamlResponse(samlResponse, baseUrl, org, config);
      // The browser session comes from the request the signed response answers, not from a cookie:
      // an identity provider on another site posts here without the SameSite=Lax session cookie.
      const pending = findPendingAuthnRequest(store, assertion.inResponseTo, org.id);
      if (!pending) throw new SamlResponseError(notThisRequest, 403);
      const cookieSession = getBrowserSession(store, c);
      if (cookieSession && cookieSession.sessionId !== pending.sessionId)
        throw new SamlResponseError(notThisRequest, 403);
      const sessionId = pending.sessionId;
      const login = getBrowserSessionLogin(store, sessionId);
      const user = login ? gh.users.findOneBy("login", login) : undefined;
      if (!user) {
        throw new SamlResponseError(
          "Sign in to your personal account before you sign in with your identity provider.",
          403,
        );
      }
      deletePendingAuthnRequest(store, assertion.inResponseTo);

      if (linkSamlIdentity(store, org.id, user.id, assertion.nameId) === "relink") {
        const token = createPendingRelink(store, {
          session_id: sessionId,
          org_id: org.id,
          user_id: user.id,
          name_id: assertion.nameId,
          session_not_on_or_after: assertion.sessionNotOnOrAfter,
          relay_state: relayState,
        });
        return c.html(renderRelinkWarning(org.login, user.login, assertion.nameId, token));
      }
      openSamlSession(store, sessionId, org.id, user.id, assertion.nameId, assertion.sessionNotOnOrAfter);
    } catch (error) {
      if (error instanceof SamlResponseError) {
        return c.html(renderErrorPage("SAML sign-in failed", error.message, SERVICE_LABEL), error.status);
      }
      throw error;
    }

    return c.redirect(relayState ?? `/orgs/${org.login}`, 302);
  });

  // GitHub warns before it relinks an account to another external identity, and relinks only if the
  // user continues.
  function renderRelinkWarning(orgLogin: string, login: string, nameId: string, token: string): string {
    const subtitle =
      `The external identity <strong>${escapeHtml(nameId)}</strong> does not match the external identity ` +
      `linked to your account in ${escapeHtml(orgLogin)}. You are about to relink your account. ` +
      "As your external identity is used to govern access and team membership, continuing with the new external " +
      "identity can cause you to lose access to teams and organizations. Only continue if you know that you're " +
      "supposed to use that new external identity for authentication in the future.";
    const button = renderUserButton({
      letter: (login[0] ?? "?").toUpperCase(),
      login,
      name: `Continue and relink to ${nameId}`,
      formAction: `/orgs/${orgLogin}/saml/relink`,
      hiddenFields: { relink_token: token },
    });
    return renderCardPage("Relink your account?", subtitle, button, SERVICE_LABEL);
  }

  app.post("/orgs/:org/saml/relink", async (c) => {
    const found = findSamlOrg(c.req.param("org"));
    if (!found) return c.html(notConfigured(), 404);
    const { org } = found;

    const body = (await c.req.parseBody()) as Record<string, string>;
    const token = typeof body.relink_token === "string" ? body.relink_token : "";
    const session = getBrowserSession(store, c);
    const relink = session && token ? takePendingRelink(store, token, session.sessionId, org.id) : null;
    const user = relink ? gh.users.get(relink.user_id) : undefined;
    if (!session || !relink || !user || user.login !== session.login) {
      return c.html(
        renderErrorPage("SAML sign-in failed", "This relink request is not valid for this browser.", SERVICE_LABEL),
        403,
      );
    }

    try {
      relinkSamlIdentity(store, org.id, user.id, relink.name_id);
    } catch (error) {
      if (error instanceof SamlResponseError) {
        return c.html(renderErrorPage("SAML sign-in failed", error.message, SERVICE_LABEL), error.status);
      }
      throw error;
    }
    openSamlSession(store, session.sessionId, org.id, user.id, relink.name_id, relink.session_not_on_or_after);
    return c.redirect(relink.relay_state ?? `/orgs/${org.login}`, 302);
  });
}
