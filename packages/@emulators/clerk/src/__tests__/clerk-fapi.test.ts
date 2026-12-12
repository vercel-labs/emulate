import { decodeJwt } from "jose";
import { Hono } from "@emulators/core";
import { beforeEach, describe, expect, it } from "vitest";
import { Store, WebhookDispatcher, authMiddleware, type TokenMap } from "@emulators/core";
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

function formInit(fields: Record<string, string>): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  };
}

function jsonInit(fields: Record<string, string>): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(fields),
  };
}

type Envelope = { response: any; client: any };

async function readEnvelope(res: Response): Promise<Envelope> {
  return (await res.json()) as Envelope;
}

async function signInWithPassword(app: Hono, email: string, password: string): Promise<Envelope> {
  const res = await app.request(`${base}/v1/client/sign_ins`, formInit({ identifier: email, password }));
  return readEnvelope(res);
}

describe("Clerk plugin - Frontend API", () => {
  let app: Hono;
  let store: Store;

  beforeEach(() => {
    const setup = createSeededApp();
    app = setup.app;
    store = setup.store;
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
      expect(environment.user_settings.sign_in.second_factor).toEqual({ required: false, enabled: true });
      expect(environment.organization_settings.enabled).toBe(true);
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

    it("issues a dev browser token", async () => {
      const res = await app.request(`${base}/v1/dev_browser`, { method: "POST" });
      expect(res.status).toBe(200);
      expect(res.headers.get("clerk-db-jwt")).toBeTruthy();
      expect(((await res.json()) as Record<string, unknown>).id).toBeTruthy();
    });
  });

  describe("client", () => {
    it("starts with no sessions and the schema fields clerk-js reads", async () => {
      const res = await app.request(`${base}/v1/client`);
      expect(res.status).toBe(200);

      const { response } = await readEnvelope(res);
      expect(response.object).toBe("client");
      expect(response.id).toBe("client_emulate");
      expect(response.sessions).toEqual([]);
      expect(response.sign_in).toBeNull();
      expect(response.sign_up).toBeNull();
      expect(response.last_active_session_id).toBeNull();
      expect(response.captcha_bypass).toBe(true);
      expect(typeof response.created_at).toBe("number");
    });

    it("lists the newest session first, even when both were created in the same second", async () => {
      await signInWithPassword(app, "alice@example.com", "alice123");
      const second = await signInWithPassword(app, "bob@example.com", "bob12345");

      const { client } = await readEnvelope(await app.request(`${base}/v1/client`));
      expect(client.sessions).toHaveLength(2);
      expect(client.sessions[0].id).toBe(second.response.created_session_id);
      expect(client.last_active_session_id).toBe(second.response.created_session_id);
    });
  });

  describe("sign in", () => {
    it("walks needs_first_factor to complete with a password", async () => {
      const created = await app.request(`${base}/v1/client/sign_ins`, formInit({ identifier: "alice@example.com" }));
      const { response: createdSignIn } = await readEnvelope(created);
      expect(createdSignIn.object).toBe("sign_in");
      expect(createdSignIn.status).toBe("needs_first_factor");
      expect(createdSignIn.supported_first_factors.map((factor: any) => factor.strategy)).toEqual([
        "password",
        "email_code",
      ]);

      const attempted = await app.request(
        `${base}/v1/client/sign_ins/${createdSignIn.id}/attempt_first_factor`,
        formInit({ strategy: "password", password: "alice123" }),
      );
      const { response: completed, client } = await readEnvelope(attempted);
      expect(completed.status).toBe("complete");
      expect(completed.created_session_id).toMatch(/^sess_/);
      expect(completed.first_factor_verification).toMatchObject({ status: "verified", strategy: "password" });

      expect(client.last_active_session_id).toBe(completed.created_session_id);
      expect(client.last_authentication_strategy).toBe("password");
      expect(client.sessions).toHaveLength(1);
      expect(client.sessions[0].id).toBe(completed.created_session_id);
      expect(client.sessions[0].user.email_addresses[0].email_address).toBe("alice@example.com");
      expect(client.sessions[0].user.organization_memberships[0].organization.slug).toBe("acme");
      expect(client.sessions[0].last_active_token.jwt).toBeTruthy();
    });

    it("completes in one request when the create call carries the password", async () => {
      const { response, client } = await signInWithPassword(app, "alice@example.com", "alice123");
      expect(response.status).toBe("complete");
      expect(client.last_active_session_id).toBe(response.created_session_id);
    });

    it("rejects a wrong password and keeps the attempt at needs_first_factor", async () => {
      const created = await app.request(`${base}/v1/client/sign_ins`, formInit({ identifier: "alice@example.com" }));
      const { response: signIn } = await readEnvelope(created);

      const res = await app.request(
        `${base}/v1/client/sign_ins/${signIn.id}/attempt_first_factor`,
        formInit({ strategy: "password", password: "nope-nope" }),
      );
      expect(res.status).toBe(422);
      const body = (await res.json()) as { errors: Array<{ code: string }> };
      expect(body.errors[0].code).toBe("form_password_incorrect");

      const check = await app.request(`${base}/v1/client/sign_ins/${signIn.id}`);
      expect((await readEnvelope(check)).response.status).toBe("needs_first_factor");
    });

    it("rejects an unknown identifier", async () => {
      const res = await app.request(`${base}/v1/client/sign_ins`, jsonInit({ identifier: "nobody@example.com" }));
      expect(res.status).toBe(422);
      const body = (await res.json()) as { errors: Array<{ code: string; message: string }> };
      expect(body.errors[0].code).toBe("form_identifier_not_found");
      expect(body.errors[0].message).toBe("Couldn't find your account.");
    });

    it("signs in with an email code", async () => {
      const created = await app.request(`${base}/v1/client/sign_ins`, formInit({ identifier: "alice@example.com" }));
      const { response: signIn } = await readEnvelope(created);
      const emailFactor = signIn.supported_first_factors.find((factor: any) => factor.strategy === "email_code");
      expect(emailFactor.email_address_id).toMatch(/^idn_/);

      const prepared = await app.request(
        `${base}/v1/client/sign_ins/${signIn.id}/prepare_first_factor`,
        formInit({ strategy: "email_code", email_address_id: emailFactor.email_address_id }),
      );
      const { response: preparedSignIn } = await readEnvelope(prepared);
      expect(preparedSignIn.first_factor_verification.status).toBe("unverified");
      expect(preparedSignIn.first_factor_verification.expire_at).toBeGreaterThan(Date.now());

      const attempted = await app.request(
        `${base}/v1/client/sign_ins/${signIn.id}/attempt_first_factor`,
        formInit({ strategy: "email_code", code: "424242" }),
      );
      const { response: completed } = await readEnvelope(attempted);
      expect(completed.status).toBe("complete");
      expect(completed.created_session_id).toMatch(/^sess_/);
    });

    it("refuses an email code that was never prepared", async () => {
      const created = await app.request(`${base}/v1/client/sign_ins`, formInit({ identifier: "alice@example.com" }));
      const { response: signIn } = await readEnvelope(created);

      const res = await app.request(
        `${base}/v1/client/sign_ins/${signIn.id}/attempt_first_factor`,
        formInit({ strategy: "email_code", code: "424242" }),
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { errors: Array<{ code: string }> };
      expect(body.errors[0].code).toBe("verification_not_sent");
    });

    it("asks for a second factor when the user has TOTP enabled", async () => {
      const { response: signIn } = await signInWithPassword(app, "mfa@example.com", "mfa12345");
      expect(signIn.status).toBe("needs_second_factor");
      expect(signIn.created_session_id).toBeNull();
      expect(signIn.supported_second_factors).toEqual([{ strategy: "totp" }]);

      const res = await app.request(
        `${base}/v1/client/sign_ins/${signIn.id}/attempt_second_factor`,
        formInit({ strategy: "totp", code: "424242" }),
      );
      const { response: completed } = await readEnvelope(res);
      expect(completed.status).toBe("complete");
      expect(completed.created_session_id).toMatch(/^sess_/);
      expect(completed.second_factor_verification).toMatchObject({ status: "verified", strategy: "totp" });
    });

    it("rejects a wrong TOTP code", async () => {
      const { response: signIn } = await signInWithPassword(app, "mfa@example.com", "mfa12345");

      const res = await app.request(
        `${base}/v1/client/sign_ins/${signIn.id}/attempt_second_factor`,
        formInit({ strategy: "totp", code: "000000" }),
      );
      expect(res.status).toBe(422);
      const body = (await res.json()) as { errors: Array<{ code: string }> };
      expect(body.errors[0].code).toBe("form_code_incorrect");
    });

    it("rejects a second factor before the first factor is verified", async () => {
      const created = await app.request(`${base}/v1/client/sign_ins`, formInit({ identifier: "alice@example.com" }));
      const { response: signIn } = await readEnvelope(created);

      const res = await app.request(
        `${base}/v1/client/sign_ins/${signIn.id}/attempt_second_factor`,
        formInit({ strategy: "totp", code: "424242" }),
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { errors: Array<{ code: string }> };
      expect(body.errors[0].code).toBe("client_state_invalid");
    });
  });

  describe("sign up", () => {
    it("creates the user and a session once the email is verified", async () => {
      const email = "new-signup@example.com";
      const created = await app.request(
        `${base}/v1/client/sign_ups`,
        formInit({
          email_address: email,
          password: "newpass123",
          first_name: "New",
          last_name: "Person",
        }),
      );
      const { response: signUp } = await readEnvelope(created);
      expect(signUp.object).toBe("sign_up");
      expect(signUp.status).toBe("missing_requirements");
      expect(signUp.unverified_fields).toEqual(["email_address"]);

      await app.request(
        `${base}/v1/client/sign_ups/${signUp.id}/prepare_verification`,
        formInit({ strategy: "email_code" }),
      );

      const attempted = await app.request(
        `${base}/v1/client/sign_ups/${signUp.id}/attempt_verification`,
        formInit({ strategy: "email_code", code: "424242" }),
      );
      const { response: completed, client } = await readEnvelope(attempted);
      expect(completed.status).toBe("complete");
      expect(completed.created_session_id).toMatch(/^sess_/);
      expect(completed.created_user_id).toMatch(/^user_/);
      expect(completed.unverified_fields).toEqual([]);
      expect(client.last_active_session_id).toBe(completed.created_session_id);

      const cs = getClerkStore(store);
      const emailRecord = cs.emailAddresses.findOneBy("email_address", email);
      expect(emailRecord?.verification_status).toBe("verified");

      const user = cs.users.findOneBy("clerk_id", completed.created_user_id);
      expect(user?.first_name).toBe("New");
      expect(user?.password_hash).toBe("newpass123");

      const signup = await app.request(`${base}/v1/client/sign_ups/${signUp.id}`);
      expect((await readEnvelope(signup)).response.created_user_id).toBe(completed.created_user_id);
    });

    it("rejects a duplicate email", async () => {
      const res = await app.request(
        `${base}/v1/client/sign_ups`,
        formInit({ email_address: "alice@example.com", password: "whatever123" }),
      );
      expect(res.status).toBe(422);
      const body = (await res.json()) as { errors: Array<{ code: string }> };
      expect(body.errors[0].code).toBe("form_identifier_exists");
    });

    it("rejects a short password", async () => {
      const res = await app.request(
        `${base}/v1/client/sign_ups`,
        formInit({ email_address: "short@example.com", password: "short" }),
      );
      expect(res.status).toBe(422);
      const body = (await res.json()) as { errors: Array<{ code: string }> };
      expect(body.errors[0].code).toBe("form_password_length_too_short");
    });

    it("rejects a wrong verification code and leaves the attempt unverified", async () => {
      const created = await app.request(
        `${base}/v1/client/sign_ups`,
        formInit({ email_address: "bad-code@example.com", password: "newpass123" }),
      );
      const { response: signUp } = await readEnvelope(created);
      await app.request(
        `${base}/v1/client/sign_ups/${signUp.id}/prepare_verification`,
        formInit({ strategy: "email_code" }),
      );

      const res = await app.request(
        `${base}/v1/client/sign_ups/${signUp.id}/attempt_verification`,
        formInit({ strategy: "email_code", code: "111111" }),
      );
      expect(res.status).toBe(422);
      const body = (await res.json()) as { errors: Array<{ code: string }> };
      expect(body.errors[0].code).toBe("form_code_incorrect");

      const check = await app.request(`${base}/v1/client/sign_ups/${signUp.id}`);
      expect((await readEnvelope(check)).response.status).toBe("missing_requirements");
      expect(getClerkStore(store).emailAddresses.findOneBy("email_address", "bad-code@example.com")).toBeUndefined();
    });
  });

  describe("session tokens", () => {
    it("signs a token carrying the session id, status, and org claims", async () => {
      const { response } = await signInWithPassword(app, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const res = await app.request(`${base}/v1/client/sessions/${sessionId}/tokens`, { method: "POST" });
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
      const { response } = await signInWithPassword(app, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const res = await app.request(
        `${base}/v1/client/sessions/${sessionId}/tokens`,
        formInit({ organization_id: "" }),
      );
      const body = (await res.json()) as { object: string; jwt: string };
      expect(body.object).toBe("token");
      const claims = decodeJwt(body.jwt);
      expect(claims.org_id).toBeUndefined();
    });

    it("rejects an organization the user does not belong to", async () => {
      const { response } = await signInWithPassword(app, "alice@example.com", "alice123");
      const res = await app.request(
        `${base}/v1/client/sessions/${response.created_session_id}/tokens`,
        formInit({ organization_id: "org_missing" }),
      );
      expect(res.status).toBe(403);
    });

    it("issues a token for a JWT template", async () => {
      const { response } = await signInWithPassword(app, "alice@example.com", "alice123");
      const res = await app.request(`${base}/v1/client/sessions/${response.created_session_id}/tokens/supabase`, {
        method: "POST",
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { object: string; jwt: string };
      expect(body.object).toBe("token");
      expect(body.jwt.split(".")).toHaveLength(3);
    });
  });

  describe("session lifecycle", () => {
    it("touches a session and reports it as the active one", async () => {
      const { response } = await signInWithPassword(app, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const res = await app.request(`${base}/v1/client/sessions/${sessionId}/touch`, { method: "POST" });
      expect(res.status).toBe(200);
      const { response: touched, client } = await readEnvelope(res);
      expect(touched.id).toBe(sessionId);
      expect(touched.last_active_at).toBeGreaterThan(0);
      expect(client.last_active_session_id).toBe(sessionId);
    });

    it("ends a session", async () => {
      const { response } = await signInWithPassword(app, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const res = await app.request(`${base}/v1/client/sessions/${sessionId}/end`, { method: "POST" });
      const { response: ended, client } = await readEnvelope(res);
      expect(ended.status).toBe("ended");
      expect(client.sessions).toHaveLength(0);

      const tokenRes = await app.request(`${base}/v1/client/sessions/${sessionId}/tokens`, { method: "POST" });
      expect(tokenRes.status).toBe(403);
    });

    it("removes a session from the store", async () => {
      const { response } = await signInWithPassword(app, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const res = await app.request(`${base}/v1/client/sessions/${sessionId}/remove`, { method: "POST" });
      const { response: removed } = await readEnvelope(res);
      expect(removed.id).toBe(sessionId);
      expect(getClerkStore(store).sessions.findOneBy("clerk_id", sessionId)).toBeUndefined();
    });

    it("deletes a session with DELETE", async () => {
      const { response } = await signInWithPassword(app, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const res = await app.request(`${base}/v1/client/sessions/${sessionId}`, { method: "DELETE" });
      expect(res.status).toBe(200);
      expect(getClerkStore(store).sessions.findOneBy("clerk_id", sessionId)).toBeUndefined();
    });

    it("ends every session when DELETE is tunnelled through POST", async () => {
      await signInWithPassword(app, "alice@example.com", "alice123");
      await signInWithPassword(app, "bob@example.com", "bob12345");
      expect(
        getClerkStore(store)
          .sessions.all()
          .filter((session) => session.status === "active"),
      ).toHaveLength(2);

      const res = await app.request(`${base}/v1/client/sessions`, formInit({ _method: "DELETE" }));
      expect(res.status).toBe(200);
      const { client } = await readEnvelope(res);
      expect(client.sessions).toHaveLength(0);
      expect(client.last_active_session_id).toBeNull();
      expect(
        getClerkStore(store)
          .sessions.all()
          .filter((session) => session.status === "active"),
      ).toHaveLength(0);
    });

    it("accepts the tunnelled method from the query string", async () => {
      await signInWithPassword(app, "alice@example.com", "alice123");
      const res = await app.request(`${base}/v1/client/sessions?_method=DELETE`, { method: "POST" });
      expect(res.status).toBe(200);
      expect(
        getClerkStore(store)
          .sessions.all()
          .filter((session) => session.status === "active"),
      ).toHaveLength(0);
    });

    it("rejects a POST that is not tunnelled as DELETE", async () => {
      const res = await app.request(`${base}/v1/client/sessions`, { method: "POST" });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { errors: Array<{ code: string }> };
      expect(body.errors[0].code).toBe("client_state_invalid");
    });

    it("ends every session on DELETE /v1/client/sessions", async () => {
      await signInWithPassword(app, "alice@example.com", "alice123");
      const res = await app.request(`${base}/v1/client/sessions`, { method: "DELETE" });
      expect(res.status).toBe(200);
      expect(
        getClerkStore(store)
          .sessions.all()
          .filter((session) => session.status === "active"),
      ).toHaveLength(0);
    });
  });

  describe("organization memberships", () => {
    it("lists the memberships of the session user", async () => {
      const { response } = await signInWithPassword(app, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const res = await app.request(`${base}/v1/me/organization_memberships?_clerk_session_id=${sessionId}`);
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

    it("returns an empty page without a session", async () => {
      const res = await app.request(`${base}/v1/me/organization_memberships`);
      const { response: page } = await readEnvelope(res);
      expect(page).toEqual({ data: [], total_count: 0 });
    });
  });

  describe("pending attempts", () => {
    it("clears sign-ins and sign-ups when the store resets", async () => {
      const signInRes = await app.request(`${base}/v1/client/sign_ins`, formInit({ identifier: "alice@example.com" }));
      const { response: signIn } = await readEnvelope(signInRes);
      const signUpRes = await app.request(
        `${base}/v1/client/sign_ups`,
        formInit({ email_address: "pending@example.com", password: "pending123" }),
      );
      const { response: signUp } = await readEnvelope(signUpRes);

      const clientBefore = await readEnvelope(await app.request(`${base}/v1/client`));
      expect(clientBefore.client.sign_in.id).toBe(signIn.id);
      expect(clientBefore.client.sign_up.id).toBe(signUp.id);

      store.reset();

      const clientAfter = await readEnvelope(await app.request(`${base}/v1/client`));
      expect(clientAfter.client.sign_in).toBeNull();
      expect(clientAfter.client.sign_up).toBeNull();
      expect((await app.request(`${base}/v1/client/sign_ins/${signIn.id}`)).status).toBe(404);
      expect((await app.request(`${base}/v1/client/sign_ups/${signUp.id}`)).status).toBe(404);
    });

    it("replaces the previous attempt when a new sign-in starts", async () => {
      const first = await readEnvelope(
        await app.request(`${base}/v1/client/sign_ins`, formInit({ identifier: "alice@example.com" })),
      );
      const second = await readEnvelope(
        await app.request(`${base}/v1/client/sign_ins`, formInit({ identifier: "bob@example.com" })),
      );
      expect(second.response.id).not.toBe(first.response.id);
      expect((await app.request(`${base}/v1/client/sign_ins/${first.response.id}`)).status).toBe(404);
      const client = await readEnvelope(await app.request(`${base}/v1/client`));
      expect(client.client.sign_in.id).toBe(second.response.id);
    });

    it("forgets a sign-in whose identifier does not exist", async () => {
      const res = await app.request(`${base}/v1/client/sign_ins`, formInit({ identifier: "ghost@example.com" }));
      expect(res.status).toBe(422);
      const client = await readEnvelope(await app.request(`${base}/v1/client`));
      expect(client.client.sign_in).toBeNull();
    });
  });
});
