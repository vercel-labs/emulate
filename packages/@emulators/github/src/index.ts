import { createHmac, generateKeyPair, randomUUID } from "crypto";
import { constantTimeSecretEqual } from "@emulators/core";
import type { Context, Hono } from "@emulators/core";
import type {
  ServicePlugin,
  Store,
  WebhookDispatcher,
  TokenMap,
  AppEnv,
  RouteContext,
  AppKeyResolver,
  RecordedExchange,
} from "@emulators/core";
import { getGitHubStore } from "./store.js";
import type { GitHubStore } from "./store.js";
import { isRevokedToken } from "./tokens.js";
import type { GitHubAppInstallation } from "./entities.js";
import { createWebhookDeliveryGuid, generateNodeId } from "./helpers.js";
import { sshSigningKeysRoutes } from "./routes/ssh-signing-keys.js";
import { usersRoutes } from "./routes/users.js";
import { reposRoutes } from "./routes/repos.js";
import { issuesRoutes } from "./routes/issues.js";
import { pullsRoutes } from "./routes/pulls.js";
import { commentsRoutes } from "./routes/comments.js";
import { reviewsRoutes } from "./routes/reviews.js";
import { labelsAndMilestonesRoutes } from "./routes/labels.js";
import { branchesAndGitRoutes } from "./routes/branches.js";
import { contentsRoutes } from "./routes/contents.js";
import { archivesRoutes } from "./routes/archives.js";
import { commitsRoutes } from "./routes/commits.js";
import { getOrCreateMembersTeam, orgsAndTeamsRoutes } from "./routes/orgs.js";
import { releasesRoutes } from "./routes/releases.js";
import { webhooksRoutes } from "./routes/webhooks.js";
import { searchRoutes } from "./routes/search.js";
import { actionsRoutes } from "./routes/actions.js";
import { checksRoutes } from "./routes/checks.js";
import { codeScanningRoutes } from "./routes/code-scanning.js";
import { rateLimitRoutes } from "./routes/rate-limit.js";
import { metaRoutes } from "./routes/meta.js";
import { oauthRoutes } from "./routes/oauth.js";
import { appsRoutes } from "./routes/apps.js";
import { installationTokenRoutes } from "./routes/installation-tokens.js";
import { findOrCreateBlob, findOrCreateCommit, findOrCreateTree } from "./git-helpers.js";

export { getGitHubStore, type GitHubStore } from "./store.js";
export * from "./entities.js";

export interface GitHubSeedConfig {
  port?: number;
  strict_scopes?: boolean;
  users?: Array<{
    login: string;
    name?: string;
    email?: string;
    bio?: string;
    company?: string;
    location?: string;
    blog?: string;
    twitter_username?: string;
    site_admin?: boolean;
  }>;
  orgs?: Array<{
    login: string;
    name?: string;
    description?: string;
    email?: string;
    members?: Array<{
      login: string;
      role?: "member" | "admin";
    }>;
  }>;
  tokens?: Record<string, { login: string; scopes?: string[] }>;
  repos?: Array<{
    owner: string;
    name: string;
    description?: string;
    private?: boolean;
    language?: string;
    topics?: string[];
    default_branch?: string;
    auto_init?: boolean;
  }>;
  oauth_apps?: Array<{
    client_id: string;
    client_secret: string;
    name: string;
    redirect_uris: string[];
  }>;
  apps?: Array<{
    app_id: number;
    slug: string;
    name: string;
    private_key?: string;
    permissions?: Record<string, string>;
    events?: string[];
    webhook_url?: string;
    webhook_secret?: string;
    description?: string;
    installations?: Array<{
      installation_id: number;
      account: string;
      repository_selection?: "all" | "selected";
      repositories?: string[];
      permissions?: Record<string, string>;
      events?: string[];
    }>;
  }>;
}

export interface GeneratedGitHubAppPrivateKey {
  app_id: number;
  slug: string;
  name: string;
  private_key: string;
}

