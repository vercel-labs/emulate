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

const URL_HEADERS = new Set(["location", "link", "referer"]);

const URL_PATTERN = /https?:\/\/[^\s"'<>]+/g;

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

  function redactValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(redactValue);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, isSensitiveKey(key) ? "[redacted]" : redactValue(item)]),
    );
  }

  function redactHeaders(headers: Headers): Record<string, string> {
    return Object.fromEntries(
      [...headers].map(([key, value]): [string, string] => {
        if (isSensitiveKey(key)) return [key, "[redacted]"];
        const safe = URL_HEADERS.has(key.toLowerCase()) ? redactUrls(value) : value;
        return [key, safe.slice(0, limit)];
      }),
    );
  }

  function redactUrls(text: string): string {
    return text.replace(URL_PATTERN, (match) => {
      try {
        return redactUrl(match);
      } catch {
        return "[redacted-url]";
      }
    });
  }

  function redactPath(url: URL): string {
    const safe = new URL(url);
    for (const key of [...safe.searchParams.keys()]) if (isSensitiveKey(key)) safe.searchParams.set(key, "[redacted]");
    return `${safe.pathname}${safe.search}`;
  }

  function redactUrl(url: string | URL): string {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    return `${parsed.origin}${redactPath(parsed)}`;
  }

  return { maxBodyBytes: limit, isSensitiveKey, redactValue, redactHeaders, redactPath, redactUrl };
}
