import { createAdapterRuntime, createServer } from "@emulators/core";
import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/server";
import { describe, expect, it } from "vitest";
import { createVirtualAuthenticator, seedFromConfig, webauthnPlugin, type Passkey } from "../index.js";

const baseUrl = "http://localhost:4015";
const rpId = "localhost";
const mountedUrl = "http://localhost:3000/api/webauthn";
const mountedOrigin = "http://localhost:3000";

type App = ReturnType<typeof createServer>["app"];

function createApp(): App {
  const server = createServer(webauthnPlugin, { baseUrl });
  seedFromConfig(server.store, baseUrl, { rp_id: rpId });
  return server.app;
}

function post(app: App, path: string, body?: unknown): Promise<Response> {
  return app.request(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function getHtml(app: App, path: string): Promise<string> {
  const response = await app.request(`${baseUrl}${path}`);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type") ?? "").toContain("text/html");
  return response.text();
}

async function register(app: App, username: string): Promise<Passkey> {
  const optionsResponse = await post(app, "/register/options", { username });
  expect(optionsResponse.status).toBe(200);
  const options = (await optionsResponse.json()) as PublicKeyCredentialCreationOptionsJSON;
  const authenticator = createVirtualAuthenticator(baseUrl);
  const registration = await authenticator.create(options);
  const verified = await post(app, "/register/verify", registration);
  expect(verified.status).toBe(200);
  return (await verified.json()) as Passkey;
}

function expectSharedShell(html: string): void {
  expect(html).toContain('class="emu-bar"');
  expect(html).toContain('class="powered-by"');
  expect((html.match(/<style\b/gi) ?? []).length).toBe(1);
  expect((html.match(/<!DOCTYPE html>/gi) ?? []).length).toBe(1);
}

interface ErrorEnvelope {
  error: { code: string };
}

function expectFramingHeaders(response: Response): void {
  expect(response.headers.get("content-security-policy") ?? "").toContain("frame-ancestors 'none'");
  expect(response.headers.get("x-frame-options")).toBe("DENY");
}

function resolveMountedEndpoint(href: string, part: string): string {
  const base = new URL(href);
  base.search = "";
  base.hash = "";
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const target = new URL(part, base);
  if (target.origin !== base.origin) throw new Error("Refused off-origin request.");
  return target.toString();
}

describe("webauthn inspector", () => {
  it("renders the empty credentials view from the shared shell", async () => {
    const app = createApp();

    for (const path of ["/", "/?tab=credentials"]) {
      const html = await getHtml(app, path);
      expect(html).toContain("WebAuthn Inspector");
      expect(html).toContain("?tab=credentials");
      expect(html).toContain("?tab=try");
      expect(html).toMatch(/\bclass="(?:[^"]*\s)?empty(?:\s[^"]*)?"/);
      expect(html).toContain('data-rp-id="localhost"');
      expectSharedShell(html);
    }
  });

  it("rejects inspector requests from origins outside the relying party", async () => {
    const app = createApp();

    for (const path of ["/", "/?tab=credentials"]) {
      const response = await app.request(`${baseUrl}${path}`, {
        headers: { Origin: "https://evil.example" },
      });
      expect(response.status).toBe(400);
      const body = (await response.json()) as ErrorEnvelope;
      expect(body.error.code).toBe("origin_not_allowed");
    }
  });

  it("allows local inspector origins and blocks framing", async () => {
    const app = createApp();

    for (const path of ["/", "/?tab=try"]) {
      const response = await app.request(`${baseUrl}${path}`, {
        headers: { Origin: "http://localhost:3000" },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type") ?? "").toContain("text/html");
      expectFramingHeaders(response);
    }
  });

  it("renders a warning when an unseeded IP base URL cannot derive a relying party", async () => {
    const ipBaseUrl = "http://127.0.0.1:4015";
    const server = createServer(webauthnPlugin, { baseUrl: ipBaseUrl });

    for (const path of ["/", "/?tab=try"]) {
      const response = await server.app.request(`${ipBaseUrl}${path}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type") ?? "").toContain("text/html");
      expect(response.headers.get("content-security-policy") ?? "").toContain("frame-ancestors 'none'");
      const html = await response.text();
      expect(html).toContain('data-rp-id=""');
      expect(html).toContain("data-webauthn-error=");
    }
  });

  it("renders registered credentials with escaped usernames and delete controls", async () => {
    const app = createApp();
    const passkey = await register(app, '<script>alert("xss")</script>');

    const html = await getHtml(app, "/?tab=credentials");
    expect(html).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain("multiDevice");
    expect(html).toMatch(/>\s*0\s*</);
    expect(html).toContain(`data-delete-id="${passkey.id}"`);
  });

  it("renders the try-it view with relative ceremony endpoints", async () => {
    const app = createApp();

    const html = await getHtml(app, "/?tab=try");
    expect(html).toMatch(/<input[^>]*(id|name)="username"/);
    expect((html.match(/<button\b/gi) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(html).toMatch(/sign\s*in/i);
    expect(html).toContain('data-rp-id="localhost"');
    expectSharedShell(html);

    const start = html.indexOf('<script type="module">');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = html.indexOf("</script>", start);
    const script = html.slice(start, end === -1 ? undefined : end);
    expect(script).toContain("new URL(location.href)");
    expect(script).toContain("target.origin !== location.origin");
    expect(script).not.toContain("location.pathname");
    expect(script).toContain("register/options");
    expect(script).toContain("authenticate/options");
    expect(script).not.toMatch(/["'`]\/register\/options/);
    expect(script).not.toMatch(/["'`]\/authenticate\/options/);
  });

  it("serves the inspector and JSON ceremonies under a mounted adapter prefix", async () => {
    const runtime = createAdapterRuntime(
      {
        publicUrl: mountedOrigin,
        services: {
          webauthn: { emulator: { plugin: webauthnPlugin, seedFromConfig }, seed: { rp_id: rpId } },
        },
      },
      (mountPath, service) => `${mountPath}/${service}`,
    );

    const mountedFetch = (pathname: string, search = "", init?: RequestInit): Promise<Response> => {
      const segments = ["webauthn", ...pathname.split("/").filter(Boolean)];
      return runtime.handle(new Request(`${mountedUrl}${pathname}${search}`, init), segments, "/api");
    };

    try {
      const fontPaths = new Set<string>();
      for (const pathname of ["", "/"]) {
        for (const search of ["", "?tab=try"]) {
          const response = await mountedFetch(pathname, search);
          expect(response.status).toBe(200);
          expect(response.headers.get("content-type") ?? "").toContain("text/html");
          const html = await response.text();
          expect(html).toContain('data-rp-id="localhost"');
          for (const match of html.matchAll(/url\('([^']*_emulate\/fonts\/[^']+)'\)/g)) {
            fontPaths.add(match[1]);
          }
        }
      }

      expect(fontPaths.size).toBeGreaterThan(0);
      for (const fontPath of fontPaths) {
        expect(fontPath.startsWith("/api/webauthn/_emulate/fonts/")).toBe(true);
        const segments = fontPath.split("/").filter(Boolean).slice(1);
        const response = await runtime.handle(new Request(new URL(fontPath, mountedOrigin)), segments, "/api");
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type") ?? "").toContain("font/woff2");
        expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
      }

      for (const href of [`${mountedOrigin}/api/webauthn`, `${mountedOrigin}/api/webauthn/`]) {
        expect(resolveMountedEndpoint(href, "register/options")).toBe(`${mountedUrl}/register/options`);
      }
      expect(resolveMountedEndpoint(`${baseUrl}//attacker.example?tab=try`, "authenticate/verify")).toBe(
        `${baseUrl}//attacker.example/authenticate/verify`,
      );
      expect(() => resolveMountedEndpoint(`${baseUrl}/?tab=try`, "https://attacker.example/verify")).toThrow(
        "Refused off-origin request.",
      );

      const json = { "content-type": "application/json" };
      const optionsResponse = await mountedFetch("/register/options", "", {
        method: "POST",
        headers: json,
        body: JSON.stringify({ username: "mounted-user" }),
      });
      expect(optionsResponse.status).toBe(200);
      const options = (await optionsResponse.json()) as PublicKeyCredentialCreationOptionsJSON;

      const authenticator = createVirtualAuthenticator(mountedUrl);
      const registration = await authenticator.create(options);
      const registered = await mountedFetch("/register/verify", "", {
        method: "POST",
        headers: json,
        body: JSON.stringify(registration),
      });
      expect(registered.status).toBe(200);
      const passkey = (await registered.json()) as Passkey;
      expect(passkey.username).toBe("mounted-user");

      const requestResponse = await mountedFetch("/authenticate/options", "", {
        method: "POST",
        headers: json,
        body: "{}",
      });
      expect(requestResponse.status).toBe(200);
      const requestOptions = (await requestResponse.json()) as PublicKeyCredentialRequestOptionsJSON;

      const assertion = await authenticator.get(requestOptions);
      const authenticated = await mountedFetch("/authenticate/verify", "", {
        method: "POST",
        headers: json,
        body: JSON.stringify(assertion),
      });
      expect(authenticated.status).toBe(200);
      const result = (await authenticated.json()) as Passkey;
      expect(result.id).toBe(passkey.id);
      expect(result.sign_count).toBe(0);
    } finally {
      await runtime.close();
    }
  });
});
