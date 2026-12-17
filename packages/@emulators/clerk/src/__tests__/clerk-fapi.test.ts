import { decodeJwt } from "jose";
import { Hono } from "@emulators/core";
import { beforeEach, describe, expect, it } from "vitest";
import { Store, WebhookDispatcher, authMiddleware, createServer, type TokenMap } from "@emulators/core";
import { clerkPlugin, getClerkStore, seedFromConfig } from "../index.js";

const base = "http://localhost:4200";

function createSeededApp() {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map();
  tokenMap.set("sk_test_emulate", { login: "admin", id: 1, scopes: [] });

  const app = new Hono();
  app.use("*", authMiddleware(tokenMap));
  clerkPlugin.register(app as any, store, webhooks, base, tokenMap);
  clerkPlugin.seed?.(store, base);
  seedFromConfig(store, base, {
    users: [
      { email_addresses: ["alice@example.com"], first_name: "Alice", last_name: "Smith", password: "alice123" },
      { email_addresses: ["bob@example.com"], first_name: "Bob", last_name: "Jones", password: "bob12345" },
      {
        email_addresses: ["mfa@example.com"],
        first_name: "Mfa",
        last_name: "User",
        password: "mfa12345",
        totp_enabled: true,
      },
    ],
    organizations: [
      {
        name: "Acme Corp",
        slug: "acme",
        members: [
          { email: "alice@example.com", role: "admin" },
          { email: "bob@example.com", role: "member" },
        ],
      },
    ],
  });
  return { app, store };
}

interface Browser {
  clientId: string;
  headers: Record<string, string>;
}

function setCookieValue(res: Response): string | undefined {
  return /__client=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];
}

async function openDevBrowser(app: Hono): Promise<Browser> {
  const res = await app.request(`${base}/v1/dev_browser`, { method: "POST" });
  const body = (await res.json()) as { id: string };
  const clientId = setCookieValue(res) ?? "";
  return { clientId, headers: { Cookie: `__client=${clientId}`, "Clerk-Db-Jwt": body.id } };
}

function send(
  app: Hono,
  browser: Browser,
  path: string,
  fields: Record<string, string>,
  kind: string,
): Promise<Response> {
  return app.request(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": kind, ...browser.headers },
    body: kind === "application/json" ? JSON.stringify(fields) : new URLSearchParams(fields).toString(),
  });
}

function get(app: Hono, browser: Browser, path: string): Promise<Response> {
  return app.request(`${base}${path}`, { headers: browser.headers });
}

function post(app: Hono, browser: Browser, path: string, fields: Record<string, string> = {}): Promise<Response> {
  return send(app, browser, path, fields, "application/x-www-form-urlencoded");
}

function postJson(app: Hono, browser: Browser, path: string, fields: Record<string, string> = {}): Promise<Response> {
  return send(app, browser, path, fields, "application/json");
}

function remove(app: Hono, browser: Browser, path: string): Promise<Response> {
  return app.request(`${base}${path}`, { method: "DELETE", headers: browser.headers });
}

function anonGet(app: Hono, path: string): Promise<Response> {
  return app.request(`${base}${path}`);
}

function withClientHeader(app: Hono, clientId: string, path: string): Promise<Response> {
  return app.request(`${base}${path}`, { headers: { Authorization: clientId } });
}

function withClientCookie(app: Hono, clientId: string, path: string): Promise<Response> {
  return app.request(`${base}${path}`, { headers: { Cookie: `__client=${clientId}` } });
}

type Envelope = { response: any; client: any };

async function readEnvelope(res: Response): Promise<Envelope> {
  return (await res.json()) as Envelope;
}

async function errorCode(res: Response): Promise<string> {
  const body = (await res.json()) as { errors: Array<{ code: string }> };
  return body.errors[0].code;
}

async function signInWithPassword(app: Hono, browser: Browser, email: string, password: string): Promise<Envelope> {
  return readEnvelope(await post(app, browser, "/v1/client/sign_ins", { identifier: email, password }));
}

async function readClient(app: Hono, browser: Browser): Promise<any> {
  return (await readEnvelope(await get(app, browser, "/v1/client"))).client;
}

function userByEmail(store: Store, email: string) {
  const cs = getClerkStore(store);
  const emailRecord = cs.emailAddresses.findOneBy("email_address", email);
  return emailRecord ? cs.users.findOneBy("clerk_id", emailRecord.user_id) : undefined;
}

function activeSessions(store: Store) {
  return getClerkStore(store)
    .sessions.all()
    .filter((session) => session.status === "active");
}

function insertUserWithEmail(store: Store, email: string): void {
  const cs = getClerkStore(store);
  const now = Math.floor(Date.now() / 1000);
  const user = cs.users.insert({
    clerk_id: "user_conflict",
    username: null,
    first_name: null,
    last_name: null,
    image_url: null,
    profile_image_url: null,
    external_id: null,
    primary_email_address_id: null,
    primary_phone_number_id: null,
    password_enabled: false,
    password_hash: null,
    totp_enabled: false,
    backup_code_enabled: false,
    two_factor_enabled: false,
    banned: false,
    locked: false,
    public_metadata: {},
    private_metadata: {},
    unsafe_metadata: {},
    last_active_at: null,
    last_sign_in_at: null,
    created_at_unix: now,
    updated_at_unix: now,
  });
  cs.emailAddresses.insert({
    email_id: "idn_conflict",
    email_address: email,
    user_id: user.clerk_id,
    verification_status: "verified",
    verification_strategy: "email_code",
    is_primary: true,
    reserved: false,
    created_at_unix: now,
    updated_at_unix: now,
  });
}

function authInit(fields: Record<string, string>): RequestInit {
  return {
    method: "POST",
    headers: { Authorization: "Bearer sk_test_emulate", "Content-Type": "application/json" },
    body: JSON.stringify(fields),
  };
}

async function backendSession(app: Hono, store: Store, email: string, clientId?: string): Promise<string> {
  const user = userByEmail(store, email)!;
  const body: Record<string, string> = { user_id: user.clerk_id };
  if (clientId !== undefined) body.client_id = clientId;
  const res = await app.request(`${base}/v1/sessions`, authInit(body));
  return ((await res.json()) as { id: string }).id;
}

