import type { Context, RouteContext } from "@emulators/core";
import { isPlainObject, readJsonBody, requestError } from "../helpers.js";
import { ExpoConfigError, parseConfig } from "../rules.js";
import { applyConfig, getConfig, getExpoStore, getSeedConfig, setConfig } from "../store.js";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function addressOf(origin: string): { hostname: string; port: string } | null {
  try {
    const url = new URL(origin);
    return { hostname: url.hostname.toLowerCase(), port: url.port };
  } catch {
    return null;
  }
}

/**
 * Browsers send `Origin` on cross-site requests, so a page on another site must
 * not reset or reprogram a developer's emulator. Loopback names count as one site.
 */
function crossSite(c: Context): boolean {
  const origin = c.req.header("origin");
  if (!origin) return false;
  const caller = addressOf(origin);
  const target = new URL(c.req.url);
  const host = c.req.header("host") ?? target.host;
  const addressed = addressOf(`${target.protocol}//${host}`);
  if (!caller || !addressed) return true;
  if (caller.port !== addressed.port) return true;
  if (caller.hostname === addressed.hostname) return false;
  return !(LOOPBACK_HOSTS.has(caller.hostname) && LOOPBACK_HOSTS.has(addressed.hostname));
}

export function controlRoutes(ctx: RouteContext): void {
  const { app, store } = ctx;
  const es = () => getExpoStore(store);

  app.use("/_expo/*", async (c, next) => {
    if (crossSite(c)) {
      return requestError(c, 403, "FORBIDDEN", "Cross-origin requests are not allowed on control routes.");
    }
    await next();
  });

  /** Messages the service accepted or refused, oldest first. Filters: token, title, body (substring), status. */
  app.get("/_expo/messages", (c) => {
    const token = c.req.query("token");
    const title = c.req.query("title");
    const body = c.req.query("body");
    const status = c.req.query("status");
    const data = es()
      .messages.all()
      .filter((record) => {
        if (token !== undefined && record.token !== token) return false;
        if (title !== undefined && !String(record.message.title ?? "").includes(title)) return false;
        if (body !== undefined && !String(record.message.body ?? "").includes(body)) return false;
        if (status !== undefined && record.ticket.status !== status) return false;
        return true;
      });
    return c.json({ data });
  });

  /** Every call to a data route, oldest first, including the rejected ones. */
  app.get("/_expo/requests", (c) => c.json({ data: es().requests.all() }));

  app.get("/_expo/rules", (c) => c.json({ data: getConfig(store).rules }));

  /** Replaces the failure rules and zeroes their hit counts; devices, ids, and the call record stay. */
  app.put("/_expo/rules", async (c) => {
    const body = await readJsonBody(c);
    if (!body.ok) return requestError(c, body.status, body.code, body.message);
    const value = body.value;
    if (!isPlainObject(value) || !Array.isArray(value.failures)) {
      return requestError(c, 400, "VALIDATION_ERROR", 'Body must be {"failures": [...]}');
    }
    try {
      const parsed = parseConfig({ failures: value.failures });
      store.setData("expo.hits", {});
      setConfig(store, { ...getConfig(store), rules: parsed.rules });
    } catch (error) {
      if (error instanceof ExpoConfigError) return requestError(c, 400, "VALIDATION_ERROR", error.message);
      throw error;
    }
    return c.json({ data: getConfig(store).rules });
  });

  /** Registers or updates a device; `registered: false` makes later receipts report DeviceNotRegistered. */
  app.post("/_expo/devices", async (c) => {
    const body = await readJsonBody(c);
    if (!body.ok) return requestError(c, body.status, body.code, body.message);
    try {
      const parsed = parseConfig({ devices: [body.value] });
      const device = parsed.devices[0];
      const existing = es().devices.findOneBy("token", device.token);
      const saved = existing ? es().devices.update(existing.id, device) : es().devices.insert(device);
      return c.json({ data: saved }, existing ? 200 : 201);
    } catch (error) {
      if (error instanceof ExpoConfigError) return requestError(c, 400, "VALIDATION_ERROR", error.message);
      throw error;
    }
  });

  /** Clears the call record and hit counts and restores seeded devices, rules, and ids. */
  app.post("/_expo/reset", (c) => {
    applyConfig(store, getSeedConfig(store));
    return c.json({ data: { reset: true } });
  });
}
