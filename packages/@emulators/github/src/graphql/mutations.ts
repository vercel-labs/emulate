import { ApiError } from "@emulators/core";
import type { FieldDefinition, ObjectTypeDefinition } from "./executor.js";
import { chargeContentBytes, chargeResolverWork, GraphQLExecutionError, type ExecutionContext } from "./executor.js";
import {
  assertGeneratedPathBudget,
  assertPathByteLimits,
  assertPathDepthLimit,
  hasInvalidPathSegment,
  measurePath,
} from "../path-limits.js";
import type { GitHubComment, GitHubIssue, GitHubIssueEvent, GitHubRef, GitHubRepo, GitHubUser } from "../entities.js";
import {
  assertBranchUpdateAllowed,
  assertIssueWrite,
  assertRepoContentsWrite,
  assertRepoWrite,
  canAccessRepo,
  canAccessRepoWithPermission,
  ownerLoginOf,
} from "../route-helpers.js";
import {
  findOrCreateBlob,
  findOrCreateCommit,
  findOrCreateTree,
  flattenTree,
  resolveBranchToCommit,
} from "../git-helpers.js";
import { formatRepo, formatUser, generateNodeId, getNextIssueNumber, isWorkflowPath, timestamp } from "../helpers.js";
import { dispatchIssueCommentWebhook, dispatchIssueWebhook } from "../webhook-events.js";
import {
  commentNode,
  commitNode,
  decodeNodeId,
  encodeCursor,
  issueNode,
  pullRequestNode,
  refNode,
  findRepo,
} from "./nodes.js";
import { truncatedIdentifier } from "./parser.js";

interface TreeEntry {
  mode: string;
  type: "blob" | "commit";
  sha: string;
  size?: number;
}

interface PendingTree {
  files: Map<string, TreeEntry>;
  dirs: Map<string, PendingTree>;
}

/** Builds the directory tree for `entries`, rejecting paths that are both a file and a directory. */
function planTree(entries: Map<string, TreeEntry>): PendingTree {
  const root: PendingTree = { files: new Map(), dirs: new Map() };

  for (const [path, entry] of entries) {
    const parts = path.split("/");
    let current = root;
    for (const part of parts.slice(0, -1)) {
      if (current.files.has(part)) {
        throw new GraphQLExecutionError(
          `File "${truncatedIdentifier(path)}" conflicts with an existing file at "${truncatedIdentifier(part)}".`,
          "UNPROCESSABLE",
        );
      }
      let child = current.dirs.get(part);
      if (!child) {
        child = { files: new Map(), dirs: new Map() };
        current.dirs.set(part, child);
      }
      current = child;
    }
    const name = parts.at(-1)!;
    if (current.dirs.has(name)) {
      throw new GraphQLExecutionError(
        `File "${truncatedIdentifier(path)}" conflicts with an existing directory.`,
        "UNPROCESSABLE",
      );
    }
    current.files.set(name, entry);
  }

  return root;
}

/** Persists a planned tree bottom up, returning the root tree. */
function writeTree(gh: ExecutionContext["gh"], repoId: number, pending: PendingTree) {
  const write = (current: PendingTree) => {
    const treeEntries: Array<{
      path: string;
      mode: string;
      type: "blob" | "tree" | "commit";
      sha: string;
      size?: number;
    }> = [];
    for (const [name, child] of [...current.dirs].sort(([a], [b]) => a.localeCompare(b))) {
      const subtree = write(child);
      treeEntries.push({ path: name, mode: "040000", type: "tree", sha: subtree.sha });
    }
    for (const [name, entry] of [...current.files].sort(([a], [b]) => a.localeCompare(b))) {
      treeEntries.push({ path: name, mode: entry.mode, type: entry.type, sha: entry.sha, size: entry.size });
    }
    return findOrCreateTree(gh, repoId, treeEntries);
  };

  return write(pending);
}

function requireInput(args: Record<string, unknown>, name: string): Record<string, unknown> {
  const input = args[name];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new GraphQLExecutionError(`Argument "${name}" must be an input object.`, "INVALID_ARGUMENT");
  }
  return input as Record<string, unknown>;
}

function requireString(source: Record<string, unknown>, key: string, label: string): string {
  const value = source[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new GraphQLExecutionError(`${label} is required and must be a non-empty string.`, "INVALID_ARGUMENT");
  }
  return value;
}

function optionalString(source: Record<string, unknown>, key: string): string | null {
  const value = source[key];
  return typeof value === "string" ? value : null;
}

/** Maximum accepted length of a mutation's `clientMutationId`, in bytes. */
export const MAX_CLIENT_MUTATION_ID_BYTES = 1024;

/**
 * Maximum number of files one `createCommitOnBranch` call may add and remove together. The count is checked before any
 * file is decoded, so an oversized batch is refused before it costs encoding work or touches the store.
 */
export const MAX_COMMIT_FILE_CHANGES = 1000;

/** Reads and bounds `clientMutationId`, which every mutation echoes back into the response. */
function clientMutationIdOf(input: Record<string, unknown>, ctx: ExecutionContext): string | null {
  if (ctx.invalidClientMutationIdEnum) {
    throw new GraphQLExecutionError("The clientMutationId must be a string.", "INVALID_ARGUMENT");
  }
  const value = input["clientMutationId"];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new GraphQLExecutionError("The clientMutationId must be a string.", "INVALID_ARGUMENT");
  }
  if (Buffer.byteLength(value, "utf8") > MAX_CLIENT_MUTATION_ID_BYTES) {
    throw new GraphQLExecutionError(
      `The clientMutationId exceeds the maximum allowed length of ${MAX_CLIENT_MUTATION_ID_BYTES} bytes.`,
      "INVALID_ARGUMENT",
    );
  }
  return value;
}

