import { describe, it, expect, afterEach } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, serve } from "@emulators/core";
import type { Store, TokenMap } from "@emulators/core";
import { createGitHubPlugin, getGitHubStore, seedFromConfig } from "../index.js";
import { nodeGitExecutor } from "../git-node.js";
import type { GitExecutor } from "../routes/git-http.js";
import { revokeOAuthToken } from "../tokens.js";

const base = "http://127.0.0.1:4321";
const json = { "Content-Type": "application/json" };

interface Call {
  method: string;
  path: string;
  status: number;
  body: string;
}

interface TestApp {
  store: Store;
  tokenMap: TokenMap;
  request: (path: string, init?: RequestInit) => Promise<Response>;
  calls: Call[];
}

interface StartOptions {
  strict?: boolean;
  fallback?: { login: string; id: number; scopes?: string[] };
  /** Runs once, after git asks for the refs to push and before it sends its pack. */
  beforePush?: (request: TestApp["request"]) => Promise<void>;
  /** Runs once, after git has taken a push into the mirror and before the store records it. */
  afterReceivePack?: (request: TestApp["request"]) => Promise<void>;
}

let app: TestApp;
let listener: Server | undefined;
let workDirs: string[] = [];
const gitAvailable = detectGit();

function detectGit(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function gitEnvironment(): NodeJS.ProcessEnv {
  // The client runs without inherited GIT_ variables, so a test that sets one for the server leaves the client alone.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return {
    ...inherited,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@localhost",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@localhost",
    LC_ALL: "C",
  };
}

function runGit(
  args: string[],
  cwd?: string,
  input?: Buffer | string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, env: gitEnvironment() });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.on("close", (code) =>
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      }),
    );
  });
}

async function workingDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "emulate-git-test-"));
  workDirs.push(dir);
  return dir;
}

function authenticatedUrl(owner: string, repo: string, token?: string): string {
  const credentials = token ? `${owner}:${token}@` : "";
  const port = (listener!.address() as AddressInfo).port;
  return `http://${credentials}127.0.0.1:${port}/${owner}/${repo}.git`;
}

async function clone(
  owner: string,
  repo: string,
  token?: string,
): Promise<{ dir: string; result: Awaited<ReturnType<typeof runGit>> }> {
  const dir = await workingDir();
  const target = join(dir, "checkout");
  const result = await runGit(["clone", authenticatedUrl(owner, repo, token), target]);
  return { dir: target, result };
}

function api(path: string, init: RequestInit = {}): Promise<Response> {
  return app.request(path, {
    ...init,
    headers: { Authorization: "Bearer test-token", ...(init.headers ?? {}) },
  });
}

async function jsonApi(path: string, method: string, body: unknown): Promise<Response> {
  return api(path, { method, headers: json, body: JSON.stringify(body) });
}

async function commitFile(dir: string, name: string, content: string, message: string): Promise<string> {
  await writeFile(join(dir, name), content);
  await runGit(["add", name], dir);
  const commit = await runGit(["commit", "-m", message], dir);
  expect(commit.code).toBe(0);
  const head = await runGit(["rev-parse", "HEAD"], dir);
  return head.stdout.trim();
}

async function startApp(options: StartOptions = {}): Promise<TestApp> {
  let request: TestApp["request"] = () => Promise.reject(new Error("The app is not ready"));
  let receivedOnce = false;
  const executor: GitExecutor = {
    ...nodeGitExecutor,
    async run(args, cwd, runOptions) {
      const result = await nodeGitExecutor.run(args, cwd, runOptions);
      const receive = args[0] === "receive-pack" && !args.includes("--advertise-refs");
      if (receive && options.afterReceivePack && !receivedOnce) {
        receivedOnce = true;
        await options.afterReceivePack(request);
      }
      return result;
    },
  };
  const githubPlugin = createGitHubPlugin(executor);
  const server = createServer(githubPlugin, {
    baseUrl: base,
    tokens: {
      "test-token": { login: "octocat", id: 1 },
      "hubot-token": { login: "hubot", id: 2 },
    },
    fallbackUser: options.fallback
      ? { login: options.fallback.login, id: options.fallback.id, scopes: options.fallback.scopes ?? ["repo", "user"] }
      : undefined,
  });
  githubPlugin.seed?.(server.store, base);
  seedFromConfig(server.store, base, {
    users: [{ login: "octocat" }, { login: "hubot" }],
    repos: [
      { owner: "octocat", name: "hello-world" },
      { owner: "octocat", name: "secret", private: true },
    ],
  });
  if (options.strict) server.store.setData("github.strict_scopes", true);

  const calls: Call[] = [];
  request = (path, init) => server.app.request(`${base}${path}`, init);
  let intercepted = false;
  listener = serve({
    port: 0,
    fetch: async (incoming) => {
      const url = new URL(incoming.url);
      if (
        !intercepted &&
        options.beforePush &&
        incoming.method === "POST" &&
        url.pathname.endsWith("/git-receive-pack")
      ) {
        intercepted = true;
        await options.beforePush(request);
      }
      const response = await server.app.fetch(incoming);
      if (/\/info\/refs$|\/git-(upload|receive)-pack$/.test(url.pathname)) {
        calls.push({
          method: incoming.method,
          path: url.pathname,
          status: response.status,
          body: response.status >= 400 ? await response.clone().text() : "",
        });
      }
      return response;
    },
  });
  await once(listener, "listening");

  app = { store: server.store, tokenMap: server.tokenMap, request, calls };
  return app;
}

