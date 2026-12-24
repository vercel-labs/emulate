import type {
  ExecutionContext,
  FieldArgumentDefinition,
  FieldDefinition,
  ObjectTypeDefinition,
  Resolver,
  Schema,
  TypeDefinition,
} from "./executor.js";
import {
  chargeResolverWork,
  GraphQLExecutionError,
  remainingResponseBytes,
  responseBudgetExceeded,
} from "./executor.js";
import type { Collection, Entity } from "@emulators/core";
import type { GitHubStore } from "../store.js";
import type {
  GitHubBlob,
  GitHubComment,
  GitHubCommit,
  GitHubIssue,
  GitHubLabel,
  GitHubPullRequest,
  GitHubRef,
  GitHubRepo,
  GitHubTag,
  GitHubTree,
  GitHubUser,
} from "../entities.js";
import { canAccessRepo, canAccessRepoWithPermission } from "../route-helpers.js";
import { blobBytes, findCommitBySha, resolveBranchToCommit } from "../git-helpers.js";
import { generateNodeId } from "../helpers.js";
import {
  blobNode,
  buildConnection,
  commentNode,
  commitNode,
  decodeNodeId,
  findRepo,
  issueNode,
  labelNode,
  organizationNode,
  ownerNode,
  pullRequestCommitNode,
  pullRequestNode,
  refNode,
  releaseNode,
  tagNode,
  userTypedNode,
  repositoryNode,
  reviewNode,
  treeNode,
  userNode,
  type ConnectionArgs,
} from "./nodes.js";
import { mutationFields, mutationTypes } from "./mutations.js";

function field(type: string, resolve?: Resolver, args?: Record<string, FieldArgumentDefinition>): FieldDefinition {
  return { type, ...(resolve ? { resolve } : {}), ...(args ? { args } : {}) };
}

const paginationArgs: Record<string, FieldArgumentDefinition> = {
  first: { type: "Int" },
  after: { type: "String" },
  last: { type: "Int" },
  before: { type: "String" },
};

function connectionArgs(args: Record<string, unknown>): ConnectionArgs {
  return {
    first: typeof args.first === "number" ? args.first : undefined,
    after: typeof args.after === "string" ? args.after : undefined,
    last: typeof args.last === "number" ? args.last : undefined,
    before: typeof args.before === "string" ? args.before : undefined,
  };
}

function asString(value: unknown, fieldName: string): string {
  if (typeof value !== "string") {
    throw new GraphQLExecutionError(`Argument "${fieldName}" must be a string.`, "INVALID_ARGUMENT");
  }
  return value;
}

function asNumber(value: unknown, fieldName: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new GraphQLExecutionError(`Argument "${fieldName}" must be an integer.`, "INVALID_ARGUMENT");
  }
  return value;
}

/** Values the schema accepts for each enum-list filter argument. */
const ISSUE_STATES = new Set(["OPEN", "CLOSED"]);
const PULL_REQUEST_STATES = new Set(["OPEN", "CLOSED", "MERGED"]);
const PULL_REQUEST_REVIEW_STATES = new Set(["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED", "PENDING"]);

/** Maximum number of values one enum-list filter argument accepts. */
export const MAX_ENUM_FILTER_VALUES = 100;

/**
 * Reads a `[SomeEnum!]` filter. The executor leaves an enum literal as a plain string and does not apply list
 * coercion, so a singleton argument arrives unwrapped; accept it the way GraphQL input coercion would and validate
 * every element instead of casting the list. The raw list is capped, and the returned Set holds at most the enum's own
 * values, so duplicate elements cannot lengthen the comparisons a scan performs.
 */
function asEnumFilter(value: unknown, allowed: Set<string>, argument: string, enumName: string): Set<string> {
  const selected = new Set<string>();
  if (value === undefined || value === null) return selected;
  const values = Array.isArray(value) ? value : [value];
  if (values.length > MAX_ENUM_FILTER_VALUES) {
    throw new GraphQLExecutionError(
      `Argument "${argument}" accepts at most ${MAX_ENUM_FILTER_VALUES} values.`,
      "INVALID_ARGUMENT",
    );
  }
  for (const state of values) {
    if (typeof state !== "string" || !allowed.has(state.toUpperCase())) {
      throw new GraphQLExecutionError(
        `Argument "${argument}" must be a list of ${enumName} values.`,
        "INVALID_ARGUMENT",
      );
    }
    selected.add(state.toUpperCase());
  }
  return selected;
}

function sortedByDate<T>(items: T[], getDate: (item: T) => string | null, direction: "ASC" | "DESC"): T[] {
  const factor = direction === "ASC" ? 1 : -1;
  return [...items].sort((left, right) => {
    const a = getDate(left) ?? "";
    const b = getDate(right) ?? "";
    if (a !== b) return a < b ? -factor : factor;
    // GitHub timestamps are second-granular, so equal dates are common and break by id.
    const idA = (left as { id?: number }).id ?? 0;
    const idB = (right as { id?: number }).id ?? 0;
    if (idA === idB) return 0;
    return idA < idB ? -factor : factor;
  });
}

type OrderDirection = "ASC" | "DESC";

/** The order fields `repository.issues` and `repository.pullRequests` accept. */
const ISSUE_ORDER_FIELDS = ["CREATED_AT", "UPDATED_AT", "COMMENTS"] as const;
/** The order fields label connections accept. */
const LABEL_ORDER_FIELDS = ["NAME", "CREATED_AT"] as const;
/** The order fields `repository.releases` accepts. */
const RELEASE_ORDER_FIELDS = ["CREATED_AT", "NAME"] as const;
const ORDER_DIRECTIONS = ["ASC", "DESC"] as const;

/** Reads a connection's `orderBy` input object, if one was provided. */
function orderByObject(args: Record<string, unknown>): Record<string, unknown> | undefined {
  const value = args.orderBy;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new GraphQLExecutionError('Argument "orderBy" must be an input object.', "INVALID_ARGUMENT");
  }
  return value as Record<string, unknown>;
}

/** Reads one enum member of an `orderBy` input, falling back when the member is omitted. */
function orderEnumValue<T extends string>(
  orderBy: Record<string, unknown> | undefined,
  key: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const value = orderBy?.[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new GraphQLExecutionError(
      `Argument "orderBy.${key}" must be one of ${allowed.join(", ")}.`,
      "INVALID_ARGUMENT",
    );
  }
  return value as T;
}

