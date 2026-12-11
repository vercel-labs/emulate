import type { AuthUser, RouteContext } from "@emulators/core";
import { ApiError, parseJsonBody, parsePagination, setLinkHeader, unauthorized } from "@emulators/core";
import { assertAuthenticatedUser, canAccessRepo, getActorUser, notFoundResponse } from "../route-helpers.js";
import { getGitHubStore } from "../store.js";
import type { GitHubStore } from "../store.js";
import type { GitHubRepo, GitHubUser } from "../entities.js";
import { formatOrgBrief, formatRepo, formatUser, formatUserFull } from "../helpers.js";

function listReposForUser(gh: GitHubStore, user: GitHubUser, type: "all" | "owner" | "member"): GitHubRepo[] {
  const owned = gh.repos.all().filter((r) => r.owner_id === user.id && r.owner_type === "User");
  const member = gh.collaborators
    .findBy("user_id", user.id)
    .map((c) => gh.repos.get(c.repo_id))
    .filter((r): r is GitHubRepo => Boolean(r))
    .filter((r) => !(r.owner_id === user.id && r.owner_type === "User"));

  if (type === "owner") return owned;
  if (type === "member") return member;

  const map = new Map<number, GitHubRepo>();
  for (const r of owned) map.set(r.id, r);
  for (const r of member) map.set(r.id, r);
  return Array.from(map.values());
}

type Affiliation = "owner" | "collaborator" | "organization_member";

const AFFILIATIONS: readonly Affiliation[] = ["owner", "collaborator", "organization_member"];

const VISIBILITIES = ["all", "public", "private", "internal"] as const;
type Visibility = (typeof VISIBILITIES)[number];

/** The repositories a caller reaches through each affiliation: owned, collaborated on, or owned by an org they belong to. */
function reposForAffiliations(gh: GitHubStore, user: GitHubUser, affiliations: Set<Affiliation>): GitHubRepo[] {
  const out = new Map<number, GitHubRepo>();

  if (affiliations.has("owner")) {
    for (const repo of gh.repos.all()) {
      if (repo.owner_id === user.id && repo.owner_type === "User") out.set(repo.id, repo);
    }
  }

  if (affiliations.has("collaborator")) {
    for (const collaboration of gh.collaborators.findBy("user_id", user.id)) {
      const repo = gh.repos.get(collaboration.repo_id);
      if (!repo) continue;
      // An owner's own repositories are an owner affiliation, not a collaborator one.
      if (repo.owner_id === user.id && repo.owner_type === "User") continue;
      out.set(repo.id, repo);
    }
  }

  if (affiliations.has("organization_member")) {
    const orgIds = new Set<number>();
    for (const membership of gh.teamMembers.findBy("user_id", user.id)) {
      const team = gh.teams.get(membership.team_id);
      if (team) orgIds.add(team.org_id);
    }
    for (const repo of gh.repos.all()) {
      if (repo.owner_type === "Organization" && orgIds.has(repo.owner_id)) out.set(repo.id, repo);
    }
  }

  return Array.from(out.values());
}

function repoVisibility(repo: GitHubRepo): Visibility {
  if (repo.visibility === "internal") return "internal";
  return repo.private ? "private" : "public";
}

/** A classic token needs the repo scope before its user sees any private repository. */
function tokenSeesPrivateRepos(authUser: AuthUser | undefined): boolean {
  if (!authUser) return false;
  if (authUser.installation) return true;
  return authUser.scopes.includes("repo");
}

/** Whether a member reaches a private organization repository through an org-wide, team, or collaborator grant. */
function orgMemberCanReadRepo(gh: GitHubStore, user: GitHubUser, repo: GitHubRepo): boolean {
  if (repo.owner_type !== "Organization") return true;
  const org = gh.orgs.get(repo.owner_id);
  if (!org) return false;
  if (org.default_repository_permission !== "none") return true;
  if (gh.collaborators.findBy("repo_id", repo.id).some((collaborator) => collaborator.user_id === user.id)) {
    return true;
  }

  const memberships = gh.teamMembers.findBy("user_id", user.id).filter((membership) => {
    return gh.teams.get(membership.team_id)?.org_id === org.id;
  });
  const isAdmin = memberships.some((membership) => {
    const team = gh.teams.get(membership.team_id);
    return team?.slug === "members" && membership.role === "maintainer";
  });
  if (isAdmin) return true;

  return memberships.some((membership) => {
    const team = gh.teams.get(membership.team_id);
    if (!team || team.permission === "none") return false;
    return gh.teamRepos.findBy("team_id", team.id).some((link) => link.repo_id === repo.id);
  });
}

function sortRepos(
  repos: GitHubRepo[],
  sort: "created" | "updated" | "pushed" | "full_name",
  direction: "asc" | "desc",
): GitHubRepo[] {
  const mul = direction === "asc" ? 1 : -1;
  const sorted = [...repos];
  sorted.sort((a, b) => {
    if (sort === "full_name") {
      return a.full_name.localeCompare(b.full_name) * mul;
    }
    const field = sort === "created" ? "created_at" : sort === "updated" ? "updated_at" : "pushed_at";
    const av = a[field] ?? "";
    const bv = b[field] ?? "";
    if (av < bv) return -1 * mul;
    if (av > bv) return 1 * mul;
    return 0;
  });
  return sorted;
}

