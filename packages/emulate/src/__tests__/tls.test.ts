import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createEmulator, defineEmulator, type TlsOptions } from "../api.js";
import { resolveBaseUrl } from "../base-url.js";
import { projectStartCommand } from "../commands/project-start.js";
import { loadTlsOptions } from "../tls.js";

const counter = defineEmulator({
  name: "counter",
  state: () => ({ count: 0 }),
  setup({ app, state }) {
    app.get("/", (c) => c.json(state));
  },
});

let certificateDirectory: string;
let certPath: string;
let keyPath: string;

async function generateCertificate(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "emulate-tls-"));
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      "key.pem",
      "-out",
      "cert.pem",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ],
    { cwd: directory, stdio: "ignore" },
  );
  return directory;
}

function httpsGet(baseUrl: string): Promise<{ status: number; body: string }> {
  const url = new URL(baseUrl);
  return new Promise((resolveRequest, reject) => {
    const request = httpsRequest(
      {
        host: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        agent: false,
        rejectUnauthorized: false,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolveRequest({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
        );
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    request.end();
  });
}

async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number };
  await new Promise<void>((done, fail) => server.close((error) => (error ? fail(error) : done())));
  return port;
}

beforeAll(async () => {
  certificateDirectory = await generateCertificate();
  certPath = join(certificateDirectory, "cert.pem");
  keyPath = join(certificateDirectory, "key.pem");
});

afterAll(async () => {
  await rm(certificateDirectory, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubEnv("EMULATE_BASE_URL", "");
  vi.stubEnv("PORTLESS_URL", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("resolveBaseUrl protocol", () => {
  it("advertises the https scheme the listener serves", () => {
    expect(resolveBaseUrl({ service: "github", port: 8443, protocol: "https" })).toBe("https://localhost:8443");
    expect(resolveBaseUrl({ service: "github", port: 4000 })).toBe("http://localhost:4000");
    expect(resolveBaseUrl({ service: "github", port: 4000, protocol: "http" })).toBe("http://localhost:4000");
  });

  it("keeps an explicit base URL whatever the listener scheme is", () => {
    expect(
      resolveBaseUrl({
        service: "github",
        port: 4000,
        protocol: "https",
        baseUrl: "https://{service}.proxy.example.test",
      }),
    ).toBe("https://github.proxy.example.test");
    expect(
      resolveBaseUrl({
        service: "github",
        port: 4000,
        protocol: "https",
        baseUrl: "http://{service}.proxy.example.test",
      }),
    ).toBe("http://github.proxy.example.test");
  });
});

describe("loadTlsOptions", () => {
  it("returns undefined when neither flag is given", () => {
    expect(loadTlsOptions({})).toBeUndefined();
    expect(loadTlsOptions({ portless: true })).toBeUndefined();
  });

  it("reads the certificate and key PEM files", () => {
    const tls = loadTlsOptions({ tlsCert: certPath, tlsKey: keyPath });
    expect(tls?.cert.toString()).toContain("BEGIN CERTIFICATE");
    expect(tls?.key.toString()).toContain("PRIVATE KEY");
  });

  it.each([{ tlsCert: "cert.pem" }, { tlsKey: "key.pem" }])("rejects a half pair: %o", (options) => {
    expect(() => loadTlsOptions(options)).toThrow("Both --tls-cert and --tls-key must be provided to enable HTTPS.");
  });

  it("reports a certificate file that does not exist", () => {
    const missing = resolve(certificateDirectory, "missing.pem");
    expect(() => loadTlsOptions({ tlsCert: missing, tlsKey: keyPath })).toThrow(
      `TLS certificate file not found: ${missing}`,
    );
  });

  it("reports a key path that is a directory", () => {
    expect(() => loadTlsOptions({ tlsCert: certPath, tlsKey: certificateDirectory })).toThrow(
      /^Failed to read TLS key file /,
    );
  });

  it("rejects portless with native TLS", () => {
    expect(() => loadTlsOptions({ tlsCert: certPath, tlsKey: keyPath, portless: true })).toThrow(
      "--portless cannot be combined with --tls-cert and --tls-key because portless terminates HTTPS and proxies HTTP to the local listener.",
    );
  });

  it("keeps an explicit base URL compatible with native TLS", () => {
    const tls = loadTlsOptions({
      tlsCert: certPath,
      tlsKey: keyPath,
      baseUrl: "https://github.proxy.example.test",
    });
    expect(tls?.cert.toString()).toContain("BEGIN CERTIFICATE");
    expect(loadTlsOptions({ tlsCert: certPath, tlsKey: keyPath, baseUrl: "http://localhost:4000" })).toBeDefined();
  });
});

describe("createEmulator TLS", () => {
  it.each(["builtin", "custom"])("serves a %s emulator over HTTPS", async (kind) => {
    const tls = loadTlsOptions({ tlsCert: certPath, tlsKey: keyPath })!;
    const emulator =
      kind === "builtin"
        ? await createEmulator({ service: "resend", port: 0, tls })
        : await createEmulator({ service: counter, port: 0, tls });
    try {
      expect(emulator.url).toMatch(/^https:\/\/localhost:\d+$/);
      const response = await httpsGet(`${emulator.url}${kind === "builtin" ? "/inbox" : "/"}`);
      expect(response.status).toBe(200);
      if (kind === "custom") expect(JSON.parse(response.body)).toEqual({ count: 0 });
    } finally {
      await emulator.close();
    }
  });

  it("rejects incomplete programmatic tls material", async () => {
    await expect(createEmulator({ service: "resend", port: 0, tls: { cert: "", key: "key" } })).rejects.toThrow(
      "tls requires both cert and key PEM material to enable HTTPS.",
    );
    await expect(createEmulator({ service: "resend", port: 0, tls: { cert: "cert", key: "" } })).rejects.toThrow(
      "tls requires both cert and key PEM material to enable HTTPS.",
    );
    await expect(createEmulator({ service: "resend", port: 0, tls: { cert: "cert" } as TlsOptions })).rejects.toThrow(
      "tls requires both cert and key PEM material to enable HTTPS.",
    );
  });
});

describe("projectStartCommand TLS", () => {
  it("serves a project over HTTPS from --tls-cert and --tls-key", async () => {
    const directory = await mkdtemp(join(tmpdir(), "emulate-tls-project-"));
    const port = await unusedPort();
    const config = join(directory, "config.json");
    await writeFile(config, JSON.stringify({ services: { mail: { emulator: "resend", port } } }));
    let run: { close(): Promise<void> } | undefined;
    try {
      run = await projectStartCommand({ port, config, tlsCert: certPath, tlsKey: keyPath });
      const response = await httpsGet(`https://localhost:${port}/inbox`);
      expect(response.status).toBe(200);
    } finally {
      await run?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects portless together with TLS before starting listeners", async () => {
    await expect(
      projectStartCommand({ port: 4000, service: "resend", portless: true, tlsCert: certPath, tlsKey: keyPath }),
    ).rejects.toThrow("--portless cannot be combined with --tls-cert and --tls-key");
  });
});
