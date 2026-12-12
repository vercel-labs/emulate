import { decodeJwt, decodeProtectedHeader } from "jose";
import { Hono } from "@emulators/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Store, WebhookDispatcher, authMiddleware, type TokenMap } from "@emulators/core";
import { clerkPlugin, getClerkStore } from "../index.js";
import { signClerkJwt } from "../routes/oauth.js";

const base = "http://localhost:4200";
const SECRET_KEY = "sk_test_emulate";
const MACHINE_KEY = `ak_${"1".repeat(32)}`;
const OTHER_MACHINE_KEY = `ak_${"2".repeat(32)}`;
const SUBJECT = "mch_2xhFjEI5X2qWRvtV13BzSj8H6Dk";
const OTHER_SUBJECT = "mch_2yGkLpQ7Y3rXSwtU24CzTk9I7Em";
const PREFIXES = ["/v1/m2m_tokens", "/m2m_tokens"];

type M2MTokenJson = {
  object: string;
  id: string;
  subject: string;
  token?: string;
  claims: Record<string, unknown> | null;
  scopes: string[];
  revoked: boolean;
  revocation_reason: string | null;
  expired: boolean;
  expiration: number | null;
  last_used_at: number | null;
  created_at: number;
  updated_at: number;
};

type M2MTokenListJson = { m2m_tokens: M2MTokenJson[]; total_count: number };
type ErrorJson = { errors: Array<{ code: string; message: string }> };

function createApp() {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map();
  tokenMap.set(SECRET_KEY, { login: "admin", id: 1, scopes: [] });

  const app = new Hono();
  app.use("*", authMiddleware(tokenMap));
  clerkPlugin.register(app as any, store, webhooks, base, tokenMap);
  clerkPlugin.seed?.(store, base);
  return { app, store };
}

