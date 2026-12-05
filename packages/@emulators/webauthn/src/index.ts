import type { AppEnv, ContentfulStatusCode, Context, ServicePlugin, Store } from "@emulators/core";
import { renderWebAuthnInspector, type WebAuthnInspectorTab } from "./inspector.js";
import { relyingParty, setWebAuthnConfig, WebAuthnError } from "./relying-party.js";

export { createVirtualAuthenticator } from "./authenticator.js";
export type { AuthenticatorKind, VirtualAuthenticator } from "./authenticator.js";
export { WebAuthnError } from "./relying-party.js";
export type { Passkey, WebAuthnErrorCode, WebAuthnSeedConfig } from "./relying-party.js";

/** Renders every WebAuthn error in the emulator's error envelope. */
export function formatError(error: unknown, c: Context<AppEnv>, status: number): Response {
  if (error instanceof WebAuthnError) {
    return c.json({ error: { code: error.code, message: error.message } }, error.status as ContentfulStatusCode);
  }
  if (status === 404) {
    return c.json({ error: { code: "not_found", message: "Not Found" } }, 404);
  }
  if (error instanceof SyntaxError) {
    return c.json({ error: { code: "invalid_request", message: "Problems parsing JSON" } }, 400);
  }
  const message = error instanceof Error ? error.message : "Internal Server Error";
  return c.json({ error: { code: "internal_error", message } }, 500);
}

/** Applies a seed `webauthn` block, validated so a bad relying party fails at startup. */
export function seedFromConfig(store: Store, baseUrl: string, config?: unknown): void {
  setWebAuthnConfig(store, baseUrl, config);
}

async function readJsonBody(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  if (text.trim().length === 0) {
    return {};
  }
  const body: unknown = JSON.parse(text);
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new WebAuthnError("invalid_request", "Request body must be a JSON object.");
  }
  return body as Record<string, unknown>;
}

/** The WebAuthn relying party emulator plugin. */
export const webauthnPlugin: ServicePlugin = {
  name: "webauthn",
  rateLimit: false,
  formatError,
  register(app, store, _webhooks, baseUrl, _tokenMap, options) {
    const rp = relyingParty(store, baseUrl, options?.baseUrlDerived === true);

    app.get("/", (c) => {
      rp.assertAllowedOrigin(c.req.header("origin"));
      c.header("Content-Security-Policy", "frame-ancestors 'none'");
      c.header("X-Frame-Options", "DENY");
      const tab: WebAuthnInspectorTab = c.req.query("tab") === "try" ? "try" : "credentials";
      let rpId = "";
      let configError: string | undefined;
      try {
        rpId = rp.rpId();
      } catch (error) {
        const reason = error instanceof Error ? error.message : "The relying party ID is not available.";
        configError = `${reason} Set webauthn.rp_id in the seed config to use the inspector.`;
      }
      const credentials = tab === "credentials" && configError === undefined ? rp.credentials() : [];
      return c.html(renderWebAuthnInspector({ tab, credentials, rpId, error: configError }));
    });

    app.post("/register/options", async (c) => {
      rp.assertAllowedRequest(c.req.raw);
      const body = await readJsonBody(c);
      const options = await rp.startRegistration(body.username as string);
      return c.json(options, 200);
    });

    app.post("/register/verify", async (c) => {
      rp.assertAllowedRequest(c.req.raw);
      const body = await readJsonBody(c);
      return c.json(await rp.finishRegistration(body), 200);
    });

    app.post("/authenticate/options", async (c) => {
      rp.assertAllowedRequest(c.req.raw);
      const body = await readJsonBody(c);
      const username = body.username === undefined ? undefined : (body.username as string);
      return c.json(await rp.startAuthentication(username), 200);
    });

    app.post("/authenticate/verify", async (c) => {
      rp.assertAllowedRequest(c.req.raw);
      const body = await readJsonBody(c);
      return c.json(await rp.finishAuthentication(body), 200);
    });

    app.get("/credentials", (c) => {
      rp.assertAllowedRequest(c.req.raw);
      return c.json({ credentials: rp.credentials() }, 200);
    });

    app.delete("/credentials/:id", (c) => {
      rp.assertAllowedRequest(c.req.raw);
      rp.remove(c.req.param("id"));
      return c.body(null, 204);
    });
  },
};

export default webauthnPlugin;
