import { generateKeyPairSync, sign } from "node:crypto";
import { gzipSync } from "node:zlib";
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { Hono } from "@emulators/core";
import { Store } from "@emulators/core";
import { WebhookDispatcher } from "@emulators/core";
import { authMiddleware, createApiErrorHandler, createErrorHandler, type TokenMap } from "@emulators/core";
import { githubPlugin, seedFromConfig, getGitHubStore, type GitHubSeedConfig } from "../index.js";

const base = "http://localhost:4000";
const repoUrl = `${base}/repos/octocat/hello-world`;
const sarifUrlPath = "/code-scanning/sarifs";

function createTestApp(seedConfig?: GitHubSeedConfig) {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map();
  tokenMap.set("test-token", { login: "octocat", id: 1, scopes: ["repo", "user", "admin:org"] });

  const app = new Hono();
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use(
    "*",
    authMiddleware(tokenMap, (appId) => {
      const ghApp = getGitHubStore(store).apps.findOneBy("app_id", appId);
      return ghApp ? { privateKey: ghApp.private_key, slug: ghApp.slug, name: ghApp.name } : null;
    }),
  );
  githubPlugin.register(app as any, store, webhooks, base, tokenMap);
  githubPlugin.seed?.(store, base);
  seedFromConfig(
    store,
    base,
    seedConfig ?? {
      users: [{ login: "octocat" }],
      repos: [{ owner: "octocat", name: "hello-world" }],
    },
  );

  return { app, store, webhooks };
}

function authHeaders(): Record<string, string> {
  return { Authorization: "Bearer test-token" };
}

function jsonHeaders(): Record<string, string> {
  return { ...authHeaders(), "Content-Type": "application/json" };
}

/** The payload GitHub accepts: base64 of a gzipped SARIF 2.1.0 document. */
function sarifPayload(document: unknown = defaultSarif()): string {
  return gzipSync(Buffer.from(JSON.stringify(document), "utf8")).toString("base64");
}

function defaultSarif() {
  return {
    version: "2.1.0",
    runs: [
      {
        tool: { driver: { name: "CodeQL", rules: [] } },
        results: [],
      },
    ],
  };
}

type UploadBody = { commit_sha: string; ref: string; sarif: string };

