/** Default number of exchanges a recorder keeps before evicting the oldest. */
export const DEFAULT_MAX_REQUESTS = 100;
/** Largest number of exchanges a recorder can be configured to keep. */
export const MAX_REQUESTS_LIMIT = 1000;
/** Default number of bytes read from a body for a recorded preview. */
export const DEFAULT_MAX_BODY_BYTES = 8192;
/** Largest body preview size a recorder can be configured to keep. */
export const MAX_BODY_BYTES_LIMIT = 65536;

const SENSITIVE_KEYS = [
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "password",
  "secret",
  "token",
  "credential",
  "signature",
  "api_key",
  "apikey",
  "private_key",
];

const SENSITIVE_SUFFIX = /(?:^|_)(?:token|secret|password|api_key|private_key|cookie|credential|signature)$/;

const SENSITIVE_QUERY_KEYS = new Set(["code"]);

const URL_HEADERS = new Set(["location", "link", "referer"]);

const URL_PATTERN = /https?:\/\/[^\s"'<>]+/gi;

const LINK_TARGET_PATTERN = /<([^>]+)>/g;

const ABSOLUTE_URL_PREFIX = /^https?:\/\//i;

/** Masks secret field names and values in headers, query strings, and parsed bodies. */
export interface Redactor {
  /** Number of bytes kept from any single header value or body preview. */
  readonly maxBodyBytes: number;
  /** True when a field name holds a credential, such as `authorization` or `client_secret`. */
  isSensitiveKey(key: string): boolean;
  /** Returns a copy of a parsed JSON value with every sensitive field replaced by `[redacted]`. */
  redactValue(value: unknown): unknown;
  /** Returns a copy of headers with sensitive values replaced by `[redacted]` and URLs in location, link, and referer values scrubbed. */
  redactHeaders(headers: Headers): Record<string, string>;
  /** Returns the path and query of a URL with sensitive query values replaced by `[redacted]`. */
  redactPath(url: URL): string;
  /** Returns a full URL safe to print, without credentials and with sensitive query values redacted. */
  redactUrl(url: string | URL): string;
}

/** Clamps a request history limit to the supported range. */
export function clampMaxRequests(value: number | undefined): number {
  return clampLimit(value, DEFAULT_MAX_REQUESTS, 1, MAX_REQUESTS_LIMIT);
}

/** Clamps a body preview size to the supported range. */
export function clampMaxBodyBytes(value: number | undefined): number {
  return clampLimit(value, DEFAULT_MAX_BODY_BYTES, 0, MAX_BODY_BYTES_LIMIT);
}

function clampLimit(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(Math.floor(value), max));
}

/** Builds a redactor over the built-in secret names plus any service-specific field names. */
export function createRedactor(extraKeys: readonly string[] = [], maxBodyBytes = DEFAULT_MAX_BODY_BYTES): Redactor {
  const sensitive = new Set<string>(SENSITIVE_KEYS);
  for (const key of extraKeys) sensitive.add(key.toLowerCase());
  const limit = clampMaxBodyBytes(maxBodyBytes);

  function isSensitiveKey(key: string): boolean {
    if (sensitive.has(key.toLowerCase())) return true;
    const normalized = key
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .replace(/[-\s]/g, "_")
      .toLowerCase();
    return sensitive.has(normalized) || SENSITIVE_SUFFIX.test(normalized);
  }

  function isSensitiveQueryKey(key: string): boolean {
    return isSensitiveKey(key) || SENSITIVE_QUERY_KEYS.has(key.toLowerCase());
  }

  function redactFragment(hash: string): string {
    if (!hash || hash === "#") return hash;
    const raw = hash.slice(1);
    if (!raw.includes("=")) return hash;
    const params = new URLSearchParams(raw);
    let changed = false;
    for (const key of [...params.keys()]) {
      if (isSensitiveQueryKey(key)) {
        params.set(key, "[redacted]");
        changed = true;
      }
    }
    return changed ? `#${params.toString()}` : hash;
  }

  function redactValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(redactValue);
    if (typeof value === "string") {
      if (ABSOLUTE_URL_PREFIX.test(value) && (value.includes("?") || value.includes("@") || value.includes("#"))) {
        try {
          return redactUrl(value);
        } catch {
          return "[redacted-url]";
        }
      }
      if (value.startsWith("//") && (value.includes("?") || value.includes("@") || value.includes("#"))) {
        try {
          const parsed = new URL(`https:${value}`);
          parsed.username = "";
          parsed.password = "";
          return `//${parsed.host}${redactPath(parsed)}${redactFragment(parsed.hash)}`;
        } catch {
          return "[redacted-url]";
        }
      }
      if (value.startsWith("/") && !value.startsWith("//") && (value.includes("?") || value.includes("#"))) {
        return redactUrlOrRelative(value);
      }
      return value;
    }
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, isSensitiveKey(key) ? "[redacted]" : redactValue(item)]),
    );
  }

  function redactUrlOrRelative(target: string): string {
    const trimmed = target.trim();
    if (ABSOLUTE_URL_PREFIX.test(trimmed)) {
      try {
        return redactUrl(trimmed);
      } catch {
        return "[redacted-url]";
      }
    }
    if (trimmed.startsWith("//")) {
      try {
        const parsed = new URL(`https:${trimmed}`);
        parsed.username = "";
        parsed.password = "";
        return `//${parsed.host}${redactPath(parsed)}${redactFragment(parsed.hash)}`;
      } catch {
        return "[redacted-url]";
      }
    }
    if (trimmed.startsWith("#")) return redactFragment(trimmed);
    if (trimmed.startsWith("/") || trimmed.includes("?") || trimmed.includes("#")) {
      try {
        const parsed = new URL(trimmed, "http://placeholder.invalid");
        return `${redactPath(parsed)}${redactFragment(parsed.hash)}`;
      } catch {
        return "[redacted-url]";
      }
    }
    return target;
  }

  function redactUrlHeader(headerName: string, value: string): string {
    if (headerName === "link") {
      return value.replace(LINK_TARGET_PATTERN, (_, target: string) => `<${redactUrlOrRelative(target)}>`);
    }
    const trimmed = value.trim();
    if (
      ABSOLUTE_URL_PREFIX.test(trimmed) ||
      trimmed.startsWith("/") ||
      trimmed.startsWith("#") ||
      trimmed.includes("?") ||
      trimmed.includes("#")
    ) {
      return redactUrlOrRelative(trimmed);
    }
    return value.replace(URL_PATTERN, (match) => redactUrlOrRelative(match));
  }

  function redactHeaders(headers: Headers): Record<string, string> {
    return Object.fromEntries(
      [...headers].map(([key, value]): [string, string] => {
        if (isSensitiveKey(key)) return [key, "[redacted]"];
        const lower = key.toLowerCase();
        const safe = URL_HEADERS.has(lower) ? redactUrlHeader(lower, value) : value;
        return [key, safe.slice(0, limit)];
      }),
    );
  }

  function redactPath(url: URL): string {
    const safe = new URL(url);
    for (const key of [...safe.searchParams.keys()]) {
      if (isSensitiveQueryKey(key)) safe.searchParams.set(key, "[redacted]");
    }
    return `${safe.pathname}${safe.search}`;
  }

  function redactUrl(url: string | URL): string {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    return `${parsed.origin}${redactPath(parsed)}${redactFragment(parsed.hash)}`;
  }

  return { maxBodyBytes: limit, isSensitiveKey, redactValue, redactHeaders, redactPath, redactUrl };
}
