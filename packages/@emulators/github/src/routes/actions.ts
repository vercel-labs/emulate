import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import type { RouteContext, AuthUser } from "@emulators/core";
import { ApiError, forbidden, parseJsonBody, parsePagination, setLinkHeader, unauthorized } from "@emulators/core";
import { getGitHubStore } from "../store.js";
import type { GitHubStore } from "../store.js";
import type {
  GitHubArtifact,
  GitHubJob,
  GitHubOrg,
  GitHubRepo,
  GitHubSecret,
  GitHubUser,
  GitHubVariable,
  GitHubWorkflow,
  GitHubWorkflowRun,
} from "../entities.js";
import { formatRepo, formatUser, generateNodeId, generateSha, lookupRepo, timestamp } from "../helpers.js";
import {
  assertAuthenticatedActor,
  assertRepoAdmin,
  assertRepoPermission,
  canAccessRepo,
  getActorUser,
  hasRepoContentsWrite,
  isOrgMember,
  notFoundResponse,
  ownerLoginOf,
} from "../route-helpers.js";

function listOrgMembersDeduped(gh: GitHubStore, orgId: number): { user: GitHubUser; orgRole: "admin" | "member" }[] {
  const byUser = new Map<number, { user: GitHubUser; isAdmin: boolean }>();
  for (const team of gh.teams.findBy("org_id", orgId)) {
    for (const m of gh.teamMembers.findBy("team_id", team.id)) {
      const user = gh.users.get(m.user_id);
      if (!user) continue;
      const isAdmin = m.role === "maintainer";
      const prev = byUser.get(user.id);
      if (!prev) {
        byUser.set(user.id, { user, isAdmin });
      } else {
        byUser.set(user.id, { user, isAdmin: prev.isAdmin || isAdmin });
      }
    }
  }
  return [...byUser.values()]
    .map(({ user, isAdmin }) => ({
      user,
      orgRole: isAdmin ? ("admin" as const) : ("member" as const),
    }))
    .sort((a, b) => a.user.id - b.user.id);
}

function orgRoleForUser(gh: GitHubStore, orgId: number, userId: number): "admin" | "member" | null {
  const row = listOrgMembersDeduped(gh, orgId).find((r) => r.user.id === userId);
  return row?.orgRole ?? null;
}

function assertOrgAdmin(gh: GitHubStore, authUser: AuthUser | undefined, org: GitHubOrg) {
  if (!authUser) throw unauthorized();
  const user = getActorUser(gh, authUser);
  if (!user) throw unauthorized();
  if (orgRoleForUser(gh, org.id, user.id) === "admin") return;
  throw forbidden();
}

function getOrgByLogin(gh: GitHubStore, login: string): GitHubOrg | undefined {
  return gh.orgs.findOneBy("login", login);
}

function resolveWorkflow(gh: GitHubStore, repoId: number, param: string): GitHubWorkflow | undefined {
  const trimmed = param.trim();
  const asNum = parseInt(trimmed, 10);
  if (!Number.isNaN(asNum) && String(asNum) === trimmed) {
    const w = gh.workflows.get(asNum);
    if (w && w.repo_id === repoId) return w;
  }
  return gh.workflows
    .findBy("repo_id", repoId)
    .find((w) => w.path === trimmed || w.path.endsWith(`/${trimmed}`) || w.name === trimmed);
}