describe("GitHub code scanning SARIF uploads", () => {
  let app: Hono;

  async function headSha(url = repoUrl): Promise<string> {
    const response = await app.request(`${url}/commits`, { headers: authHeaders() });
    expect(response.status).toBe(200);
    const [head] = (await response.json()) as Array<{ sha: string }>;
    return head.sha;
  }

  async function upload(body: Partial<UploadBody>, url = repoUrl, headers = jsonHeaders()) {
    const commitSha = body.commit_sha ?? (await headSha(url));
    return app.request(`${url}${sarifUrlPath}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ commit_sha: commitSha, ref: "refs/heads/main", sarif: sarifPayload(), ...body }),
    });
  }

  beforeEach(() => {
    app = createTestApp().app;
  });

  it("accepts a gzipped SARIF upload and reports the analysis complete", async () => {
    const created = await upload({});
    expect(created.status).toBe(202);

    const body = (await created.json()) as { id: string; url: string };
    expect(body.id).toMatch(/^[0-9a-f]{40}$/);
    expect(body.url).toBe(`${repoUrl}${sarifUrlPath}/${body.id}`);

    const polled = await app.request(body.url, { headers: authHeaders() });
    expect(polled.status).toBe(200);
    expect(await polled.json()).toEqual({
      processing_status: "complete",
      analyses_url: `${repoUrl}/code-scanning/analyses?sarif_id=${body.id}`,
      errors: [],
    });
  });

  it("treats every upload as its own analysis", async () => {
    const commitSha = await headSha();
    const first = (await (await upload({ commit_sha: commitSha, ref: "refs/heads/main" })).json()) as { id: string };
    const second = (await (await upload({ commit_sha: commitSha, ref: "refs/heads/feature/nested" })).json()) as {
      id: string;
    };

    expect(first.id).not.toBe(second.id);
    expect((await app.request(`${repoUrl}${sarifUrlPath}/${first.id}`, { headers: authHeaders() })).status).toBe(200);
    expect((await app.request(`${repoUrl}${sarifUrlPath}/${second.id}`, { headers: authHeaders() })).status).toBe(200);
  });

  it("keeps uploads scoped to the repository that received them", async () => {
    app = createTestApp({
      users: [{ login: "octocat" }],
      repos: [
        { owner: "octocat", name: "hello-world" },
        { owner: "octocat", name: "other" },
      ],
    }).app;

    const created = (await (await upload({})).json()) as { id: string };

    const other = await app.request(`${base}/repos/octocat/other${sarifUrlPath}/${created.id}`, {
      headers: authHeaders(),
    });
    expect(other.status).toBe(404);

    const unknown = await app.request(`${repoUrl}${sarifUrlPath}/${"0".repeat(40)}`, { headers: authHeaders() });
    expect(unknown.status).toBe(404);

    const unknownRepo = await app.request(`${base}/repos/octocat/missing${sarifUrlPath}/${created.id}`, {
      headers: authHeaders(),
    });
    expect(unknownRepo.status).toBe(404);
  });

  it("rejects uploads that omit a required field or send a partial commit SHA", async () => {
    const commitSha = await headSha();

    for (const [body, message] of [
      [{ ref: "refs/heads/main", sarif: sarifPayload() }, 'Invalid request. "commit_sha" wasn\'t supplied.'],
      [{ commit_sha: commitSha, sarif: sarifPayload() }, 'Invalid request. "ref" wasn\'t supplied.'],
      [{ commit_sha: commitSha, ref: "refs/heads/main" }, 'Invalid request. "sarif" wasn\'t supplied.'],
      [{ commit_sha: commitSha, ref: "   ", sarif: sarifPayload() }, 'Invalid request. "ref" wasn\'t supplied.'],
      [
        { commit_sha: commitSha.slice(0, 7), ref: "refs/heads/main", sarif: sarifPayload() },
        'Invalid request. "commit_sha" is not a full commit SHA.',
      ],
    ] as const) {
      const response = await app.request(`${repoUrl}${sarifUrlPath}`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(422);
      expect(((await response.json()) as { message: string }).message).toBe(message);
    }
  });

  it("rejects SARIF that GitHub would refuse", async () => {
    const commitSha = await headSha();
    const cases: Array<[string, RegExp]> = [
      ["%%%not-base64%%%", /must be base64 encoded/],
      [Buffer.from(JSON.stringify(defaultSarif())).toString("base64"), /must be gzipped/],
      [gzipSync(Buffer.from("not json", "utf8")).toString("base64"), /not valid JSON/],
      [gzipSync(Buffer.from("[1,2,3]", "utf8")).toString("base64"), /must be an object/],
      [
        gzipSync(Buffer.from(JSON.stringify({ version: "2.1.0", runs: [] }), "utf8")).toString("base64"),
        /at least one run/,
      ],
      [
        gzipSync(Buffer.from(JSON.stringify({ version: "2.1.0", runs: [null] }), "utf8")).toString("base64"),
        /Every run in the SARIF document must be an object/,
      ],
      [
        gzipSync(Buffer.from(JSON.stringify({ version: "2.1.0", runs: ["run"] }), "utf8")).toString("base64"),
        /Every run in the SARIF document must be an object/,
      ],
      [
        gzipSync(Buffer.from(JSON.stringify({ version: "2.0.0", runs: defaultSarif().runs }), "utf8")).toString(
          "base64",
        ),
        /version 2\.1\.0/,
      ],
    ];

    for (const [sarif, message] of cases) {
      const response = await app.request(`${repoUrl}${sarifUrlPath}`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ commit_sha: commitSha, ref: "refs/heads/main", sarif }),
      });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { message: string }).message).toMatch(message);
    }
  });

  it("refuses a SARIF upload that decompresses past the size cap", async () => {
    const commitSha = await headSha();
    const oversized = gzipSync(Buffer.alloc(26 * 1024 * 1024)).toString("base64");

    const response = await app.request(`${repoUrl}${sarifUrlPath}`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ commit_sha: commitSha, ref: "refs/heads/main", sarif: oversized }),
    });
    expect(response.status).toBe(413);
    expect(((await response.json()) as { message: string }).message).toBe("The SARIF file is too large.");
  });

  it("requires a token to upload while reads follow repository visibility", async () => {
    const commitSha = await headSha();
    const anonymousUpload = await app.request(`${repoUrl}${sarifUrlPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commit_sha: commitSha, ref: "refs/heads/main", sarif: sarifPayload() }),
    });
    expect(anonymousUpload.status).toBe(401);

    const created = (await (await upload({})).json()) as { id: string };
    const anonymousPoll = await app.request(`${repoUrl}${sarifUrlPath}/${created.id}`);
    expect(anonymousPoll.status).toBe(200);
  });
});