/** Compares two sort keys, ordering numbers numerically and everything else as strings. */
function compareSortKeys(left: string | number, right: string | number): number {
  if (typeof left === "number" && typeof right === "number") return left - right;
  const a = String(left);
  const b = String(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Sorts a copy of `items` by a derived key in `direction`. Equal keys break by the row id, so the order is
 * deterministic even when GitHub's second-granular timestamps collide.
 */
function sortedByKey<T>(items: T[], getKey: (item: T) => string | number, direction: OrderDirection): T[] {
  const factor = direction === "ASC" ? 1 : -1;
  return [...items].sort((left, right) => {
    const byKey = compareSortKeys(getKey(left), getKey(right));
    if (byKey !== 0) return byKey * factor;
    const idA = (left as { id?: number }).id ?? 0;
    const idB = (right as { id?: number }).id ?? 0;
    if (idA === idB) return 0;
    return (idA < idB ? -1 : 1) * factor;
  });
}

/** Orders issues or pull requests by the requested issue order field and direction. */
function sortedByIssueOrder<T extends { created_at: string; updated_at: string; comments: number }>(
  items: T[],
  field: (typeof ISSUE_ORDER_FIELDS)[number],
  direction: OrderDirection,
): T[] {
  const getKey =
    field === "CREATED_AT"
      ? (item: T) => item.created_at
      : field === "UPDATED_AT"
        ? (item: T) => item.updated_at
        : (item: T) => item.comments;
  return sortedByKey(items, getKey, direction);
}

/**
 * Orders labels the way GitHub lists them: by name ascending by default, comparing case-insensitively so `Apple` and
 * `apple` stay together, with `CREATED_AT` available through `orderBy`. Precomputes lowercase keys once and charges
 * resolver work for both label count and name length so repeated or oversized label sorts stay bounded.
 */
function sortedByLabelOrder(
  ctx: ExecutionContext,
  labels: GitHubLabel[],
  field: (typeof LABEL_ORDER_FIELDS)[number],
  direction: OrderDirection,
): GitHubLabel[] {
  let work = labels.length;
  if (field === "NAME") {
    for (const label of labels) {
      work += Math.ceil(label.name.length / 256);
    }
  }
  if (work > 0) chargeResolverWork(ctx, work);
  const factor = direction === "ASC" ? 1 : -1;
  if (field === "NAME") {
    const keyed = labels.map((label) => ({ label, lower: label.name.toLowerCase() }));
    keyed.sort((left, right) => {
      const result =
        left.lower < right.lower
          ? -1
          : left.lower > right.lower
            ? 1
            : left.label.name < right.label.name
              ? -1
              : left.label.name > right.label.name
                ? 1
                : 0;
      if (result !== 0) return result * factor;
      return left.label.id < right.label.id ? -1 : left.label.id > right.label.id ? 1 : 0;
    });
    return keyed.map((entry) => entry.label);
  }
  return [...labels].sort((left, right) => {
    const result = compareSortKeys(left.created_at, right.created_at);
    if (result !== 0) return result * factor;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
}

type CallerContext = { gh: GitHubStore; authUser?: Parameters<typeof canAccessRepo>[1] };

function visibleRepos(ctx: CallerContext, repos: GitHubRepo[]) {
  return repos.filter((repo) => canAccessRepo(ctx.gh, ctx.authUser, repo));
}

/**
 * True when the caller may read a repository resource, applying the same per-resource installation permissions the
 * REST routes use so an installation token cannot read issues, pull requests, or contents it was not granted.
 */
function canReadRepoResource(ctx: CallerContext, repo: GitHubRepo, permissions: string[]): boolean {
  return canAccessRepoWithPermission(ctx.gh, ctx.authUser, repo, permissions, "read");
}

/** True when the caller may read repository contents, which every tree and blob field requires. */
function canReadContents(ctx: CallerContext, repo: GitHubRepo): boolean {
  return canReadRepoResource(ctx, repo, ["contents"]);
}

/**
 * True when the caller may read a pull request's own metadata. Every query entrypoint that hands out a PullRequest node
 * (`repository.pullRequest`, `repository.pullRequests`, and `node(id:)`) requires pull requests read first, and the
 * PullRequest type applies the same check to the node itself. That covers a node a mutation payload returns: a comment
 * on a pull request conversation accepts issues write alone, so `addComment` must not hand back reviews, commits, or
 * other pull request metadata to a credential that cannot read them.
 */
function pullRequestReadable(ctx: CallerContext, parent: Record<string, unknown>): boolean {
  const pr = parent.entity as GitHubPullRequest | undefined;
  const repo = pr ? ctx.gh.repos.get(pr.repo_id) : undefined;
  return Boolean(repo) && canReadRepoResource(ctx, repo!, ["pull_requests"]);
}

/**
 * The repository that stores a Commit node, but only when the caller may read it. A pull request commit is stored in
 * the head repository, which for a cross-repository pull request is a fork that may be private even when the pull
 * request is readable, so the same check that hides `PullRequest.headRepository` also guards the commit's own
 * repository metadata and history.
 */
function readableCommitRepo(ctx: CallerContext, parent: Record<string, unknown>): GitHubRepo | null {
  const repo = parent.repository as GitHubRepo | undefined;
  if (!repo || !canAccessRepo(ctx.gh, ctx.authUser, repo)) return null;
  return repo;
}

/**
 * The stored Ref row for `refName`, created on demand when a repository records a branch without a matching Ref row.
 * A stored row gives the Ref a unique id that `node(id:)` resolves, so two repositories never share one synthetic
 * default branch id, and the row it creates stays in the store instead of being rebuilt on every read.
 */
function persistedBranchRef(gh: GitHubStore, repo: GitHubRepo, branchName: string): GitHubRef | undefined {
  const fullRef = `refs/heads/${branchName}`;
  const stored = gh.refs.findBy("repo_id", repo.id).find((candidate) => candidate.ref === fullRef);
  if (stored) return stored;
  const commit = resolveBranchToCommit(gh, repo, branchName);
  if (!commit) return undefined;
  const inserted = gh.refs.insert({ repo_id: repo.id, ref: fullRef, sha: commit.sha, node_id: "" });
  return gh.refs.update(inserted.id, { node_id: generateNodeId("Ref", inserted.id) });
}

function resolveRefForName(gh: GitHubStore, repo: GitHubRepo, qualifiedName: string) {
  const name = qualifiedName.replace(/^refs\/heads\//, "");
  const candidates = [qualifiedName, `refs/heads/${name}`, name];
  const ref = gh.refs.findBy("repo_id", repo.id).find((candidate) => candidates.includes(candidate.ref));
  if (ref) return ref;
  if (qualifiedName.startsWith("refs/") && !qualifiedName.startsWith("refs/heads/")) return undefined;
  return persistedBranchRef(gh, repo, name);
}

/** A full or abbreviated object OID, the form GitHub accepts wherever a revision names a stored object. */
function objectOidOf(value: string): string | null {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{4,39})$/i.test(value) ? value.toLowerCase() : null;
}

/**
 * Looks up one tree row by exact sha through the composite (repo_id, sha) index, so rows stored in other repositories
 * are never examined or charged.
 */
function treeBySha(ctx: ExecutionContext, repoId: number, sha: string): GitHubTree | undefined {
  const tree = ctx.gh.trees.findOneByFields({ repo_id: repoId, sha });
  if (tree) chargeResolverWork(ctx, 1);
  return tree;
}

/**
 * Looks up one blob row by exact sha through the composite (repo_id, sha) index, so rows stored in other repositories
 * are never examined or charged.
 */
function blobBySha(ctx: ExecutionContext, repoId: number, sha: string): GitHubBlob | undefined {
  const blob = ctx.gh.blobs.findOneByFields({ repo_id: repoId, sha });
  if (blob) chargeResolverWork(ctx, 1);
  return blob;
}

/**
 * Finds the stored tree or blob named by `oid` in this repository. A full OID resolves through the composite
 * (repo_id, sha) index, so neither the lookup nor its charge can touch a row owned by another repository. An
 * abbreviated OID scans this repository's rows in insertion order, and every examined row is charged against the
 * resolver work budget, which bounds how far a prefix scan can run before the standard limit error is raised.
 */
function objectByOid<T extends Entity & { sha: string; repo_id: number }>(
  ctx: ExecutionContext,
  rows: Collection<T>,
  repoId: number,
  oid: string,
): T | undefined {
  if (oid.length === 40) {
    const match = rows.findOneByFields({ repo_id: repoId, sha: oid } as Partial<T>);
    if (match) chargeResolverWork(ctx, 1);
    return match;
  }
  for (const candidate of rows.iterateBy("repo_id", repoId)) {
    chargeResolverWork(ctx, 1);
    if (candidate.repo_id === repoId && candidate.sha.startsWith(oid)) return candidate;
  }
  return undefined;
}

/**
 * Resolves a path below a tree one component at a time instead of flattening the whole tree. Each tree row and each
 * entry examined is charged against the resolver work budget, so work follows the requested path rather than the
 * size of any sibling subtree. A directory names its Tree with or without a trailing slash, so `main:src` and
 * `main:src/` name the tree its contents live in, while a path to a file stays a Blob. A trailing slash never names
 * a file. A flat tree, whose entries can carry several slash-separated components, is followed through the entry
 * that is the longest matching prefix of the remaining path.
 */
function treePathObject(ctx: ExecutionContext, repo: GitHubRepo, treeSha: string, path: string) {
  const trailingSlash = path.endsWith("/");
  const target = trailingSlash ? path.slice(0, -1) : path;
  // A bare slash names the root tree, which the caller resolves before asking for a path below it.
  if (!target) return null;
  const segments = target.split("/");

  let tree = treeBySha(ctx, repo.id, treeSha);
  let index = 0;
  while (tree) {
    const remainder = segments.slice(index).join("/");
    let descendSha: string | undefined;
    let descendIndex = index;
    for (const entry of tree.tree) {
      chargeResolverWork(ctx, 1);
      if (entry.path === remainder) {
        if (entry.type === "tree") {
          const directory = treeBySha(ctx, repo.id, entry.sha);
          return directory ? treeNode(directory, repo) : null;
        }
        if (entry.type !== "blob" || trailingSlash) return null;
        const blob = blobBySha(ctx, repo.id, entry.sha);
        return blob ? blobNode(blob, repo) : null;
      }
      if (entry.type === "tree" && remainder.startsWith(`${entry.path}/`)) {
        const nextIndex = index + entry.path.split("/").length;
        if (nextIndex > descendIndex) {
          descendSha = entry.sha;
          descendIndex = nextIndex;
        }
      }
    }
    if (!descendSha) return null;
    tree = treeBySha(ctx, repo.id, descendSha);
    index = descendIndex;
  }
  return null;
}

function peelShaToCommit(ctx: ExecutionContext, repoId: number, sha: string): GitHubCommit | undefined {
  let current = sha;
  const seen = new Set<string>();
  while (!seen.has(current)) {
    seen.add(current);
    const commit = commitBySha(ctx, repoId, current);
    if (commit) return commit;
    let nextSha: string | undefined;
    for (const tag of ctx.gh.tags.iterateBy("repo_id", repoId)) {
      chargeResolverWork(ctx, 1);
      if (tag.sha === current) {
        nextSha = tag.object_sha;
        break;
      }
    }
    if (!nextSha) return undefined;
    current = nextSha;
  }
  return undefined;
}

function resolveNamedRefToCommit(ctx: ExecutionContext, repo: GitHubRepo, refParam?: string): GitHubCommit | undefined {
  const ref = !refParam || refParam === "HEAD" ? repo.default_branch : refParam;
  const branchName = ref.startsWith("refs/heads/")
    ? ref.slice("refs/heads/".length)
    : ref.startsWith("heads/")
      ? ref.slice("heads/".length)
      : ref;
  if (!ref.startsWith("tags/") && !ref.startsWith("refs/tags/")) {
    let refSha: string | undefined;
    for (const r of ctx.gh.refs.iterateBy("repo_id", repo.id)) {
      chargeResolverWork(ctx, 1);
      if (r.ref === `refs/heads/${branchName}`) {
        refSha = r.sha;
        break;
      }
    }
    if (refSha) return peelShaToCommit(ctx, repo.id, refSha);
    for (const b of ctx.gh.branches.iterateBy("repo_id", repo.id)) {
      chargeResolverWork(ctx, 1);
      if (b.name === branchName) return peelShaToCommit(ctx, repo.id, b.sha);
    }
  }
  const candidates = ref.startsWith("refs/")
    ? [ref]
    : ref.startsWith("heads/") || ref.startsWith("tags/")
      ? [`refs/${ref}`]
      : [`refs/heads/${ref}`, `refs/tags/${ref}`];
  for (const candidate of candidates) {
    for (const r of ctx.gh.refs.iterateBy("repo_id", repo.id)) {
      chargeResolverWork(ctx, 1);
      if (r.ref === candidate) return peelShaToCommit(ctx, repo.id, r.sha);
    }
  }
  return undefined;
}

/**
 * Resolves a rev-parse expression the way GitHub's GitObject expressions work. A branch, tag, HEAD, or commit OID
 * names a Commit, a tree OID names a Tree, a blob OID names a Blob, and `<revision>:<path>` names the object at that
 * path. The revision part accepts any object OID, so the tree SHA that `GET /git/trees/{sha}` returns resolves here.
 */
function resolveObjectExpression(ctx: ExecutionContext, repo: GitHubRepo, expression: string) {
  const separator = expression.indexOf(":");
  const refPart = separator === -1 ? expression : expression.slice(0, separator);
  const path = separator === -1 ? "" : expression.slice(separator + 1);

  const oid = objectOidOf(refPart);
  const commit =
    resolveNamedRefToCommit(ctx, repo, refPart || undefined) ??
    (oid ? objectByOid(ctx, ctx.gh.commits, repo.id, oid) : undefined);
  if (commit) {
    if (separator === -1) return commitNode(commit, repo);
    // `main:` names the commit's root tree, the way `git rev-parse main:` does, not the commit itself.
    if (!path) {
      const root = treeBySha(ctx, repo.id, commit.tree_sha);
      return root ? treeNode(root, repo) : null;
    }
    return treePathObject(ctx, repo, commit.tree_sha, path);
  }

  // The revision may also be a tree or blob OID rather than a commit, which git resolves to that object. A path
  // below a tree OID reads through that tree, and a blob OID only names the blob itself.
  if (!oid) return null;
  const tree = objectByOid(ctx, ctx.gh.trees, repo.id, oid);
  if (tree) return separator === -1 || !path ? treeNode(tree, repo) : treePathObject(ctx, repo, tree.sha, path);
  if (separator !== -1) return null;
  const blob = objectByOid(ctx, ctx.gh.blobs, repo.id, oid);
  return blob ? blobNode(blob, repo) : null;
}

/** The annotated tag object stored under `sha`, scanning the repository's tags with charged resolver work. */
function tagBySha(ctx: ExecutionContext, repoId: number, sha: string): GitHubTag | undefined {
  for (const tag of ctx.gh.tags.iterateBy("repo_id", repoId)) {
    chargeResolverWork(ctx, 1);
    if (tag.sha === sha) return tag;
  }
  return undefined;
}

/** The Git object stored under a full `sha`: a Commit, an annotated Tag, a Tree, or a Blob. */
function gitObjectBySha(ctx: ExecutionContext, repo: GitHubRepo, sha: string): Record<string, unknown> | null {
  const commit = commitBySha(ctx, repo.id, sha);
  if (commit) return commitNode(commit, repo);
  const tag = tagBySha(ctx, repo.id, sha);
  if (tag) return tagNode(tag, repo);
  const tree = treeBySha(ctx, repo.id, sha);
  if (tree) return treeNode(tree, repo);
  const blob = blobBySha(ctx, repo.id, sha);
  return blob ? blobNode(blob, repo) : null;
}

function gitActor(name: string, email: string, date: string) {
  return { __typename: "GitActor", name, email, date };
}

function repoUrl(ctx: { baseUrl: string }, repo: GitHubRepo): string {
  return `${ctx.baseUrl}/${repo.full_name}`;
}

function repoApiUrl(ctx: { baseUrl: string }, repo: GitHubRepo): string {
  return `${ctx.baseUrl}/repos/${repo.full_name}`;
}

function authorNode(gh: GitHubStore, userId: number) {
  const user = gh.users.get(userId);
  return user ? userNode(user) : null;
}

/**
 * A cursor over the pull requests whose head is stored in one repository. `iterator` walks the shared index one row at
 * a time, `readable` remembers the rows already known to be readable in discovery order, and `done` marks the end of
 * the index, so a later lookup replays the discovered rows and then resumes the index where the earlier lookup stopped.
 */
type ReadablePullRequestCursor = {
  iterator: IterableIterator<GitHubPullRequest>;
  readable: GitHubPullRequest[];
  done: boolean;
};

/**
 * One user together with its position in the user table scan order. Commit identity resolution returns the first
 * matching row in that order, so an index entry keeps the earliest match for a key.
 */
type CommitUserEntry = { user: GitHubUser; order: number };

/** A node in the reversed login trie used to match `<id>+<login>@users.noreply.github.com` addresses. */
type CommitUserLoginNode = {
  children: Map<string, CommitUserLoginNode>;
  first: CommitUserEntry | null;
};

/**
 * A request-scoped index over the user table for commit identity lookups. `byEmail` maps every lowercased address a
 * user matches directly to the earliest matching row, and `noreplyLogins` is a reversed trie over `+<login>` so a
 * noreply address is matched from its tail without a regular expression or a scan of the user table.
 */
type CommitUserIndex = {
  byEmail: Map<string, CommitUserEntry>;
  noreplyLogins: CommitUserLoginNode;
};

/**
 * Request-scoped caches for node identity, pull request commit graphs, and filtered child connections. Repeating an
 * id, reusing a pull request's commit list, walking history a second pull request already walked, or repeating a
 * connection filter costs no extra resolver work.
 */
type NodeLookupCache = {
  nodes: Map<string, Record<string, unknown> | null>;
  /** Raw node ids already decoded, including the ones that resolve to nothing, so a repeated id costs nothing again. */
  rawNodeIds: Map<string, Record<string, unknown> | null>;
  commits: Map<string, GitHubCommit | undefined>;
  reachableCommits: Map<string, Set<string>>;
  commitIdsByPullRequest: Map<number, Set<number>>;
  pullRequestByCommit: Map<number, GitHubPullRequest | null>;
  readablePullRequestsByHeadRepo: Map<number, ReadablePullRequestCursor>;
  readablePullRequestRepos: Map<number, boolean>;
  pullRequestCommitNodes: Map<number, Array<Record<string, unknown>>>;
  filteredLists: Map<string, Array<Record<string, unknown>>>;
  lookups: Map<string, unknown>;
  commitUserIndexes: Map<number, CommitUserIndex>;
  commitUserEmails: Map<number, Map<string, GitHubUser | null>>;
};

const nodeLookupCaches = new WeakMap<ExecutionContext, NodeLookupCache>();

function nodeLookups(ctx: ExecutionContext): NodeLookupCache {
  const existing = nodeLookupCaches.get(ctx);
  if (existing) return existing;
  const created: NodeLookupCache = {
    nodes: new Map(),
    rawNodeIds: new Map(),
    commits: new Map(),
    reachableCommits: new Map(),
    commitIdsByPullRequest: new Map(),
    pullRequestByCommit: new Map(),
    readablePullRequestsByHeadRepo: new Map(),
    readablePullRequestRepos: new Map(),
    pullRequestCommitNodes: new Map(),
    filteredLists: new Map(),
    lookups: new Map(),
    commitUserIndexes: new Map(),
    commitUserEmails: new Map(),
  };
  nodeLookupCaches.set(ctx, created);
  return created;
}

/** The cache scope for the current root mutation field, matching the filtered connection caches. */
function lookupStep(ctx: ExecutionContext): number {
  return ctx.mutationStep ?? 0;
}

/** Records the earliest row seen for one lowercased key. The caller walks the user table in order. */
function recordCommitUser(map: Map<string, CommitUserEntry>, key: string, entry: CommitUserEntry): void {
  if (!map.has(key)) map.set(key, entry);
}

/**
 * Builds the commit identity index once for the current mutation step. Every lowercased email and login form the REST
 * commit formatter matches is registered, plus each login in the reversed noreply trie, so later lookups touch only
 * the index. The user table scan is charged once against the request's resolver work.
 */
function commitUserIndex(ctx: ExecutionContext): CommitUserIndex {
  const cache = nodeLookups(ctx);
  const step = lookupStep(ctx);
  const existing = cache.commitUserIndexes.get(step);
  if (existing) return existing;

  const users = ctx.gh.users.all();
  chargeResolverWork(ctx, users.length);
  const index: CommitUserIndex = { byEmail: new Map(), noreplyLogins: { children: new Map(), first: null } };
  users.forEach((user, order) => {
    const entry: CommitUserEntry = { user, order };
    const storedEmail = user.email;
    if (storedEmail !== null && storedEmail !== undefined) {
      recordCommitUser(index.byEmail, storedEmail.toLowerCase(), entry);
    }
    const login = user.login.toLowerCase();
    recordCommitUser(index.byEmail, `${login}@localhost`, entry);
    recordCommitUser(index.byEmail, `${login}@users.noreply.github.com`, entry);

    let node = index.noreplyLogins;
    const suffix = `+${login}`;
    for (let position = suffix.length - 1; position >= 0; position -= 1) {
      const character = suffix[position]!;
      let next = node.children.get(character);
      if (!next) {
        next = { children: new Map(), first: null };
        node.children.set(character, next);
      }
      node = next;
    }
    if (!node.first) node.first = entry;
  });

  cache.commitUserIndexes.set(step, index);
  return index;
}

/**
 * The user a commit email belongs to, with the same match rules and scan order as `resolveCommitUser`. The address is
 * lowercased once per distinct email in the current mutation step, then matched against the shared index, so hundreds
 * of aliased commit actors reuse one index and one result per email.
 */
function commitUserForEmail(ctx: ExecutionContext, email: string): GitHubUser | null {
  const cache = nodeLookups(ctx);
  const step = lookupStep(ctx);
  let resolved = cache.commitUserEmails.get(step);
  if (!resolved) {
    resolved = new Map();
    cache.commitUserEmails.set(step, resolved);
  }
  const cached = resolved.get(email);
  if (cached !== undefined) return cached;

  const index = commitUserIndex(ctx);
  const normalized = email.toLowerCase();
  let best = index.byEmail.get(normalized);

  // Walk the tail of a noreply address through the reversed `+<login>` trie. This is linear in the address length and
  // avoids a regular expression over attacker controlled input.
  const noreplyDomain = "@users.noreply.github.com";
  if (normalized.endsWith(noreplyDomain)) {
    const head = normalized.slice(0, normalized.length - noreplyDomain.length);
    let node: CommitUserLoginNode | undefined = index.noreplyLogins;
    for (let position = head.length - 1; position >= 0 && node; position -= 1) {
      node = node.children.get(head[position]!);
      if (node?.first && (!best || node.first.order < best.order)) best = node.first;
    }
  }

  const user = best?.user ?? null;
  resolved.set(email, user);
  return user;
}

/** A request cache key for one filtered child connection, short because the filter holds at most an enum's values. */
function filteredNodesKey(collection: string, parentId: number, filter: ReadonlySet<string>): string {
  const values = filter.size === 0 ? "*" : [...filter].sort().join(",");
  return `${collection}:${parentId}:${values}`;
}

/**
 * The nodes of one filtered child connection, cached for the rest of the request under the parent, the collection,
 * and the normalized filter, so every alias that repeats the filter reuses the finished list instead of scanning and
 * sorting again. The first lookup runs `build`, which charges the store scan against the request's resolver work.
 */
function filteredNodes(
  ctx: ExecutionContext,
  key: string,
  build: () => Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const cache = nodeLookups(ctx);
  const scopedKey = `${ctx.mutationStep ?? 0}:${key}`;
  const existing = cache.filteredLists.get(scopedKey);
  if (existing) return existing;
  const nodes = build();
  cache.filteredLists.set(scopedKey, nodes);
  return nodes;
}

/**
 * One request value cached under the current mutation step. Repeated aliases reuse the first result, while a later
 * serial mutation builds a fresh value. The first call runs `build`, which charges the store scan it performs.
 */
function cachedLookup<T>(ctx: ExecutionContext, key: string, build: () => T): T {
  const cache = nodeLookups(ctx);
  const scopedKey = `${lookupStep(ctx)}:${key}`;
  if (cache.lookups.has(scopedKey)) return cache.lookups.get(scopedKey) as T;
  const value = build();
  cache.lookups.set(scopedKey, value);
  return value;
}

/**
 * Looks up one commit by sha inside a repository through the composite (repo_id, sha) index, so a walk touches only
 * the commits it visits and can never scan or charge rows stored in another repository. Results are cached for the
 * rest of the request.
 */
function commitBySha(ctx: ExecutionContext, repoId: number, sha: string): GitHubCommit | undefined {
  const cache = nodeLookups(ctx);
  const key = `${ctx.mutationStep ?? 0}:${repoId}:${sha}`;
  if (cache.commits.has(key)) return cache.commits.get(key);
  const commit = ctx.gh.commits.findOneByFields({ repo_id: repoId, sha });
  if (commit) chargeResolverWork(ctx, 1);
  cache.commits.set(key, commit);
  return commit;
}

/**
 * Every commit reachable from `sha` through any parent, including `sha` itself. Reachability follows the full commit
 * graph, so a commit that is only reachable through a secondary parent still counts, and shared history is included
 * rather than stopping at the first commit that matches a boundary. Each visited commit is charged against the
 * request's resolver work budget, and the result is reused within the request.
 */
function reachableCommits(ctx: ExecutionContext, repoId: number, sha: string): Set<string> {
  const cache = nodeLookups(ctx);
  const key = `${repoId}:${sha}`;
  const existing = cache.reachableCommits.get(key);
  if (existing) return existing;

  const reachable = new Set<string>();
  const pending = [sha];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (reachable.has(current)) continue;
    // Charge the graph visit before the bounded commit lookup, so rows outside the reachable history are never touched.
    chargeResolverWork(ctx, 1);
    const commit = commitBySha(ctx, repoId, current);
    if (!commit) continue;
    reachable.add(current);
    for (const parent of commit.parent_shas) {
      if (!reachable.has(parent)) pending.push(parent);
    }
  }
  cache.reachableCommits.set(key, reachable);
  return reachable;
}

/**
 * The commits a pull request adds: everything reachable from its head commit minus everything reachable from its base
 * commit. Each side is walked in the repository that stores it, since a fork pull request joins two histories. The
 * emulator seeds every fork with its own synthetic root commit, so that root has no counterpart in the base
 * repository and stays part of the difference.
 */
function pullRequestCommitIds(ctx: ExecutionContext, pr: GitHubPullRequest): Set<number> {
  const cache = nodeLookups(ctx);
  const existing = cache.commitIdsByPullRequest.get(pr.id);
  if (existing) return existing;

  const head = reachableCommits(ctx, pr.head_repo_id, pr.head_sha);
  const base = reachableCommits(ctx, pr.base_repo_id, pr.base_sha);
  const ids = new Set<number>();
  // Charge one unit per head commit compared, so distinct pull requests that share cached reachability still meter the
  // set difference they perform before the result is materialized.
  for (const sha of head) {
    chargeResolverWork(ctx, 1);
    if (base.has(sha)) continue;
    const commit = commitBySha(ctx, pr.head_repo_id, sha);
    if (commit) ids.add(commit.id);
  }
  cache.commitIdsByPullRequest.set(pr.id, ids);
  return ids;
}

function reviewDecisionOf(ctx: ExecutionContext, pr: GitHubPullRequest): "APPROVED" | "CHANGES_REQUESTED" | null {
  return cachedLookup(ctx, `reviewDecision:${pr.id}`, () => {
    const scoped = ctx.gh.reviews.findBy("repo_id", pr.repo_id);
    chargeResolverWork(ctx, scoped.length);
    const latest = new Map<number, string>();
    for (const review of scoped.filter((r) => r.pull_number === pr.number)) {
      if (review.state === "COMMENTED" || review.state === "PENDING") continue;
      latest.set(review.user_id, review.state);
    }
    const states = [...latest.values()];
    if (states.includes("CHANGES_REQUESTED")) return "CHANGES_REQUESTED";
    if (states.includes("APPROVED")) return "APPROVED";
    return null;
  });
}

function issueLabels(gh: GitHubStore, issue: GitHubIssue): GitHubLabel[] {
  return issue.label_ids
    .map((id) => gh.labels.get(id))
    .filter((label): label is NonNullable<typeof label> => Boolean(label));
}

function issueComments(ctx: ExecutionContext, repo: GitHubRepo, issueNumber: number): GitHubComment[] {
  return cachedLookup(ctx, `issueComments:${repo.id}:${issueNumber}`, () => {
    const scoped = ctx.gh.comments.findBy("repo_id", repo.id);
    chargeResolverWork(ctx, scoped.length);
    return scoped
      .filter(
        (comment) =>
          comment.comment_type === "issue" && comment.issue_number === issueNumber && comment.pull_number === null,
      )
      .sort((left, right) => left.id - right.id);
  });
}

function pullRequestComments(ctx: ExecutionContext, pr: GitHubPullRequest): GitHubComment[] {
  return cachedLookup(ctx, `pullRequestComments:${pr.id}`, () => {
    const scoped = ctx.gh.comments.findBy("repo_id", pr.repo_id);
    chargeResolverWork(ctx, scoped.length);
    return scoped
      .filter(
        (comment) =>
          comment.comment_type === "issue" &&
          (comment.pull_number === pr.number || (comment.issue_number === pr.number && comment.pull_number === null)),
      )
      .sort((left, right) => left.id - right.id);
  });
}

function pullRequestCommitNodes(ctx: ExecutionContext, pr: GitHubPullRequest): Array<Record<string, unknown>> {
  const cache = nodeLookups(ctx);
  const existing = cache.pullRequestCommitNodes.get(pr.id);
  if (existing) return existing;

  const headRepo = ctx.gh.repos.get(pr.head_repo_id);
  if (!headRepo) {
    cache.pullRequestCommitNodes.set(pr.id, []);
    return [];
  }

  const ids = pullRequestCommitIds(ctx, pr);
  // Charge the ordering and materialization step before it runs, and cache the finished nodes so a repeated
  // connection alias reuses them instead of rebuilding and sorting the list outside the request budget. Commits in a
  // fork pull request are stored in the head repository, so they keep that repository as their storage location.
  chargeResolverWork(ctx, ids.size);
  const nodes = [...ids]
    .map((id) => ctx.gh.commits.get(id))
    .filter((commit): commit is GitHubCommit => Boolean(commit))
    .sort((left, right) => left.id - right.id)
    .map((commit) => pullRequestCommitNode(commit, headRepo));
  cache.pullRequestCommitNodes.set(pr.id, nodes);
  return nodes;
}

/**
 * Whether the caller may read pull requests in `repo`, decided once per request. Candidate rows in several
 * head-repository buckets can point at the same pull request repository, so the permission check is shared.
 */
function canReadPullRequests(ctx: ExecutionContext, repo: GitHubRepo): boolean {
  const cache = nodeLookups(ctx);
  const cached = cache.readablePullRequestRepos.get(repo.id);
  if (cached !== undefined) return cached;
  const readable = canReadRepoResource(ctx, repo, ["pull_requests"]);
  cache.readablePullRequestRepos.set(repo.id, readable);
  return readable;
}

/**
 * The pull requests whose head is stored in `headRepoId` and that the caller may read, discovered lazily and shared
 * across every lookup in the request. Candidate rows share a head-repository index, but membership is authorized
 * against each pull request's own repository, so the index can mix readable and unreadable rows in any order. Each row
 * is pulled from the index only when a consumer asks for it, unreadable rows are skipped without charging work while
 * staying readable from the cached repo map, and every readable row is remembered as it is yielded. A consumer that
 * matches an early row, or that runs out of budget, stops before the rest of the index is touched, and a later lookup
 * replays the rows already found before it resumes the index after the last row the earlier lookup pulled.
 */
function* iterateReadablePullRequestsForHeadRepo(
  ctx: ExecutionContext,
  headRepoId: number,
): IterableIterator<GitHubPullRequest> {
  const cache = nodeLookups(ctx);
  let cursor = cache.readablePullRequestsByHeadRepo.get(headRepoId);
  if (!cursor) {
    cursor = { iterator: ctx.gh.pullRequests.iterateBy("head_repo_id", headRepoId), readable: [], done: false };
    cache.readablePullRequestsByHeadRepo.set(headRepoId, cursor);
  }

  // Replay what an earlier lookup in this head repository already proved readable. The count is read once so rows
  // another consumer appends while this generator is suspended are left for it to pull, not yielded twice.
  const replayed = cursor.readable.length;
  for (let index = 0; index < replayed; index += 1) yield cursor.readable[index]!;

  while (!cursor.done) {
    const next = cursor.iterator.next();
    if (next.done) {
      cursor.done = true;
      return;
    }
    const pr = next.value;
    const prRepo = ctx.gh.repos.get(pr.repo_id);
    if (!prRepo || !canReadPullRequests(ctx, prRepo)) continue;
    cursor.readable.push(pr);
    yield pr;
  }
}

/**
 * The pull request whose commit list includes `commit`, or null. Membership is authorized against the pull request's
 * own repository, which is the same policy the pull request connection applies, so a commit id resolves for exactly
 * the callers who can read the pull request that lists it. The head repository only supplies the stored commit.
 * Candidates the caller cannot read are never charged, so an id whose candidate pull requests are all unreadable
 * answers null without a budget error that only such an id could reach. Readable candidates are charged one by one
 * against the request-wide work bound as the shared cursor yields them, so a match stops the walk immediately and the
 * rows it skipped are not visited again by a later lookup in the same head repository.
 */
function pullRequestForCommit(ctx: ExecutionContext, commit: GitHubCommit): GitHubPullRequest | null {
  const cache = nodeLookups(ctx);
  if (cache.pullRequestByCommit.has(commit.id)) return cache.pullRequestByCommit.get(commit.id)!;

  let member: GitHubPullRequest | null = null;
  for (const pr of iterateReadablePullRequestsForHeadRepo(ctx, commit.repo_id)) {
    chargeResolverWork(ctx, 1);
    if (!pullRequestCommitIds(ctx, pr).has(commit.id)) continue;
    member = pr;
    break;
  }
  cache.pullRequestByCommit.set(commit.id, member);
  return member;
}

/**
 * The issue a comment hangs off, resolved through the composite `(repo_id, number)` index in constant time. The lookup
 * touches one keyed bucket, scans no other row of the repository, keeps no per-request map, and charges no resolver
 * work, so an id for a pull request comment never spends budget before `pull_requests` permission is verified.
 */
function parentIssueOfComment(ctx: ExecutionContext, comment: GitHubComment) {
  if (comment.issue_number === null) return null;
  return ctx.gh.issues.findOneByFields({ repo_id: comment.repo_id, number: comment.issue_number }) ?? null;
}

function nodeById(ctx: ExecutionContext, id: string) {
  const cache = nodeLookups(ctx);
  // A raw id that was already decoded is answered from the cache, whether it resolved to a node or to nothing, so a
  // repeated id is neither decoded nor charged again.
  if (cache.rawNodeIds.has(id)) return cache.rawNodeIds.get(id) ?? null;

  // The id is charged before it is decoded: decoding allocates, so every distinct id pays for itself even when it turns
  // out to be malformed or names nothing.
  chargeResolverWork(ctx, 1);
  const decoded = decodeNodeId(id);
  if (!decoded) {
    cache.rawNodeIds.set(id, null);
    return null;
  }

  const { type, numericId } = decoded;
  const key = `${type}:${numericId}`;
  const known = cache.nodes.get(key);
  if (known !== undefined) {
    cache.rawNodeIds.set(id, known);
    return known;
  }

  const node = resolveNodeById(ctx, type, numericId);
  cache.nodes.set(key, node);
  cache.rawNodeIds.set(id, node);
  return node;
}

function resolveNodeById(ctx: ExecutionContext, type: string, numericId: number) {
  const gh = ctx.gh;
  const authUser = ctx.authUser;

  const repoOf = (repoId: number, permissions: string[]) => {
    const repo = gh.repos.get(repoId);
    if (!repo || !canAccessRepoWithPermission(gh, authUser, repo, permissions, "read")) return null;
    return repo;
  };

  switch (type) {
    case "User": {
      const user = gh.users.get(numericId);
      return user && user.type !== "Organization" ? userNode(user) : null;
    }
    case "Bot": {
      const user = gh.users.get(numericId);
      return user && user.type === "Bot" ? userNode(user) : null;
    }
    case "Organization": {
      const org = gh.orgs.get(numericId);
      return org ? organizationNode(org) : null;
    }
    case "Repository": {
      const repo = gh.repos.get(numericId);
      return repo && canAccessRepo(gh, authUser, repo) ? repositoryNode(repo) : null;
    }
    case "Issue": {
      const issue = gh.issues.get(numericId);
      if (issue?.is_pull_request) return null;
      const repo = issue ? repoOf(issue.repo_id, ["issues"]) : null;
      return issue && repo ? issueNode(issue, repo) : null;
    }
    case "PullRequest": {
      const pr = gh.pullRequests.get(numericId);
      const repo = pr ? repoOf(pr.repo_id, ["pull_requests"]) : null;
      return pr && repo ? pullRequestNode(pr, repo) : null;
    }
    case "Label": {
      const label = gh.labels.get(numericId);
      return label && repoOf(label.repo_id, ["issues", "pull_requests"]) ? labelNode(label) : null;
    }
    case "Release": {
      const release = gh.releases.get(numericId);
      return release && repoOf(release.repo_id, ["contents"]) ? releaseNode(release) : null;
    }
    case "IssueComment": {
      // Commit comments and pull request review comments share the comment store under their own node types and their
      // own permissions, so an IssueComment id may only resolve a comment whose parent is an issue or a pull request.
      const comment = gh.comments.get(numericId);
      if (!comment || comment.comment_type !== "issue") return null;
      // The parent lookup is one keyed read, so it charges no work before the permission that decides the result.
      const parent = parentIssueOfComment(ctx, comment);
      if (!parent) return null;
      // A pull request conversation needs `pull_requests`, not `issues`, even though it is stored as an issue comment.
      const permissions = comment.pull_number !== null || parent.is_pull_request ? ["pull_requests"] : ["issues"];
      const repo = repoOf(comment.repo_id, permissions);
      return repo ? commentNode(comment) : null;
    }
    case "PullRequestReview": {
      const review = gh.reviews.get(numericId);
      return review && repoOf(review.repo_id, ["pull_requests"]) ? reviewNode(review) : null;
    }
    case "PullRequestCommit": {
      // A pull request commit is stored in the head repository but belongs to the pull request, so the pull request's
      // own repository decides whether the commit id resolves. A commit that only exists on an unrelated branch, or
      // that belongs to a pull request the caller cannot read, stays unresolved.
      const commit = gh.commits.get(numericId);
      const member = commit ? pullRequestForCommit(ctx, commit) : null;
      const headRepo = commit && member ? gh.repos.get(commit.repo_id) : null;
      return commit && headRepo ? pullRequestCommitNode(commit, headRepo) : null;
    }
    case "Commit": {
      const commit = gh.commits.get(numericId);
      const repo = commit ? repoOf(commit.repo_id, ["contents"]) : null;
      return commit && repo ? commitNode(commit, repo) : null;
    }
    case "Blob": {
      const blob = gh.blobs.get(numericId);
      const repo = blob ? repoOf(blob.repo_id, ["contents"]) : null;
      return blob && repo ? blobNode(blob, repo) : null;
    }
    case "Tree": {
      const tree = gh.trees.get(numericId);
      const repo = tree ? repoOf(tree.repo_id, ["contents"]) : null;
      return tree && repo ? treeNode(tree, repo) : null;
    }
    case "Tag": {
      const tag = gh.tags.get(numericId);
      const repo = tag ? repoOf(tag.repo_id, ["contents"]) : null;
      return tag && repo ? tagNode(tag, repo) : null;
    }
    case "Ref": {
      const ref = gh.refs.get(numericId);
      const repo = ref ? repoOf(ref.repo_id, ["contents"]) : null;
      return ref && repo ? refNode(ref, repo) : null;
    }
    default:
      return null;
  }
}

const nodeInterfaceFields: Record<string, FieldDefinition> = {
  id: field("ID!"),
};

const actorFields: Record<string, FieldDefinition> = {
  ...nodeInterfaceFields,
  login: field("String!"),
  avatarUrl: field("URI!", (parent, _args, ctx) => `${ctx.baseUrl}/avatars/u/${parent.login as string}`),
  url: field("URI!", (parent, _args, ctx) => `${ctx.baseUrl}/${parent.login as string}`),
};

/**
 * The repository path for a Git object, but only when the caller may read the repository that stores it. A pull
 * request commit can live in a private fork the caller cannot read, so the path never carries that repository's name,
 * matching `Commit.repository` and `Commit.url`.
 */
function gitObjectPathOf(ctx: ExecutionContext, parent: Record<string, unknown>): string | null {
  const repo = readableCommitRepo(ctx, parent);
  if (!repo) return null;
  const sha = (parent.entity as { sha: string }).sha;
  const typename = parent.__typename as string | undefined;
  const kind = typename === "Blob" ? "blob" : typename === "Tree" ? "tree" : typename === "Tag" ? "tag" : "commit";
  return `/${repo.full_name}/${kind}/${sha}`;
}

const gitObjectFields: Record<string, FieldDefinition> = {
  ...nodeInterfaceFields,
  oid: field("GitObjectID!"),
  abbreviatedOid: field("String!"),
  // These fields carry the storage repository of a Git object, which a pull request commit may keep in a private fork
  // the caller cannot read. They are nullable so a redacted value stays a null in the response instead of a non-null
  // violation, while a readable repository still resolves every field.
  commitResourcePath: field("URI", (parent, _args, ctx) => gitObjectPathOf(ctx, parent)),
  commitUrl: field("URI", (parent, _args, ctx) => {
    const path = gitObjectPathOf(ctx, parent);
    return path === null ? null : `${ctx.baseUrl}${path}`;
  }),
  repository: field("Repository", (parent, _args, ctx) => {
    const repo = readableCommitRepo(ctx, parent);
    return repo ? repositoryNode(repo) : null;
  }),
};

const types: Record<string, TypeDefinition> = {
  Query: { kind: "object", fields: {} },
  Mutation: { kind: "object", fields: {} },

  User: {
    kind: "object",
    implements: ["Node", "Actor", "RepositoryOwner"],
    fields: {
      ...actorFields,
      databaseId: field("Int", (parent) => (parent.entity as GitHubUser).id),
      name: field("String"),
      // GitHub answers an empty string for a user without a public email, which keeps the non-null contract.
      email: field("String!", (parent) => {
        const email = (parent.entity as GitHubUser).email;
        return typeof email === "string" ? email : "";
      }),
      bio: field("String"),
      company: field("String"),
      location: field("String"),
      websiteUrl: field("URI", (parent) => {
        const blog = (parent.entity as GitHubUser).blog;
        return blog.length > 0 ? blog : null;
      }),
      isSiteAdmin: field("Boolean!", (parent) => (parent.entity as GitHubUser).site_admin),
      createdAt: field("DateTime!", (parent) => (parent.entity as GitHubUser).created_at),
      updatedAt: field("DateTime!", (parent) => (parent.entity as GitHubUser).updated_at),
      repositories: field(
        "RepositoryConnection!",
        (parent, args, ctx) => {
          const user = parent.entity as GitHubUser;
          const repos = cachedLookup(ctx, `userRepositories:${user.id}`, () => {
            const visible = visibleRepos(
              ctx,
              ctx.gh.repos.findBy("owner_id", user.id).filter((repo) => repo.owner_type === "User"),
            );
            chargeResolverWork(ctx, visible.length);
            return visible;
          });
          return buildConnection(
            "RepositoryConnection",
            "RepositoryEdge",
            repos.map((repo) => repositoryNode(repo)),
            connectionArgs(args),
          );
        },
        { ...paginationArgs, ownerAffiliations: { type: "[RepositoryAffiliation]" } },
      ),
      organizations: field(
        "OrganizationConnection!",
        (parent, args, ctx) => {
          const user = parent.entity as GitHubUser;
          const orgs = cachedLookup(ctx, `userOrganizations:${user.id}`, () => {
            const memberships = ctx.gh.teamMembers.findBy("user_id", user.id);
            const orgIds = new Set(
              memberships
                .map((membership) => ctx.gh.teams.get(membership.team_id)?.org_id)
                .filter((orgId): orgId is number => typeof orgId === "number"),
            );
            const visibleOrgs = [...orgIds]
              .map((orgId) => ctx.gh.orgs.get(orgId))
              .filter((org): org is NonNullable<typeof org> => Boolean(org));
            chargeResolverWork(ctx, visibleOrgs.length);
            return visibleOrgs;
          });
          return buildConnection(
            "OrganizationConnection",
            "OrganizationEdge",
            orgs.map((org) => organizationNode(org)),
            connectionArgs(args),
          );
        },
        paginationArgs,
      ),
    },
  },

  Bot: {
    kind: "object",
    implements: ["Node", "Actor"],
    fields: {
      ...actorFields,
      databaseId: field("Int", (parent) => (parent.entity as GitHubUser).id),
      createdAt: field("DateTime!", (parent) => (parent.entity as GitHubUser).created_at),
      updatedAt: field("DateTime!", (parent) => (parent.entity as GitHubUser).updated_at),
    },
  },

  Organization: {
    kind: "object",
    implements: ["Node", "Actor", "RepositoryOwner"],
    fields: {
      ...actorFields,
      databaseId: field("Int", (parent) => (parent.entity as { id: number }).id),
      name: field("String"),
      email: field("String"),
      description: field("String"),
      websiteUrl: field("URI", (parent) => {
        const blog = (parent.entity as { blog: string }).blog;
        return blog.length > 0 ? blog : null;
      }),
      isVerified: field("Boolean!", (parent) => parent.entity.is_verified as boolean),
      createdAt: field("DateTime!", (parent) => parent.entity.created_at as string),
      updatedAt: field("DateTime!", (parent) => parent.entity.updated_at as string),
      repositories: field(
        "RepositoryConnection!",
        (parent, args, ctx) => {
          const org = parent.entity as { id: number };
          const repos = cachedLookup(ctx, `orgRepositories:${org.id}`, () => {
            const visible = visibleRepos(
              ctx,
              ctx.gh.repos.findBy("owner_id", org.id).filter((repo) => repo.owner_type === "Organization"),
            );
            chargeResolverWork(ctx, visible.length);
            return visible;
          });
          return buildConnection(
            "RepositoryConnection",
            "RepositoryEdge",
            repos.map((repo) => repositoryNode(repo)),
            connectionArgs(args),
          );
        },
        paginationArgs,
      ),
    },
  },

  Repository: {
    kind: "object",
    implements: ["Node"],
    fields: {
      id: field("ID!"),
      databaseId: field("Int", (parent) => (parent.entity as GitHubRepo).id),
      name: field("String!"),
      nameWithOwner: field("String!", (parent) => (parent.entity as GitHubRepo).full_name),
      description: field("String"),
      isPrivate: field("Boolean!", (parent) => (parent.entity as GitHubRepo).private),
      visibility: field("RepositoryVisibility!", (parent) => (parent.entity as GitHubRepo).visibility.toUpperCase()),
      isFork: field("Boolean!", (parent) => (parent.entity as GitHubRepo).fork),
      isArchived: field("Boolean!", (parent) => (parent.entity as GitHubRepo).archived),
      isEmpty: field("Boolean!", (parent, _args, ctx) => {
        const repo = parent.entity as GitHubRepo;
        return cachedLookup(ctx, `repoIsEmpty:${repo.id}`, () => {
          const branches = ctx.gh.branches.findBy("repo_id", repo.id);
          chargeResolverWork(ctx, branches.length);
          return branches.length === 0;
        });
      }),
      stargazerCount: field("Int!", (parent) => (parent.entity as GitHubRepo).stargazers_count),
      forkCount: field("Int!", (parent) => (parent.entity as GitHubRepo).forks_count),
      diskUsage: field("Int", (parent) => (parent.entity as GitHubRepo).size),
      url: field("URI!", (parent, _args, ctx) => repoUrl(ctx, parent.entity as GitHubRepo)),
      sshUrl: field("GitSSHRemote!", (parent) => `git@localhost:${(parent.entity as GitHubRepo).full_name}.git`),
      createdAt: field("DateTime!", (parent) => (parent.entity as GitHubRepo).created_at),
      updatedAt: field("DateTime!", (parent) => (parent.entity as GitHubRepo).updated_at),
      pushedAt: field("DateTime", (parent) => (parent.entity as GitHubRepo).pushed_at),
      owner: field("RepositoryOwner!", (parent, _args, ctx) => {
        const repo = parent.entity as GitHubRepo;
        return ownerNode(ctx.gh, repo.owner_id, repo.owner_type);
      }),
      primaryLanguage: field("Language", (parent) => {
        const repo = parent.entity as GitHubRepo;
        return repo.language ? { __typename: "Language", name: repo.language, color: null } : null;
      }),
      licenseInfo: field("License", (parent) => {
        const repo = parent.entity as GitHubRepo;
        return repo.license
          ? { __typename: "License", key: repo.license.key, name: repo.license.name, spdxId: repo.license.spdx_id }
          : null;
      }),
      defaultBranchRef: field("Ref", (parent, _args, ctx) => {
        const repo = parent.entity as GitHubRepo;
        if (!canReadContents(ctx, repo)) return null;
        const ref = cachedLookup(ctx, `defaultBranchRef:${repo.id}`, () => {
          chargeResolverWork(ctx, 1);
          return persistedBranchRef(ctx.gh, repo, repo.default_branch);
        });
        return ref ? refNode(ref, repo) : null;
      }),
      ref: field(
        "Ref",
        (parent, args, ctx) => {
          const repo = parent.entity as GitHubRepo;
          if (!canReadContents(ctx, repo)) return null;
          const qualifiedName = asString(args.qualifiedName, "qualifiedName");
          const ref = cachedLookup(ctx, `repoRef:${repo.id}:${qualifiedName}`, () => {
            chargeResolverWork(ctx, 1);
            return resolveRefForName(ctx.gh, repo, qualifiedName);
          });
          return ref ? refNode(ref, repo) : null;
        },
        { qualifiedName: { type: "String!" } },
      ),
      object: field(
        "GitObject",
        (parent, args, ctx) => {
          const repo = parent.entity as GitHubRepo;
          if (!canReadContents(ctx, repo)) return null;
          const expression = asString(args.expression, "expression");
          return cachedLookup(ctx, `repoObject:${repo.id}:${expression}`, () => {
            chargeResolverWork(ctx, 1);
            return resolveObjectExpression(ctx, repo, expression);
          });
        },
        { expression: { type: "String!" } },
      ),
      issue: field(
        "Issue",
        (parent, args, ctx) => {
          const repo = parent.entity as GitHubRepo;
          const number = asNumber(args.number, "number");
          if (number === undefined) return null;
          if (!canReadRepoResource(ctx, repo, ["issues"])) return null;
          const issue = cachedLookup(ctx, `repoIssue:${repo.id}:${number}`, () => {
            const scoped = ctx.gh.issues.findBy("repo_id", repo.id);
            chargeResolverWork(ctx, scoped.length);
            return scoped.find((candidate) => candidate.number === number && !candidate.is_pull_request);
          });
          return issue ? issueNode(issue, repo) : null;
        },
        { number: { type: "Int!" } },
      ),
      issues: field(
        "IssueConnection!",
        (parent, args, ctx) => {
          const repo = parent.entity as GitHubRepo;
          if (!canReadRepoResource(ctx, repo, ["issues"])) {
            return buildConnection("IssueConnection", "IssueEdge", [], connectionArgs(args));
          }
          const states = asEnumFilter(args.states, ISSUE_STATES, "states", "IssueState");
          const orderBy = orderByObject(args);
          const orderField = orderEnumValue(orderBy, "field", ISSUE_ORDER_FIELDS, "CREATED_AT");
          const direction = orderEnumValue(orderBy, "direction", ORDER_DIRECTIONS, "DESC");
          const nodes = filteredNodes(
            ctx,
            filteredNodesKey(`issues:${orderField}:${direction}`, repo.id, states),
            () => {
              const scoped = ctx.gh.issues.findBy("repo_id", repo.id);
              // Charge the scan before it runs, so a filtered connection cannot traverse the issue store for free.
              chargeResolverWork(ctx, scoped.length);
              const issues = scoped
                .filter((issue) => !issue.is_pull_request)
                .filter((issue) => states.size === 0 || states.has(issue.state.toUpperCase()));
              return sortedByIssueOrder(issues, orderField, direction).map((issue) => issueNode(issue, repo));
            },
          );
          return buildConnection("IssueConnection", "IssueEdge", nodes, connectionArgs(args));
        },
        { ...paginationArgs, states: { type: "[IssueState!]" }, orderBy: { type: "IssueOrder" } },
      ),
      pullRequest: field(
        "PullRequest",
        (parent, args, ctx) => {
          const repo = parent.entity as GitHubRepo;
          const number = asNumber(args.number, "number");
          if (number === undefined) return null;
          if (!canReadRepoResource(ctx, repo, ["pull_requests"])) return null;
          const pr = cachedLookup(ctx, `repoPullRequest:${repo.id}:${number}`, () => {
            const scoped = ctx.gh.pullRequests.findBy("repo_id", repo.id);
            chargeResolverWork(ctx, scoped.length);
            return scoped.find((candidate) => candidate.number === number);
          });
          return pr ? pullRequestNode(pr, repo) : null;
        },
        { number: { type: "Int!" } },
      ),
      pullRequests: field(
        "PullRequestConnection!",
        (parent, args, ctx) => {
          const repo = parent.entity as GitHubRepo;
          if (!canReadRepoResource(ctx, repo, ["pull_requests"])) {
            return buildConnection("PullRequestConnection", "PullRequestEdge", [], connectionArgs(args));
          }
          const states = asEnumFilter(args.states, PULL_REQUEST_STATES, "states", "PullRequestState");
          const orderBy = orderByObject(args);
          const orderField = orderEnumValue(orderBy, "field", ISSUE_ORDER_FIELDS, "CREATED_AT");
          const direction = orderEnumValue(orderBy, "direction", ORDER_DIRECTIONS, "DESC");
          const nodes = filteredNodes(
            ctx,
            filteredNodesKey(`pullRequests:${orderField}:${direction}`, repo.id, states),
            () => {
              const scoped = ctx.gh.pullRequests.findBy("repo_id", repo.id);
              // Charge the scan before it runs, so a filtered connection cannot traverse the pull request store for free.
              chargeResolverWork(ctx, scoped.length);
              const prs = scoped.filter((pr) => {
                if (states.size === 0) return true;
                const prState = pr.merged ? "MERGED" : pr.state === "closed" ? "CLOSED" : "OPEN";
                return states.has(prState);
              });
              return sortedByIssueOrder(prs, orderField, direction).map((pr) => pullRequestNode(pr, repo));
            },
          );
          return buildConnection("PullRequestConnection", "PullRequestEdge", nodes, connectionArgs(args));
        },
        { ...paginationArgs, states: { type: "[PullRequestState!]" }, orderBy: { type: "IssueOrder" } },
      ),
      labels: field(
        "LabelConnection!",
        (parent, args, ctx) => {
          const repo = parent.entity as GitHubRepo;
          if (!canReadRepoResource(ctx, repo, ["issues", "pull_requests"])) {
            return buildConnection("LabelConnection", "LabelEdge", [], connectionArgs(args));
          }
          const orderBy = orderByObject(args);
          const orderField = orderEnumValue(orderBy, "field", LABEL_ORDER_FIELDS, "NAME");
          const direction = orderEnumValue(orderBy, "direction", ORDER_DIRECTIONS, "ASC");
          const nodes = cachedLookup(ctx, `repoLabels:${repo.id}:${orderField}:${direction}`, () => {
            const scoped = ctx.gh.labels.findBy("repo_id", repo.id);
            return sortedByLabelOrder(ctx, scoped, orderField, direction).map(labelNode);
          });
          return buildConnection("LabelConnection", "LabelEdge", nodes, connectionArgs(args));
        },
        { ...paginationArgs, orderBy: { type: "LabelOrder" } },
      ),
      releases: field(
        "ReleaseConnection!",
        (parent, args, ctx) => {
          const repo = parent.entity as GitHubRepo;
          if (!canReadContents(ctx, repo)) {
            return buildConnection("ReleaseConnection", "ReleaseEdge", [], connectionArgs(args));
          }
          const orderBy = orderByObject(args);
          const orderField = orderEnumValue(orderBy, "field", RELEASE_ORDER_FIELDS, "CREATED_AT");
          const direction = orderEnumValue(orderBy, "direction", ORDER_DIRECTIONS, "DESC");
          const releases = cachedLookup(ctx, `repoReleases:${repo.id}:${orderField}:${direction}`, () => {
            const scoped = ctx.gh.releases.findBy("repo_id", repo.id);
            chargeResolverWork(ctx, scoped.length);
            return orderField === "NAME"
              ? sortedByKey(scoped, (release) => release.name ?? "", direction)
              : sortedByDate(scoped, (release) => release.created_at, direction);
          });
          return buildConnection("ReleaseConnection", "ReleaseEdge", releases.map(releaseNode), connectionArgs(args));
        },
        { ...paginationArgs, orderBy: { type: "ReleaseOrder" } },
      ),
      watchers: field(
        "UserConnection!",
        (_parent, args) => buildConnection("UserConnection", "UserEdge", [], connectionArgs(args)),
        paginationArgs,
      ),
    },
  },

  Ref: {
    kind: "object",
    implements: ["Node"],
    fields: {
      id: field("ID!"),
      name: field("String!", (parent) => {
        const ref = parent.entity as { ref: string };
        return ref.ref.replace(/^refs\/heads\//, "").replace(/^refs\/tags\//, "");
      }),
      prefix: field("String!", (parent) => {
        const ref = parent.entity as { ref: string };
        return ref.ref.startsWith("refs/tags/") ? "refs/tags/" : "refs/heads/";
      }),
      // An annotated tag ref points at its Tag object, which `Tag.target` then peels, the way GitHub answers.
      target: field("GitObject", (parent, _args, ctx) => {
        const ref = parent.entity as { sha: string };
        return gitObjectBySha(ctx, parent.repository as GitHubRepo, ref.sha);
      }),
      repository: field("Repository!", (parent) => repositoryNode(parent.repository as GitHubRepo)),
    },
  },

  Tag: {
    kind: "object",
    implements: ["Node", "GitObject"],
    fields: {
      ...gitObjectFields,
      oid: field("GitObjectID!", (parent) => (parent.entity as GitHubTag).sha),
      abbreviatedOid: field("String!", (parent) => (parent.entity as GitHubTag).sha.slice(0, 7)),
      name: field("String!", (parent) => (parent.entity as GitHubTag).tag),
      message: field("String", (parent) => (parent.entity as GitHubTag).message),
      tagger: field("GitActor", (parent) => {
        const tag = parent.entity as GitHubTag;
        return gitActor(tag.tagger_name, tag.tagger_email, tag.tagger_date);
      }),
      target: field("GitObject!", (parent, _args, ctx) => {
        const tag = parent.entity as GitHubTag;
        return gitObjectBySha(ctx, parent.repository as GitHubRepo, tag.object_sha);
      }),
    },
  },

  Commit: {
    kind: "object",
    implements: ["Node", "GitObject"],
    fields: {
      ...gitObjectFields,
      oid: field("GitObjectID!", (parent) => (parent.entity as GitHubCommit).sha),
      abbreviatedOid: field("String!", (parent) => (parent.entity as GitHubCommit).sha.slice(0, 7)),
      message: field("String!", (parent) => (parent.entity as GitHubCommit).message),
      messageHeadline: field("String!", (parent) => headlineOf((parent.entity as GitHubCommit).message)),
      messageBody: field("String", (parent) => bodyOf((parent.entity as GitHubCommit).message)),
      committedDate: field("DateTime!", (parent) => (parent.entity as GitHubCommit).committer_date),
      authoredDate: field("DateTime!", (parent) => (parent.entity as GitHubCommit).author_date),
      author: field("GitActor", (parent) => {
        const commit = parent.entity as GitHubCommit;
        return gitActor(commit.author_name, commit.author_email, commit.author_date);
      }),
      committer: field("GitActor", (parent) => {
        const commit = parent.entity as GitHubCommit;
        return gitActor(commit.committer_name, commit.committer_email, commit.committer_date);
      }),
      // Nullable for the same reason as the Git object fields: a pull request commit can live in a private head
      // repository the caller cannot read, and the redacted value is a null rather than a non-null violation.
      url: field("URI", (parent, _args, ctx) => {
        const repo = readableCommitRepo(ctx, parent);
        if (!repo) return null;
        return `${repoUrl(ctx, repo)}/commit/${(parent.entity as GitHubCommit).sha}`;
      }),
      tree: field("Tree", (parent, _args, ctx) => {
        const commit = parent.entity as GitHubCommit;
        const repo = parent.repository as GitHubRepo;
        if (!canReadContents(ctx, repo)) return null;
        const tree = cachedLookup(ctx, `commitTree:${repo.id}:${commit.tree_sha}`, () =>
          treeBySha(ctx, repo.id, commit.tree_sha),
        );
        return tree ? treeNode(tree, repo) : null;
      }),
      parents: field(
        "CommitConnection!",
        (parent, args, ctx) => {
          const commit = parent.entity as GitHubCommit;
          const repo = readableCommitRepo(ctx, parent);
          // A commit whose repository the caller cannot read exposes no history, so a private head repository on a
          // cross-repository pull request cannot reveal commits outside the pull request. A credential that can read
          // only the pull request is not granted the repository's commit history either, since `parents` walks
          // contents the way `object` and `tree` do; the pull request's own commit list stays readable through
          // `PullRequest.commits`.
          if (!repo || !canReadContents(ctx, repo)) {
            return buildConnection("CommitConnection", "CommitEdge", [], connectionArgs(args));
          }
          const parents = commit.parent_shas
            .map((sha) => commitBySha(ctx, repo.id, sha))
            .filter((candidate): candidate is GitHubCommit => Boolean(candidate))
            .map((candidate) => commitNode(candidate, repo));
          return buildConnection("CommitConnection", "CommitEdge", parents, connectionArgs(args));
        },
        paginationArgs,
      ),
      repository: field("Repository", (parent, _args, ctx) => {
        const repo = readableCommitRepo(ctx, parent);
        return repo ? repositoryNode(repo) : null;
      }),
    },
  },

  GitActor: {
    kind: "object",
    fields: {
      name: field("String"),
      email: field("String"),
      date: field("DateTime"),
      user: field("User", (parent, _args, ctx) => {
        // Resolve the identity only when the selection asks for it, so `author { name email }` never scans users.
        const email = parent.email;
        if (typeof email !== "string") return null;
        const user = commitUserForEmail(ctx, email);
        return user ? userTypedNode(user) : null;
      }),
    },
  },

  Blob: {
    kind: "object",
    implements: ["Node", "GitObject"],
    fields: {
      ...gitObjectFields,
      oid: field("GitObjectID!", (parent) => parent.entity.sha as string),
      abbreviatedOid: field("String!", (parent) => (parent.entity.sha as string).slice(0, 7)),
      byteSize: field("Int!", (parent, _args, ctx) => {
        const repo = parent.repository as GitHubRepo;
        if (!canReadContents(ctx, repo)) return null;
        return parent.entity.size as number;
      }),
      isBinary: field("Boolean", (parent, _args, ctx) => {
        const repo = parent.repository as GitHubRepo;
        if (!canReadContents(ctx, repo)) return null;
        return blobBytes(parent.entity).includes(0);
      }),
      isTruncated: field("Boolean!", () => false),
      text: field("String", (parent, _args, ctx) => {
        const repo = parent.repository as GitHubRepo;
        if (!canReadContents(ctx, repo)) return null;
        const blob = parent.entity as GitHubBlob;
        // Check the stored size first, so a large blob is never decoded past the response budget.
        const size = typeof blob.size === "number" ? blob.size : Buffer.byteLength(blob.content, "utf8");
        if (size > remainingResponseBytes(ctx)) throw responseBudgetExceeded();
        const bytes = blobBytes(blob);
        // GitHub returns null for binary blobs instead of a lossy UTF-8 decoding.
        return bytes.includes(0) ? null : bytes.toString("utf8");
      }),
      url: field(
        "URI!",
        (parent, _args, ctx) =>
          `${repoApiUrl(ctx, parent.repository as GitHubRepo)}/git/blobs/${parent.entity.sha as string}`,
      ),
      repository: field("Repository!", (parent) => repositoryNode(parent.repository as GitHubRepo)),
    },
  },

  Tree: {
    kind: "object",
    implements: ["Node", "GitObject"],
    fields: {
      ...gitObjectFields,
      oid: field("GitObjectID!", (parent) => parent.entity.sha as string),
      abbreviatedOid: field("String!", (parent) => (parent.entity.sha as string).slice(0, 7)),
      entries: field("[TreeEntry!]", (parent, _args, ctx) => {
        const repo = parent.repository as GitHubRepo;
        if (!canReadContents(ctx, repo)) return null;
        const tree = parent.entity as { tree: Array<{ path: string; mode: string; type: string; sha: string }> };
        return tree.tree.map((entry) => ({
          __typename: "TreeEntry",
          name: entry.path,
          path: entry.path,
          mode: Number.parseInt(entry.mode, 8),
          type: entry.type,
          oid: entry.sha,
        }));
      }),
      repository: field("Repository!", (parent) => repositoryNode(parent.repository as GitHubRepo)),
    },
  },

  TreeEntry: {
    kind: "object",
    fields: {
      name: field("String!"),
      path: field("String!"),
      mode: field("Int!"),
      type: field("String!"),
      oid: field("GitObjectID!"),
    },
  },

  Issue: {
    kind: "object",
    implements: ["Node"],
    fields: {
      id: field("ID!"),
      databaseId: field("Int", (parent) => (parent.entity as GitHubIssue).id),
      number: field("Int!", (parent) => (parent.entity as GitHubIssue).number),
      title: field("String!", (parent) => (parent.entity as GitHubIssue).title),
      body: field("String!", (parent) => (parent.entity as GitHubIssue).body ?? ""),
      state: field("IssueState!", (parent) => (parent.entity as GitHubIssue).state.toUpperCase()),
      stateReason: field("IssueStateReason", (parent) => {
        const issue = parent.entity as GitHubIssue;
        const reason = issue.state_reason;
        if (reason) return reason.toUpperCase();
        // GitHub reports a closed issue without an explicit reason as completed.
        return issue.state === "closed" ? "COMPLETED" : null;
      }),
      isLocked: field("Boolean!", (parent) => (parent.entity as GitHubIssue).locked),
      url: field("URI!", (parent, _args, ctx) => {
        const repo = parent.repository as GitHubRepo;
        return `${repoUrl(ctx, repo)}/issues/${(parent.entity as GitHubIssue).number}`;
      }),
      createdAt: field("DateTime!", (parent) => (parent.entity as GitHubIssue).created_at),
      updatedAt: field("DateTime!", (parent) => (parent.entity as GitHubIssue).updated_at),
      closedAt: field("DateTime", (parent) => (parent.entity as GitHubIssue).closed_at),
      author: field("Actor", (parent, _args, ctx) => authorNode(ctx.gh, (parent.entity as GitHubIssue).user_id)),
      editor: field("Actor", () => null),
      repository: field("Repository!", (parent) => repositoryNode(parent.repository as GitHubRepo)),
      labels: field(
        "LabelConnection",
        (parent, args, ctx) => {
          const issue = parent.entity as GitHubIssue;
          const orderBy = orderByObject(args);
          const orderField = orderEnumValue(orderBy, "field", LABEL_ORDER_FIELDS, "NAME");
          const direction = orderEnumValue(orderBy, "direction", ORDER_DIRECTIONS, "ASC");
          const nodes = cachedLookup(ctx, `issueLabels:${issue.id}:${orderField}:${direction}`, () =>
            sortedByLabelOrder(ctx, issueLabels(ctx.gh, issue), orderField, direction).map(labelNode),
          );
          return buildConnection("LabelConnection", "LabelEdge", nodes, connectionArgs(args));
        },
        { ...paginationArgs, orderBy: { type: "LabelOrder" } },
      ),
      assignees: field(
        "UserConnection!",
        (parent, args, ctx) => {
          const issue = parent.entity as GitHubIssue;
          const nodes = issue.assignee_ids
            .map((id) => ctx.gh.users.get(id))
            .filter((user): user is GitHubUser => Boolean(user))
            .map((user) => userTypedNode(user));
          return buildConnection("UserConnection", "UserEdge", nodes, connectionArgs(args));
        },
        paginationArgs,
      ),
      comments: field(
        "IssueCommentConnection!",
        (parent, args, ctx) => {
          const issue = parent.entity as GitHubIssue;
          const repo = parent.repository as GitHubRepo;
          const nodes = issueComments(ctx, repo, issue.number).map(commentNode);
          return buildConnection("IssueCommentConnection", "IssueCommentEdge", nodes, connectionArgs(args));
        },
        paginationArgs,
      ),
    },
  },

  PullRequest: {
    kind: "object",
    implements: ["Node"],
    // The node the entrypoints gate, gated again where it is reached from: `addComment` returns a pull request the
    // caller may have written to with issues write alone, which must not become a way to read it.
    readable: pullRequestReadable,
    fields: {
      id: field("ID!"),
      databaseId: field("Int", (parent) => (parent.entity as GitHubPullRequest).id),
      number: field("Int!", (parent) => (parent.entity as GitHubPullRequest).number),
      title: field("String!", (parent) => (parent.entity as GitHubPullRequest).title),
      body: field("String!", (parent) => (parent.entity as GitHubPullRequest).body ?? ""),
      state: field("PullRequestState!", (parent) => {
        const pr = parent.entity as GitHubPullRequest;
        if (pr.merged || pr.merged_at !== null) return "MERGED";
        return pr.state === "closed" ? "CLOSED" : "OPEN";
      }),
      isDraft: field("Boolean!", (parent) => (parent.entity as GitHubPullRequest).draft),
      isLocked: field("Boolean!", (parent) => (parent.entity as GitHubPullRequest).locked),
      merged: field("Boolean!", (parent) => (parent.entity as GitHubPullRequest).merged),
      mergedAt: field("DateTime", (parent) => (parent.entity as GitHubPullRequest).merged_at),
      closedAt: field("DateTime", (parent) => (parent.entity as GitHubPullRequest).closed_at),
      createdAt: field("DateTime!", (parent) => (parent.entity as GitHubPullRequest).created_at),
      updatedAt: field("DateTime!", (parent) => (parent.entity as GitHubPullRequest).updated_at),
      mergeable: field("MergeableState!", (parent) => {
        const mergeable = (parent.entity as GitHubPullRequest).mergeable;
        if (mergeable === null || mergeable === undefined) return "UNKNOWN";
        return mergeable ? "MERGEABLE" : "CONFLICTING";
      }),
      reviewDecision: field("PullRequestReviewDecision", (parent, _args, ctx) =>
        reviewDecisionOf(ctx, parent.entity as GitHubPullRequest),
      ),
      headRefName: field("String!", (parent) => (parent.entity as GitHubPullRequest).head_ref),
      baseRefName: field("String!", (parent) => (parent.entity as GitHubPullRequest).base_ref),
      headRefOid: field("GitObjectID!", (parent) => (parent.entity as GitHubPullRequest).head_sha),
      baseRefOid: field("GitObjectID!", (parent) => (parent.entity as GitHubPullRequest).base_sha),
      additions: field("Int!", (parent) => (parent.entity as GitHubPullRequest).additions),
      deletions: field("Int!", (parent) => (parent.entity as GitHubPullRequest).deletions),
      changedFiles: field("Int!", (parent) => (parent.entity as GitHubPullRequest).changed_files),
      url: field("URI!", (parent, _args, ctx) => {
        const repo = parent.repository as GitHubRepo;
        return `${repoUrl(ctx, repo)}/pull/${(parent.entity as GitHubPullRequest).number}`;
      }),
      author: field("Actor", (parent, _args, ctx) => authorNode(ctx.gh, (parent.entity as GitHubPullRequest).user_id)),
      editor: field("Actor", () => null),
      headRepository: field("Repository", (parent, _args, ctx) => {
        const repo = ctx.gh.repos.get((parent.entity as GitHubPullRequest).head_repo_id);
        return repo && canAccessRepo(ctx.gh, ctx.authUser, repo) ? repositoryNode(repo) : null;
      }),
      baseRepository: field("Repository", (parent, _args, ctx) => {
        const repo = ctx.gh.repos.get((parent.entity as GitHubPullRequest).base_repo_id);
        return repo && canAccessRepo(ctx.gh, ctx.authUser, repo) ? repositoryNode(repo) : null;
      }),
      mergeCommit: field("Commit", (parent, _args, ctx) => {
        const pr = parent.entity as GitHubPullRequest;
        if (!pr.merge_commit_sha) return null;
        const commit = commitBySha(ctx, pr.repo_id, pr.merge_commit_sha);
        return commit ? commitNode(commit, parent.repository as GitHubRepo) : null;
      }),
      repository: field("Repository!", (parent) => repositoryNode(parent.repository as GitHubRepo)),
      labels: field(
        "LabelConnection",
        (parent, args, ctx) => {
          const pr = parent.entity as GitHubPullRequest;
          const orderBy = orderByObject(args);
          const orderField = orderEnumValue(orderBy, "field", LABEL_ORDER_FIELDS, "NAME");
          const direction = orderEnumValue(orderBy, "direction", ORDER_DIRECTIONS, "ASC");
          const nodes = cachedLookup(ctx, `prLabels:${pr.id}:${orderField}:${direction}`, () => {
            const labels = pr.label_ids
              .map((id) => ctx.gh.labels.get(id))
              .filter((label): label is NonNullable<typeof label> => Boolean(label));
            return sortedByLabelOrder(ctx, labels, orderField, direction).map(labelNode);
          });
          return buildConnection("LabelConnection", "LabelEdge", nodes, connectionArgs(args));
        },
        { ...paginationArgs, orderBy: { type: "LabelOrder" } },
      ),
      assignees: field(
        "UserConnection!",
        (parent, args, ctx) => {
          const pr = parent.entity as GitHubPullRequest;
          const nodes = pr.assignee_ids
            .map((id) => ctx.gh.users.get(id))
            .filter((user): user is GitHubUser => Boolean(user))
            .map((user) => userTypedNode(user));
          return buildConnection("UserConnection", "UserEdge", nodes, connectionArgs(args));
        },
        paginationArgs,
      ),
      reviews: field(
        "PullRequestReviewConnection",
        (parent, args, ctx) => {
          const pr = parent.entity as GitHubPullRequest;
          const states = asEnumFilter(args.states, PULL_REQUEST_REVIEW_STATES, "states", "PullRequestReviewState");
          const nodes = filteredNodes(ctx, filteredNodesKey("reviews", pr.id, states), () => {
            const scoped = ctx.gh.reviews.findBy("repo_id", pr.repo_id);
            // Charge the scan before it runs, so a filtered connection cannot traverse the review store for free.
            chargeResolverWork(ctx, scoped.length);
            return scoped
              .filter((review) => review.pull_number === pr.number && (states.size === 0 || states.has(review.state)))
              .sort((left, right) => left.id - right.id)
              .map(reviewNode);
          });
          return buildConnection("PullRequestReviewConnection", "PullRequestReviewEdge", nodes, connectionArgs(args));
        },
        { ...paginationArgs, states: { type: "[PullRequestReviewState!]" } },
      ),
      comments: field(
        "IssueCommentConnection!",
        (parent, args, ctx) => {
          const pr = parent.entity as GitHubPullRequest;
          const nodes = pullRequestComments(ctx, pr).map(commentNode);
          return buildConnection("IssueCommentConnection", "IssueCommentEdge", nodes, connectionArgs(args));
        },
        paginationArgs,
      ),
      commits: field(
        "PullRequestCommitConnection!",
        (parent, args, ctx) => {
          const pr = parent.entity as GitHubPullRequest;
          return buildConnection(
            "PullRequestCommitConnection",
            "PullRequestCommitEdge",
            pullRequestCommitNodes(ctx, pr),
            connectionArgs(args),
          );
        },
        paginationArgs,
      ),
    },
  },

  PullRequestCommit: {
    kind: "object",
    implements: ["Node"],
    fields: {
      id: field("ID!"),
      commit: field("Commit!", (parent) => commitNode(parent.entity as GitHubCommit, parent.repository as GitHubRepo)),
    },
  },

  IssueComment: {
    kind: "object",
    implements: ["Node"],
    fields: {
      id: field("ID!"),
      databaseId: field("Int", (parent) => (parent.entity as GitHubComment).id),
      body: field("String!", (parent) => (parent.entity as GitHubComment).body),
      url: field("URI!", (parent, _args, ctx) => {
        const comment = parent.entity as GitHubComment;
        const repo = ctx.gh.repos.get(comment.repo_id);
        if (!repo) return ctx.baseUrl;
        if (comment.issue_number !== null) {
          return `${repoUrl(ctx, repo)}/issues/${comment.issue_number}#issuecomment-${comment.id}`;
        }
        return `${repoUrl(ctx, repo)}/pull/${comment.pull_number ?? 0}#issuecomment-${comment.id}`;
      }),
      createdAt: field("DateTime!", (parent) => (parent.entity as GitHubComment).created_at),
      updatedAt: field("DateTime!", (parent) => (parent.entity as GitHubComment).updated_at),
      author: field("Actor", (parent, _args, ctx) => authorNode(ctx.gh, (parent.entity as GitHubComment).user_id)),
      editor: field("Actor", () => null),
      bodyText: field("String!", (parent) => (parent.entity as GitHubComment).body),
    },
  },

  PullRequestReview: {
    kind: "object",
    implements: ["Node"],
    fields: {
      id: field("ID!"),
      databaseId: field("Int", (parent) => parent.entity.id as number),
      state: field("PullRequestReviewState!"),
      body: field("String!", (parent) => parent.entity.body ?? ""),
      bodyText: field("String!", (parent) => parent.entity.body ?? ""),
      submittedAt: field("DateTime", (parent) => (parent.entity as { submitted_at: string | null }).submitted_at),
      createdAt: field("DateTime!", (parent) => parent.entity.created_at),
      updatedAt: field("DateTime!", (parent) => parent.entity.updated_at),
      author: field("Actor", (parent, _args, ctx) => authorNode(ctx.gh, parent.entity.user_id as number)),
      commit: field("Commit", (parent, _args, ctx) => {
        const review = parent.entity as { repo_id: number; commit_id: string };
        const repo = ctx.gh.repos.get(review.repo_id);
        if (!repo) return null;
        const commit = findCommitBySha(ctx.gh, repo.id, review.commit_id);
        return commit ? commitNode(commit, repo) : null;
      }),
    },
  },

  Label: {
    kind: "object",
    implements: ["Node"],
    fields: {
      id: field("ID!"),
      databaseId: field("Int", (parent) => (parent.entity as { id: number }).id),
      name: field("String!"),
      description: field("String"),
      color: field("String!"),
      isDefault: field("Boolean!", (parent) => (parent.entity as { default: boolean }).default),
    },
  },

  Release: {
    kind: "object",
    implements: ["Node"],
    fields: {
      id: field("ID!"),
      databaseId: field("Int", (parent) => (parent.entity as { id: number }).id),
      name: field("String", (parent) => parent.entity.name as string | null),
      tagName: field("String!", (parent) => parent.entity.tag_name as string),
      description: field("String", (parent) => parent.entity.body as string | null),
      isDraft: field("Boolean!", (parent) => parent.entity.draft as boolean),
      isPrerelease: field("Boolean!", (parent) => parent.entity.prerelease as boolean),
      publishedAt: field("DateTime", (parent) => parent.entity.published_at as string | null),
      createdAt: field("DateTime!", (parent) => parent.entity.created_at as string),
      url: field("URI!", (parent, _args, ctx) => {
        const release = parent.entity as { repo_id: number; tag_name: string };
        const repo = ctx.gh.repos.get(release.repo_id);
        return repo ? `${repoUrl(ctx, repo)}/releases/tag/${release.tag_name}` : ctx.baseUrl;
      }),
      author: field("User", (parent, _args, ctx) => {
        const user = ctx.gh.users.get(parent.entity.author_id as number);
        return user ? userTypedNode(user) : null;
      }),
    },
  },

  RateLimit: {
    kind: "object",
    fields: {
      limit: field("Int!"),
      cost: field("Int!"),
      remaining: field("Int!"),
      used: field("Int!"),
      nodeCount: field("Int!"),
      resetAt: field("DateTime!"),
    },
  },

  PageInfo: {
    kind: "object",
    fields: {
      hasNextPage: field("Boolean!"),
      hasPreviousPage: field("Boolean!"),
      startCursor: field("String"),
      endCursor: field("String"),
    },
  },

  Language: {
    kind: "object",
    fields: { name: field("String!"), color: field("String") },
  },

  License: {
    kind: "object",
    fields: { key: field("String!"), name: field("String!"), spdxId: field("String") },
  },

  Node: { kind: "interface", fields: nodeInterfaceFields },
  Actor: { kind: "interface", fields: actorFields },
  RepositoryOwner: {
    kind: "interface",
    fields: { ...nodeInterfaceFields, login: field("String!"), avatarUrl: field("URI!"), url: field("URI!") },
  },
  GitObject: {
    kind: "interface",
    fields: gitObjectFields,
  },

  ...connectionTypes(),
  ...mutationTypes,
};

function connectionTypes(): Record<string, ObjectTypeDefinition> {
  const connections: Array<[string, string]> = [
    ["RepositoryConnection", "RepositoryEdge"],
    ["IssueConnection", "IssueEdge"],
    ["PullRequestConnection", "PullRequestEdge"],
    ["LabelConnection", "LabelEdge"],
    ["ReleaseConnection", "ReleaseEdge"],
    ["IssueCommentConnection", "IssueCommentEdge"],
    ["PullRequestReviewConnection", "PullRequestReviewEdge"],
    ["PullRequestCommitConnection", "PullRequestCommitEdge"],
    ["CommitConnection", "CommitEdge"],
    ["UserConnection", "UserEdge"],
    ["OrganizationConnection", "OrganizationEdge"],
  ];

  const definitions: Record<string, ObjectTypeDefinition> = {};
  for (const [connectionName, edgeName] of connections) {
    definitions[connectionName] = {
      kind: "object",
      fields: {
        totalCount: field("Int!"),
        nodes: field("[" + edgeName.replace(/Edge$/, "") + "]"),
        edges: field("[" + edgeName + "]"),
        pageInfo: field("PageInfo!"),
        issueCount: field("Int"),
      },
    };
    definitions[edgeName] = {
      kind: "object",
      fields: { cursor: field("String!"), node: field(edgeName.replace(/Edge$/, "")) },
    };
  }
  return definitions;
}

function headlineOf(message: string): string {
  return message.split("\n")[0] ?? message;
}

function bodyOf(message: string): string | null {
  const index = message.indexOf("\n");
  if (index === -1) return null;
  const body = message.slice(index + 1).replace(/^\n+/, "");
  return body.length > 0 ? body : null;
}

function organizationByLogin(gh: GitHubStore, login: string) {
  return gh.orgs.findOneBy("login", login);
}

const queryFields: Record<string, FieldDefinition> = {
  viewer: field("User", (_parent, _args, ctx) => (ctx.actor ? userTypedNode(ctx.actor) : null)),
  user: field(
    "User",
    (_parent, args, ctx) => {
      const user = ctx.gh.users.findOneBy("login", asString(args.login, "login"));
      return user && user.type !== "Organization" ? userTypedNode(user) : null;
    },
    { login: { type: "String!" } },
  ),
  organization: field(
    "Organization",
    (_parent, args, ctx) => {
      const org = organizationByLogin(ctx.gh, asString(args.login, "login"));
      return org ? organizationNode(org) : null;
    },
    { login: { type: "String!" } },
  ),
  repository: field(
    "Repository",
    (_parent, args, ctx) => {
      const owner = asString(args.owner, "owner");
      const name = asString(args.name, "name");
      const repo = findRepo(ctx.gh, owner, name);
      if (!repo || !canAccessRepo(ctx.gh, ctx.authUser, repo)) return null;
      return repositoryNode(repo);
    },
    { owner: { type: "String!" }, name: { type: "String!" } },
  ),
  rateLimit: field(
    "RateLimit",
    (_parent, _args, ctx) => ({
      __typename: "RateLimit",
      limit: 5000,
      cost: ctx.cost,
      remaining: Math.max(0, 5000 - ctx.cost),
      used: ctx.cost,
      nodeCount: ctx.cost,
      resetAt: new Date(Date.now() + 3600_000).toISOString(),
    }),
    { dryRun: { type: "Boolean", defaultValue: false } },
  ),
  node: field("Node", (_parent, args, ctx) => nodeById(ctx, asString(args.id, "id")), {
    id: { type: "ID!" },
  }),
  nodes: field(
    "[Node]!",
    (_parent, args, ctx) => {
      const ids = Array.isArray(args.ids) ? (args.ids as unknown[]) : [];
      // Every id is charged before its result is produced, so an unresolved id still counts against the request's
      // resolver work budget instead of passing through unaccounted.
      return ids.map((id) => (typeof id === "string" ? nodeById(ctx, id) : null));
    },
    { ids: { type: "[ID!]!" } },
  ),
};

export const githubSchema: Schema = {
  query: queryFields,
  mutation: mutationFields,
  types,
};
