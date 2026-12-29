import { createHash } from "node:crypto";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { Hono } from "@emulators/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Store, WebhookDispatcher, authMiddleware, type TokenMap } from "@emulators/core";
import { clerkPlugin, getClerkStore } from "../index.js";
import { signClerkJwt } from "../routes/oauth.js";

const base = "http://localhost:4200";
const otherBase = "http://localhost:4299";
const SECRET_KEY = "sk_test_emulate";
const MACHINE_KEY = `ak_${"1".repeat(32)}`;
const OTHER_MACHINE_KEY = `ak_${"2".repeat(32)}`;
const PREFIXES = ["/v1/m2m_tokens", "/m2m_tokens"];

function machineSubject(seed: string): string {
  return `mch_${createHash("sha256").update(seed).digest("hex").slice(0, 27)}`;
}

const MACHINE_SUBJECT = machineSubject(MACHINE_KEY);
const OTHER_MACHINE_SUBJECT = machineSubject(OTHER_MACHINE_KEY);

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

function createApp({ baseUrl = base, fallback = false } = {}) {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map([
    [SECRET_KEY, { login: "admin", id: 1, scopes: [] }],
    [MACHINE_KEY, { login: "machine-one", id: 2, scopes: [] }],
    [OTHER_MACHINE_KEY, { login: "machine-two", id: 3, scopes: [] }],
  ]);

  const app = new Hono();
  app.use("*", authMiddleware(tokenMap, undefined, fallback ? { login: "fallback", id: 99, scopes: [] } : undefined));
  clerkPlugin.register(app as any, store, webhooks, baseUrl, tokenMap);
  clerkPlugin.seed?.(store, baseUrl);
  return { app, store, tokenMap };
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

function postRaw(app: Hono, path: string, raw: string, token = SECRET_KEY): Promise<Response> {
  return app.request(`${base}${path}`, { method: "POST", headers: headers(token), body: raw });
}

function get(app: Hono, path: string, query = "", token = SECRET_KEY): Promise<Response> {
  return app.request(`${base}${path}${query}`, { headers: headers(token) });
}

async function errorCode(res: Response): Promise<string> {
  return ((await res.json()) as ErrorJson).errors[0].code;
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
    body: Record<string, unknown> = {},
    token = MACHINE_KEY,
    prefix = "/v1/m2m_tokens",
  ): Promise<M2MTokenJson> {
    const res = await post(app, prefix, body, token);
    expect(res.status).toBe(201);
    return (await res.json()) as M2MTokenJson;
  }

  for (const prefix of PREFIXES) {
    it(`creates an opaque token on ${prefix}`, async () => {
      const before = Date.now();
      const res = await post(app, prefix, {}, MACHINE_KEY);
      expect(res.status).toBe(201);

      const body = (await res.json()) as M2MTokenJson;
      const token = body.token ?? "";
      expect(body.object).toBe("machine_to_machine_token");
      expect(body.id).toMatch(/^mt_[0-9a-f]{32}$/);
      expect(token).toMatch(/^mt_[0-9a-f]{32}$/);
      expect(token).not.toBe(body.id);
      expect(body.subject).toBe(MACHINE_SUBJECT);
      expect(body.scopes).toEqual([]);
      expect(body.claims).toBeNull();
      expect(body.revoked).toBe(false);
      expect(body.revocation_reason).toBeNull();
      expect(body.expired).toBe(false);
      expect(body.expiration).toBe(body.created_at + 3600 * 1000);
      expect(body.created_at).toBeGreaterThanOrEqual(before);
      expect(body.last_used_at).toBeNull();
      expect(body.updated_at).toBe(body.created_at);
    });

    it(`lists tokens on ${prefix}`, async () => {
      const created = await createToken({}, MACHINE_KEY, prefix);

      const res = await get(app, prefix, `?subject=${MACHINE_SUBJECT}`);
      expect(res.status).toBe(200);

      const body = (await res.json()) as M2MTokenListJson;
      expect(body.total_count).toBe(1);
      expect(body.m2m_tokens).toHaveLength(1);
      expect(body.m2m_tokens[0].id).toBe(created.id);
      expect(body.m2m_tokens[0].subject).toBe(MACHINE_SUBJECT);
      expect(body.m2m_tokens[0].token).toBeUndefined();
    });
  }

  it("requires a machine secret key to create tokens", async () => {
    const res = await post(app, "/v1/m2m_tokens", {}, SECRET_KEY);
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("authorization_invalid");
  });

  it("never treats a machine id or an unknown bearer as a credential", async () => {
    for (const token of [MACHINE_SUBJECT, OTHER_MACHINE_SUBJECT, "not-a-secret", "sk_test_", "sk_live_", "ak_"]) {
      const res = await post(app, "/v1/m2m_tokens", {}, token);
      expect(res.status).toBe(401);
      expect(await errorCode(res)).toBe("UNAUTHORIZED");
    }

    const missing = await app.request(`${base}/v1/m2m_tokens`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(missing.status).toBe(401);
  });

  it("rejects well-formed keys the emulator never issued", async () => {
    for (const token of ["sk_test_unknown", "sk_live_unknown", "ak_unknown", `ak_${"9".repeat(32)}`]) {
      for (const path of ["/v1/m2m_tokens", "/v1/m2m_tokens/verify"]) {
        const res = await post(app, path, { token: "mt_00" }, token);
        expect(res.status).toBe(401);
        expect(await errorCode(res)).toBe("UNAUTHORIZED");
      }
    }
  });

  it("accepts a key the emulator never issued only when fallback auth is enabled", async () => {
    const unissuedMachineKey = `ak_${"7".repeat(32)}`;
    const fallback = createApp({ fallback: true });

    const created = await post(fallback.app, "/v1/m2m_tokens", {}, unissuedMachineKey);
    expect(created.status).toBe(201);
    expect(((await created.json()) as M2MTokenJson).subject).toBe(machineSubject(unissuedMachineKey));

    const instanceCreate = await post(fallback.app, "/v1/m2m_tokens", {}, "sk_test_unissued");
    expect(instanceCreate.status).toBe(403);
    expect(await errorCode(instanceCreate)).toBe("authorization_invalid");

    const listed = await get(fallback.app, "/v1/m2m_tokens", `?subject=${MACHINE_SUBJECT}`, "sk_test_unissued");
    expect(listed.status).toBe(200);

    const forMachineId = await post(fallback.app, "/v1/m2m_tokens", {}, MACHINE_SUBJECT);
    expect(forMachineId.status).toBe(401);
    expect(await errorCode(forMachineId)).toBe("UNAUTHORIZED");
  });

  it("rejects subject, scopes and other undeclared create properties", async () => {
    const bodies: Record<string, unknown>[] = [
      { subject: OTHER_MACHINE_SUBJECT },
      { scopes: [MACHINE_SUBJECT] },
      { unrecognized: true },
    ];

    for (const body of bodies) {
      const res = await post(app, "/v1/m2m_tokens", body, MACHINE_KEY);
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("bad_request");
    }
  });

  it("rejects malformed and non-object create bodies", async () => {
    const malformed = await postRaw(app, "/v1/m2m_tokens", "{not json", MACHINE_KEY);
    expect(malformed.status).toBe(400);
    expect(await errorCode(malformed)).toBe("bad_request");

    for (const raw of ["[]", "null", '"opaque"', "42"]) {
      const res = await postRaw(app, "/v1/m2m_tokens", raw, MACHINE_KEY);
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("bad_request");
    }

    const empty = await app.request(`${base}/v1/m2m_tokens`, { method: "POST", headers: headers(MACHINE_KEY) });
    expect(empty.status).toBe(400);
  });

  it("accepts the null defaults the Clerk backend SDK sends", async () => {
    const res = await post(
      app,
      "/m2m_tokens",
      {
        token_format: "opaque",
        seconds_until_expiration: null,
        claims: null,
      },
      MACHINE_KEY,
    );
    expect(res.status).toBe(201);

    const body = (await res.json()) as M2MTokenJson;
    expect(body.subject).toBe(MACHINE_SUBJECT);
    expect(body.claims).toBeNull();
    expect(body.expiration).toBeNull();
    expect(body.expired).toBe(false);
  });

  it("distinguishes an omitted lifetime from an explicit null", async () => {
    const omitted = await createToken({});
    expect(omitted.expiration).toBe(omitted.created_at + 3600 * 1000);

    const explicitNull = await createToken({ seconds_until_expiration: null });
    expect(explicitNull.expiration).toBeNull();
    expect(explicitNull.expired).toBe(false);
  });

  it("keeps fractional positive lifetimes in the future", async () => {
    const opaque = await createToken({ seconds_until_expiration: 0.2 });
    expect(opaque.expiration).toBe(opaque.created_at + 200);
    expect(opaque.expired).toBe(false);

    const jwt = await createToken({ token_format: "jwt", seconds_until_expiration: 0.2 });
    const payload = decodeJwt(jwt.token!);
    expect(typeof payload.exp).toBe("number");
    expect(payload.exp!).toBeGreaterThan(payload.iat!);
    expect(jwt.expiration).toBe(payload.exp! * 1000);
    expect(jwt.expiration!).toBeGreaterThan(jwt.created_at);
    expect(jwt.expired).toBe(false);
  });

  it("creates a stateless JWT token signed with the emulator key", async () => {
    const body = await createToken({
      token_format: "jwt",
      claims: { important_metadata: "Some useful data" },
    });

    expect(body.id).toMatch(/^mt_[0-9a-f]{32}$/);
    expect(body.subject).toBe(MACHINE_SUBJECT);
    expect(body.scopes).toEqual([]);
    expect(body.expiration!).toBeGreaterThanOrEqual(body.created_at + 3600 * 1000);
    expect(body.expiration!).toBeLessThan(body.created_at + 3601 * 1000);
    expect(body.expired).toBe(false);
    expect(body.token ?? "").toMatch(/^[^.]+\.[^.]+\.[^.]+$/);

    const header = decodeProtectedHeader(body.token!);
    expect(header.alg).toBe("RS256");
    expect(header.kid).toBe("emulate-clerk-1");

    const payload = decodeJwt(body.token!);
    expect(body.expiration).toBe(payload.exp! * 1000);
    expect(payload.iss).toBe(base);
    expect(payload.sub).toBe(MACHINE_SUBJECT);
    expect(payload.jti).toBe(body.id);
    expect(typeof payload.iat).toBe("number");
    expect(payload.nbf).toBe(payload.iat);
    expect(payload.exp).toBeDefined();
    expect(payload.scopes).toBeUndefined();
    expect(payload.important_metadata).toBe("Some useful data");

    const list = (await (await get(app, "/v1/m2m_tokens", `?subject=${MACHINE_SUBJECT}`)).json()) as M2MTokenListJson;
    expect(list.total_count).toBe(0);
  });

  it("sets the exp claim when a finite lifetime is requested", async () => {
    const before = Math.floor(Date.now() / 1000);
    const body = await createToken({ token_format: "jwt", seconds_until_expiration: 600 });

    const payload = decodeJwt(body.token!);
    expect(payload.exp).toBeGreaterThanOrEqual(before + 600);
    expect(body.expiration).toBe(payload.exp! * 1000);
    expect(body.expiration!).toBeGreaterThanOrEqual(body.created_at + 600 * 1000);
  });

  it("rejects invalid create bodies", async () => {
    const invalidBodies: Record<string, unknown>[] = [
      { token_format: "saml" },
      { token_format: null },
      { token_format: 5 },
      { seconds_until_expiration: 0 },
      { seconds_until_expiration: -10 },
      { seconds_until_expiration: 2147483648 },
      { seconds_until_expiration: "600" },
      { claims: "not-an-object" },
      { claims: [] },
      { claims: { sub: MACHINE_SUBJECT } },
      { claims: { iss: base } },
      { min_remaining_ttl_seconds: -1 },
      { min_remaining_ttl_seconds: 1.5 },
      { min_remaining_ttl_seconds: null },
    ];

    for (const body of invalidBodies) {
      const res = await post(app, "/v1/m2m_tokens", body, MACHINE_KEY);
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("bad_request");
    }
  });

  it("reuses a live opaque token that satisfies min_remaining_ttl_seconds", async () => {
    const params = {
      seconds_until_expiration: 600,
      min_remaining_ttl_seconds: 60,
      claims: { team: "core" },
    };

    const first = await createToken(params);
    const reused = await createToken(params);
    expect(reused.id).toBe(first.id);
    expect(reused.token).toBe(first.token);

    const list = (await (await get(app, "/v1/m2m_tokens", `?subject=${MACHINE_SUBJECT}`)).json()) as M2MTokenListJson;
    expect(list.total_count).toBe(1);

    const jwtFirst = await createToken({ ...params, token_format: "jwt" });
    const jwtSecond = await createToken({ ...params, token_format: "jwt" });
    expect(jwtSecond.id).not.toBe(jwtFirst.id);
  });

  it("mints a new token when the reusable claims differ", async () => {
    const first = await createToken({
      seconds_until_expiration: 600,
      min_remaining_ttl_seconds: 60,
      claims: { team: "core" },
    });
    const other = await createToken({
      seconds_until_expiration: 600,
      min_remaining_ttl_seconds: 60,
      claims: { team: "design" },
    });

    expect(other.id).not.toBe(first.id);
  });

  it("does not reuse revoked or expired tokens", async () => {
    const params = { seconds_until_expiration: 600, min_remaining_ttl_seconds: 60 };
    const first = await createToken(params);

    await post(app, `/v1/m2m_tokens/${first.id}/revoke`, {});
    const afterRevoke = await createToken(params);
    expect(afterRevoke.id).not.toBe(first.id);

    const record = getClerkStore(store).m2mTokens.findOneBy("token_id", afterRevoke.id)!;
    getClerkStore(store).m2mTokens.update(record.id, { expiration: Date.now() - 1000 });
    const afterExpiry = await createToken(params);
    expect(afterExpiry.id).not.toBe(afterRevoke.id);
  });

  it("rejects min_remaining_ttl_seconds that is not below the effective lifetime", async () => {
    const equal = await post(
      app,
      "/v1/m2m_tokens",
      { seconds_until_expiration: 120, min_remaining_ttl_seconds: 120 },
      MACHINE_KEY,
    );
    expect(equal.status).toBe(400);
    expect(await errorCode(equal)).toBe("bad_request");

    const againstDefault = await post(app, "/v1/m2m_tokens", { min_remaining_ttl_seconds: 3600 }, MACHINE_KEY);
    expect(againstDefault.status).toBe(400);

    const justBelow = await post(app, "/v1/m2m_tokens", { min_remaining_ttl_seconds: 3599 }, MACHINE_KEY);
    expect(justBelow.status).toBe(201);
  });

  it("lists tokens newest first, paginates and omits the token string", async () => {
    const first = await createToken({});
    await createToken({});
    const third = await createToken({});

    const cs = getClerkStore(store);
    const oldest = cs.m2mTokens.findOneBy("token_id", first.id)!;
    cs.m2mTokens.update(oldest.id, { created_at_ms: Date.now() + 1000 });

    const all = (await (await get(app, "/v1/m2m_tokens", `?subject=${MACHINE_SUBJECT}`)).json()) as M2MTokenListJson;
    expect(all.total_count).toBe(3);
    expect(all.m2m_tokens).toHaveLength(3);
    expect(all.m2m_tokens[0].id).toBe(first.id);
    expect(all.m2m_tokens.map((token) => token.id)).toContain(third.id);
    expect(all.m2m_tokens.every((token) => token.token === undefined)).toBe(true);

    const page = (await (
      await get(app, "/v1/m2m_tokens", `?subject=${MACHINE_SUBJECT}&limit=2&offset=1`)
    ).json()) as M2MTokenListJson;
    expect(page.total_count).toBe(3);
    expect(page.m2m_tokens).toHaveLength(2);
  });

  it("requires a subject and validates pagination bounds", async () => {
    const missing = await get(app, "/v1/m2m_tokens");
    expect(missing.status).toBe(400);
    expect(await errorCode(missing)).toBe("bad_request");

    const invalidSubject = await get(app, "/v1/m2m_tokens", "?subject=machine-one");
    expect(invalidSubject.status).toBe(400);

    for (const query of ["limit=0", "limit=101", "limit=1.5", "limit=abc", "offset=-1", "offset=1.5"]) {
      const res = await get(app, "/v1/m2m_tokens", `?subject=${MACHINE_SUBJECT}&${query}`);
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("bad_request");
    }
  });

  it("filters tokens by subject, revoked and expired", async () => {
    const kept = await createToken({}, MACHINE_KEY);
    const revoked = await createToken({}, MACHINE_KEY);
    const expired = await createToken({}, OTHER_MACHINE_KEY);

    await post(app, `/v1/m2m_tokens/${revoked.id}/revoke`, { revocation_reason: null });

    const cs = getClerkStore(store);
    const expiredRecord = cs.m2mTokens.findOneBy("token_id", expired.id)!;
    cs.m2mTokens.update(expiredRecord.id, { expiration: Date.now() - 1000 });

    const byDefault = (await (
      await get(app, "/v1/m2m_tokens", `?subject=${MACHINE_SUBJECT}`)
    ).json()) as M2MTokenListJson;
    expect(byDefault.total_count).toBe(1);
    expect(byDefault.m2m_tokens[0].id).toBe(kept.id);

    const withRevoked = (await (
      await get(app, "/v1/m2m_tokens", `?subject=${MACHINE_SUBJECT}&revoked=true`)
    ).json()) as M2MTokenListJson;
    expect(withRevoked.total_count).toBe(2);

    const withExpired = (await (
      await get(app, "/v1/m2m_tokens", `?subject=${OTHER_MACHINE_SUBJECT}&expired=true`)
    ).json()) as M2MTokenListJson;
    expect(withExpired.total_count).toBe(1);
    expect(withExpired.m2m_tokens[0].id).toBe(expired.id);

    const everything = (await (
      await get(app, "/v1/m2m_tokens", `?subject=${MACHINE_SUBJECT}&revoked=true&expired=true`)
    ).json()) as M2MTokenListJson;
    expect(everything.total_count).toBe(2);
  });

  it("verifies an opaque token and records last_used_at", async () => {
    const created = await createToken({});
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
    const revoked = await createToken({});
    await post(app, `/v1/m2m_tokens/${revoked.id}/revoke`, {});
    const revokedRes = await post(app, "/v1/m2m_tokens/verify", { token: revoked.token! });
    expect(revokedRes.status).toBe(400);
    expect(await errorCode(revokedRes)).toBe("m2m_token_revoked");

    const expired = await createToken({});
    const record = getClerkStore(store).m2mTokens.findOneBy("token_id", expired.id)!;
    getClerkStore(store).m2mTokens.update(record.id, { expiration: Date.now() - 1000 });
    const expiredRes = await post(app, "/v1/m2m_tokens/verify", { token: expired.token! });
    expect(expiredRes.status).toBe(400);
    expect(await errorCode(expiredRes)).toBe("m2m_token_expired");

    const unknownRes = await post(app, "/v1/m2m_tokens/verify", {
      token: "mt_00000000000000000000000000000000",
    });
    expect(unknownRes.status).toBe(404);
    expect(await errorCode(unknownRes)).toBe("RESOURCE_NOT_FOUND");
  });

  it("validates verify request bodies", async () => {
    const missing = await post(app, "/v1/m2m_tokens/verify", {});
    expect(missing.status).toBe(400);

    const notAString = await post(app, "/v1/m2m_tokens/verify", { token: 42 });
    expect(notAString.status).toBe(400);

    const emptyString = await post(app, "/v1/m2m_tokens/verify", { token: "" });
    expect(emptyString.status).toBe(400);

    const undeclared = await post(app, "/v1/m2m_tokens/verify", { token: "mt_00", extra: true });
    expect(undeclared.status).toBe(400);
    expect(await errorCode(undeclared)).toBe("bad_request");

    const malformed = await postRaw(app, "/v1/m2m_tokens/verify", "{not json");
    expect(malformed.status).toBe(400);

    const arrayBody = await postRaw(app, "/v1/m2m_tokens/verify", "[]");
    expect(arrayBody.status).toBe(400);
  });

  it("verifies JWT tokens on both BAPI paths", async () => {
    const created = await createToken({
      token_format: "jwt",
      claims: { important_metadata: "Some useful data" },
    });

    for (const prefix of PREFIXES) {
      const res = await post(app, `${prefix}/verify`, { token: created.token! });
      expect(res.status).toBe(200);

      const body = (await res.json()) as M2MTokenJson;
      expect(body.id).toBe(created.id);
      expect(body.subject).toBe(MACHINE_SUBJECT);
      expect(body.scopes).toEqual([]);
      expect(body.claims).toEqual({ important_metadata: "Some useful data" });
      expect(body.revoked).toBe(false);
      expect(body.expired).toBe(false);
      expect(body.expiration).toBe(created.expiration);
      expect(body.last_used_at).toBeNull();
      expect(body.token).toBeUndefined();
    }

    const [header, payload, signature] = created.token!.split(".");
    const flipped = signature.startsWith("A") ? `B${signature.slice(1)}` : `A${signature.slice(1)}`;
    const tamperedRes = await post(app, "/v1/m2m_tokens/verify", { token: `${header}.${payload}.${flipped}` });
    expect(tamperedRes.status).toBe(400);
    expect(await errorCode(tamperedRes)).toBe("m2m_token_invalid");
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
      sub: MACHINE_SUBJECT,
      jti: `sess_${"b".repeat(24)}`,
      iat: now,
      nbf: now,
    });

    for (const token of [userJwt, sessionJwt]) {
      const res = await post(app, "/v1/m2m_tokens/verify", { token });
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("m2m_token_invalid");
    }
  });

  it("rejects a JWT minted by another emulator instance", async () => {
    const created = await createToken({ token_format: "jwt" });

    const sameInstance = await post(app, "/v1/m2m_tokens/verify", { token: created.token! });
    expect(sameInstance.status).toBe(200);

    const other = createApp({ baseUrl: otherBase });
    const res = await post(other.app, "/v1/m2m_tokens/verify", { token: created.token! });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("m2m_token_invalid");
  });

  it("rejects an expired JWT token", async () => {
    const created = await createToken({ token_format: "jwt", seconds_until_expiration: 1 });

    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 5000);
      const res = await post(app, "/v1/m2m_tokens/verify", { token: created.token! });
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("m2m_token_expired");
    } finally {
      vi.useRealTimers();
    }
  });

  it("revokes a token with a custom reason", async () => {
    const created = await createToken({});

    const res = await post(app, `/v1/m2m_tokens/${created.id}/revoke`, { revocation_reason: "leaked in logs" });
    expect(res.status).toBe(200);

    const body = (await res.json()) as M2MTokenJson;
    expect(body.revoked).toBe(true);
    expect(body.revocation_reason).toBe("leaked in logs");
    expect(body.token).toBeUndefined();
    expect(body.updated_at).toBeGreaterThanOrEqual(created.updated_at);
  });

  it("defaults revocation_reason to null and requires a JSON object body", async () => {
    const explicitNull = await createToken({});
    const explicitRes = await post(app, `/m2m_tokens/${explicitNull.id}/revoke`, { revocation_reason: null });
    expect(explicitRes.status).toBe(200);
    expect(((await explicitRes.json()) as M2MTokenJson).revocation_reason).toBeNull();

    const empty = await createToken({});
    const emptyRes = await post(app, `/m2m_tokens/${empty.id}/revoke`, {});
    expect(emptyRes.status).toBe(200);
    expect(((await emptyRes.json()) as M2MTokenJson).revocation_reason).toBeNull();

    const noBody = await createToken({});
    const noBodyRes = await post(app, `/m2m_tokens/${noBody.id}/revoke`, null);
    expect(noBodyRes.status).toBe(400);
    expect(await errorCode(noBodyRes)).toBe("bad_request");

    const invalidReason = await createToken({});
    const invalidRes = await post(app, `/m2m_tokens/${invalidReason.id}/revoke`, { revocation_reason: 42 });
    expect(invalidRes.status).toBe(400);

    const undeclared = await createToken({});
    const undeclaredRes = await post(app, `/m2m_tokens/${undeclared.id}/revoke`, { revoked: true });
    expect(undeclaredRes.status).toBe(400);
    expect(await errorCode(undeclaredRes)).toBe("bad_request");
  });

  it("rejects malformed token ids when revoking", async () => {
    for (const tokenId of ["not-a-token", "mt_123", `mt_${"z".repeat(32)}`, `mt_${"A".repeat(31)}`]) {
      const res = await post(app, `/v1/m2m_tokens/${tokenId}/revoke`, {});
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("bad_request");
    }

    const unknown = await post(app, "/v1/m2m_tokens/mt_00000000000000000000000000000000/revoke", {});
    expect(unknown.status).toBe(404);
    expect(await errorCode(unknown)).toBe("RESOURCE_NOT_FOUND");
  });

  it("scopes machine secret key requests to the machine's own subject", async () => {
    const machineOne = await createToken({}, MACHINE_KEY);
    expect(machineOne.subject).toBe(MACHINE_SUBJECT);

    const again = await createToken({}, MACHINE_KEY);
    expect(again.subject).toBe(machineOne.subject);

    const machineTwo = await createToken({}, OTHER_MACHINE_KEY);
    expect(machineTwo.subject).toBe(OTHER_MACHINE_SUBJECT);

    const scoped = (await (
      await get(app, "/m2m_tokens", `?subject=${MACHINE_SUBJECT}`, MACHINE_KEY)
    ).json()) as M2MTokenListJson;
    expect(scoped.total_count).toBe(2);
    expect(scoped.m2m_tokens.map((token) => token.id).sort()).toEqual([machineOne.id, again.id].sort());

    const foreignSubject = await get(app, "/m2m_tokens", `?subject=${OTHER_MACHINE_SUBJECT}`, MACHINE_KEY);
    expect(foreignSubject.status).toBe(403);
    expect(await errorCode(foreignSubject)).toBe("authorization_invalid");

    const instanceView = (await (
      await get(app, "/m2m_tokens", `?subject=${OTHER_MACHINE_SUBJECT}`)
    ).json()) as M2MTokenListJson;
    expect(instanceView.total_count).toBe(1);

    const foreignRevoke = await post(app, `/m2m_tokens/${machineTwo.id}/revoke`, {}, MACHINE_KEY);
    expect(foreignRevoke.status).toBe(404);
  });

  it("lets a machine verify an opaque token whose stored scopes include it", async () => {
    const machineB = await createToken({}, OTHER_MACHINE_KEY);

    const opaque = await createToken({});
    const cs = getClerkStore(store);
    const opaqueRecord = cs.m2mTokens.findOneBy("token_id", opaque.id)!;
    cs.m2mTokens.update(opaqueRecord.id, { scopes: [OTHER_MACHINE_SUBJECT] });

    const opaqueRes = await post(app, "/m2m_tokens/verify", { token: opaque.token! }, OTHER_MACHINE_KEY);
    expect(opaqueRes.status).toBe(200);
    expect(((await opaqueRes.json()) as M2MTokenJson).scopes).toEqual([OTHER_MACHINE_SUBJECT]);

    const ownOpaque = await createToken({});
    const ownOpaqueRes = await post(app, "/m2m_tokens/verify", { token: ownOpaque.token! }, MACHINE_KEY);
    expect(ownOpaqueRes.status).toBe(200);

    const unscoped = await createToken({});
    const unscopedRes = await post(app, "/m2m_tokens/verify", { token: unscoped.token! }, OTHER_MACHINE_KEY);
    expect(unscopedRes.status).toBe(404);

    const list = (await (
      await get(app, "/m2m_tokens", `?subject=${OTHER_MACHINE_SUBJECT}`, OTHER_MACHINE_KEY)
    ).json()) as M2MTokenListJson;
    expect(list.m2m_tokens.map((token) => token.id)).toEqual([machineB.id]);

    const revokeRes = await post(app, `/m2m_tokens/${opaque.id}/revoke`, {}, OTHER_MACHINE_KEY);
    expect(revokeRes.status).toBe(404);
  });

  it("does not let caller-supplied JWT claims.scopes grant another machine access", async () => {
    const asList = await createToken({ token_format: "jwt", claims: { scopes: [OTHER_MACHINE_SUBJECT] } });
    const asString = await createToken({ token_format: "jwt", claims: { scopes: OTHER_MACHINE_SUBJECT } });

    for (const created of [asList, asString]) {
      const foreign = await post(app, "/m2m_tokens/verify", { token: created.token! }, OTHER_MACHINE_KEY);
      expect(foreign.status).toBe(404);
      expect(await errorCode(foreign)).toBe("RESOURCE_NOT_FOUND");

      const issuing = await post(app, "/m2m_tokens/verify", { token: created.token! }, MACHINE_KEY);
      expect(issuing.status).toBe(200);
      const issued = (await issuing.json()) as M2MTokenJson;
      expect(issued.id).toBe(created.id);
      expect(issued.scopes).toEqual([]);
      expect(issued.claims).toEqual({ scopes: created.claims!.scopes });

      const instance = await post(app, "/m2m_tokens/verify", { token: created.token! });
      expect(instance.status).toBe(200);
      const instanceBody = (await instance.json()) as M2MTokenJson;
      expect(instanceBody.scopes).toEqual([]);
      expect(instanceBody.claims).toEqual({ scopes: created.claims!.scopes });
    }

    const ownJwt = await createToken({ token_format: "jwt" });
    const ownJwtRes = await post(app, "/m2m_tokens/verify", { token: ownJwt.token! }, MACHINE_KEY);
    expect(ownJwtRes.status).toBe(200);

    const unscopedJwt = await createToken({ token_format: "jwt" });
    const unscopedJwtRes = await post(app, "/m2m_tokens/verify", { token: unscopedJwt.token! }, OTHER_MACHINE_KEY);
    expect(unscopedJwtRes.status).toBe(404);
  });

  it("never authorizes instance-only routes with a machine secret key", async () => {
    for (const fallback of [false, true]) {
      const { app: routed, tokenMap } = createApp({ fallback });
      expect(tokenMap.has(MACHINE_KEY)).toBe(true);

      for (const path of ["/v1/users", "/v1/organizations"]) {
        for (const machineKey of [MACHINE_KEY, OTHER_MACHINE_KEY, `ak_${"7".repeat(32)}`]) {
          const res = await get(routed, path, "", machineKey);
          expect(res.status).toBe(401);
          expect(await errorCode(res)).toBe("UNAUTHORIZED");
        }

        const instanceRes = await get(routed, path, "", fallback ? "sk_test_unissued" : SECRET_KEY);
        expect(instanceRes.status).toBe(200);
      }

      for (const prefix of PREFIXES) {
        const created = await post(routed, prefix, {}, MACHINE_KEY);
        expect(created.status).toBe(201);
        expect(((await created.json()) as M2MTokenJson).subject).toBe(MACHINE_SUBJECT);
      }
    }
  });

  it("clears tokens on store reset", async () => {
    await createToken({});

    store.reset();

    const body = (await (await get(app, "/v1/m2m_tokens", `?subject=${MACHINE_SUBJECT}`)).json()) as M2MTokenListJson;
    expect(body).toEqual({ m2m_tokens: [], total_count: 0 });
  });
});
