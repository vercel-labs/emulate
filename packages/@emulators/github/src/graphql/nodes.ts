import type { GitHubStore } from "../store.js";
import type {
  GitHubBlob,
  GitHubComment,
  GitHubCommit,
  GitHubIssue,
  GitHubLabel,
  GitHubOrg,
  GitHubPullRequest,
  GitHubRef,
  GitHubRelease,
  GitHubRepo,
  GitHubReview,
  GitHubTag,
  GitHubTree,
  GitHubUser,
} from "../entities.js";
import { generateNodeId } from "../helpers.js";

export interface ConnectionArgs {
  first?: number | null;
  after?: string | null;
  last?: number | null;
  before?: string | null;
}

export const DEFAULT_PAGE_SIZE = 30;
export const MAX_PAGE_SIZE = 100;

export function encodeCursor(index: number): string {
  return Buffer.from(`cursor:${index}`).toString("base64");
}

/** Longest encoded cursor accepted. A cursor encodes a small offset, so it is far shorter than this. */
export const MAX_CURSOR_LENGTH = 64;

export function decodeCursor(cursor: string | null | undefined): number | null {
  if (!cursor) return null;
  // The length is checked before the value is decoded, so an oversized cursor costs nothing and answers the way any
  // other cursor this server did not issue does.
  if (cursor.length > MAX_CURSOR_LENGTH) return null;
  const decoded = Buffer.from(cursor, "base64").toString("utf8");
  const match = /^cursor:(\d+)$/.exec(decoded);
  if (!match) return null;
  return Number.parseInt(match[1]!, 10);
}

function clampPageSize(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_PAGE_SIZE;
  return Math.max(0, Math.min(MAX_PAGE_SIZE, Math.trunc(value)));
}