type AppToken = { token: string };

describe("GitHub code scanning SARIF uploads with installation tokens", () => {
  let privateKey: string;
  let app: Hono;

  const scanApp = {
    id: 101,
    slug: "scan-app",
    name: "Scan App",
    permissions: { security_events: "write", contents: "read" },
  };

  beforeAll(() => {
    privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs1", format: "pem" })
      .toString();
  });

  beforeEach(() => {
    app = createTestApp({
      users: [{ login: "octocat" }],
      repos: [{ owner: "octocat", name: "hello-world", private: true }],
      apps: [
        {
          app_id: scanApp.id,
          slug: scanApp.slug,
          name: scanApp.name,
          private_key: privateKey,
          webhook_secret: "example-app-secret",
          permissions: scanApp.permissions,
          installations: [{ installation_id: scanApp.id + 1000, account: "octocat" }],
        },
      ],
    }).app;
  });

  async function mintToken(permissions?: Record<string, string>): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const unsigned = [
      { alg: "RS256", typ: "JWT" },
      { iss: String(scanApp.id), iat: now - 60, exp: now + 540 },
    ]
      .map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
      .join(".");
    const jwt = `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), privateKey).toString("base64url")}`;
    const response = await app.request(`${base}/app/installations/${scanApp.id + 1000}/access_tokens`, {
      method: "POST",
      headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
      body: JSON.stringify(permissions ? { permissions } : {}),
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as AppToken).token;
  }

  async function commitSha(): Promise<string> {
    const response = await app.request(`${repoUrl}/commits`, { headers: authHeaders() });
    const [head] = (await response.json()) as Array<{ sha: string }>;
    return head.sha;
  }

  function upload(token: string, sha: string) {
    return app.request(`${repoUrl}${sarifUrlPath}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ commit_sha: sha, ref: "refs/heads/main", sarif: sarifPayload() }),
    });
  }

  it("enforces security_events write on upload and read on the status check", async () => {
    const sha = await commitSha();
    const writeToken = await mintToken({ security_events: "write" });
    const readToken = await mintToken({ security_events: "read" });
    const otherToken = await mintToken({ contents: "read" });

    expect((await upload(readToken, sha)).status).toBe(403);
    expect((await upload(otherToken, sha)).status).toBe(403);

    const accepted = await upload(writeToken, sha);
    expect(accepted.status).toBe(202);
    const { id } = (await accepted.json()) as { id: string };

    const readPoll = await app.request(`${repoUrl}${sarifUrlPath}/${id}`, {
      headers: { Authorization: `Bearer ${readToken}` },
    });
    expect(readPoll.status).toBe(200);

    const forbidden = await app.request(`${repoUrl}${sarifUrlPath}/${id}`, {
      headers: { Authorization: `Bearer ${otherToken}` },
    });
    expect(forbidden.status).toBe(403);
  });

  it("hides the repository and its analyses from callers without access", async () => {
    const sha = await commitSha();
    const writeToken = await mintToken({ security_events: "write" });
    const { id } = (await (await upload(writeToken, sha)).json()) as { id: string };

    const anonymousUpload = await app.request(`${repoUrl}${sarifUrlPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commit_sha: sha, ref: "refs/heads/main", sarif: sarifPayload() }),
    });
    expect(anonymousUpload.status).toBe(404);

    const anonymousPoll = await app.request(`${repoUrl}${sarifUrlPath}/${id}`);
    expect(anonymousPoll.status).toBe(404);
  });
});
