import { Hono } from "@emulators/core";
import { beforeEach, describe, expect, it } from "vitest";
import { Store, WebhookDispatcher, authMiddleware, type TokenMap } from "@emulators/core";
import { clerkPlugin, getClerkStore, seedFromConfig } from "../index.js";

const base = "http://localhost:4200";
const SECRET_KEY = "sk_test_emulate";

type VerificationJson = {
  status: string;
  strategy: string;
  attempts: number | null;
  expire_at: number | null;
  verified_at: number | null;
};

type OrganizationDomainJson = {
  object: string;
  id: string;
  organization_id: string;
  name: string;
  enrollment_mode: string;
  affiliation_email_address: string | null;
  affiliation_verification: VerificationJson;
  ownership_verification: VerificationJson | null;
  verification: VerificationJson;
  total_pending_invitations: number;
  total_pending_suggestions: number;
  created_at: number;
  updated_at: number;
};

type DomainListJson = { data: OrganizationDomainJson[]; total_count: number };
type DeletedJson = { object: string; id: string; deleted: boolean };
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

function send(
  app: Hono,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: Record<string, unknown>,
): Promise<Response> {
  return app.request(`${base}${path}`, {
    method,
    headers: headers(),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("Clerk plugin - organization domains", () => {
  let app: Hono;
  let store: Store;

  beforeEach(() => {
    const setup = createApp();
    app = setup.app;
    store = setup.store;
  });

  async function createOrg(name: string): Promise<string> {
    const res = await send(app, "POST", "/v1/organizations", { name });
    expect(res.status).toBe(200);
    const org = (await res.json()) as { id: string };
    return org.id;
  }

  async function createDomain(orgId: string, body: Record<string, unknown>): Promise<OrganizationDomainJson> {
    const res = await send(app, "POST", `/v1/organizations/${orgId}/domains`, body);
    expect(res.status).toBe(200);
    return (await res.json()) as OrganizationDomainJson;
  }

  async function listDomains(orgId: string, query = ""): Promise<DomainListJson> {
    const res = await send(app, "GET", `/v1/organizations/${orgId}/domains${query}`);
    expect(res.status).toBe(200);
    return (await res.json()) as DomainListJson;
  }

  it("creates, lists, updates and deletes a domain", async () => {
    const orgId = await createOrg("Acme Corp");

    const created = await createDomain(orgId, { name: "Acme.com" });
    expect(created).toMatchObject({
      object: "organization_domain",
      organization_id: orgId,
      name: "acme.com",
      enrollment_mode: "manual_invitation",
      affiliation_email_address: null,
      total_pending_invitations: 0,
      total_pending_suggestions: 0,
    });
    expect(created.id.startsWith("orgdmn_")).toBe(true);
    expect(typeof created.created_at).toBe("number");
    expect(typeof created.updated_at).toBe("number");

    const listed = await listDomains(orgId);
    expect(listed.data).toHaveLength(1);
    expect(listed.data[0].id).toBe(created.id);

    const patchRes = await send(app, "PATCH", `/v1/organizations/${orgId}/domains/${created.id}`, {
      enrollment_mode: "enterprise_sso",
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as OrganizationDomainJson;
    expect(patched.enrollment_mode).toBe("enterprise_sso");
    expect(patched.updated_at).toBeGreaterThanOrEqual(created.updated_at);

    const deleteRes = await send(app, "DELETE", `/v1/organizations/${orgId}/domains/${created.id}`);
    expect(deleteRes.status).toBe(200);
    const deleted = (await deleteRes.json()) as DeletedJson;
    expect(deleted).toEqual({ object: "organization_domain", id: created.id, deleted: true });

    const afterDelete = await listDomains(orgId);
    expect(afterDelete).toEqual({ data: [], total_count: 0 });

    const missingRes = await send(app, "DELETE", `/v1/organizations/${orgId}/domains/${created.id}`);
    expect(missingRes.status).toBe(404);
  });

  it("returns a paginated envelope with data and total_count", async () => {
    const orgId = await createOrg("Acme Corp");
    await createDomain(orgId, { name: "one.com" });
    await createDomain(orgId, { name: "two.com" });

    const listed = await listDomains(orgId);
    expect(Object.keys(listed).sort()).toEqual(["data", "total_count"]);
    expect(Array.isArray(listed.data)).toBe(true);
    expect(listed.total_count).toBe(2);
    expect(listed.data).toHaveLength(2);
  });

  it("verifies domains by default and honours verified false", async () => {
    const orgId = await createOrg("Acme Corp");

    const verified = await createDomain(orgId, { name: "verified.com" });
    expect(verified.affiliation_verification).toEqual({
      status: "verified",
      strategy: "email_code",
      attempts: 1,
      expire_at: null,
      verified_at: null,
    });
    expect(verified.ownership_verification).toEqual({
      status: "verified",
      strategy: "admin",
      attempts: null,
      expire_at: null,
      verified_at: verified.updated_at,
    });
    expect(verified.verification).toEqual(verified.affiliation_verification);

    const unverified = await createDomain(orgId, { name: "pending.com", verified: false });
    expect(unverified.affiliation_verification).toEqual({
      status: "unverified",
      strategy: "email_code",
      attempts: 0,
      expire_at: null,
      verified_at: null,
    });
    expect(unverified.ownership_verification).toBeNull();
    expect(unverified.verification).toEqual(unverified.affiliation_verification);

    const patchRes = await send(app, "PATCH", `/v1/organizations/${orgId}/domains/${unverified.id}`, {
      verified: true,
    });
    expect(patchRes.status).toBe(200);
    const updated = (await patchRes.json()) as OrganizationDomainJson;
    expect(updated.affiliation_verification.status).toBe("verified");
    expect(updated.ownership_verification?.status).toBe("verified");

    const unverifyRes = await send(app, "PATCH", `/v1/organizations/${orgId}/domains/${unverified.id}`, {
      verified: false,
    });
    const reverified = (await unverifyRes.json()) as OrganizationDomainJson;
    expect(reverified.affiliation_verification.status).toBe("unverified");
    expect(reverified.ownership_verification).toBeNull();
  });

  it("filters by verified status", async () => {
    const orgId = await createOrg("Acme Corp");
    await createDomain(orgId, { name: "verified.com" });
    await createDomain(orgId, { name: "pending.com", verified: false });

    const verifiedList = await listDomains(orgId, "?verified=true");
    expect(verifiedList.data.map((domain) => domain.name)).toEqual(["verified.com"]);
    expect(verifiedList.total_count).toBe(1);

    const unverifiedList = await listDomains(orgId, "?verified=false");
    expect(unverifiedList.data.map((domain) => domain.name)).toEqual(["pending.com"]);
    expect(unverifiedList.total_count).toBe(1);

    const invalidRes = await send(app, "GET", `/v1/organizations/${orgId}/domains?verified=maybe`);
    expect(invalidRes.status).toBe(422);
    const invalid = (await invalidRes.json()) as ErrorJson;
    expect(invalid.errors[0].code).toBe("INVALID_REQUEST_BODY");
  });

  it("filters by enrollment mode, including exclusions", async () => {
    const orgId = await createOrg("Acme Corp");
    await createDomain(orgId, { name: "manual.com", enrollment_mode: "manual_invitation" });
    await createDomain(orgId, { name: "auto-invite.com", enrollment_mode: "automatic_invitation" });
    await createDomain(orgId, { name: "auto-suggest.com", enrollment_mode: "automatic_suggestion" });
    await createDomain(orgId, { name: "sso.com", enrollment_mode: "enterprise_sso" });

    const single = await listDomains(orgId, "?enrollment_mode=enterprise_sso");
    expect(single.data.map((domain) => domain.name)).toEqual(["sso.com"]);

    const repeated = await listDomains(orgId, "?enrollment_mode=manual_invitation&enrollment_mode=enterprise_sso");
    expect(repeated.data.map((domain) => domain.name).sort()).toEqual(["manual.com", "sso.com"]);

    const commaSeparated = await listDomains(orgId, "?enrollment_mode=manual_invitation,enterprise_sso");
    expect(commaSeparated.data.map((domain) => domain.name).sort()).toEqual(["manual.com", "sso.com"]);

    const excluded = await listDomains(orgId, "?enrollment_mode=-enterprise_sso");
    expect(excluded.data.map((domain) => domain.name).sort()).toEqual([
      "auto-invite.com",
      "auto-suggest.com",
      "manual.com",
    ]);

    const includeAndExclude = await listDomains(
      orgId,
      "?enrollment_mode=automatic_invitation,automatic_suggestion&enrollment_mode=-automatic_suggestion",
    );
    expect(includeAndExclude.data.map((domain) => domain.name)).toEqual(["auto-invite.com"]);

    const invalidRes = await send(app, "GET", `/v1/organizations/${orgId}/domains?enrollment_mode=bogus`);
    expect(invalidRes.status).toBe(422);
    const invalid = (await invalidRes.json()) as ErrorJson;
    expect(invalid.errors[0].code).toBe("INVALID_REQUEST_BODY");
  });

  it("paginates newest first without changing total_count", async () => {
    const orgId = await createOrg("Acme Corp");
    await createDomain(orgId, { name: "first.com" });
    await createDomain(orgId, { name: "second.com" });
    await createDomain(orgId, { name: "third.com" });

    const all = await listDomains(orgId);
    expect(all.data.map((domain) => domain.name)).toEqual(["third.com", "second.com", "first.com"]);
    expect(all.total_count).toBe(3);

    const page = await listDomains(orgId, "?limit=1&offset=1");
    expect(page.data.map((domain) => domain.name)).toEqual(["second.com"]);
    expect(page.total_count).toBe(3);

    const clamped = await listDomains(orgId, "?limit=999");
    expect(clamped.data).toHaveLength(3);
  });

  it("rejects invalid or duplicate domain names", async () => {
    const orgId = await createOrg("Acme Corp");
    await createDomain(orgId, { name: "acme.com" });

    const duplicateRes = await send(app, "POST", `/v1/organizations/${orgId}/domains`, { name: "ACME.com" });
    expect(duplicateRes.status).toBe(422);
    const duplicate = (await duplicateRes.json()) as ErrorJson;
    expect(duplicate.errors[0].code).toBe("DUPLICATE_RECORD");

    const missingRes = await send(app, "POST", `/v1/organizations/${orgId}/domains`, {});
    expect(missingRes.status).toBe(422);
    const missing = (await missingRes.json()) as ErrorJson;
    expect(missing.errors[0].code).toBe("INVALID_REQUEST_BODY");

    const invalidRes = await send(app, "POST", `/v1/organizations/${orgId}/domains`, { name: "not a domain" });
    expect(invalidRes.status).toBe(422);

    const emptyRes = await send(app, "POST", `/v1/organizations/${orgId}/domains`, { name: "   " });
    expect(emptyRes.status).toBe(422);
  });

  it("rejects invalid enrollment modes", async () => {
    const orgId = await createOrg("Acme Corp");

    const createRes = await send(app, "POST", `/v1/organizations/${orgId}/domains`, {
      name: "acme.com",
      enrollment_mode: "bogus",
    });
    expect(createRes.status).toBe(422);
    const createError = (await createRes.json()) as ErrorJson;
    expect(createError.errors[0].code).toBe("INVALID_REQUEST_BODY");

    const domain = await createDomain(orgId, { name: "acme.com" });
    const patchRes = await send(app, "PATCH", `/v1/organizations/${orgId}/domains/${domain.id}`, {
      enrollment_mode: "bogus",
    });
    expect(patchRes.status).toBe(422);
    const patchError = (await patchRes.json()) as ErrorJson;
    expect(patchError.errors[0].code).toBe("INVALID_REQUEST_BODY");
  });

  it("scopes domains to their organization", async () => {
    const acmeId = await createOrg("Acme Corp");
    const globexId = await createOrg("Globex Corp");
    const globexDomain = await createDomain(globexId, { name: "globex.com" });

    const patchRes = await send(app, "PATCH", `/v1/organizations/${acmeId}/domains/${globexDomain.id}`, {
      verified: false,
    });
    expect(patchRes.status).toBe(404);

    const deleteRes = await send(app, "DELETE", `/v1/organizations/${acmeId}/domains/${globexDomain.id}`);
    expect(deleteRes.status).toBe(404);

    const listRes = await send(app, "GET", `/v1/organizations/${acmeId}/domains`);
    const listed = (await listRes.json()) as DomainListJson;
    expect(listed).toEqual({ data: [], total_count: 0 });

    const globexList = await listDomains(globexId);
    expect(globexList.data.map((domain) => domain.name)).toEqual(["globex.com"]);
  });

  it("returns 404 for unknown organizations", async () => {
    const listRes = await send(app, "GET", "/v1/organizations/org_missing/domains");
    expect(listRes.status).toBe(404);

    const createRes = await send(app, "POST", "/v1/organizations/org_missing/domains", { name: "acme.com" });
    expect(createRes.status).toBe(404);
  });

  it("returns 401 without a secret key", async () => {
    const orgId = await createOrg("Acme Corp");
    const res = await app.request(`${base}/v1/organizations/${orgId}/domains`, {
      headers: { "Content-Type": "application/json" },
    });
    expect(res.status).toBe(401);
  });

  it("deletes an organization's domains with the organization", async () => {
    const orgId = await createOrg("Acme Corp");
    await createDomain(orgId, { name: "acme.com" });
    await createDomain(orgId, { name: "acme.io" });

    const cs = getClerkStore(store);
    expect(cs.organizationDomains.findBy("org_id", orgId)).toHaveLength(2);

    const deleteRes = await send(app, "DELETE", `/v1/organizations/${orgId}`);
    expect(deleteRes.status).toBe(200);

    expect(cs.organizationDomains.findBy("org_id", orgId)).toHaveLength(0);

    const listRes = await send(app, "GET", `/v1/organizations/${orgId}/domains`);
    expect(listRes.status).toBe(404);
  });

  it("returns 404 and stores no domain when the organization is deleted while the body uploads", async () => {
    const orgId = await createOrg("Acme Corp");

    let releaseBody!: () => void;
    const bodyGate = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });
    const suspendedBody = new ReadableStream<Uint8Array>({
      async start(controller) {
        await bodyGate;
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ name: "acme.com" })));
        controller.close();
      },
    });

    const pending = app.request(`${base}/v1/organizations/${orgId}/domains`, {
      method: "POST",
      headers: headers(),
      body: suspendedBody,
      duplex: "half",
    } as RequestInit & { duplex: "half" });

    const deleteRes = await send(app, "DELETE", `/v1/organizations/${orgId}`);
    expect(deleteRes.status).toBe(200);

    releaseBody();
    const createRes = await pending;
    expect(createRes.status).toBe(404);
    const createError = (await createRes.json()) as ErrorJson;
    expect(createError.errors[0].code).toBe("RESOURCE_NOT_FOUND");
    expect(getClerkStore(store).organizationDomains.all()).toHaveLength(0);
  });

  it("seeds admin permissions with domain access", async () => {
    seedFromConfig(store, base, {
      users: [{ email_addresses: ["admin@acme.com"] }, { email_addresses: ["member@acme.com"] }],
      organizations: [
        {
          name: "Seeded Corp",
          slug: "seeded-corp",
          members: [
            { email: "admin@acme.com", role: "admin" },
            { email: "member@acme.com", role: "member" },
          ],
        },
      ],
    });

    const cs = getClerkStore(store);
    const org = cs.organizations.findOneBy("slug", "seeded-corp");
    expect(org).toBeDefined();

    const memberships = cs.memberships.findBy("org_id", org!.clerk_id);
    const admin = memberships.find((membership) => membership.role === "org:admin");
    const member = memberships.find((membership) => membership.role === "org:member");

    expect(admin?.permissions).toEqual([
      "org:sys_profile:manage",
      "org:sys_profile:delete",
      "org:sys_memberships:read",
      "org:sys_memberships:manage",
      "org:sys_domains:read",
      "org:sys_domains:manage",
    ]);
    expect(member?.permissions).toEqual(["org:sys_memberships:read"]);
  });
});