export interface Page<T> {
  items: T[];
  start: number;
  end: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

/** Applies cursor pagination to an in-memory list. Cursors are offsets, as they are for a stable store like this one. */
export function paginate<T>(items: T[], args: ConnectionArgs): Page<T> {
  const afterIndex = decodeCursor(args.after);
  const beforeIndex = decodeCursor(args.before);

  let start = afterIndex === null ? 0 : Math.min(afterIndex + 1, items.length);
  let end = beforeIndex === null ? items.length : Math.min(beforeIndex, items.length);
  if (end < start) end = start;

  if (typeof args.last === "number" && Number.isFinite(args.last) && args.first === undefined) {
    const size = clampPageSize(args.last);
    start = Math.max(start, end - size);
  } else {
    end = Math.min(end, start + clampPageSize(args.first));
  }

  return {
    items: items.slice(start, end),
    start,
    end,
    hasNextPage: end < items.length,
    hasPreviousPage: start > 0,
  };
}

export function buildConnection(
  typeName: string,
  edgeTypeName: string,
  nodes: Array<Record<string, unknown>>,
  args: ConnectionArgs,
): Record<string, unknown> {
  const page = paginate(nodes, args);
  const edges = page.items.map((node, offset) => ({
    __typename: edgeTypeName,
    cursor: encodeCursor(page.start + offset),
    node,
  }));

  return {
    __typename: typeName,
    totalCount: nodes.length,
    nodes: page.items,
    edges,
    pageInfo: {
      __typename: "PageInfo",
      hasNextPage: page.hasNextPage,
      hasPreviousPage: page.hasPreviousPage,
      startCursor: edges.length > 0 ? edges[0]!.cursor : null,
      endCursor: edges.length > 0 ? edges[edges.length - 1]!.cursor : null,
    },
  };
}

export function userNode(user: GitHubUser): Record<string, unknown> {
  return {
    ...user,
    __typename: user.type === "Organization" ? "Organization" : user.type === "Bot" ? "Bot" : "User",
    entity: user,
    id: user.node_id || generateNodeId(user.type === "Bot" ? "Bot" : "User", user.id),
  };
}

/**
 * A user row resolved where the schema declares `User`, such as `viewer` or `GitActor.user`. A bot row keeps its own
 * node id, so `node(id:)` still answers with the Bot, but is typed as `User` here so every `User` field selection the
 * schema accepts at that position resolves instead of failing on a field the Bot type lacks.
 */
export function userTypedNode(user: GitHubUser): Record<string, unknown> {
  const node = userNode(user);
  return user.type === "Bot" ? { ...node, __typename: "User" } : node;
}

export function tagNode(tag: GitHubTag, repo: GitHubRepo): Record<string, unknown> {
  return {
    ...tag,
    __typename: "Tag",
    entity: tag,
    repository: repo,
    id: tag.node_id || generateNodeId("Tag", tag.id),
  };
}

export function organizationNode(org: GitHubOrg): Record<string, unknown> {
  return {
    ...org,
    __typename: "Organization",
    entity: org,
    id: org.node_id || generateNodeId("Organization", org.id),
  };
}

export function repositoryNode(repo: GitHubRepo): Record<string, unknown> {
  return {
    ...repo,
    __typename: "Repository",
    entity: repo,
    id: repo.node_id || generateNodeId("Repository", repo.id),
  };
}

export function issueNode(issue: GitHubIssue, repo: GitHubRepo): Record<string, unknown> {
  return {
    ...issue,
    __typename: "Issue",
    entity: issue,
    repository: repo,
    id: issue.node_id || generateNodeId("Issue", issue.id),
  };
}

export function pullRequestNode(pr: GitHubPullRequest, repo: GitHubRepo): Record<string, unknown> {
  return {
    ...pr,
    __typename: "PullRequest",
    entity: pr,
    repository: repo,
    id: pr.node_id || generateNodeId("PullRequest", pr.id),
  };
}

export function labelNode(label: GitHubLabel): Record<string, unknown> {
  return {
    ...label,
    __typename: "Label",
    entity: label,
    id: label.node_id || generateNodeId("Label", label.id),
  };
}

export function releaseNode(release: GitHubRelease): Record<string, unknown> {
  return {
    ...release,
    __typename: "Release",
    entity: release,
    id: release.node_id || generateNodeId("Release", release.id),
  };
}

export function commentNode(comment: GitHubComment): Record<string, unknown> {
  return {
    ...comment,
    __typename: "IssueComment",
    entity: comment,
    id: comment.node_id || generateNodeId("IssueComment", comment.id),
  };
}

export function reviewNode(review: GitHubReview): Record<string, unknown> {
  return {
    ...review,
    __typename: "PullRequestReview",
    entity: review,
    id: review.node_id || generateNodeId("PullRequestReview", review.id),
  };
}

export function commitNode(commit: GitHubCommit, repo: GitHubRepo): Record<string, unknown> {
  return {
    ...commit,
    __typename: "Commit",
    entity: commit,
    repository: repo,
    id: commit.node_id || generateNodeId("Commit", commit.id),
  };
}

export function pullRequestCommitNode(commit: GitHubCommit, repo: GitHubRepo): Record<string, unknown> {
  return {
    ...commit,
    __typename: "PullRequestCommit",
    entity: commit,
    repository: repo,
    id: generateNodeId("PullRequestCommit", commit.id),
  };
}

export function blobNode(blob: GitHubBlob, repo: GitHubRepo): Record<string, unknown> {
  return {
    ...blob,
    __typename: "Blob",
    entity: blob,
    repository: repo,
    id: blob.node_id || generateNodeId("Blob", blob.id),
  };
}

export function treeNode(tree: GitHubTree, repo: GitHubRepo): Record<string, unknown> {
  return {
    ...tree,
    __typename: "Tree",
    entity: tree,
    repository: repo,
    id: tree.node_id || generateNodeId("Tree", tree.id),
  };
}

export function refNode(ref: GitHubRef, repo: GitHubRepo): Record<string, unknown> {
  return {
    ...ref,
    __typename: "Ref",
    entity: ref,
    repository: repo,
    id: ref.node_id || generateNodeId("Ref", ref.id),
  };
}

export function ownerNode(gh: GitHubStore, ownerId: number, ownerType: "User" | "Organization") {
  if (ownerType === "Organization") {
    const org = gh.orgs.get(ownerId);
    return org ? organizationNode(org) : null;
  }
  const user = gh.users.get(ownerId);
  return user ? userNode(user) : null;
}

/**
 * Encoders that write a shorter prefix than the GraphQL type name for the same stored row. Organizations are
 * seeded with an `Org` node id while the organization node falls back to `Organization`, so both prefixes name an
 * Organization and `node(id:)` resolves either one.
 */
const NODE_TYPE_ALIASES: Record<string, string> = { Org: "Organization" };

/** Longest node id the decoder accepts, in characters. GitHub ids are far shorter, so a longer one is not one. */
export const MAX_NODE_ID_LENGTH = 128;

/** Decodes a node ID produced by `generateNodeId` back into its type and numeric ID. */
export function decodeNodeId(id: string): { type: string; numericId: number } | null {
  // The length is checked before the value is decoded, so an oversized id is refused without allocating its bytes.
  if (id.length > MAX_NODE_ID_LENGTH) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(id, "base64").toString("utf8");
  } catch {
    return null;
  }
  const match = /^0:([A-Za-z]+)(\d+)$/.exec(decoded);
  if (!match) return null;
  const prefix = match[1]!;
  return { type: NODE_TYPE_ALIASES[prefix] ?? prefix, numericId: Number.parseInt(match[2]!, 10) };
}

export function findRepo(gh: GitHubStore, owner: string, name: string): GitHubRepo | undefined {
  return gh.repos.findOneBy("full_name", `${owner}/${name}`);
}
