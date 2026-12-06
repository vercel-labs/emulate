import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "@emulators/core";
import { Store } from "@emulators/core";
import { WebhookDispatcher } from "@emulators/core";
import { authMiddleware, createApiErrorHandler, createErrorHandler, type TokenMap } from "@emulators/core";
import { getGitHubStore, githubPlugin, seedFromConfig, type GitHubSeedConfig } from "../index.js";
import type { GitHubCollaborator, GitHubTeam, GitHubTeamMember, GitHubTeamRepo } from "../entities.js";

const base = "http://localhost:4000";

const seedConfig: GitHubSeedConfig = {
  users: [
    { login: "octocat" },
    { login: "org-member" },
    { login: "collaborator" },
    { login: "outsider" },
    { login: "restricted-member" },
  ],
  orgs: [
    { login: "acme", members: [{ login: "org-member" }] },
    { login: "restricted", members: [{ login: "restricted-member" }] },
  ],
  repos: [
    { owner: "octocat", name: "hello-world" },
    { owner: "octocat", name: "secret", private: true },
    { owner: "acme", name: "private-repo", private: true },
    { owner: "acme", name: "public-repo" },
    { owner: "restricted", name: "private-repo", private: true },
  ],
};

function createTestApp() {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map([
    ["octocat-token", { login: "octocat", id: 1, scopes: ["repo", "user"] }],
    ["member-token", { login: "org-member", id: 2, scopes: ["repo", "user"] }],
    ["no-scope-token", { login: "org-member", id: 2, scopes: [] }],
    ["collaborator-token", { login: "collaborator", id: 3, scopes: ["repo", "user"] }],
    ["outsider-token", { login: "outsider", id: 4, scopes: ["repo", "user"] }],
    ["restricted-token", { login: "restricted-member", id: 5, scopes: ["repo", "user"] }],
  ]);

  const app = new Hono();
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use("*", authMiddleware(tokenMap));
  githubPlugin.register(app as any, store, webhooks, base, tokenMap);
  githubPlugin.seed?.(store, base);
  seedFromConfig(store, base, seedConfig);

  const gh = getGitHubStore(store);
  const collaborator = gh.users.findOneBy("login", "collaborator")!;
  const hello = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
  gh.collaborators.insert({
    repo_id: hello.id,
    user_id: collaborator.id,
    permission: "push",
  } as Omit<GitHubCollaborator, "id" | "created_at" | "updated_at">);

  const restricted = gh.orgs.findOneBy("login", "restricted")!;
  gh.orgs.update(restricted.id, { default_repository_permission: "none" });

  return { app, store };
}

function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

async function listRepos(app: Hono, token: string, query = "") {
  const res = await app.request(`${base}/user/repos${query}`, { headers: authHeaders(token) });
  expect(res.status).toBe(200);
  const body = (await res.json()) as Array<{ full_name: string }>;
  return body.map((repo) => repo.full_name).sort();
}