/** Commits a file through the REST API on top of a branch and moves the ref, the way another client would. */
async function restCommit(request: TestApp["request"], owner: string, repo: string, branch: string): Promise<string> {
  const auth = { Authorization: "Bearer test-token" };
  const reference = await request(`/repos/${owner}/${repo}/git/ref/heads/${branch}`, { headers: auth });
  const head = ((await reference.json()) as { object: { sha: string } }).object.sha;
  const headCommit = await request(`/repos/${owner}/${repo}/git/commits/${head}`, { headers: auth });
  const baseTree = ((await headCommit.json()) as { tree: { sha: string } }).tree.sha;

  const created = await request(`/repos/${owner}/${repo}/git/blobs`, {
    method: "POST",
    headers: { ...auth, ...json },
    body: JSON.stringify({ content: "from the REST API\n", encoding: "utf-8" }),
  });
  const blob = ((await created.json()) as { sha: string }).sha;
  const treeResponse = await request(`/repos/${owner}/${repo}/git/trees`, {
    method: "POST",
    headers: { ...auth, ...json },
    body: JSON.stringify({
      base_tree: baseTree,
      tree: [{ path: "rest.txt", mode: "100644", type: "blob", sha: blob }],
    }),
  });
  const tree = ((await treeResponse.json()) as { sha: string }).sha;
  const commitResponse = await request(`/repos/${owner}/${repo}/git/commits`, {
    method: "POST",
    headers: { ...auth, ...json },
    body: JSON.stringify({ message: "From the REST API", tree, parents: [head] }),
  });
  const commit = ((await commitResponse.json()) as { sha: string }).sha;
  await request(`/repos/${owner}/${repo}/git/refs/heads/${branch}`, {
    method: "PATCH",
    headers: { ...auth, ...json },
    body: JSON.stringify({ sha: commit }),
  });
  return commit;
}