describe("Clerk plugin - Frontend API", () => {
  let app: Hono;
  let store: Store;
  let browser: Browser;

  beforeEach(async () => {
    const setup = createSeededApp();
    app = setup.app;
    store = setup.store;
    browser = await openDevBrowser(app);
  });

  describe("environment", () => {
    it("advertises the auth methods the emulator implements", async () => {
      const res = await app.request(`${base}/v1/environment`);
      expect(res.status).toBe(200);

      const environment = (await res.json()) as Record<string, any>;
      expect(environment.object).toBeUndefined();
      expect(environment.auth_config.first_factors).toEqual(["password", "email_code"]);
      expect(environment.user_settings.attributes.email_address.first_factors).toEqual(["email_code"]);
      expect(environment.user_settings.attributes.authenticator_app.second_factors).toEqual(["totp"]);
      expect(environment.user_settings.sign_in.second_factor).toEqual({ required: false });
      expect(environment.user_settings.sign_up.progressive).toBe(false);
      expect(environment.organization_settings.enabled).toBe(true);
      expect(environment.organization_settings.force_organization_selection).toBeUndefined();
      expect(environment.organization_settings.organization_creation_defaults).toBeUndefined();
      expect(environment.api_keys_settings.enabled).toBe(false);
      expect(environment.protect_config).toEqual({ loaders: [] });
      expect(environment.maintenance_mode).toBe(false);
    });

    it("answers PATCH and POST with the same bare environment document", async () => {
      for (const method of ["PATCH", "POST"]) {
        const res = await app.request(`${base}/v1/environment`, { method });
        expect(res.status).toBe(200);
        const body = (await res.json()) as Record<string, any>;
        expect(body.response).toBeUndefined();
        expect(body.display_config.instance_environment_type).toBe("development");
      }
    });

    it("issues a distinct dev browser token and client for every browser", async () => {
      const first = await app.request(`${base}/v1/dev_browser`, { method: "POST" });
      const second = await app.request(`${base}/v1/dev_browser`, { method: "POST" });
      const firstToken = ((await first.json()) as { id: string }).id;
      const secondToken = ((await second.json()) as { id: string }).id;

      expect(firstToken).toMatch(/^db_/);
      expect(secondToken).toMatch(/^db_/);
      expect(firstToken).not.toBe(secondToken);
      expect(first.headers.get("clerk-db-jwt")).toBe(firstToken);

      const firstClientId = setCookieValue(first);
      expect(firstClientId).toMatch(/^client_/);
      expect(firstClientId).not.toBe(setCookieValue(second));

      const resolved = await readEnvelope(
        await app.request(`${base}/v1/client`, { headers: { "Clerk-Db-Jwt": firstToken } }),
      );
      expect(resolved.client.id).toBe(firstClientId);
      expect(resolved.client.sessions).toEqual([]);
    });

    it("forgets a dev browser token that belongs to no browser", async () => {
      const { client } = await readEnvelope(
        await app.request(`${base}/v1/client`, { headers: { "Clerk-Db-Jwt": "db_unknown" } }),
      );
      expect(client.id).not.toBe(browser.clientId);
      expect(client.sessions).toEqual([]);
      expect(client.sign_in).toBeNull();
    });
  });

  describe("client", () => {
    it("returns an empty anonymous client for a request with no client", async () => {
      const res = await anonGet(app, "/v1/client");
      expect(res.status).toBe(200);

      const { response, client } = await readEnvelope(res);
      for (const anonymous of [response, client]) {
        expect(anonymous.object).toBe("client");
        expect(anonymous.sessions).toEqual([]);
        expect(anonymous.sign_in).toBeNull();
        expect(anonymous.sign_up).toBeNull();
        expect(anonymous.last_active_session_id).toBeNull();
        expect(anonymous.last_authentication_strategy).toBeNull();
        expect(anonymous.captcha_bypass).toBe(true);
        expect(typeof anonymous.created_at).toBe("number");
      }
    });

    it("returns the client the dev browser minted", async () => {
      const client = await readClient(app, browser);
      expect(client.id).toBe(browser.clientId);
      expect(client.sessions).toEqual([]);
    });

    it("keeps backend-only private metadata off the Frontend API user", async () => {
      const alice = userByEmail(store, "alice@example.com")!;
      getClerkStore(store).users.update(alice.id, { private_metadata: { plan: "internal" } });

      const { client: afterSignIn } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      expect(afterSignIn.sessions[0].user.public_metadata).toEqual({});
      expect(afterSignIn.sessions[0].user).not.toHaveProperty("private_metadata");

      const listed = await readClient(app, browser);
      expect(listed.sessions[0].user).not.toHaveProperty("private_metadata");

      const { response, client: whileSigningIn } = await readEnvelope(
        await post(app, browser, "/v1/client/sign_ins", { identifier: "alice@example.com" }),
      );
      expect(response.user_data).not.toHaveProperty("private_metadata");
      expect(whileSigningIn.sessions[0].user).not.toHaveProperty("private_metadata");
    });

    it("lists the newest session first, even when both were created in the same second", async () => {
      await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const second = await signInWithPassword(app, browser, "bob@example.com", "bob12345");

      const client = await readClient(app, browser);
      expect(client.sessions).toHaveLength(2);
      expect(client.sessions[0].id).toBe(second.response.created_session_id);
      expect(client.last_active_session_id).toBe(second.response.created_session_id);
    });

    it("never lists or mutates sessions owned by another client", async () => {
      await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const foreign = await backendSession(app, store, "bob@example.com", "client_other");

      const client = await readClient(app, browser);
      expect(client.sessions).toHaveLength(1);
      expect(client.sessions[0].user.id).not.toBe(userByEmail(store, "bob@example.com")!.clerk_id);

      expect((await get(app, browser, `/v1/client/sessions/${foreign}`)).status).toBe(404);
      expect((await post(app, browser, `/v1/client/sessions/${foreign}/tokens`)).status).toBe(404);
      expect((await post(app, browser, `/v1/client/sessions/${foreign}/touch`)).status).toBe(404);
      expect((await post(app, browser, `/v1/client/sessions/${foreign}/end`)).status).toBe(404);
      expect((await remove(app, browser, `/v1/client/sessions/${foreign}`)).status).toBe(404);
      expect(getClerkStore(store).sessions.findOneBy("clerk_id", foreign)?.status).toBe("active");
    });

    it("ends only its own sessions on sign-out-all", async () => {
      await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const foreign = await backendSession(app, store, "bob@example.com", "client_other");

      const res = await remove(app, browser, "/v1/client/sessions");
      expect(res.status).toBe(200);
      expect(getClerkStore(store).sessions.findOneBy("clerk_id", foreign)?.status).toBe("active");
      expect(activeSessions(store)).toHaveLength(1);
    });

    it("keeps each browser's sessions to itself", async () => {
      const other = await openDevBrowser(app);
      const first = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const second = await signInWithPassword(app, other, "bob@example.com", "bob12345");

      const firstClient = await readClient(app, browser);
      expect(firstClient.sessions.map((session: any) => session.id)).toEqual([first.response.created_session_id]);
      const secondClient = await readClient(app, other);
      expect(secondClient.sessions.map((session: any) => session.id)).toEqual([second.response.created_session_id]);

      const firstSessionId = first.response.created_session_id as string;
      const secondSessionId = second.response.created_session_id as string;
      expect((await get(app, browser, `/v1/client/sessions/${secondSessionId}`)).status).toBe(404);
      expect((await post(app, browser, `/v1/client/sessions/${secondSessionId}/tokens`)).status).toBe(404);
      expect((await get(app, other, `/v1/client/sessions/${firstSessionId}`)).status).toBe(404);
      expect(
        (await get(app, other, `/v1/me/organization_memberships?_clerk_session_id=${firstSessionId}`)).status,
      ).toBe(404);
    });

    it("mints a client on the first write and keeps it through the cookie and the header", async () => {
      const created = await app.request(`${base}/v1/client`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(created.status).toBe(200);

      const clientId = setCookieValue(created);
      expect(clientId).toMatch(/^client_/);
      expect(created.headers.get("authorization")).toBe(clientId);
      expect((await readEnvelope(created)).client.id).toBe(clientId);

      const cookieBrowser: Browser = { clientId: clientId!, headers: { Cookie: `__client=${clientId}` } };
      const signedIn = await signInWithPassword(app, cookieBrowser, "alice@example.com", "alice123");
      expect(signedIn.response.status).toBe("complete");

      const viaCookie = await readClient(app, cookieBrowser);
      expect(viaCookie.id).toBe(clientId);
      expect(viaCookie.sessions).toHaveLength(1);
      expect(viaCookie.sessions[0].id).toBe(signedIn.response.created_session_id);

      const viaHeader = await readEnvelope(await withClientHeader(app, clientId!, "/v1/client"));
      expect(viaHeader.client.id).toBe(clientId);
      expect(viaHeader.client.sessions).toHaveLength(1);
    });

    it("never authenticates a guessed client id or the backend API default", async () => {
      await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const emulate = await backendSession(app, store, "bob@example.com");

      for (const clientId of ["client_emulate", "client_other", "client_guessed"]) {
        expect((await readEnvelope(await withClientHeader(app, clientId, "/v1/client"))).client.sessions).toEqual([]);
        expect((await readEnvelope(await withClientCookie(app, clientId, "/v1/client"))).client.sessions).toEqual([]);
        expect((await withClientCookie(app, clientId, `/v1/client/sessions/${emulate}`)).status).toBe(404);
      }

      expect((await readClient(app, browser)).sessions).toHaveLength(1);
    });

    it("keeps the anonymous client empty while another browser is signed in", async () => {
      const other = await openDevBrowser(app);
      const signedIn = await signInWithPassword(app, other, "alice@example.com", "alice123");

      const anonymous = await readEnvelope(await anonGet(app, "/v1/client"));
      expect(anonymous.response.sessions).toEqual([]);
      expect(anonymous.client.sessions).toEqual([]);
      expect(anonymous.client.id).not.toBe(other.clientId);
      expect(anonymous.client.last_active_session_id).toBeNull();

      expect((await anonGet(app, `/v1/client/sessions/${signedIn.response.created_session_id}`)).status).toBe(404);
    });

    it("keeps the anonymous client empty when the backend API created a session", async () => {
      const emulate = await backendSession(app, store, "bob@example.com");
      expect(getClerkStore(store).sessions.findOneBy("clerk_id", emulate)?.client_id).toBe("client_emulate");

      const anonymous = await readEnvelope(await anonGet(app, "/v1/client"));
      expect(anonymous.client.sessions).toEqual([]);
      expect(anonymous.response.sessions).toEqual([]);

      const asBackendDefault = await readEnvelope(await withClientCookie(app, "client_emulate", "/v1/client"));
      expect(asBackendDefault.client.sessions).toEqual([]);
      expect((await post(app, browser, `/v1/client/sessions/${emulate}/tokens`)).status).toBe(404);
    });
  });

  describe("cross-origin requests", () => {
    const origin = "http://localhost:3000";
    const serverBase = "http://localhost:4200";

    it("answers the preflight clerk-js sends before a credentialed call", async () => {
      const { app: serverApp } = createServer(clerkPlugin, { baseUrl: serverBase });

      const res = await serverApp.request(`${serverBase}/v1/dev_browser`, {
        method: "OPTIONS",
        headers: {
          Origin: origin,
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "clerk-db-jwt, content-type",
        },
      });

      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-origin")).toBe(origin);
      expect(res.headers.get("access-control-allow-credentials")).toBe("true");
      expect(res.headers.get("vary")).toBe("Origin");
      expect(res.headers.get("access-control-allow-methods")).toContain("POST");
      expect(res.headers.get("access-control-allow-headers")).toBe("clerk-db-jwt, content-type");
    });

    it("answers a credentialed dev browser call and client read with the calling origin", async () => {
      const { app: serverApp } = createServer(clerkPlugin, { baseUrl: serverBase });

      const created = await serverApp.request(`${serverBase}/v1/dev_browser`, {
        method: "POST",
        headers: { Origin: origin },
      });
      expect(created.status).toBe(200);
      expect(created.headers.get("access-control-allow-origin")).toBe(origin);
      expect(created.headers.get("access-control-allow-credentials")).toBe("true");
      expect(created.headers.get("vary")).toBe("Origin");
      expect(created.headers.get("access-control-expose-headers")).toBe("Clerk-Db-Jwt, Authorization");

      const clientId = setCookieValue(created)!;
      const read = await serverApp.request(`${serverBase}/v1/client`, {
        headers: { Origin: origin, Cookie: `__client=${clientId}` },
      });
      expect(read.status).toBe(200);
      expect(read.headers.get("access-control-allow-origin")).toBe(origin);
      expect(read.headers.get("access-control-allow-credentials")).toBe("true");
      expect(read.headers.get("vary")).toBe("Origin");
    });

    it("answers the same headers for an app the plugin registers itself", async () => {
      const read = await app.request(`${base}/v1/client`, { headers: { Origin: origin } });
      expect(read.status).toBe(200);
      expect(read.headers.get("access-control-allow-origin")).toBe(origin);
      expect(read.headers.get("access-control-allow-credentials")).toBe("true");
      expect(read.headers.get("vary")).toBe("Origin");

      const preflight = await app.request(`${base}/v1/client`, {
        method: "OPTIONS",
        headers: { Origin: origin, "Access-Control-Request-Headers": "authorization" },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
      expect(preflight.headers.get("access-control-allow-headers")).toBe("authorization");
    });

    it("falls back to a wildcard origin for a request that carries none", async () => {
      const { app: serverApp } = createServer(clerkPlugin, { baseUrl: serverBase });

      const res = await serverApp.request(`${serverBase}/v1/environment`);
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    });

    it("refuses arbitrary remote origins for credentialed CORS", async () => {
      const { app: serverApp } = createServer(clerkPlugin, { baseUrl: serverBase });

      const preflight = await serverApp.request(`${serverBase}/v1/client`, {
        method: "OPTIONS",
        headers: { Origin: "https://evil.example" },
      });
      expect(preflight.status).toBe(403);
      expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
      expect(preflight.headers.get("access-control-allow-credentials")).toBeNull();

      const res = await serverApp.request(`${serverBase}/v1/environment`, {
        headers: { Origin: "https://evil.example" },
      });
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    });
  });

  describe("sign in", () => {
    it("walks needs_first_factor to complete with a password", async () => {
      const created = await post(app, browser, "/v1/client/sign_ins", { identifier: "alice@example.com" });
      const { response: createdSignIn } = await readEnvelope(created);
      expect(createdSignIn.object).toBe("sign_in_attempt");
      expect(createdSignIn.status).toBe("needs_first_factor");
      expect(createdSignIn.abandon_at).toBeGreaterThan(Date.now());
      expect(createdSignIn.supported_first_factors.map((factor: any) => factor.strategy)).toEqual([
        "password",
        "email_code",
      ]);

      const attempted = await post(app, browser, `/v1/client/sign_ins/${createdSignIn.id}/attempt_first_factor`, {
        strategy: "password",
        password: "alice123",
      });
      const { response: completed, client } = await readEnvelope(attempted);
      expect(completed.status).toBe("complete");
      expect(completed.created_session_id).toMatch(/^sess_/);
      expect(completed.first_factor_verification).toMatchObject({ status: "verified", strategy: "password" });

      expect(client.id).toBe(browser.clientId);
      expect(client.last_active_session_id).toBe(completed.created_session_id);
      expect(client.last_authentication_strategy).toBe("password");
      expect(client.sessions).toHaveLength(1);
      expect(client.sessions[0].id).toBe(completed.created_session_id);
      expect(client.sessions[0].user.email_addresses[0].email_address).toBe("alice@example.com");
      expect(client.sessions[0].user.organization_memberships[0].organization.slug).toBe("acme");
      expect(client.sessions[0].last_active_token.jwt).toBeTruthy();
      expect(getClerkStore(store).sessions.findOneBy("clerk_id", completed.created_session_id)?.client_id).toBe(
        browser.clientId,
      );
    });

    it("completes in one request when the create call carries the password", async () => {
      const { response, client } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      expect(response.status).toBe("complete");
      expect(client.last_active_session_id).toBe(response.created_session_id);
    });

    it("rejects a wrong password and keeps the attempt at needs_first_factor", async () => {
      const created = await post(app, browser, "/v1/client/sign_ins", { identifier: "alice@example.com" });
      const { response: signIn } = await readEnvelope(created);

      const res = await post(app, browser, `/v1/client/sign_ins/${signIn.id}/attempt_first_factor`, {
        strategy: "password",
        password: "nope-nope",
      });
      expect(res.status).toBe(422);
      expect(await errorCode(res)).toBe("form_password_incorrect");

      const check = await get(app, browser, `/v1/client/sign_ins/${signIn.id}`);
      expect((await readEnvelope(check)).response.status).toBe("needs_first_factor");
    });

    it("rejects an unknown identifier", async () => {
      const res = await postJson(app, browser, "/v1/client/sign_ins", { identifier: "nobody@example.com" });
      expect(res.status).toBe(422);
      const body = (await res.json()) as { errors: Array<{ code: string; message: string }> };
      expect(body.errors[0].code).toBe("form_identifier_not_found");
      expect(body.errors[0].message).toBe("Couldn't find your account.");
    });

    it("signs in with an email code", async () => {
      const created = await post(app, browser, "/v1/client/sign_ins", { identifier: "alice@example.com" });
      const { response: signIn } = await readEnvelope(created);
      const emailFactor = signIn.supported_first_factors.find((factor: any) => factor.strategy === "email_code");
      expect(emailFactor.email_address_id).toMatch(/^idn_/);

      const prepared = await post(app, browser, `/v1/client/sign_ins/${signIn.id}/prepare_first_factor`, {
        strategy: "email_code",
        email_address_id: emailFactor.email_address_id,
      });
      const { response: preparedSignIn } = await readEnvelope(prepared);
      expect(preparedSignIn.first_factor_verification.status).toBe("unverified");
      expect(preparedSignIn.first_factor_verification.expire_at).toBeGreaterThan(Date.now());

      const attempted = await post(app, browser, `/v1/client/sign_ins/${signIn.id}/attempt_first_factor`, {
        strategy: "email_code",
        code: "424242",
      });
      const { response: completed } = await readEnvelope(attempted);
      expect(completed.status).toBe("complete");
      expect(completed.created_session_id).toMatch(/^sess_/);
    });

    it("prepares the email code when the create call asks for that strategy", async () => {
      const created = await post(app, browser, "/v1/client/sign_ins", {
        strategy: "email_code",
        identifier: "alice@example.com",
      });
      const { response: signIn } = await readEnvelope(created);
      expect(signIn.status).toBe("needs_first_factor");
      expect(signIn.first_factor_verification).toMatchObject({ status: "unverified", strategy: "email_code" });

      const attempted = await post(app, browser, `/v1/client/sign_ins/${signIn.id}/attempt_first_factor`, {
        strategy: "email_code",
        code: "424242",
      });
      const { response: completed, client } = await readEnvelope(attempted);
      expect(completed.status).toBe("complete");
      expect(completed.created_session_id).toMatch(/^sess_/);
      expect(client.last_authentication_strategy).toBe("email_code");
    });

    it("completes the email code sign in when the create call carries the code", async () => {
      const { response } = await readEnvelope(
        await post(app, browser, "/v1/client/sign_ins", {
          strategy: "email_code",
          identifier: "alice@example.com",
          code: "424242",
        }),
      );
      expect(response.status).toBe("complete");
      expect(response.created_session_id).toMatch(/^sess_/);
    });

    it("requires an identifier when the create call asks for an email code", async () => {
      const res = await post(app, browser, "/v1/client/sign_ins", { strategy: "email_code" });
      expect(res.status).toBe(422);
      const body = (await res.json()) as { errors: Array<{ code: string; message: string }> };
      expect(body.errors[0]).toMatchObject({ code: "form_param_missing", message: "identifier is required" });
    });

    it("refuses an email code that was never prepared", async () => {
      const created = await post(app, browser, "/v1/client/sign_ins", { identifier: "alice@example.com" });
      const { response: signIn } = await readEnvelope(created);

      const res = await post(app, browser, `/v1/client/sign_ins/${signIn.id}/attempt_first_factor`, {
        strategy: "email_code",
        code: "424242",
      });
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("verification_not_sent");
    });

    it("asks for a second factor when the user has TOTP enabled", async () => {
      const { response: signIn } = await signInWithPassword(app, browser, "mfa@example.com", "mfa12345");
      expect(signIn.status).toBe("needs_second_factor");
      expect(signIn.created_session_id).toBeNull();
      expect(signIn.supported_second_factors).toEqual([{ strategy: "totp" }]);

      const res = await post(app, browser, `/v1/client/sign_ins/${signIn.id}/attempt_second_factor`, {
        strategy: "totp",
        code: "424242",
      });
      const { response: completed } = await readEnvelope(res);
      expect(completed.status).toBe("complete");
      expect(completed.created_session_id).toMatch(/^sess_/);
      expect(completed.second_factor_verification).toMatchObject({ status: "verified", strategy: "totp" });
    });

    it("rejects a wrong TOTP code", async () => {
      const { response: signIn } = await signInWithPassword(app, browser, "mfa@example.com", "mfa12345");

      const res = await post(app, browser, `/v1/client/sign_ins/${signIn.id}/attempt_second_factor`, {
        strategy: "totp",
        code: "000000",
      });
      expect(res.status).toBe(422);
      expect(await errorCode(res)).toBe("form_code_incorrect");
    });

    it("rejects a second factor before the first factor is verified", async () => {
      const created = await post(app, browser, "/v1/client/sign_ins", { identifier: "alice@example.com" });
      const { response: signIn } = await readEnvelope(created);

      const res = await post(app, browser, `/v1/client/sign_ins/${signIn.id}/attempt_second_factor`, {
        strategy: "totp",
        code: "424242",
      });
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("client_state_invalid");
    });

    it("rejects a banned user", async () => {
      const user = userByEmail(store, "alice@example.com")!;
      getClerkStore(store).users.update(user.id, { banned: true });

      const res = await post(app, browser, "/v1/client/sign_ins", {
        identifier: "alice@example.com",
        password: "alice123",
      });
      expect(res.status).toBe(403);
      const body = (await res.json()) as { errors: Array<{ code: string; message: string }> };
      expect(body.errors[0]).toMatchObject({ code: "user_banned", message: "Your account has been banned." });
    });

    it("rejects a locked user", async () => {
      const user = userByEmail(store, "alice@example.com")!;
      getClerkStore(store).users.update(user.id, { locked: true });

      const res = await post(app, browser, "/v1/client/sign_ins", {
        identifier: "alice@example.com",
        password: "alice123",
      });
      expect(res.status).toBe(403);
      const body = (await res.json()) as { errors: Array<{ code: string; message: string }> };
      expect(body.errors[0]).toMatchObject({ code: "user_locked", message: "Your account is locked." });
    });

    it("refuses an email code that has expired", async () => {
      const created = await post(app, browser, "/v1/client/sign_ins", { identifier: "alice@example.com" });
      const { response: signIn } = await readEnvelope(created);
      await post(app, browser, `/v1/client/sign_ins/${signIn.id}/prepare_first_factor`, { strategy: "email_code" });

      const attempts = store.getData<Map<string, Record<string, any>>>("clerk.fapi.signIns")!;
      const stored = attempts.get(signIn.id)!;
      attempts.set(signIn.id, {
        ...stored,
        firstFactorVerification: { ...stored.firstFactorVerification, expireAt: Date.now() - 1000 },
      });

      const res = await post(app, browser, `/v1/client/sign_ins/${signIn.id}/attempt_first_factor`, {
        strategy: "email_code",
        code: "424242",
      });
      expect(res.status).toBe(422);
      expect(await errorCode(res)).toBe("verification_expired");
    });

    it("counts a wrong email code as a verification attempt", async () => {
      const created = await post(app, browser, "/v1/client/sign_ins", { identifier: "alice@example.com" });
      const { response: signIn } = await readEnvelope(created);
      await post(app, browser, `/v1/client/sign_ins/${signIn.id}/prepare_first_factor`, { strategy: "email_code" });

      const res = await post(app, browser, `/v1/client/sign_ins/${signIn.id}/attempt_first_factor`, {
        strategy: "email_code",
        code: "111111",
      });
      expect(res.status).toBe(422);

      const check = await readEnvelope(await get(app, browser, `/v1/client/sign_ins/${signIn.id}`));
      expect(check.response.first_factor_verification).toMatchObject({ status: "unverified", attempts: 1 });
    });

    it("rejects a banned user between the two factors", async () => {
      const { response: signIn } = await signInWithPassword(app, browser, "mfa@example.com", "mfa12345");
      const user = userByEmail(store, "mfa@example.com")!;
      getClerkStore(store).users.update(user.id, { banned: true });

      const res = await post(app, browser, `/v1/client/sign_ins/${signIn.id}/attempt_second_factor`, {
        strategy: "totp",
        code: "424242",
      });
      expect(res.status).toBe(403);
      expect(await errorCode(res)).toBe("user_banned");
    });

    it("rejects a second factor when the user was deleted after the first", async () => {
      const { response: signIn } = await signInWithPassword(app, browser, "mfa@example.com", "mfa12345");
      const user = userByEmail(store, "mfa@example.com")!;
      getClerkStore(store).users.delete(user.id);

      const res = await post(app, browser, `/v1/client/sign_ins/${signIn.id}/attempt_second_factor`, {
        strategy: "totp",
        code: "424242",
      });
      expect(res.status).toBe(422);
      expect(await errorCode(res)).toBe("form_identifier_not_found");
    });

    it("rejects a strategy the Frontend API does not support", async () => {
      const res = await post(app, browser, "/v1/client/sign_ins", {
        identifier: "alice@example.com",
        strategy: "oauth_google",
      });
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("strategy_for_user_invalid");
      expect(getClerkStore(store).sessions.all()).toHaveLength(0);
    });

    it("rejects a password strategy without the credentials it needs", async () => {
      const withoutPassword = await post(app, browser, "/v1/client/sign_ins", {
        identifier: "alice@example.com",
        strategy: "password",
      });
      expect(withoutPassword.status).toBe(422);
      expect(await errorCode(withoutPassword)).toBe("form_param_missing");

      const withoutIdentifier = await post(app, browser, "/v1/client/sign_ins", {
        password: "alice123",
        strategy: "password",
      });
      expect(withoutIdentifier.status).toBe(422);
      expect(await errorCode(withoutIdentifier)).toBe("form_param_missing");
    });

    it("leaves the attempt pending when the email code strategy carries a password", async () => {
      const res = await post(app, browser, "/v1/client/sign_ins", {
        identifier: "alice@example.com",
        password: "alice123",
        strategy: "email_code",
      });
      expect(res.status).toBe(200);
      expect((await readEnvelope(res)).response.status).toBe("needs_first_factor");
      expect(getClerkStore(store).sessions.all()).toHaveLength(0);
    });

    it("reports user_data as null until a user is identified", async () => {
      const res = await post(app, browser, "/v1/client/sign_ins");
      const { response: signIn } = await readEnvelope(res);
      expect(signIn.status).toBe("needs_identifier");
      expect(signIn.user_data).toBeNull();
      expect(signIn.supported_first_factors).toEqual([]);
    });

    it("omits verified_at_client from password and TOTP verifications", async () => {
      const password = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      expect(password.response.first_factor_verification).toEqual({
        status: "verified",
        strategy: "password",
        attempts: null,
        expire_at: null,
      });

      const mfa = await signInWithPassword(app, browser, "mfa@example.com", "mfa12345");
      const totp = await post(app, browser, `/v1/client/sign_ins/${mfa.response.id}/attempt_second_factor`, {
        strategy: "totp",
        code: "424242",
      });
      const { response: completed } = await readEnvelope(totp);
      expect(completed.second_factor_verification).not.toHaveProperty("verified_at_client");

      const created = await post(app, browser, "/v1/client/sign_ins", { identifier: "bob@example.com" });
      const { response: signIn } = await readEnvelope(created);
      const prepared = await post(app, browser, `/v1/client/sign_ins/${signIn.id}/prepare_first_factor`, {
        strategy: "email_code",
      });
      expect((await readEnvelope(prepared)).response.first_factor_verification).toHaveProperty(
        "verified_at_client",
        null,
      );
    });

    it("rejects an abandoned sign-in attempt", async () => {
      const created = await post(app, browser, "/v1/client/sign_ins", { identifier: "alice@example.com" });
      const { response: signIn } = await readEnvelope(created);

      const attempts = store.getData<Map<string, Record<string, any>>>("clerk.fapi.signIns")!;
      attempts.set(signIn.id, { ...attempts.get(signIn.id)!, abandonAt: Date.now() - 1000 });

      const res = await post(app, browser, `/v1/client/sign_ins/${signIn.id}/attempt_first_factor`, {
        strategy: "password",
        password: "alice123",
      });
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("client_state_invalid");
      expect((await get(app, browser, `/v1/client/sign_ins/${signIn.id}`)).status).toBe(400);
      expect((await readClient(app, browser)).sign_in).toBeNull();
      expect(getClerkStore(store).sessions.all()).toHaveLength(0);
    });

    it("hides a sign-in attempt from another browser", async () => {
      const other = await openDevBrowser(app);
      const created = await post(app, browser, "/v1/client/sign_ins", { identifier: "alice@example.com" });
      const { response: signIn } = await readEnvelope(created);

      expect((await get(app, other, `/v1/client/sign_ins/${signIn.id}`)).status).toBe(404);
      expect(
        (
          await post(app, other, `/v1/client/sign_ins/${signIn.id}/prepare_first_factor`, {
            strategy: "email_code",
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await post(app, other, `/v1/client/sign_ins/${signIn.id}/attempt_first_factor`, {
            strategy: "password",
            password: "alice123",
          })
        ).status,
      ).toBe(404);
      expect(getClerkStore(store).sessions.all()).toHaveLength(0);

      const owner = await readEnvelope(await get(app, browser, `/v1/client/sign_ins/${signIn.id}`));
      expect(owner.response.status).toBe("needs_first_factor");
      expect(owner.client.id).toBe(browser.clientId);
    });

    it("keeps snapshots stable when an attempt moves on", async () => {
      const created = await post(app, browser, "/v1/client/sign_ins", { identifier: "alice@example.com" });
      const { response: signIn } = await readEnvelope(created);
      const snapshot = store.snapshot();

      const attempted = await post(app, browser, `/v1/client/sign_ins/${signIn.id}/attempt_first_factor`, {
        strategy: "password",
        password: "alice123",
      });
      expect((await readEnvelope(attempted)).response.status).toBe("complete");

      store.restore(snapshot);
      const restored = await readEnvelope(await get(app, browser, `/v1/client/sign_ins/${signIn.id}`));
      expect(restored.response.status).toBe("needs_first_factor");
      expect(restored.response.created_session_id).toBeNull();
      expect(getClerkStore(store).sessions.all()).toHaveLength(0);
    });

    it("returns a fresh last_sign_in_at on the user a password sign-in creates a session for", async () => {
      const startedAt = Date.now();
      const { client } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const signedInUser = client.sessions[0].user;

      expect(signedInUser.last_sign_in_at).toBeGreaterThan(1_000_000_000_000);
      expect(signedInUser.last_sign_in_at % 1000).toBe(0);
      expect(signedInUser.last_sign_in_at).toBeLessThanOrEqual(Date.now());
      expect(signedInUser.last_sign_in_at).toBeGreaterThanOrEqual(startedAt - 1000);

      const stored = userByEmail(store, "alice@example.com")!;
      expect(stored.last_sign_in_at).toBe(signedInUser.last_sign_in_at / 1000);

      const listed = await readClient(app, browser);
      expect(listed.sessions[0].user.last_sign_in_at).toBe(signedInUser.last_sign_in_at);

      const backend = await app.request(`${base}/v1/users/${stored.clerk_id}`, {
        headers: { Authorization: "Bearer sk_test_emulate" },
      });
      expect(((await backend.json()) as { last_sign_in_at: number }).last_sign_in_at).toBe(stored.last_sign_in_at);
    });

    it("returns last_sign_in_at after an email code sign-in", async () => {
      const { client } = await readEnvelope(
        await post(app, browser, "/v1/client/sign_ins", {
          strategy: "email_code",
          identifier: "alice@example.com",
          code: "424242",
        }),
      );

      expect(client.sessions[0].user.last_sign_in_at).toBeGreaterThan(1_000_000_000_000);
      expect((await readClient(app, browser)).sessions[0].user.last_sign_in_at).toBe(
        client.sessions[0].user.last_sign_in_at,
      );
    });
  });

  describe("sign up", () => {
    it("creates the user and a session once the email is verified", async () => {
      const email = "new-signup@example.com";
      const created = await post(app, browser, "/v1/client/sign_ups", {
        email_address: email,
        password: "newpass123",
        first_name: "New",
        last_name: "Person",
      });
      const { response: signUp } = await readEnvelope(created);
      expect(signUp.object).toBe("sign_up_attempt");
      expect(signUp.status).toBe("missing_requirements");
      expect(signUp.unverified_fields).toEqual(["email_address"]);
      expect(signUp.password_enabled).toBe(true);
      expect(signUp.has_password).toBeUndefined();
      expect(signUp.custom_action).toBe(false);
      expect(signUp.external_id).toBeNull();
      expect(signUp.abandon_at).toBeGreaterThan(Date.now());

      await post(app, browser, `/v1/client/sign_ups/${signUp.id}/prepare_verification`, { strategy: "email_code" });

      const attempted = await post(app, browser, `/v1/client/sign_ups/${signUp.id}/attempt_verification`, {
        strategy: "email_code",
        code: "424242",
      });
      const { response: completed, client } = await readEnvelope(attempted);
      expect(completed.status).toBe("complete");
      expect(completed.created_session_id).toMatch(/^sess_/);
      expect(completed.created_user_id).toMatch(/^user_/);
      expect(completed.unverified_fields).toEqual([]);
      expect(client.last_active_session_id).toBe(completed.created_session_id);
      expect(getClerkStore(store).sessions.findOneBy("clerk_id", completed.created_session_id)?.client_id).toBe(
        browser.clientId,
      );

      const cs = getClerkStore(store);
      const emailRecord = cs.emailAddresses.findOneBy("email_address", email);
      expect(emailRecord?.verification_status).toBe("verified");

      const user = cs.users.findOneBy("clerk_id", completed.created_user_id);
      expect(user?.first_name).toBe("New");
      expect(user?.password_hash).toBe("newpass123");

      const signup = await get(app, browser, `/v1/client/sign_ups/${signUp.id}`);
      expect((await readEnvelope(signup)).response.created_user_id).toBe(completed.created_user_id);
    });

    it("advertises the next action and supported strategies while unverified", async () => {
      const created = await post(app, browser, "/v1/client/sign_ups", {
        email_address: "schema@example.com",
        password: "newpass123",
      });
      const { response: signUp } = await readEnvelope(created);
      expect(signUp.verifications.email_address).toBeNull();

      const prepared = await post(app, browser, `/v1/client/sign_ups/${signUp.id}/prepare_verification`, {
        strategy: "email_code",
      });
      const verification = (await readEnvelope(prepared)).response.verifications.email_address;
      expect(verification).toMatchObject({
        status: "unverified",
        strategy: "email_code",
        attempts: 0,
        next_action: "",
        supported_strategies: ["email_code"],
      });
      expect(verification.expire_at).toBeGreaterThan(Date.now());
    });

    it("rejects a duplicate email", async () => {
      const res = await post(app, browser, "/v1/client/sign_ups", {
        email_address: "alice@example.com",
        password: "whatever123",
      });
      expect(res.status).toBe(422);
      expect(await errorCode(res)).toBe("form_identifier_exists");
    });

    it("rejects a short password", async () => {
      const res = await post(app, browser, "/v1/client/sign_ups", {
        email_address: "short@example.com",
        password: "short",
      });
      expect(res.status).toBe(422);
      expect(await errorCode(res)).toBe("form_password_length_too_short");
    });

    it("rejects a wrong verification code and leaves the attempt unverified", async () => {
      const created = await post(app, browser, "/v1/client/sign_ups", {
        email_address: "bad-code@example.com",
        password: "newpass123",
      });
      const { response: signUp } = await readEnvelope(created);
      await post(app, browser, `/v1/client/sign_ups/${signUp.id}/prepare_verification`, { strategy: "email_code" });

      const res = await post(app, browser, `/v1/client/sign_ups/${signUp.id}/attempt_verification`, {
        strategy: "email_code",
        code: "111111",
      });
      expect(res.status).toBe(422);
      expect(await errorCode(res)).toBe("form_code_incorrect");

      const checked = await readEnvelope(await get(app, browser, `/v1/client/sign_ups/${signUp.id}`));
      expect(checked.response.status).toBe("missing_requirements");
      expect(checked.response.verifications.email_address).toMatchObject({ status: "unverified", attempts: 1 });
      expect(getClerkStore(store).emailAddresses.findOneBy("email_address", "bad-code@example.com")).toBeUndefined();
    });

    it("refuses a sign-up email code that has expired", async () => {
      const email = "expired-code@example.com";
      const created = await post(app, browser, "/v1/client/sign_ups", {
        email_address: email,
        password: "newpass123",
      });
      const { response: signUp } = await readEnvelope(created);
      await post(app, browser, `/v1/client/sign_ups/${signUp.id}/prepare_verification`, { strategy: "email_code" });

      const attempts = store.getData<Map<string, Record<string, any>>>("clerk.fapi.signUps")!;
      const stored = attempts.get(signUp.id)!;
      attempts.set(signUp.id, {
        ...stored,
        emailVerification: { ...stored.emailVerification, expireAt: Date.now() - 1000 },
      });

      const res = await post(app, browser, `/v1/client/sign_ups/${signUp.id}/attempt_verification`, { code: "424242" });
      expect(res.status).toBe(422);
      expect(await errorCode(res)).toBe("verification_expired");
      expect(getClerkStore(store).emailAddresses.findOneBy("email_address", email)).toBeUndefined();
    });

    it("rejects a sign-up whose email was taken before verification finished", async () => {
      const email = "race@example.com";
      const created = await post(app, browser, "/v1/client/sign_ups", {
        email_address: email,
        password: "newpass123",
      });
      const { response: signUp } = await readEnvelope(created);
      await post(app, browser, `/v1/client/sign_ups/${signUp.id}/prepare_verification`, { strategy: "email_code" });
      insertUserWithEmail(store, email);

      const res = await post(app, browser, `/v1/client/sign_ups/${signUp.id}/attempt_verification`, { code: "424242" });
      expect(res.status).toBe(422);
      expect(await errorCode(res)).toBe("form_identifier_exists");
      expect(getClerkStore(store).sessions.all()).toHaveLength(0);
      expect(getClerkStore(store).emailAddresses.findBy("email_address", email)).toHaveLength(1);
    });

    it("rejects an attempt_verification that names another strategy", async () => {
      const created = await post(app, browser, "/v1/client/sign_ups", {
        email_address: "strategy@example.com",
        password: "newpass123",
      });
      const { response: signUp } = await readEnvelope(created);

      const res = await post(app, browser, `/v1/client/sign_ups/${signUp.id}/attempt_verification`, {
        strategy: "password",
        code: "424242",
      });
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("strategy_for_user_invalid");
    });

    it("rejects an abandoned sign-up attempt", async () => {
      const email = "abandoned@example.com";
      const created = await post(app, browser, "/v1/client/sign_ups", { email_address: email, password: "newpass123" });
      const { response: signUp } = await readEnvelope(created);

      const attempts = store.getData<Map<string, Record<string, any>>>("clerk.fapi.signUps")!;
      attempts.set(signUp.id, { ...attempts.get(signUp.id)!, abandonAt: Date.now() - 1000 });

      const res = await post(app, browser, `/v1/client/sign_ups/${signUp.id}/prepare_verification`, {
        strategy: "email_code",
      });
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("client_state_invalid");
      expect((await get(app, browser, `/v1/client/sign_ups/${signUp.id}`)).status).toBe(400);
      expect((await readClient(app, browser)).sign_up).toBeNull();
      expect(getClerkStore(store).emailAddresses.findOneBy("email_address", email)).toBeUndefined();
    });

    it("hides a sign-up attempt from another browser", async () => {
      const other = await openDevBrowser(app);
      const created = await post(app, browser, "/v1/client/sign_ups", {
        email_address: "private@example.com",
        password: "newpass123",
      });
      const { response: signUp } = await readEnvelope(created);

      expect((await get(app, other, `/v1/client/sign_ups/${signUp.id}`)).status).toBe(404);
      expect(
        (
          await post(app, other, `/v1/client/sign_ups/${signUp.id}/prepare_verification`, {
            strategy: "email_code",
          })
        ).status,
      ).toBe(404);
      expect(
        (await post(app, other, `/v1/client/sign_ups/${signUp.id}/attempt_verification`, { code: "424242" })).status,
      ).toBe(404);

      const owner = await readEnvelope(await get(app, browser, `/v1/client/sign_ups/${signUp.id}`));
      expect(owner.response.status).toBe("missing_requirements");
      expect((await readClient(app, other)).sign_up).toBeNull();
    });
  });

  describe("session tokens", () => {
    it("signs a token carrying the session id, status, and org claims", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const res = await post(app, browser, `/v1/client/sessions/${sessionId}/tokens`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { object: string; jwt: string };
      expect(body.object).toBe("token");
      const claims = decodeJwt(body.jwt);
      expect(claims.sub).toBeTruthy();
      expect(claims.sid).toBe(sessionId);
      expect(claims.sts).toBe("active");
      expect(claims.org_slug).toBe("acme");
      expect(claims.org_role).toBe("org:admin");
    });

    it("drops org claims when organization_id is sent empty", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const res = await post(app, browser, `/v1/client/sessions/${sessionId}/tokens`, { organization_id: "" });
      const body = (await res.json()) as { object: string; jwt: string };
      expect(body.object).toBe("token");
      expect(decodeJwt(body.jwt).org_id).toBeUndefined();
    });

    it("remembers the organization selected on a token request", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const personal = await post(app, browser, `/v1/client/sessions/${sessionId}/tokens`, { organization_id: "" });
      expect(decodeJwt(((await personal.json()) as { jwt: string }).jwt).org_id).toBeUndefined();
      const afterPersonal = await post(app, browser, `/v1/client/sessions/${sessionId}/tokens`);
      expect(decodeJwt(((await afterPersonal.json()) as { jwt: string }).jwt).org_id).toBeUndefined();

      const organization = await post(app, browser, `/v1/client/sessions/${sessionId}/tokens`, {
        organization_id: "acme",
      });
      expect(decodeJwt(((await organization.json()) as { jwt: string }).jwt).org_slug).toBe("acme");
      const afterOrganization = await post(app, browser, `/v1/client/sessions/${sessionId}/tokens`);
      expect(decodeJwt(((await afterOrganization.json()) as { jwt: string }).jwt).org_slug).toBe("acme");
    });

    it("rejects an organization the user does not belong to", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const res = await post(app, browser, `/v1/client/sessions/${response.created_session_id}/tokens`, {
        organization_id: "org_missing",
      });
      expect(res.status).toBe(403);
    });

    it("uses the organization a touch activated when organization_id is omitted", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      await post(app, browser, `/v1/client/sessions/${sessionId}/touch`, { active_organization_id: "" });
      const personal = await post(app, browser, `/v1/client/sessions/${sessionId}/tokens`);
      expect(decodeJwt(((await personal.json()) as { jwt: string }).jwt).org_id).toBeUndefined();

      await post(app, browser, `/v1/client/sessions/${sessionId}/touch`, { active_organization_id: "acme" });
      const org = await post(app, browser, `/v1/client/sessions/${sessionId}/tokens`);
      expect(decodeJwt(((await org.json()) as { jwt: string }).jwt).org_slug).toBe("acme");
    });

    it("issues a token for a JWT template", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const res = await post(app, browser, `/v1/client/sessions/${response.created_session_id}/tokens/supabase`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { object: string; jwt: string };
      expect(body.object).toBe("token");
      expect(body.jwt.split(".")).toHaveLength(3);
    });

    it("signs a JWT template token from the organization the session selected", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      await post(app, browser, `/v1/client/sessions/${sessionId}/tokens`, { organization_id: "" });
      const personal = await post(app, browser, `/v1/client/sessions/${sessionId}/tokens/supabase`);
      expect(decodeJwt(((await personal.json()) as { jwt: string }).jwt).org_id).toBeUndefined();

      await post(app, browser, `/v1/client/sessions/${sessionId}/touch`, { active_organization_id: "acme" });
      const organization = await post(app, browser, `/v1/client/sessions/${sessionId}/tokens/supabase`);
      expect(decodeJwt(((await organization.json()) as { jwt: string }).jwt).org_slug).toBe("acme");
    });

    it("honours the organization_id a JWT template request carries", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const personal = await post(app, browser, `/v1/client/sessions/${sessionId}/tokens/supabase`, {
        organization_id: "",
      });
      expect(decodeJwt(((await personal.json()) as { jwt: string }).jwt).org_id).toBeUndefined();

      const afterPersonal = await post(app, browser, `/v1/client/sessions/${sessionId}/tokens`);
      expect(decodeJwt(((await afterPersonal.json()) as { jwt: string }).jwt).org_id).toBeUndefined();

      const organization = await post(app, browser, `/v1/client/sessions/${sessionId}/tokens/supabase`, {
        organization_id: "acme",
      });
      expect(decodeJwt(((await organization.json()) as { jwt: string }).jwt).org_slug).toBe("acme");
    });

    it("excludes an expired session from the client and refuses to mint its token", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const cs = getClerkStore(store);
      cs.sessions.update(cs.sessions.findOneBy("clerk_id", sessionId)!.id, {
        expire_at: Math.floor(Date.now() / 1000) - 10,
      });

      const client = await readClient(app, browser);
      expect(client.sessions).toEqual([]);
      expect(client.last_active_session_id).toBeNull();

      const tokens = await post(app, browser, `/v1/client/sessions/${sessionId}/tokens`);
      expect(tokens.status).toBe(403);
      expect(await errorCode(tokens)).toBe("resource_forbidden");

      const session = await readEnvelope(await get(app, browser, `/v1/client/sessions/${sessionId}`));
      expect(session.response.expire_at).toBeLessThan(Date.now());
      expect(session.response.last_active_token).toBeNull();
    });
  });

  describe("session lifecycle", () => {
    it("touches a session and reports it as the active one", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const res = await post(app, browser, `/v1/client/sessions/${sessionId}/touch`);
      expect(res.status).toBe(200);
      const { response: touched, client } = await readEnvelope(res);
      expect(touched.id).toBe(sessionId);
      expect(touched.last_active_at).toBeGreaterThan(0);
      expect(touched.last_active_organization_id).toMatch(/^org_/);
      expect(client.last_active_session_id).toBe(sessionId);
    });

    it("activates and clears the session organization on touch", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const cleared = await readEnvelope(
        await post(app, browser, `/v1/client/sessions/${sessionId}/touch`, { active_organization_id: "" }),
      );
      expect(cleared.response.last_active_organization_id).toBeNull();
      expect(cleared.client.sessions[0].last_active_organization_id).toBeNull();

      const activated = await readEnvelope(
        await post(app, browser, `/v1/client/sessions/${sessionId}/touch`, { active_organization_id: "acme" }),
      );
      expect(activated.response.last_active_organization_id).toMatch(/^org_/);
      expect(activated.client.last_active_session_id).toBe(sessionId);
      expect(activated.client.sessions[0].last_active_organization_id).toBe(
        activated.response.last_active_organization_id,
      );

      const unknown = await readEnvelope(
        await post(app, browser, `/v1/client/sessions/${sessionId}/touch`, { active_organization_id: "org_missing" }),
      );
      expect(unknown.response.last_active_organization_id).toBe(activated.response.last_active_organization_id);
    });

    it("returns a session the client owns", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const res = await get(app, browser, `/v1/client/sessions/${sessionId}`);
      expect(res.status).toBe(200);
      const { response: session } = await readEnvelope(res);
      expect(session.id).toBe(sessionId);
      expect(session.status).toBe("active");
      expect(session.last_active_token.jwt).toBeTruthy();
    });

    it("remembers the touched session even when a newer session exists", async () => {
      const first = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const second = await signInWithPassword(app, browser, "bob@example.com", "bob12345");
      const sessionId = first.response.created_session_id as string;

      const before = await readEnvelope(await get(app, browser, "/v1/client"));
      expect(before.client.last_active_session_id).toBe(second.response.created_session_id);

      await post(app, browser, `/v1/client/sessions/${sessionId}/touch`);

      const after = await readEnvelope(await get(app, browser, "/v1/client"));
      expect(after.client.last_active_session_id).toBe(sessionId);
    });

    it("omits last_active_token for a revoked session", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const revoked = await app.request(`${base}/v1/sessions/${sessionId}/revoke`, {
        method: "POST",
        headers: { Authorization: "Bearer sk_test_emulate" },
      });
      expect(revoked.status).toBe(200);

      const { response: session } = await readEnvelope(await get(app, browser, `/v1/client/sessions/${sessionId}`));
      expect(session.status).toBe("revoked");
      expect(session.last_active_token).toBeNull();
    });

    it("refuses to touch a session that is no longer active", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;
      await post(app, browser, `/v1/client/sessions/${sessionId}/end`);

      const res = await post(app, browser, `/v1/client/sessions/${sessionId}/touch`);
      expect(res.status).toBe(403);
      expect(await errorCode(res)).toBe("resource_forbidden");
    });

    it("ends a session", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const res = await post(app, browser, `/v1/client/sessions/${sessionId}/end`);
      const { response: ended, client } = await readEnvelope(res);
      expect(ended.status).toBe("ended");
      expect(ended.last_active_token).toBeNull();
      expect(client.sessions).toHaveLength(0);

      expect((await post(app, browser, `/v1/client/sessions/${sessionId}/tokens`)).status).toBe(403);
    });

    it("removes a session from the store", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const res = await post(app, browser, `/v1/client/sessions/${sessionId}/remove`);
      const { response: removed } = await readEnvelope(res);
      expect(removed.id).toBe(sessionId);
      expect(removed.last_active_token).toBeNull();
      expect(getClerkStore(store).sessions.findOneBy("clerk_id", sessionId)).toBeUndefined();
    });

    it("deletes a session with DELETE", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const res = await remove(app, browser, `/v1/client/sessions/${sessionId}`);
      expect(res.status).toBe(200);
      expect(getClerkStore(store).sessions.findOneBy("clerk_id", sessionId)).toBeUndefined();
    });

    it("ends every session when DELETE is tunnelled through POST", async () => {
      await signInWithPassword(app, browser, "alice@example.com", "alice123");
      await signInWithPassword(app, browser, "bob@example.com", "bob12345");
      expect(activeSessions(store)).toHaveLength(2);

      const res = await post(app, browser, "/v1/client/sessions", { _method: "DELETE" });
      expect(res.status).toBe(200);
      const { client } = await readEnvelope(res);
      expect(client.sessions).toHaveLength(0);
      expect(client.last_active_session_id).toBeNull();
      expect(activeSessions(store)).toHaveLength(0);
    });

    it("accepts the tunnelled method from the query string", async () => {
      await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const res = await post(app, browser, "/v1/client/sessions?_method=DELETE");
      expect(res.status).toBe(200);
      expect(activeSessions(store)).toHaveLength(0);
    });

    it("rejects a POST that is not tunnelled as DELETE", async () => {
      const res = await post(app, browser, "/v1/client/sessions");
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("client_state_invalid");
    });

    it("ends every session on DELETE /v1/client/sessions", async () => {
      await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const res = await remove(app, browser, "/v1/client/sessions");
      expect(res.status).toBe(200);
      expect(activeSessions(store)).toHaveLength(0);
    });

    it("leaves another browser signed in on sign-out-all", async () => {
      const other = await openDevBrowser(app);
      const first = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const second = await signInWithPassword(app, other, "bob@example.com", "bob12345");

      await remove(app, browser, "/v1/client/sessions");

      const cs = getClerkStore(store);
      expect(cs.sessions.findOneBy("clerk_id", first.response.created_session_id)?.status).toBe("ended");
      expect(cs.sessions.findOneBy("clerk_id", second.response.created_session_id)?.status).toBe("active");
      expect((await readClient(app, browser)).sessions).toEqual([]);
      expect((await readClient(app, other)).sessions).toHaveLength(1);
    });

    it("destroys the client when DELETE is tunnelled through POST", async () => {
      const other = await openDevBrowser(app);
      await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const kept = await signInWithPassword(app, other, "bob@example.com", "bob12345");

      const res = await post(app, browser, "/v1/client?_method=DELETE");
      expect(res.status).toBe(200);
      const { response, client } = await readEnvelope(res);
      expect(response).toBeNull();
      expect(client.id).toBe(browser.clientId);
      expect(client.sessions).toEqual([]);
      expect(client.last_active_session_id).toBeNull();

      const reloaded = await readClient(app, browser);
      expect(reloaded.sessions).toEqual([]);
      expect(reloaded.last_active_session_id).toBeNull();
      expect(activeSessions(store).map((session) => session.client_id)).toEqual([other.clientId]);
      expect((await readClient(app, other)).sessions.map((session: any) => session.id)).toEqual([
        kept.response.created_session_id,
      ]);
    });

    it("destroys the client when the request body carries _method=DELETE", async () => {
      await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const form = await post(app, browser, "/v1/client", { _method: "DELETE" });
      expect(form.status).toBe(200);
      expect(activeSessions(store)).toHaveLength(0);

      await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const json = await postJson(app, browser, "/v1/client", { _method: "DELETE" });
      expect(json.status).toBe(200);
      expect(activeSessions(store)).toHaveLength(0);
    });

    it("removes a session when DELETE is tunnelled through POST", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const res = await post(app, browser, `/v1/client/sessions/${sessionId}?_method=DELETE`);
      expect(res.status).toBe(200);
      expect(getClerkStore(store).sessions.findOneBy("clerk_id", sessionId)).toBeUndefined();
    });

    it("rejects a POST to a session that is not tunnelled as DELETE", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");

      const res = await post(app, browser, `/v1/client/sessions/${response.created_session_id}`);
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("client_state_invalid");
    });
  });

  describe("backend API session tokens", () => {
    it("keeps JWT template tokens free of organization claims", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;
      const headers = { Authorization: "Bearer sk_test_emulate" };

      const plain = await app.request(`${base}/v1/sessions/${sessionId}/tokens`, { method: "POST", headers });
      expect(plain.status).toBe(200);
      expect(decodeJwt(((await plain.json()) as { jwt: string }).jwt).org_slug).toBe("acme");

      const template = await app.request(`${base}/v1/sessions/${sessionId}/tokens/supabase`, {
        method: "POST",
        headers,
      });
      expect(template.status).toBe(200);
      expect(decodeJwt(((await template.json()) as { jwt: string }).jwt).org_id).toBeUndefined();
    });
  });

  describe("organization memberships", () => {
    it("lists the memberships of the session user", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const res = await get(app, browser, `/v1/me/organization_memberships?_clerk_session_id=${sessionId}`);
      expect(res.status).toBe(200);
      const { response: page } = await readEnvelope(res);
      expect(page.total_count).toBe(1);
      expect(page.data).toHaveLength(1);
      expect(page.data[0].object).toBe("organization_membership");
      expect(page.data[0].role).toBe("org:admin");
      expect(page.data[0].role_name).toBe("Admin");
      expect(page.data[0].organization.slug).toBe("acme");
      expect(page.data[0].created_at).toBeGreaterThan(1_000_000_000_000);
    });

    it("rejects a request without a client", async () => {
      const res = await anonGet(app, "/v1/me/organization_memberships?_clerk_session_id=sess_missing");
      expect(res.status).toBe(401);
      expect(await errorCode(res)).toBe("authentication_invalid");
    });

    it("rejects a client without a session", async () => {
      const res = await get(app, browser, "/v1/me/organization_memberships");
      expect(res.status).toBe(404);
      expect(await errorCode(res)).toBe("RESOURCE_NOT_FOUND");
    });

    it("rejects a session owned by another client", async () => {
      const other = await openDevBrowser(app);
      const signedIn = await signInWithPassword(app, other, "alice@example.com", "alice123");
      const sessionId = signedIn.response.created_session_id as string;

      const res = await get(app, browser, `/v1/me/organization_memberships?_clerk_session_id=${sessionId}`);
      expect(res.status).toBe(404);

      const foreign = await backendSession(app, store, "bob@example.com", "client_other");
      expect((await get(app, browser, `/v1/me/organization_memberships?_clerk_session_id=${foreign}`)).status).toBe(
        404,
      );
    });

    it("rejects an expired session", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;
      const cs = getClerkStore(store);
      cs.sessions.update(cs.sessions.findOneBy("clerk_id", sessionId)!.id, {
        expire_at: Math.floor(Date.now() / 1000) - 10,
      });

      const res = await get(app, browser, `/v1/me/organization_memberships?_clerk_session_id=${sessionId}`);
      expect(res.status).toBe(404);
    });
  });

  describe("pending attempts", () => {
    it("clears sign-ins and sign-ups when the store resets", async () => {
      const signIn = (
        await readEnvelope(await post(app, browser, "/v1/client/sign_ins", { identifier: "alice@example.com" }))
      ).response;
      const signUp = (
        await readEnvelope(
          await post(app, browser, "/v1/client/sign_ups", {
            email_address: "pending@example.com",
            password: "pending123",
          }),
        )
      ).response;

      const clientBefore = await readClient(app, browser);
      expect(clientBefore.sign_in.id).toBe(signIn.id);
      expect(clientBefore.sign_up.id).toBe(signUp.id);

      store.reset();

      expect(store.getData("clerk.fapi.signIns")).toBeUndefined();
      expect(store.getData("clerk.fapi.signUps")).toBeUndefined();
      expect(store.getData("clerk.fapi.devBrowsers")).toBeUndefined();
      expect(store.getData("clerk.fapi.clients")).toBeUndefined();

      const clientAfter = await readClient(app, browser);
      expect(clientAfter.sign_in).toBeNull();
      expect(clientAfter.sign_up).toBeNull();
      expect(clientAfter.sessions).toEqual([]);
      expect((await get(app, browser, `/v1/client/sign_ins/${signIn.id}`)).status).toBe(404);
      expect((await get(app, browser, `/v1/client/sign_ups/${signUp.id}`)).status).toBe(404);
    });

    it("clears the active session and its organization when the store resets", async () => {
      const { response } = await signInWithPassword(app, browser, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;
      await post(app, browser, `/v1/client/sessions/${sessionId}/touch`, { active_organization_id: "acme" });

      store.reset();

      const client = await readClient(app, browser);
      expect(client.sessions).toEqual([]);
      expect(client.last_active_session_id).toBeNull();
      expect(store.getData("clerk.fapi.clients.activeSessionId")).toBeUndefined();
      expect(store.getData("clerk.fapi.sessions.activeOrganization")).toBeUndefined();
    });

    it("replaces the previous attempt when a new sign-in starts", async () => {
      const first = await readEnvelope(
        await post(app, browser, "/v1/client/sign_ins", { identifier: "alice@example.com" }),
      );
      const second = await readEnvelope(
        await post(app, browser, "/v1/client/sign_ins", { identifier: "bob@example.com" }),
      );
      expect(second.response.id).not.toBe(first.response.id);
      expect((await get(app, browser, `/v1/client/sign_ins/${first.response.id}`)).status).toBe(404);

      const client = await readClient(app, browser);
      expect(client.sign_in.id).toBe(second.response.id);
    });

    it("forgets a sign-in whose identifier does not exist", async () => {
      const res = await post(app, browser, "/v1/client/sign_ins", { identifier: "ghost@example.com" });
      expect(res.status).toBe(422);

      const client = await readClient(app, browser);
      expect(client.sign_in).toBeNull();
    });

    it("keeps one pending attempt per browser", async () => {
      const other = await openDevBrowser(app);
      const first = await readEnvelope(
        await post(app, browser, "/v1/client/sign_ins", { identifier: "alice@example.com" }),
      );
      const second = await readEnvelope(
        await post(app, other, "/v1/client/sign_ins", { identifier: "bob@example.com" }),
      );

      expect((await readClient(app, browser)).sign_in.id).toBe(first.response.id);
      expect((await readClient(app, other)).sign_in.id).toBe(second.response.id);
    });

    it("authenticates dev-browser flows through the documented __dev_session query parameter", async () => {
      const dbRes = await app.request("/v1/dev_browser", { method: "POST" });
      expect(dbRes.status).toBe(200);
      const { id: token } = (await dbRes.json()) as { id: string };

      const startRes = await app.request(`/v1/client/sign_ins?__dev_session=${encodeURIComponent(token)}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ identifier: "alice@example.com" }).toString(),
      });
      expect(startRes.status).toBe(200);
      const started = await readEnvelope(startRes);
      const signInId = started.response.id as string;

      const attemptRes = await app.request(
        `/v1/client/sign_ins/${signInId}/attempt_first_factor?__dev_session=${encodeURIComponent(token)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ strategy: "password", password: "alice123" }).toString(),
        },
      );
      expect(attemptRes.status).toBe(200);
      expect((await readEnvelope(attemptRes)).response.status).toBe("complete");

      const clientRes = await app.request(`/v1/client?__dev_session=${encodeURIComponent(token)}`);
      expect(clientRes.status).toBe(200);
      const client = (await readEnvelope(clientRes)).response;
      expect(client.sessions).toHaveLength(1);
    });
  });
});
