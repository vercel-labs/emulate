import type { AppEnv, Context, RouteContext } from "@emulators/core";
import type { ClerkOrganizationDomain, OrganizationDomainEnrollmentMode } from "../entities.js";
import { generateClerkId, nowUnix } from "../helpers.js";
import { clerkError, requireSecretKey, isAuthResponse, parsePagination, readJsonBody } from "../route-helpers.js";
import { getClerkStore } from "../store.js";
import type { ClerkStore } from "../store.js";

const ENROLLMENT_MODES: OrganizationDomainEnrollmentMode[] = [
  "manual_invitation",
  "automatic_invitation",
  "automatic_suggestion",
  "enterprise_sso",
];

const DOMAIN_NAME_PATTERN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function isEnrollmentMode(value: unknown): value is OrganizationDomainEnrollmentMode {
  return typeof value === "string" && (ENROLLMENT_MODES as string[]).includes(value);
}

function normalizeDomainName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim().toLowerCase();
  return DOMAIN_NAME_PATTERN.test(name) ? name : null;
}

function findOrganizationDomain(cs: ClerkStore, orgId: string, domainId: string): ClerkOrganizationDomain | undefined {
  const domain = cs.organizationDomains.findOneBy("domain_id", domainId);
  if (!domain || domain.org_id !== orgId) return undefined;
  return domain;
}

/** BAPI representation of an organization domain, including the deprecated `verification` alias. */
export function organizationDomainResponse(domain: ClerkOrganizationDomain): Record<string, unknown> {
  const affiliationVerification = {
    status: domain.verified ? "verified" : "unverified",
    strategy: "email_code",
    attempts: domain.verified ? 1 : 0,
    expire_at: null,
    verified_at: null,
  };

  return {
    object: "organization_domain",
    id: domain.domain_id,
    organization_id: domain.org_id,
    name: domain.name,
    enrollment_mode: domain.enrollment_mode,
    affiliation_email_address: domain.affiliation_email_address,
    affiliation_verification: affiliationVerification,
    ownership_verification: domain.verified
      ? {
          status: "verified",
          strategy: "admin",
          attempts: null,
          expire_at: null,
          verified_at: domain.verified_at_unix,
        }
      : null,
    verification: affiliationVerification,
    total_pending_invitations: domain.total_pending_invitations,
    total_pending_suggestions: domain.total_pending_suggestions,
    created_at: domain.created_at_unix,
    updated_at: domain.updated_at_unix,
  };
}

interface EnrollmentModeFilter {
  include: Set<OrganizationDomainEnrollmentMode>;
  exclude: Set<OrganizationDomainEnrollmentMode>;
}

function parseEnrollmentModeFilter(c: Context<AppEnv>): EnrollmentModeFilter | { invalid: string } {
  const filter: EnrollmentModeFilter = { include: new Set(), exclude: new Set() };

  for (const raw of c.req.queries("enrollment_mode") ?? []) {
    for (const token of raw.split(",")) {
      const value = token.trim();
      if (!value) continue;

      const excluded = value.startsWith("-");
      const mode = excluded ? value.slice(1) : value;
      if (!isEnrollmentMode(mode)) return { invalid: value };

      if (excluded) filter.exclude.add(mode);
      else filter.include.add(mode);
    }
  }

  return filter;
}

function matchesEnrollmentModeFilter(mode: OrganizationDomainEnrollmentMode, filter: EnrollmentModeFilter): boolean {
  if (filter.include.size > 0 && !filter.include.has(mode)) return false;
  return !filter.exclude.has(mode);
}