function optionalObject(source: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const value = source[key];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function requireActor(ctx: ExecutionContext): GitHubUser {
  if (!ctx.actor) throw new GraphQLExecutionError("Requires authentication", "UNAUTHORIZED");
  return ctx.actor;
}

function translateApiError(error: ApiError, description: string): GraphQLExecutionError {
  if (error.status === 404) {
    return new GraphQLExecutionError(`Could not resolve to a ${description}.`, "NOT_FOUND");
  }
  if (error.status === 403) {
    return new GraphQLExecutionError("Resource not accessible by this credential.", "FORBIDDEN");
  }
  return new GraphQLExecutionError(error.message, "UNAUTHORIZED");
}

function assertCanWrite(
  ctx: ExecutionContext,
  repo: GitHubRepo,
  permission: "contents" | "issues",
  description: string,
): GitHubUser {
  const actor = requireActor(ctx);
  try {
    if (permission === "contents") assertRepoContentsWrite(ctx.gh, ctx.authUser, repo);
    else assertIssueWrite(ctx.gh, ctx.authUser, repo);
  } catch (error) {
    if (error instanceof ApiError) throw translateApiError(error, description);
    throw error;
  }
  return actor;
}

/**
 * The REST contents routes require the Workflows permission on top of Contents write for anything under
 * `.github/workflows/`, so a commit that adds or removes a workflow file answers the same way there and here.
 */
function assertWorkflowWrite(ctx: ExecutionContext, repo: GitHubRepo, paths: string[]): void {
  if (!paths.some(isWorkflowPath)) return;
  if (canAccessRepoWithPermission(ctx.gh, ctx.authUser, repo, ["workflows"], "write")) return;
  throw new GraphQLExecutionError("Resource not accessible by this credential.", "FORBIDDEN");
}

/**
 * Commenting on a pull request conversation accepts Issues or Pull Requests write, the pair the REST issue comment
 * route accepts, so an installation holding only `pull_requests: write` can comment on a pull request.
 */
function assertCommentWrite(ctx: ExecutionContext, repo: GitHubRepo, description: string): GitHubUser {
  const actor = requireActor(ctx);
  try {
    assertRepoWrite(ctx.gh, ctx.authUser, repo, ["issues", "pull_requests"]);
  } catch (error) {
    if (error instanceof ApiError) throw translateApiError(error, description);
    throw error;
  }
  return actor;
}

/**
 * The shared tree limits are applied to the path text before anything splits it: one pass measures the full byte
 * length, the longest component, and the depth, so a caller cannot hand the planner a path that no tree walk could
 * expand, and no segment array or per component slice is built for a path that fails a limit.
 */
function safeRelativePath(raw: unknown): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new GraphQLExecutionError("File path must be a non-empty string.", "UNPROCESSABLE");
  }
  if (raw.includes("\0") || raw.startsWith("/")) {
    throw new GraphQLExecutionError(
      `Invalid file path "${truncatedIdentifier(raw)}": paths must be relative and must not start with "/".`,
      "UNPROCESSABLE",
    );
  }
  if (hasInvalidPathSegment(raw)) {
    throw new GraphQLExecutionError(
      `Invalid file path "${truncatedIdentifier(raw)}": paths must not contain "." or ".." segments.`,
      "UNPROCESSABLE",
    );
  }
  if (/(^|\/)\.git(\/|$)/i.test(raw)) {
    throw new GraphQLExecutionError(
      `Invalid file path "${truncatedIdentifier(raw)}": paths must not contain a ".git" segment.`,
      "UNPROCESSABLE",
    );
  }
  try {
    const measured = measurePath(raw);
    assertPathByteLimits(measured);
    assertPathDepthLimit(measured);
  } catch (error) {
    if (error instanceof ApiError) throw new GraphQLExecutionError(error.message, "UNPROCESSABLE");
    throw error;
  }
  return raw;
}

function decodeBase64Contents(ctx: ExecutionContext, contents: unknown, path: string): Buffer {
  if (typeof contents !== "string") {
    throw new GraphQLExecutionError(
      `File contents for "${truncatedIdentifier(path)}" must be a Base64 encoded string.`,
      "UNPROCESSABLE",
    );
  }
  // The encoded length is charged before the decode allocates anything, so one value reused across many files is paid
  // for on every use instead of only for the first.
  chargeContentBytes(ctx, contents.length);
  const normalized = contents.replace(/\s/g, "");
  if (
    normalized.length % 4 === 1 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) ||
    normalized.slice(0, -2).includes("=") ||
    (normalized.includes("=") && normalized.length % 4 !== 0)
  ) {
    throw new GraphQLExecutionError(
      `File contents for "${truncatedIdentifier(path)}" are not valid Base64 encoded data.`,
      "UNPROCESSABLE",
    );
  }
  const buffer = Buffer.from(normalized, "base64");
  if (buffer.toString("base64").replace(/=+$/, "") !== normalized.replace(/=+$/, "")) {
    throw new GraphQLExecutionError(
      `File contents for "${truncatedIdentifier(path)}" are not valid Base64 encoded data.`,
      "UNPROCESSABLE",
    );
  }
  return buffer;
}

/** The fields of GitHub's `CommittableBranch` input object. */
const COMMITTABLE_BRANCH_FIELDS = new Set(["branchName", "id", "repositoryNameWithOwner"]);

