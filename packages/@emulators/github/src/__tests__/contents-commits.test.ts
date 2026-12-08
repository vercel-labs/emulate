import { createHash } from "crypto";
import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "@emulators/core";
import { Store } from "@emulators/core";
import { WebhookDispatcher } from "@emulators/core";
import { authMiddleware, createApiErrorHandler, createErrorHandler, type TokenMap } from "@emulators/core";
import { getGitHubStore, githubPlugin, seedFromConfig } from "../index.js";
import { findOrCreateBlob, findOrCreateCommit, findOrCreateTree, flattenTree } from "../git-helpers.js";
import { MAX_EXPANDED_METADATA_BYTES } from "../path-limits.js";

const base = "http://localhost:4000";

function createTestApp() {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map();
  tokenMap.set("test-token", { login: "octocat", id: 1, scopes: ["repo", "user", "admin:org"] });
  tokenMap.set("outsider-token", { login: "outsider", id: 2, scopes: ["repo"] });
  tokenMap.set("org-member-token", { login: "org-member", id: 3, scopes: ["repo"] });

  const app = new Hono();
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use("*", authMiddleware(tokenMap));
  app.use("*", async (c, next) => {
    if (c.req.header("Authorization") === "Bearer test-app-jwt") {
      c.set("authApp", { appId: 9, slug: "contents-app", name: "Contents App" });
    }
    await next();
  });
  githubPlugin.register(app as any, store, webhooks, base, tokenMap);
  githubPlugin.seed?.(store, base);
  seedFromConfig(store, base, {
    users: [{ login: "octocat" }, { login: "outsider" }, { login: "org-member" }],
    orgs: [{ login: "acme" }],
    repos: [
      { owner: "octocat", name: "hello-world" },
      { owner: "octocat", name: "empty-repo", auto_init: false },
      { owner: "acme", name: "project" },
      { owner: "acme", name: "other" },
    ],
    apps: [
      {
        app_id: 9,
        slug: "contents-app",
        name: "Contents App",
        private_key: "test-key",
        permissions: {
          contents: "write",
          workflows: "write",
          actions: "write",
          issues: "read",
          pull_requests: "read",
        },
        installations: [
          {
            installation_id: 41,
            account: "acme",
            repository_selection: "all",
            permissions: { contents: "write", workflows: "write", actions: "write" },
          },
          {
            installation_id: 42,
            account: "octocat",
            repository_selection: "all",
            permissions: {
              contents: "read",
              issues: "read",
              pull_requests: "read",
              actions: "write",
            },
          },
        ],
      },
    ],
  });

  return { app, store, webhooks, tokenMap };
}

function authHeaders(token = "test-token"): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

function jsonHeaders(token = "test-token"): Record<string, string> {
  return { ...authHeaders(token), "Content-Type": "application/json" };
}

function gitObjectSha(type: "blob" | "tree" | "commit", content: Buffer): string {
  return createHash("sha1")
    .update(Buffer.from(`${type} ${content.byteLength}\0`, "utf8"))
    .update(content)
    .digest("hex");
}

function gitIdentityDate(date: string): string {
  const zone = date.match(/(Z|([+-])(\d{2}):?(\d{2}))$/i);
  const offset = !zone || zone[1].toUpperCase() === "Z" ? "+0000" : `${zone[2]}${zone[3]}${zone[4]}`;
  return `${Math.floor(Date.parse(date) / 1000)} ${offset}`;
}

function gitCommitSha(commit: {
  message: string;
  tree: { sha: string };
  parents: Array<{ sha: string }>;
  author: { name: string; email: string; date: string };
  committer: { name: string; email: string; date: string };
}): string {
  const headers = [`tree ${commit.tree.sha}`, ...commit.parents.map((parent) => `parent ${parent.sha}`)];
  headers.push(
    `author ${commit.author.name} <${commit.author.email}> ${gitIdentityDate(commit.author.date)}`,
    `committer ${commit.committer.name} <${commit.committer.email}> ${gitIdentityDate(commit.committer.date)}`,
  );
  const message = commit.message.endsWith("\n") ? commit.message : `${commit.message}\n`;
  return gitObjectSha("commit", Buffer.from(`${headers.join("\n")}\n\n${message}`, "utf8"));
}

async function putFile(app: Hono, path: string, text: string, extra: Record<string, unknown> = {}) {
  return app.request(`${base}/repos/octocat/hello-world/contents/${path}`, {
    method: "PUT",
    headers: jsonHeaders(),
    body: JSON.stringify({
      message: `Update ${path}`,
      content: Buffer.from(text, "utf8").toString("base64"),
      ...extra,
    }),
  });
}

async function putFileBytes(app: Hono, path: string, bytes: Buffer, extra: Record<string, unknown> = {}) {
  return app.request(`${base}/repos/octocat/hello-world/contents/${path}`, {
    method: "PUT",
    headers: jsonHeaders(),
    body: JSON.stringify({
      message: `Update ${path}`,
      content: bytes.toString("base64"),
      ...extra,
    }),
  });
}