describe("GET /user/repos", () => {
  let app: Hono;

  beforeEach(() => {
    app = createTestApp().app;
  });

  it("includes repositories of organizations the user belongs to", async () => {
    expect(await listRepos(app, "member-token")).toEqual(["acme/private-repo", "acme/public-repo"]);
    expect(await listRepos(app, "outsider-token")).toEqual([]);
  });

  it("filters by affiliation", async () => {
    expect(await listRepos(app, "member-token", "?affiliation=owner")).toEqual([]);
    expect(await listRepos(app, "member-token", "?affiliation=organization_member")).toEqual([
      "acme/private-repo",
      "acme/public-repo",
    ]);
    expect(await listRepos(app, "collaborator-token", "?affiliation=collaborator")).toEqual(["octocat/hello-world"]);
    expect(await listRepos(app, "collaborator-token", "?affiliation=owner,collaborator")).toEqual([
      "octocat/hello-world",
    ]);
    expect(await listRepos(app, "collaborator-token", "?affiliation=owner")).toEqual([]);
  });

  it("filters by visibility", async () => {
    expect(await listRepos(app, "member-token", "?visibility=public")).toEqual(["acme/public-repo"]);
    expect(await listRepos(app, "member-token", "?visibility=private")).toEqual(["acme/private-repo"]);
    expect(await listRepos(app, "member-token", "?visibility=all")).toEqual(["acme/private-repo", "acme/public-repo"]);
  });

  it("keeps the legacy type parameter", async () => {
    expect(await listRepos(app, "member-token", "?type=owner")).toEqual([]);
    expect(await listRepos(app, "member-token", "?type=member")).toEqual(["acme/private-repo", "acme/public-repo"]);
    expect(await listRepos(app, "collaborator-token", "?type=all")).toEqual(["octocat/hello-world"]);
  });

  it("rejects unknown affiliations and visibilities", async () => {
    const affiliation = await app.request(`${base}/user/repos?affiliation=frenemy`, {
      headers: authHeaders("member-token"),
    });
    expect(affiliation.status).toBe(422);

    const visibility = await app.request(`${base}/user/repos?visibility=secret`, {
      headers: authHeaders("member-token"),
    });
    expect(visibility.status).toBe(422);
  });

  it("includes direct collaborators in the member type", async () => {
    expect(await listRepos(app, "collaborator-token", "?type=member")).toEqual(["octocat/hello-world"]);

    const view = await app.request(`${base}/users/collaborator/repos?type=member`, {
      headers: authHeaders("collaborator-token"),
    });
    expect(view.status).toBe(200);
    expect(((await view.json()) as Array<{ full_name: string }>).map((repo) => repo.full_name)).toEqual([
      "octocat/hello-world",
    ]);
  });

  it("requires the repo token scope for private repositories", async () => {
    expect(await listRepos(app, "no-scope-token")).toEqual(["acme/public-repo"]);
  });

  it("requires a repository grant for private organization repositories", async () => {
    expect(await listRepos(app, "restricted-token")).toEqual([]);

    const { app: grantedApp, store } = createTestApp();
    const gh = getGitHubStore(store);
    const org = gh.orgs.findOneBy("login", "restricted")!;
    const user = gh.users.findOneBy("login", "restricted-member")!;
    const repo = gh.repos.findOneBy("full_name", "restricted/private-repo")!;
    const team = gh.teams.insert({
      node_id: "",
      name: "devs",
      slug: "devs",
      description: null,
      privacy: "closed",
      permission: "pull",
      org_id: org.id,
      parent_id: null,
      members_count: 1,
      repos_count: 1,
    } as Omit<GitHubTeam, "id" | "created_at" | "updated_at">);
    gh.teamMembers.insert({
      team_id: team.id,
      user_id: user.id,
      role: "member",
    } as Omit<GitHubTeamMember, "id" | "created_at" | "updated_at">);
    gh.teamRepos.insert({
      team_id: team.id,
      repo_id: repo.id,
    } as Omit<GitHubTeamRepo, "id" | "created_at" | "updated_at">);

    expect(await listRepos(grantedApp, "restricted-token")).toEqual(["restricted/private-repo"]);
  });

  it("hides another user's private repositories from the public list", async () => {
    const { app: localApp, store } = createTestApp();
    const gh = getGitHubStore(store);
    const secret = gh.repos.findOneBy("full_name", "octocat/secret")!;
    const collaborator = gh.users.findOneBy("login", "collaborator")!;
    gh.collaborators.insert({
      repo_id: secret.id,
      user_id: collaborator.id,
      permission: "push",
    } as Omit<GitHubCollaborator, "id" | "created_at" | "updated_at">);

    const namesFrom = async (token?: string) => {
      const res = await localApp.request(`${base}/users/octocat/repos`, {
        headers: token ? authHeaders(token) : undefined,
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as Array<{ full_name: string }>).map((repo) => repo.full_name);
    };

    const anonymous = await namesFrom();
    expect(anonymous).toContain("octocat/hello-world");
    expect(anonymous).not.toContain("octocat/secret");

    expect(await namesFrom("outsider-token")).not.toContain("octocat/secret");
    expect(await namesFrom("collaborator-token")).toContain("octocat/secret");
  });
});