export interface MaterializedGitHubSeedConfig {
  config: GitHubSeedConfig;
  generatedPrivateKeys: GeneratedGitHubAppPrivateKey[];
}

export interface PreparedGitHubSeedConfig {
  config: Record<string, unknown>;
  generatedSecrets: Array<{
    kind: string;
    id: string;
    label: string;
    value: string;
  }>;
}

function generateAppPrivateKey(): Promise<string> {
  return new Promise((resolve, reject) => {
    generateKeyPair(
      "rsa",
      {
        modulusLength: 2048,
        privateKeyEncoding: { type: "pkcs1", format: "pem" },
        publicKeyEncoding: { type: "pkcs1", format: "pem" },
      },
      (error, _publicKey, privateKey) => {
        if (error) reject(error);
        else resolve(privateKey);
      },
    );
  });
}

export async function materializeGitHubSeedConfig(config: GitHubSeedConfig): Promise<MaterializedGitHubSeedConfig> {
  const appIds = new Set<number>();
  const slugs = new Set<string>();
  for (const app of config.apps ?? []) {
    if (app.private_key === "") {
      throw new Error(`GitHub App "${app.slug}" private_key must not be empty`);
    }
    if (appIds.has(app.app_id)) {
      throw new Error(`Duplicate GitHub App app_id: ${app.app_id}`);
    }
    if (slugs.has(app.slug)) {
      throw new Error(`Duplicate GitHub App slug: "${app.slug}"`);
    }
    appIds.add(app.app_id);
    slugs.add(app.slug);
  }

  const generatedPrivateKeys: GeneratedGitHubAppPrivateKey[] = [];
  const apps = [];
  for (const app of config.apps ?? []) {
    if (app.private_key !== undefined) {
      apps.push({ ...app });
      continue;
    }

    const privateKey = await generateAppPrivateKey();
    generatedPrivateKeys.push({
      app_id: app.app_id,
      slug: app.slug,
      name: app.name,
      private_key: privateKey,
    });
    apps.push({ ...app, private_key: privateKey });
  }

  return {
    config: config.apps ? { ...config, apps } : { ...config },
    generatedPrivateKeys,
  };
}

export async function prepareSeed(
  config: Record<string, unknown>,
  generatedSecrets: PreparedGitHubSeedConfig["generatedSecrets"] = [],
): Promise<PreparedGitHubSeedConfig> {
  const restoredKeys = new Map(
    generatedSecrets
      .filter((secret) => secret.kind === "github.app_private_key")
      .map((secret) => [secret.id, secret.value]),
  );
  const restoredConfig: GitHubSeedConfig = {
    ...config,
    apps: (config.apps as GitHubSeedConfig["apps"] | undefined)?.map((app) => {
      if (app.private_key !== undefined) return app;
      const privateKey = restoredKeys.get(String(app.app_id));
      if (!privateKey) return app;
      return { ...app, private_key: privateKey };
    }),
  };
  const materialized = await materializeGitHubSeedConfig(restoredConfig);
  const nextGeneratedSecrets = generatedSecrets.map((secret) => ({ ...secret }));
  const generatedIds = new Set(
    nextGeneratedSecrets.filter((secret) => secret.kind === "github.app_private_key").map((secret) => secret.id),
  );
  for (const key of materialized.generatedPrivateKeys) {
    const id = String(key.app_id);
    if (generatedIds.has(id)) continue;
    nextGeneratedSecrets.push({
      kind: "github.app_private_key",
      id,
      label: key.name,
      value: key.private_key,
    });
  }
  return {
    config: materialized.config as Record<string, unknown>,
    generatedSecrets: nextGeneratedSecrets,
  };
}

export function needsGeneratedSecrets(config: Record<string, unknown>): boolean {
  return ((config.apps as GitHubSeedConfig["apps"] | undefined) ?? []).some((app) => app.private_key === undefined);
}