async function createCommitOnBranch(_parent: unknown, args: Record<string, unknown>, ctx: ExecutionContext) {
  const input = requireInput(args, "input");
  const actor = requireActor(ctx);
  const mutationId = clientMutationIdOf(input, ctx);

  const branchInput = optionalObject(input, "branch");
  if (!branchInput) {
    throw new GraphQLExecutionError("CreateCommitOnBranchInput.branch is required.", "INVALID_ARGUMENT");
  }
  for (const key of Object.keys(branchInput)) {
    if (!COMMITTABLE_BRANCH_FIELDS.has(key)) {
      throw new GraphQLExecutionError(
        `InputObject 'CommittableBranch' doesn't accept argument '${truncatedIdentifier(key)}'.`,
        "INVALID_ARGUMENT",
      );
    }
  }
  const refId = optionalString(branchInput, "id");
  const nameWithOwner = optionalString(branchInput, "repositoryNameWithOwner");
  if (refId && nameWithOwner) {
    throw new GraphQLExecutionError(
      "branch.id and branch.repositoryNameWithOwner cannot be used together.",
      "INVALID_ARGUMENT",
    );
  }

  // Access denied has to look exactly like a repository that does not exist, so the message is built only from the
  // caller's input and never from the stored repository, whose full name may be private.
  const notFoundMessage = nameWithOwner
    ? `Could not resolve to a Repository with the name "${truncatedIdentifier(nameWithOwner)}".`
    : refId
      ? `Could not resolve to a Ref with the global id '${truncatedIdentifier(refId)}'.`
      : null;

  let repo: GitHubRepo | undefined;
  let branchName: string;
  if (nameWithOwner) {
    branchName = requireString(branchInput, "branchName", "branch.branchName");
    const separator = nameWithOwner.indexOf("/");
    if (separator < 1 || separator === nameWithOwner.length - 1) {
      throw new GraphQLExecutionError(notFoundMessage!, "NOT_FOUND");
    }
    repo = findRepo(ctx.gh, nameWithOwner.slice(0, separator), nameWithOwner.slice(separator + 1));
  } else if (refId) {
    // `branch.id` is the node id of the branch Ref, which names both the repository and the branch.
    const decoded = decodeNodeId(refId);
    const ref = decoded?.type === "Ref" ? ctx.gh.refs.get(decoded.numericId) : undefined;
    if (!ref || !ref.ref.startsWith("refs/heads/")) throw new GraphQLExecutionError(notFoundMessage!, "NOT_FOUND");
    repo = ctx.gh.repos.get(ref.repo_id);
    branchName = ref.ref.slice("refs/heads/".length);
    const requested = optionalString(branchInput, "branchName");
    if (requested !== null && requested !== branchName && requested !== ref.ref) {
      // Only a caller who can see the repository learns that the id names another branch.
      if (repo && canAccessRepo(ctx.gh, ctx.authUser, repo)) {
        throw new GraphQLExecutionError(
          "branch.branchName does not match the branch named by branch.id.",
          "INVALID_ARGUMENT",
        );
      }
      throw new GraphQLExecutionError(notFoundMessage!, "NOT_FOUND");
    }
  } else {
    throw new GraphQLExecutionError("branch.repositoryNameWithOwner or branch.id is required.", "INVALID_ARGUMENT");
  }
  if (!repo) throw new GraphQLExecutionError(notFoundMessage!, "NOT_FOUND");
  // Visibility comes first so an installation credential outside the repository's access scope receives the same
  // answer as for a repository that does not exist, while a visible repository still reports a missing permission.
  if (!canAccessRepo(ctx.gh, ctx.authUser, repo)) throw new GraphQLExecutionError(notFoundMessage!, "NOT_FOUND");

  const permissionError = (() => {
    try {
      assertRepoContentsWrite(ctx.gh, ctx.authUser, repo);
      return null;
    } catch (error) {
      if (error instanceof ApiError) return error;
      throw error;
    }
  })();
  if (permissionError) {
    if (permissionError.status === 403) throw translateApiError(permissionError, "Repository");
    throw new GraphQLExecutionError(notFoundMessage!, "NOT_FOUND");
  }

  const head = resolveBranchToCommit(ctx.gh, repo, branchName);
  if (!head) {
    throw new GraphQLExecutionError(
      `Could not resolve to a Branch named "${truncatedIdentifier(branchName)}".`,
      "NOT_FOUND",
    );
  }

  const expectedHeadOid = requireString(input, "expectedHeadOid", "expectedHeadOid");
  if (!/^[0-9a-f]{40}$/i.test(expectedHeadOid)) {
    throw new GraphQLExecutionError(
      "expectedHeadOid must be a 40 character hexadecimal commit OID.",
      "INVALID_ARGUMENT",
    );
  }
  if (expectedHeadOid.toLowerCase() !== head.sha.toLowerCase()) {
    throw new GraphQLExecutionError(
      `Branch ${truncatedIdentifier(branchName)} is at ${head.sha} but expected ${expectedHeadOid}.`,
      "STALE_DATA",
    );
  }

  const messageInput = optionalObject(input, "message");
  if (!messageInput) {
    throw new GraphQLExecutionError("CreateCommitOnBranchInput.message is required.", "INVALID_ARGUMENT");
  }
  const headline = requireString(messageInput, "headline", "message.headline");
  const body = optionalString(messageInput, "body");

  const rawFileChanges = input.fileChanges;
  if (
    rawFileChanges !== undefined &&
    rawFileChanges !== null &&
    (typeof rawFileChanges !== "object" || Array.isArray(rawFileChanges))
  ) {
    throw new GraphQLExecutionError(
      "CreateCommitOnBranchInput.fileChanges must be an input object.",
      "INVALID_ARGUMENT",
    );
  }
  const fileChanges = (rawFileChanges ?? undefined) as Record<string, unknown> | undefined;
  for (const key of ["additions", "deletions"]) {
    const value = fileChanges?.[key];
    if (value !== undefined && value !== null && !Array.isArray(value)) {
      throw new GraphQLExecutionError(
        `CreateCommitOnBranchInput.fileChanges.${key} must be a list.`,
        "INVALID_ARGUMENT",
      );
    }
  }
  const additions = Array.isArray(fileChanges?.additions) ? fileChanges.additions : [];
  const deletions = Array.isArray(fileChanges?.deletions) ? fileChanges.deletions : [];
  if (additions.length + deletions.length > MAX_COMMIT_FILE_CHANGES) {
    throw new GraphQLExecutionError(
      `The file changes name ${additions.length + deletions.length} files, which exceeds the maximum allowed file count of ${MAX_COMMIT_FILE_CHANGES}.`,
      "INVALID_ARGUMENT",
    );
  }

  const entries = new Map<string, TreeEntry>();
  const originalPaths = new Set<string>();
  for (const [path, entry] of flattenTree(ctx.gh, repo.id, head.tree_sha).blobs) {
    entries.set(path, { mode: entry.mode, type: entry.type, sha: entry.sha, size: entry.size });
    originalPaths.add(path);
  }

  const added: string[] = [];
  const modified: string[] = [];
  const removed: string[] = [];
  const seenPaths = new Set<string>();
  const changedPaths: string[] = [];
  for (const deletion of deletions) {
    if (!deletion || typeof deletion !== "object" || Array.isArray(deletion)) {
      throw new GraphQLExecutionError("Each deletion must be an object with a path.", "INVALID_ARGUMENT");
    }
    const path = safeRelativePath((deletion as Record<string, unknown>).path);
    if (seenPaths.has(path)) {
      throw new GraphQLExecutionError(
        `File path "${truncatedIdentifier(path)}" appears more than once in the file changes.`,
        "UNPROCESSABLE",
      );
    }
    seenPaths.add(path);
    changedPaths.push(path);
    // A deletion must name a path in the base tree, so a missing path is rejected instead of silently ignored while
    // the branch still moves to a new commit.
    if (!originalPaths.has(path)) {
      throw new GraphQLExecutionError(
        `File path "${truncatedIdentifier(path)}" does not exist in the tree at expectedHeadOid.`,
        "UNPROCESSABLE",
      );
    }
    entries.delete(path);
    removed.push(path);
  }

  const contentsByPath = new Map<string, Buffer>();
  for (const addition of additions) {
    if (!addition || typeof addition !== "object" || Array.isArray(addition)) {
      throw new GraphQLExecutionError("Each addition must be an object with a path and contents.", "INVALID_ARGUMENT");
    }
    const record = addition as Record<string, unknown>;
    const path = safeRelativePath(record.path);
    if (seenPaths.has(path)) {
      throw new GraphQLExecutionError(
        `File path "${truncatedIdentifier(path)}" appears more than once in the file changes.`,
        "UNPROCESSABLE",
      );
    }
    seenPaths.add(path);
    const contents = decodeBase64Contents(ctx, record.contents, path);
    changedPaths.push(path);
    contentsByPath.set(path, contents);
    // Updating an existing entry keeps its mode, so an executable or symlink stays one, while a new file starts as a
    // regular non-executable blob, matching the REST contents route.
    const existing = entries.get(path);
    const mode = existing && existing.type === "blob" ? existing.mode : "100644";
    entries.set(path, { mode, type: "blob", sha: "", size: contents.byteLength });
  }

  // The whole set of paths the commit will hold, including every parent directory the planner generates for a flat
  // name, is admitted against the shared writer budget before a blob is stored or a tree is built, so a request that
  // names more entries than a tree walk could expand leaves nothing behind.
  try {
    assertGeneratedPathBudget(entries.keys());
  } catch (error) {
    if (error instanceof ApiError) throw new GraphQLExecutionError(error.message, "UNPROCESSABLE");
    throw error;
  }

  // Adding or removing a workflow file needs the Workflows permission, exactly like the REST contents routes, and the
  // refusal has to happen before any blob, tree, or commit is persisted.
  assertWorkflowWrite(ctx, repo, changedPaths);

  // Validate the resulting tree and the branch protection rules before any blob or commit is persisted.
  const plan = planTree(entries);
  try {
    assertBranchUpdateAllowed(ctx.gh, actor, repo, branchName, { currentSha: head.sha, parentCount: 1 });
  } catch (error) {
    if (error instanceof ApiError) {
      throw new GraphQLExecutionError(error.message, "BRANCH_PROTECTION_RULE_VIOLATION");
    }
    throw error;
  }

  for (const [path, contents] of contentsByPath) {
    const blob = findOrCreateBlob(ctx.gh, repo.id, contents);
    entries.get(path)!.sha = blob.sha;
    if (originalPaths.has(path)) modified.push(path);
    else added.push(path);
  }

  const tree = writeTree(ctx.gh, repo.id, plan);
  const now = timestamp();
  const identity = {
    name: actor.name ?? actor.login,
    email: actor.email ?? `${actor.login}@users.noreply.github.com`,
  };

  const saved = findOrCreateCommit(ctx.gh, repo.id, {
    message: body ? `${headline}\n\n${body}` : headline,
    author_name: identity.name,
    author_email: identity.email,
    author_date: now,
    committer_name: "GitHub",
    committer_email: "noreply@github.com",
    committer_date: now,
    tree_sha: tree.sha,
    parent_shas: [head.sha],
    user_id: actor.id,
  });

  const fullRef = `refs/heads/${branchName}`;
  const existingRef = ctx.gh.refs.findBy("repo_id", repo.id).find((candidate) => candidate.ref === fullRef);
  if (existingRef) {
    ctx.gh.refs.update(existingRef.id, { sha: saved.sha });
  } else {
    ctx.gh.refs.insert({
      repo_id: repo.id,
      ref: fullRef,
      sha: saved.sha,
      node_id: "",
    } as Omit<GitHubRef, "id" | "created_at" | "updated_at">);
  }

  const branch = ctx.gh.branches.findBy("repo_id", repo.id).find((candidate) => candidate.name === branchName);
  if (branch) ctx.gh.branches.update(branch.id, { sha: saved.sha });
  ctx.gh.repos.update(repo.id, { pushed_at: now });

  const updatedRef = ctx.gh.refs.findBy("repo_id", repo.id).find((candidate) => candidate.ref === fullRef);

  const dispatchPush = ctx.webhooks.dispatch(
    "push",
    undefined,
    {
      ref: fullRef,
      before: head.sha,
      after: saved.sha,
      repository: formatRepo(ctx.gh.repos.get(repo.id)!, ctx.gh, ctx.baseUrl),
      sender: formatUser(actor, ctx.baseUrl),
      commits: [
        {
          id: saved.sha,
          message: saved.message,
          timestamp: saved.committer_date,
          author: { name: saved.author_name, email: saved.author_email },
          added,
          removed,
          modified,
        },
      ],
    },
    ownerLoginOf(ctx.gh, repo),
    repo.name,
  );
  // Delivery is best effort and must not stall the mutation, matching the REST write routes.
  void dispatchPush.catch(() => undefined);

  return {
    __typename: "CreateCommitOnBranchPayload",
    clientMutationId: mutationId,
    commit: commitNode(saved, repo),
    ref: updatedRef ? refNode(updatedRef, repo) : null,
  };
}

