import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "@emulators/core";
import { Store } from "@emulators/core";
import { WebhookDispatcher } from "@emulators/core";
import { authMiddleware, createApiErrorHandler, createErrorHandler, type TokenMap } from "@emulators/core";
import { getGitHubStore, githubPlugin, seedFromConfig } from "../index.js";

const base = "http://localhost:4000";

function createTestApp() {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map([
    ["octo-token", { login: "octocat", id: 1, scopes: ["repo", "user"] }],
    ["fork-token", { login: "forker", id: 2, scopes: ["repo", "user"] }],
  ]);

  const app = new Hono();
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use("*", authMiddleware(tokenMap));
  githubPlugin.register(app as any, store, webhooks, base, tokenMap);
  githubPlugin.seed?.(store, base);
  seedFromConfig(store, base, {
    users: [{ login: "octocat" }, { login: "forker" }],
    repos: [{ owner: "octocat", name: "upstream" }],
  });

  return { app, store };
}

function jsonHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

function withoutMeta<T extends { id: number; created_at: string; updated_at: string }>(row: T) {
  const clone = { ...row } as Record<string, unknown>;
  delete clone.id;
  delete clone.created_at;
  delete clone.updated_at;
  return clone as Omit<T, "id" | "created_at" | "updated_at">;
}

async function pushFile(app: Hono, repo: string, path: string, text: string, branch: string, token: string) {
  const res = await app.request(`${base}/repos/${repo}/contents/${path}`, {
    method: "PUT",
    headers: jsonHeaders(token),
    body: JSON.stringify({
      message: `add ${path}`,
      content: Buffer.from(text, "utf8").toString("base64"),
      branch,
    }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { commit: { sha: string } }).commit.sha;
}

describe("pull requests from forks", () => {
  let app: Hono;
  let store: Store;

  beforeEach(() => {
    ({ app, store } = createTestApp());
  });

  it("keeps its commits and files after the base branch moves on", async () => {
    const gh = getGitHubStore(store);
    const parent = gh.repos.findOneBy("full_name", "octocat/upstream")!;

    const created = await app.request(`${base}/repos/octocat/upstream/forks`, {
      method: "POST",
      headers: jsonHeaders("fork-token"),
      body: JSON.stringify({}),
    });
    expect(created.status).toBe(202);

    const fork = gh.repos.findOneBy("full_name", "forker/upstream")!;

    // Give the fork the parent's history, as a real fork would have.
    for (const tree of gh.trees.findBy("repo_id", parent.id))
      gh.trees.insert({ ...withoutMeta(tree), repo_id: fork.id });
    for (const blob of gh.blobs.findBy("repo_id", parent.id))
      gh.blobs.insert({ ...withoutMeta(blob), repo_id: fork.id });
    for (const commit of gh.commits.findBy("repo_id", parent.id))
      gh.commits.insert({ ...withoutMeta(commit), repo_id: fork.id });

    const parentMain = gh.branches.findBy("repo_id", parent.id).find((branch) => branch.name === "main")!;
    const forkMain = gh.branches.findBy("repo_id", fork.id).find((branch) => branch.name === "main")!;
    gh.branches.update(forkMain.id, { sha: parentMain.sha });
    const forkRef = gh.refs.findBy("repo_id", fork.id).find((ref) => ref.ref === "refs/heads/main")!;
    gh.refs.update(forkRef.id, { sha: parentMain.sha });

    const branch = await app.request(`${base}/repos/forker/upstream/git/refs`, {
      method: "POST",
      headers: jsonHeaders("fork-token"),
      body: JSON.stringify({ ref: "refs/heads/feature", sha: parentMain.sha }),
    });
    expect(branch.status).toBe(201);

    const pushed = await pushFile(
      app,
      "forker/upstream",
      "src/fork.ts",
      "export const fork = true\n",
      "feature",
      "fork-token",
    );

    const pullRes = await app.request(`${base}/repos/octocat/upstream/pulls`, {
      method: "POST",
      headers: jsonHeaders("octo-token"),
      body: JSON.stringify({ title: "From a fork", head: "forker:feature", base: "main" }),
    });
    expect(pullRes.status).toBe(201);
    const pullNumber = ((await pullRes.json()) as { number: number }).number;

    // The base branch advances after the pull request was opened.
    await pushFile(app, "octocat/upstream", "src/main.ts", "export const main = true\n", "main", "octo-token");

    const filesRes = await app.request(`${base}/repos/octocat/upstream/pulls/${pullNumber}/files`, {
      headers: { Authorization: "Bearer octo-token" },
    });
    expect(filesRes.status).toBe(200);
    const files = (await filesRes.json()) as Array<{ filename: string }>;
    expect(files.map((file) => file.filename)).toEqual(["src/fork.ts"]);

    const commitsRes = await app.request(`${base}/repos/octocat/upstream/pulls/${pullNumber}/commits`, {
      headers: { Authorization: "Bearer octo-token" },
    });
    expect(commitsRes.status).toBe(200);
    const commits = (await commitsRes.json()) as Array<{ sha: string }>;
    expect(commits.map((commit) => commit.sha)).toEqual([pushed]);
  });
});