export function createAppKeyResolver(store: Store): AppKeyResolver {
  return (appId: number) => {
    try {
      const gh = getGitHubStore(store);
      const ghApp = gh.apps.all().find((app) => app.app_id === appId);
      if (!ghApp) return null;
      return { privateKey: ghApp.private_key, slug: ghApp.slug, name: ghApp.name };
    } catch {
      return null;
    }
  };
}

function seedDefaults(store: Store, baseUrl: string): void {
  const gh = getGitHubStore(store);

  const ghost = gh.users.insert({
    login: "ghost",
    node_id: "",
    avatar_url: `${baseUrl}/avatars/u/ghost`,
    gravatar_id: "",
    type: "User",
    site_admin: false,
    name: "Ghost",
    company: null,
    blog: "",
    location: null,
    email: null,
    hireable: null,
    bio: null,
    twitter_username: null,
    public_repos: 0,
    public_gists: 0,
    followers: 0,
    following: 0,
  });
  gh.users.update(ghost.id, { node_id: generateNodeId("User", ghost.id) });

  const admin = gh.users.insert({
    login: "admin",
    node_id: "",
    avatar_url: `${baseUrl}/avatars/u/admin`,
    gravatar_id: "",
    type: "User",
    site_admin: true,
    name: "Admin",
    company: null,
    blog: "",
    location: null,
    email: "admin@localhost",
    hireable: null,
    bio: "Default admin user",
    twitter_username: null,
    public_repos: 0,
    public_gists: 0,
    followers: 0,
    following: 0,
  });
  gh.users.update(admin.id, { node_id: generateNodeId("User", admin.id) });
}