/**
 * The offset a new comment takes in its conversation's `comments` connection, which lists issue comments in id order,
 * so the returned edge cursor works with `comments(after:)` the way the connection's own cursors do. A new comment gets
 * the highest id, so its offset is the number of comments already in the conversation.
 *
 * The count comes from the conversation's own index rather than a scan of every comment in the repository, and the
 * membership is the one the `Issue.comments` and `PullRequest.comments` connections use: an issue comment filed under
 * the conversation number, or one attached to the pull request itself. Each row the count examines is charged, so a
 * request that repeats the mutation cannot walk a large conversation for free, and nothing is charged for comments the
 * conversation does not hold. `addComment` reads this before it writes anything, so an exhausted budget stops the
 * mutation before it persists the comment, updates counters, or queues webhooks.
 */
function nextConversationCommentIndex(
  ctx: ExecutionContext,
  repoId: number,
  number: number,
  pullRequest: boolean,
): number {
  const counted = new Set<number>();
  const visit = (candidates: Iterable<GitHubComment>): void => {
    for (const candidate of candidates) {
      chargeResolverWork(ctx, 1);
      if (candidate.repo_id !== repoId || candidate.comment_type !== "issue") continue;
      const inConversation = pullRequest
        ? candidate.pull_number === number || (candidate.issue_number === number && candidate.pull_number === null)
        : candidate.issue_number === number && candidate.pull_number === null;
      if (inConversation) counted.add(candidate.id);
    }
  };
  visit(ctx.gh.comments.iterateBy("issue_number", number));
  if (pullRequest) visit(ctx.gh.comments.iterateBy("pull_number", number));
  return counted.size;
}

