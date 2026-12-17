import type { Context, RouteContext, Store } from "@emulators/core";
import type { MicrosoftOrganization } from "../entities.js";
import { getMicrosoftStore, type MicrosoftStore } from "../store.js";
import { bearerToken, canonicalScope, findAccessToken } from "../tokens.js";

const DEFAULT_DISPLAY_NAME = "Default Directory";
const BASIC_SCOPES = ["user.read"];
const FULL_SCOPES = [
  "organization.read.all",
  "directory.read.all",
  "organization.readwrite.all",
  "directory.readwrite.all",
];
/** The only properties `User.Read` can read; Graph returns the rest as null. */
const BASIC_PROPERTIES = new Set(["id", "displayName", "verifiedDomains"]);

type Access = "basic" | "full";

function graphError(c: Context, status: 400 | 401 | 403, code: string, message: string): Response {
  return c.json({ error: { code, message } }, status);
}

/**
 * Resolves the caller's tenant and how much of the organization it may read. Only tokens
 * this emulator issued are accepted, as on the mail routes.
 */
function grantedAccess(c: Context, ms: MicrosoftStore, store: Store): { tenantId: string; access: Access } | Response {
  const presented = bearerToken(c);
  if (!presented) return graphError(c, 401, "InvalidAuthenticationToken", "Access token is empty.");
  const token = findAccessToken(store, presented);
  if (!token) return graphError(c, 401, "InvalidAuthenticationToken", "The access token is invalid.");

  let granted: string[] = token.scopes;
  if (token.tokenType === "application") {
    const client = ms.oauthClients.findOneBy("client_id", token.clientId);
    granted = client?.app_roles ?? [];
  }
  const canonical = granted.map(canonicalScope);
  if (FULL_SCOPES.some((scope) => canonical.includes(scope))) return { tenantId: token.tenantId, access: "full" };
  if (token.tokenType === "delegated" && BASIC_SCOPES.some((scope) => canonical.includes(scope))) {
    return { tenantId: token.tenantId, access: "basic" };
  }
  return graphError(c, 403, "Authorization_RequestDenied", "Insufficient privileges to complete the operation.");
}

/** Every tenant has exactly one organization, so one the seed did not name is created on first read. */
function organizationFor(ms: MicrosoftStore, tenantId: string): MicrosoftOrganization {
  const existing = ms.organizations.findOneBy("tenant_id", tenantId);
  if (existing) return existing;
  return ms.organizations.insert({ tenant_id: tenantId, display_name: DEFAULT_DISPLAY_NAME, verified_domains: [] });
}

/** Without seeded domains, the tenant's verified domains are the email domains of its users. */
function verifiedDomainNames(ms: MicrosoftStore, organization: MicrosoftOrganization): string[] {
  if (organization.verified_domains.length > 0) return organization.verified_domains;
  const domains = ms.users
    .all()
    .filter((user) => user.tenant_id === organization.tenant_id)
    .map((user) => user.email.slice(user.email.lastIndexOf("@") + 1).toLowerCase());
  return [...new Set(domains)];
}

function formatOrganization(
  ms: MicrosoftStore,
  organization: MicrosoftOrganization,
  access: Access,
): Record<string, unknown> {
  const resource: Record<string, unknown> = {
    id: organization.tenant_id,
    deletedDateTime: null,
    businessPhones: [],
    city: null,
    country: null,
    countryLetterCode: null,
    createdDateTime: organization.created_at,
    displayName: organization.display_name,
    marketingNotificationEmails: [],
    postalCode: null,
    preferredLanguage: null,
    securityComplianceNotificationMails: [],
    securityComplianceNotificationPhones: [],
    state: null,
    street: null,
    technicalNotificationMails: [],
    tenantType: "AAD",
    verifiedDomains: verifiedDomainNames(ms, organization).map((name, index) => ({
      capabilities: "Email, OfficeCommunicationsOnline",
      isDefault: index === 0,
      isInitial: name.endsWith(".onmicrosoft.com"),
      name,
      type: "Managed",
    })),
  };
  if (access === "basic") {
    for (const key of Object.keys(resource)) {
      if (!BASIC_PROPERTIES.has(key)) resource[key] = null;
    }
  }
  return resource;
}

export function organizationRoutes({ app, store, baseUrl }: RouteContext): void {
  const ms = getMicrosoftStore(store);

  app.get("/v1.0/organization", (c) => {
    const granted = grantedAccess(c, ms, store);
    if (granted instanceof Response) return granted;

    const resource = formatOrganization(ms, organizationFor(ms, granted.tenantId), granted.access);
    const raw = new URL(c.req.url).searchParams.get("$select");
    if (!raw?.trim()) {
      return c.json({ "@odata.context": `${baseUrl}/v1.0/$metadata#organization`, value: [resource] });
    }

    const properties = new Map(Object.keys(resource).map((key) => [key.toLowerCase(), key]));
    const selected: Record<string, unknown> = {};
    for (const requested of raw.split(",").map((value) => value.trim())) {
      const key = properties.get(requested.toLowerCase());
      if (!key) {
        return graphError(
          c,
          400,
          "Request_BadRequest",
          `Could not find a property named '${requested}' on type 'microsoft.graph.organization'.`,
        );
      }
      selected[key] = resource[key];
    }
    return c.json({
      "@odata.context": `${baseUrl}/v1.0/$metadata#organization(${Object.keys(selected).join(",")})`,
      value: [selected],
    });
  });
}