function headers(token = SECRET_KEY): Record<string, string> {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

function post(app: Hono, path: string, body: Record<string, unknown> | null, token = SECRET_KEY): Promise<Response> {
  return app.request(`${base}${path}`, {
    method: "POST",
    headers: headers(token),
    body: body === null ? undefined : JSON.stringify(body),
  });
}

function get(app: Hono, path: string, query = "", token = SECRET_KEY): Promise<Response> {
  return app.request(`${base}${path}${query}`, { headers: headers(token) });
}

describe("Clerk plugin - M2M tokens", () => {
  let app: Hono;
  let store: Store;

  beforeEach(() => {
    const setup = createApp();
    app = setup.app;
    store = setup.store;
  });

  async function createToken(
    body: Record<string, unknown>,
    token = SECRET_KEY,
    prefix = "/v1/m2m_tokens",
  ): Promise<M2MTokenJson> {
    const res = await post(app, prefix, body, token);
    expect(res.status).toBe(201);
    return (await res.json()) as M2MTokenJson;
  }

  for (const prefix of PREFIXES) {
    it(`creates an opaque token on ${prefix}`, async () => {
      const res = await post(app, prefix, { subject: SUBJECT });
      expect(res.status).toBe(201);

      const body = (await res.json()) as M2MTokenJson;
      const token = body.token ?? "";
      expect(body.object).toBe("machine_to_machine_token");
      expect(body.id).toMatch(/^mt_[0-9a-f]{32}$/);
      expect(token).toMatch(/^mt_[0-9a-f]{32}$/);
      expect(token).not.toBe(body.id);
      expect(body.subject).toBe(SUBJECT);
      expect(body.scopes).toEqual([]);
      expect(body.claims).toBeNull();
      expect(body.revoked).toBe(false);
      expect(body.revocation_reason).toBeNull();
      expect(body.expired).toBe(false);
      expect(body.expiration).toBeNull();
      expect(body.last_used_at).toBeNull();
      expect(typeof body.created_at).toBe("number");
      expect(body.updated_at).toBe(body.created_at);
    });

    it(`lists tokens on ${prefix}`, async () => {
      await createToken({ subject: SUBJECT }, SECRET_KEY, prefix);

      const res = await get(app, prefix);
      expect(res.status).toBe(200);

      const body = (await res.json()) as M2MTokenListJson;
      expect(body.total_count).toBe(1);
      expect(body.m2m_tokens).toHaveLength(1);
      expect(body.m2m_tokens[0].subject).toBe(SUBJECT);
      expect(body.m2m_tokens[0].token).toBeUndefined();
    });
  }

  it("accepts the null defaults the Clerk backend SDK sends", async () => {
    const res = await post(app, "/m2m_tokens", {
      token_format: "opaque",
      seconds_until_expiration: null,
      claims: null,
      min_remaining_ttl_seconds: undefined,
    });
    expect(res.status).toBe(201);

    const body = (await res.json()) as M2MTokenJson;
    expect(body.subject).toMatch(/^mch_\w{27}$/);
    expect(body.claims).toBeNull();
    expect(body.expiration).toBeNull();
    expect(body.expired).toBe(false);
  });

  it("creates a stateless JWT token signed with the emulator key", async () => {
    const body = await createToken({
      token_format: "jwt",
      subject: SUBJECT,
      scopes: [SUBJECT, OTHER_SUBJECT],
      claims: { important_metadata: "Some useful data" },
    });

    expect(body.id).toMatch(/^mt_[0-9a-f]{32}$/);
    expect(body.expiration).toBeNull();
    expect(body.expired).toBe(false);
    expect(body.token ?? "").toMatch(/^[^.]+\.[^.]+\.[^.]+$/);

    const header = decodeProtectedHeader(body.token!);
    expect(header.alg).toBe("RS256");
    expect(header.kid).toBe("emulate-clerk-1");

    const payload = decodeJwt(body.token!);
    expect(payload.iss).toBe(base);
    expect(payload.sub).toBe(SUBJECT);
    expect(payload.jti).toBe(body.id);
    expect(typeof payload.iat).toBe("number");
    expect(payload.nbf).toBe(payload.iat);
    expect(payload.exp).toBeUndefined();
    expect(payload.scopes).toBe(`${SUBJECT} ${OTHER_SUBJECT}`);
    expect(payload.important_metadata).toBe("Some useful data");

    const list = (await (await get(app, "/v1/m2m_tokens")).json()) as M2MTokenListJson;
    expect(list.total_count).toBe(0);
  });

  it("sets the exp claim when a finite lifetime is requested", async () => {
    const before = Math.floor(Date.now() / 1000);
    const body = await createToken({ token_format: "jwt", subject: SUBJECT, seconds_until_expiration: 600 });

    const payload = decodeJwt(body.token!);
    expect(payload.exp).toBeGreaterThanOrEqual(before + 600);
    expect(body.expiration).toBe((payload.exp ?? 0) * 1000);
  });

  it("rejects invalid create bodies", async () => {
    const invalidBodies: Record<string, unknown>[] = [
      { token_format: "saml" },
      { seconds_until_expiration: 0 },
      { seconds_until_expiration: -10 },
      { seconds_until_expiration: 2147483648 },
      { claims: "not-an-object" },
      { claims: { sub: SUBJECT } },
      { scopes: "not-an-array" },
      { scopes: [1] },
      { min_remaining_ttl_seconds: -1 },
      { min_remaining_ttl_seconds: 1.5 },
      { subject: "machine-one" },
    ];

    for (const body of invalidBodies) {
      const res = await post(app, "/v1/m2m_tokens", body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as ErrorJson).errors[0].code).toBe("bad_request");
    }
  });

  it("reuses a live opaque token that satisfies min_remaining_ttl_seconds", async () => {
    const params = {
      subject: SUBJECT,
      seconds_until_expiration: 600,
      min_remaining_ttl_seconds: 60,
      claims: { team: "core" },
      scopes: [SUBJECT],
    };

    const first = await createToken(params);
    const reused = await createToken(params);
    expect(reused.id).toBe(first.id);
    expect(reused.token).toBe(first.token);

    const list = (await (await get(app, "/v1/m2m_tokens", `?subject=${SUBJECT}`)).json()) as M2MTokenListJson;
    expect(list.total_count).toBe(1);
  });

  it("mints a new token when the reusable claims differ", async () => {
    const first = await createToken({
      subject: SUBJECT,
      seconds_until_expiration: 600,
      min_remaining_ttl_seconds: 60,
      claims: { team: "core" },
    });
    const other = await createToken({
      subject: SUBJECT,
      seconds_until_expiration: 600,
      min_remaining_ttl_seconds: 60,
      claims: { team: "design" },
    });

    expect(other.id).not.toBe(first.id);
  });

  it("does not reuse revoked or expired tokens", async () => {
    const params = { subject: SUBJECT, seconds_until_expiration: 600, min_remaining_ttl_seconds: 60 };
    const first = await createToken(params);

    await post(app, `/v1/m2m_tokens/${first.id}/revoke`, {});
    const afterRevoke = await createToken(params);
    expect(afterRevoke.id).not.toBe(first.id);

    const record = getClerkStore(store).m2mTokens.findOneBy("token_id", afterRevoke.id)!;
    getClerkStore(store).m2mTokens.update(record.id, { expiration: Date.now() - 1000 });
    const afterExpiry = await createToken(params);
    expect(afterExpiry.id).not.toBe(afterRevoke.id);
  });

  it("rejects min_remaining_ttl_seconds that is not below the token lifetime", async () => {
    const res = await post(app, "/v1/m2m_tokens", {
      subject: SUBJECT,
      seconds_until_expiration: 120,
      min_remaining_ttl_seconds: 120,
    });
    expect(res.status).toBe(400);
  });

  it("lists tokens newest first, paginates and omits the token string", async () => {
    const first = await createToken({ subject: SUBJECT });
    await createToken({ subject: SUBJECT });
    const third = await createToken({ subject: SUBJECT });

    const cs = getClerkStore(store);
    const oldest = cs.m2mTokens.findOneBy("token_id", first.id)!;
    cs.m2mTokens.update(oldest.id, { created_at_ms: Date.now() + 1000 });

    const all = (await (await get(app, "/v1/m2m_tokens")).json()) as M2MTokenListJson;
    expect(all.total_count).toBe(3);
    expect(all.m2m_tokens).toHaveLength(3);
    expect(all.m2m_tokens[0].id).toBe(first.id);
    expect(all.m2m_tokens.map((token) => token.id)).toContain(third.id);
    expect(all.m2m_tokens.every((token) => token.token === undefined)).toBe(true);

    const page = (await (await get(app, "/v1/m2m_tokens", "?limit=2&offset=1")).json()) as M2MTokenListJson;
    expect(page.total_count).toBe(3);
    expect(page.m2m_tokens).toHaveLength(2);
  });

  it("filters tokens by subject, revoked and expired", async () => {
    const kept = await createToken({ subject: SUBJECT });
    const revoked = await createToken({ subject: SUBJECT });
    const expired = await createToken({ subject: OTHER_SUBJECT });

    await post(app, `/v1/m2m_tokens/${revoked.id}/revoke`, {});

    const cs = getClerkStore(store);
    const expiredRecord = cs.m2mTokens.findOneBy("token_id", expired.id)!;
    cs.m2mTokens.update(expiredRecord.id, { expiration: Date.now() - 1000 });

    const byDefault = (await (await get(app, "/v1/m2m_tokens", `?subject=${SUBJECT}`)).json()) as M2MTokenListJson;
    expect(byDefault.total_count).toBe(1);
    expect(byDefault.m2m_tokens[0].id).toBe(kept.id);

    const withRevoked = (await (await get(app, "/v1/m2m_tokens", "?revoked=true")).json()) as M2MTokenListJson;
    expect(withRevoked.total_count).toBe(2);

    const withExpired = (await (await get(app, "/v1/m2m_tokens", "?expired=true")).json()) as M2MTokenListJson;
    expect(withExpired.total_count).toBe(2);

    const everythingRes = await get(app, "/v1/m2m_tokens", "?revoked=true&expired=true");
    const everything = (await everythingRes.json()) as M2MTokenListJson;
    expect(everything.total_count).toBe(3);
  });

  it("verifies an opaque token and records last_used_at", async () => {
    const created = await createToken({ subject: SUBJECT });
    const before = Date.now();

    const res = await post(app, "/v1/m2m_tokens/verify", { token: created.token! });
    expect(res.status).toBe(200);

    const body = (await res.json()) as M2MTokenJson;
    expect(body.id).toBe(created.id);
    expect(body.token).toBeUndefined();
    expect(typeof body.last_used_at).toBe("number");
    expect(body.last_used_at!).toBeGreaterThanOrEqual(before);

    const stored = getClerkStore(store).m2mTokens.findOneBy("token_id", created.id)!;
    expect(stored.last_used_at).toBe(body.last_used_at);
  });

  it("rejects revoked, expired and unknown tokens on verify", async () => {
    const revoked = await createToken({ subject: SUBJECT });
    await post(app, `/v1/m2m_tokens/${revoked.id}/revoke`, {});
    const revokedRes = await post(app, "/v1/m2m_tokens/verify", { token: revoked.token! });
    expect(revokedRes.status).toBe(400);
    expect(((await revokedRes.json()) as ErrorJson).errors[0].code).toBe("m2m_token_revoked");

    const expired = await createToken({ subject: SUBJECT });
    const record = getClerkStore(store).m2mTokens.findOneBy("token_id", expired.id)!;
    getClerkStore(store).m2mTokens.update(record.id, { expiration: Date.now() - 1000 });
    const expiredRes = await post(app, "/v1/m2m_tokens/verify", { token: expired.token! });
    expect(expiredRes.status).toBe(400);
    expect(((await expiredRes.json()) as ErrorJson).errors[0].code).toBe("m2m_token_expired");

    const unknownRes = await post(app, "/v1/m2m_tokens/verify", {
      token: "mt_00000000000000000000000000000000",
    });
    expect(unknownRes.status).toBe(404);
  });

  it("rejects verify requests without a token string", async () => {
    const missing = await post(app, "/v1/m2m_tokens/verify", {});
    expect(missing.status).toBe(400);

    const notAString = await post(app, "/v1/m2m_tokens/verify", { token: 42 });
    expect(notAString.status).toBe(400);
  });

  it("verifies JWT tokens on both BAPI paths", async () => {
    const created = await createToken({
      token_format: "jwt",
      subject: SUBJECT,
      scopes: [SUBJECT, OTHER_SUBJECT],
      claims: { important_metadata: "Some useful data" },
    });

    for (const prefix of PREFIXES) {
      const res = await post(app, `${prefix}/verify`, { token: created.token! });
      expect(res.status).toBe(200);

      const body = (await res.json()) as M2MTokenJson;
      expect(body.id).toBe(created.id);
      expect(body.subject).toBe(SUBJECT);
      expect(body.scopes).toEqual([SUBJECT, OTHER_SUBJECT]);
      expect(body.claims).toEqual({ important_metadata: "Some useful data" });
      expect(body.revoked).toBe(false);
      expect(body.expired).toBe(false);
      expect(body.expiration).toBeNull();
      expect(body.last_used_at).toBeNull();
      expect(body.token).toBeUndefined();
    }

    const [header, payload, signature] = created.token!.split(".");
    const flipped = signature.startsWith("A") ? `B${signature.slice(1)}` : `A${signature.slice(1)}`;
    const tamperedRes = await post(app, "/v1/m2m_tokens/verify", { token: `${header}.${payload}.${flipped}` });
    expect(tamperedRes.status).toBe(400);
    expect(((await tamperedRes.json()) as ErrorJson).errors[0].code).toBe("m2m_token_invalid");
  });

  it("rejects JWTs that are not M2M tokens even when the emulator signed them", async () => {
    const now = Math.floor(Date.now() / 1000);
    const userJwt = await signClerkJwt({
      iss: base,
      sub: `user_${"1".repeat(24)}`,
      jti: `mt_${"a".repeat(32)}`,
      iat: now,
      nbf: now,
    });
    const sessionJwt = await signClerkJwt({
      iss: base,
      sub: SUBJECT,
      jti: `sess_${"b".repeat(24)}`,
      iat: now,
      nbf: now,
    });

    for (const token of [userJwt, sessionJwt]) {
      const res = await post(app, "/v1/m2m_tokens/verify", { token });
      expect(res.status).toBe(400);
      expect(((await res.json()) as ErrorJson).errors[0].code).toBe("m2m_token_invalid");
    }
  });

  it("rejects an expired JWT token", async () => {
    const created = await createToken({ token_format: "jwt", subject: SUBJECT, seconds_until_expiration: 1 });

    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 5000);
      const res = await post(app, "/v1/m2m_tokens/verify", { token: created.token! });
      expect(res.status).toBe(400);
      expect(((await res.json()) as ErrorJson).errors[0].code).toBe("m2m_token_expired");
    } finally {
      vi.useRealTimers();
    }
  });

  it("revokes a token with a custom reason", async () => {
    const created = await createToken({ subject: SUBJECT });

    const res = await post(app, `/v1/m2m_tokens/${created.id}/revoke`, { revocation_reason: "leaked in logs" });
    expect(res.status).toBe(200);

    const body = (await res.json()) as M2MTokenJson;
    expect(body.revoked).toBe(true);
    expect(body.revocation_reason).toBe("leaked in logs");
    expect(body.token).toBeUndefined();
    expect(body.updated_at).toBeGreaterThanOrEqual(created.updated_at);
  });

  it("defaults revocation_reason to null", async () => {
    const explicitNull = await createToken({ subject: SUBJECT });
    const explicitRes = await post(app, `/m2m_tokens/${explicitNull.id}/revoke`, { revocation_reason: null });
    expect(explicitRes.status).toBe(200);
    expect(((await explicitRes.json()) as M2MTokenJson).revocation_reason).toBeNull();

    const empty = await createToken({ subject: SUBJECT });
    const emptyRes = await post(app, `/m2m_tokens/${empty.id}/revoke`, null);
    expect(emptyRes.status).toBe(200);
    expect(((await emptyRes.json()) as M2MTokenJson).revocation_reason).toBeNull();
  });

  it("returns 404 when revoking an unknown token", async () => {
    const res = await post(app, "/v1/m2m_tokens/mt_00000000000000000000000000000000/revoke", {});
    expect(res.status).toBe(404);
  });

  it("scopes machine secret key requests to the machine's own subject", async () => {
    const machineOne = await createToken({}, MACHINE_KEY);
    expect(machineOne.subject).toMatch(/^mch_\w{27}$/);

    const again = await createToken({}, MACHINE_KEY);
    expect(again.subject).toBe(machineOne.subject);

    const machineTwo = await createToken({}, OTHER_MACHINE_KEY);
    expect(machineTwo.subject).not.toBe(machineOne.subject);

    const scoped = (await (await get(app, "/m2m_tokens", "", MACHINE_KEY)).json()) as M2MTokenListJson;
    expect(scoped.total_count).toBe(2);
    expect(scoped.m2m_tokens.map((token) => token.id).sort()).toEqual([machineOne.id, again.id].sort());

    const all = (await (await get(app, "/m2m_tokens")).json()) as M2MTokenListJson;
    expect(all.total_count).toBe(3);

    const foreignSubject = await post(app, "/m2m_tokens", { subject: OTHER_SUBJECT }, MACHINE_KEY);
    expect(foreignSubject.status).toBe(403);

    const foreignRevoke = await post(app, `/m2m_tokens/${machineTwo.id}/revoke`, {}, MACHINE_KEY);
    expect(foreignRevoke.status).toBe(404);
  });

  it("lets a machine verify a token whose scopes include it", async () => {
    const machineB = await createToken({}, OTHER_MACHINE_KEY);

    const opaque = await createToken({ subject: SUBJECT, scopes: [machineB.subject] });
    const opaqueRes = await post(app, "/m2m_tokens/verify", { token: opaque.token! }, OTHER_MACHINE_KEY);
    expect(opaqueRes.status).toBe(200);
    expect(((await opaqueRes.json()) as M2MTokenJson).id).toBe(opaque.id);

    const jwt = await createToken({ token_format: "jwt", subject: SUBJECT, scopes: [machineB.subject] });
    const jwtRes = await post(app, "/m2m_tokens/verify", { token: jwt.token! }, OTHER_MACHINE_KEY);
    expect(jwtRes.status).toBe(200);
    expect(((await jwtRes.json()) as M2MTokenJson).id).toBe(jwt.id);

    const unscoped = await createToken({ subject: SUBJECT });
    const unscopedRes = await post(app, "/m2m_tokens/verify", { token: unscoped.token! }, OTHER_MACHINE_KEY);
    expect(unscopedRes.status).toBe(404);

    const unscopedJwt = await createToken({ token_format: "jwt", subject: SUBJECT });
    const unscopedJwtRes = await post(app, "/m2m_tokens/verify", { token: unscopedJwt.token! }, OTHER_MACHINE_KEY);
    expect(unscopedJwtRes.status).toBe(404);

    const list = (await (await get(app, "/m2m_tokens", "", OTHER_MACHINE_KEY)).json()) as M2MTokenListJson;
    expect(list.m2m_tokens.map((token) => token.id)).toEqual([machineB.id]);

    const revokeRes = await post(app, `/m2m_tokens/${opaque.id}/revoke`, {}, OTHER_MACHINE_KEY);
    expect(revokeRes.status).toBe(404);
  });

  it("does not accept a machine secret key on secret key routes", async () => {
    const res = await app.request(`${base}/v1/users`, { headers: { Authorization: `Bearer ${MACHINE_KEY}` } });
    expect(res.status).toBe(401);
  });

  it("rejects unknown secret keys and missing credentials", async () => {
    const unknown = await post(app, "/v1/m2m_tokens", {}, "sk_test_unknown");
    expect(unknown.status).toBe(401);

    const missing = await app.request(`${base}/v1/m2m_tokens`, { method: "POST" });
    expect(missing.status).toBe(401);
  });

  it("clears tokens on store reset", async () => {
    await createToken({ subject: SUBJECT });

    store.reset();

    const body = (await (await get(app, "/v1/m2m_tokens")).json()) as M2MTokenListJson;
    expect(body).toEqual({ m2m_tokens: [], total_count: 0 });
  });
});