function addComment(_parent: unknown, args: Record<string, unknown>, ctx: ExecutionContext) {
  const input = requireInput(args, "input");
  const mutationId = clientMutationIdOf(input, ctx);
  const subjectId = requireString(input, "subjectId", "AddCommentInput.subjectId");
  const body = requireString(input, "body", "AddCommentInput.body");

  const decoded = decodeNodeId(subjectId);
  if (!decoded)
    throw new GraphQLExecutionError(
      `Could not resolve to a node with the global id of "${truncatedIdentifier(subjectId)}".`,
      "NOT_FOUND",
    );
  const nodeDescription = `node with the global id of "${truncatedIdentifier(subjectId)}"`;

  if (decoded.type === "Issue") {
    const issue = ctx.gh.issues.get(decoded.numericId);
    const repo = issue ? ctx.gh.repos.get(issue.repo_id) : null;
    // A pull request keeps a backing issue row under the pull request's number, but that row is not an Issue node:
    // `node(id:)` resolves it to null and `closeIssue`/`reopenIssue` refuse it, so commenting on it is refused here too
    // instead of writing a comment the pull request's conversation never shows as a pull request comment.
    if (!issue || !repo || issue.is_pull_request) {
      throw new GraphQLExecutionError(
        `Could not resolve to a node with the global id of "${truncatedIdentifier(subjectId)}".`,
        "NOT_FOUND",
      );
    }
    assertRepoVisible(ctx, repo, nodeDescription);
    const actor = assertCanWrite(ctx, repo, "issues", nodeDescription);
    // An issue conversation in a repository with issues disabled answers 404 after the same checks, while commenting
    // on a pull request below stays allowed.
    assertIssuesEnabled(repo);
    const cursor = encodeCursor(nextConversationCommentIndex(ctx, repo.id, issue.number, false));
    const comment = ctx.gh.comments.insert({
      node_id: "",
      repo_id: repo.id,
      issue_number: issue.number,
      pull_number: null,
      commit_sha: null,
      body,
      user_id: actor.id,
      in_reply_to_id: null,
      path: null,
      position: null,
      line: null,
      side: null,
      subject_type: null,
      comment_type: "issue",
      review_id: null,
    } as Parameters<typeof ctx.gh.comments.insert>[0]);
    ctx.gh.comments.update(comment.id, { node_id: generateNodeId("IssueComment", comment.id) });
    ctx.gh.issues.update(issue.id, { comments: issue.comments + 1 });
    const stored = ctx.gh.comments.get(comment.id)!;
    // Publish the persisted issue row, the same snapshot the REST route sends, instead of the pre-update object.
    void dispatchIssueCommentWebhook(
      ctx.webhooks,
      ctx.gh,
      repo,
      ctx.gh.issues.get(issue.id)!,
      stored,
      actor,
      ctx.baseUrl,
    );
    return {
      __typename: "AddCommentPayload",
      clientMutationId: mutationId,
      subject: issueNode(ctx.gh.issues.get(issue.id)!, repo),
      commentEdge: {
        __typename: "IssueCommentEdge",
        cursor,
        node: commentNode(stored),
      },
    };
  }

  if (decoded.type === "PullRequest") {
    const pr = ctx.gh.pullRequests.get(decoded.numericId);
    const repo = pr ? ctx.gh.repos.get(pr.repo_id) : null;
    if (!pr || !repo) {
      throw new GraphQLExecutionError(
        `Could not resolve to a node with the global id of "${truncatedIdentifier(subjectId)}".`,
        "NOT_FOUND",
      );
    }
    assertRepoVisible(ctx, repo, nodeDescription);
    const actor = assertCommentWrite(ctx, repo, nodeDescription);
    const cursor = encodeCursor(nextConversationCommentIndex(ctx, repo.id, pr.number, true));
    const comment = ctx.gh.comments.insert({
      node_id: "",
      repo_id: repo.id,
      issue_number: pr.number,
      pull_number: null,
      commit_sha: null,
      body,
      user_id: actor.id,
      in_reply_to_id: null,
      path: null,
      position: null,
      line: null,
      side: null,
      subject_type: null,
      comment_type: "issue",
      review_id: null,
    } as Parameters<typeof ctx.gh.comments.insert>[0]);
    ctx.gh.comments.update(comment.id, { node_id: generateNodeId("IssueComment", comment.id) });
    ctx.gh.pullRequests.update(pr.id, { comments: pr.comments + 1 });
    const stored = ctx.gh.comments.get(comment.id)!;
    const issueRow = ctx.gh.issues.findBy("repo_id", repo.id).find((candidate) => candidate.number === pr.number);
    if (issueRow) {
      ctx.gh.issues.update(issueRow.id, { comments: issueRow.comments + 1 });
      // The REST issue comment route publishes this comment against the pull request's issue row, so both APIs send
      // the same issue object in the payload.
      void dispatchIssueCommentWebhook(
        ctx.webhooks,
        ctx.gh,
        repo,
        ctx.gh.issues.get(issueRow.id)!,
        stored,
        actor,
        ctx.baseUrl,
      );
    }
    return {
      __typename: "AddCommentPayload",
      clientMutationId: mutationId,
      subject: pullRequestNode(ctx.gh.pullRequests.get(pr.id)!, repo),
      commentEdge: {
        __typename: "IssueCommentEdge",
        cursor,
        node: commentNode(stored),
      },
    };
  }

  throw new GraphQLExecutionError("addComment supports issue and pull request nodes.", "UNSUPPORTED");
}