function resolveRefToBranchAndSha(gh: GitHubStore, repo: GitHubRepo, ref: string): { branch: string; sha: string } {
  const name = ref.replace(/^refs\/heads\//, "").replace(/^refs\/tags\//, "");
  const branch = gh.branches.findBy("repo_id", repo.id).find((b) => b.name === name);
  if (branch) return { branch: branch.name, sha: branch.sha };
  return { branch: name, sha: generateSha() };
}

function nextRunNumber(gh: GitHubStore, workflowId: number, repoId: number): number {
  const runs = gh.workflowRuns.findBy("workflow_id", workflowId).filter((r) => r.repo_id === repoId);
  return runs.reduce((m, r) => Math.max(m, r.run_number), 0) + 1;
}

// Actions names are case-insensitive on GitHub and are stored in their canonical uppercase form.
function canonicalActionsName(name: string): string {
  return name.toUpperCase();
}

function findRepoSecret(gh: GitHubStore, repoId: number, name: string): GitHubSecret | undefined {
  const canonical = canonicalActionsName(name);
  return gh.secrets
    .all()
    .find((s) => s.repo_id === repoId && s.org_id === null && canonicalActionsName(s.name) === canonical);
}

function findOrgSecret(gh: GitHubStore, orgId: number, name: string): GitHubSecret | undefined {
  const canonical = canonicalActionsName(name);
  return gh.secrets
    .all()
    .find((s) => s.org_id === orgId && s.repo_id === null && canonicalActionsName(s.name) === canonical);
}

const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

// Derived rather than random so a repository or organization keeps the same key across reset.
function actionsSecretsPublicKey(scope: "repo" | "org", id: string): { key_id: string; key: string } {
  const seed = createHash("sha256").update(`github.actions_secrets.${scope}.${id}`).digest();
  const privateKey = createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  const jwk = createPublicKey(privateKey).export({ format: "jwk" });
  if (typeof jwk.x !== "string") {
    throw new Error("Failed to derive an Actions secrets public key");
  }
  const raw = Buffer.from(jwk.x, "base64url");
  const keyId = createHash("sha256").update(raw).digest().readBigUInt64BE(0) % 10n ** 18n;
  return { key_id: keyId.toString().padStart(18, "0"), key: raw.toString("base64") };
}

function listRepoSecrets(gh: GitHubStore, repoId: number): GitHubSecret[] {
  return gh.secrets.all().filter((s) => s.repo_id === repoId && s.org_id === null);
}

function listOrgSecrets(gh: GitHubStore, orgId: number): GitHubSecret[] {
  return gh.secrets.all().filter((s) => s.org_id === orgId && s.repo_id === null);
}

type VariableVisibility = "all" | "private" | "selected";

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function findRepoVariable(gh: GitHubStore, repoId: number, name: string): GitHubVariable | undefined {
  const canonical = canonicalActionsName(name);
  return gh.variables
    .all()
    .find((item) => item.repo_id === repoId && item.org_id === null && canonicalActionsName(item.name) === canonical);
}

function findOrgVariable(gh: GitHubStore, orgId: number, name: string): GitHubVariable | undefined {
  const canonical = canonicalActionsName(name);
  return gh.variables
    .all()
    .find((item) => item.org_id === orgId && item.repo_id === null && canonicalActionsName(item.name) === canonical);
}

function listRepoVariables(gh: GitHubStore, repoId: number): GitHubVariable[] {
  return gh.variables
    .all()
    .filter((item) => item.repo_id === repoId && item.org_id === null)
    .sort((a, b) => a.name.localeCompare(b.name));
}

function listOrgVariables(gh: GitHubStore, orgId: number): GitHubVariable[] {
  return gh.variables
    .all()
    .filter((item) => item.org_id === orgId && item.repo_id === null)
    .sort((a, b) => a.name.localeCompare(b.name));
}

function installationPermissionRank(granted: string | undefined): number {
  return granted === "write" ? 2 : granted === "read" ? 1 : 0;
}

function assertInstallationPermission(authUser: AuthUser, name: string, required: "read" | "write") {
  const need = required === "write" ? 2 : 1;
  if (installationPermissionRank(authUser.installation?.permissions[name]) < need) throw forbidden();
}

function isRepoCollaborator(gh: GitHubStore, user: GitHubUser, repo: GitHubRepo): boolean {
  if (repo.owner_type === "User" && repo.owner_id === user.id) return true;
  if (repo.owner_type === "Organization" && isOrgMember(gh, user.id, repo.owner_id)) return true;
  return gh.collaborators.findBy("repo_id", repo.id).some((collaborator) => collaborator.user_id === user.id);
}

function installationIncludesRepo(authUser: AuthUser, repo: GitHubRepo): boolean {
  const installation = authUser.installation;
  if (!installation) return false;
  if (repo.owner_id !== installation.accountId || repo.owner_type !== installation.accountType) return false;
  return installation.repositorySelection === "all" || installation.repositoryIds.includes(repo.id);
}

function assertRepoVariableAccess(
  gh: GitHubStore,
  authUser: AuthUser | undefined,
  repo: GitHubRepo,
  required: "read" | "write",
) {
  if (!authUser) throw unauthorized();
  if (authUser.installation) {
    if (!installationIncludesRepo(authUser, repo)) throw forbidden();
    assertInstallationPermission(authUser, "actions_variables", required);
    return;
  }
  if (!canAccessRepo(gh, authUser, repo)) throw notFoundResponse();
  const user = getActorUser(gh, authUser);
  if (!user) throw unauthorized();
  if (!isRepoCollaborator(gh, user, repo)) throw forbidden();
  // User tokens must hold write access (owner, org admin, or push/maintain/admin) for mutations. Read-only
  // collaborators such as pull and triage keep read access only.
  if (required === "write" && !hasRepoContentsWrite(gh, user, repo)) throw forbidden();
}

// Secrets require repository admin access for mutations, so a plain organization member or a read-only
// collaborator cannot write them.
function hasRepoAdminAccess(gh: GitHubStore, user: GitHubUser, repo: GitHubRepo): boolean {
  if (repo.owner_type === "User" && repo.owner_id === user.id) return true;
  if (repo.owner_type === "Organization" && orgRoleForUser(gh, repo.owner_id, user.id) === "admin") return true;
  const collaborator = gh.collaborators.findBy("repo_id", repo.id).find((item) => item.user_id === user.id);
  return collaborator?.permission === "admin" || collaborator?.permission === "maintain";
}

function assertRepoSecretWrite(gh: GitHubStore, authUser: AuthUser | undefined, repo: GitHubRepo) {
  if (authUser?.installation) {
    assertRepoAdmin(gh, authUser, repo);
    return;
  }
  if (!authUser) throw unauthorized();
  if (!canAccessRepo(gh, authUser, repo)) throw notFoundResponse();
  const user = getActorUser(gh, authUser);
  if (!user) throw unauthorized();
  if (!hasRepoAdminAccess(gh, user, repo)) throw forbidden();
}

function assertOrgVariableAccess(
  gh: GitHubStore,
  authUser: AuthUser | undefined,
  org: GitHubOrg,
  required: "read" | "write",
) {
  if (!authUser) throw unauthorized();
  if (authUser.installation) {
    const installation = authUser.installation;
    if (installation.accountType !== "Organization" || installation.accountId !== org.id) throw forbidden();
    assertInstallationPermission(authUser, "organization_actions_variables", required);
    return;
  }
  assertOrgAdmin(gh, authUser, org);
}

function parseVariableName(value: unknown): string {
  if (typeof value !== "string" || !VARIABLE_NAME.test(value) || value.toUpperCase().startsWith("GITHUB_")) {
    throw new ApiError(422, "Invalid variable name");
  }
  return canonicalActionsName(value);
}

function parseVariableValue(value: unknown): string {
  if (typeof value !== "string") throw new ApiError(422, "value is required");
  return value;
}

function parseVisibility(value: unknown): VariableVisibility {
  if (value === "all" || value === "private" || value === "selected") return value;
  throw new ApiError(422, "Invalid visibility");
}

function parseSelectedRepositoryIds(value: unknown): number[] {
  if (!Array.isArray(value) || value.some((id) => typeof id !== "number" || !Number.isInteger(id))) {
    throw new ApiError(422, "selected_repository_ids must be an array of integers");
  }
  return [...new Set(value)];
}

function assertOrgRepositoryIds(gh: GitHubStore, org: GitHubOrg, ids: number[]) {
  for (const id of ids) {
    const repo = gh.repos.get(id);
    if (!repo || repo.owner_type !== "Organization" || repo.owner_id !== org.id) {
      throw new ApiError(422, "selected_repository_ids must belong to the organization");
    }
  }
}

function variablePage(query: (name: string) => string | undefined) {
  const page = Math.max(1, parseInt(query("page") ?? "1", 10) || 1);
  const parsed = parseInt(query("per_page") ?? "10", 10);
  const per_page = Math.min(30, Math.max(1, Number.isFinite(parsed) && parsed > 0 ? parsed : 10));
  return { page, per_page };
}

function pageItems<T>(items: T[], page: number, perPage: number): T[] {
  return items.slice((page - 1) * perPage, page * perPage);
}

function formatRepoVariable(item: GitHubVariable) {
  return {
    name: item.name,
    value: item.value,
    created_at: item.created_at,
    updated_at: item.updated_at,
  };
}

function formatOrgVariable(item: GitHubVariable, orgLogin: string, baseUrl: string) {
  return {
    ...formatRepoVariable(item),
    visibility: item.visibility,
    selected_repositories_url: `${baseUrl}/orgs/${orgLogin}/actions/variables/${encodeURIComponent(item.name)}/repositories`,
  };
}

function orgVariableVisibleToRepo(gh: GitHubStore, org: GitHubOrg, item: GitHubVariable, repo: GitHubRepo): boolean {
  if (item.visibility === "all") return true;
  if (item.visibility === "private") return repo.private;
  if (!item.selected_repository_ids.includes(repo.id)) return false;
  const selected = gh.repos.get(repo.id);
  return selected?.owner_type === "Organization" && selected.owner_id === org.id;
}

function requireSelectedVisibility(item: GitHubVariable) {
  if (item.visibility !== "selected") throw new ApiError(409, "Conflict");
}

function readOrgVariableSelection(
  gh: GitHubStore,
  org: GitHubOrg,
  body: Record<string, unknown>,
  existing?: GitHubVariable,
): { visibility: VariableVisibility; selectedIds: number[] } {
  const visibility = body.visibility === undefined && existing ? existing.visibility : parseVisibility(body.visibility);
  const hasIds = body.selected_repository_ids !== undefined;
  if (visibility !== "selected" && hasIds) {
    throw new ApiError(422, "selected_repository_ids can only be set when visibility is selected");
  }
  let selectedIds = existing?.selected_repository_ids ?? [];
  if (visibility === "selected") {
    if (hasIds) selectedIds = parseSelectedRepositoryIds(body.selected_repository_ids);
    else if (!existing || existing.visibility !== "selected") {
      throw new ApiError(422, "selected_repository_ids is required");
    }
  } else {
    selectedIds = [];
  }
  assertOrgRepositoryIds(gh, org, selectedIds);
  return { visibility, selectedIds };
}

function deleteJobsForRun(gh: GitHubStore, runId: number) {
  for (const j of gh.jobs.findBy("run_id", runId)) {
    gh.jobs.delete(j.id);
  }
}

function deleteArtifactsForRun(gh: GitHubStore, runId: number) {
  for (const a of gh.artifacts.findBy("run_id", runId)) {
    gh.artifacts.delete(a.id);
  }
}

function seedStubJobs(gh: GitHubStore, repo: GitHubRepo, run: GitHubWorkflowRun) {
  const job = gh.jobs.insert({
    node_id: "",
    repo_id: repo.id,
    run_id: run.id,
    name: "build",
    status: run.status === "completed" ? "completed" : "in_progress",
    conclusion: run.status === "completed" ? run.conclusion : null,
    started_at: run.run_started_at,
    completed_at: run.status === "completed" ? run.updated_at : null,
    runner_id: 1,
    runner_name: "Hosted Agent",
    steps: [
      {
        name: "Set up job",
        status: run.status === "completed" ? "completed" : "in_progress",
        conclusion: run.status === "completed" ? run.conclusion : null,
        number: 1,
        started_at: run.run_started_at,
        completed_at: run.status === "completed" ? run.updated_at : null,
      },
    ],
  } as Omit<GitHubJob, "id" | "created_at" | "updated_at">);
  gh.jobs.update(job.id, { node_id: generateNodeId("Job", job.id) });
}

function formatWorkflow(w: GitHubWorkflow, repo: GitHubRepo, gh: GitHubStore, baseUrl: string) {
  const repoUrl = `${baseUrl}/repos/${repo.full_name}`;
  return {
    id: w.id,
    node_id: w.node_id,
    name: w.name,
    path: w.path,
    state: w.state,
    created_at: w.created_at,
    updated_at: w.updated_at,
    url: `${repoUrl}/actions/workflows/${w.id}`,
    html_url: `${baseUrl}/${repo.full_name}/blob/${repo.default_branch}/${w.path}`,
    badge_url:
      w.badge_url ||
      `${baseUrl}/${repo.full_name}/workflows/${encodeURIComponent(w.path.replace(/^\/.github\/workflows\//, ""))}/badge.svg`,
  };
}

function formatWorkflowRun(run: GitHubWorkflowRun, repo: GitHubRepo, gh: GitHubStore, baseUrl: string) {
  const repoUrl = `${baseUrl}/repos/${repo.full_name}`;
  const wf = gh.workflows.get(run.workflow_id);
  const actor = gh.users.get(run.actor_id);
  const wfPath = wf?.path ?? ".github/workflows/main.yml";
  return {
    id: run.id,
    name: run.name,
    node_id: run.node_id,
    head_branch: run.head_branch,
    head_sha: run.head_sha,
    path: wfPath,
    display_title: run.name,
    run_number: run.run_number,
    event: run.event,
    status: run.status,
    conclusion: run.conclusion,
    workflow_id: run.workflow_id,
    check_suite_id: null,
    url: `${repoUrl}/actions/runs/${run.id}`,
    html_url: `${baseUrl}/${repo.full_name}/actions/runs/${run.id}`,
    pull_requests: [],
    created_at: run.created_at,
    updated_at: run.updated_at,
    actor: actor ? formatUser(actor, baseUrl) : null,
    run_attempt: run.run_attempt,
    run_started_at: run.run_started_at,
    triggering_actor: actor ? formatUser(actor, baseUrl) : null,
    workflow_url: wf ? `${repoUrl}/actions/workflows/${wf.id}` : null,
    repository: formatRepo(repo, gh, baseUrl),
    head_commit: {
      id: run.head_sha,
      tree_id: generateSha(),
      message: "Workflow run",
      timestamp: run.created_at,
      author: actor
        ? { name: actor.login, email: `${actor.login}@users.noreply.github.com` }
        : { name: "unknown", email: "unknown@users.noreply.github.com" },
    },
  };
}

function formatJob(job: GitHubJob, repo: GitHubRepo, gh: GitHubStore, baseUrl: string) {
  const repoUrl = `${baseUrl}/repos/${repo.full_name}`;
  const run = gh.workflowRuns.get(job.run_id);
  const headSha = run?.head_sha ?? "";
  return {
    id: job.id,
    run_id: job.run_id,
    workflow_name: run?.name ?? "workflow",
    head_branch: run?.head_branch ?? "",
    run_url: `${repoUrl}/actions/runs/${job.run_id}`,
    node_id: job.node_id,
    head_sha: headSha,
    status: job.status,
    conclusion: job.conclusion,
    started_at: job.started_at,
    completed_at: job.completed_at,
    name: job.name,
    steps: job.steps,
    url: `${repoUrl}/actions/jobs/${job.id}`,
    html_url: `${baseUrl}/${repo.full_name}/commit/${headSha}/checks`,
    check_run_url: `${baseUrl}/repos/${repo.full_name}/check-runs/${job.id}`,
    labels: ["hosted"],
    runner_id: job.runner_id,
    runner_name: job.runner_name,
    runner_group_id: 1,
    runner_group_name: "GitHub Actions",
    created_at: job.created_at,
    updated_at: job.updated_at,
  };
}

function formatArtifact(a: GitHubArtifact, repo: GitHubRepo, gh: GitHubStore, baseUrl: string) {
  const repoUrl = `${baseUrl}/repos/${repo.full_name}`;
  const run = gh.workflowRuns.get(a.run_id);
  return {
    id: a.id,
    node_id: a.node_id,
    name: a.name,
    size_in_bytes: a.size_in_bytes,
    url: `${repoUrl}/actions/artifacts/${a.id}`,
    archive_download_url: `${repoUrl}/actions/artifacts/${a.id}/zip`,
    expired: a.expired,
    digest: null,
    created_at: a.created_at,
    expires_at: a.expires_at,
    workflow_run: run
      ? {
          id: run.id,
          repository_id: repo.id,
          head_repository_id: repo.id,
          head_branch: run.head_branch,
          head_sha: run.head_sha,
        }
      : null,
  };
}

function filterRuns(
  gh: GitHubStore,
  runs: GitHubWorkflowRun[],
  q: { actor?: string; branch?: string; event?: string; status?: string },
) {
  let out = runs;
  if (q.actor) {
    const u = gh.users.findOneBy("login", q.actor);
    out = u ? out.filter((r) => r.actor_id === u.id) : [];
  }
  if (q.branch) {
    out = out.filter((r) => r.head_branch === q.branch);
  }
  if (q.event) {
    out = out.filter((r) => r.event === q.event);
  }
  if (q.status) {
    out = out.filter((r) => r.status === q.status);
  }
  return out.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export function actionsRoutes({ app, store, webhooks, baseUrl }: RouteContext): void {
  const gh = getGitHubStore(store);

  app.get("/repos/:owner/:repo/actions/workflows", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoPermission(gh, c.get("authUser"), repo, "actions");
    const workflows = gh.workflows.findBy("repo_id", repo.id).sort((a, b) => a.path.localeCompare(b.path));
    return c.json({
      total_count: workflows.length,
      workflows: workflows.map((w) => formatWorkflow(w, repo, gh, baseUrl)),
    });
  });

  app.get("/repos/:owner/:repo/actions/workflows/:workflow_id", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoPermission(gh, c.get("authUser"), repo, "actions");
    const w = resolveWorkflow(gh, repo.id, c.req.param("workflow_id")!);
    if (!w) throw notFoundResponse();
    return c.json(formatWorkflow(w, repo, gh, baseUrl));
  });

  app.put("/repos/:owner/:repo/actions/workflows/:workflow_id/disable", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoAdmin(gh, c.get("authUser"), repo);
    const w = resolveWorkflow(gh, repo.id, c.req.param("workflow_id")!);
    if (!w) throw notFoundResponse();
    gh.workflows.update(w.id, { state: "disabled_manually" });
    return c.body(null, 204);
  });

  app.put("/repos/:owner/:repo/actions/workflows/:workflow_id/enable", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoAdmin(gh, c.get("authUser"), repo);
    const w = resolveWorkflow(gh, repo.id, c.req.param("workflow_id")!);
    if (!w) throw notFoundResponse();
    gh.workflows.update(w.id, { state: "active" });
    return c.body(null, 204);
  });

  app.post("/repos/:owner/:repo/actions/workflows/:workflow_id/dispatches", async (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    const authUser = c.get("authUser");
    assertRepoPermission(gh, authUser, repo, "actions", "write");
    const actor = assertAuthenticatedActor(gh, authUser);
    const w = resolveWorkflow(gh, repo.id, c.req.param("workflow_id")!);
    if (!w) throw notFoundResponse();
    if (w.state !== "active") {
      throw new ApiError(422, "Workflow is not active");
    }
    const body = await parseJsonBody(c);
    const ref = typeof body.ref === "string" ? body.ref : repo.default_branch;
    const { branch, sha } = resolveRefToBranchAndSha(gh, repo, ref);
    const now = timestamp();
    const runNumber = nextRunNumber(gh, w.id, repo.id);
    const run = gh.workflowRuns.insert({
      node_id: "",
      repo_id: repo.id,
      workflow_id: w.id,
      name: w.name,
      head_branch: branch,
      head_sha: sha,
      run_number: runNumber,
      event: "workflow_dispatch",
      status: "queued",
      conclusion: null,
      actor_id: actor.id,
      run_attempt: 1,
      run_started_at: now,
    } as Omit<GitHubWorkflowRun, "id" | "created_at" | "updated_at">);
    gh.workflowRuns.update(run.id, { node_id: generateNodeId("WorkflowRun", run.id) });
    const created = gh.workflowRuns.get(run.id)!;
    seedStubJobs(gh, repo, created);
    const ownerLogin = ownerLoginOf(gh, repo);
    void webhooks.dispatch(
      "workflow_dispatch",
      undefined,
      {
        ref: `refs/heads/${branch}`,
        inputs: typeof body.inputs === "object" && body.inputs ? body.inputs : {},
        workflow: formatWorkflow(w, repo, gh, baseUrl),
        repository: formatRepo(repo, gh, baseUrl),
        sender: formatUser(actor, baseUrl),
      },
      ownerLogin,
      repo.name,
    );
    void webhooks.dispatch(
      "workflow_run",
      "requested",
      {
        workflow_run: formatWorkflowRun(created, repo, gh, baseUrl),
        repository: formatRepo(repo, gh, baseUrl),
        sender: formatUser(actor, baseUrl),
      },
      ownerLogin,
      repo.name,
    );
    return c.body(null, 204);
  });

  app.get("/repos/:owner/:repo/actions/runs", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoPermission(gh, c.get("authUser"), repo, "actions");
    const { page, per_page } = parsePagination(c);
    const actor = c.req.query("actor") ?? undefined;
    const branch = c.req.query("branch") ?? undefined;
    const event = c.req.query("event") ?? undefined;
    const status = c.req.query("status") ?? undefined;
    const all = gh.workflowRuns.findBy("repo_id", repo.id);
    const filtered = filterRuns(gh, all, { actor, branch, event, status });
    const total = filtered.length;
    const slice = filtered.slice((page - 1) * per_page, (page - 1) * per_page + per_page);
    setLinkHeader(c, total, page, per_page);
    return c.json({
      total_count: total,
      workflow_runs: slice.map((r) => formatWorkflowRun(r, repo, gh, baseUrl)),
    });
  });

  app.get("/repos/:owner/:repo/actions/runs/:run_id", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoPermission(gh, c.get("authUser"), repo, "actions");
    const runId = parseInt(c.req.param("run_id")!, 10);
    const run = gh.workflowRuns.get(runId);
    if (!run || run.repo_id !== repo.id) throw notFoundResponse();
    return c.json(formatWorkflowRun(run, repo, gh, baseUrl));
  });

  app.get("/repos/:owner/:repo/actions/workflows/:workflow_id/runs", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoPermission(gh, c.get("authUser"), repo, "actions");
    const w = resolveWorkflow(gh, repo.id, c.req.param("workflow_id")!);
    if (!w) throw notFoundResponse();
    const { page, per_page } = parsePagination(c);
    const actor = c.req.query("actor") ?? undefined;
    const branch = c.req.query("branch") ?? undefined;
    const event = c.req.query("event") ?? undefined;
    const status = c.req.query("status") ?? undefined;
    const all = gh.workflowRuns.findBy("repo_id", repo.id).filter((r) => r.workflow_id === w.id);
    const filtered = filterRuns(gh, all, { actor, branch, event, status });
    const total = filtered.length;
    const slice = filtered.slice((page - 1) * per_page, (page - 1) * per_page + per_page);
    setLinkHeader(c, total, page, per_page);
    return c.json({
      total_count: total,
      workflow_runs: slice.map((r) => formatWorkflowRun(r, repo, gh, baseUrl)),
    });
  });

  app.post("/repos/:owner/:repo/actions/runs/:run_id/cancel", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoPermission(gh, c.get("authUser"), repo, "actions", "write");
    const runId = parseInt(c.req.param("run_id")!, 10);
    const run = gh.workflowRuns.get(runId);
    if (!run || run.repo_id !== repo.id) throw notFoundResponse();
    gh.workflowRuns.update(run.id, { status: "completed", conclusion: "cancelled" });
    const updated = gh.workflowRuns.get(run.id)!;
    const ownerLogin = ownerLoginOf(gh, repo);
    const actor = gh.users.get(run.actor_id);
    void webhooks.dispatch(
      "workflow_run",
      "completed",
      {
        workflow_run: formatWorkflowRun(updated, repo, gh, baseUrl),
        repository: formatRepo(repo, gh, baseUrl),
        sender: actor ? formatUser(actor, baseUrl) : null,
      },
      ownerLogin,
      repo.name,
    );
    return c.body(null, 202);
  });

  app.post("/repos/:owner/:repo/actions/runs/:run_id/rerun", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoPermission(gh, c.get("authUser"), repo, "actions", "write");
    const runId = parseInt(c.req.param("run_id")!, 10);
    const parent = gh.workflowRuns.get(runId);
    if (!parent || parent.repo_id !== repo.id) throw notFoundResponse();
    const wf = gh.workflows.get(parent.workflow_id);
    if (!wf) throw notFoundResponse();
    const now = timestamp();
    const runNumber = nextRunNumber(gh, wf.id, repo.id);
    const run = gh.workflowRuns.insert({
      node_id: "",
      repo_id: repo.id,
      workflow_id: wf.id,
      name: parent.name,
      head_branch: parent.head_branch,
      head_sha: parent.head_sha,
      run_number: runNumber,
      event: parent.event,
      status: "queued",
      conclusion: null,
      actor_id: parent.actor_id,
      run_attempt: parent.run_attempt + 1,
      run_started_at: now,
    } as Omit<GitHubWorkflowRun, "id" | "created_at" | "updated_at">);
    gh.workflowRuns.update(run.id, { node_id: generateNodeId("WorkflowRun", run.id) });
    const created = gh.workflowRuns.get(run.id)!;
    seedStubJobs(gh, repo, created);
    const ownerLogin = ownerLoginOf(gh, repo);
    const actor = gh.users.get(created.actor_id);
    void webhooks.dispatch(
      "workflow_run",
      "requested",
      {
        workflow_run: formatWorkflowRun(created, repo, gh, baseUrl),
        repository: formatRepo(repo, gh, baseUrl),
        sender: actor ? formatUser(actor, baseUrl) : null,
      },
      ownerLogin,
      repo.name,
    );
    return c.json(formatWorkflowRun(created, repo, gh, baseUrl), 201);
  });

  app.delete("/repos/:owner/:repo/actions/runs/:run_id", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoAdmin(gh, c.get("authUser"), repo);
    const runId = parseInt(c.req.param("run_id")!, 10);
    const run = gh.workflowRuns.get(runId);
    if (!run || run.repo_id !== repo.id) throw notFoundResponse();
    deleteArtifactsForRun(gh, run.id);
    deleteJobsForRun(gh, run.id);
    gh.workflowRuns.delete(run.id);
    return c.body(null, 204);
  });

  app.get("/repos/:owner/:repo/actions/runs/:run_id/logs", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoPermission(gh, c.get("authUser"), repo, "actions");
    const runId = parseInt(c.req.param("run_id")!, 10);
    const run = gh.workflowRuns.get(runId);
    if (!run || run.repo_id !== repo.id) throw notFoundResponse();
    return c.text(`2025-01-01T00:00:00.0000000Z Workflow run ${run.id} logs (stub)\n${run.head_sha}\n`, 200, {
      "Content-Type": "text/plain; charset=utf-8",
    });
  });

  app.get("/repos/:owner/:repo/actions/runs/:run_id/jobs", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoPermission(gh, c.get("authUser"), repo, "actions");
    const runId = parseInt(c.req.param("run_id")!, 10);
    const run = gh.workflowRuns.get(runId);
    if (!run || run.repo_id !== repo.id) throw notFoundResponse();
    const jobs = gh.jobs.findBy("run_id", runId).filter((j) => j.repo_id === repo.id);
    return c.json({
      total_count: jobs.length,
      jobs: jobs.map((j) => formatJob(j, repo, gh, baseUrl)),
    });
  });

  app.get("/repos/:owner/:repo/actions/jobs/:job_id", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoPermission(gh, c.get("authUser"), repo, "actions");
    const jobId = parseInt(c.req.param("job_id")!, 10);
    const job = gh.jobs.get(jobId);
    if (!job || job.repo_id !== repo.id) throw notFoundResponse();
    return c.json(formatJob(job, repo, gh, baseUrl));
  });

  app.get("/repos/:owner/:repo/actions/jobs/:job_id/logs", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoPermission(gh, c.get("authUser"), repo, "actions");
    const jobId = parseInt(c.req.param("job_id")!, 10);
    const job = gh.jobs.get(jobId);
    if (!job || job.repo_id !== repo.id) throw notFoundResponse();
    return c.text(`2025-01-01T00:00:00.0000000Z Job ${job.id} logs (stub)\n`, 200, {
      "Content-Type": "text/plain; charset=utf-8",
    });
  });

  app.get("/repos/:owner/:repo/actions/artifacts", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoPermission(gh, c.get("authUser"), repo, "actions");
    const { page, per_page } = parsePagination(c);
    const all = gh.artifacts.findBy("repo_id", repo.id).sort((a, b) => b.created_at.localeCompare(a.created_at));
    const total = all.length;
    const slice = all.slice((page - 1) * per_page, (page - 1) * per_page + per_page);
    setLinkHeader(c, total, page, per_page);
    return c.json({
      total_count: total,
      artifacts: slice.map((a) => formatArtifact(a, repo, gh, baseUrl)),
    });
  });

  app.get("/repos/:owner/:repo/actions/runs/:run_id/artifacts", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoPermission(gh, c.get("authUser"), repo, "actions");
    const runId = parseInt(c.req.param("run_id")!, 10);
    const run = gh.workflowRuns.get(runId);
    if (!run || run.repo_id !== repo.id) throw notFoundResponse();
    const arts = gh.artifacts.findBy("run_id", runId).filter((a) => a.repo_id === repo.id);
    return c.json({
      total_count: arts.length,
      artifacts: arts.map((a) => formatArtifact(a, repo, gh, baseUrl)),
    });
  });

  app.get("/repos/:owner/:repo/actions/artifacts/:artifact_id", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoPermission(gh, c.get("authUser"), repo, "actions");
    const artifactId = parseInt(c.req.param("artifact_id")!, 10);
    const a = gh.artifacts.get(artifactId);
    if (!a || a.repo_id !== repo.id) throw notFoundResponse();
    return c.json(formatArtifact(a, repo, gh, baseUrl));
  });

  app.delete("/repos/:owner/:repo/actions/artifacts/:artifact_id", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoAdmin(gh, c.get("authUser"), repo);
    const artifactId = parseInt(c.req.param("artifact_id")!, 10);
    const a = gh.artifacts.get(artifactId);
    if (!a || a.repo_id !== repo.id) throw notFoundResponse();
    gh.artifacts.delete(a.id);
    return c.body(null, 204);
  });

  app.get("/repos/:owner/:repo/actions/secrets", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoPermission(gh, c.get("authUser"), repo, "secrets");
    const secrets = listRepoSecrets(gh, repo.id).sort((a, b) => a.name.localeCompare(b.name));
    return c.json({
      total_count: secrets.length,
      secrets: secrets.map((s) => ({
        name: s.name,
        created_at: s.created_at,
        updated_at: s.updated_at,
      })),
    });
  });

  app.get("/repos/:owner/:repo/actions/secrets/public-key", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoPermission(gh, c.get("authUser"), repo, "secrets");
    return c.json(actionsSecretsPublicKey("repo", repo.full_name));
  });

  app.get("/repos/:owner/:repo/actions/secrets/:secret_name", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoPermission(gh, c.get("authUser"), repo, "secrets");
    const name = c.req.param("secret_name")!;
    const s = findRepoSecret(gh, repo.id, name);
    if (!s) throw notFoundResponse();
    return c.json({
      name: s.name,
      visibility: s.visibility,
      created_at: s.created_at,
      updated_at: s.updated_at,
    });
  });

  app.put("/repos/:owner/:repo/actions/secrets/:secret_name", async (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoSecretWrite(gh, c.get("authUser"), repo);
    await parseJsonBody(c);
    const name = c.req.param("secret_name")!;
    const existing = findRepoSecret(gh, repo.id, name);
    if (existing) {
      gh.secrets.update(existing.id, { visibility: existing.visibility });
      return c.body(null, 204);
    }
    gh.secrets.insert({
      repo_id: repo.id,
      org_id: null,
      name: canonicalActionsName(name),
      visibility: "all",
    } as Omit<GitHubSecret, "id" | "created_at" | "updated_at">);
    return c.body(null, 201);
  });

  app.delete("/repos/:owner/:repo/actions/secrets/:secret_name", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoSecretWrite(gh, c.get("authUser"), repo);
    const name = c.req.param("secret_name")!;
    const s = findRepoSecret(gh, repo.id, name);
    if (!s) throw notFoundResponse();
    gh.secrets.delete(s.id);
    return c.body(null, 204);
  });

  app.get("/orgs/:org/actions/secrets", (c) => {
    const orgLogin = c.req.param("org")!;
    const org = getOrgByLogin(gh, orgLogin);
    if (!org) throw notFoundResponse();
    assertOrgAdmin(gh, c.get("authUser"), org);
    const secrets = listOrgSecrets(gh, org.id).sort((a, b) => a.name.localeCompare(b.name));
    return c.json({
      total_count: secrets.length,
      secrets: secrets.map((s) => ({
        name: s.name,
        created_at: s.created_at,
        updated_at: s.updated_at,
      })),
    });
  });

  app.get("/orgs/:org/actions/secrets/public-key", (c) => {
    const orgLogin = c.req.param("org")!;
    const org = getOrgByLogin(gh, orgLogin);
    if (!org) throw notFoundResponse();
    assertOrgAdmin(gh, c.get("authUser"), org);
    return c.json(actionsSecretsPublicKey("org", org.login));
  });

  app.get("/orgs/:org/actions/secrets/:secret_name", (c) => {
    const orgLogin = c.req.param("org")!;
    const org = getOrgByLogin(gh, orgLogin);
    if (!org) throw notFoundResponse();
    assertOrgAdmin(gh, c.get("authUser"), org);
    const name = c.req.param("secret_name")!;
    const s = findOrgSecret(gh, org.id, name);
    if (!s) throw notFoundResponse();
    return c.json({
      name: s.name,
      visibility: s.visibility,
      created_at: s.created_at,
      updated_at: s.updated_at,
    });
  });

  app.put("/orgs/:org/actions/secrets/:secret_name", async (c) => {
    const orgLogin = c.req.param("org")!;
    const org = getOrgByLogin(gh, orgLogin);
    if (!org) throw notFoundResponse();
    assertOrgAdmin(gh, c.get("authUser"), org);
    await parseJsonBody(c);
    const name = c.req.param("secret_name")!;
    const existing = findOrgSecret(gh, org.id, name);
    if (existing) {
      gh.secrets.update(existing.id, { visibility: existing.visibility });
      return c.body(null, 204);
    }
    gh.secrets.insert({
      repo_id: null,
      org_id: org.id,
      name: canonicalActionsName(name),
      visibility: "all",
    } as Omit<GitHubSecret, "id" | "created_at" | "updated_at">);
    return c.body(null, 201);
  });

  app.delete("/orgs/:org/actions/secrets/:secret_name", (c) => {
    const orgLogin = c.req.param("org")!;
    const org = getOrgByLogin(gh, orgLogin);
    if (!org) throw notFoundResponse();
    assertOrgAdmin(gh, c.get("authUser"), org);
    const name = c.req.param("secret_name")!;
    const s = findOrgSecret(gh, org.id, name);
    if (!s) throw notFoundResponse();
    gh.secrets.delete(s.id);
    return c.body(null, 204);
  });

  app.get("/repos/:owner/:repo/actions/organization-variables", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo || repo.owner_type !== "Organization") throw notFoundResponse();
    const org = gh.orgs.get(repo.owner_id);
    if (!org) throw notFoundResponse();
    assertRepoVariableAccess(gh, c.get("authUser"), repo, "read");
    const variables = listOrgVariables(gh, org.id).filter((item) => orgVariableVisibleToRepo(gh, org, item, repo));
    const { page, per_page } = variablePage((name) => c.req.query(name));
    setLinkHeader(c, variables.length, page, per_page);
    return c.json({
      total_count: variables.length,
      variables: pageItems(variables, page, per_page).map(formatRepoVariable),
    });
  });

  app.get("/repos/:owner/:repo/actions/variables", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoVariableAccess(gh, c.get("authUser"), repo, "read");
    const variables = listRepoVariables(gh, repo.id);
    const { page, per_page } = variablePage((name) => c.req.query(name));
    setLinkHeader(c, variables.length, page, per_page);
    return c.json({
      total_count: variables.length,
      variables: pageItems(variables, page, per_page).map(formatRepoVariable),
    });
  });

  app.post("/repos/:owner/:repo/actions/variables", async (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoVariableAccess(gh, c.get("authUser"), repo, "write");
    const body = await parseJsonBody(c);
    const name = parseVariableName(body.name);
    const value = parseVariableValue(body.value);
    if (findRepoVariable(gh, repo.id, name)) throw new ApiError(409, "Variable already exists");
    gh.variables.insert({
      repo_id: repo.id,
      org_id: null,
      name,
      value,
      visibility: "all",
      selected_repository_ids: [],
    });
    return c.body(null, 201);
  });

  app.get("/repos/:owner/:repo/actions/variables/:name", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoVariableAccess(gh, c.get("authUser"), repo, "read");
    const variable = findRepoVariable(gh, repo.id, c.req.param("name")!);
    if (!variable) throw notFoundResponse();
    return c.json(formatRepoVariable(variable));
  });

  app.patch("/repos/:owner/:repo/actions/variables/:name", async (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoVariableAccess(gh, c.get("authUser"), repo, "write");
    const variable = findRepoVariable(gh, repo.id, c.req.param("name")!);
    if (!variable) throw notFoundResponse();
    const body = await parseJsonBody(c);
    const nextName = body.name === undefined ? variable.name : parseVariableName(body.name);
    const nextValue = body.value === undefined ? variable.value : parseVariableValue(body.value);
    if (nextName !== variable.name && findRepoVariable(gh, repo.id, nextName)) {
      throw new ApiError(409, "Variable already exists");
    }
    gh.variables.update(variable.id, { name: nextName, value: nextValue });
    return c.body(null, 204);
  });

  app.delete("/repos/:owner/:repo/actions/variables/:name", (c) => {
    const owner = c.req.param("owner")!;
    const repoName = c.req.param("repo")!;
    const repo = lookupRepo(gh, owner, repoName);
    if (!repo) throw notFoundResponse();
    assertRepoVariableAccess(gh, c.get("authUser"), repo, "write");
    const variable = findRepoVariable(gh, repo.id, c.req.param("name")!);
    if (!variable) throw notFoundResponse();
    gh.variables.delete(variable.id);
    return c.body(null, 204);
  });

  app.get("/orgs/:org/actions/variables", (c) => {
    const org = getOrgByLogin(gh, c.req.param("org")!);
    if (!org) throw notFoundResponse();
    assertOrgVariableAccess(gh, c.get("authUser"), org, "read");
    const variables = listOrgVariables(gh, org.id);
    const { page, per_page } = variablePage((name) => c.req.query(name));
    setLinkHeader(c, variables.length, page, per_page);
    return c.json({
      total_count: variables.length,
      variables: pageItems(variables, page, per_page).map((item) => formatOrgVariable(item, org.login, baseUrl)),
    });
  });

  app.post("/orgs/:org/actions/variables", async (c) => {
    const org = getOrgByLogin(gh, c.req.param("org")!);
    if (!org) throw notFoundResponse();
    assertOrgVariableAccess(gh, c.get("authUser"), org, "write");
    const body = await parseJsonBody(c);
    const name = parseVariableName(body.name);
    const value = parseVariableValue(body.value);
    if (findOrgVariable(gh, org.id, name)) throw new ApiError(409, "Variable already exists");
    const selection = readOrgVariableSelection(gh, org, body);
    gh.variables.insert({
      repo_id: null,
      org_id: org.id,
      name,
      value,
      visibility: selection.visibility,
      selected_repository_ids: selection.selectedIds,
    });
    return c.body(null, 201);
  });

  app.get("/orgs/:org/actions/variables/:name/repositories", (c) => {
    const org = getOrgByLogin(gh, c.req.param("org")!);
    if (!org) throw notFoundResponse();
    const authUser = c.get("authUser");
    assertOrgVariableAccess(gh, authUser, org, "read");
    const variable = findOrgVariable(gh, org.id, c.req.param("name")!);
    if (!variable) throw notFoundResponse();
    requireSelectedVisibility(variable);
    // Only repositories the organization still owns and the caller can read are listed. A transferred
    // repository keeps its ID in older selections, so it is filtered out rather than exposing its metadata.
    const repos = variable.selected_repository_ids
      .map((id) => gh.repos.get(id))
      .filter((repo): repo is GitHubRepo => repo !== undefined)
      .filter((repo) => repo.owner_type === "Organization" && repo.owner_id === org.id)
      .filter((repo) => canAccessRepo(gh, authUser, repo));
    const { page, per_page } = parsePagination(c);
    setLinkHeader(c, repos.length, page, per_page);
    return c.json({
      total_count: repos.length,
      repositories: pageItems(repos, page, per_page).map((repo) => formatRepo(repo, gh, baseUrl)),
    });
  });

  app.put("/orgs/:org/actions/variables/:name/repositories", async (c) => {
    const org = getOrgByLogin(gh, c.req.param("org")!);
    if (!org) throw notFoundResponse();
    assertOrgVariableAccess(gh, c.get("authUser"), org, "write");
    const variable = findOrgVariable(gh, org.id, c.req.param("name")!);
    if (!variable) throw notFoundResponse();
    requireSelectedVisibility(variable);
    const body = await parseJsonBody(c);
    const selectedIds = parseSelectedRepositoryIds(body.selected_repository_ids);
    assertOrgRepositoryIds(gh, org, selectedIds);
    gh.variables.update(variable.id, { selected_repository_ids: selectedIds });
    return c.body(null, 204);
  });

  app.put("/orgs/:org/actions/variables/:name/repositories/:repository_id", (c) => {
    const org = getOrgByLogin(gh, c.req.param("org")!);
    if (!org) throw notFoundResponse();
    assertOrgVariableAccess(gh, c.get("authUser"), org, "write");
    const variable = findOrgVariable(gh, org.id, c.req.param("name")!);
    if (!variable) throw notFoundResponse();
    requireSelectedVisibility(variable);
    const repositoryId = parseInt(c.req.param("repository_id")!, 10);
    const repo = gh.repos.get(repositoryId);
    if (!repo || repo.owner_type !== "Organization" || repo.owner_id !== org.id) throw notFoundResponse();
    if (!variable.selected_repository_ids.includes(repositoryId)) {
      gh.variables.update(variable.id, {
        selected_repository_ids: [...variable.selected_repository_ids, repositoryId],
      });
    }
    return c.body(null, 204);
  });

  app.delete("/orgs/:org/actions/variables/:name/repositories/:repository_id", (c) => {
    const org = getOrgByLogin(gh, c.req.param("org")!);
    if (!org) throw notFoundResponse();
    assertOrgVariableAccess(gh, c.get("authUser"), org, "write");
    const variable = findOrgVariable(gh, org.id, c.req.param("name")!);
    if (!variable) throw notFoundResponse();
    requireSelectedVisibility(variable);
    const repositoryId = parseInt(c.req.param("repository_id")!, 10);
    const repo = gh.repos.get(repositoryId);
    if (!repo || repo.owner_type !== "Organization" || repo.owner_id !== org.id) throw notFoundResponse();
    gh.variables.update(variable.id, {
      selected_repository_ids: variable.selected_repository_ids.filter((id) => id !== repositoryId),
    });
    return c.body(null, 204);
  });

  app.get("/orgs/:org/actions/variables/:name", (c) => {
    const org = getOrgByLogin(gh, c.req.param("org")!);
    if (!org) throw notFoundResponse();
    assertOrgVariableAccess(gh, c.get("authUser"), org, "read");
    const variable = findOrgVariable(gh, org.id, c.req.param("name")!);
    if (!variable) throw notFoundResponse();
    return c.json(formatOrgVariable(variable, org.login, baseUrl));
  });

  app.patch("/orgs/:org/actions/variables/:name", async (c) => {
    const org = getOrgByLogin(gh, c.req.param("org")!);
    if (!org) throw notFoundResponse();
    assertOrgVariableAccess(gh, c.get("authUser"), org, "write");
    const variable = findOrgVariable(gh, org.id, c.req.param("name")!);
    if (!variable) throw notFoundResponse();
    const body = await parseJsonBody(c);
    const nextName = body.name === undefined ? variable.name : parseVariableName(body.name);
    const nextValue = body.value === undefined ? variable.value : parseVariableValue(body.value);
    if (nextName !== variable.name && findOrgVariable(gh, org.id, nextName)) {
      throw new ApiError(409, "Variable already exists");
    }
    const selection = readOrgVariableSelection(gh, org, body, variable);
    gh.variables.update(variable.id, {
      name: nextName,
      value: nextValue,
      visibility: selection.visibility,
      selected_repository_ids: selection.selectedIds,
    });
    return c.body(null, 204);
  });

  app.delete("/orgs/:org/actions/variables/:name", (c) => {
    const org = getOrgByLogin(gh, c.req.param("org")!);
    if (!org) throw notFoundResponse();
    assertOrgVariableAccess(gh, c.get("authUser"), org, "write");
    const variable = findOrgVariable(gh, org.id, c.req.param("name")!);
    if (!variable) throw notFoundResponse();
    gh.variables.delete(variable.id);
    return c.body(null, 204);
  });
}