export function seedFromConfig(store: Store, baseUrl: string, config: GitHubSeedConfig): void {
  if (config.strict_scopes !== undefined) {
    store.setData("github.strict_scopes", config.strict_scopes);
  }
  for (const app of config.apps ?? []) {
    if (!app.private_key) {
      throw new Error(
        `GitHub App "${app.slug}" requires private_key when seedFromConfig is called directly; use createEmulator to generate one`,
      );
    }
  }

  const gh = getGitHubStore(store);

  if (config.users) {
    for (const u of config.users) {
      const existing = gh.users.findOneBy("login", u.login);
      if (existing) continue;
      const user = gh.users.insert({
        login: u.login,
        node_id: "",
        avatar_url: `${baseUrl}/avatars/u/${u.login}`,
        gravatar_id: "",
        type: "User",
        site_admin: u.site_admin ?? false,
        name: u.name ?? null,
        company: u.company ?? null,
        blog: u.blog ?? "",
        location: u.location ?? null,
        email: u.email ?? null,
        hireable: null,
        bio: u.bio ?? null,
        twitter_username: u.twitter_username ?? null,
        public_repos: 0,
        public_gists: 0,
        followers: 0,
        following: 0,
      });
      gh.users.update(user.id, { node_id: generateNodeId("User", user.id) });
    }
  }

  if (config.orgs) {
    for (const o of config.orgs) {
      const existing = gh.orgs.findOneBy("login", o.login);
      if (existing) continue;
      const org = gh.orgs.insert({
        login: o.login,
        node_id: "",
        description: o.description ?? null,
        name: o.name ?? null,
        company: null,
        blog: "",
        location: null,
        email: o.email ?? null,
        twitter_username: null,
        is_verified: false,
        has_organization_projects: true,
        has_repository_projects: true,
        public_repos: 0,
        public_gists: 0,
        followers: 0,
        following: 0,
        members_can_create_repositories: true,
        default_repository_permission: "read",
        billing_email: null,
      });
      gh.orgs.update(org.id, { node_id: generateNodeId("Org", org.id) });
    }
  }

  if (config.orgs) {
    for (const orgConfig of config.orgs) {
      const org = gh.orgs.findOneBy("login", orgConfig.login);
      if (!org) continue;

      const membersTeam = getOrCreateMembersTeam(gh, org);
      for (const memberConfig of orgConfig.members ?? []) {
        const user = gh.users.findOneBy("login", memberConfig.login);
        if (!user) continue;

        const role: "member" | "maintainer" = memberConfig.role === "admin" ? "maintainer" : "member";
        const existing = gh.teamMembers.findBy("team_id", membersTeam.id).find((member) => member.user_id === user.id);
        if (existing) {
          gh.teamMembers.update(existing.id, { role });
        } else {
          gh.teamMembers.insert({ team_id: membersTeam.id, user_id: user.id, role });
        }
      }

      gh.teams.update(membersTeam.id, {
        members_count: gh.teamMembers.findBy("team_id", membersTeam.id).length,
      });
    }
  }

  if (config.repos) {
    for (const r of config.repos) {
      const ownerUser = gh.users.findOneBy("login", r.owner);
      const owner = ownerUser ?? gh.orgs.findOneBy("login", r.owner);
      if (!owner) continue;

      const fullName = `${r.owner}/${r.name}`;
      const existing = gh.repos.findOneBy("full_name", fullName);
      if (existing) continue;

      const ownerType = ownerUser ? "User" : "Organization";
      const defaultBranch = r.default_branch ?? "main";

      const repo = gh.repos.insert({
        node_id: "",
        name: r.name,
        full_name: fullName,
        owner_id: owner.id,
        owner_type: ownerType,
        private: r.private ?? false,
        description: r.description ?? null,
        fork: false,
        forked_from_id: null,
        homepage: null,
        language: r.language ?? null,
        languages: r.language ? { [r.language]: 10000 } : {},
        forks_count: 0,
        stargazers_count: 0,
        watchers_count: 0,
        size: 0,
        default_branch: defaultBranch,
        open_issues_count: 0,
        topics: r.topics ?? [],
        has_issues: true,
        has_projects: true,
        has_wiki: true,
        has_pages: false,
        has_downloads: true,
        has_discussions: false,
        archived: false,
        disabled: false,
        visibility: r.private ? "private" : "public",
        pushed_at: null,
        allow_rebase_merge: true,
        allow_squash_merge: true,
        allow_merge_commit: true,
        allow_auto_merge: false,
        delete_branch_on_merge: false,
        allow_forking: true,
        is_template: false,
        license: null,
      });
      gh.repos.update(repo.id, { node_id: generateNodeId("Repository", repo.id) });

      if (r.auto_init !== false) {
        const readme = `# ${r.name}\n${r.description ? `\n${r.description}\n` : ""}`;
        const readmeSize = Buffer.byteLength(readme, "utf8");
        const blob = findOrCreateBlob(gh, repo.id, Buffer.from(readme, "utf8"));
        const tree = findOrCreateTree(gh, repo.id, [
          { path: "README.md", mode: "100644", type: "blob", sha: blob.sha, size: readmeSize },
        ]);

        const commit = findOrCreateCommit(gh, repo.id, {
          message: "Initial commit",
          author_name: r.owner,
          author_email: `${r.owner}@localhost`,
          author_date: repo.created_at,
          committer_name: r.owner,
          committer_email: `${r.owner}@localhost`,
          committer_date: repo.created_at,
          tree_sha: tree.sha,
          parent_shas: [],
          user_id: owner.id,
        });

        gh.branches.insert({
          repo_id: repo.id,
          name: defaultBranch,
          sha: commit.sha,
          protected: false,
        });

        const refRow = gh.refs.insert({
          repo_id: repo.id,
          ref: `refs/heads/${defaultBranch}`,
          sha: commit.sha,
          node_id: "",
        });
        gh.refs.update(refRow.id, { node_id: generateNodeId("Ref", refRow.id) });

        gh.repos.update(repo.id, { pushed_at: repo.created_at, size: 1 });
      }

      if (ownerType === "User") {
        const user = gh.users.findOneBy("login", r.owner);
        if (user && !r.private) {
          gh.users.update(user.id, { public_repos: user.public_repos + 1 });
        }
      } else {
        const org = gh.orgs.findOneBy("login", r.owner);
        if (org && !r.private) {
          gh.orgs.update(org.id, { public_repos: org.public_repos + 1 });
        }
      }
    }
  }

  if (config.oauth_apps) {
    for (const oa of config.oauth_apps) {
      const existing = gh.oauthApps.findOneBy("client_id", oa.client_id);
      if (existing) continue;
      gh.oauthApps.insert({
        client_id: oa.client_id,
        client_secret: oa.client_secret,
        name: oa.name,
        redirect_uris: oa.redirect_uris,
      });
    }
  }

  if (config.apps) {
    for (const a of config.apps) {
      const existingApp = gh.apps.findOneBy("slug", a.slug);
      if (existingApp) continue;
      const privateKey = a.private_key;
      if (!privateKey) {
        throw new Error(`GitHub App "${a.slug}" requires private_key`);
      }

      gh.apps.insert({
        app_id: a.app_id,
        slug: a.slug,
        name: a.name,
        private_key: privateKey,
        permissions: a.permissions ?? {},
        events: a.events ?? [],
        webhook_url: a.webhook_url ?? null,
        webhook_secret: a.webhook_secret ?? null,
        description: a.description ?? null,
      });

      if (a.installations) {
        for (const inst of a.installations) {
          const account = gh.users.findOneBy("login", inst.account) ?? gh.orgs.findOneBy("login", inst.account);
          if (!account) continue;

          const accountType = gh.users.findOneBy("login", inst.account) ? ("User" as const) : ("Organization" as const);

          const repoIds: number[] = [];
          if (inst.repositories) {
            for (const repoFullName of inst.repositories) {
              const fullName = repoFullName.includes("/") ? repoFullName : `${inst.account}/${repoFullName}`;
              const repo = gh.repos.findOneBy("full_name", fullName);
              if (repo) repoIds.push(repo.id);
            }
          }

          gh.appInstallations.insert({
            installation_id: inst.installation_id,
            app_id: a.app_id,
            account_type: accountType,
            account_id: account.id,
            account_login: inst.account,
            repository_selection: inst.repository_selection ?? "all",
            repository_ids: repoIds,
            permissions: inst.permissions ?? a.permissions ?? {},
            events: inst.events ?? a.events ?? [],
            suspended_at: null,
          });
        }
      }
    }
  }
}