function repositoryFromNodeId(ctx: ExecutionContext, id: string, description: string): GitHubRepo {
  const decoded = decodeNodeId(id);
  const repo = decoded?.type === "Repository" ? ctx.gh.repos.get(decoded.numericId) : null;
  if (!repo) throw new GraphQLExecutionError(`Could not resolve to a ${description}.`, "NOT_FOUND");
  return repo;
}

/**
 * A repository the caller cannot see has to answer exactly like one that does not exist. The permission helpers report
 * an installation credential outside a private repository's access scope as forbidden, which would otherwise reveal
 * that the repository exists, so visibility is checked first and later permission errors keep their own meaning.
 */
function assertRepoVisible(ctx: ExecutionContext, repo: GitHubRepo, description: string): void {
  if (canAccessRepo(ctx.gh, ctx.authUser, repo)) return;
  throw new GraphQLExecutionError(`Could not resolve to a ${description}.`, "NOT_FOUND");
}

/**
 * REST answers 404 for an issue in a repository with issues disabled, after the same visibility and write checks, so
 * the issue mutations refuse it at the same point instead of succeeding where REST does not. Pull request
 * conversations stay writable, which is why callers only apply this to issues themselves.
 */
function assertIssuesEnabled(repo: GitHubRepo): void {
  if (repo.has_issues === false) {
    throw new GraphQLExecutionError("Issues are disabled for this repository", "NOT_FOUND");
  }
}

/**
 * Records an issue timeline event exactly as the REST issue routes do, so `GET /repos/{owner}/{repo}/issues/{n}/events`
 * reports a state change that arrived through GraphQL. The stored row carries the same fields and node id the REST
 * insertion writes.
 */
function insertIssueEvent(
  gh: ExecutionContext["gh"],
  repo: GitHubRepo,
  issueNumber: number,
  event: string,
  actorId: number,
): void {
  const row = gh.issueEvents.insert({
    node_id: "",
    repo_id: repo.id,
    issue_number: issueNumber,
    event,
    actor_id: actorId,
    commit_id: null,
    commit_url: null,
    label_name: null,
    assignee_id: null,
    milestone_title: null,
    rename: null,
  } as Omit<GitHubIssueEvent, "id" | "created_at" | "updated_at">);
  gh.issueEvents.update(row.id, { node_id: generateNodeId("IssueEvent", row.id) });
}

/**
 * Resolves a GraphQL node id to the row it names when the id decodes to `expectedType` and `resolve` recognizes the
 * row, and null otherwise. An id the caller cannot resolve names the same kind of missing resource `node(id:)` answers
 * null for, so callers report it as NOT_FOUND. Each id costs one unit of resolver work, which callers only reach after
 * their visibility and authorization checks.
 */
