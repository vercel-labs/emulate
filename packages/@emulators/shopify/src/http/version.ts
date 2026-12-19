import { STOREFRONT_SCHEMA_VERSION } from "../storefront/schema.generated.js";

const VALID_VERSION_RE = /^\d{4}-(01|04|07|10)$/;
const SUPPORTED_WINDOW = new Set(["2026-01", "2026-04", "2026-07", "2026-10", "unstable"]);

export function isValidShopifyVersion(version: string): boolean {
  return version === "unstable" || VALID_VERSION_RE.test(version);
}

export function resolveServedApiVersion(requested: string): string {
  if (SUPPORTED_WINDOW.has(requested)) return requested;
  return STOREFRONT_SCHEMA_VERSION;
}
