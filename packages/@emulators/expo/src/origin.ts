import { isIP } from "node:net";
import type { Context, RouteContext } from "@emulators/core";
import { requestError } from "./helpers.js";

/** Names that mean this machine, in every spelling a browser may send. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Who sent a request, judged from its Origin header: a client that is not a browser page, one of the emulator's own
 * pages, another page served on this machine, or any other website.
 */
export type Caller = "direct" | "same-origin" | "local" | "foreign" | "untrusted-host";

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/**
 * Whether a request was addressed to this machine: a loopback name, any loopback subdomain, an IP literal, or the
 * configured host. Any other DNS name is how a rebound website reaches the emulator, so it is never trusted.
 */
function trustedHostname(hostname: string, configuredHost: string | undefined): boolean {
  return (
    LOOPBACK_HOSTS.has(hostname) ||
    hostname.endsWith(".localhost") ||
    isIP(hostname.replace(/^\[|\]$/g, "")) !== 0 ||
    hostname === configuredHost
  );
}

/** Reduces an origin to scheme, host, and port, with every loopback name written as localhost. */
function originKey(url: URL): string {
  const host = LOOPBACK_HOSTS.has(url.hostname) ? "localhost" : url.hostname;
  return `${url.protocol}//${host}:${url.port}`;
}

/**
 * Classifies a request from where it was addressed and its Origin. The service's own origins are the address the
 * request was sent to and, when it parses, the configured base URL. The request authority is judged for every caller,
 * because a browser omits the Origin header on same-origin reads, so a DNS rebinding page can read a GET response
 * without ever sending one.
 */
export function callerOf(c: Context, configured: URL | undefined): Caller {
  const url = new URL(c.req.url);
  const authority = c.req.header("host") ?? url.host;
  const addressed = parseUrl(`${url.protocol}//${authority}`);
  if (!addressed || !trustedHostname(addressed.hostname, configured?.hostname)) return "untrusted-host";

  const origin = c.req.header("origin");
  if (!origin) return "direct";

  const parsed = parseUrl(origin);
  if (!parsed) return "foreign";
  const key = originKey(parsed);
  if (key === originKey(addressed) || (configured !== undefined && key === originKey(configured))) return "same-origin";
  return LOOPBACK_HOSTS.has(parsed.hostname) || parsed.hostname.endsWith(".localhost") ? "local" : "foreign";
}

/** Control routes change what the service does, so only the emulator's own pages may call them. */
function isControlRoute(path: string): boolean {
  return path === "/_expo" || path.startsWith("/_expo/");
}

function refuses(caller: Caller, path: string): boolean {
  if (caller === "untrusted-host" || caller === "foreign") return true;
  return caller === "local" && isControlRoute(path);
}

function refusal(caller: Caller, host: string): string {
  if (caller === "untrusted-host") {
    return `The Expo service does not answer on host "${host}". Start the emulator with --base-url http://${host} to allow it.`;
  }
  return "Cross-origin requests are not allowed on this service. Call it from your app, from a page it serves, or from another page on this machine.";
}

/**
 * Answers CORS from the caller's own origin, never with a wildcard, and refuses browser pages from other websites on
 * every route, preflight included. Requests without an Origin header are answered without CORS headers. A base URL the
 * runtime derived from an incoming request is not a trusted host, because the request that produced it can name any
 * host.
 */
export function originGuard(ctx: RouteContext, baseUrlDerived = false): void {
  const { app } = ctx;
  const configured = baseUrlDerived ? undefined : parseUrl(ctx.baseUrl);

  app.use("*", async (c, next) => {
    const url = new URL(c.req.url);
    const host = c.req.header("host") ?? url.host;
    const caller = callerOf(c, configured);

    if (refuses(caller, url.pathname)) {
      return requestError(c, 403, "FORBIDDEN", refusal(caller, host));
    }

    const origin = c.req.header("origin");
    if (origin === undefined) {
      return c.req.method === "OPTIONS" ? c.body(null, 204) : await next();
    }

    c.header("Access-Control-Allow-Origin", origin);
    c.header("Vary", "Origin");
    if (c.req.method === "OPTIONS") {
      c.header("Access-Control-Allow-Methods", "GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS");
      const requested = c.req.header("access-control-request-headers");
      if (requested) c.header("Access-Control-Allow-Headers", requested);
      c.header("Access-Control-Max-Age", "600");
      return c.body(null, 204);
    }
    await next();
  });
}