afterEach(async () => {
  if (listener) {
    const current = listener;
    listener = undefined;
    await new Promise<void>((resolve, reject) => {
      current.close((error) => (error ? reject(error) : resolve()));
      current.closeAllConnections();
    });
  }
  await Promise.all(workDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  workDirs = [];
});

describe.skipIf(!gitAvailable)("git smart HTTP", { timeout: 30_000 }, () => {
  it("clones a public repository over smart HTTP", async () => {
    await startApp();
    const { dir, result } = await clone("octocat", "hello-world");
    expect(result.code).toBe(0);

    expect(await readFile(join(dir, "README.md"), "utf8")).toBe("# hello-world\n");
    const log = await runGit(["log", "--format=%s"], dir);
    expect(log.stdout.trim()).toBe("Initial commit");

    const branch = await api("/repos/octocat/hello-world/branches/main");
    const body = (await branch.json()) as { commit: { sha: string } };
    const head = await runGit(["rev-parse", "HEAD"], dir);
    expect(head.stdout.trim()).toBe(body.commit.sha);
  });

  it("keeps a private repository behind credentials", async () => {
    await startApp();
    const anonymous = await app.request("/octocat/secret/info/refs?service=git-upload-pack");
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toContain("Basic");

    const basic = (login: string, secret: string) => `Basic ${Buffer.from(`${login}:${secret}`).toString("base64")}`;
    const withToken = await app.request("/octocat/secret/info/refs?service=git-upload-pack", {
      headers: { Authorization: basic("x-access-token", "test-token") },
    });
    expect(withToken.status).toBe(200);
    expect(withToken.headers.get("content-type")).toBe("application/x-git-upload-pack-advertisement");

    // A token that cannot see the repository learns no more than a request for a repository that does not exist.
    const outsider = await app.request("/octocat/secret/info/refs?service=git-upload-pack", {
      headers: { Authorization: basic("hubot", "hubot-token") },
    });
    expect(outsider.status).toBe(404);

    const denied = await clone("octocat", "secret");
    expect(denied.result.code).not.toBe(0);

    const allowed = await clone("octocat", "secret", "test-token");
    expect(allowed.result.code).toBe(0);
    expect(await readFile(join(allowed.dir, "README.md"), "utf8")).toBe("# secret\n");
  });

  it("serves a client that asks for the original protocol", async () => {
    await startApp();
    const dir = await workingDir();
    const result = await runGit([
      "-c",
      "protocol.version=0",
      "clone",
      authenticatedUrl("octocat", "hello-world"),
      join(dir, "checkout"),
    ]);
    expect(result.code).toBe(0);
    expect(await readFile(join(dir, "checkout", "README.md"), "utf8")).toBe("# hello-world\n");
  });

  it("pushes a commit and fetch returns it", async () => {
    await startApp();
    const first = await clone("octocat", "hello-world", "test-token");
    const second = await clone("octocat", "hello-world", "test-token");
    expect(first.result.code).toBe(0);
    expect(second.result.code).toBe(0);

    const pushed = await commitFile(first.dir, "notes.txt", "hello from a push\n", "Add notes");
    const push = await runGit(["push", "origin", "main"], first.dir);
    expect(push.code).toBe(0);

    const fetch = await runGit(["fetch", "origin"], second.dir);
    expect(fetch.code).toBe(0);
    const fetched = await runGit(["rev-parse", "origin/main"], second.dir);
    expect(fetched.stdout.trim()).toBe(pushed);

    const ref = await api("/repos/octocat/hello-world/git/ref/heads/main");
    expect(ref.status).toBe(200);
    expect(((await ref.json()) as { object: { sha: string } }).object.sha).toBe(pushed);

    const contents = await api("/repos/octocat/hello-world/contents/notes.txt?ref=main");
    expect(contents.status).toBe(200);
    const file = (await contents.json()) as { content: string; encoding: string };
    expect(Buffer.from(file.content, "base64").toString("utf8")).toBe("hello from a push\n");

    const commits = await api("/repos/octocat/hello-world/commits?sha=main");
    const list = (await commits.json()) as Array<{ commit: { message: string } }>;
    expect(list[0]?.commit.message).toBe("Add notes");
  });

  it("records pushed branches and tags", async () => {
    await startApp();
    const { dir, result } = await clone("octocat", "hello-world", "test-token");
    expect(result.code).toBe(0);

    const head = await commitFile(dir, "feature.txt", "feature\n", "Start feature");
    expect((await runGit(["push", "origin", "main"], dir)).code).toBe(0);
    expect((await runGit(["branch", "topic"], dir)).code).toBe(0);
    expect((await runGit(["push", "origin", "topic"], dir)).code).toBe(0);
    expect((await runGit(["tag", "v1.0.0"], dir)).code).toBe(0);
    expect((await runGit(["push", "origin", "v1.0.0"], dir)).code).toBe(0);

    const branches = (await (await api("/repos/octocat/hello-world/branches")).json()) as Array<{
      name: string;
      commit: { sha: string };
    }>;
    expect(branches.map((branch) => branch.name).sort()).toEqual(["main", "topic"]);
    expect(branches.find((branch) => branch.name === "topic")?.commit.sha).toBe(head);

    const tag = await api("/repos/octocat/hello-world/git/ref/tags/v1.0.0");
    expect(tag.status).toBe(200);
    expect(((await tag.json()) as { object: { sha: string } }).object.sha).toBe(head);
  });

  it("clones an empty repository and takes its first push", async () => {
    await startApp();
    const created = await api("/user/repos", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ name: "fresh", auto_init: false }),
    });
    expect(created.status).toBe(201);

    const { dir, result } = await clone("octocat", "fresh", "test-token");
    expect(result.code).toBe(0);
    const branch = await runGit(["branch", "--show-current"], dir);
    expect(branch.stdout.trim()).toBe("main");

    const head = await commitFile(dir, "first.txt", "first\n", "First commit");
    const push = await runGit(["push", "origin", "main"], dir);
    expect(push.code).toBe(0);

    const ref = await api("/repos/octocat/fresh/git/ref/heads/main");
    expect(ref.status).toBe(200);
    expect(((await ref.json()) as { object: { sha: string } }).object.sha).toBe(head);
  });

  it("rejects a push from a user without write access", async () => {
    await startApp();
    const { dir, result } = await clone("octocat", "hello-world", "hubot-token");
    expect(result.code).toBe(0);

    await commitFile(dir, "intruder.txt", "nope\n", "Intruder commit");
    const push = await runGit(["push", "origin", "main"], dir);
    expect(push.code).not.toBe(0);
    expect(push.stderr).toContain("403");

    const ref = await api("/repos/octocat/hello-world/git/ref/heads/main");
    const body = (await ref.json()) as { object: { sha: string } };
    const head = await runGit(["rev-parse", "HEAD"], dir);
    expect(body.object.sha).not.toBe(head.stdout.trim());
  });

  it("lets a read-only token read a private repository and refuses its push", async () => {
    await startApp();
    const added = await jsonApi("/repos/octocat/secret/collaborators/hubot", "PUT", { permission: "pull" });
    expect(added.status).toBe(201);

    const { dir, result } = await clone("octocat", "secret", "hubot-token");
    expect(result.code).toBe(0);

    await commitFile(dir, "read-only.txt", "read only\n", "Read only commit");
    const push = await runGit(["push", "origin", "main"], dir);
    expect(push.code).not.toBe(0);
    expect(push.stderr).toContain("403");
  });

  it("lets a token with push access write", async () => {
    await startApp();
    const added = await jsonApi("/repos/octocat/hello-world/collaborators/hubot", "PUT", { permission: "push" });
    expect(added.status).toBe(201);

    const { dir, result } = await clone("octocat", "hello-world", "hubot-token");
    expect(result.code).toBe(0);

    const head = await commitFile(dir, "collaborator.txt", "collaborator\n", "Collaborator commit");
    const push = await runGit(["push", "origin", "main"], dir);
    expect(push.code).toBe(0);

    const ref = await api("/repos/octocat/hello-world/git/ref/heads/main");
    expect(((await ref.json()) as { object: { sha: string } }).object.sha).toBe(head);
  });

  it("asks for credentials before a push", async () => {
    await startApp();
    const response = await app.request("/octocat/hello-world/info/refs?service=git-receive-pack");
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("Basic");
  });

  it("allows an ordinary update to a protected branch and rejects a forced one", async () => {
    await startApp();
    await jsonApi("/repos/octocat/hello-world/branches/main/protection", "PUT", {
      allow_force_pushes: false,
      allow_deletions: false,
    });
    await jsonApi("/repos/octocat/hello-world/collaborators/hubot", "PUT", { permission: "push" });

    const { dir, result } = await clone("octocat", "hello-world", "hubot-token");
    expect(result.code).toBe(0);

    const head = await commitFile(dir, "work.txt", "work\n", "Add work");
    const fastForward = await runGit(["push", "origin", "main"], dir);
    expect(fastForward.code).toBe(0);

    // Rewriting the pushed commit itself replaces it rather than extending it, so the push is not a fast-forward.
    await runGit(["commit", "--amend", "-m", "Rewritten work"], dir);
    const forced = await runGit(["push", "--force", "origin", "main"], dir);
    expect(forced.code).not.toBe(0);

    const rejected = app.calls.find((call) => call.method === "POST" && call.status === 409);
    expect(rejected?.body).toContain("Protected branch update failed");

    const ref = await api("/repos/octocat/hello-world/git/ref/heads/main");
    expect(((await ref.json()) as { object: { sha: string } }).object.sha).toBe(head);
  });

  it("rejects a direct push when the branch requires a pull request and enforces admins", async () => {
    await startApp();
    await jsonApi("/repos/octocat/hello-world/branches/main/protection", "PUT", {
      required_pull_request_reviews: { required_approving_review_count: 1 },
      enforce_admins: true,
    });

    const { dir, result } = await clone("octocat", "hello-world", "test-token");
    expect(result.code).toBe(0);

    await commitFile(dir, "needs-review.txt", "needs review\n", "Needs review");
    const push = await runGit(["push", "origin", "main"], dir);
    expect(push.code).not.toBe(0);
    const rejected = app.calls.find((call) => call.method === "POST" && call.status === 409);
    expect(rejected?.body).toContain("Protected branch update failed");
  });

  it("rejects deleting a protected branch", async () => {
    await startApp();
    await jsonApi("/repos/octocat/hello-world/branches/main/protection", "PUT", {
      allow_deletions: false,
    });
    await jsonApi("/repos/octocat/hello-world/collaborators/hubot", "PUT", { permission: "push" });

    const { dir, result } = await clone("octocat", "hello-world", "hubot-token");
    expect(result.code).toBe(0);

    const deletion = await runGit(["push", "origin", "--delete", "main"], dir);
    expect(deletion.code).not.toBe(0);

    const branches = await api("/repos/octocat/hello-world/branches");
    expect(((await branches.json()) as Array<{ name: string }>).some((branch) => branch.name === "main")).toBe(true);
  });

  it("refuses a push to an archived repository", async () => {
    await startApp();
    const archived = await jsonApi("/repos/octocat/hello-world", "PATCH", { archived: true });
    expect(archived.status).toBe(200);

    const { dir, result } = await clone("octocat", "hello-world", "test-token");
    expect(result.code).toBe(0);
    await commitFile(dir, "archived.txt", "archived\n", "Archived commit");
    const push = await runGit(["push", "origin", "main"], dir);
    expect(push.code).not.toBe(0);
    expect(push.stderr).toContain("403");

    const repo = getGitHubStore(app.store).repos.findOneBy("full_name", "octocat/hello-world");
    expect(repo?.archived).toBe(true);
  });

  it("keeps the exact bytes of a signed commit across a push and a fresh clone", async () => {
    await startApp();
    const { dir, result } = await clone("octocat", "hello-world", "test-token");
    expect(result.code).toBe(0);

    const head = (await runGit(["rev-parse", "HEAD"], dir)).stdout.trim();
    const tree = (await runGit(["rev-parse", "HEAD^{tree}"], dir)).stdout.trim();
    const body = [
      `tree ${tree}`,
      `parent ${head}`,
      "author Test <test@localhost> 1700000000 +0000",
      "committer Test <test@localhost> 1700000000 +0000",
      "gpgsig -----BEGIN PGP SIGNATURE-----",
      " ",
      " c2lnbmF0dXJl",
      " -----END PGP SIGNATURE-----",
      "",
      "Signed commit",
      "",
    ].join("\n");
    const written = await runGit(["hash-object", "-t", "commit", "-w", "--stdin"], dir, Buffer.from(body));
    expect(written.code).toBe(0);
    const signed = written.stdout.trim();
    expect(signed).not.toBe(head);
    expect((await runGit(["update-ref", "refs/heads/signed", signed], dir)).code).toBe(0);

    const push = await runGit(["push", "origin", "signed"], dir);
    expect(push.code).toBe(0);

    const projection = await api(`/repos/octocat/hello-world/commits/${signed}`);
    expect(projection.status).toBe(200);
    expect(((await projection.json()) as { commit: { message: string } }).commit.message).toBe("Signed commit");

    const fresh = await clone("octocat", "hello-world", "test-token");
    expect(fresh.result.code).toBe(0);
    const fetched = await runGit(["rev-parse", "origin/signed"], fresh.dir);
    expect(fetched.stdout.trim()).toBe(signed);
    const content = await runGit(["cat-file", "-p", signed], fresh.dir);
    expect(content.stdout).toContain("gpgsig -----BEGIN PGP SIGNATURE-----");
  });

  it("reports a conflict when a REST writer moves the ref before the push lands", async () => {
    let restHead = "";
    await startApp({
      beforePush: async (rest) => {
        restHead = await restCommit(rest, "octocat", "hello-world", "main");
      },
    });

    const { dir, result } = await clone("octocat", "hello-world", "test-token");
    expect(result.code).toBe(0);
    await commitFile(dir, "raced.txt", "raced\n", "Raced commit");

    const push = await runGit(["push", "origin", "main"], dir);
    expect(push.code).not.toBe(0);
    const conflict = app.calls.find((call) => call.method === "POST" && call.status === 409);
    expect(conflict?.body).toContain("changed since it was advertised");

    const ref = await api("/repos/octocat/hello-world/git/ref/heads/main");
    expect(((await ref.json()) as { object: { sha: string } }).object.sha).toBe(restHead);
  });

  it("keeps the branch that becomes the default while a push that deletes it is in flight", async () => {
    await startApp({
      afterReceivePack: async (rest) => {
        const changed = await rest("/repos/octocat/hello-world", {
          method: "PATCH",
          headers: { Authorization: "Bearer test-token", ...json },
          body: JSON.stringify({ default_branch: "release" }),
        });
        expect(changed.status).toBe(200);
      },
    });
    const main = await api("/repos/octocat/hello-world/git/ref/heads/main");
    const mainSha = ((await main.json()) as { object: { sha: string } }).object.sha;
    const created = await jsonApi("/repos/octocat/hello-world/git/refs", "POST", {
      ref: "refs/heads/release",
      sha: mainSha,
    });
    expect(created.status).toBe(201);

    const { dir, result } = await clone("octocat", "hello-world", "test-token");
    expect(result.code).toBe(0);
    const deletion = await runGit(["push", "origin", "--delete", "release"], dir);
    expect(deletion.code).not.toBe(0);
    const rejected = app.calls.find((call) => call.method === "POST" && call.status === 422);
    expect(rejected?.body).toContain("Cannot delete the default branch");

    const repo = getGitHubStore(app.store).repos.findOneBy("full_name", "octocat/hello-world");
    expect(repo?.default_branch).toBe("release");
    const ref = await api("/repos/octocat/hello-world/git/ref/heads/release");
    expect(ref.status).toBe(200);
  });

  it("records only the ref updates git itself accepted", async () => {
    await startApp();
    const { dir, result } = await clone("octocat", "hello-world", "test-token");
    expect(result.code).toBe(0);

    const deletion = await runGit(["push", "origin", "--delete", "main"], dir);
    expect(deletion.code).not.toBe(0);
    const ref = await api("/repos/octocat/hello-world/git/ref/heads/main");
    expect(ref.status).toBe(200);
  });

  it("applies the linear history rule when a protected branch is recreated at an existing merge commit", async () => {
    await startApp();
    await jsonApi("/repos/octocat/hello-world/collaborators/hubot", "PUT", { permission: "push" });
    const { dir, result } = await clone("octocat", "hello-world", "hubot-token");
    expect(result.code).toBe(0);
    const base = (await runGit(["rev-parse", "HEAD"], dir)).stdout.trim();
    expect((await runGit(["checkout", "-b", "side"], dir)).code).toBe(0);
    await commitFile(dir, "side.txt", "side\n", "Side work");
    expect((await runGit(["checkout", "-b", "topic", base], dir)).code).toBe(0);
    await commitFile(dir, "topic.txt", "topic\n", "Topic work");
    expect((await runGit(["merge", "--no-ff", "-m", "Merge side", "side"], dir)).code).toBe(0);
    await commitFile(dir, "after.txt", "after\n", "After the merge");
    const tip = (await runGit(["rev-parse", "HEAD"], dir)).stdout.trim();
    const merge = (await runGit(["rev-parse", "HEAD^"], dir)).stdout.trim();
    expect((await runGit(["push", "origin", "topic"], dir)).code).toBe(0);

    await jsonApi("/repos/octocat/hello-world/git/refs", "POST", { ref: "refs/heads/release", sha: base });
    const protection = await jsonApi("/repos/octocat/hello-world/branches/release/protection", "PUT", {
      required_linear_history: true,
      allow_deletions: true,
    });
    expect(protection.status).toBe(200);
    expect((await api("/repos/octocat/hello-world/git/refs/heads/release", { method: "DELETE" })).status).toBe(204);

    for (const target of [merge, tip]) {
      const push = await runGit(["push", "origin", `${target}:refs/heads/release`], dir);
      expect(push.code, target).not.toBe(0);
      const rest = await app.request("/repos/octocat/hello-world/git/refs", {
        method: "POST",
        headers: { Authorization: "Bearer hubot-token", ...json },
        body: JSON.stringify({ ref: "refs/heads/release", sha: target }),
      });
      expect(rest.status, target).toBe(409);
    }
    expect((await api("/repos/octocat/hello-world/git/ref/heads/release")).status).toBe(404);
  });

  it("rejects a pushed merge commit on a branch that requires linear history", async () => {
    await startApp();
    await jsonApi("/repos/octocat/hello-world/collaborators/hubot", "PUT", { permission: "push" });
    const protection = await jsonApi("/repos/octocat/hello-world/branches/main/protection", "PUT", {
      required_linear_history: true,
    });
    expect(protection.status).toBe(200);

    const { dir, result } = await clone("octocat", "hello-world", "hubot-token");
    expect(result.code).toBe(0);
    const base = (await runGit(["rev-parse", "HEAD"], dir)).stdout.trim();
    expect((await runGit(["checkout", "-b", "side"], dir)).code).toBe(0);
    await commitFile(dir, "side.txt", "side\n", "Side work");
    expect((await runGit(["checkout", "main"], dir)).code).toBe(0);
    await commitFile(dir, "main.txt", "main\n", "Main work");
    expect((await runGit(["merge", "--no-ff", "-m", "Merge side", "side"], dir)).code).toBe(0);

    const push = await runGit(["push", "origin", "main"], dir);
    expect(push.code).not.toBe(0);
    const rejected = app.calls.find((call) => call.method === "POST" && call.status === 409);
    expect(rejected?.body).toContain("Protected branch update failed");
    const ref = await api("/repos/octocat/hello-world/git/ref/heads/main");
    expect(((await ref.json()) as { object: { sha: string } }).object.sha).toBe(base);
  });

  it("refuses the second of two concurrent pushes whose new refs would nest", async () => {
    let nested: Awaited<ReturnType<typeof runGit>> | undefined;
    let otherDir = "";
    await startApp({
      afterReceivePack: async () => {
        nested = await runGit(["push", "origin", "HEAD:refs/heads/topic/sub"], otherDir);
      },
    });
    const first = await clone("octocat", "hello-world", "test-token");
    const second = await clone("octocat", "hello-world", "test-token");
    expect(first.result.code).toBe(0);
    expect(second.result.code).toBe(0);
    otherDir = second.dir;

    const push = await runGit(["push", "origin", "HEAD:refs/heads/topic"], first.dir);
    expect(nested?.code).toBe(0);
    expect(push.code).not.toBe(0);
    const rejected = app.calls.find((call) => call.method === "POST" && call.status === 409);
    expect(rejected?.body).toContain("conflicts with refs/heads/topic/sub");

    const refs = getGitHubStore(app.store)
      .refs.all()
      .map((row) => row.ref)
      .filter((ref) => ref.startsWith("refs/heads/topic"));
    expect(refs).toEqual(["refs/heads/topic/sub"]);
    const fresh = await clone("octocat", "hello-world", "test-token");
    expect(fresh.result.code).toBe(0);
    expect((await runGit(["rev-parse", "origin/topic/sub"], fresh.dir)).code).toBe(0);
  });

  it("refuses a REST ref that would nest under or above an existing ref", async () => {
    await startApp();
    const main = await api("/repos/octocat/hello-world/git/ref/heads/main");
    const sha = ((await main.json()) as { object: { sha: string } }).object.sha;
    expect(
      (await jsonApi("/repos/octocat/hello-world/git/refs", "POST", { ref: "refs/heads/topic", sha })).status,
    ).toBe(201);
    for (const ref of ["refs/heads/topic/sub", "refs/heads/main/sub"]) {
      const nested = await jsonApi("/repos/octocat/hello-world/git/refs", "POST", { ref, sha });
      expect(nested.status, ref).toBe(422);
    }
    const fresh = await clone("octocat", "hello-world", "test-token");
    expect(fresh.result.code).toBe(0);
  });

  it("refuses a git credential it cannot resolve instead of acting as the default user", async () => {
    await startApp({ fallback: { login: "octocat", id: 1 } });
    for (const authorization of ["Bearer not-a-token", "token not-a-token", "Digest username=octocat"]) {
      const refs = await app.request("/octocat/hello-world/info/refs?service=git-receive-pack", {
        headers: { Authorization: authorization },
      });
      expect(refs.status, authorization).toBe(401);
      const push = await app.request("/octocat/hello-world/git-receive-pack", {
        method: "POST",
        headers: { Authorization: authorization, "Content-Type": "application/x-git-receive-pack-request" },
        body: "0000",
      });
      expect(push.status, authorization).toBe(401);
    }
    const known = await app.request("/octocat/hello-world/info/refs?service=git-receive-pack", {
      headers: { Authorization: "Bearer test-token" },
    });
    expect(known.status).toBe(200);
  });

  it("ignores GIT_ variables in the emulator's own environment", async () => {
    await startApp();
    const empty = await workingDir();
    const saved = process.env.GIT_OBJECT_DIRECTORY;
    process.env.GIT_OBJECT_DIRECTORY = empty;
    try {
      const { dir, result } = await clone("octocat", "hello-world", "test-token");
      expect(result.code).toBe(0);
      const head = await commitFile(dir, "env.txt", "env\n", "Env commit");
      expect((await runGit(["push", "origin", "main"], dir)).code).toBe(0);
      const ref = await api("/repos/octocat/hello-world/git/ref/heads/main");
      expect(((await ref.json()) as { object: { sha: string } }).object.sha).toBe(head);
    } finally {
      if (saved === undefined) delete process.env.GIT_OBJECT_DIRECTORY;
      else process.env.GIT_OBJECT_DIRECTORY = saved;
    }
  });

  it("rejects an unsupported ref name before it runs git", async () => {
    await startApp();
    const ref = "refs/heads/bad..name";
    const line = Buffer.from(`${"0".repeat(40)} ${"1".repeat(40)} ${ref}\0report-status\n`);
    const header = Buffer.from(`00${(line.byteLength + 4).toString(16)}`, "ascii");
    const body = Buffer.concat([header, line, Buffer.from("0000")]);

    const response = await app.request("/octocat/hello-world/git-receive-pack", {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from("x-access-token:test-token").toString("base64")}`,
        "Content-Type": "application/x-git-receive-pack-request",
      },
      body,
    });
    expect(response.status).toBe(422);
    expect(await response.text()).toContain("Unsupported ref name");
  });

  it("accepts git credentials in strict mode", async () => {
    await startApp({ strict: true });

    const allowed = await clone("octocat", "secret", "test-token");
    expect(allowed.result.code).toBe(0);

    const anonymous = await clone("octocat", "hello-world");
    expect(anonymous.result.code).toBe(0);

    const unknown = await clone("octocat", "secret", "not-a-token");
    expect(unknown.result.code).not.toBe(0);
  });

  it("uses the token's identity rather than the fallback identity in strict mode", async () => {
    await startApp({ strict: true, fallback: { login: "octocat", id: 1 } });
    const { dir, result } = await clone("octocat", "hello-world", "hubot-token");
    expect(result.code).toBe(0);
    await commitFile(dir, "fallback.txt", "fallback\n", "Fallback commit");

    // The fallback user owns this repository and could push, so a push that succeeds here came from the fallback.
    const push = await runGit(["push", "origin", "main"], dir);
    expect(push.code).not.toBe(0);
    expect(push.stderr).toContain("403");
  });

  it("keeps the token's write access when the fallback identity has none", async () => {
    await startApp({ strict: true, fallback: { login: "hubot", id: 2 } });
    const { dir, result } = await clone("octocat", "hello-world", "test-token");
    expect(result.code).toBe(0);
    const head = await commitFile(dir, "owner.txt", "owner\n", "Owner commit");

    const push = await runGit(["push", "origin", "main"], dir);
    expect(push.code).toBe(0);
    const ref = await api("/repos/octocat/hello-world/git/ref/heads/main");
    expect(((await ref.json()) as { object: { sha: string } }).object.sha).toBe(head);
  });

  it("declines the dumb HTTP transport", async () => {
    await startApp();
    const response = await app.request("/octocat/hello-world/info/refs");
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("dumb HTTP");
  });

  it("refuses a repository path whose segments are not plain names", async () => {
    await startApp();
    for (const path of ["/octocat/a%2Fb", "/%2e%2e/hello-world"]) {
      const response = await app.request(`${path}/info/refs?service=git-upload-pack`);
      expect(response.status).toBe(404);
    }
  });

  it("reports an unknown repository as missing", async () => {
    await startApp();
    const response = await app.request("/octocat/absent/info/refs?service=git-upload-pack");
    expect(response.status).toBe(404);
  });

  it("treats a revoked token as bad credentials", async () => {
    await startApp();
    revokeOAuthToken(app.store, app.tokenMap, "test-token");
    const response = await app.request("/octocat/secret/info/refs?service=git-upload-pack", {
      headers: { Authorization: `Basic ${Buffer.from("x-access-token:test-token").toString("base64")}` },
    });
    expect(response.status).toBe(401);
  });
});
