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

function userByEmail(store: Store, email: string) {
  const cs = getClerkStore(store);
  const emailRecord = cs.emailAddresses.findOneBy("email_address", email);
  return emailRecord ? cs.users.findOneBy("clerk_id", emailRecord.user_id) : undefined;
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

    it("never lists or mutates sessions owned by another client", async () => {
      await signInWithPassword(app, "alice@example.com", "alice123");
      const bob = userByEmail(store, "bob@example.com")!;
      const created = await app.request(
        `${base}/v1/sessions`,
        authInit({ user_id: bob.clerk_id, client_id: "client_other" }),
      );
      const foreign = (await created.json()) as { id: string };

      const { client } = await readEnvelope(await app.request(`${base}/v1/client`));
      expect(client.sessions).toHaveLength(1);
      expect(client.sessions[0].user.id).not.toBe(bob.clerk_id);

      expect((await app.request(`${base}/v1/client/sessions/${foreign.id}`)).status).toBe(404);
      expect((await app.request(`${base}/v1/client/sessions/${foreign.id}/tokens`, { method: "POST" })).status).toBe(
        404,
      );
      expect((await app.request(`${base}/v1/client/sessions/${foreign.id}/touch`, { method: "POST" })).status).toBe(
        404,
      );
      expect((await app.request(`${base}/v1/client/sessions/${foreign.id}/end`, { method: "POST" })).status).toBe(404);
      expect((await app.request(`${base}/v1/client/sessions/${foreign.id}`, { method: "DELETE" })).status).toBe(404);
      expect(getClerkStore(store).sessions.findOneBy("clerk_id", foreign.id)?.status).toBe("active");
    });

    it("ends only its own sessions on sign-out-all", async () => {
      await signInWithPassword(app, "alice@example.com", "alice123");
      const bob = userByEmail(store, "bob@example.com")!;
      const created = await app.request(
        `${base}/v1/sessions`,
        authInit({ user_id: bob.clerk_id, client_id: "client_other" }),
      );
      const foreign = (await created.json()) as { id: string };

      const res = await app.request(`${base}/v1/client/sessions`, { method: "DELETE" });
      expect(res.status).toBe(200);
      const cs = getClerkStore(store);
      expect(cs.sessions.findOneBy("clerk_id", foreign.id)?.status).toBe("active");
      expect(cs.sessions.all().filter((session) => session.status === "active")).toHaveLength(1);
    });
  });

  describe("sign in", () => {
    it("walks needs_first_factor to complete with a password", async () => {
      const created = await app.request(`${base}/v1/client/sign_ins`, formInit({ identifier: "alice@example.com" }));
      const { response: createdSignIn } = await readEnvelope(created);
      expect(createdSignIn.object).toBe("sign_in_attempt");
      expect(createdSignIn.status).toBe("needs_first_factor");
      expect(createdSignIn.abandon_at).toBeGreaterThan(Date.now());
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

    it("rejects a banned user", async () => {
      const user = userByEmail(store, "alice@example.com")!;
      getClerkStore(store).users.update(user.id, { banned: true });

      const res = await app.request(
        `${base}/v1/client/sign_ins`,
        formInit({ identifier: "alice@example.com", password: "alice123" }),
      );
      expect(res.status).toBe(403);
      const body = (await res.json()) as { errors: Array<{ code: string; message: string }> };
      expect(body.errors[0]).toMatchObject({ code: "user_banned", message: "Your account has been banned." });
    });

    it("rejects a locked user", async () => {
      const user = userByEmail(store, "alice@example.com")!;
      getClerkStore(store).users.update(user.id, { locked: true });

      const res = await app.request(
        `${base}/v1/client/sign_ins`,
        formInit({ identifier: "alice@example.com", password: "alice123" }),
      );
      expect(res.status).toBe(403);
      const body = (await res.json()) as { errors: Array<{ code: string; message: string }> };
      expect(body.errors[0]).toMatchObject({ code: "user_locked", message: "Your account is locked." });
    });

    it("refuses an email code that has expired", async () => {
      const created = await app.request(`${base}/v1/client/sign_ins`, formInit({ identifier: "alice@example.com" }));
      const { response: signIn } = await readEnvelope(created);
      await app.request(
        `${base}/v1/client/sign_ins/${signIn.id}/prepare_first_factor`,
        formInit({ strategy: "email_code" }),
      );

      const attempts = store.getData<Map<string, Record<string, any>>>("clerk.fapi.signIns")!;
      const stored = attempts.get(signIn.id)!;
      attempts.set(signIn.id, {
        ...stored,
        firstFactorVerification: { ...stored.firstFactorVerification, expireAt: Date.now() - 1000 },
      });

      const res = await app.request(
        `${base}/v1/client/sign_ins/${signIn.id}/attempt_first_factor`,
        formInit({ strategy: "email_code", code: "424242" }),
      );
      expect(res.status).toBe(422);
      const body = (await res.json()) as { errors: Array<{ code: string }> };
      expect(body.errors[0].code).toBe("verification_expired");
    });

    it("counts a wrong email code as a verification attempt", async () => {
      const created = await app.request(`${base}/v1/client/sign_ins`, formInit({ identifier: "alice@example.com" }));
      const { response: signIn } = await readEnvelope(created);
      await app.request(
        `${base}/v1/client/sign_ins/${signIn.id}/prepare_first_factor`,
        formInit({ strategy: "email_code" }),
      );

      const res = await app.request(
        `${base}/v1/client/sign_ins/${signIn.id}/attempt_first_factor`,
        formInit({ strategy: "email_code", code: "111111" }),
      );
      expect(res.status).toBe(422);

      const check = await readEnvelope(await app.request(`${base}/v1/client/sign_ins/${signIn.id}`));
      expect(check.response.first_factor_verification).toMatchObject({ status: "unverified", attempts: 1 });
    });

    it("rejects a banned user between the two factors", async () => {
      const { response: signIn } = await signInWithPassword(app, "mfa@example.com", "mfa12345");
      const user = userByEmail(store, "mfa@example.com")!;
      getClerkStore(store).users.update(user.id, { banned: true });

      const res = await app.request(
        `${base}/v1/client/sign_ins/${signIn.id}/attempt_second_factor`,
        formInit({ strategy: "totp", code: "424242" }),
      );
      expect(res.status).toBe(403);
      const body = (await res.json()) as { errors: Array<{ code: string }> };
      expect(body.errors[0].code).toBe("user_banned");
    });

    it("rejects a second factor when the user was deleted after the first", async () => {
      const { response: signIn } = await signInWithPassword(app, "mfa@example.com", "mfa12345");
      const user = userByEmail(store, "mfa@example.com")!;
      getClerkStore(store).users.delete(user.id);

      const res = await app.request(
        `${base}/v1/client/sign_ins/${signIn.id}/attempt_second_factor`,
        formInit({ strategy: "totp", code: "424242" }),
      );
      expect(res.status).toBe(422);
      const body = (await res.json()) as { errors: Array<{ code: string }> };
      expect(body.errors[0].code).toBe("form_identifier_not_found");
    });

    it("rejects a password paired with a different strategy", async () => {
      const res = await app.request(
        `${base}/v1/client/sign_ins`,
        formInit({ identifier: "alice@example.com", password: "alice123", strategy: "email_code" }),
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { errors: Array<{ code: string }> };
      expect(body.errors[0].code).toBe("strategy_for_user_invalid");
    });

    it("keeps snapshots stable when an attempt moves on", async () => {
      const created = await app.request(`${base}/v1/client/sign_ins`, formInit({ identifier: "alice@example.com" }));
      const { response: signIn } = await readEnvelope(created);
      const snapshot = store.snapshot();

      const attempted = await app.request(
        `${base}/v1/client/sign_ins/${signIn.id}/attempt_first_factor`,
        formInit({ strategy: "password", password: "alice123" }),
      );
      expect((await readEnvelope(attempted)).response.status).toBe("complete");

      store.restore(snapshot);
      const restored = await readEnvelope(await app.request(`${base}/v1/client/sign_ins/${signIn.id}`));
      expect(restored.response.status).toBe("needs_first_factor");
      expect(restored.response.created_session_id).toBeNull();
      expect(getClerkStore(store).sessions.all()).toHaveLength(0);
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
      expect(signUp.object).toBe("sign_up_attempt");
      expect(signUp.status).toBe("missing_requirements");
      expect(signUp.unverified_fields).toEqual(["email_address"]);
      expect(signUp.password_enabled).toBe(true);
      expect(signUp.has_password).toBeUndefined();
      expect(signUp.custom_action).toBe(false);
      expect(signUp.external_id).toBeNull();
      expect(signUp.abandon_at).toBeGreaterThan(Date.now());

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
      const checked = await readEnvelope(check);
      expect(checked.response.status).toBe("missing_requirements");
      expect(checked.response.verifications.email_address).toMatchObject({ status: "unverified", attempts: 1 });
      expect(getClerkStore(store).emailAddresses.findOneBy("email_address", "bad-code@example.com")).toBeUndefined();
    });

    it("refuses a sign-up email code that has expired", async () => {
      const email = "expired-code@example.com";
      const created = await app.request(
        `${base}/v1/client/sign_ups`,
        formInit({ email_address: email, password: "newpass123" }),
      );
      const { response: signUp } = await readEnvelope(created);
      await app.request(
        `${base}/v1/client/sign_ups/${signUp.id}/prepare_verification`,
        formInit({ strategy: "email_code" }),
      );

      const attempts = store.getData<Map<string, Record<string, any>>>("clerk.fapi.signUps")!;
      const stored = attempts.get(signUp.id)!;
      attempts.set(signUp.id, {
        ...stored,
        emailVerification: { ...stored.emailVerification, expireAt: Date.now() - 1000 },
      });

      const res = await app.request(
        `${base}/v1/client/sign_ups/${signUp.id}/attempt_verification`,
        formInit({ code: "424242" }),
      );
      expect(res.status).toBe(422);
      const body = (await res.json()) as { errors: Array<{ code: string }> };
      expect(body.errors[0].code).toBe("verification_expired");
      expect(getClerkStore(store).emailAddresses.findOneBy("email_address", email)).toBeUndefined();
    });

    it("rejects a sign-up whose email was taken before verification finished", async () => {
      const email = "race@example.com";
      const created = await app.request(
        `${base}/v1/client/sign_ups`,
        formInit({ email_address: email, password: "newpass123" }),
      );
      const { response: signUp } = await readEnvelope(created);
      await app.request(
        `${base}/v1/client/sign_ups/${signUp.id}/prepare_verification`,
        formInit({ strategy: "email_code" }),
      );
      insertUserWithEmail(store, email);

      const res = await app.request(
        `${base}/v1/client/sign_ups/${signUp.id}/attempt_verification`,
        formInit({ code: "424242" }),
      );
      expect(res.status).toBe(422);
      const body = (await res.json()) as { errors: Array<{ code: string }> };
      expect(body.errors[0].code).toBe("form_identifier_exists");
      expect(getClerkStore(store).sessions.all()).toHaveLength(0);
      expect(getClerkStore(store).emailAddresses.findBy("email_address", email)).toHaveLength(1);
    });

    it("rejects an attempt_verification that names another strategy", async () => {
      const created = await app.request(
        `${base}/v1/client/sign_ups`,
        formInit({ email_address: "strategy@example.com", password: "newpass123" }),
      );
      const { response: signUp } = await readEnvelope(created);

      const res = await app.request(
        `${base}/v1/client/sign_ups/${signUp.id}/attempt_verification`,
        formInit({ strategy: "password", code: "424242" }),
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { errors: Array<{ code: string }> };
      expect(body.errors[0].code).toBe("strategy_for_user_invalid");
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

    it("uses the organization a touch activated when organization_id is omitted", async () => {
      const { response } = await signInWithPassword(app, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      await app.request(`${base}/v1/client/sessions/${sessionId}/touch`, formInit({ active_organization_id: "" }));
      const personalRes = await app.request(`${base}/v1/client/sessions/${sessionId}/tokens`, { method: "POST" });
      const personal = (await personalRes.json()) as { jwt: string };
      expect(decodeJwt(personal.jwt).org_id).toBeUndefined();

      await app.request(`${base}/v1/client/sessions/${sessionId}/touch`, formInit({ active_organization_id: "acme" }));
      const orgRes = await app.request(`${base}/v1/client/sessions/${sessionId}/tokens`, { method: "POST" });
      const org = (await orgRes.json()) as { jwt: string };
      expect(decodeJwt(org.jwt).org_slug).toBe("acme");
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
      expect(touched.last_active_organization_id).toMatch(/^org_/);
      expect(client.last_active_session_id).toBe(sessionId);
    });

    it("activates and clears the session organization on touch", async () => {
      const { response } = await signInWithPassword(app, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const cleared = await readEnvelope(
        await app.request(`${base}/v1/client/sessions/${sessionId}/touch`, formInit({ active_organization_id: "" })),
      );
      expect(cleared.response.last_active_organization_id).toBeNull();
      expect(cleared.client.sessions[0].last_active_organization_id).toBeNull();

      const activated = await readEnvelope(
        await app.request(
          `${base}/v1/client/sessions/${sessionId}/touch`,
          formInit({ active_organization_id: "acme" }),
        ),
      );
      expect(activated.response.last_active_organization_id).toMatch(/^org_/);
      expect(activated.client.last_active_session_id).toBe(sessionId);
      expect(activated.client.sessions[0].last_active_organization_id).toBe(
        activated.response.last_active_organization_id,
      );

      const unknown = await readEnvelope(
        await app.request(
          `${base}/v1/client/sessions/${sessionId}/touch`,
          formInit({ active_organization_id: "org_missing" }),
        ),
      );
      expect(unknown.response.last_active_organization_id).toBe(activated.response.last_active_organization_id);
    });

    it("returns a session the client owns", async () => {
      const { response } = await signInWithPassword(app, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const res = await app.request(`${base}/v1/client/sessions/${sessionId}`);
      expect(res.status).toBe(200);
      const { response: session } = await readEnvelope(res);
      expect(session.id).toBe(sessionId);
      expect(session.status).toBe("active");
      expect(session.last_active_token.jwt).toBeTruthy();
    });

    it("remembers the touched session even when a newer session exists", async () => {
      const first = await signInWithPassword(app, "alice@example.com", "alice123");
      const second = await signInWithPassword(app, "bob@example.com", "bob12345");
      const sessionId = first.response.created_session_id as string;

      const before = await readEnvelope(await app.request(`${base}/v1/client`));
      expect(before.client.last_active_session_id).toBe(second.response.created_session_id);

      await app.request(`${base}/v1/client/sessions/${sessionId}/touch`, { method: "POST" });

      const after = await readEnvelope(await app.request(`${base}/v1/client`));
      expect(after.client.last_active_session_id).toBe(sessionId);
    });

    it("omits last_active_token for a revoked session", async () => {
      const { response } = await signInWithPassword(app, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const revoked = await app.request(`${base}/v1/sessions/${sessionId}/revoke`, {
        method: "POST",
        headers: { Authorization: "Bearer sk_test_emulate" },
      });
      expect(revoked.status).toBe(200);

      const { response: session } = await readEnvelope(await app.request(`${base}/v1/client/sessions/${sessionId}`));
      expect(session.status).toBe("revoked");
      expect(session.last_active_token).toBeNull();
    });

    it("refuses to touch a session that is no longer active", async () => {
      const { response } = await signInWithPassword(app, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;
      await app.request(`${base}/v1/client/sessions/${sessionId}/end`, { method: "POST" });

      const res = await app.request(`${base}/v1/client/sessions/${sessionId}/touch`, { method: "POST" });
      expect(res.status).toBe(403);
      const body = (await res.json()) as { errors: Array<{ code: string }> };
      expect(body.errors[0].code).toBe("resource_forbidden");
    });

    it("ends a session", async () => {
      const { response } = await signInWithPassword(app, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;

      const res = await app.request(`${base}/v1/client/sessions/${sessionId}/end`, { method: "POST" });
      const { response: ended, client } = await readEnvelope(res);
      expect(ended.status).toBe("ended");
      expect(ended.last_active_token).toBeNull();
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
      expect(removed.last_active_token).toBeNull();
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

  describe("backend API session tokens", () => {
    it("keeps JWT template tokens free of organization claims", async () => {
      const { response } = await signInWithPassword(app, "alice@example.com", "alice123");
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

    it("clears the active session and its organization when the store resets", async () => {
      const { response } = await signInWithPassword(app, "alice@example.com", "alice123");
      const sessionId = response.created_session_id as string;
      await app.request(`${base}/v1/client/sessions/${sessionId}/touch`, formInit({ active_organization_id: "acme" }));

      store.reset();

      const { client } = await readEnvelope(await app.request(`${base}/v1/client`));
      expect(client.sessions).toEqual([]);
      expect(client.last_active_session_id).toBeNull();
      expect(store.getData("clerk.fapi.client.activeSessionId")).toBeUndefined();
      expect(store.getData("clerk.fapi.sessions.activeOrganization")).toBeUndefined();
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
