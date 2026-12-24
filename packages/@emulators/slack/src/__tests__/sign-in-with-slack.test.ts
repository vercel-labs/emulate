import { createHash, createPublicKey, verify } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { seedFromConfig } from "../index.js";
import { getSlackStore } from "../store.js";
import { createSlackTestApp, slackTestBaseUrl } from "./helpers.js";

const base = slackTestBaseUrl;
const clientId = "12345.67890";
const clientSecret = "test-secret";
const redirectUri = "http://localhost:3000/callback";
const userId = "U000000001";
const codeVerifier = "emulate-sign-in-with-slack-pkce-verifier-0123456789";
const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");

function form(body: Record<string, string>) {
  return {
    method: "POST" as const,
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
  };
}

function basicAuthorization(id: string, secret: string, scheme = "Basic"): string {
  return `${scheme} ${Buffer.from(`${id}:${secret}`).toString("base64")}`;
}

function decodeIdToken(idToken: string): { header: Record<string, unknown>; claims: Record<string, unknown> } {
  const [header, payload] = idToken.split(".");
  return {
    header: JSON.parse(Buffer.from(header!, "base64url").toString("utf8")),
    claims: JSON.parse(Buffer.from(payload!, "base64url").toString("utf8")),
  };
}

describe("Slack Sign in with Slack", () => {
  let setup: ReturnType<typeof createSlackTestApp>;

  beforeEach(() => {
    setup = createSlackTestApp();
    getSlackStore(setup.store).oauthApps.insert({
      app_id: "A000000001",
      client_id: clientId,
      client_secret: clientSecret,
      name: "Test App",
      redirect_uris: [redirectUri],
    });
  });

  function authorizeUrl(params: Record<string, string> = {}): string {
    const query = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: "openid email profile",
      state: "xyz",
      nonce: "abcd",
      response_type: "code",
      response_mode: "query",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      ...params,
    });
    return `${base}/openid/connect/authorize?${query.toString()}`;
  }

  function callbackBody(params: Record<string, string> = {}): Record<string, string> {
    return {
      user_id: userId,
      redirect_uri: redirectUri,
      scope: "openid email profile",
      state: "xyz",
      nonce: "abcd",
      client_id: clientId,
      response_type: "code",
      response_mode: "query",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      ...params,
    };
  }

  async function requestCode(params: Record<string, string> = {}): Promise<string> {
    const res = await setup.app.request(`${base}/openid/connect/authorize/callback`, form(callbackBody(params)));
    expect(res.status).toBe(302);
    const code = new URL(res.headers.get("Location")!).searchParams.get("code");
    if (!code) throw new Error("The callback did not redirect with a code");
    return code;
  }

  function exchange(body: Record<string, string>) {
    return setup.app.request(
      `${base}/api/openid.connect.token`,
      form({
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
        ...body,
      }),
    );
  }

  async function issueToken(scope = "openid email profile") {
    const code = await requestCode({ scope });
    const res = await exchange({ code });
    const body = (await res.json()) as { ok: boolean; access_token: string; id_token: string };
    expect(body.ok).toBe(true);
    return body;
  }

  async function jwks(): Promise<{ kty: string; n: string; e: string; kid: string; alg: string }> {
    const res = await setup.app.request(`${base}/openid/connect/keys`);
    const body = (await res.json()) as { keys: Array<{ kty: string; n: string; e: string; kid: string; alg: string }> };
    expect(body.keys).toHaveLength(1);
    return body.keys[0]!;
  }

  it("publishes OpenID discovery for the emulator", async () => {
    const res = await setup.app.request(`${base}/.well-known/openid-configuration`);
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      issuer: base,
      authorization_endpoint: `${base}/openid/connect/authorize`,
      token_endpoint: `${base}/api/openid.connect.token`,
      userinfo_endpoint: `${base}/api/openid.connect.userInfo`,
      jwks_uri: `${base}/openid/connect/keys`,
      response_types_supported: ["code"],
      id_token_signing_alg_values_supported: ["RS256"],
      grant_types_supported: ["authorization_code"],
      token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
    });
    expect(body.scopes_supported).toEqual(expect.arrayContaining(["openid", "email", "profile"]));
    expect(body.response_modes_supported).toEqual(expect.arrayContaining(["query", "form_post"]));
    expect(body.code_challenge_methods_supported).toEqual(expect.arrayContaining(["S256", "plain"]));
  });

  it("publishes the RSA key the id_token is signed with", async () => {
    const key = await jwks();

    expect(key).toMatchObject({ kty: "RSA", alg: "RS256" });
    expect(key.kid).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(key.n.length).toBeGreaterThan(100);
    expect(key.e).toBe("AQAB");
    expect(JSON.stringify(key)).not.toMatch(/"(d|p|q|dp|dq|qi)"/);
  });

  it("renders the Sign in with Slack consent page", async () => {
    const res = await setup.app.request(authorizeUrl());

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Sign in with Slack");
    expect(html).toContain("Test App");
    expect(html).toContain("/openid/connect/authorize/callback");
    expect(html).toContain('name="code_challenge"');
    expect(html).toContain(codeChallenge);
  });

  it("rejects an unregistered client and a mismatched redirect_uri", async () => {
    const unknownClient = await setup.app.request(authorizeUrl({ client_id: "not-registered" }));
    expect(unknownClient.status).toBe(400);
    expect(await unknownClient.text()).toContain("Application not found");

    const mismatched = await setup.app.request(authorizeUrl({ redirect_uri: "http://localhost:3000/other" }));
    expect(mismatched.status).toBe(400);
    expect(await mismatched.text()).toContain("Redirect URI mismatch");
  });

  it("answers only response_type=code and the supported response modes", async () => {
    const token = await setup.app.request(authorizeUrl({ response_type: "token" }));
    expect(token.status).toBe(400);
    expect(await token.text()).toContain("Unsupported response type");

    const mode = await setup.app.request(authorizeUrl({ response_mode: "fragment" }));
    expect(mode.status).toBe(400);
    expect(await mode.text()).toContain("Unsupported response mode");
  });

  it("requires an explicit response_type=code", async () => {
    const emptyValue = await setup.app.request(authorizeUrl({ response_type: "" }));
    expect(emptyValue.status).toBe(400);
    expect(await emptyValue.text()).toContain("Unsupported response type");

    const omittedQuery = new URLSearchParams(authorizeUrl().split("?")[1]);
    omittedQuery.delete("response_type");
    expect(omittedQuery.has("response_type")).toBe(false);
    const omitted = await setup.app.request(`${base}/openid/connect/authorize?${omittedQuery.toString()}`);
    expect(omitted.status).toBe(400);
    expect(await omitted.text()).toContain("Unsupported response type");

    const omittedForm = callbackBody();
    delete omittedForm.response_type;
    expect(Object.keys(omittedForm)).not.toContain("response_type");
    const callback = await setup.app.request(`${base}/openid/connect/authorize/callback`, form(omittedForm));
    expect(callback.status).toBe(400);
    expect(await callback.text()).toContain("Unsupported response type");

    const emptyForm = await setup.app.request(
      `${base}/openid/connect/authorize/callback`,
      form(callbackBody({ response_type: "" })),
    );
    expect(emptyForm.status).toBe(400);
    expect(await emptyForm.text()).toContain("Unsupported response type");
  });

  it("requires an explicit openid scope and allows only the OpenID scopes", async () => {
    const missing = await setup.app.request(authorizeUrl({ scope: "" }));
    expect(missing.status).toBe(400);
    expect(await missing.text()).toContain("Invalid scope");

    const noOpenId = await setup.app.request(authorizeUrl({ scope: "email profile" }));
    expect(noOpenId.status).toBe(400);
    expect(await noOpenId.text()).toContain("Invalid scope");

    const slackScope = await setup.app.request(authorizeUrl({ scope: "openid chat:write" }));
    expect(slackScope.status).toBe(400);
    expect(await slackScope.text()).toContain("Invalid scope");
  });

  it("never mints a token for a scope outside the OpenID set", async () => {
    const direct = await setup.app.request(
      `${base}/openid/connect/authorize/callback`,
      form(callbackBody({ scope: "openid chat:write" })),
    );
    expect(direct.status).toBe(400);
    expect(await direct.text()).toContain("Invalid scope");

    const missingOpenId = await setup.app.request(
      `${base}/openid/connect/authorize/callback`,
      form(callbackBody({ scope: "email" })),
    );
    expect(missingOpenId.status).toBe(400);

    const exchangeRes = await exchange({ code: "any-code" });
    expect(await exchangeRes.json()).toEqual({ ok: false, error: "invalid_code" });
    expect(getSlackStore(setup.store).tokens.all()).toEqual([]);
  });

  it("applies PKCE only when the authorize request carries a challenge", async () => {
    const withoutChallenge = await setup.app.request(authorizeUrl({ code_challenge: "", code_challenge_method: "" }));
    expect(withoutChallenge.status).toBe(200);

    const unsupported = await setup.app.request(authorizeUrl({ code_challenge_method: "S512" }));
    expect(unsupported.status).toBe(400);
    expect(await unsupported.text()).toContain("Unsupported code challenge method");

    const callback = await setup.app.request(
      `${base}/openid/connect/authorize/callback`,
      form(callbackBody({ code_challenge: "", code_challenge_method: "" })),
    );
    expect(callback.status).toBe(302);
    const code = new URL(callback.headers.get("Location")!).searchParams.get("code")!;

    const res = await exchange({ code, code_verifier: "" });
    expect(await res.json()).toMatchObject({ ok: true, access_token: expect.stringMatching(/^xoxp-/) });
  });

  it.each([
    ["an explicit code_challenge_method=plain", "plain"],
    ["an empty code_challenge_method defaulting to plain", ""],
  ])("accepts a plain code challenge with %s", async (_case, method) => {
    const verifier = "emulate-plain-pkce-verifier-0123456789abcdefghij";
    const authorize = await setup.app.request(
      authorizeUrl({ code_challenge: verifier, code_challenge_method: method, response_mode: "" }),
    );
    expect(authorize.status).toBe(200);
    const html = await authorize.text();
    // An empty method resolves to plain, so the picker carries that through either way.
    expect(html).toContain('name="code_challenge_method" value="plain"');
    expect(html).toContain('name="response_mode" value="query"');

    const callback = await setup.app.request(
      `${base}/openid/connect/authorize/callback`,
      form(callbackBody({ code_challenge: verifier, code_challenge_method: method, response_mode: "" })),
    );
    expect(callback.status).toBe(302);
    const code = new URL(callback.headers.get("Location")!).searchParams.get("code")!;

    const wrong = await exchange({ code, code_verifier: "a-different-plain-verifier-0123456789abcdefghij" });
    expect(await wrong.json()).toEqual({ ok: false, error: "invalid_grant" });

    const res = await exchange({ code, code_verifier: verifier });
    expect(await res.json()).toMatchObject({ ok: true, access_token: expect.stringMatching(/^xoxp-/) });
  });

  it("refuses a redirect_uri that is not an absolute http or https URL", async () => {
    const plain = createSlackTestApp();

    const script = await plain.app.request(authorizeUrl({ redirect_uri: "javascript:alert(1)" }));
    expect(script.status).toBe(400);
    expect(await script.text()).toContain("absolute http or https URL");

    const relative = await plain.app.request(
      `${base}/openid/connect/authorize/callback`,
      form(callbackBody({ redirect_uri: "/callback" })),
    );
    expect(relative.status).toBe(400);
    expect(await relative.text()).toContain("absolute http or https URL");

    // The registered app answers the same, since no entry matches a non-web URL.
    const registered = await setup.app.request(authorizeUrl({ redirect_uri: "ftp://localhost:3000/callback" }));
    expect(registered.status).toBe(400);
    expect(await registered.text()).toContain("Redirect URI mismatch");
  });

  it("rejects a code once it expires", async () => {
    const code = await requestCode();
    const pending = setup.store.getData<Map<string, { created_at: number }>>("slack.openid.pendingCodes")!;
    pending.get(code)!.created_at = Date.now() - 11 * 60 * 1000;

    const res = await exchange({ code });

    expect(await res.json()).toEqual({ ok: false, error: "invalid_code" });
    expect(pending.has(code)).toBe(false);
  });

  it("accepts no redirect_uri for an app that registers none, as oauth.v2.authorize does", async () => {
    getSlackStore(setup.store).oauthApps.insert({
      app_id: "A000000003",
      client_id: "no-redirect-client",
      client_secret: clientSecret,
      name: "No Redirect App",
      redirect_uris: [],
    });

    const explicit = await setup.app.request(
      authorizeUrl({ client_id: "no-redirect-client", redirect_uri: "https://attacker.example/steal" }),
    );
    expect(explicit.status).toBe(400);
    expect(await explicit.text()).toContain("Redirect URI mismatch");

    const callback = await setup.app.request(
      `${base}/openid/connect/authorize/callback`,
      form(
        callbackBody({
          client_id: "no-redirect-client",
          redirect_uri: "https://attacker.example/steal",
          code_challenge: "",
          code_challenge_method: "",
        }),
      ),
    );
    expect(callback.status).toBe(400);
    expect(callback.headers.get("Location")).toBeNull();
    expect(await callback.text()).toContain("Redirect URI mismatch");

    const omitted = await setup.app.request(authorizeUrl({ client_id: "no-redirect-client", redirect_uri: "" }));
    expect(omitted.status).toBe(400);
    expect(await omitted.text()).toContain("Redirect URI missing");

    const oauth = await setup.app.request(
      `${base}/oauth/v2/authorize?client_id=no-redirect-client&redirect_uri=${encodeURIComponent("https://attacker.example/steal")}&scope=chat:write`,
    );
    expect(oauth.status).toBe(400);
  });

  it("redirects the picked user back with a code and state", async () => {
    const res = await setup.app.request(`${base}/openid/connect/authorize/callback`, form(callbackBody()));

    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("Location")!);
    expect(`${location.origin}${location.pathname}`).toBe(redirectUri);
    expect(location.searchParams.get("code")).toMatch(/^[0-9a-f]{40}$/);
    expect(location.searchParams.get("state")).toBe("xyz");
  });

  it("answers in a form_post response when asked", async () => {
    const res = await setup.app.request(
      `${base}/openid/connect/authorize/callback`,
      form(callbackBody({ response_mode: "form_post" })),
    );

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`action="${redirectUri}"`);
    expect(html).toContain('method="POST"');
    expect(html).toContain('name="code"');
    expect(html).toContain('name="state"');
    expect(html).toContain('value="xyz"');
  });

  it("exchanges a code for a user token and an RS256 id_token", async () => {
    const code = await requestCode();

    const res = await exchange({ code });
    const body = (await res.json()) as {
      ok: boolean;
      access_token: string;
      token_type: string;
      id_token: string;
    };

    expect(body.ok).toBe(true);
    expect(body.token_type).toBe("Bearer");
    expect(body.access_token).toMatch(/^xoxp-/);

    const key = await jwks();
    const { header, claims } = decodeIdToken(body.id_token);
    expect(header).toEqual({ alg: "RS256", kid: key.kid, typ: "JWT" });

    const [signingHeader, signingPayload, signature] = body.id_token.split(".");
    const publicKey = createPublicKey({ key: { kty: key.kty, n: key.n, e: key.e }, format: "jwk" });
    expect(
      verify(
        "RSA-SHA256",
        Buffer.from(`${signingHeader}.${signingPayload}`),
        publicKey,
        Buffer.from(signature!, "base64url"),
      ),
    ).toBe(true);

    expect(claims).toMatchObject({
      iss: base,
      sub: userId,
      aud: clientId,
      nonce: "abcd",
      "https://slack.com/user_id": userId,
      "https://slack.com/team_id": "T000000001",
      email: "admin@emulate.dev",
      email_verified: true,
      name: "admin",
      locale: "en-US",
      "https://slack.com/team_name": "Emulate",
      "https://slack.com/team_domain": "emulate",
      "https://slack.com/team_image_default": true,
    });
    expect(claims.exp).toBe((claims.iat as number) + 300);
    expect(typeof claims.auth_time).toBe("number");
    const expectedAtHash = createHash("sha256")
      .update(body.access_token)
      .digest()
      .subarray(0, 16)
      .toString("base64url");
    expect(claims.at_hash).toBe(expectedAtHash);

    const record = getSlackStore(setup.store).tokens.findOneBy("token", body.access_token);
    expect(record).toMatchObject({
      token_type: "user",
      user_id: userId,
      team_id: "T000000001",
      scopes: ["openid", "email", "profile"],
      client_id: clientId,
    });

    const authTest = await setup.app.request(`${base}/api/auth.test`, {
      method: "POST",
      headers: { Authorization: `Bearer ${body.access_token}` },
    });
    expect(await authTest.json()).toMatchObject({ ok: true, user_id: userId, user: "admin" });
  });

  it("filters the id_token claims by the granted scopes", async () => {
    const openidOnly = await issueToken("openid");
    const openidClaims = decodeIdToken(openidOnly.id_token).claims;
    expect(openidClaims).toMatchObject({ sub: userId, "https://slack.com/team_id": "T000000001" });
    expect(openidClaims.email).toBeUndefined();
    expect(openidClaims.name).toBeUndefined();
    expect(openidClaims.picture).toBeUndefined();
    expect(openidClaims["https://slack.com/team_name"]).toBe("Emulate");

    const withEmail = await issueToken("openid email");
    const emailClaims = decodeIdToken(withEmail.id_token).claims;
    expect(emailClaims.email).toBe("admin@emulate.dev");
    expect(emailClaims.name).toBeUndefined();
    expect(emailClaims.locale).toBeUndefined();

    const withProfile = await issueToken("openid profile");
    const profileClaims = decodeIdToken(withProfile.id_token).claims;
    expect(profileClaims.name).toBe("admin");
    expect(profileClaims.locale).toBe("en-US");
    expect(profileClaims.email).toBeUndefined();
  });

  it("accepts client credentials with a case-insensitive Basic scheme", async () => {
    const code = await requestCode();

    const res = await setup.app.request(`${base}/api/openid.connect.token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: basicAuthorization(clientId, clientSecret, "basic"),
      },
      body: new URLSearchParams({ code, redirect_uri: redirectUri, code_verifier: codeVerifier }).toString(),
    });

    expect(await res.json()).toMatchObject({ ok: true, id_token: expect.any(String) });
  });

  it("accepts exactly one client authentication method", async () => {
    const code = await requestCode();

    const res = await setup.app.request(`${base}/api/openid.connect.token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: basicAuthorization(clientId, clientSecret),
      },
      body: new URLSearchParams({
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
        client_secret: clientSecret,
      }).toString(),
    });

    expect(await res.json()).toEqual({ ok: false, error: "invalid_request" });
  });

  it("redeems a code once", async () => {
    const code = await requestCode();

    expect(((await (await exchange({ code })).json()) as { ok: boolean }).ok).toBe(true);
    expect(await (await exchange({ code })).json()).toEqual({ ok: false, error: "invalid_code" });
  });

  it("requires a matching PKCE code_verifier", async () => {
    const code = await requestCode();

    const wrong = await exchange({ code, code_verifier: "emulate-sign-in-with-slack-wrong-verifier-01234567" });
    expect(await wrong.json()).toEqual({ ok: false, error: "invalid_grant" });

    const short = await exchange({ code, code_verifier: "too-short" });
    expect(await short.json()).toEqual({ ok: false, error: "invalid_grant" });

    const missing = await exchange({ code, code_verifier: "" });
    expect(await missing.json()).toEqual({ ok: false, error: "invalid_grant" });

    // A failed PKCE check leaves the code redeemable with the right verifier.
    expect(((await (await exchange({ code })).json()) as { ok: boolean }).ok).toBe(true);
  });

  it("keeps the code redeemable when a binding check fails", async () => {
    const code = await requestCode();

    const wrongRedirect = await exchange({ code, redirect_uri: "http://localhost:3000/other" });
    expect(await wrongRedirect.json()).toEqual({ ok: false, error: "bad_redirect_uri" });

    const wrongClient = await exchange({ code, client_id: "not-registered" });
    expect(await wrongClient.json()).toEqual({ ok: false, error: "invalid_client_id" });

    expect(((await (await exchange({ code })).json()) as { ok: boolean }).ok).toBe(true);
  });

  it("rejects an unknown code, client, secret, and redirect_uri", async () => {
    const unknownCode = await exchange({ code: "nope" });
    expect(await unknownCode.json()).toEqual({ ok: false, error: "invalid_code" });

    const unknownClient = await exchange({ code: await requestCode(), client_id: "not-registered" });
    expect(await unknownClient.json()).toEqual({ ok: false, error: "invalid_client_id" });

    const badSecret = await exchange({ code: await requestCode(), client_secret: "wrong" });
    expect(await badSecret.json()).toEqual({ ok: false, error: "bad_client_secret" });

    const noRedirect = await exchange({ code: await requestCode(), redirect_uri: "" });
    expect(await noRedirect.json()).toEqual({ ok: false, error: "bad_redirect_uri" });
  });

  it("answers an unsupported grant type", async () => {
    const refresh = await exchange({ code: "nope", grant_type: "refresh_token" });
    expect(await refresh.json()).toEqual({ ok: false, error: "invalid_refresh_token" });

    const password = await exchange({ code: "nope", grant_type: "password" });
    expect(await password.json()).toEqual({ ok: false, error: "unsupported_grant_type" });
  });

  it("does not answer the token exchange on GET", async () => {
    const res = await setup.app.request(
      `${base}/api/openid.connect.token?client_id=${clientId}&code=abc&code_verifier=${codeVerifier}`,
    );

    expect(res.status).toBe(404);
  });

  it("returns the signed-in identity from openid.connect.userInfo", async () => {
    const { access_token } = await issueToken();

    const res = await setup.app.request(`${base}/api/openid.connect.userInfo`, {
      method: "POST",
      headers: { Authorization: `Bearer ${access_token}` },
    });
    const body = (await res.json()) as Record<string, unknown>;

    expect(body).toMatchObject({
      ok: true,
      sub: userId,
      "https://slack.com/user_id": userId,
      "https://slack.com/team_id": "T000000001",
      email: "admin@emulate.dev",
      email_verified: true,
      name: "admin",
      given_name: "",
      family_name: "",
      locale: "en-US",
      picture: "",
      "https://slack.com/team_name": "Emulate",
      "https://slack.com/team_domain": "emulate",
      "https://slack.com/user_image_24": "",
      "https://slack.com/user_image_512": "",
      "https://slack.com/team_image_230": "",
      "https://slack.com/team_image_default": true,
    });
    expect(typeof body.date_email_verified).toBe("number");
  });

  it("filters the userInfo claims by the granted scopes without strict mode", async () => {
    const { access_token } = await issueToken("openid");

    const res = await setup.app.request(`${base}/api/openid.connect.userInfo`, {
      headers: { Authorization: `Bearer ${access_token}` },
    });
    const body = (await res.json()) as Record<string, unknown>;

    expect(body).toMatchObject({ ok: true, sub: userId, "https://slack.com/team_id": "T000000001" });
    expect(body.email).toBeUndefined();
    expect(body.name).toBeUndefined();
    expect(body["https://slack.com/user_image_48"]).toBeUndefined();
    expect(body["https://slack.com/team_name"]).toBe("Emulate");
  });

  it("answers userInfo on GET and with a token argument", async () => {
    const { access_token } = await issueToken();

    const get = await setup.app.request(`${base}/api/openid.connect.userInfo`, {
      headers: { Authorization: `Bearer ${access_token}` },
    });
    expect(await get.json()).toMatchObject({ ok: true, sub: userId });

    const withArgument = await setup.app.request(`${base}/api/openid.connect.userInfo`, form({ token: access_token }));
    expect(await withArgument.json()).toMatchObject({ ok: true, sub: userId });
  });

  it("requires a user token this emulator issued", async () => {
    const anonymous = await setup.app.request(`${base}/api/openid.connect.userInfo`, form({}));
    expect(await anonymous.json()).toEqual({ ok: false, error: "not_authed" });

    const withFallback = createSlackTestApp(base, {
      fallbackUser: { login: userId, id: 1, scopes: ["openid", "email", "profile"] },
    });
    const fallback = await withFallback.app.request(`${base}/api/openid.connect.userInfo`, {
      headers: { Authorization: "Bearer xoxp-never-issued" },
    });
    expect(await fallback.json()).toEqual({ ok: false, error: "invalid_auth" });

    const ss = getSlackStore(setup.store);
    ss.tokens.insert({
      token: "xoxb-sign-in-bot",
      token_type: "bot",
      team_id: "T000000001",
      user_id: userId,
      scopes: ["openid", "email", "profile"],
    });
    const bot = await setup.app.request(`${base}/api/openid.connect.userInfo`, {
      headers: { Authorization: "Bearer xoxb-sign-in-bot" },
    });
    expect(await bot.json()).toEqual({ ok: false, error: "not_allowed_token_type" });

    ss.tokens.insert({
      token: "xoxp-seeded-development-token",
      token_type: "test",
      team_id: "T000000001",
      user_id: userId,
      scopes: ["openid", "email", "profile"],
    });
    const development = await setup.app.request(`${base}/api/openid.connect.userInfo`, {
      headers: { Authorization: "Bearer xoxp-seeded-development-token" },
    });
    expect(await development.json()).toEqual({ ok: false, error: "not_allowed_token_type" });
  });

  it("requires the openid scope on the user token", async () => {
    const ss = getSlackStore(setup.store);
    ss.tokens.insert({
      token: "xoxp-email-only",
      token_type: "user",
      team_id: "T000000001",
      user_id: userId,
      scopes: ["email"],
    });

    const res = await setup.app.request(`${base}/api/openid.connect.userInfo`, {
      headers: { Authorization: "Bearer xoxp-email-only" },
    });

    expect(await res.json()).toEqual({
      ok: false,
      error: "missing_scope",
      needed: "openid",
      provided: "email",
    });
  });

  it("reads identity from a user token that also carries Slack API scopes", async () => {
    getSlackStore(setup.store).tokens.insert({
      token: "xoxp-openid-and-chat",
      token_type: "user",
      team_id: "T000000001",
      user_id: userId,
      scopes: ["openid", "chat:write", "email"],
    });

    const res = await setup.app.request(`${base}/api/openid.connect.userInfo`, {
      headers: { Authorization: "Bearer xoxp-openid-and-chat" },
    });
    const body = (await res.json()) as Record<string, unknown>;

    expect(body).toMatchObject({ ok: true, sub: userId, email: "admin@emulate.dev" });
    expect(body.name).toBeUndefined();
    expect(body["https://slack.com/user_image_48"]).toBeUndefined();
  });

  it("rejects the token after auth.revoke", async () => {
    const { access_token } = await issueToken();

    const revoke = await setup.app.request(`${base}/api/auth.revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${access_token}` },
    });
    expect(await revoke.json()).toEqual({ ok: true, revoked: true });

    const userInfo = await setup.app.request(`${base}/api/openid.connect.userInfo`, {
      headers: { Authorization: `Bearer ${access_token}` },
    });
    expect(await userInfo.json()).toEqual({ ok: false, error: "invalid_auth" });
  });

  it("keeps an omitted redirect_uri omitted from the rendered form through the exchange", async () => {
    const authorize = await setup.app.request(authorizeUrl({ redirect_uri: "" }));
    expect(authorize.status).toBe(200);

    const html = await authorize.text();
    const fields: Record<string, string> = {};
    for (const match of html.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)"\/>/g)) {
      fields[match[1]!] = match[2]!;
    }
    expect(fields.redirect_uri).toBe("");
    expect(fields.client_id).toBe(clientId);
    expect(fields.user_id).toBe(userId);

    const callback = await setup.app.request(`${base}/openid/connect/authorize/callback`, form(fields));
    expect(callback.status).toBe(302);
    expect(
      new URL(callback.headers.get("Location")!).origin + new URL(callback.headers.get("Location")!).pathname,
    ).toBe(redirectUri);
    const code = new URL(callback.headers.get("Location")!).searchParams.get("code")!;

    // The client omitted redirect_uri at authorize, so the exchange may omit it too.
    const res = await setup.app.request(
      `${base}/api/openid.connect.token`,
      form({ code, client_id: clientId, client_secret: clientSecret, code_verifier: codeVerifier }),
    );
    expect(await res.json()).toMatchObject({ ok: true, access_token: expect.stringMatching(/^xoxp-/) });
  });

  it("requires the original redirect_uri at the exchange when it was supplied", async () => {
    const code = await requestCode();

    const missing = await exchange({ code, redirect_uri: "" });
    expect(await missing.json()).toEqual({ ok: false, error: "bad_redirect_uri" });

    const resent = await exchange({ code });
    expect(await resent.json()).toMatchObject({ ok: true });
  });

  it("requires a redirect_uri when the app registers more than one", async () => {
    getSlackStore(setup.store).oauthApps.insert({
      app_id: "A000000002",
      client_id: "multi-redirect-client",
      client_secret: clientSecret,
      name: "Multi Redirect App",
      redirect_uris: ["http://localhost:3000/callback", "http://localhost:3000/other"],
    });

    const res = await setup.app.request(authorizeUrl({ client_id: "multi-redirect-client", redirect_uri: "" }));

    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Redirect URI missing");
  });

  it("refuses a seed config whose only redirect_uri is not a web URL", async () => {
    getSlackStore(setup.store).oauthApps.insert({
      app_id: "A000000004",
      client_id: "bad-default-client",
      client_secret: clientSecret,
      name: "Bad Default App",
      redirect_uris: ["localhost:3000/callback"],
    });

    const authorize = await setup.app.request(authorizeUrl({ client_id: "bad-default-client", redirect_uri: "" }));
    expect(authorize.status).toBe(400);
    expect(await authorize.text()).toContain("registered redirect_uri is not an absolute http or https URL");

    const callback = await setup.app.request(
      `${base}/openid/connect/authorize/callback`,
      form(
        callbackBody({
          client_id: "bad-default-client",
          redirect_uri: "",
          code_challenge: "",
          code_challenge_method: "",
        }),
      ),
    );
    expect(callback.status).toBe(400);
    expect(callback.headers.get("Location")).toBeNull();
    expect(await callback.text()).toContain("registered redirect_uri is not an absolute http or https URL");
    expect(getSlackStore(setup.store).tokens.all()).toEqual([]);
  });

  it("accepts a subpath below a registered redirect_uri", async () => {
    const deep = `${redirectUri}/deep/callback`;

    const authorize = await setup.app.request(authorizeUrl({ redirect_uri: deep }));
    expect(authorize.status).toBe(200);

    const callback = await setup.app.request(
      `${base}/openid/connect/authorize/callback`,
      form(callbackBody({ redirect_uri: deep })),
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toContain(deep);
  });

  it("requires a client_id even without a registered app and binds it at the exchange", async () => {
    const plain = createSlackTestApp();

    const noClient = await plain.app.request(
      `${base}/openid/connect/authorize/callback`,
      form(callbackBody({ client_id: "" })),
    );
    expect(noClient.status).toBe(400);
    expect(await noClient.text()).toContain("client_id");

    const noRedirect = await plain.app.request(
      `${base}/openid/connect/authorize/callback`,
      form(callbackBody({ client_id: "local-client", redirect_uri: "" })),
    );
    expect(noRedirect.status).toBe(400);
    expect(await noRedirect.text()).toContain("Redirect URI missing");

    const callback = await plain.app.request(
      `${base}/openid/connect/authorize/callback`,
      form(callbackBody({ client_id: "local-client" })),
    );
    expect(callback.status).toBe(302);
    const code = new URL(callback.headers.get("Location")!).searchParams.get("code")!;

    const otherClient = await plain.app.request(
      `${base}/api/openid.connect.token`,
      form({ code, client_id: "another-client", redirect_uri: redirectUri, code_verifier: codeVerifier }),
    );
    expect(await otherClient.json()).toEqual({ ok: false, error: "invalid_client_id" });

    const tokenRes = await plain.app.request(
      `${base}/api/openid.connect.token`,
      form({ code, client_id: "local-client", redirect_uri: redirectUri, code_verifier: codeVerifier }),
    );
    const body = (await tokenRes.json()) as { ok: boolean; id_token: string };
    expect(body.ok).toBe(true);
    expect(decodeIdToken(body.id_token).claims).toMatchObject({
      sub: userId,
      aud: "local-client",
      nonce: "abcd",
    });
  });

  it("ignores codes and credentials in the query string at the exchange", async () => {
    const code = await requestCode();

    const queryCode = await setup.app.request(
      `${base}/api/openid.connect.token?code=${code}&redirect_uri=${encodeURIComponent(redirectUri)}`,
      form({ client_id: clientId, client_secret: clientSecret, code_verifier: codeVerifier }),
    );
    expect(await queryCode.json()).toEqual({ ok: false, error: "invalid_code" });

    const queryClient = await setup.app.request(
      `${base}/api/openid.connect.token?client_id=${clientId}&client_secret=${clientSecret}`,
      form({ code, redirect_uri: redirectUri, code_verifier: codeVerifier }),
    );
    expect(await queryClient.json()).toEqual({ ok: false, error: "invalid_client_id" });
  });

  it("refuses a bot user at the callback", async () => {
    const botUser = getSlackStore(setup.store).users.insert({
      user_id: "U0000000BOT",
      team_id: "T000000001",
      name: "emailbot",
      real_name: "Email Bot",
      email: "bot@emulate.dev",
      is_admin: false,
      is_bot: true,
      deleted: false,
      profile: {
        display_name: "emailbot",
        real_name: "Email Bot",
        email: "bot@emulate.dev",
        image_48: "",
        image_192: "",
      },
    });

    const res = await setup.app.request(
      `${base}/openid/connect/authorize/callback`,
      form(callbackBody({ user_id: botUser.user_id })),
    );

    expect(res.status).toBe(400);
    expect(await res.text()).toContain("User not found");
  });

  it("still accepts HTTP Basic client credentials in strict mode", async () => {
    seedFromConfig(setup.store, base, { strict_scopes: true });
    const code = await requestCode();

    const res = await setup.app.request(`${base}/api/openid.connect.token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: basicAuthorization(clientId, clientSecret),
      },
      body: new URLSearchParams({ code, redirect_uri: redirectUri, code_verifier: codeVerifier }).toString(),
    });

    expect(await res.json()).toMatchObject({ ok: true, access_token: expect.stringMatching(/^xoxp-/) });
  });
});