function resolveNodeIdOf<T>(
  ctx: ExecutionContext,
  id: string,
  expectedType: string,
  resolve: (numericId: number) => T | null,
): T | null {
  chargeResolverWork(ctx, 1);
  const decoded = decodeNodeId(id);
  return decoded?.type === expectedType ? resolve(decoded.numericId) : null;
}

/** Reads one optional node id input, which has to be a string when it is present. */
function optionalNodeId(source: Record<string, unknown>, key: string, label: string): string | null {
  const value = source[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new GraphQLExecutionError(`${label} must be a node id.`, "INVALID_ARGUMENT");
  }
  return value;
}

/**
 * Reads an optional list of node id inputs and resolves each one, preserving input order. The REST issue routes
 * reject a label or milestone that belongs to another repository and an assignee that names no user, so an
 * unresolvable id answers NOT_FOUND the way `node(id:)` does instead of silently dropping the relation.
 */
function resolveNodeIdList<T>(
  ctx: ExecutionContext,
  source: Record<string, unknown>,
  key: string,
  label: string,
  expectedType: string,
  resolve: (numericId: number) => T | null,
): T[] {
  const raw = source[key];
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new GraphQLExecutionError(`${label} must be a list of node ids.`, "INVALID_ARGUMENT");
  }
  const values: T[] = [];
  for (const id of raw) {
    if (typeof id !== "string") {
      throw new GraphQLExecutionError(`${label} must be a list of node ids.`, "INVALID_ARGUMENT");
    }
    const value = resolveNodeIdOf(ctx, id, expectedType, resolve);
    if (!value) {
      throw new GraphQLExecutionError(
        `Could not resolve to a node with the global id of "${truncatedIdentifier(id)}".`,
        "NOT_FOUND",
      );
    }
    values.push(value);
  }
  return values;
}

function createIssue(_parent: unknown, args: Record<string, unknown>, ctx: ExecutionContext) {
  const input = requireInput(args, "input");
  const mutationId = clientMutationIdOf(input, ctx);
  const repositoryId = requireString(input, "repositoryId", "CreateIssueInput.repositoryId");
  const title = requireString(input, "title", "CreateIssueInput.title");
  const body = optionalString(input, "body");

  const description = `Repository with the global id '${truncatedIdentifier(repositoryId)}'`;
  const repo = repositoryFromNodeId(ctx, repositoryId, description);
  // Authorize before reporting any repository state, so an inaccessible private repository answers exactly like a
  // repository that does not exist instead of disclosing that issues are disabled there.
  assertRepoVisible(ctx, repo, description);
  const actor = assertCanWrite(ctx, repo, "issues", description);
  assertIssuesEnabled(repo);

  // Relations are resolved only after the caller is known to write issues in a visible repository, so a rejected
  // caller never spends resolver work on label, assignee, or milestone lookups. Labels and milestones have to belong
  // to this repository, and an assignee has to name a user, which is the validation the REST issue route applies.
  const labelIds = [
    ...new Set(
      resolveNodeIdList(ctx, input, "labelIds", "CreateIssueInput.labelIds", "Label", (id) => {
        const label = ctx.gh.labels.get(id);
        return label && label.repo_id === repo.id ? label : null;
      }).map((label) => label.id),
    ),
  ];
  const assigneeIds = resolveNodeIdList(ctx, input, "assigneeIds", "CreateIssueInput.assigneeIds", "User", (id) => {
    const user = ctx.gh.users.get(id);
    return user && user.type === "User" ? user : null;
  }).map((user) => user.id);
  // A supplied milestone id is always charged and validated, even when it is an empty string, which `?` would treat
  // as absent and silently drop the way an omitted id is dropped.
  const milestoneId = optionalNodeId(input, "milestoneId", "CreateIssueInput.milestoneId");
  const milestone =
    milestoneId === null
      ? null
      : resolveNodeIdOf(ctx, milestoneId, "Milestone", (id) => {
          const row = ctx.gh.milestones.get(id);
          return row && row.repo_id === repo.id ? row : null;
        });
  if (milestoneId !== null && !milestone) {
    throw new GraphQLExecutionError(
      `Could not resolve to a node with the global id of "${truncatedIdentifier(milestoneId)}".`,
      "NOT_FOUND",
    );
  }

  const issue = ctx.gh.issues.insert({
    node_id: "",
    number: getNextIssueNumber(ctx.gh, repo.id),
    repo_id: repo.id,
    title,
    body,
    state: "open",
    state_reason: null,
    locked: false,
    active_lock_reason: null,
    user_id: actor.id,
    assignee_ids: assigneeIds,
    label_ids: labelIds,
    milestone_id: milestone ? milestone.id : null,
    comments: 0,
    closed_at: null,
    closed_by_id: null,
    is_pull_request: false,
  } as Parameters<typeof ctx.gh.issues.insert>[0]);
  ctx.gh.issues.update(issue.id, { node_id: generateNodeId("Issue", issue.id) });
  ctx.gh.repos.update(repo.id, { open_issues_count: repo.open_issues_count + 1 });
  // The REST issue route records the same `opened` event in the issue timeline before publishing the webhook.
  insertIssueEvent(ctx.gh, repo, issue.number, "opened", actor.id);
  // The REST issue route publishes `issues/opened` for the same change, with the same payload.
  void dispatchIssueWebhook(ctx.webhooks, ctx.gh, repo, ctx.gh.issues.get(issue.id)!, "opened", actor, ctx.baseUrl);

  return {
    __typename: "CreateIssuePayload",
    clientMutationId: mutationId,
    issue: issueNode(issue, repo),
  };
}

/**
 * Maps the GraphQL `IssueClosedStateReason` input onto the stored reason. Returns undefined when the input omits a
 * reason, so closing an already closed issue preserves the reason REST would keep.
 */
