import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "@emulators/core";
import { Store } from "@emulators/core";
import { WebhookDispatcher } from "@emulators/core";
import { authMiddleware, createApiErrorHandler, createErrorHandler, type TokenMap } from "@emulators/core";
import { githubPlugin, seedFromConfig } from "../index.js";

const base = "http://localhost:4000";

function createTestApp() {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map([["test-token", { login: "octocat", id: 1, scopes: ["repo", "user"] }]]);

  const app = new Hono();
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use("*", authMiddleware(tokenMap));
  app.use("*", async (c, next) => {
    if (c.req.header("Authorization") === "Bearer test-app-jwt") {
      c.set("authApp", { appId: 9, slug: "reaction-app", name: "Reaction App" });
    }
    await next();
  });
  githubPlugin.register(app as any, store, webhooks, base, tokenMap);
  githubPlugin.seed?.(store, base);
  seedFromConfig(store, base, {
    users: [{ login: "octocat" }],
    repos: [{ owner: "octocat", name: "hello-world" }],
    apps: [
      {
        app_id: 9,
        slug: "reaction-app",
        name: "Reaction App",
        private_key: "test-key",
        permissions: { issues: "write", pull_requests: "write", contents: "write" },
        installations: [
          {
            installation_id: 71,
            account: "octocat",
            repository_selection: "all",
            permissions: { issues: "write" },
          },
          {
            installation_id: 72,
            account: "octocat",
            repository_selection: "all",
            permissions: { pull_requests: "write" },
          },
          {
            installation_id: 73,
            account: "octocat",
            repository_selection: "all",
            permissions: { contents: "write" },
          },
        ],
      },
    ],
  });

  return { app };
}

function jsonHeaders(token = "test-token"): Record<string, string> {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

async function mint(app: Hono, installationId: number): Promise<string> {
  const res = await app.request(`${base}/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    headers: jsonHeaders("test-app-jwt"),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { token: string }).token;
}

async function react(app: Hono, path: string, token: string) {
  return app.request(`${base}${path}/reactions`, {
    method: "POST",
    headers: jsonHeaders(token),
    body: JSON.stringify({ content: "+1" }),
  });
}

describe("reaction installation permissions", () => {
  let app: Hono;
  let issueNumber: number;
  let reviewCommentId: number;
  let commitCommentId: number;

  beforeEach(async () => {
    app = createTestApp().app;

    const issueRes = await app.request(`${base}/repos/octocat/hello-world/issues`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ title: "Reactions" }),
    });
    issueNumber = ((await issueRes.json()) as { number: number }).number;

    const pullRes = await app.request(`${base}/repos/octocat/hello-world/pulls`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ title: "Reactions PR", head: "feature", base: "main" }),
    });
    const pull = (await pullRes.json()) as { number: number; head: { sha: string } };

    const reviewRes = await app.request(`${base}/repos/octocat/hello-world/pulls/${pull.number}/comments`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ body: "review note", path: "src/app.ts" }),
    });
    expect(reviewRes.status).toBe(201);
    reviewCommentId = ((await reviewRes.json()) as { id: number }).id;

    const commitRes = await app.request(`${base}/repos/octocat/hello-world/commits/${pull.head.sha}/comments`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ body: "commit note" }),
    });
    expect(commitRes.status).toBe(201);
    commitCommentId = ((await commitRes.json()) as { id: number }).id;
  });

  it("uses each subject's own permission for reactions", async () => {
    const issuesOnly = await mint(app, 71);
    const pullsOnly = await mint(app, 72);
    const contentsOnly = await mint(app, 73);

    expect((await react(app, `/repos/octocat/hello-world/issues/${issueNumber}`, issuesOnly)).status).toBe(201);
    expect((await react(app, `/repos/octocat/hello-world/issues/${issueNumber}`, pullsOnly)).status).toBe(403);

    expect((await react(app, `/repos/octocat/hello-world/pulls/comments/${reviewCommentId}`, issuesOnly)).status).toBe(
      403,
    );
    expect((await react(app, `/repos/octocat/hello-world/pulls/comments/${reviewCommentId}`, pullsOnly)).status).toBe(
      201,
    );
    expect(
      (await react(app, `/repos/octocat/hello-world/pulls/comments/${reviewCommentId}`, contentsOnly)).status,
    ).toBe(403);

    expect((await react(app, `/repos/octocat/hello-world/comments/${commitCommentId}`, issuesOnly)).status).toBe(403);
    expect((await react(app, `/repos/octocat/hello-world/comments/${commitCommentId}`, pullsOnly)).status).toBe(403);
    expect((await react(app, `/repos/octocat/hello-world/comments/${commitCommentId}`, contentsOnly)).status).toBe(201);
  });
});