async function issueInstallationToken(app: Hono, installationId: number, requestBody?: Record<string, unknown>) {
  const response = await app.request(`${base}/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    headers: jsonHeaders("test-app-jwt"),
    ...(requestBody ? { body: JSON.stringify(requestBody) } : {}),
  });
  const body = (await response.json()) as {
    token: string;
    repository_selection?: string;
    repositories?: Array<{ name: string }>;
  };
  return { response, token: body.token, body };
}

describe("GitHub contents routes", () => {
  let app: Hono;
  let store: Store;

  beforeEach(() => {
    const fixture = createTestApp();
    app = fixture.app;
    store = fixture.store;
  });

  it("returns the auto-init README via /contents/{path}", async () => {
    const res = await app.request(`${base}/repos/octocat/hello-world/contents/README.md`, {
      headers: authHeaders(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      type: string;
      encoding: string;
      content: string;
      sha: string;
      path: string;
      download_url: string;
    };
    expect(body.type).toBe("file");
    expect(body.path).toBe("README.md");
    expect(Buffer.from(body.content, "base64").toString("utf8")).toBe("# hello-world\n");
    expect(body.sha).toBe(gitObjectSha("blob", Buffer.from("# hello-world\n", "utf8")));

    const duplicateBlob = await app.request(`${base}/repos/octocat/hello-world/git/blobs`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ content: "# hello-world\n", encoding: "utf-8" }),
    });
    expect(duplicateBlob.status).toBe(201);
    expect(((await duplicateBlob.json()) as { sha: string }).sha).toBe(body.sha);

    const commits = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await commits.json()) as Array<{ commit: { tree: { sha: string } } }>;
    const duplicateTree = await app.request(`${base}/repos/octocat/hello-world/git/trees`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        tree: [{ path: "README.md", mode: "100644", type: "blob", sha: body.sha }],
      }),
    });
    expect(duplicateTree.status).toBe(201);
    expect(((await duplicateTree.json()) as { sha: string }).sha).toBe(head.commit.tree.sha);

    const download = await app.request(body.download_url, { headers: authHeaders() });
    expect(download.status).toBe(200);
    expect(await download.text()).toBe("# hello-world\n");
  });

  it("serves the URL shape that code search results advertise (?ref=HEAD)", async () => {
    const res = await app.request(`${base}/repos/octocat/hello-world/contents/README.md?ref=HEAD`, {
      headers: authHeaders(),
    });
    expect(res.status).toBe(200);
  });

  it("returns the README via /readme", async () => {
    const res = await app.request(`${base}/repos/octocat/hello-world/readme`, {
      headers: authHeaders(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { name: string; content: string };
    expect(body.name).toBe("README.md");
  });

  it("negotiates raw file bytes for Contents and README requests", async () => {
    const binary = Buffer.from([0, 1, 2, 127, 128, 254, 255]);
    expect((await putFileBytes(app, "docs/My%20File%20%231.bin", binary)).status).toBe(201);

    const rawAccepts = [
      "application/vnd.github.raw",
      "application/vnd.github.raw+json",
      'Application/Vnd.GitHub.Raw+Json; format="raw"; Q="0.8"',
      'text/plain, application/vnd.github.raw+json; profile="contents"; q="0.8"',
    ];
    for (const accept of rawAccepts) {
      const response = await app.request(
        `${base}/repos/octocat/hello-world/contents/docs/My%20File%20%231.bin?ref=main`,
        { headers: { ...authHeaders(), Accept: accept } },
      );
      expect(response.status, accept).toBe(200);
      expect(response.headers.get("content-type"), accept).toBe("application/octet-stream");
      expect(response.headers.get("content-length"), accept).toBe(String(binary.byteLength));
      expect(Buffer.from(await response.arrayBuffer()), accept).toEqual(binary);
    }

    const readme = await app.request(`${base}/repos/octocat/hello-world/readme?ref=main`, {
      headers: { ...authHeaders(), Accept: "application/vnd.github.raw+json; q=1" },
    });
    expect(readme.status).toBe(200);
    expect(await readme.text()).toBe("# hello-world\n");
    expect(readme.headers.get("content-type")).toBe("application/octet-stream");

    for (const accept of [
      undefined,
      "application/json",
      "application/vnd.github.html+json",
      'application/vnd.github.raw+json; q="0"',
    ]) {
      const response = await app.request(`${base}/repos/octocat/hello-world/contents/README.md`, {
        headers: { ...authHeaders(), ...(accept ? { Accept: accept } : {}) },
      });
      expect(response.status, accept).toBe(200);
      expect(response.headers.get("content-type"), accept).toContain("application/json");
      expect((await response.json()) as { type: string }, accept).toEqual(expect.objectContaining({ type: "file" }));
    }
  });

  it("selects READMEs from .github, root, then docs", async () => {
    const docs = await putFile(app, "docs/README.md", "docs\n");
    const docsBody = (await docs.json()) as { content: { sha: string } };
    const dotGitHub = await putFile(app, ".github/README.md", "github\n");
    const dotGitHubBody = (await dotGitHub.json()) as { content: { sha: string } };

    const preferred = await app.request(`${base}/repos/octocat/hello-world/readme`, { headers: authHeaders() });
    expect(((await preferred.json()) as { path: string }).path).toBe(".github/README.md");
    const preferredRaw = await app.request(`${base}/repos/octocat/hello-world/readme`, {
      headers: { ...authHeaders(), Accept: "application/vnd.github.raw+json" },
    });
    expect(await preferredRaw.text()).toBe("github\n");

    const deleteDotGitHub = await app.request(`${base}/repos/octocat/hello-world/contents/.github/README.md`, {
      method: "DELETE",
      headers: jsonHeaders(),
      body: JSON.stringify({ message: "Delete .github README", sha: dotGitHubBody.content.sha }),
    });
    expect(deleteDotGitHub.status).toBe(200);
    const rootPreferred = await app.request(`${base}/repos/octocat/hello-world/readme`, { headers: authHeaders() });
    expect(((await rootPreferred.json()) as { path: string }).path).toBe("README.md");

    const root = await app.request(`${base}/repos/octocat/hello-world/contents/README.md`, { headers: authHeaders() });
    const rootBody = (await root.json()) as { sha: string };
    const deleteRoot = await app.request(`${base}/repos/octocat/hello-world/contents/README.md`, {
      method: "DELETE",
      headers: jsonHeaders(),
      body: JSON.stringify({ message: "Delete root README", sha: rootBody.sha }),
    });
    expect(deleteRoot.status).toBe(200);
    const docsPreferred = await app.request(`${base}/repos/octocat/hello-world/readme`, { headers: authHeaders() });
    const docsPreferredBody = (await docsPreferred.json()) as { path: string; sha: string };
    expect(docsPreferredBody.path).toBe("docs/README.md");
    expect(docsPreferredBody.sha).toBe(docsBody.content.sha);
  });

  it("lists the repo root and subdirectories", async () => {
    expect((await putFile(app, "src/index.ts", "export {};\n")).status).toBe(201);

    const root = await app.request(`${base}/repos/octocat/hello-world/contents`, { headers: authHeaders() });
    expect(root.status).toBe(200);
    const rootBody = (await root.json()) as Array<{ name: string; type: string; sha: string; git_url: string | null }>;
    expect(rootBody.find((e) => e.name === "README.md")?.type).toBe("file");
    const src = rootBody.find((e) => e.name === "src");
    expect(src?.type).toBe("dir");
    expect(src?.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(src?.git_url).toBeTruthy();

    const tree = await app.request(src!.git_url!, { headers: authHeaders() });
    expect(tree.status).toBe(200);
    const treeBody = (await tree.json()) as { tree: Array<{ path: string; type: string }> };
    expect(treeBody.tree).toContainEqual(expect.objectContaining({ path: "index.ts", type: "blob" }));

    const dir = await app.request(`${base}/repos/octocat/hello-world/contents/src`, { headers: authHeaders() });
    expect(dir.status).toBe(200);
    const dirBody = (await dir.json()) as Array<{ path: string; type: string }>;
    expect(dirBody).toHaveLength(1);
    expect(dirBody[0].path).toBe("src/index.ts");

    const rawDir = await app.request(`${base}/repos/octocat/hello-world/contents/src`, {
      headers: { ...authHeaders(), Accept: "application/vnd.github.raw" },
    });
    expect(rawDir.status).toBe(200);
    expect(Array.isArray(await rawDir.json())).toBe(true);
  });

  it("reuses blob and untouched subtree identities", async () => {
    const createdA = await putFile(app, "a/x.txt", "one\n");
    const createdABody = (await createdA.json()) as { content: { sha: string } };
    expect(createdABody.content.sha).toBe("5626abf0f72e58d7a153368ba57db4c673c0e171");
    await putFile(app, "b/y.txt", "two\n");

    const rootBefore = await app.request(`${base}/repos/octocat/hello-world/contents`, { headers: authHeaders() });
    const rootBeforeBody = (await rootBefore.json()) as Array<{ name: string; sha: string }>;
    const bTreeSha = rootBeforeBody.find((entry) => entry.name === "b")!.sha;
    const commitsBefore = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [headBefore] = (await commitsBefore.json()) as Array<{ commit: { tree: { sha: string } } }>;

    const identical = await putFile(app, "a/x.txt", "one\n", { sha: createdABody.content.sha });
    expect(identical.status).toBe(200);
    const identicalBody = (await identical.json()) as {
      content: { sha: string };
      commit: { sha: string; tree: { sha: string } };
    };
    expect(identicalBody.content.sha).toBe(createdABody.content.sha);
    expect(identicalBody.commit.tree.sha).toBe(headBefore.commit.tree.sha);

    const identicalCommit = await app.request(`${base}/repos/octocat/hello-world/commits/${identicalBody.commit.sha}`, {
      headers: authHeaders(),
    });
    expect((await identicalCommit.json()) as { files: unknown[] }).toEqual(expect.objectContaining({ files: [] }));

    const changed = await putFile(app, "a/x.txt", "changed\n", { sha: createdABody.content.sha });
    expect(changed.status).toBe(200);
    const rootAfter = await app.request(`${base}/repos/octocat/hello-world/contents`, { headers: authHeaders() });
    const rootAfterBody = (await rootAfter.json()) as Array<{ name: string; sha: string }>;
    expect(rootAfterBody.find((entry) => entry.name === "b")!.sha).toBe(bTreeSha);
  });

  it("returns encoded content URLs that resolve for special path characters", async () => {
    const created = await putFile(app, "docs/My%20File%20%231.md", "hello\n");
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { content: { path: string; url: string; download_url: string } };
    expect(createdBody.content.path).toBe("docs/My File #1.md");
    expect(createdBody.content.url).toContain("My%20File%20%231.md");

    const read = await app.request(createdBody.content.url, { headers: authHeaders() });
    expect(read.status).toBe(200);
    expect(((await read.json()) as { path: string }).path).toBe("docs/My File #1.md");

    const download = await app.request(createdBody.content.download_url, { headers: authHeaders() });
    expect(download.status).toBe(200);
    expect(await download.text()).toBe("hello\n");
  });

  it("addresses literal percent signs without decoding route parameters twice", async () => {
    const created = await putFile(app, "100%25.md", "percent\n");
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { content: { path: string; url: string } };
    expect(createdBody.content.path).toBe("100%.md");
    expect(createdBody.content.url).toContain("100%25.md");

    const read = await app.request(createdBody.content.url, { headers: authHeaders() });
    expect(read.status).toBe(200);
    expect(((await read.json()) as { path: string }).path).toBe("100%.md");
  });

  it("404s on a missing path", async () => {
    const res = await app.request(`${base}/repos/octocat/hello-world/contents/nope.txt`, {
      headers: authHeaders(),
    });
    expect(res.status).toBe(404);
  });

  it("creates, updates, and deletes a file through PUT/DELETE /contents", async () => {
    const created = await putFile(app, "notes.txt", "one\n");
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      content: { sha: string };
      commit: { sha: string; parents: unknown[] };
    };
    expect(createdBody.content.sha).toBeTruthy();
    expect(createdBody.commit.parents).toHaveLength(1);

    // Update without sha -> 422; wrong sha -> 409.
    expect((await putFile(app, "notes.txt", "two\n")).status).toBe(422);
    expect((await putFile(app, "notes.txt", "two\n", { sha: "0".repeat(40) })).status).toBe(409);

    const updated = await putFile(app, "notes.txt", "two\n", { sha: createdBody.content.sha });
    expect(updated.status).toBe(200);
    const updatedBody = (await updated.json()) as { content: { sha: string }; commit: { sha: string } };

    const read = await app.request(`${base}/repos/octocat/hello-world/contents/notes.txt`, { headers: authHeaders() });
    const readBody = (await read.json()) as { content: string };
    expect(Buffer.from(readBody.content, "base64").toString("utf8")).toBe("two\n");

    const deleted = await app.request(`${base}/repos/octocat/hello-world/contents/notes.txt`, {
      method: "DELETE",
      headers: jsonHeaders(),
      body: JSON.stringify({ message: "Delete notes.txt", sha: updatedBody.content.sha }),
    });
    expect(deleted.status).toBe(200);
    const deletedBody = (await deleted.json()) as { content: null; commit: { sha: string } };
    expect(deletedBody.content).toBeNull();

    const deletionCommit = await app.request(`${base}/repos/octocat/hello-world/commits/${deletedBody.commit.sha}`, {
      headers: authHeaders(),
    });
    expect(deletionCommit.status).toBe(200);
    const deletionCommitBody = (await deletionCommit.json()) as {
      files: Array<{ status: string; raw_url: string; contents_url: string }>;
    };
    const removed = deletionCommitBody.files[0];
    expect(removed.status).toBe("removed");
    expect(removed.raw_url).toContain(updatedBody.commit.sha);
    expect(removed.contents_url).toContain(`ref=${updatedBody.commit.sha}`);
    const removedRaw = await app.request(removed.raw_url, { headers: authHeaders() });
    expect(removedRaw.status).toBe(200);
    expect(await removedRaw.text()).toBe("two\n");
    const removedContents = await app.request(removed.contents_url, { headers: authHeaders() });
    expect(removedContents.status).toBe(200);

    const comparison = await app.request(
      `${base}/repos/octocat/hello-world/compare/${updatedBody.commit.sha}...${deletedBody.commit.sha}`,
      { headers: authHeaders() },
    );
    expect(comparison.status).toBe(200);
    const comparisonBody = (await comparison.json()) as {
      files: Array<{ status: string; raw_url: string; contents_url: string }>;
    };
    expect(comparisonBody.files[0]).toEqual(
      expect.objectContaining({
        status: "removed",
        raw_url: expect.stringContaining(updatedBody.commit.sha),
        contents_url: expect.stringContaining(`ref=${updatedBody.commit.sha}`),
      }),
    );

    const gone = await app.request(`${base}/repos/octocat/hello-world/contents/notes.txt`, { headers: authHeaders() });
    expect(gone.status).toBe(404);
  });

  it("requires repository contents write permission for PUT and DELETE", async () => {
    const { app, store } = createTestApp();
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const outsider = gh.users.findOneBy("login", "outsider")!;
    const body = JSON.stringify({
      message: "Create guarded.txt",
      content: Buffer.from("guarded\n", "utf8").toString("base64"),
    });

    const deniedCreate = await app.request(`${base}/repos/octocat/hello-world/contents/guarded.txt`, {
      method: "PUT",
      headers: jsonHeaders("outsider-token"),
      body,
    });
    expect(deniedCreate.status).toBe(403);

    const readme = await app.request(`${base}/repos/octocat/hello-world/contents/README.md`, {
      headers: authHeaders(),
    });
    const readmeBody = (await readme.json()) as { sha: string };
    const deniedDelete = await app.request(`${base}/repos/octocat/hello-world/contents/README.md`, {
      method: "DELETE",
      headers: jsonHeaders("outsider-token"),
      body: JSON.stringify({ message: "Delete README", sha: readmeBody.sha }),
    });
    expect(deniedDelete.status).toBe(403);

    const collaborator = gh.collaborators.insert({ repo_id: repo.id, user_id: outsider.id, permission: "pull" });
    const deniedReader = await app.request(`${base}/repos/octocat/hello-world/contents/guarded.txt`, {
      method: "PUT",
      headers: jsonHeaders("outsider-token"),
      body,
    });
    expect(deniedReader.status).toBe(403);

    gh.collaborators.update(collaborator.id, { permission: "push" });
    const allowedCreate = await app.request(`${base}/repos/octocat/hello-world/contents/guarded.txt`, {
      method: "PUT",
      headers: jsonHeaders("outsider-token"),
      body,
    });
    expect(allowedCreate.status).toBe(201);
    const allowedBody = (await allowedCreate.json()) as { content: { sha: string } };

    const allowedDelete = await app.request(`${base}/repos/octocat/hello-world/contents/guarded.txt`, {
      method: "DELETE",
      headers: jsonHeaders("outsider-token"),
      body: JSON.stringify({ message: "Delete guarded.txt", sha: allowedBody.content.sha }),
    });
    expect(allowedDelete.status).toBe(200);
  });

  it("uses installation repository access and Contents permissions for writes", async () => {
    const { app } = createTestApp();
    const orgInstallation = await issueInstallationToken(app, 41, { repositories: ["project"] });
    expect(orgInstallation.response.status).toBe(201);
    expect(orgInstallation.body.repository_selection).toBe("selected");
    expect(orgInstallation.body.repositories?.map((repo) => repo.name)).toEqual(["project"]);
    const userInstallation = await issueInstallationToken(app, 42);
    expect(userInstallation.response.status).toBe(201);
    const escalated = await issueInstallationToken(app, 42, { permissions: { contents: "write" } });
    expect(escalated.response.status).toBe(422);

    const orgWrite = await app.request(`${base}/repos/acme/project/contents/installed.txt`, {
      method: "PUT",
      headers: jsonHeaders(orgInstallation.token),
      body: JSON.stringify({
        message: "Write through installation",
        content: Buffer.from("installed\n").toString("base64"),
      }),
    });
    expect(orgWrite.status).toBe(201);

    const outsideSelection = await app.request(`${base}/repos/acme/other/contents/blocked.txt`, {
      method: "PUT",
      headers: jsonHeaders(orgInstallation.token),
      body: JSON.stringify({
        message: "Write outside installation",
        content: Buffer.from("blocked\n").toString("base64"),
      }),
    });
    expect(outsideSelection.status).toBe(403);

    const readOnlyWrite = await app.request(`${base}/repos/octocat/hello-world/contents/read-only.txt`, {
      method: "PUT",
      headers: jsonHeaders(userInstallation.token),
      body: JSON.stringify({
        message: "Write with read permission",
        content: Buffer.from("blocked\n").toString("base64"),
      }),
    });
    expect(readOnlyWrite.status).toBe(403);
  });

  it("requires Workflows write permission for Contents mutations under .github/workflows", async () => {
    const { app } = createTestApp();
    const contentsOnly = await issueInstallationToken(app, 41, {
      repositories: ["project"],
      permissions: { contents: "write" },
    });
    const workflowWriter = await issueInstallationToken(app, 41, {
      repositories: ["project"],
      permissions: { contents: "write", workflows: "write" },
    });
    expect(contentsOnly.response.status).toBe(201);
    expect(workflowWriter.response.status).toBe(201);

    const createFile = (path: string, token: string) =>
      app.request(`${base}/repos/acme/project/contents/${path}`, {
        method: "PUT",
        headers: jsonHeaders(token),
        body: JSON.stringify({
          message: `Create ${path}`,
          content: Buffer.from("name: CI\n", "utf8").toString("base64"),
        }),
      });

    expect((await createFile("ordinary.txt", contentsOnly.token)).status).toBe(201);
    expect((await createFile(".github/workflows/ci.yml", contentsOnly.token)).status).toBe(403);

    const created = await createFile(".github/workflows/ci.yml", workflowWriter.token);
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { content: { sha: string } };
    const deleteWorkflow = (token: string) =>
      app.request(`${base}/repos/acme/project/contents/.github/workflows/ci.yml`, {
        method: "DELETE",
        headers: jsonHeaders(token),
        body: JSON.stringify({ message: "Delete workflow", sha: createdBody.content.sha }),
      });

    expect((await deleteWorkflow(contentsOnly.token)).status).toBe(403);
    expect((await deleteWorkflow(workflowWriter.token)).status).toBe(200);
  });

  it("requires Actions write permission to dispatch a workflow", async () => {
    const { app, store } = createTestApp();
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const workflow = gh.workflows.insert({
      node_id: "workflow-node",
      repo_id: repo.id,
      name: "CI",
      path: ".github/workflows/ci.yml",
      state: "active",
      badge_url: `${base}/repos/octocat/hello-world/actions/workflows/ci.yml/badge.svg`,
    });
    const reader = await issueInstallationToken(app, 42, { permissions: { actions: "read" } });
    const writer = await issueInstallationToken(app, 42, { permissions: { actions: "write" } });
    expect(reader.response.status).toBe(201);
    expect(writer.response.status).toBe(201);

    const dispatch = (token: string) =>
      app.request(`${base}/repos/octocat/hello-world/actions/workflows/${workflow.id}/dispatches`, {
        method: "POST",
        headers: jsonHeaders(token),
        body: JSON.stringify({ ref: "main" }),
      });

    expect((await dispatch(reader.token)).status).toBe(403);
    expect(gh.workflowRuns.findBy("repo_id", repo.id)).toHaveLength(0);
    expect((await dispatch(writer.token)).status).toBe(204);
    const [run] = gh.workflowRuns.findBy("repo_id", repo.id);
    expect(run).toBeDefined();
    expect(gh.users.get(run.actor_id)?.login).toBe("contents-app[bot]");
  });

  it("keeps installation writes within selected public repositories", async () => {
    const { app, store } = createTestApp();
    const gh = getGitHubStore(store);
    const project = gh.repos.findOneBy("full_name", "acme/project")!;
    const other = gh.repos.findOneBy("full_name", "acme/other")!;
    const createWorkflow = (repoId: number, fullName: string) =>
      gh.workflows.insert({
        node_id: `workflow-${repoId}`,
        repo_id: repoId,
        name: "CI",
        path: ".github/workflows/ci.yml",
        state: "active",
        badge_url: `${base}/repos/${fullName}/actions/workflows/ci.yml/badge.svg`,
      });
    const selectedWorkflow = createWorkflow(project.id, project.full_name);
    const outsideWorkflow = createWorkflow(other.id, other.full_name);
    const installation = await issueInstallationToken(app, 41, {
      repositories: ["project"],
      permissions: { actions: "write" },
    });
    expect(installation.response.status).toBe(201);

    const dispatch = (repoName: string, workflowId: number) =>
      app.request(`${base}/repos/acme/${repoName}/actions/workflows/${workflowId}/dispatches`, {
        method: "POST",
        headers: jsonHeaders(installation.token),
        body: JSON.stringify({ ref: "main" }),
      });

    expect((await dispatch("project", selectedWorkflow.id)).status).toBe(204);
    expect((await dispatch("other", outsideWorkflow.id)).status).toBe(403);
    const [run] = gh.workflowRuns.findBy("repo_id", project.id);
    expect(gh.users.get(run.actor_id)?.login).toBe("contents-app[bot]");
    expect(gh.workflowRuns.findBy("repo_id", other.id)).toHaveLength(0);
  });

  it("requires Contents permission for installation reads from private repositories", async () => {
    const { app, store } = createTestApp();
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    gh.repos.update(repo.id, { private: true });

    const noContents = await issueInstallationToken(app, 42, { permissions: {} });
    expect(noContents.response.status).toBe(201);
    const readContents = await issueInstallationToken(app, 42);
    expect(readContents.response.status).toBe(201);

    const commits = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await commits.json()) as Array<{ sha: string }>;
    const gitCommit = await app.request(`${base}/repos/octocat/hello-world/git/commits/${head.sha}`, {
      headers: authHeaders(),
    });
    const gitCommitBody = (await gitCommit.json()) as { tree: { sha: string } };
    const readme = await app.request(`${base}/repos/octocat/hello-world/contents/README.md`, {
      headers: authHeaders(),
    });
    const readmeBody = (await readme.json()) as { sha: string };

    const protectedUrls = [
      `${base}/repos/octocat/hello-world/contents/README.md`,
      `${base}/repos/octocat/hello-world/readme`,
      `${base}/octocat/hello-world/raw/main/README.md`,
      `${base}/repos/octocat/hello-world/commits`,
      `${base}/repos/octocat/hello-world/commits/${head.sha}`,
      `${base}/repos/octocat/hello-world/compare/${head.sha}...${head.sha}`,
      `${base}/repos/octocat/hello-world/git/commits/${head.sha}`,
      `${base}/repos/octocat/hello-world/git/trees/${gitCommitBody.tree.sha}`,
      `${base}/repos/octocat/hello-world/git/blobs/${readmeBody.sha}`,
    ];

    for (const url of protectedUrls) {
      expect((await app.request(url, { headers: authHeaders(noContents.token) })).status, url).toBe(403);
      expect((await app.request(url, { headers: authHeaders(readContents.token) })).status, url).toBe(200);
    }

    const negotiatedContents = `${base}/repos/octocat/hello-world/contents/README.md`;
    const deniedRaw = await app.request(negotiatedContents, {
      headers: { ...authHeaders(noContents.token), Accept: "application/vnd.github.raw+json" },
    });
    expect(deniedRaw.status).toBe(403);
    const allowedRaw = await app.request(negotiatedContents, {
      headers: { ...authHeaders(readContents.token), Accept: "application/vnd.github.raw+json" },
    });
    expect(allowedRaw.status).toBe(200);
    expect(await allowedRaw.text()).toBe("# hello-world\n");

    const deniedReadmeRaw = await app.request(`${base}/repos/octocat/hello-world/readme`, {
      headers: { ...authHeaders(noContents.token), Accept: "application/vnd.github.raw" },
    });
    expect(deniedReadmeRaw.status).toBe(403);

    const searches = [
      `${base}/search/code?q=${encodeURIComponent("hello-world repo:octocat/hello-world")}`,
      `${base}/search/commits?q=${encodeURIComponent("Initial commit repo:octocat/hello-world")}`,
    ];
    for (const url of searches) {
      const denied = await app.request(url, { headers: authHeaders(noContents.token) });
      expect(denied.status, url).toBe(200);
      expect((await denied.json()) as { total_count: number }).toEqual(expect.objectContaining({ total_count: 0 }));

      const allowed = await app.request(url, { headers: authHeaders(readContents.token) });
      expect(allowed.status, url).toBe(200);
      expect(((await allowed.json()) as { total_count: number }).total_count, url).toBeGreaterThan(0);
    }
  });

  it("enforces endpoint-specific installation permissions on private repository reads", async () => {
    const { app, store } = createTestApp();
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    gh.repos.update(repo.id, { private: true });

    const contents = await issueInstallationToken(app, 42, { permissions: { contents: "read" } });
    const issues = await issueInstallationToken(app, 42, { permissions: { issues: "read" } });
    const pulls = await issueInstallationToken(app, 42, { permissions: { pull_requests: "read" } });
    expect(contents.response.status).toBe(201);
    expect(issues.response.status).toBe(201);
    expect(pulls.response.status).toBe(201);

    const urls = {
      contents: `${base}/repos/octocat/hello-world/branches`,
      refs: `${base}/repos/octocat/hello-world/git/ref/heads/main`,
      issues: `${base}/repos/octocat/hello-world/issues`,
      pulls: `${base}/repos/octocat/hello-world/pulls`,
    };

    expect((await app.request(urls.contents, { headers: authHeaders(contents.token) })).status).toBe(200);
    expect((await app.request(urls.refs, { headers: authHeaders(contents.token) })).status).toBe(200);
    expect((await app.request(urls.issues, { headers: authHeaders(contents.token) })).status).toBe(403);
    expect((await app.request(urls.pulls, { headers: authHeaders(contents.token) })).status).toBe(403);

    expect((await app.request(urls.issues, { headers: authHeaders(issues.token) })).status).toBe(200);
    expect((await app.request(urls.contents, { headers: authHeaders(issues.token) })).status).toBe(403);
    expect((await app.request(urls.refs, { headers: authHeaders(issues.token) })).status).toBe(403);
    expect((await app.request(urls.pulls, { headers: authHeaders(issues.token) })).status).toBe(403);

    expect((await app.request(urls.pulls, { headers: authHeaders(pulls.token) })).status).toBe(200);
    expect((await app.request(urls.contents, { headers: authHeaders(pulls.token) })).status).toBe(403);
    expect((await app.request(urls.refs, { headers: authHeaders(pulls.token) })).status).toBe(403);
    expect((await app.request(urls.issues, { headers: authHeaders(pulls.token) })).status).toBe(403);
  });

  it("honors organization default and team repository write permissions", async () => {
    const { app, store } = createTestApp();
    const gh = getGitHubStore(store);
    const org = gh.orgs.findOneBy("login", "acme")!;
    const repo = gh.repos.findOneBy("full_name", "acme/project")!;
    const member = gh.users.findOneBy("login", "org-member")!;
    const team = gh.teams.insert({
      node_id: "team-node",
      name: "Developers",
      slug: "developers",
      description: null,
      privacy: "closed",
      permission: "pull",
      org_id: org.id,
      parent_id: null,
      members_count: 1,
      repos_count: 0,
    });
    gh.teamMembers.insert({ team_id: team.id, user_id: member.id, role: "member" });
    const request = (path: string) =>
      app.request(`${base}/repos/acme/project/contents/${path}`, {
        method: "PUT",
        headers: jsonHeaders("org-member-token"),
        body: JSON.stringify({
          message: `Create ${path}`,
          content: Buffer.from(`${path}\n`, "utf8").toString("base64"),
        }),
      });

    expect((await request("denied.txt")).status).toBe(403);

    gh.orgs.update(org.id, { default_repository_permission: "write" });
    expect((await request("org-default.txt")).status).toBe(201);

    gh.orgs.update(org.id, { default_repository_permission: "read" });
    gh.teams.update(team.id, { permission: "push" });
    gh.teamRepos.insert({ team_id: team.id, repo_id: repo.id });
    expect((await request("team-access.txt")).status).toBe(201);
  });

  it("rejects malformed Base64 and incomplete commit identities without creating commits", async () => {
    const before = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const beforeCount = ((await before.json()) as unknown[]).length;

    const invalidContent = await app.request(`${base}/repos/octocat/hello-world/contents/invalid.txt`, {
      method: "PUT",
      headers: jsonHeaders(),
      body: JSON.stringify({ message: "Invalid content", content: "not Base64!" }),
    });
    expect(invalidContent.status).toBe(422);

    const invalidAuthor = await putFile(app, "invalid-author.txt", "hello\n", {
      author: { name: "Missing Email" },
    });
    expect(invalidAuthor.status).toBe(422);

    const after = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    expect((await after.json()) as unknown[]).toHaveLength(beforeCount);
  });

  it("uses an explicit committer as the default author", async () => {
    const identity = { name: "Fixture User", email: "fixture@example.com", date: "2024-01-02T03:04:05Z" };
    const created = await putFile(app, "identity.txt", "hello\n", { committer: identity });
    expect(created.status).toBe(201);
    const body = (await created.json()) as {
      commit: { author: typeof identity; committer: typeof identity };
    };
    expect(body.commit.author).toEqual(identity);
    expect(body.commit.committer).toEqual(identity);
  });

  it("associates and filters commit authors and committers independently", async () => {
    const external = { name: "External", email: "external@example.com" };
    const created = await putFile(app, "external.txt", "external\n", { author: external });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { commit: { sha: string } };

    const commit = await app.request(`${base}/repos/octocat/hello-world/commits/${createdBody.commit.sha}`, {
      headers: authHeaders(),
    });
    expect(commit.status).toBe(200);
    const commitBody = (await commit.json()) as {
      commit: { author: { email: string }; committer: { email: string } };
      author: { login: string } | null;
      committer: { login: string } | null;
    };
    expect(commitBody.commit.author.email).toBe(external.email);
    expect(commitBody.commit.committer.email).toBe("octocat@users.noreply.github.com");
    expect(commitBody.author).toBeNull();
    expect(commitBody.committer?.login).toBe("octocat");

    const byExternalEmail = await app.request(
      `${base}/repos/octocat/hello-world/commits?author=${encodeURIComponent(external.email)}`,
      { headers: authHeaders() },
    );
    expect(((await byExternalEmail.json()) as Array<{ sha: string }>).map((item) => item.sha)).toContain(
      createdBody.commit.sha,
    );

    const byActor = await app.request(`${base}/repos/octocat/hello-world/commits?author=octocat`, {
      headers: authHeaders(),
    });
    expect(((await byActor.json()) as Array<{ sha: string }>).map((item) => item.sha)).not.toContain(
      createdBody.commit.sha,
    );

    const byCommitter = await app.request(`${base}/repos/octocat/hello-world/commits?committer=octocat`, {
      headers: authHeaders(),
    });
    expect(((await byCommitter.json()) as Array<{ sha: string }>).map((item) => item.sha)).toContain(
      createdBody.commit.sha,
    );
  });

  it("updates only the selected branch", async () => {
    const commits = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [initial] = (await commits.json()) as Array<{ sha: string }>;
    const branch = await app.request(`${base}/repos/octocat/hello-world/git/refs`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ ref: "refs/heads/feature", sha: initial.sha }),
    });
    expect(branch.status).toBe(201);

    const created = await putFile(app, "feature.txt", "feature\n", { branch: "feature" });
    expect(created.status).toBe(201);

    const onFeature = await app.request(`${base}/repos/octocat/hello-world/contents/feature.txt?ref=feature`, {
      headers: authHeaders(),
    });
    expect(onFeature.status).toBe(200);
    const onMain = await app.request(`${base}/repos/octocat/hello-world/contents/feature.txt?ref=main`, {
      headers: authHeaders(),
    });
    expect(onMain.status).toBe(404);
  });

  it("enforces protected-branch requirements for contents writes and ref updates", async () => {
    const { app, store } = createTestApp();
    const gh = getGitHubStore(store);
    const commits = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await commits.json()) as Array<{ sha: string }>;
    const gitCommit = await app.request(`${base}/repos/octocat/hello-world/git/commits/${head.sha}`, {
      headers: authHeaders(),
    });
    const gitCommitBody = (await gitCommit.json()) as { tree: { sha: string } };
    const tree = await app.request(`${base}/repos/octocat/hello-world/git/trees`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        base_tree: gitCommitBody.tree.sha,
        tree: [{ path: "via-ref.txt", mode: "100644", type: "blob", content: "via ref\n" }],
      }),
    });
    const treeBody = (await tree.json()) as { sha: string };
    const pending = await app.request(`${base}/repos/octocat/hello-world/git/commits`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ message: "Pending protected update", tree: treeBody.sha, parents: [head.sha] }),
    });
    const pendingBody = (await pending.json()) as { sha: string };

    const protectionBody = {
      required_status_checks: null,
      enforce_admins: true,
      required_pull_request_reviews: { required_approving_review_count: 1 },
      restrictions: null,
      required_linear_history: false,
      allow_force_pushes: false,
      allow_deletions: false,
      required_signatures: false,
    };
    const protect = await app.request(`${base}/repos/octocat/hello-world/branches/main/protection`, {
      method: "PUT",
      headers: jsonHeaders(),
      body: JSON.stringify(protectionBody),
    });
    expect(protect.status).toBe(200);

    const blobCount = gh.blobs.findBy("repo_id", gh.repos.findOneBy("full_name", "octocat/hello-world")!.id).length;
    expect((await putFile(app, "blocked.txt", "blocked\n")).status).toBe(409);
    expect(gh.blobs.findBy("repo_id", gh.repos.findOneBy("full_name", "octocat/hello-world")!.id)).toHaveLength(
      blobCount,
    );

    const readme = await app.request(`${base}/repos/octocat/hello-world/contents/README.md`, {
      headers: authHeaders(),
    });
    const readmeBody = (await readme.json()) as { sha: string };
    const blockedDelete = await app.request(`${base}/repos/octocat/hello-world/contents/README.md`, {
      method: "DELETE",
      headers: jsonHeaders(),
      body: JSON.stringify({ message: "Blocked delete", sha: readmeBody.sha }),
    });
    expect(blockedDelete.status).toBe(409);

    const blockedRef = await app.request(`${base}/repos/octocat/hello-world/git/refs/heads/main`, {
      method: "PATCH",
      headers: jsonHeaders(),
      body: JSON.stringify({ sha: pendingBody.sha }),
    });
    expect(blockedRef.status).toBe(409);
    const unchangedRef = await app.request(`${base}/repos/octocat/hello-world/git/ref/heads/main`, {
      headers: authHeaders(),
    });
    expect(((await unchangedRef.json()) as { object: { sha: string } }).object.sha).toBe(head.sha);

    const allowAdminBypass = await app.request(`${base}/repos/octocat/hello-world/branches/main/protection`, {
      method: "PUT",
      headers: jsonHeaders(),
      body: JSON.stringify({ ...protectionBody, enforce_admins: false }),
    });
    expect(allowAdminBypass.status).toBe(200);
    expect((await putFile(app, "allowed.txt", "allowed\n")).status).toBe(201);
  });

  it("allows protected ref updates after every required check succeeds on the target commit", async () => {
    const list = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await list.json()) as Array<{ sha: string; commit: { tree: { sha: string } } }>;
    const tree = await app.request(`${base}/repos/octocat/hello-world/git/trees`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        base_tree: head.commit.tree.sha,
        tree: [{ path: "checked.txt", mode: "100644", type: "blob", content: "checked\n" }],
      }),
    });
    const treeBody = (await tree.json()) as { sha: string };
    const pending = await app.request(`${base}/repos/octocat/hello-world/git/commits`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ message: "Checked update", tree: treeBody.sha, parents: [head.sha] }),
    });
    const pendingBody = (await pending.json()) as { sha: string };

    const protect = await app.request(`${base}/repos/octocat/hello-world/branches/main/protection`, {
      method: "PUT",
      headers: jsonHeaders(),
      body: JSON.stringify({
        required_status_checks: { strict: false, contexts: ["ci"] },
        enforce_admins: true,
        required_pull_request_reviews: null,
        restrictions: null,
        required_linear_history: false,
        allow_force_pushes: false,
        allow_deletions: false,
        required_signatures: false,
      }),
    });
    expect(protect.status).toBe(200);

    const update = () =>
      app.request(`${base}/repos/octocat/hello-world/git/refs/heads/main`, {
        method: "PATCH",
        headers: jsonHeaders(),
        body: JSON.stringify({ sha: pendingBody.sha }),
      });
    expect((await update()).status).toBe(409);

    const check = await app.request(`${base}/repos/octocat/hello-world/check-runs`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ name: "ci", head_sha: pendingBody.sha, status: "completed", conclusion: "success" }),
    });
    expect(check.status).toBe(201);
    expect((await update()).status).toBe(200);
  });

  it("rejects merge commits anywhere in a protected linear-history update range", async () => {
    const commits = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [baseCommit] = (await commits.json()) as Array<{ sha: string; commit: { tree: { sha: string } } }>;
    const createCommit = async (message: string, parents: string[]) => {
      const response = await app.request(`${base}/repos/octocat/hello-world/git/commits`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ message, tree: baseCommit.commit.tree.sha, parents }),
      });
      expect(response.status).toBe(201);
      return (await response.json()) as { sha: string };
    };
    const side = await createCommit("Side commit", [baseCommit.sha]);
    const merge = await createCommit("Merge commit", [baseCommit.sha, side.sha]);
    const tip = await createCommit("Tip commit", [merge.sha]);

    const protection = await app.request(`${base}/repos/octocat/hello-world/branches/main/protection`, {
      method: "PUT",
      headers: jsonHeaders(),
      body: JSON.stringify({
        required_status_checks: null,
        enforce_admins: true,
        required_pull_request_reviews: null,
        restrictions: null,
        required_linear_history: true,
        allow_force_pushes: false,
        allow_deletions: false,
        required_signatures: false,
      }),
    });
    expect(protection.status).toBe(200);

    const update = await app.request(`${base}/repos/octocat/hello-world/git/refs/heads/main`, {
      method: "PATCH",
      headers: jsonHeaders(),
      body: JSON.stringify({ sha: tip.sha }),
    });
    expect(update.status).toBe(409);
    const current = await app.request(`${base}/repos/octocat/hello-world/git/ref/heads/main`, {
      headers: authHeaders(),
    });
    expect((await current.json()) as { object: { sha: string } }).toEqual(
      expect.objectContaining({ object: expect.objectContaining({ sha: baseCommit.sha }) }),
    );
  });

  it("requires an existing branch for content writes", async () => {
    const commits = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await commits.json()) as Array<{ sha: string }>;
    const tag = await app.request(`${base}/repos/octocat/hello-world/git/refs`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ ref: "refs/tags/v1", sha: head.sha }),
    });
    expect(tag.status).toBe(201);

    expect((await putFile(app, "from-tag.txt", "tag\n", { branch: "v1" })).status).toBe(404);
    expect((await putFile(app, "from-sha.txt", "sha\n", { branch: head.sha })).status).toBe(404);

    const readme = await app.request(`${base}/repos/octocat/hello-world/contents/README.md`, {
      headers: authHeaders(),
    });
    const readmeBody = (await readme.json()) as { sha: string };
    const deleted = await app.request(`${base}/repos/octocat/hello-world/contents/README.md`, {
      method: "DELETE",
      headers: jsonHeaders(),
      body: JSON.stringify({ message: "Delete through tag", sha: readmeBody.sha, branch: "v1" }),
    });
    expect(deleted.status).toBe(404);

    const inventedBranch = await app.request(`${base}/repos/octocat/hello-world/git/ref/heads/v1`, {
      headers: authHeaders(),
    });
    expect(inventedBranch.status).toBe(404);
  });

  it("reads a file at an older ref", async () => {
    const created = await putFile(app, "notes.txt", "one\n");
    const createdBody = (await created.json()) as { content: { sha: string }; commit: { sha: string } };
    await putFile(app, "notes.txt", "two\n", { sha: createdBody.content.sha });

    const res = await app.request(
      `${base}/repos/octocat/hello-world/contents/notes.txt?ref=${createdBody.commit.sha}`,
      { headers: authHeaders() },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { content: string };
    expect(Buffer.from(body.content, "base64").toString("utf8")).toBe("one\n");
  });

  it("creates traversable subtrees from nested Git Data paths", async () => {
    const commits = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await commits.json()) as Array<{ sha: string }>;

    const tree = await app.request(`${base}/repos/octocat/hello-world/git/trees`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        tree: [{ path: "src/index.ts", mode: "100644", type: "blob", content: "export {};\n" }],
      }),
    });
    expect(tree.status).toBe(201);
    const treeBody = (await tree.json()) as {
      sha: string;
      tree: Array<{ path: string; type: string; sha: string }>;
    };
    const srcTree = treeBody.tree.find((entry) => entry.path === "src");
    expect(srcTree).toEqual(expect.objectContaining({ type: "tree", sha: expect.stringMatching(/^[0-9a-f]{40}$/) }));
    expect(treeBody.tree.some((entry) => entry.path === "src/index.ts")).toBe(false);

    const commit = await app.request(`${base}/repos/octocat/hello-world/git/commits`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ message: "Create nested tree", tree: treeBody.sha, parents: [head.sha] }),
    });
    expect(commit.status).toBe(201);
    const commitBody = (await commit.json()) as { sha: string };
    const updateRef = await app.request(`${base}/repos/octocat/hello-world/git/refs/heads/main`, {
      method: "PATCH",
      headers: jsonHeaders(),
      body: JSON.stringify({ sha: commitBody.sha }),
    });
    expect(updateRef.status).toBe(200);

    const root = await app.request(`${base}/repos/octocat/hello-world/contents`, { headers: authHeaders() });
    const rootBody = (await root.json()) as Array<{ name: string; type: string; sha: string; git_url: string | null }>;
    const src = rootBody.find((entry) => entry.name === "src");
    expect(src).toEqual(
      expect.objectContaining({ type: "dir", sha: srcTree!.sha, git_url: expect.stringContaining(srcTree!.sha) }),
    );
    const subtree = await app.request(src!.git_url!, { headers: authHeaders() });
    expect(subtree.status).toBe(200);
    expect((await subtree.json()) as { tree: unknown[] }).toEqual(
      expect.objectContaining({ tree: [expect.objectContaining({ path: "index.ts", type: "blob" })] }),
    );

    const recursive = await app.request(`${base}/repos/octocat/hello-world/git/trees/${treeBody.sha}?recursive=1`, {
      headers: authHeaders(),
    });
    expect(recursive.status).toBe(200);
    const recursiveBody = (await recursive.json()) as { tree: Array<{ path: string; type: string }> };
    expect(recursiveBody.tree).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "src", type: "tree" }),
        expect.objectContaining({ path: "src/index.ts", type: "blob" }),
      ]),
    );
  });

  it("applies nested tree updates independently of input order", async () => {
    const subtree = await app.request(`${base}/repos/octocat/hello-world/git/trees`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        tree: [{ path: "base.txt", mode: "100644", type: "blob", content: "base\n" }],
      }),
    });
    expect(subtree.status).toBe(201);
    const subtreeBody = (await subtree.json()) as { sha: string };
    const directory = { path: "dir", mode: "040000", type: "tree", sha: subtreeBody.sha };
    const nested = { path: "dir/file.txt", mode: "100644", type: "blob", content: "nested\n" };

    const create = (tree: Array<Record<string, unknown>>) =>
      app.request(`${base}/repos/octocat/hello-world/git/trees`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ tree }),
      });
    const nestedFirst = await create([nested, directory]);
    const directoryFirst = await create([directory, nested]);
    expect(nestedFirst.status).toBe(201);
    expect(directoryFirst.status).toBe(201);
    const nestedFirstBody = (await nestedFirst.json()) as { sha: string };
    const directoryFirstBody = (await directoryFirst.json()) as { sha: string };
    expect(nestedFirstBody.sha).toBe(directoryFirstBody.sha);

    const recursive = await app.request(
      `${base}/repos/octocat/hello-world/git/trees/${nestedFirstBody.sha}?recursive=1`,
      { headers: authHeaders() },
    );
    expect(recursive.status).toBe(200);
    const recursiveBody = (await recursive.json()) as { tree: Array<{ path: string }> };
    expect(recursiveBody.tree.map((entry) => entry.path)).toEqual(
      expect.arrayContaining(["dir", "dir/base.txt", "dir/file.txt"]),
    );
  });

  it("rejects tree paths past the component and full path byte limits", async () => {
    const create = (path: string) =>
      app.request(`${base}/repos/octocat/hello-world/git/trees`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ tree: [{ path, mode: "100644", type: "blob", content: "x\n" }] }),
      });

    const longComponent = await create(`${"c".repeat(256)}/file.txt`);
    expect(longComponent.status).toBe(422);
    expect(((await longComponent.json()) as { message: string }).message).toContain(
      "longer than the 255 a component holds",
    );

    const longPath = await create(Array.from({ length: 17 }, () => "d".repeat(250)).join("/"));
    expect(longPath.status).toBe(422);
    expect(((await longPath.json()) as { message: string }).message).toContain(
      "longer than the 4096 a tree path holds",
    );

    const allowed = await create(`${"c".repeat(255)}/${"f".repeat(255)}`);
    expect(allowed.status).toBe(201);
  });

  it("reports a recursive listing as truncated once a shared subtree passes the expansion budget", async () => {
    const create = (tree: Array<Record<string, unknown>>) =>
      app.request(`${base}/repos/octocat/hello-world/git/trees`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ tree }),
      });
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const leaf = await create([{ path: "leaf.txt", mode: "100644", type: "blob", content: "leaf\n" }]);
    expect(leaf.status).toBe(201);
    let subtreeSha = ((await leaf.json()) as { sha: string }).sha;
    // Every level points at the level below twice, so 40 stored trees spell 2^40 paths. The tree is
    // stored directly because the tree route now refuses an update whose expansion passes the budget.
    for (let level = 0; level < 40; level += 1) {
      subtreeSha = findOrCreateTree(gh, repo.id, [
        { path: "a", mode: "040000", type: "tree", sha: subtreeSha },
        { path: "b", mode: "040000", type: "tree", sha: subtreeSha },
      ]).sha;
    }

    const recursive = await app.request(`${base}/repos/octocat/hello-world/git/trees/${subtreeSha}?recursive=1`, {
      headers: authHeaders(),
    });
    expect(recursive.status).toBe(200);
    const body = (await recursive.json()) as { tree: Array<{ path: string }>; truncated: boolean };
    expect(body.truncated).toBe(true);
    expect(body.tree.length).toBe(10_000);
  });

  it("measures tree path components and full paths in UTF-8 bytes at the boundary", async () => {
    const create = (path: string) =>
      app.request(`${base}/repos/octocat/hello-world/git/trees`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ tree: [{ path, mode: "100644", type: "blob", content: "x\n" }] }),
      });

    // 127 two-byte characters plus one ASCII byte is exactly the 255 byte component limit.
    const allowedComponent = await create(`${"é".repeat(127)}a`);
    expect(allowedComponent.status).toBe(201);
    const rejectedComponent = await create(`${"é".repeat(127)}ab`);
    expect(rejectedComponent.status).toBe(422);
    expect(((await rejectedComponent.json()) as { message: string }).message).toContain(
      "longer than the 255 a component holds",
    );

    const components = Array.from({ length: 16 }, () => "d".repeat(254)).join("/");
    const allowedPath = `${components}/${"f".repeat(16)}`;
    expect(Buffer.byteLength(allowedPath, "utf8")).toBe(4_096);
    const allowedFullPath = await create(allowedPath);
    expect(allowedFullPath.status).toBe(201);
    const rejectedFullPath = await create(`${components}/${"f".repeat(17)}`);
    expect(rejectedFullPath.status).toBe(422);
    expect(((await rejectedFullPath.json()) as { message: string }).message).toContain(
      "longer than the 4096 a tree path holds",
    );
  });

  it("rejects tree and contents paths deeper than the expansion depth limit before writing", async () => {
    const deepPath = (directories: number) =>
      `${Array.from({ length: directories }, (_, index) => `d${index}`).join("/")}/file.txt`;
    const createTree = (path: string) =>
      app.request(`${base}/repos/octocat/hello-world/git/trees`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ tree: [{ path, mode: "100644", type: "blob", content: "x\n" }] }),
      });

    expect((await createTree(deepPath(63))).status).toBe(201);
    const tooDeepTree = await createTree(deepPath(64));
    expect(tooDeepTree.status).toBe(422);
    expect(((await tooDeepTree.json()) as { message: string }).message).toContain("deeper than 64 directories");

    const put = await app.request(`${base}/repos/octocat/hello-world/contents/${deepPath(64)}`, {
      method: "PUT",
      headers: jsonHeaders(),
      body: JSON.stringify({ message: "deep", content: Buffer.from("deep\n").toString("base64") }),
    });
    expect(put.status).toBe(422);
    expect(((await put.json()) as { message: string }).message).toContain("deeper than 64 directories");
  });

  it("reports a recursive listing as truncated once composed subtree paths pass the byte limit", async () => {
    const create = (tree: Array<Record<string, unknown>>) =>
      app.request(`${base}/repos/octocat/hello-world/git/trees`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ tree }),
      });
    const leaf = await create([{ path: "leaf.txt", mode: "100644", type: "blob", content: "leaf\n" }]);
    expect(leaf.status).toBe(201);
    let subtreeSha = ((await leaf.json()) as { sha: string }).sha;
    // Every name fits on its own, while the joined paths pass 4,096 bytes after 17 levels.
    for (let level = 0; level < 17; level += 1) {
      const wrapped = await create([{ path: "d".repeat(250), mode: "040000", type: "tree", sha: subtreeSha }]);
      expect(wrapped.status).toBe(201);
      subtreeSha = ((await wrapped.json()) as { sha: string }).sha;
    }

    const recursive = await app.request(`${base}/repos/octocat/hello-world/git/trees/${subtreeSha}?recursive=1`, {
      headers: authHeaders(),
    });
    expect(recursive.status).toBe(200);
    const body = (await recursive.json()) as { tree: Array<{ path: string }>; truncated: boolean };
    expect(body.truncated).toBe(true);
    expect(body.tree.length).toBeGreaterThan(0);
    expect(body.tree.length).toBeLessThan(10_000);
  });

  it("charges generated parent directories while flattening a flat tree", () => {
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const blob = findOrCreateBlob(gh, repo.id, Buffer.from("x\n", "utf8"));
    const flat = (count: number) =>
      findOrCreateTree(
        gh,
        repo.id,
        Array.from({ length: count }, (_, index) => ({
          path: `d${index}/f`,
          mode: "100644",
          type: "blob" as const,
          sha: blob.sha,
          size: blob.size,
        })),
      );

    // Each flat path adds a file and the parent it names, so 5,000 paths fill the entry budget.
    const atBudget = flattenTree(gh, repo.id, flat(5_000).sha);
    expect(atBudget.blobs.size).toBe(5_000);
    expect(atBudget.dirs.size).toBe(5_000);
    expect(() => flattenTree(gh, repo.id, flat(5_001).sha)).toThrow(/more than 10000 entries/);
  });

  it("rejects a composed path past the full path limit while flattening", () => {
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const blob = findOrCreateBlob(gh, repo.id, Buffer.from("x\n", "utf8"));
    let nested = findOrCreateTree(gh, repo.id, [
      { path: "leaf.txt", mode: "100644", type: "blob", sha: blob.sha, size: blob.size },
    ]).sha;
    for (let level = 0; level < 17; level += 1) {
      nested = findOrCreateTree(gh, repo.id, [
        { path: "d".repeat(250), mode: "040000", type: "tree", sha: nested },
      ]).sha;
    }
    expect(() => flattenTree(gh, repo.id, nested)).toThrow(/longer than 4096 bytes/);
  });

  it("supports documented Git tree modes and rejects invalid mode and type pairs", async () => {
    const commits = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await commits.json()) as Array<{ commit: { tree: { sha: string } } }>;
    const submoduleSha = "a".repeat(40);
    const valid = await app.request(`${base}/repos/octocat/hello-world/git/trees`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        tree: [
          { path: "regular", mode: "100644", type: "blob", content: "regular\n" },
          { path: "executable", mode: "100755", type: "blob", content: "executable\n" },
          { path: "link", mode: "120000", type: "blob", content: "regular" },
          { path: "directory", mode: "040000", type: "tree", sha: head.commit.tree.sha },
          { path: "module", mode: "160000", type: "commit", sha: submoduleSha },
        ],
      }),
    });
    expect(valid.status).toBe(201);
    expect((await valid.json()) as { tree: unknown[] }).toEqual(
      expect.objectContaining({
        tree: expect.arrayContaining([
          expect.objectContaining({ path: "link", mode: "120000", type: "blob" }),
          expect.objectContaining({ path: "module", mode: "160000", type: "commit", sha: submoduleSha }),
        ]),
      }),
    );

    const invalidEntries = [
      { path: "bad", mode: "100600", type: "blob", content: "bad" },
      { path: "bad", mode: "100644", type: "tree", sha: head.commit.tree.sha },
      { path: "bad", mode: "040000", type: "blob", content: "bad" },
      { path: "bad", mode: "160000", type: "blob", content: "bad" },
      { path: "bad", mode: "120000", type: "commit", sha: submoduleSha },
      { path: "bad", mode: "160000", type: "commit", sha: "not-a-sha" },
    ];
    for (const entry of invalidEntries) {
      const response = await app.request(`${base}/repos/octocat/hello-world/git/trees`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ tree: [entry] }),
      });
      expect(response.status, JSON.stringify(entry)).toBe(422);
    }
  });

  it("formats symlinks and submodules through the Contents API", async () => {
    const commits = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await commits.json()) as Array<{ sha: string; commit: { tree: { sha: string } } }>;
    const submoduleSha = "c".repeat(40);
    const gitmodules = [
      '[submodule "vendor/mod"]',
      "\tpath = vendor/mod",
      "\turl = https://github.com/acme/dependency.git",
      "",
    ].join("\n");
    const tree = await app.request(`${base}/repos/octocat/hello-world/git/trees`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        base_tree: head.commit.tree.sha,
        tree: [
          { path: ".gitmodules", mode: "100644", type: "blob", content: gitmodules },
          { path: "target.txt", mode: "100644", type: "blob", content: "target\n" },
          { path: "link.txt", mode: "120000", type: "blob", content: "target.txt" },
          { path: "broken-link", mode: "120000", type: "blob", content: "missing.txt" },
          { path: "vendor/mod", mode: "160000", type: "commit", sha: submoduleSha },
        ],
      }),
    });
    expect(tree.status).toBe(201);
    const treeBody = (await tree.json()) as { sha: string };
    const commit = await app.request(`${base}/repos/octocat/hello-world/git/commits`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ message: "Add special entries", tree: treeBody.sha, parents: [head.sha] }),
    });
    expect(commit.status).toBe(201);
    const commitBody = (await commit.json()) as { sha: string };
    const update = await app.request(`${base}/repos/octocat/hello-world/git/refs/heads/main`, {
      method: "PATCH",
      headers: jsonHeaders(),
      body: JSON.stringify({ sha: commitBody.sha }),
    });
    expect(update.status).toBe(200);

    const link = await app.request(`${base}/repos/octocat/hello-world/contents/link.txt`, {
      headers: authHeaders(),
    });
    expect(link.status).toBe(200);
    const linkBody = (await link.json()) as { type: string; content: string };
    expect(linkBody.type).toBe("file");
    expect(Buffer.from(linkBody.content, "base64").toString("utf8")).toBe("target\n");
    const rawLink = await app.request(`${base}/octocat/hello-world/raw/main/link.txt`, { headers: authHeaders() });
    expect(rawLink.status).toBe(200);
    expect(await rawLink.text()).toBe("target\n");
    const negotiatedLink = await app.request(`${base}/repos/octocat/hello-world/contents/link.txt`, {
      headers: { ...authHeaders(), Accept: "application/vnd.github.raw+json" },
    });
    expect(negotiatedLink.status).toBe(200);
    expect(await negotiatedLink.text()).toBe("target\n");

    const broken = await app.request(`${base}/repos/octocat/hello-world/contents/broken-link`, {
      headers: authHeaders(),
    });
    expect(broken.status).toBe(200);
    expect(await broken.json()).toEqual(
      expect.objectContaining({ type: "symlink", target: "missing.txt", size: "missing.txt".length }),
    );

    const submodule = await app.request(`${base}/repos/octocat/hello-world/contents/vendor/mod`, {
      headers: authHeaders(),
    });
    expect(submodule.status).toBe(200);
    expect(await submodule.json()).toEqual(
      expect.objectContaining({
        type: "submodule",
        submodule_git_url: "https://github.com/acme/dependency.git",
        sha: submoduleSha,
        download_url: null,
        git_url: `${base}/repos/acme/dependency/git/trees/${submoduleSha}`,
        html_url: `${base}/acme/dependency/tree/${submoduleSha}`,
      }),
    );
    const negotiatedSubmodule = await app.request(`${base}/repos/octocat/hello-world/contents/vendor/mod`, {
      headers: { ...authHeaders(), Accept: "application/vnd.github.raw" },
    });
    expect(negotiatedSubmodule.status).toBe(200);
    expect(await negotiatedSubmodule.json()).toEqual(expect.objectContaining({ type: "submodule" }));
    const listing = await app.request(`${base}/repos/octocat/hello-world/contents/vendor`, {
      headers: authHeaders(),
    });
    expect(listing.status).toBe(200);
    expect(await listing.json()).toEqual([
      expect.objectContaining({
        type: "file",
        name: "mod",
        submodule_git_url: "https://github.com/acme/dependency.git",
        download_url: null,
      }),
    ]);
  });

  it("preserves submodules when Contents writes rebuild a neighboring tree", async () => {
    const commits = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await commits.json()) as Array<{ sha: string; commit: { tree: { sha: string } } }>;
    const submoduleSha = "b".repeat(40);
    const tree = await app.request(`${base}/repos/octocat/hello-world/git/trees`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        base_tree: head.commit.tree.sha,
        tree: [{ path: "vendor/mod", mode: "160000", type: "commit", sha: submoduleSha }],
      }),
    });
    expect(tree.status).toBe(201);
    const treeBody = (await tree.json()) as { sha: string };
    const commit = await app.request(`${base}/repos/octocat/hello-world/git/commits`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ message: "Add submodule", tree: treeBody.sha, parents: [head.sha] }),
    });
    expect(commit.status).toBe(201);
    const commitBody = (await commit.json()) as { sha: string };
    const update = await app.request(`${base}/repos/octocat/hello-world/git/refs/heads/main`, {
      method: "PATCH",
      headers: jsonHeaders(),
      body: JSON.stringify({ sha: commitBody.sha }),
    });
    expect(update.status).toBe(200);

    expect((await putFile(app, "vendor/other.txt", "neighbor\n")).status).toBe(201);
    const recursive = await app.request(`${base}/repos/octocat/hello-world/git/trees/main?recursive=1`, {
      headers: authHeaders(),
    });
    expect(recursive.status).toBe(200);
    expect((await recursive.json()) as { tree: unknown[] }).toEqual(
      expect.objectContaining({
        tree: expect.arrayContaining([
          expect.objectContaining({ path: "vendor/mod", mode: "160000", type: "commit", sha: submoduleSha }),
          expect.objectContaining({ path: "vendor/other.txt", mode: "100644", type: "blob" }),
        ]),
      }),
    );
  });

  it("gets trees by branch and tag refs", async () => {
    const commits = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await commits.json()) as Array<{ sha: string; commit: { tree: { sha: string } } }>;
    const tag = await app.request(`${base}/repos/octocat/hello-world/git/refs`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ ref: "refs/tags/tree-test", sha: head.sha }),
    });
    expect(tag.status).toBe(201);

    for (const ref of ["main", "tree-test"]) {
      const response = await app.request(`${base}/repos/octocat/hello-world/git/trees/${ref}`, {
        headers: authHeaders(),
      });
      expect(response.status, ref).toBe(200);
      expect(await response.json()).toEqual(expect.objectContaining({ sha: head.commit.tree.sha }));
    }
  });

  it("deletes base-tree entries whose SHA is null", async () => {
    const created = await putFile(app, "src/remove.txt", "remove me\n");
    const createdBody = (await created.json()) as { commit: { sha: string; tree: { sha: string } } };

    const tree = await app.request(`${base}/repos/octocat/hello-world/git/trees`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        base_tree: createdBody.commit.tree.sha,
        tree: [{ path: "src/remove.txt", mode: "100644", type: "blob", sha: null }],
      }),
    });
    expect(tree.status).toBe(201);
    const treeBody = (await tree.json()) as { sha: string };

    const nonexistent = await app.request(`${base}/repos/octocat/hello-world/git/trees`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        base_tree: createdBody.commit.tree.sha,
        tree: [{ path: "src/missing.txt", mode: "100644", type: "blob", sha: null }],
      }),
    });
    expect(nonexistent.status).toBe(422);

    const commit = await app.request(`${base}/repos/octocat/hello-world/git/commits`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        message: "Delete through Git Data",
        tree: treeBody.sha,
        parents: [createdBody.commit.sha],
      }),
    });
    expect(commit.status).toBe(201);
    const commitBody = (await commit.json()) as { sha: string };

    const updateRef = await app.request(`${base}/repos/octocat/hello-world/git/refs/heads/main`, {
      method: "PATCH",
      headers: jsonHeaders(),
      body: JSON.stringify({ sha: commitBody.sha }),
    });
    expect(updateRef.status).toBe(200);

    const removed = await app.request(`${base}/repos/octocat/hello-world/contents/src/remove.txt`, {
      headers: authHeaders(),
    });
    expect(removed.status).toBe(404);
  });

  it("initializes an empty repository even when loose Git objects exist", async () => {
    const blob = await app.request(`${base}/repos/octocat/empty-repo/git/blobs`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ content: "loose\n", encoding: "utf-8" }),
    });
    expect(blob.status).toBe(201);
    const blobBody = (await blob.json()) as { sha: string };
    const tree = await app.request(`${base}/repos/octocat/empty-repo/git/trees`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        tree: [{ path: "loose.txt", mode: "100644", type: "blob", sha: blobBody.sha }],
      }),
    });
    expect(tree.status).toBe(201);
    const treeBody = (await tree.json()) as { sha: string };
    const looseCommit = await app.request(`${base}/repos/octocat/empty-repo/git/commits`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ message: "Loose commit", tree: treeBody.sha, parents: [] }),
    });
    expect(looseCommit.status).toBe(201);

    const initialized = await app.request(`${base}/repos/octocat/empty-repo/contents/README.md`, {
      method: "PUT",
      headers: jsonHeaders(),
      body: JSON.stringify({
        message: "Initialize repository",
        content: Buffer.from("# Empty\n", "utf8").toString("base64"),
      }),
    });
    expect(initialized.status).toBe(201);
    const initializedBody = (await initialized.json()) as { commit: { parents: unknown[] } };
    expect(initializedBody.commit.parents).toEqual([]);

    const contents = await app.request(`${base}/repos/octocat/empty-repo/contents/README.md`, {
      headers: authHeaders(),
    });
    expect(contents.status).toBe(200);
  });

  it("keeps archived repositories read-only across Contents and Git Data", async () => {
    const { app, store } = createTestApp();
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    gh.repos.update(repo.id, { archived: true });

    const read = await app.request(`${base}/repos/octocat/hello-world/contents/README.md`, {
      headers: authHeaders(),
    });
    expect(read.status).toBe(200);

    const contentsWrite = await putFile(app, "archived.txt", "blocked\n");
    expect(contentsWrite.status).toBe(403);
    expect((await contentsWrite.json()) as { message: string }).toEqual(
      expect.objectContaining({ message: "Repository was archived so is read-only." }),
    );

    const blobWrite = await app.request(`${base}/repos/octocat/hello-world/git/blobs`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ content: "blocked", encoding: "utf-8" }),
    });
    expect(blobWrite.status).toBe(403);
  });
});

describe("GitHub commits routes", () => {
  let app: Hono;

  beforeEach(() => {
    app = createTestApp().app;
  });

  it("lists commits newest first", async () => {
    await putFile(app, "a.txt", "a\n");
    await putFile(app, "b.txt", "b\n");

    const res = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ sha: string; commit: { message: string } }>;
    expect(body).toHaveLength(3);
    expect(body[0].commit.message).toBe("Update b.txt");
    expect(body[2].commit.message).toBe("Initial commit");
  });

  it("keeps the branch head before newer-dated parents", async () => {
    const list = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await list.json()) as Array<{ sha: string; commit: { tree: { sha: string } } }>;
    const oldIdentity = { name: "Old Commit", email: "old@example.com", date: "2000-01-02T03:04:05Z" };
    const created = await app.request(`${base}/repos/octocat/hello-world/git/commits`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        message: "Old-dated child",
        tree: head.commit.tree.sha,
        parents: [head.sha],
        author: oldIdentity,
        committer: oldIdentity,
      }),
    });
    const createdBody = (await created.json()) as { sha: string };
    const updated = await app.request(`${base}/repos/octocat/hello-world/git/refs/heads/main`, {
      method: "PATCH",
      headers: jsonHeaders(),
      body: JSON.stringify({ sha: createdBody.sha }),
    });
    expect(updated.status).toBe(200);

    const firstPage = await app.request(`${base}/repos/octocat/hello-world/commits?per_page=1`, {
      headers: authHeaders(),
    });
    expect(((await firstPage.json()) as Array<{ sha: string }>)[0].sha).toBe(createdBody.sha);
  });

  it("uses canonical Git identities for Git Data and Contents commits", async () => {
    const list = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await list.json()) as Array<{ sha: string; commit: { tree: { sha: string } } }>;
    const identity = { name: "Fixture User", email: "fixture@example.com", date: "2024-01-02T03:04:05Z" };
    const requestBody = {
      message: "Deterministic commit",
      tree: head.commit.tree.sha,
      parents: [head.sha],
      author: identity,
      committer: identity,
    };
    const createGitCommit = () =>
      app.request(`${base}/repos/octocat/hello-world/git/commits`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify(requestBody),
      });

    const first = await createGitCommit();
    const firstBody = (await first.json()) as {
      sha: string;
      message: string;
      tree: { sha: string };
      parents: Array<{ sha: string }>;
      author: typeof identity;
      committer: typeof identity;
    };
    const second = await createGitCommit();
    const secondBody = (await second.json()) as { sha: string };
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(firstBody.sha).toBe(gitCommitSha(firstBody));
    expect(secondBody.sha).toBe(firstBody.sha);

    const contents = await putFile(app, "canonical.txt", "canonical\n", {
      author: identity,
      committer: identity,
    });
    const contentsBody = (await contents.json()) as {
      commit: {
        sha: string;
        message: string;
        tree: { sha: string };
        parents: Array<{ sha: string }>;
        author: typeof identity;
        committer: typeof identity;
      };
    };
    expect(contents.status).toBe(201);
    expect(contentsBody.commit.sha).toBe(gitCommitSha(contentsBody.commit));
  });

  it("filters commits by path", async () => {
    await putFile(app, "a.txt", "a\n");
    await putFile(app, "b.txt", "b\n");

    const res = await app.request(`${base}/repos/octocat/hello-world/commits?path=b.txt`, {
      headers: authHeaders(),
    });
    const body = (await res.json()) as Array<{ commit: { message: string } }>;
    expect(body).toHaveLength(1);
    expect(body[0].commit.message).toBe("Update b.txt");
  });

  it("filters commits by directory path", async () => {
    await putFile(app, "src/index.ts", "one\n");
    await putFile(app, "src/nested/file.ts", "two\n");
    await putFile(app, "outside.ts", "outside\n");

    const res = await app.request(`${base}/repos/octocat/hello-world/commits?path=src`, {
      headers: authHeaders(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ commit: { message: string } }>;
    expect(body.map((item) => item.commit.message)).toEqual(["Update src/nested/file.ts", "Update src/index.ts"]);
  });

  it("409s on an empty repository", async () => {
    const res = await app.request(`${base}/repos/octocat/empty-repo/commits`, { headers: authHeaders() });
    expect(res.status).toBe(409);
  });

  it("returns a single commit with files and stats", async () => {
    const created = await putFile(app, "notes.txt", "one\ntwo\n");
    const createdBody = (await created.json()) as { commit: { sha: string } };

    const res = await app.request(`${base}/repos/octocat/hello-world/commits/${createdBody.commit.sha}`, {
      headers: authHeaders(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      sha: string;
      stats: { additions: number; deletions: number; total: number };
      files: Array<{ filename: string; status: string; additions: number; patch?: string }>;
    };
    expect(body.sha).toBe(createdBody.commit.sha);
    expect(body.files).toHaveLength(1);
    expect(body.files[0].filename).toBe("notes.txt");
    expect(body.files[0].status).toBe("added");
    expect(body.files[0].additions).toBe(2);
    expect(body.files[0].patch).toContain("+one");
    expect(body.stats.additions).toBe(2);
  });

  it("paginates a single commit file list and serves its raw URLs", async () => {
    const commits = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await commits.json()) as Array<{ sha: string }>;
    const gitCommit = await app.request(`${base}/repos/octocat/hello-world/git/commits/${head.sha}`, {
      headers: authHeaders(),
    });
    const gitCommitBody = (await gitCommit.json()) as { tree: { sha: string } };
    const tree = await app.request(`${base}/repos/octocat/hello-world/git/trees`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        base_tree: gitCommitBody.tree.sha,
        tree: ["a.txt", "b.txt", "c.txt"].map((path) => ({
          path,
          mode: "100644",
          type: "blob",
          content: `${path}\n`,
        })),
      }),
    });
    const treeBody = (await tree.json()) as { sha: string };
    const created = await app.request(`${base}/repos/octocat/hello-world/git/commits`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ message: "Add three files", tree: treeBody.sha, parents: [head.sha] }),
    });
    const createdBody = (await created.json()) as { sha: string };

    const first = await app.request(`${base}/repos/octocat/hello-world/commits/${createdBody.sha}?per_page=2&page=1`, {
      headers: authHeaders(),
    });
    expect(first.status).toBe(200);
    expect(first.headers.get("link")).toContain('rel="next"');
    const firstBody = (await first.json()) as {
      stats: { additions: number };
      files: Array<{ filename: string; raw_url: string }>;
    };
    expect(firstBody.stats.additions).toBe(3);
    expect(firstBody.files.map((file) => file.filename)).toEqual(["a.txt", "b.txt"]);
    const raw = await app.request(firstBody.files[0].raw_url, { headers: authHeaders() });
    expect(raw.status).toBe(200);
    expect(await raw.text()).toBe("a.txt\n");

    const second = await app.request(`${base}/repos/octocat/hello-world/commits/${createdBody.sha}?per_page=2&page=2`, {
      headers: authHeaders(),
    });
    expect(second.status).toBe(200);
    expect(second.headers.get("link")).toContain('rel="prev"');
    const secondBody = (await second.json()) as {
      stats: { additions: number };
      files: Array<{ filename: string }>;
    };
    expect(secondBody.stats.additions).toBe(3);
    expect(secondBody.files.map((file) => file.filename)).toEqual(["c.txt"]);
  });

  it("reports trailing-newline-only changes in commit diffs", async () => {
    const created = await putFile(app, "newline.txt", "x");
    const createdBody = (await created.json()) as { content: { sha: string } };
    const updated = await putFile(app, "newline.txt", "x\n", { sha: createdBody.content.sha });
    const updatedBody = (await updated.json()) as { commit: { sha: string } };

    const commit = await app.request(`${base}/repos/octocat/hello-world/commits/${updatedBody.commit.sha}`, {
      headers: authHeaders(),
    });
    const commitBody = (await commit.json()) as {
      stats: { additions: number; deletions: number };
      files: Array<{ additions: number; deletions: number; patch?: string }>;
    };
    expect(commitBody.stats).toEqual(expect.objectContaining({ additions: 1, deletions: 1 }));
    expect(commitBody.files[0]).toEqual(expect.objectContaining({ additions: 1, deletions: 1 }));
    expect(commitBody.files[0].patch).toContain("No newline at end of file");
  });

  it("reports sparse changes accurately in large files", async () => {
    const original = Array.from({ length: 1_000 }, (_, index) => `line ${index + 1}\n`);
    const created = await putFile(app, "large.txt", original.join(""));
    const createdBody = (await created.json()) as { content: { sha: string } };

    const changed = [...original];
    changed[99] = "changed line 100\n";
    changed[899] = "changed line 900\n";
    const updated = await putFile(app, "large.txt", changed.join(""), { sha: createdBody.content.sha });
    const updatedBody = (await updated.json()) as { commit: { sha: string } };

    const commit = await app.request(`${base}/repos/octocat/hello-world/commits/${updatedBody.commit.sha}`, {
      headers: authHeaders(),
    });
    expect(commit.status).toBe(200);
    const commitBody = (await commit.json()) as {
      stats: { additions: number; deletions: number };
      files: Array<{ additions: number; deletions: number; patch?: string }>;
    };
    expect(commitBody.stats).toEqual(expect.objectContaining({ additions: 2, deletions: 2 }));
    expect(commitBody.files[0]).toEqual(expect.objectContaining({ additions: 2, deletions: 2 }));
    expect(commitBody.files[0].patch).toContain("changed line 100");
    expect(commitBody.files[0].patch).toContain("changed line 900");
  });

  it("reports mode-only changes in commit details and comparisons", async () => {
    const list = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await list.json()) as Array<{ sha: string }>;
    const gitCommit = await app.request(`${base}/repos/octocat/hello-world/git/commits/${head.sha}`, {
      headers: authHeaders(),
    });
    const gitCommitBody = (await gitCommit.json()) as { tree: { sha: string } };
    const readme = await app.request(`${base}/repos/octocat/hello-world/contents/README.md`, {
      headers: authHeaders(),
    });
    const readmeBody = (await readme.json()) as { sha: string };

    const tree = await app.request(`${base}/repos/octocat/hello-world/git/trees`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        base_tree: gitCommitBody.tree.sha,
        tree: [{ path: "README.md", mode: "100755", type: "blob", sha: readmeBody.sha }],
      }),
    });
    expect(tree.status).toBe(201);
    const treeBody = (await tree.json()) as { sha: string };
    const created = await app.request(`${base}/repos/octocat/hello-world/git/commits`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ message: "Make README executable", tree: treeBody.sha, parents: [head.sha] }),
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { sha: string };

    const updateRef = await app.request(`${base}/repos/octocat/hello-world/git/refs/heads/main`, {
      method: "PATCH",
      headers: jsonHeaders(),
      body: JSON.stringify({ sha: createdBody.sha }),
    });
    expect(updateRef.status).toBe(200);

    const pathHistory = await app.request(`${base}/repos/octocat/hello-world/commits?path=README.md`, {
      headers: authHeaders(),
    });
    expect(pathHistory.status).toBe(200);
    expect(((await pathHistory.json()) as Array<{ sha: string }>).map((item) => item.sha)).toContain(createdBody.sha);

    const commit = await app.request(`${base}/repos/octocat/hello-world/commits/${createdBody.sha}`, {
      headers: authHeaders(),
    });
    expect(commit.status).toBe(200);
    const commitBody = (await commit.json()) as {
      stats: { additions: number; deletions: number; total: number };
      files: Array<Record<string, unknown>>;
    };
    expect(commitBody.stats).toEqual({ additions: 0, deletions: 0, total: 0 });
    expect(commitBody.files).toHaveLength(1);
    expect(commitBody.files[0]).toEqual(
      expect.objectContaining({ filename: "README.md", status: "modified", additions: 0, deletions: 0, changes: 0 }),
    );
    expect(commitBody.files[0]).not.toHaveProperty("patch");

    const comparison = await app.request(`${base}/repos/octocat/hello-world/compare/${head.sha}...${createdBody.sha}`, {
      headers: authHeaders(),
    });
    expect(comparison.status).toBe(200);
    const comparisonBody = (await comparison.json()) as { files: Array<Record<string, unknown>> };
    expect(comparisonBody.files).toEqual([
      expect.objectContaining({ filename: "README.md", status: "modified", additions: 0, deletions: 0, changes: 0 }),
    ]);
  });

  it("reports exact blob moves as renames", async () => {
    const original = await putFile(app, "old-name.txt", "unchanged\n");
    const originalBody = (await original.json()) as { content: { sha: string } };
    const list = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await list.json()) as Array<{ sha: string; commit: { tree: { sha: string } } }>;

    const tree = await app.request(`${base}/repos/octocat/hello-world/git/trees`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        base_tree: head.commit.tree.sha,
        tree: [
          { path: "old-name.txt", mode: "100644", type: "blob", sha: null },
          { path: "new-name.txt", mode: "100644", type: "blob", sha: originalBody.content.sha },
        ],
      }),
    });
    const treeBody = (await tree.json()) as { sha: string };
    const created = await app.request(`${base}/repos/octocat/hello-world/git/commits`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ message: "Rename file", tree: treeBody.sha, parents: [head.sha] }),
    });
    const createdBody = (await created.json()) as { sha: string };
    const updated = await app.request(`${base}/repos/octocat/hello-world/git/refs/heads/main`, {
      method: "PATCH",
      headers: jsonHeaders(),
      body: JSON.stringify({ sha: createdBody.sha }),
    });
    expect(updated.status).toBe(200);

    const detail = await app.request(`${base}/repos/octocat/hello-world/commits/${createdBody.sha}`, {
      headers: authHeaders(),
    });
    const detailBody = (await detail.json()) as {
      stats: { additions: number; deletions: number; total: number };
      files: Array<Record<string, unknown>>;
    };
    expect(detailBody.stats).toEqual({ additions: 0, deletions: 0, total: 0 });
    expect(detailBody.files).toEqual([
      expect.objectContaining({
        filename: "new-name.txt",
        previous_filename: "old-name.txt",
        status: "renamed",
        additions: 0,
        deletions: 0,
        changes: 0,
      }),
    ]);

    const comparison = await app.request(`${base}/repos/octocat/hello-world/compare/${head.sha}...${createdBody.sha}`, {
      headers: authHeaders(),
    });
    expect(((await comparison.json()) as { files: Array<Record<string, unknown>> }).files).toEqual([
      expect.objectContaining({
        filename: "new-name.txt",
        previous_filename: "old-name.txt",
        status: "renamed",
      }),
    ]);
  });

  it("rejects default and disallowed protected branch deletion", async () => {
    const commits = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await commits.json()) as Array<{ sha: string }>;
    const createBranch = await app.request(`${base}/repos/octocat/hello-world/git/refs`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ ref: "refs/heads/protected", sha: head.sha }),
    });
    expect(createBranch.status).toBe(201);

    const protectionBody = {
      required_status_checks: null,
      enforce_admins: true,
      required_pull_request_reviews: null,
      restrictions: null,
      required_linear_history: false,
      allow_force_pushes: false,
      allow_deletions: false,
      required_signatures: false,
    };
    const protect = await app.request(`${base}/repos/octocat/hello-world/branches/protected/protection`, {
      method: "PUT",
      headers: jsonHeaders(),
      body: JSON.stringify(protectionBody),
    });
    expect(protect.status).toBe(200);

    const deleteDefault = await app.request(`${base}/repos/octocat/hello-world/git/refs/heads/main`, {
      method: "DELETE",
      headers: authHeaders(),
    });
    expect(deleteDefault.status).toBe(422);
    const defaultStillExists = await app.request(`${base}/repos/octocat/hello-world/git/ref/heads/main`, {
      headers: authHeaders(),
    });
    expect(defaultStillExists.status).toBe(200);

    const deleteProtected = await app.request(`${base}/repos/octocat/hello-world/git/refs/heads/protected`, {
      method: "DELETE",
      headers: authHeaders(),
    });
    expect(deleteProtected.status).toBe(409);

    const stillExists = await app.request(`${base}/repos/octocat/hello-world/git/ref/heads/protected`, {
      headers: authHeaders(),
    });
    expect(stillExists.status).toBe(200);

    const allowDeletion = await app.request(`${base}/repos/octocat/hello-world/branches/protected/protection`, {
      method: "PUT",
      headers: jsonHeaders(),
      body: JSON.stringify({ ...protectionBody, allow_deletions: true }),
    });
    expect(allowDeletion.status).toBe(200);

    const deleted = await app.request(`${base}/repos/octocat/hello-world/git/refs/heads/protected`, {
      method: "DELETE",
      headers: authHeaders(),
    });
    expect(deleted.status).toBe(204);
    const noLongerExists = await app.request(`${base}/repos/octocat/hello-world/git/ref/heads/protected`, {
      headers: authHeaders(),
    });
    expect(noLongerExists.status).toBe(404);
  });

  it("keeps Git Data and REST commit response shapes distinct", async () => {
    const list = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await list.json()) as Array<{ sha: string }>;

    const gitData = await app.request(`${base}/repos/octocat/hello-world/git/commits/${head.sha}`, {
      headers: authHeaders(),
    });
    expect(gitData.status).toBe(200);
    const gitDataBody = (await gitData.json()) as Record<string, unknown> & {
      tree: { sha: string };
      author: { name: string; email: string; date: string };
    };
    expect(gitDataBody.tree.sha).toBeTruthy();
    expect(gitDataBody.author.email).toBeTruthy();
    expect(gitDataBody).not.toHaveProperty("commit");
    expect(gitDataBody).not.toHaveProperty("stats");
    expect(gitDataBody).not.toHaveProperty("files");

    const rest = await app.request(`${base}/repos/octocat/hello-world/commits/${head.sha}`, {
      headers: authHeaders(),
    });
    expect(rest.status).toBe(200);
    const restBody = (await rest.json()) as Record<string, unknown>;
    expect(restBody).toHaveProperty("commit");
    expect(restBody).toHaveProperty("stats");
    expect(restBody).toHaveProperty("files");
    expect(restBody).not.toHaveProperty("tree");
  });

  it("resolves documented branch, tag, and sha commit references", async () => {
    const created = await putFile(app, "notes.txt", "one\n");
    const createdBody = (await created.json()) as { commit: { sha: string } };

    const byBranch = await app.request(`${base}/repos/octocat/hello-world/commits/main`, { headers: authHeaders() });
    expect(byBranch.status).toBe(200);
    expect(((await byBranch.json()) as { sha: string }).sha).toBe(createdBody.commit.sha);

    const byHeadRef = await app.request(`${base}/repos/octocat/hello-world/commits/heads/main`, {
      headers: authHeaders(),
    });
    expect(byHeadRef.status).toBe(200);
    expect(((await byHeadRef.json()) as { sha: string }).sha).toBe(createdBody.commit.sha);

    const tag = await app.request(`${base}/repos/octocat/hello-world/git/refs`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ ref: "refs/tags/v1", sha: createdBody.commit.sha }),
    });
    expect(tag.status).toBe(201);
    const byTagRef = await app.request(`${base}/repos/octocat/hello-world/commits/tags/v1`, {
      headers: authHeaders(),
    });
    expect(byTagRef.status).toBe(200);
    expect(((await byTagRef.json()) as { sha: string }).sha).toBe(createdBody.commit.sha);

    const byPrefix = await app.request(
      `${base}/repos/octocat/hello-world/commits/${createdBody.commit.sha.slice(0, 8)}`,
      { headers: authHeaders() },
    );
    expect(byPrefix.status).toBe(200);
    expect(((await byPrefix.json()) as { sha: string }).sha).toBe(createdBody.commit.sha);
  });

  it("does not resolve an annotated tag object until a tag ref points to it", async () => {
    const list = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await list.json()) as Array<{ sha: string }>;
    const tag = await app.request(`${base}/repos/octocat/hello-world/git/tags`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        tag: "v1",
        message: "Version 1",
        object: head.sha,
        type: "commit",
        tagger: { name: "Octocat", email: "octocat@example.com", date: "2024-01-02T03:04:05Z" },
      }),
    });
    expect(tag.status).toBe(201);
    const tagBody = (await tag.json()) as { sha: string };

    expect(
      (
        await app.request(`${base}/repos/octocat/hello-world/commits/v1`, {
          headers: authHeaders(),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`${base}/repos/octocat/hello-world/contents/README.md?ref=v1`, {
          headers: authHeaders(),
        })
      ).status,
    ).toBe(404);

    const ref = await app.request(`${base}/repos/octocat/hello-world/git/refs`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ ref: "refs/tags/v1", sha: tagBody.sha }),
    });
    expect(ref.status).toBe(201);

    expect(
      (
        await app.request(`${base}/repos/octocat/hello-world/commits/v1`, {
          headers: authHeaders(),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(`${base}/repos/octocat/hello-world/contents/README.md?ref=v1`, {
          headers: authHeaders(),
        })
      ).status,
    ).toBe(200);
  });

  it("resolves percent signs in branch and comparison route parameters", async () => {
    const list = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await list.json()) as Array<{ sha: string }>;
    const branch = await app.request(`${base}/repos/octocat/hello-world/git/refs`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ ref: "refs/heads/release%", sha: head.sha }),
    });
    expect(branch.status).toBe(201);

    const commit = await app.request(`${base}/repos/octocat/hello-world/commits/release%25`, {
      headers: authHeaders(),
    });
    expect(commit.status).toBe(200);
    expect(((await commit.json()) as { sha: string }).sha).toBe(head.sha);

    const comparison = await app.request(`${base}/repos/octocat/hello-world/compare/main...release%25`, {
      headers: authHeaders(),
    });
    expect(comparison.status).toBe(200);
    expect(((await comparison.json()) as { status: string }).status).toBe("identical");

    const branchDetails = await app.request(`${base}/repos/octocat/hello-world/branches/release%25`, {
      headers: authHeaders(),
    });
    expect(branchDetails.status).toBe(200);
    expect(((await branchDetails.json()) as { name: string }).name).toBe("release%");
  });

  it("compares base...head", async () => {
    const first = await putFile(app, "notes.txt", "one\n");
    const firstBody = (await first.json()) as { content: { sha: string }; commit: { sha: string } };
    await putFile(app, "notes.txt", "one\ntwo\n", { sha: firstBody.content.sha });

    const res = await app.request(`${base}/repos/octocat/hello-world/compare/${firstBody.commit.sha}...main`, {
      headers: authHeaders(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      ahead_by: number;
      behind_by: number;
      total_commits: number;
      commits: Array<{ commit: { message: string } }>;
      files: Array<{ filename: string; status: string; patch?: string }>;
      merge_base_commit: { sha: string };
    };
    expect(body.status).toBe("ahead");
    expect(body.ahead_by).toBe(1);
    expect(body.behind_by).toBe(0);
    expect(body.total_commits).toBe(1);
    expect(body.commits[0].commit.message).toBe("Update notes.txt");
    expect(body.merge_base_commit.sha).toBe(firstBody.commit.sha);
    expect(body.files).toHaveLength(1);
    expect(body.files[0].filename).toBe("notes.txt");
    expect(body.files[0].status).toBe("modified");
    expect(body.files[0].patch).toContain("+two");
  });

  it("reports identical for the same ref on both sides", async () => {
    const res = await app.request(`${base}/repos/octocat/hello-world/compare/main...main`, {
      headers: authHeaders(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; ahead_by: number; files: unknown[] };
    expect(body.status).toBe("identical");
    expect(body.ahead_by).toBe(0);
    expect(body.files).toHaveLength(0);
  });

  it("paginates comparison commits and only returns files on the first page", async () => {
    const initialList = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [initial] = (await initialList.json()) as Array<{ sha: string }>;
    await putFile(app, "a.txt", "a\n");
    await putFile(app, "b.txt", "b\n");
    await putFile(app, "c.txt", "c\n");

    const first = await app.request(
      `${base}/repos/octocat/hello-world/compare/${initial.sha}...main?per_page=1&page=1`,
      { headers: authHeaders() },
    );
    expect(first.status).toBe(200);
    expect(first.headers.get("link")).toContain('rel="next"');
    const firstBody = (await first.json()) as { total_commits: number; commits: unknown[]; files: unknown[] };
    expect(firstBody.total_commits).toBe(3);
    expect(firstBody.commits).toHaveLength(1);
    expect(firstBody.files).toHaveLength(3);

    const second = await app.request(
      `${base}/repos/octocat/hello-world/compare/${initial.sha}...main?per_page=1&page=2`,
      { headers: authHeaders() },
    );
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as { total_commits: number; commits: unknown[]; files: unknown[] };
    expect(secondBody.total_commits).toBe(3);
    expect(secondBody.commits).toHaveLength(1);
    expect(secondBody.files).toHaveLength(0);
  });

  it("reports stored commit comment counts in list, detail, and comparison responses", async () => {
    const list = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await list.json()) as Array<{ sha: string; commit: { comment_count: number } }>;
    expect(head.commit.comment_count).toBe(0);

    const comment = await app.request(`${base}/repos/octocat/hello-world/commits/${head.sha}/comments`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ body: "A commit comment" }),
    });
    expect(comment.status).toBe(201);

    const updatedList = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [updatedHead] = (await updatedList.json()) as Array<{ commit: { comment_count: number } }>;
    expect(updatedHead.commit.comment_count).toBe(1);

    const detail = await app.request(`${base}/repos/octocat/hello-world/commits/${head.sha}`, {
      headers: authHeaders(),
    });
    expect(((await detail.json()) as { commit: { comment_count: number } }).commit.comment_count).toBe(1);

    const comparison = await app.request(`${base}/repos/octocat/hello-world/compare/main...main`, {
      headers: authHeaders(),
    });
    const comparisonBody = (await comparison.json()) as {
      base_commit: { commit: { comment_count: number } };
      merge_base_commit: { commit: { comment_count: number } };
    };
    expect(comparisonBody.base_commit.commit.comment_count).toBe(1);
    expect(comparisonBody.merge_base_commit.commit.comment_count).toBe(1);
  });

  it("does not shadow /commits/{sha}/comments", async () => {
    const list = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await list.json()) as Array<{ sha: string }>;
    const res = await app.request(`${base}/repos/octocat/hello-world/commits/${head.sha}/comments`, {
      headers: authHeaders(),
    });
    expect(res.status).toBe(200);
    expect(Array.isArray(await res.json())).toBe(true);
  });
});

describe("GitHub repository-by-id route", () => {
  let app: Hono;

  beforeEach(() => {
    app = createTestApp().app;
  });

  it("looks up a repo by numeric id", async () => {
    const byName = await app.request(`${base}/repos/octocat/hello-world`, { headers: authHeaders() });
    const repo = (await byName.json()) as { id: number };

    const byId = await app.request(`${base}/repositories/${repo.id}`, { headers: authHeaders() });
    expect(byId.status).toBe(200);
    const body = (await byId.json()) as { full_name: string };
    expect(body.full_name).toBe("octocat/hello-world");
  });

  it("404s on an unknown id", async () => {
    const res = await app.request(`${base}/repositories/999999`, { headers: authHeaders() });
    expect(res.status).toBe(404);
  });
});

describe("search result URLs resolve against the contents API", () => {
  it("GET on a code-search result url returns the file", async () => {
    const { app } = createTestApp();
    const search = await app.request(`${base}/search/code?q=hello-world`, { headers: authHeaders() });
    expect(search.status).toBe(200);
    const searchBody = (await search.json()) as { items: Array<{ url: string }> };
    expect(searchBody.items.length).toBeGreaterThan(0);

    const res = await app.request(searchBody.items[0].url, { headers: authHeaders() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { type: string };
    expect(body.type).toBe("file");
  });

  it("searches current default-branch paths and encodes result URLs", async () => {
    const { app } = createTestApp();
    expect((await putFile(app, "src/nested.txt", "nested-search-needle\n")).status).toBe(201);
    expect((await putFile(app, "My%20File%20%231.txt", "special-search-needle\n")).status).toBe(201);

    const deleted = await putFile(app, "deleted.txt", "deleted-search-needle\n");
    const deletedBody = (await deleted.json()) as { content: { sha: string } };
    expect(
      (
        await app.request(`${base}/repos/octocat/hello-world/contents/deleted.txt`, {
          method: "DELETE",
          headers: jsonHeaders(),
          body: JSON.stringify({ message: "Delete searchable file", sha: deletedBody.content.sha }),
        })
      ).status,
    ).toBe(200);

    const commits = await app.request(`${base}/repos/octocat/hello-world/commits`, { headers: authHeaders() });
    const [head] = (await commits.json()) as Array<{ sha: string }>;
    expect(
      (
        await app.request(`${base}/repos/octocat/hello-world/git/refs`, {
          method: "POST",
          headers: jsonHeaders(),
          body: JSON.stringify({ ref: "refs/heads/search-feature", sha: head.sha }),
        })
      ).status,
    ).toBe(201);
    expect(
      (await putFile(app, "feature-only.txt", "feature-search-needle\n", { branch: "search-feature" })).status,
    ).toBe(201);

    const search = async (term: string) => {
      const query = encodeURIComponent(`${term} repo:octocat/hello-world`);
      const response = await app.request(`${base}/search/code?q=${query}`, { headers: authHeaders() });
      expect(response.status).toBe(200);
      return (await response.json()) as {
        total_count: number;
        items: Array<{ path: string; url: string; html_url: string }>;
      };
    };

    const nested = await search("nested-search-needle");
    expect(nested.items).toHaveLength(1);
    expect(nested.items[0].path).toBe("src/nested.txt");
    expect((await app.request(nested.items[0].url, { headers: authHeaders() })).status).toBe(200);

    const special = await search("special-search-needle");
    expect(special.items).toHaveLength(1);
    expect(special.items[0].path).toBe("My File #1.txt");
    expect(special.items[0].url).toContain("My%20File%20%231.txt");
    expect(special.items[0].html_url).toContain("My%20File%20%231.txt");
    expect((await app.request(special.items[0].url, { headers: authHeaders() })).status).toBe(200);

    expect((await search("deleted-search-needle")).total_count).toBe(0);
    expect((await search("feature-search-needle")).total_count).toBe(0);
  });
});

/** Points a repository's default branch at a hand built tree. */
function setDefaultBranchHead(store: Store, fullName: string, treeSha: string): void {
  const gh = getGitHubStore(store);
  const repo = gh.repos.findOneBy("full_name", fullName)!;
  const date = new Date().toISOString();
  const commit = findOrCreateCommit(gh, repo.id, {
    message: `Tree for ${fullName}`,
    author_name: "octocat",
    author_email: "octocat@localhost",
    author_date: date,
    committer_name: "octocat",
    committer_email: "octocat@localhost",
    committer_date: date,
    tree_sha: treeSha,
    parent_shas: [],
    user_id: null,
  });
  const ref = gh.refs.findBy("repo_id", repo.id).find((r) => r.ref === `refs/heads/${repo.default_branch}`);
  if (ref) gh.refs.update(ref.id, { sha: commit.sha });
  const branch = gh.branches.findBy("repo_id", repo.id).find((b) => b.name === repo.default_branch);
  if (branch) gh.branches.update(branch.id, { sha: commit.sha });
}

/** Every parent directory a flat path makes a writer generate, in order. */
function generatedParents(path: string): string[] {
  const out: string[] = [];
  for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
    out.push(path.slice(0, slash));
  }
  return out;
}

describe("code search across a repository past the expansion budget", () => {
  it("skips a default branch too deep to walk and reports incomplete results", async () => {
    const { app, store } = createTestApp();
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "acme/other")!;
    const blob = findOrCreateBlob(gh, repo.id, Buffer.from("other-search-needle\n", "utf8"));
    let treeSha = findOrCreateTree(gh, repo.id, [
      { path: "leaf.txt", mode: "100644", type: "blob", sha: blob.sha, size: blob.size },
    ]).sha;
    // 64 composed subtrees spell a 65 component path, one component past what a walk expands.
    for (let level = 0; level < 64; level += 1) {
      treeSha = findOrCreateTree(gh, repo.id, [{ path: `d${level}`, mode: "040000", type: "tree", sha: treeSha }]).sha;
    }
    setDefaultBranchHead(store, "acme/other", treeSha);

    const res = await app.request(`${base}/search/code?q=hello-world`, { headers: authHeaders() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      total_count: number;
      incomplete_results: boolean;
      items: Array<{ repository: { full_name: string } }>;
    };
    // The repositories that can be walked are still searched, and the gap is reported.
    expect(body.incomplete_results).toBe(true);
    expect(body.total_count).toBeGreaterThan(0);
    expect(body.items.some((item) => item.repository.full_name === "octocat/hello-world")).toBe(true);
    expect(body.items.every((item) => item.repository.full_name !== "acme/other")).toBe(true);
  });
});

describe("tree and contents writes bounded by the expansion budget", () => {
  it("rejects a PUT whose generated parent directories pass the entry budget and keeps the branch usable", async () => {
    const { app, store } = createTestApp();
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const blob = findOrCreateBlob(gh, repo.id, Buffer.from("flat\n", "utf8"));
    // 4,999 flat paths generate 4,999 directories, so the branch already expands to 9,998 entries.
    const flat = findOrCreateTree(
      gh,
      repo.id,
      Array.from({ length: 4_999 }, (_, index) => ({
        path: `d${index}/f`,
        mode: "100644",
        type: "blob" as const,
        sha: blob.sha,
        size: blob.size,
      })),
    );
    setDefaultBranchHead(store, "octocat/hello-world", flat.sha);

    // The 61 parents this path generates push the branch past 10,000 entries, while one more file at
    // the root would still fit.
    const deepPath = `${Array.from({ length: 61 }, (_, index) => `p${index}`).join("/")}/f.txt`;
    const rejected = await putFile(app, deepPath, "deep\n");
    expect(rejected.status).toBe(422);
    expect(((await rejected.json()) as { message: string }).message).toContain("more than 10000 entries");

    // The rejected write left the branch readable and modifiable.
    const readable = await app.request(`${base}/repos/octocat/hello-world/contents/d0/f`, { headers: authHeaders() });
    expect(readable.status).toBe(200);
    expect((await putFile(app, "ok.txt", "ok\n")).status).toBe(201);
  });

  it("rejects a PUT whose generated parent directories pass the path metadata budget", async () => {
    const { app, store } = createTestApp();
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const blob = findOrCreateBlob(gh, repo.id, Buffer.from("deep\n", "utf8"));
    // A 16 level chain of 250 byte directories leaves room for 4,096 byte paths, so the branch can sit
    // just under the metadata budget and still be walkable.
    const prefix = Array.from({ length: 16 }, () => "d".repeat(250)).join("/");
    const name = (index: number) => `f${String(index).padStart(4, "0")}`.padEnd(4_096 - prefix.length - 1, "x");
    const chainBytes = generatedParents(`${prefix}/f`).reduce((sum, dir) => sum + dir.length + 1, 0);
    // The count leaves room for the parents the rejected write generates below.
    const count = Math.floor((MAX_EXPANDED_METADATA_BYTES - chainBytes - 100_000) / 4_096);
    expect(count * 4_096 + chainBytes).toBeLessThanOrEqual(MAX_EXPANDED_METADATA_BYTES);
    const head = findOrCreateTree(
      gh,
      repo.id,
      Array.from({ length: count }, (_, index) => ({
        path: `${prefix}/${name(index)}`,
        mode: "100644",
        type: "blob" as const,
        sha: blob.sha,
        size: blob.size,
      })),
    );
    setDefaultBranchHead(store, "octocat/hello-world", head.sha);

    // 63 generated parents of 64 bytes each add more path metadata than the branch has room for.
    const deepPath = `${Array.from({ length: 63 }, () => "p".repeat(64)).join("/")}/f`;
    const rejected = await putFile(app, deepPath, "deep\n");
    expect(rejected.status).toBe(422);
    expect(((await rejected.json()) as { message: string }).message).toContain("MiB of path metadata");

    // One more file in the root of the branch still fits, so the rejected write is what crossed.
    expect((await putFile(app, "ok.txt", "ok\n")).status).toBe(201);
  }, 20_000);

  it("rejects a tree whose generated parent directories pass the entry budget", async () => {
    const { app, store } = createTestApp();
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const blob = findOrCreateBlob(gh, repo.id, Buffer.from("x\n", "utf8"));
    // 5,001 flat paths need 5,001 generated directories, two entries past what a walk expands.
    const tree = Array.from({ length: 5_001 }, (_, index) => ({
      path: `d${index}/f`,
      mode: "100644",
      type: "blob",
      sha: blob.sha,
      size: blob.size,
    }));
    const res = await app.request(`${base}/repos/octocat/hello-world/git/trees`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ tree }),
    });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { message: string }).message).toContain("more than 10000 entries");
  });

  it("rejects inline tree content past the expansion budget without storing blobs", async () => {
    const { app, store } = createTestApp();
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const blobsBefore = gh.blobs.findBy("repo_id", repo.id).length;
    // 5,001 distinct inline files need 5,001 generated directories, two entries past the budget.
    const tree = Array.from({ length: 5_001 }, (_, index) => ({
      path: `d${index}/f`,
      mode: "100644",
      type: "blob",
      content: `inline content ${index}\n`,
    }));
    const res = await app.request(`${base}/repos/octocat/hello-world/git/trees`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ tree }),
    });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { message: string }).message).toContain("more than 10000 entries");
    // The budget is admitted before any inline content is hashed into a blob.
    expect(gh.blobs.findBy("repo_id", repo.id).length).toBe(blobsBefore);
  });

  it("rejects a tree whose base tree and referenced subtree together pass the entry budget", async () => {
    const { app, store } = createTestApp();
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const blob = findOrCreateBlob(gh, repo.id, Buffer.from("x\n", "utf8"));
    const entries = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => ({
        path: `${prefix}${index}.txt`,
        mode: "100644",
        type: "blob" as const,
        sha: blob.sha,
        size: blob.size,
      }));
    const baseTree = findOrCreateTree(gh, repo.id, entries("base", 5_000));
    const child = findOrCreateTree(gh, repo.id, entries("child", 5_000));
    const treesBefore = gh.trees.findBy("repo_id", repo.id).length;

    // The base tree keeps 5,000 entries and the referenced subtree adds 5,000 more under one
    // directory, so the merged tree expands to 10,001 entries even though the update names one path.
    const res = await app.request(`${base}/repos/octocat/hello-world/git/trees`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        base_tree: baseTree.sha,
        tree: [{ path: "copy", mode: "040000", type: "tree", sha: child.sha }],
      }),
    });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { message: string }).message).toContain("more than 10000 entries");
    // The read-only pass rejected the request before any tree was stored.
    expect(gh.trees.findBy("repo_id", repo.id).length).toBe(treesBefore);
  });

  it("charges an explicit directory and the parent a flat path generates once", async () => {
    const { app, store } = createTestApp();
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const blob = findOrCreateBlob(gh, repo.id, Buffer.from("x\n", "utf8"));
    const empty = findOrCreateTree(gh, repo.id, []);
    // Each directory is named both by an explicit tree entry and by the parent its file generates.
    // A pass that charged both would count 10,200 entries and reject a tree a walk reads as 6,800.
    const tree = [
      ...Array.from({ length: 3_400 }, (_, index) => ({
        path: `d${index}`,
        mode: "040000",
        type: "tree",
        sha: empty.sha,
      })),
      ...Array.from({ length: 3_400 }, (_, index) => ({
        path: `d${index}/f`,
        mode: "100644",
        type: "blob",
        sha: blob.sha,
        size: blob.size,
      })),
    ];
    const res = await app.request(`${base}/repos/octocat/hello-world/git/trees`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ tree }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { sha: string };
    const flat = flattenTree(gh, repo.id, body.sha);
    expect(flat.blobs.size).toBe(3_400);
    expect(flat.dirs.size).toBe(3_400);
  });

  it("charges one stored subtree the update assigns to nested paths", async () => {
    const { app, store } = createTestApp();
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const blob = findOrCreateBlob(gh, repo.id, Buffer.from("x\n", "utf8"));
    const entries = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        path: `f${index}.txt`,
        mode: "100644",
        type: "blob" as const,
        sha: blob.sha,
        size: blob.size,
      }));
    // Both directories start from the same stored tree, so it is a copy to charge at each path
    // rather than a cycle: the tree the update stores at `a` gains `b` and hashes to a new sha.
    const submit = (sha: string) =>
      app.request(`${base}/repos/octocat/hello-world/git/trees`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({
          tree: [
            { path: "a", mode: "040000", type: "tree", sha },
            { path: "a/b", mode: "040000", type: "tree", sha },
          ],
        }),
      });

    // 4,000 entries reached from two paths hold 8,002 entries together, which is within budget.
    const shared = findOrCreateTree(gh, repo.id, entries(4_000));
    expect((await submit(shared.sha)).status).toBe(201);

    // 5,000 entries at both paths hold 10,002 entries, so the same shape is refused rather than
    // accepted because the second path was mistaken for a repeat of the first.
    const larger = findOrCreateTree(gh, repo.id, entries(5_000));
    const treesBefore = gh.trees.findBy("repo_id", repo.id).length;
    const rejected = await submit(larger.sha);
    expect(rejected.status).toBe(422);
    expect(((await rejected.json()) as { message: string }).message).toContain("more than 10000 entries");
    // The read-only pass rejected the request before any tree was stored.
    expect(gh.trees.findBy("repo_id", repo.id).length).toBe(treesBefore);
  });
});