function closedStateReason(input: Record<string, unknown>): "completed" | "not_planned" | undefined {
  const raw = input.stateReason;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new GraphQLExecutionError(`Argument "stateReason" must be a string.`, "INVALID_ARGUMENT");
  }
  switch (raw.toUpperCase()) {
    case "COMPLETED":
      return "completed";
    case "NOT_PLANNED":
      return "not_planned";
    default:
      throw new GraphQLExecutionError(
        `Argument "stateReason" must be COMPLETED or NOT_PLANNED, but it was "${raw}".`,
        "INVALID_ARGUMENT",
      );
  }
}

function setIssueState(state: "open" | "closed") {
  return (_parent: unknown, args: Record<string, unknown>, ctx: ExecutionContext) => {
    const input = requireInput(args, "input");
    const mutationId = clientMutationIdOf(input, ctx);
    const issueId = requireString(input, "issueId", "issueId");
    const description = `node with the global id of "${truncatedIdentifier(issueId)}"`;
    const decoded = decodeNodeId(issueId);
    const issue = decoded?.type === "Issue" ? ctx.gh.issues.get(decoded.numericId) : null;
    const repo = issue ? ctx.gh.repos.get(issue.repo_id) : null;
    // A pull request keeps a backing issue row under the pull request's number, but that row is not an Issue node,
    // which `node(id:)` refuses. The state mutations refuse it the same way instead of closing the row, decrementing
    // the repository's open issue count, and leaving the pull request itself open.
    if (!issue || !repo || issue.is_pull_request) {
      throw new GraphQLExecutionError(
        `Could not resolve to a node with the global id of "${truncatedIdentifier(issueId)}".`,
        "NOT_FOUND",
      );
    }
    assertRepoVisible(ctx, repo, description);
    const actor = assertCanWrite(ctx, repo, "issues", description);
    assertIssuesEnabled(repo);

    // REST PATCH always rewrites the issue row, which refreshes its updated timestamp, so a repeated close or reopen
    // stamps a new one too. Only a real transition changes the open count, the event timeline, and the webhooks, so a
    // repeated state keeps those. A repeated close still applies an explicitly requested state reason, the one field
    // REST writes without a transition.
    const requestedReason = state === "closed" ? closedStateReason(input) : undefined;
    if (issue.state === state) {
      const patch: Partial<GitHubIssue> = requestedReason === undefined ? {} : { state_reason: requestedReason };
      const updated = ctx.gh.issues.update(issue.id, patch) as GitHubIssue;
      return {
        __typename: state === "closed" ? "CloseIssuePayload" : "ReopenIssuePayload",
        clientMutationId: mutationId,
        issue: issueNode(updated, repo),
      };
    }

    const closing = state === "closed";
    // A transition stamps the closer and the closed time when it closes the issue and clears both when it reopens,
    // matching the REST issue route so the REST view never reports a closer on an open issue.
    const updated = ctx.gh.issues.update(issue.id, {
      state,
      state_reason: closing ? (requestedReason ?? "completed") : "reopened",
      closed_at: closing ? timestamp() : null,
      closed_by_id: closing ? actor.id : null,
    }) as GitHubIssue;

    const delta = closing ? -1 : 1;
    ctx.gh.repos.update(repo.id, { open_issues_count: Math.max(0, repo.open_issues_count + delta) });
    // The REST issue route records the same transition in the issue timeline and publishes the same webhook, so
    // `GET /issues/{n}/events` reports a change written through GraphQL too.
    insertIssueEvent(ctx.gh, repo, updated.number, closing ? "closed" : "reopened", actor.id);
    void dispatchIssueWebhook(
      ctx.webhooks,
      ctx.gh,
      repo,
      ctx.gh.issues.get(updated.id)!,
      closing ? "closed" : "reopened",
      actor,
      ctx.baseUrl,
    );

    return {
      __typename: closing ? "CloseIssuePayload" : "ReopenIssuePayload",
      clientMutationId: mutationId,
      issue: issueNode(updated, repo),
    };
  };
}

export const mutationFields: Record<string, FieldDefinition> = {
  createCommitOnBranch: {
    type: "CreateCommitOnBranchPayload",
    args: { input: { type: "CreateCommitOnBranchInput!" } },
    resolve: createCommitOnBranch,
  },
  addComment: {
    type: "AddCommentPayload",
    args: { input: { type: "AddCommentInput!" } },
    resolve: addComment,
  },
  createIssue: {
    type: "CreateIssuePayload",
    args: { input: { type: "CreateIssueInput!" } },
    resolve: createIssue,
  },
  closeIssue: {
    type: "CloseIssuePayload",
    args: { input: { type: "CloseIssueInput!" } },
    resolve: setIssueState("closed"),
  },
  reopenIssue: {
    type: "ReopenIssuePayload",
    args: { input: { type: "ReopenIssueInput!" } },
    resolve: setIssueState("open"),
  },
};

const clientMutationId = { clientMutationId: { type: "String" } };

export const mutationTypes: Record<string, ObjectTypeDefinition> = {
  CreateCommitOnBranchPayload: {
    kind: "object",
    fields: { ...clientMutationId, commit: { type: "Commit" }, ref: { type: "Ref" } },
  },
  AddCommentPayload: {
    kind: "object",
    fields: {
      ...clientMutationId,
      subject: { type: "Node" },
      commentEdge: { type: "IssueCommentEdge" },
    },
  },
  CreateIssuePayload: {
    kind: "object",
    fields: { ...clientMutationId, issue: { type: "Issue" } },
  },
  CloseIssuePayload: {
    kind: "object",
    fields: { ...clientMutationId, issue: { type: "Issue" } },
  },
  ReopenIssuePayload: {
    kind: "object",
    fields: { ...clientMutationId, issue: { type: "Issue" } },
  },
};