function findInstallationsForRepo(
  gh: GitHubStore,
  ownerLogin: string,
  repoName: string | undefined,
  event: string,
): GitHubAppInstallation[] {
  const repoEntity = repoName ? gh.repos.findOneBy("full_name", `${ownerLogin}/${repoName}`) : null;
  const ownerUser = gh.users.findOneBy("login", ownerLogin);
  const ownerOrg = gh.orgs.findOneBy("login", ownerLogin);
  const ownerId = repoEntity?.owner_id ?? ownerUser?.id ?? ownerOrg?.id;
  const ownerType = repoEntity?.owner_type ?? (ownerUser ? "User" : ownerOrg ? "Organization" : undefined);
  if (ownerId === undefined || ownerType === undefined) return [];

  const results: GitHubAppInstallation[] = [];
  for (const inst of gh.appInstallations.all()) {
    if (inst.account_id !== ownerId || inst.account_type !== ownerType) continue;
    if (inst.suspended_at) continue;

    const ghApp = gh.apps.all().find((a) => a.app_id === inst.app_id);
    if (!ghApp) continue;
    if (!ghApp.events.includes(event) && !ghApp.events.includes("*")) continue;

    if (repoEntity && inst.repository_selection === "selected") {
      if (!inst.repository_ids.includes(repoEntity.id)) continue;
    }

    results.push(inst);
  }
  return results;
}

function enrichPayloadWithInstallation(payload: unknown, installation: GitHubAppInstallation): unknown {
  if (!payload || typeof payload !== "object") return payload;
  return {
    ...(payload as Record<string, unknown>),
    installation: {
      id: installation.installation_id,
      node_id: generateNodeId("Installation", installation.installation_id),
    },
  };
}