export function organizationDomainRoutes({ app, store, tokenMap }: RouteContext): void {
  const cs = getClerkStore(store);

  app.get("/v1/organizations/:orgId/domains", (c) => {
    const auth = requireSecretKey(c, tokenMap);
    if (isAuthResponse(auth)) return auth;

    const orgId = c.req.param("orgId");
    const org = cs.organizations.findOneBy("clerk_id", orgId);
    if (!org) return clerkError(c, 404, "RESOURCE_NOT_FOUND", "Organization not found");

    const verifiedParam = c.req.query("verified");
    if (verifiedParam !== undefined && verifiedParam !== "true" && verifiedParam !== "false") {
      return clerkError(c, 422, "INVALID_REQUEST_BODY", "verified must be true or false");
    }

    const filter = parseEnrollmentModeFilter(c);
    if ("invalid" in filter) {
      return clerkError(c, 422, "INVALID_REQUEST_BODY", `Invalid enrollment_mode filter: ${filter.invalid}`);
    }

    const { limit, offset } = parsePagination(c);

    let domains = cs.organizationDomains.findBy("org_id", orgId);
    if (verifiedParam !== undefined) {
      const verified = verifiedParam === "true";
      domains = domains.filter((domain) => domain.verified === verified);
    }
    domains = domains.filter((domain) => matchesEnrollmentModeFilter(domain.enrollment_mode, filter));

    domains.sort((a, b) => b.created_at_unix - a.created_at_unix || b.id - a.id);

    const totalCount = domains.length;
    const paged = domains.slice(offset, offset + limit);

    return c.json({ data: paged.map(organizationDomainResponse), total_count: totalCount });
  });

  app.post("/v1/organizations/:orgId/domains", async (c) => {
    const auth = requireSecretKey(c, tokenMap);
    if (isAuthResponse(auth)) return auth;

    const orgId = c.req.param("orgId");
    const body = await readJsonBody(c);

    const org = cs.organizations.findOneBy("clerk_id", orgId);
    if (!org) return clerkError(c, 404, "RESOURCE_NOT_FOUND", "Organization not found");

    if (typeof body.name !== "string" || body.name.trim() === "") {
      return clerkError(c, 422, "INVALID_REQUEST_BODY", "name is required");
    }

    const name = normalizeDomainName(body.name);
    if (!name) return clerkError(c, 422, "INVALID_REQUEST_BODY", "name must be a valid domain name");

    const enrollmentModeInput: unknown = body.enrollment_mode ?? "manual_invitation";
    if (!isEnrollmentMode(enrollmentModeInput)) {
      return clerkError(
        c,
        422,
        "INVALID_REQUEST_BODY",
        `enrollment_mode must be one of ${ENROLLMENT_MODES.join(", ")}`,
      );
    }

    const verifiedInput: unknown = body.verified ?? true;
    if (typeof verifiedInput !== "boolean") {
      return clerkError(c, 422, "INVALID_REQUEST_BODY", "verified must be a boolean");
    }

    const duplicate = cs.organizationDomains.findBy("org_id", orgId).find((domain) => domain.name === name);
    if (duplicate) {
      return clerkError(c, 422, "DUPLICATE_RECORD", "Domain is already associated with this organization");
    }

    const now = nowUnix();
    const domain = cs.organizationDomains.insert({
      domain_id: generateClerkId("orgdmn_"),
      org_id: orgId,
      name,
      enrollment_mode: enrollmentModeInput,
      affiliation_email_address: null,
      verified: verifiedInput,
      verified_at_unix: verifiedInput ? now : null,
      total_pending_invitations: 0,
      total_pending_suggestions: 0,
      created_at_unix: now,
      updated_at_unix: now,
    });

    return c.json(organizationDomainResponse(domain), 200);
  });

  app.patch("/v1/organizations/:orgId/domains/:domainId", async (c) => {
    const auth = requireSecretKey(c, tokenMap);
    if (isAuthResponse(auth)) return auth;

    const orgId = c.req.param("orgId");
    const domainId = c.req.param("domainId");
    const body = await readJsonBody(c);

    const org = cs.organizations.findOneBy("clerk_id", orgId);
    if (!org) return clerkError(c, 404, "RESOURCE_NOT_FOUND", "Organization not found");

    const domain = findOrganizationDomain(cs, orgId, domainId);
    if (!domain) return clerkError(c, 404, "RESOURCE_NOT_FOUND", "Domain not found");

    const now = nowUnix();
    const patch: Partial<ClerkOrganizationDomain> = { updated_at_unix: now };

    if (body.enrollment_mode !== undefined) {
      const enrollmentModeInput: unknown = body.enrollment_mode;
      if (!isEnrollmentMode(enrollmentModeInput)) {
        return clerkError(
          c,
          422,
          "INVALID_REQUEST_BODY",
          `enrollment_mode must be one of ${ENROLLMENT_MODES.join(", ")}`,
        );
      }
      patch.enrollment_mode = enrollmentModeInput;
    }

    if (body.verified !== undefined) {
      const verifiedInput: unknown = body.verified;
      if (typeof verifiedInput !== "boolean") {
        return clerkError(c, 422, "INVALID_REQUEST_BODY", "verified must be a boolean");
      }
      patch.verified = verifiedInput;
      patch.verified_at_unix = verifiedInput ? (domain.verified_at_unix ?? now) : null;
    }

    const updated = cs.organizationDomains.update(domain.id, patch);
    if (!updated) return clerkError(c, 404, "RESOURCE_NOT_FOUND", "Domain not found");

    return c.json(organizationDomainResponse(updated), 200);
  });

  app.delete("/v1/organizations/:orgId/domains/:domainId", (c) => {
    const auth = requireSecretKey(c, tokenMap);
    if (isAuthResponse(auth)) return auth;

    const orgId = c.req.param("orgId");
    const domainId = c.req.param("domainId");
    const org = cs.organizations.findOneBy("clerk_id", orgId);
    if (!org) return clerkError(c, 404, "RESOURCE_NOT_FOUND", "Organization not found");

    const domain = findOrganizationDomain(cs, orgId, domainId);
    if (!domain) return clerkError(c, 404, "RESOURCE_NOT_FOUND", "Domain not found");

    cs.organizationDomains.delete(domain.id);

    return c.json({ object: "organization_domain", id: domain.domain_id, deleted: true }, 200);
  });
}