function orgsForUser(gh: GitHubStore, userId: number) {
  const memberships = gh.teamMembers.findBy("user_id", userId);
  const orgIds = new Set<number>();
  for (const m of memberships) {
    const team = gh.teams.get(m.team_id);
    if (team) orgIds.add(team.org_id);
  }
  const orgs = [...orgIds].map((id) => gh.orgs.get(id)).filter((o): o is NonNullable<typeof o> => Boolean(o));
  orgs.sort((a, b) => a.login.localeCompare(b.login));
  return orgs;
}

export function usersRoutes({ app, store, baseUrl }: RouteContext): void {
  const gh = getGitHubStore(store);

  app.get("/user", (c) => {
    const authUser = c.get("authUser");
    if (!authUser) {
      throw unauthorized();
    }
    const user = gh.users.findOneBy("login", authUser.login);
    if (!user) {
      throw notFoundResponse();
    }
    return c.json(formatUserFull(user, baseUrl));
  });

  app.patch("/user", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) {
      throw unauthorized();
    }
    const existing = gh.users.findOneBy("login", authUser.login);
    if (!existing) {
      throw notFoundResponse();
    }

    const body = await parseJsonBody(c);
    const patch: Partial<GitHubUser> = {};

    if ("name" in body) {
      if (body.name === null) patch.name = null;
      else if (typeof body.name === "string") patch.name = body.name;
    }
    if ("email" in body) {
      if (body.email === null) patch.email = null;
      else if (typeof body.email === "string") patch.email = body.email;
    }
    if ("blog" in body && typeof body.blog === "string") {
      patch.blog = body.blog;
    }
    if ("twitter_username" in body) {
      if (body.twitter_username === null) patch.twitter_username = null;
      else if (typeof body.twitter_username === "string") {
        patch.twitter_username = body.twitter_username;
      }
    }
    if ("company" in body) {
      if (body.company === null) patch.company = null;
      else if (typeof body.company === "string") patch.company = body.company;
    }
    if ("location" in body) {
      if (body.location === null) patch.location = null;
      else if (typeof body.location === "string") patch.location = body.location;
    }
    if ("hireable" in body) {
      if (body.hireable === null) patch.hireable = null;
      else if (typeof body.hireable === "boolean") patch.hireable = body.hireable;
    }
    if ("bio" in body) {
      if (body.bio === null) patch.bio = null;
      else if (typeof body.bio === "string") patch.bio = body.bio;
    }

    const updated = gh.users.update(existing.id, patch);
    if (!updated) {
      throw notFoundResponse();
    }
    return c.json(formatUserFull(updated, baseUrl));
  });

  app.get("/user/repos", (c) => {
    const authUser = c.get("authUser");
    const user = assertAuthenticatedUser(gh, authUser);

    // `affiliation` names which relationships to include; GitHub ignores `type` when it is present.
    const affiliationRaw = c.req.query("affiliation");
    let affiliations: Set<Affiliation>;
    if (affiliationRaw !== undefined) {
      const parts = affiliationRaw
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      if (parts.length === 0 || !parts.every((part) => (AFFILIATIONS as readonly string[]).includes(part))) {
        throw new ApiError(422, "Invalid affiliation parameter");
      }
      affiliations = new Set(parts as Affiliation[]);
    } else {
      const typeRaw = (c.req.query("type") ?? "all").toLowerCase();
      if (typeRaw !== "all" && typeRaw !== "owner" && typeRaw !== "member") {
        throw new ApiError(422, "Invalid type parameter");
      }
      // `member` means repositories reached through a collaborator row or organization membership.
      affiliations =
        typeRaw === "owner"
          ? new Set<Affiliation>(["owner"])
          : typeRaw === "member"
            ? new Set<Affiliation>(["collaborator", "organization_member"])
            : new Set<Affiliation>(AFFILIATIONS);
    }

    const visibilityRaw = (c.req.query("visibility") ?? "all").toLowerCase();
    if (!(VISIBILITIES as readonly string[]).includes(visibilityRaw)) {
      throw new ApiError(422, "Invalid visibility parameter");
    }
    const visibility = visibilityRaw as Visibility;

    const sortRaw = (c.req.query("sort") ?? "full_name").toLowerCase();
    if (sortRaw !== "created" && sortRaw !== "updated" && sortRaw !== "pushed" && sortRaw !== "full_name") {
      throw new ApiError(422, "Invalid sort parameter");
    }
    const sort = sortRaw as "created" | "updated" | "pushed" | "full_name";

    const direction =
      (c.req.query("direction")?.toLowerCase() as "asc" | "desc" | undefined) ??
      (sort === "full_name" ? "asc" : "desc");
    if (direction !== "asc" && direction !== "desc") {
      throw new ApiError(422, "Invalid direction parameter");
    }

    const { page, per_page } = parsePagination(c);
    const allRepos = sortRepos(reposForAffiliations(gh, user, affiliations), sort, direction).filter((repo) => {
      if (!canAccessRepo(gh, authUser, repo)) return false;
      if (visibility !== "all" && repoVisibility(repo) !== visibility) return false;
      if (repo.private && !tokenSeesPrivateRepos(authUser)) return false;
      if (repo.private && !orgMemberCanReadRepo(gh, user, repo)) return false;
      return true;
    });
    const total = allRepos.length;
    const start = (page - 1) * per_page;
    const items = allRepos.slice(start, start + per_page).map((r) => formatRepo(r, gh, baseUrl));

    setLinkHeader(c, total, page, per_page);
    return c.json(items);
  });

  app.get("/users", (c) => {
    const since = Math.max(0, parseInt(c.req.query("since") ?? "0", 10) || 0);
    const perPage = Math.min(100, Math.max(1, parseInt(c.req.query("per_page") ?? "30", 10) || 30));

    const ordered = gh.users
      .all()
      .filter((u) => u.id > since)
      .sort((a, b) => a.id - b.id);
    const page = ordered.slice(0, perPage);

    if (page.length === perPage && ordered.length > perPage) {
      const lastId = page[page.length - 1]!.id;
      const nextUrl = new URL(c.req.url);
      nextUrl.searchParams.set("since", String(lastId));
      nextUrl.searchParams.set("per_page", String(perPage));
      c.header("Link", `<${nextUrl.toString()}>; rel="next"`);
    }

    return c.json(page.map((u) => formatUser(u, baseUrl)));
  });

  app.get("/users/:username/repos", (c) => {
    const username = c.req.param("username")!;
    const user = gh.users.findOneBy("login", username);
    if (!user) {
      throw notFoundResponse();
    }

    const typeRaw = (c.req.query("type") ?? "owner").toLowerCase();
    if (typeRaw !== "all" && typeRaw !== "owner" && typeRaw !== "member") {
      throw new ApiError(422, "Invalid type parameter");
    }
    const type = typeRaw as "all" | "owner" | "member";

    const sortRaw = (c.req.query("sort") ?? "full_name").toLowerCase();
    if (sortRaw !== "created" && sortRaw !== "updated" && sortRaw !== "pushed" && sortRaw !== "full_name") {
      throw new ApiError(422, "Invalid sort parameter");
    }
    const sort = sortRaw as "created" | "updated" | "pushed" | "full_name";

    const direction =
      (c.req.query("direction")?.toLowerCase() as "asc" | "desc" | undefined) ??
      (sort === "full_name" ? "asc" : "desc");
    if (direction !== "asc" && direction !== "desc") {
      throw new ApiError(422, "Invalid direction parameter");
    }

    const authUser = c.get("authUser");
    const viewer = authUser ? getActorUser(gh, authUser) : undefined;
    const { page, per_page } = parsePagination(c);
    const allRepos = sortRepos(listReposForUser(gh, user, type), sort, direction).filter((repo) => {
      if (!canAccessRepo(gh, authUser, repo)) return false;
      if (repo.private && !tokenSeesPrivateRepos(authUser)) return false;
      if (repo.private && viewer && !orgMemberCanReadRepo(gh, viewer, repo)) return false;
      return true;
    });
    const total = allRepos.length;
    const start = (page - 1) * per_page;
    const items = allRepos.slice(start, start + per_page).map((r) => formatRepo(r, gh, baseUrl));

    setLinkHeader(c, total, page, per_page);
    return c.json(items);
  });

  app.get("/users/:username/orgs", (c) => {
    const username = c.req.param("username")!;
    const user = gh.users.findOneBy("login", username);
    if (!user) {
      throw notFoundResponse();
    }

    const orgs = orgsForUser(gh, user.id);
    return c.json(orgs.map((o) => formatOrgBrief(o, baseUrl)));
  });

  app.get("/users/:username/followers", (c) => {
    const username = c.req.param("username")!;
    if (!gh.users.findOneBy("login", username)) {
      throw notFoundResponse();
    }

    const { page, per_page } = parsePagination(c);
    setLinkHeader(c, 0, page, per_page);
    return c.json([]);
  });

  app.get("/users/:username/following", (c) => {
    const username = c.req.param("username")!;
    if (!gh.users.findOneBy("login", username)) {
      throw notFoundResponse();
    }

    const { page, per_page } = parsePagination(c);
    setLinkHeader(c, 0, page, per_page);
    return c.json([]);
  });

  app.get("/users/:username/hovercard", (c) => {
    const username = c.req.param("username")!;
    if (!gh.users.findOneBy("login", username)) {
      throw notFoundResponse();
    }

    return c.json({ contexts: [] });
  });

  app.get("/users/:username", (c) => {
    const username = c.req.param("username")!;
    const user = gh.users.findOneBy("login", username);
    if (!user) {
      throw notFoundResponse();
    }
    return c.json(formatUserFull(user, baseUrl));
  });
}