async function deliverToAppWebhookUrls(
  gh: GitHubStore,
  event: string,
  action: string | undefined,
  payload: unknown,
  ownerLogin: string,
  repoName: string | undefined,
): Promise<void> {
  const installations = findInstallationsForRepo(gh, ownerLogin, repoName, event);

  for (const inst of installations) {
    const ghApp = gh.apps.all().find((a) => a.app_id === inst.app_id);
    if (!ghApp?.webhook_url) continue;

    const enriched = enrichPayloadWithInstallation(payload, inst);
    const body = JSON.stringify(enriched);

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-GitHub-Event": event,
      "X-GitHub-Delivery": randomUUID(),
    };
    if (ghApp.webhook_secret) {
      const hmac = createHmac("sha256", ghApp.webhook_secret).update(body).digest("hex");
      headers["X-Hub-Signature-256"] = `sha256=${hmac}`;
    }

    try {
      await fetch(ghApp.webhook_url, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      // Best-effort delivery
    }
  }
}

type SeedUser = {
  login: string;
  name?: string;
  email?: string;
  bio?: string;
  company?: string;
  location?: string;
  blog?: string;
  twitter_username?: string;
  site_admin?: boolean;
};

type SeedOrganization = {
  login: string;
  name?: string;
  description?: string;
  email?: string;
  members?: Array<{ login: string }>;
};

type SeedRepo = {
  owner: string;
  name: string;
  description?: string;
  private?: boolean;
  language?: string;
  topics?: string[];
  default_branch?: string;
};

type RepoOwner = { login: string; type?: string };

const USER_PATH = /^\/users\/[^/]+$/;
const ORG_PATH = /^\/orgs\/[^/]+$/;
const REPO_PATH = /^\/repos\/[^/]+\/[^/]+$/;
const USER_TEXT_FIELDS = ["name", "email", "bio", "company", "location", "blog", "twitter_username"] as const;
const ORG_TEXT_FIELDS = ["name", "description", "email"] as const;
const REPO_TEXT_FIELDS = ["description", "language", "default_branch"] as const;

/**
 * Builds a GitHub seed config from recorded response bodies. Every repo owner also lands in users or orgs,
 * because seedFromConfig skips a repo whose owner is absent, and each repo uses the owner casing recorded for
 * that user or org so the exact seed lookup finds it. The user recorded on /user joins every org recorded on
 * /user/orgs, so the seeded emulator replays that user's memberships.
 */
function extractSeedFromRecordings(recordings: readonly RecordedExchange[]): Record<string, unknown> {
  const users = new Map<string, SeedUser>();
  const orgs = new Map<string, SeedOrganization>();
  const repos = new Map<string, SeedRepo>();
  const owners = new Map<string, RepoOwner>();
  const authenticatedUsers = new Set<string>();
  const userOrgKeys = new Set<string>();

  function addUser(login: string, source: Record<string, unknown> = {}): void {
    const key = login.toLowerCase();
    if (orgs.has(key)) return;
    const user = users.get(key) ?? { login };
    users.set(key, user);
    copyText(user, source, USER_TEXT_FIELDS);
    if (user.site_admin === undefined && typeof source.site_admin === "boolean") user.site_admin = source.site_admin;
  }

  function addOrg(login: string, source: Record<string, unknown> = {}): void {
    const key = login.toLowerCase();
    if (users.has(key)) return;
    const org = orgs.get(key) ?? { login };
    orgs.set(key, org);
    copyText(org, source, ORG_TEXT_FIELDS);
  }

  function recordOwner(login: string, type: unknown): void {
    const key = login.toLowerCase();
    const owner = owners.get(key) ?? { login };
    if (typeof type === "string" && (owner.type === undefined || type === "Organization")) owner.type = type;
    owners.set(key, owner);
  }

  function addRepo(value: Record<string, unknown>): void {
    const fullName = value.full_name;
    if (typeof fullName !== "string") return;
    const parts = fullName.split("/");
    const owner = parts[0];
    const name = parts[1];
    if (parts.length !== 2 || !owner || !name) return;
    recordOwner(owner, isRecord(value.owner) ? value.owner.type : undefined);
    const key = fullName.toLowerCase();
    const repo = repos.get(key) ?? { owner, name };
    repos.set(key, repo);
    repo.owner = canonicalOwner(owner);
    copyText(repo, value, REPO_TEXT_FIELDS);
    if (repo.private === undefined && typeof value.private === "boolean") repo.private = value.private;
    const topics = value.topics;
    if (repo.topics === undefined && Array.isArray(topics) && topics.every((topic) => typeof topic === "string")) {
      if (topics.length > 0) repo.topics = topics as string[];
    }
  }

  function canonicalOwner(owner: string): string {
    const key = owner.toLowerCase();
    return orgs.get(key)?.login ?? users.get(key)?.login ?? owner;
  }

  function addListItem(path: string, item: unknown): void {
    if (!isRecord(item)) return;
    if (typeof item.full_name === "string") {
      addRepo(item);
      return;
    }
    if (path === "/user/orgs" && typeof item.login === "string") {
      addOrg(item.login, item);
      userOrgKeys.add(item.login.toLowerCase());
    }
  }

  for (const exchange of recordings) {
    if (exchange.truncated || exchange.responseStatus >= 400) continue;
    const body = exchange.responseBody;
    const path = exchange.path.split("?")[0] ?? exchange.path;
    if (Array.isArray(body)) {
      for (const item of body) addListItem(path, item);
      continue;
    }
    if (!isRecord(body)) continue;
    const login = typeof body.login === "string" ? body.login : undefined;
    if (login !== undefined && path === "/user") {
      addUser(login, body);
      authenticatedUsers.add(login.toLowerCase());
    } else if (login !== undefined && USER_PATH.test(path)) {
      if (body.type === "Organization") addOrg(login, body);
      else addUser(login, body);
    } else if (login !== undefined && ORG_PATH.test(path)) addOrg(login, body);
    else if (REPO_PATH.test(path)) addRepo(body);
  }

  for (const [key, owner] of owners) {
    if (users.has(key) || orgs.has(key)) continue;
    if (owner.type === "Organization") orgs.set(key, { login: owner.login });
    else users.set(key, { login: owner.login });
  }

  if (userOrgKeys.size > 0 && authenticatedUsers.size === 1) {
    const [onlyUserKey] = authenticatedUsers;
    const login = onlyUserKey === undefined ? undefined : users.get(onlyUserKey)?.login;
    if (login !== undefined) {
      for (const key of userOrgKeys) {
        const org = orgs.get(key);
        if (org) org.members = [{ login }];
      }
    }
  }

  for (const repo of repos.values()) repo.owner = canonicalOwner(repo.owner);

  const seed: Record<string, unknown> = {};
  if (users.size > 0) seed.users = [...users.values()];
  if (orgs.size > 0) seed.orgs = [...orgs.values()];
  if (repos.size > 0) seed.repos = [...repos.values()];
  return seed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function copyText(target: Record<string, unknown>, source: Record<string, unknown>, fields: readonly string[]): void {
  for (const field of fields) {
    const value = source[field];
    if (target[field] === undefined && typeof value === "string" && value.length > 0) target[field] = value;
  }
}

export const githubPlugin: ServicePlugin = {
  name: "github",
  register(app: Hono<AppEnv>, store: Store, webhooks: WebhookDispatcher, baseUrl: string, tokenMap?: TokenMap): void {
    const gh = getGitHubStore(store);

    webhooks.setHeaderFactory(({ event, body, subscription, deliveryId }) => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "X-GitHub-Event": event,
        "X-GitHub-Delivery": createWebhookDeliveryGuid(webhooks, deliveryId),
      };
      if (subscription.secret) {
        const hmac = createHmac("sha256", subscription.secret).update(body).digest("hex");
        headers["X-Hub-Signature-256"] = `sha256=${hmac}`;
      }
      return headers;
    });

    const originalDispatch = webhooks.dispatch.bind(webhooks);
    webhooks.dispatch = async (
      event: string,
      action: string | undefined,
      payload: unknown,
      owner: string,
      repo?: string,
    ): Promise<void> => {
      const installations = findInstallationsForRepo(gh, owner, repo, event);

      const enrichedPayload =
        installations.length > 0 ? enrichPayloadWithInstallation(payload, installations[0]) : payload;

      await originalDispatch(event, action, enrichedPayload, owner, repo);
      await deliverToAppWebhookUrls(gh, event, action, payload, owner, repo);
    };

    // GitHub rejects credentials it cannot resolve. The default remains permissive: an unknown token acts as the
    // default user, and strict mode turns that fallback off. Revoked tokens are invalid in either mode.
    app.use("*", async (c, next) => {
      const header = c.req.header("Authorization")?.trim();
      if (!header) return next();

      const presented = header.replace(/^(Bearer|token)\s+/i, "").trim();
      if (isRevokedToken(store, presented)) return badCredentials(c);

      if (store.getData<boolean>("github.strict_scopes") !== true || c.get("authApp")) return next();
      if (tokenMap?.has(presented)) return next();

      if (/^Basic\s/i.test(header)) {
        if (!isOAuthAppCredential(gh, header)) return badCredentials(c);
        // OAuth app credentials belong to the app, not to a user: drop the fallback identity.
        c.set("authUser", undefined);
        c.set("authToken", undefined);
        c.set("authScopes", undefined);
        return next();
      }

      return badCredentials(c);
    });

    const ctx: RouteContext = { app, store, webhooks, baseUrl, tokenMap };
    usersRoutes(ctx);
    sshSigningKeysRoutes(ctx);
    reposRoutes(ctx);
    issuesRoutes(ctx);
    pullsRoutes(ctx);
    commentsRoutes(ctx);
    reviewsRoutes(ctx);
    labelsAndMilestonesRoutes(ctx);
    branchesAndGitRoutes(ctx);
    orgsAndTeamsRoutes(ctx);
    releasesRoutes(ctx);
    webhooksRoutes(ctx);
    searchRoutes(ctx);
    actionsRoutes(ctx);
    checksRoutes(ctx);
    codeScanningRoutes(ctx);
    rateLimitRoutes(ctx);
    metaRoutes(ctx);
    oauthRoutes(ctx);
    appsRoutes(ctx);
    installationTokenRoutes(ctx);
    contentsRoutes(ctx);
    archivesRoutes(ctx);
    // Registered last: the catch-all /commits/:ref{.+} route must not shadow
    // /commits/:sha/comments (comments.ts) or /commits/:ref/check-* (checks.ts).
    commitsRoutes(ctx);
  },
  seed(store: Store, baseUrl: string): void {
    seedDefaults(store, baseUrl);
  },
  extractSeed: extractSeedFromRecordings,
};

export default githubPlugin;

function badCredentials(c: Context<AppEnv>) {
  const docsUrl = (c.get("docsUrl") as string | undefined) ?? "https://emulate.dev";
  return c.json({ message: "Bad credentials", documentation_url: docsUrl }, 401);
}

function isOAuthAppCredential(gh: GitHubStore, header: string): boolean {
  const decoded = Buffer.from(header.replace(/^Basic\s+/i, ""), "base64").toString();
  const separator = decoded.indexOf(":");
  if (separator < 0) return false;
  const oauthApp = gh.oauthApps.findOneBy("client_id", decoded.slice(0, separator));
  return !!oauthApp && constantTimeSecretEqual(decoded.slice(separator + 1), oauthApp.client_secret);
}
