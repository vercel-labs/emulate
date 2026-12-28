import { AddressInfo } from "node:net";
import { createServer } from "node:http";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  Hono,
  Store,
  WebhookDispatcher,
  authMiddleware,
  createApiErrorHandler,
  createErrorHandler,
} from "@emulators/core";
import type { AuthUser, TokenMap } from "@emulators/core";
import { getGitHubStore, githubPlugin, seedFromConfig } from "../index.js";
import { findOrCreateBlob, findOrCreateCommit, findOrCreateTree } from "../git-helpers.js";
import { githubSchema } from "../graphql/schema.js";
import type {
  ExecutionContext,
  FieldDefinition,
  GraphQLResult,
  ObjectTypeDefinition,
  Schema,
} from "../graphql/executor.js";
import {
  execute,
  MAX_CONTENT_BYTES,
  MAX_FIELD_CONFLICT_COMPARISONS,
  MAX_INPUT_WORK,
  MAX_RESOLVER_WORK,
  MAX_RESPONSE_BYTES,
  MAX_VARIABLE_DEFINITIONS,
  RESPONSE_ENVELOPE_BYTES,
} from "../graphql/executor.js";
import { MAX_CLIENT_MUTATION_ID_BYTES, MAX_COMMIT_FILE_CHANGES } from "../graphql/mutations.js";
import { findFragmentCycles, MAX_DOCUMENT_VALIDATION_ERRORS, parseDocument, tokenize } from "../graphql/parser.js";
import { decodeNodeId, encodeCursor, MAX_NODE_ID_LENGTH } from "../graphql/nodes.js";
import type { FieldNode, InlineFragmentNode } from "../graphql/ast.js";

const base = "http://localhost:4000";

function createTestApp(options: { strictScopes?: boolean } = {}) {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map();
  tokenMap.set("test-token", { login: "octocat", id: 1, scopes: ["repo", "user"] });
  tokenMap.set("outsider-token", { login: "outsider", id: 2, scopes: ["repo"] });

  const app = new Hono();
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use("*", authMiddleware(tokenMap));
  githubPlugin.register(app as never, store, webhooks, base, tokenMap);
  githubPlugin.seed?.(store, base);
  seedFromConfig(store, base, {
    users: [
      { login: "octocat", name: "The Octocat", email: "octocat@example.com" },
      { login: "outsider", name: "Outsider" },
    ],
    orgs: [{ login: "acme", name: "Acme" }],
    repos: [
      { owner: "octocat", name: "hello-world", description: "A test repository" },
      { owner: "octocat", name: "secret", private: true },
      { owner: "acme", name: "project" },
    ],
    strict_scopes: options.strictScopes ?? false,
  });
  return { app, store, webhooks, tokenMap };
}

interface GraphQLResponse {
  status: number;
  body: {
    data?: Record<string, unknown> | null;
    errors?: Array<{
      message: string;
      type?: string;
      path?: Array<string | number>;
      locations?: Array<{ line: number; column: number }>;
    }>;
    message?: string;
  };
}

async function graphql(
  app: Hono,
  query: string,
  variables?: Record<string, unknown>,
  options: { token?: string | null; operationName?: string } = {},
): Promise<GraphQLResponse> {
  const token = options.token === undefined ? "test-token" : options.token;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await app.request(`${base}/graphql`, {
    method: "POST",
    headers,
    body: JSON.stringify({ query, variables, operationName: options.operationName }),
  });
  return { status: res.status, body: (await res.json()) as GraphQLResponse["body"] };
}

async function rest(app: Hono, path: string, init: RequestInit = {}, token = "test-token") {
  return app.request(`${base}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init.headers as Record<string, string> | undefined),
    },
  });
}

/** The node id of a branch Ref, read as the repository owner so private repositories resolve. */
async function branchRefId(app: Hono, owner: string, repo: string, branch: string): Promise<string> {
  const response = await graphql(
    app,
    `
      query ($owner: String!, $name: String!, $ref: String!) {
        repository(owner: $owner, name: $name) {
          ref(qualifiedName: $ref) {
            id
          }
        }
      }
    `,
    { owner, name: repo, ref: `refs/heads/${branch}` },
  );
  return (response.body.data as Record<string, any>).repository.ref.id as string;
}

async function branchHead(app: Hono, owner: string, repo: string, branch: string): Promise<string> {
  const res = await rest(app, `/repos/${owner}/${repo}/branches/${branch}`);
  const body = (await res.json()) as { commit: { sha: string } };
  return body.commit.sha;
}

async function createIssueRest(app: Hono, title: string, extra: Record<string, unknown> = {}) {
  const res = await rest(app, "/repos/octocat/hello-world/issues", {
    method: "POST",
    body: JSON.stringify({ title, body: `${title} body`, ...extra }),
  });
  return (await res.json()) as { number: number; id: number };
}

async function commitFile(
  app: Hono,
  owner: string,
  repoName: string,
  branch: string,
  path: string,
  content: string,
  token?: string,
) {
  const existing = await rest(app, `/repos/${owner}/${repoName}/contents/${path}?ref=${branch}`, {}, token);
  const sha = existing.status === 200 ? ((await existing.json()) as { sha: string }).sha : undefined;
  const response = await rest(
    app,
    `/repos/${owner}/${repoName}/contents/${path}`,
    {
      method: "PUT",
      body: JSON.stringify({
        message: `Update ${path}`,
        content: Buffer.from(content, "utf8").toString("base64"),
        ...(sha ? { sha } : {}),
        branch,
      }),
    },
    token,
  );
  expect(response.status).toBe(200);
}

async function createPullRequestFrom(app: Hono, owner: string, repoName: string, headRef: string) {
  const head = await branchHead(app, owner, repoName, "main");
  await rest(app, `/repos/${owner}/${repoName}/git/refs`, {
    method: "POST",
    body: JSON.stringify({ ref: `refs/heads/${headRef}`, sha: head }),
  });
  await commitFile(app, owner, repoName, headRef, "README.md", `# ${repoName}\n\n${headRef}\n`);
  const res = await rest(app, `/repos/${owner}/${repoName}/pulls`, {
    method: "POST",
    body: JSON.stringify({ title: `${headRef} work`, head: headRef, base: "main", body: `Implements ${headRef}` }),
  });
  return (await res.json()) as { number: number };
}

async function createPullRequest(app: Hono) {
  const head = await branchHead(app, "octocat", "hello-world", "main");
  await rest(app, "/repos/octocat/hello-world/git/refs", {
    method: "POST",
    body: JSON.stringify({ ref: "refs/heads/feature", sha: head }),
  });
  await commitFile(app, "octocat", "hello-world", "feature", "README.md", "# hello-world\n\nfeature work\n");
  const res = await rest(app, "/repos/octocat/hello-world/pulls", {
    method: "POST",
    body: JSON.stringify({ title: "Feature work", head: "feature", base: "main", body: "Implements the feature" }),
  });
  return (await res.json()) as { number: number };
}

/** Aliased selections that echo one scalar field enough times to pass the response size budget. */
function aliasSelections(fieldName: string, valueBytes: number): string {
  const count = Math.ceil(MAX_RESPONSE_BYTES / valueBytes) + 1;
  return Array.from({ length: count }, (_, index) => `alias${index}: ${fieldName}`).join(" ");
}

function expectNoErrors(response: GraphQLResponse) {
  expect(response.body.errors ?? []).toEqual([]);
}

/**
 * A failing nullable root mutation field keeps `data` and reports that field as null, so the response holds exactly one
 * null field next to its error instead of a null `data`.
 */
function expectSingleNullField(data: Record<string, unknown> | null | undefined) {
  expect(data).not.toBeNull();
  const entries = Object.entries(data as Record<string, unknown>);
  expect(entries).toHaveLength(1);
  expect(entries[0]![1]).toBeNull();
}

describe("POST /graphql authentication", () => {
  let app: Hono;
  beforeEach(() => {
    app = createTestApp().app;
  });

  it("rejects requests without a credential", async () => {
    const response = await graphql(app, "{ viewer { login } }", undefined, { token: null });
    expect(response.status).toBe(401);
    expect(response.body.message).toBe("Bad credentials");
  });

  it("rejects tokens the emulator does not know", async () => {
    const response = await graphql(app, "{ viewer { login } }", undefined, { token: "ghp_never_issued" });
    expect(response.status).toBe(401);
    expect(response.body.message).toBe("Bad credentials");
  });

  it("rejects unknown tokens in strict mode", async () => {
    const strict = createTestApp({ strictScopes: true }).app;
    const response = await graphql(strict, "{ viewer { login } }", undefined, {
      token: "ghp_never_issued",
    });
    expect(response.status).toBe(401);
    expect(response.body.message).toBe("Bad credentials");
  });
});

describe("POST /graphql queries", () => {
  let app: Hono;

  beforeEach(() => {
    app = createTestApp().app;
  });

  it("returns the viewer", async () => {
    const response = await graphql(
      app,
      `
        query {
          viewer {
            login
            name
            email
            id
          }
        }
      `,
    );
    expect(response.status).toBe(200);
    expectNoErrors(response);
    const viewer = (response.body.data as { viewer: Record<string, unknown> }).viewer;
    expect(viewer.login).toBe("octocat");
    expect(viewer.name).toBe("The Octocat");
    expect(viewer.email).toBe("octocat@example.com");
    expect(Buffer.from(String(viewer.id), "base64").toString()).toMatch(/^0:User\d+$/);
  });

  it("resolves repositories with variables, aliases, and fragments", async () => {
    const response = await graphql(
      app,
      `
        query Repo($owner: String!, $name: String!) {
          owner: user(login: $owner) {
            login
            ...UserFields
          }
          repository(owner: $owner, name: $name) {
            ...RepoFields
            defaultBranchRef {
              name
              target {
                ... on Commit {
                  oid
                  messageHeadline
                }
              }
            }
          }
        }
        fragment UserFields on User {
          name
          email
        }
        fragment RepoFields on Repository {
          id
          name
          nameWithOwner
          description
          isPrivate
        }
      `,
      { owner: "octocat", name: "hello-world" },
      { operationName: "Repo" },
    );

    expectNoErrors(response);
    const data = response.body.data as Record<string, any>;
    expect(data.owner.login).toBe("octocat");
    expect(data.owner.name).toBe("The Octocat");
    expect(data.owner.email).toBe("octocat@example.com");
    expect(data.repository.name).toBe("hello-world");
    expect(data.repository.nameWithOwner).toBe("octocat/hello-world");
    expect(data.repository.description).toBe("A test repository");
    expect(data.repository.isPrivate).toBe(false);
    expect(data.repository.defaultBranchRef.name).toBe("main");
    expect(data.repository.defaultBranchRef.target.messageHeadline).toBe("Initial commit");
    expect(data.repository.defaultBranchRef.target.oid).toMatch(/^[0-9a-f]{40}$/);
  });

  it("resolves organizations and their repositories", async () => {
    const response = await graphql(
      app,
      `
        {
          organization(login: "acme") {
            login
            name
            repositories(first: 10) {
              totalCount
              nodes {
                nameWithOwner
              }
            }
          }
        }
      `,
    );
    expectNoErrors(response);
    const organization = (response.body.data as Record<string, any>).organization;
    expect(organization.login).toBe("acme");
    expect(organization.name).toBe("Acme");
    expect(organization.repositories.totalCount).toBe(1);
    expect(organization.repositories.nodes[0].nameWithOwner).toBe("acme/project");
  });

  it("hides private repositories from callers without access", async () => {
    const query = `{ repository(owner: "octocat", name: "secret") { name isPrivate } }`;
    const owner = await graphql(app, query);
    expect((owner.body.data as Record<string, any>).repository.isPrivate).toBe(true);

    const outsider = await graphql(app, query, undefined, { token: "outsider-token" });
    expectNoErrors(outsider);
    expect((outsider.body.data as Record<string, any>).repository).toBeNull();
  });

  it("resolves refs and objects by expression", async () => {
    const response = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            ref(qualifiedName: "refs/heads/main") {
              name
              prefix
              target {
                ... on Commit {
                  oid
                }
              }
            }
            blob: object(expression: "main:README.md") {
              ... on Blob {
                text
                byteSize
                isBinary
              }
              ... on Commit {
                oid
              }
            }
            head: object(expression: "main") {
              ... on Commit {
                oid
                messageHeadline
              }
            }
          }
        }
      `,
    );
    expectNoErrors(response);
    const repository = (response.body.data as Record<string, any>).repository;
    expect(repository.ref.name).toBe("main");
    expect(repository.ref.prefix).toBe("refs/heads/");
    expect(repository.ref.target.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(repository.blob.text).toContain("# hello-world");
    expect(repository.blob.byteSize).toBeGreaterThan(0);
    expect(repository.blob.isBinary).toBe(false);
    expect(repository.head.messageHeadline).toBe("Initial commit");
  });

  it("resolves a root tree expression such as main:", async () => {
    const head = await branchHead(app, "octocat", "hello-world", "main");
    const rootTree = `
      query RootTree($expression: String!) {
        repository(owner: "octocat", name: "hello-world") {
          object(expression: $expression) {
            __typename
            ... on Tree {
              oid
              entries {
                name
                type
              }
            }
            ... on Commit {
              oid
            }
          }
        }
      }
    `;

    const branch = await graphql(app, rootTree, { expression: "main:" }, { operationName: "RootTree" });
    expectNoErrors(branch);
    const branchTree = (branch.body.data as Record<string, any>).repository.object;
    expect(branchTree.__typename).toBe("Tree");
    expect(branchTree.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(branchTree.entries).toEqual([{ name: "README.md", type: "blob" }]);

    const bySha = await graphql(app, rootTree, { expression: `${head}:` }, { operationName: "RootTree" });
    expectNoErrors(bySha);
    const shaTree = (bySha.body.data as Record<string, any>).repository.object;
    expect(shaTree.__typename).toBe("Tree");
    expect(shaTree.oid).toBe(branchTree.oid);
  });

  it("resolves issues with pagination and state filters", async () => {
    const first = await createIssueRest(app, "First issue", { labels: ["bug"] });
    const second = await createIssueRest(app, "Second issue");
    const third = await createIssueRest(app, "Third issue");

    const closed = await rest(app, `/repos/octocat/hello-world/issues/${second.number}`, {
      method: "PATCH",
      body: JSON.stringify({ state: "closed" }),
    });
    expect(closed.status).toBe(200);

    const pageOne = await graphql(
      app,
      `
        query Issues($first: Int, $states: [IssueState!]) {
          repository(owner: "octocat", name: "hello-world") {
            issues(first: $first, states: $states) {
              totalCount
              pageInfo {
                hasNextPage
                hasPreviousPage
                endCursor
              }
              nodes {
                number
                title
                state
                author {
                  login
                }
                labels(first: 5) {
                  totalCount
                  nodes {
                    name
                  }
                }
              }
            }
          }
        }
      `,
      { first: 2, states: ["OPEN"] },
    );
    expectNoErrors(pageOne);
    const connection = (pageOne.body.data as Record<string, any>).repository.issues;
    expect(connection.totalCount).toBe(2);
    expect(connection.nodes.map((node: { number: number }) => node.number)).toEqual([third.number, first.number]);
    expect(connection.pageInfo.hasNextPage).toBe(false);
    const labeled = connection.nodes.find((node: { number: number }) => node.number === first.number);
    expect(labeled.labels.totalCount).toBe(1);
    expect(labeled.labels.nodes[0].name).toBe("bug");

    const all = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            issues(first: 1) {
              totalCount
              pageInfo {
                hasNextPage
                endCursor
              }
              nodes {
                number
                labels(first: 5) {
                  nodes {
                    name
                  }
                }
              }
            }
          }
        }
      `,
    );
    const allConnection = (all.body.data as Record<string, any>).repository.issues;
    expect(allConnection.totalCount).toBe(3);
    expect(allConnection.pageInfo.hasNextPage).toBe(true);

    const pageTwo = await graphql(
      app,
      `
        query More($after: String) {
          repository(owner: "octocat", name: "hello-world") {
            issues(first: 5, after: $after) {
              pageInfo {
                hasNextPage
              }
              nodes {
                number
                title
              }
            }
          }
        }
      `,
      { after: allConnection.pageInfo.endCursor },
    );
    expectNoErrors(pageTwo);
    const secondPage = (pageTwo.body.data as Record<string, any>).repository.issues;
    expect(secondPage.nodes.map((node: { number: number }) => node.number)).toEqual([second.number, first.number]);
    expect(secondPage.pageInfo.hasNextPage).toBe(false);

    const closedOnly = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            issues(states: [CLOSED]) {
              totalCount
              nodes {
                state
                stateReason
              }
            }
          }
        }
      `,
    );
    const closedConnection = (closedOnly.body.data as Record<string, any>).repository.issues;
    expect(closedConnection.totalCount).toBe(1);
    expect(closedConnection.nodes[0].state).toBe("CLOSED");
    expect(closedConnection.nodes[0].stateReason).toBe("COMPLETED");
  });

  it("resolves pull requests with reviews, comments, and commits", async () => {
    const pr = await createPullRequest(app);
    const approve = await rest(app, `/repos/octocat/hello-world/pulls/${pr.number}/reviews`, {
      method: "POST",
      body: JSON.stringify({ event: "APPROVE", body: "Looks good" }),
    });
    expect(approve.status).toBe(201);
    const comment = await rest(app, `/repos/octocat/hello-world/issues/${pr.number}/comments`, {
      method: "POST",
      body: JSON.stringify({ body: "A pull request comment" }),
    });
    expect(comment.status).toBe(201);

    const response = await graphql(
      app,
      `
        query Pull($number: Int!) {
          repository(owner: "octocat", name: "hello-world") {
            pullRequest(number: $number) {
              number
              title
              body
              state
              isDraft
              mergeable
              reviewDecision
              headRefName
              baseRefName
              headRefOid
              baseRefOid
              reviews(first: 10) {
                totalCount
                nodes {
                  state
                  body
                  author {
                    login
                  }
                }
              }
              comments(first: 10) {
                totalCount
                nodes {
                  body
                  author {
                    login
                  }
                }
              }
              commits(first: 10) {
                totalCount
                nodes {
                  commit {
                    oid
                    messageHeadline
                  }
                }
              }
            }
          }
        }
      `,
      { number: pr.number },
    );
    expectNoErrors(response);
    const pull = (response.body.data as Record<string, any>).repository.pullRequest;
    expect(pull.number).toBe(pr.number);
    expect(pull.title).toBe("Feature work");
    expect(pull.state).toBe("OPEN");
    expect(pull.headRefName).toBe("feature");
    expect(pull.baseRefName).toBe("main");
    expect(pull.headRefOid).toMatch(/^[0-9a-f]{40}$/);
    expect(pull.mergeable).toBe("MERGEABLE");
    expect(pull.reviewDecision).toBe("APPROVED");
    expect(pull.reviews.totalCount).toBe(1);
    expect(pull.reviews.nodes[0].state).toBe("APPROVED");
    expect(pull.reviews.nodes[0].author.login).toBe("octocat");
    expect(pull.comments.totalCount).toBe(1);
    expect(pull.comments.nodes[0].body).toBe("A pull request comment");
    expect(pull.commits.nodes[0].commit.oid).toMatch(/^[0-9a-f]{40}$/);
  });

  it("reports MERGED for merged pull requests and CLOSED for closed ones", async () => {
    const open = await createPullRequestFrom(app, "octocat", "hello-world", "state-open");
    const closed = await createPullRequestFrom(app, "octocat", "hello-world", "state-closed");
    const merged = await createPullRequestFrom(app, "octocat", "hello-world", "state-merged");

    const closeResponse = await rest(app, `/repos/octocat/hello-world/pulls/${closed.number}`, {
      method: "PATCH",
      body: JSON.stringify({ state: "closed" }),
    });
    expect(closeResponse.status).toBe(200);
    const mergeResponse = await rest(app, `/repos/octocat/hello-world/pulls/${merged.number}/merge`, {
      method: "PUT",
      body: JSON.stringify({ merge_method: "merge" }),
    });
    expect(mergeResponse.status).toBe(200);

    const stateOf = async (number: number) => {
      const response = await graphql(
        app,
        `
          query PullState($number: Int!) {
            repository(owner: "octocat", name: "hello-world") {
              pullRequest(number: $number) {
                number
                state
                merged
              }
            }
          }
        `,
        { number },
        { operationName: "PullState" },
      );
      expectNoErrors(response);
      return (response.body.data as Record<string, any>).repository.pullRequest;
    };

    expect(await stateOf(open.number)).toEqual({ number: open.number, state: "OPEN", merged: false });
    expect(await stateOf(closed.number)).toEqual({ number: closed.number, state: "CLOSED", merged: false });
    expect(await stateOf(merged.number)).toEqual({ number: merged.number, state: "MERGED", merged: true });
  });

  it("lists only the pull request's own commits, not the base commit", async () => {
    const pr = await createPullRequest(app);
    const response = await graphql(
      app,
      `
        query PullCommits($number: Int!) {
          repository(owner: "octocat", name: "hello-world") {
            pullRequest(number: $number) {
              headRefOid
              baseRefOid
              commits(first: 10) {
                totalCount
                nodes {
                  commit {
                    oid
                    messageHeadline
                  }
                }
              }
            }
          }
        }
      `,
      { number: pr.number },
      { operationName: "PullCommits" },
    );
    expectNoErrors(response);
    const pull = (response.body.data as Record<string, any>).repository.pullRequest;
    expect(pull.commits.totalCount).toBe(1);
    expect(pull.commits.nodes).toHaveLength(1);
    expect(pull.commits.nodes[0].commit.oid).toBe(pull.headRefOid);
    expect(pull.commits.nodes[0].commit.oid).not.toBe(pull.baseRefOid);
    expect(pull.commits.nodes[0].commit.messageHeadline).toBe("Update README.md");
  });

  it("resolves PullRequestCommit nodes by global ID", async () => {
    const pr = await createPullRequest(app);
    const connection = await graphql(
      app,
      `
        query PullCommitIds($number: Int!) {
          repository(owner: "octocat", name: "hello-world") {
            pullRequest(number: $number) {
              headRefOid
              commits(first: 5) {
                nodes {
                  id
                }
              }
            }
          }
        }
      `,
      { number: pr.number },
      { operationName: "PullCommitIds" },
    );
    expectNoErrors(connection);
    const pull = (connection.body.data as Record<string, any>).repository.pullRequest;
    const commitId = pull.commits.nodes[0].id as string;

    const response = await graphql(
      app,
      `
        query PullCommitNode($id: ID!) {
          node(id: $id) {
            __typename
            id
            ... on PullRequestCommit {
              commit {
                oid
                messageHeadline
              }
            }
          }
        }
      `,
      { id: commitId },
      { operationName: "PullCommitNode" },
    );
    expectNoErrors(response);
    const node = (response.body.data as Record<string, any>).node;
    expect(node.__typename).toBe("PullRequestCommit");
    expect(node.id).toBe(commitId);
    expect(node.commit.oid).toBe(pull.headRefOid);
    expect(node.commit.messageHeadline).toBe("Update README.md");
  });

  it("attributes fork pull request commits to the head repository", async () => {
    const forkResponse = await rest(
      app,
      "/repos/octocat/hello-world/forks",
      { method: "POST", body: JSON.stringify({ name: "hello-world" }) },
      "outsider-token",
    );
    expect(forkResponse.status).toBe(202);

    const forkHead = await branchHead(app, "outsider", "hello-world", "main");
    const refResponse = await rest(
      app,
      "/repos/outsider/hello-world/git/refs",
      { method: "POST", body: JSON.stringify({ ref: "refs/heads/fork-work", sha: forkHead }) },
      "outsider-token",
    );
    expect(refResponse.status).toBe(201);
    await commitFile(app, "outsider", "hello-world", "fork-work", "README.md", "# fork work\n", "outsider-token");

    const created = await rest(app, "/repos/octocat/hello-world/pulls", {
      method: "POST",
      body: JSON.stringify({ title: "Fork work", head: "outsider:fork-work", base: "main" }),
    });
    expect(created.status).toBe(201);
    const pr = (await created.json()) as { number: number };

    const response = await graphql(
      app,
      `
        query ForkCommits($number: Int!) {
          repository(owner: "octocat", name: "hello-world") {
            pullRequest(number: $number) {
              headRefOid
              commits(first: 10) {
                totalCount
                nodes {
                  commit {
                    oid
                    messageHeadline
                    tree {
                      entries {
                        name
                      }
                    }
                    parents(first: 5) {
                      totalCount
                    }
                  }
                }
              }
            }
          }
        }
      `,
      { number: pr.number },
      { operationName: "ForkCommits" },
    );
    expectNoErrors(response);
    const pull = (response.body.data as Record<string, any>).repository.pullRequest;
    // The emulator seeds every fork with its own synthetic root commit, whose id no commit in the base repository
    // matches, so the pull request lists that root alongside the work commit.
    expect(pull.commits.totalCount).toBe(2);
    expect(pull.commits.nodes[0].commit.messageHeadline).toBe("Initial commit");
    const workCommit = pull.commits.nodes.find(
      (node: { commit: { messageHeadline: string } }) => node.commit.messageHeadline === "Update README.md",
    );
    expect(workCommit.commit.oid).toBe(pull.headRefOid);
    expect(workCommit.commit.tree.entries).toEqual([{ name: "README.md" }]);
    expect(workCommit.commit.parents.totalCount).toBe(1);
  });

  it("filters pull requests by every requested state", async () => {
    const open = await createPullRequestFrom(app, "octocat", "hello-world", "open-work");
    const closed = await createPullRequestFrom(app, "octocat", "hello-world", "closed-work");
    const merged = await createPullRequestFrom(app, "octocat", "hello-world", "merged-work");

    const closeResponse = await rest(app, `/repos/octocat/hello-world/pulls/${closed.number}`, {
      method: "PATCH",
      body: JSON.stringify({ state: "closed" }),
    });
    expect(closeResponse.status).toBe(200);
    const mergeResponse = await rest(app, `/repos/octocat/hello-world/pulls/${merged.number}/merge`, {
      method: "PUT",
      body: JSON.stringify({ merge_method: "merge" }),
    });
    expect(mergeResponse.status).toBe(200);

    const query = `
      query States($states: [PullRequestState!]) {
        repository(owner: "octocat", name: "hello-world") {
          pullRequests(states: $states, first: 10) {
            nodes {
              number
              merged
            }
          }
        }
      }
    `;
    const matched = async (states: string[]) => {
      const response = await graphql(app, query, { states });
      expectNoErrors(response);
      const nodes = (response.body.data as Record<string, any>).repository.pullRequests.nodes as Array<{
        number: number;
        merged: boolean;
      }>;
      return nodes.map((node) => ({ number: node.number, merged: node.merged })).sort((a, b) => a.number - b.number);
    };

    expect(await matched(["OPEN"])).toEqual([{ number: open.number, merged: false }]);
    expect(await matched(["MERGED"])).toEqual([{ number: merged.number, merged: true }]);
    expect(await matched(["CLOSED"])).toEqual([{ number: closed.number, merged: false }]);
    expect(await matched(["OPEN", "MERGED"])).toEqual([
      { number: open.number, merged: false },
      { number: merged.number, merged: true },
    ]);
    expect(await matched(["OPEN", "CLOSED"])).toEqual([
      { number: open.number, merged: false },
      { number: closed.number, merged: false },
    ]);
    expect(await matched(["MERGED", "CLOSED"])).toEqual([
      { number: closed.number, merged: false },
      { number: merged.number, merged: true },
    ]);
  });

  it("excludes pull request backing rows from repository issues", async () => {
    const issue = await createIssueRest(app, "Real issue");
    const pr = await createPullRequestFrom(app, "octocat", "hello-world", "issue-leak");

    const response = await graphql(
      app,
      `
        query PullAndIssue($pullNumber: Int!) {
          repository(owner: "octocat", name: "hello-world") {
            issue(number: $pullNumber) {
              number
              title
            }
            issues(first: 10) {
              totalCount
              nodes {
                number
                title
              }
            }
            pullRequest(number: $pullNumber) {
              number
              title
            }
          }
        }
      `,
      { pullNumber: pr.number },
    );
    expectNoErrors(response);
    const repository = (response.body.data as Record<string, any>).repository;
    expect(repository.issue).toBeNull();
    expect(repository.issues.totalCount).toBe(1);
    expect(repository.issues.nodes).toEqual([{ number: issue.number, title: "Real issue" }]);
    expect(repository.pullRequest.number).toBe(pr.number);
  });

  it("reads GitObject fields without inline fragments", async () => {
    const response = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            defaultBranchRef {
              target {
                __typename
                oid
                abbreviatedOid
                commitUrl
                commitResourcePath
                repository {
                  nameWithOwner
                }
                ... on Commit {
                  messageHeadline
                  tree {
                    __typename
                    oid
                    commitUrl
                  }
                }
              }
            }
            head: object(expression: "main") {
              __typename
              oid
            }
            blob: object(expression: "main:README.md") {
              __typename
              oid
              ... on Blob {
                text
                byteSize
              }
            }
          }
        }
      `,
    );
    expectNoErrors(response);
    const repository = (response.body.data as Record<string, any>).repository;
    const target = repository.defaultBranchRef.target;
    expect(target.__typename).toBe("Commit");
    expect(target.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(target.abbreviatedOid).toBe(target.oid.slice(0, 7));
    expect(target.commitUrl).toBe(`${base}/octocat/hello-world/commit/${target.oid}`);
    expect(target.commitResourcePath).toBe(`/octocat/hello-world/commit/${target.oid}`);
    expect(target.repository.nameWithOwner).toBe("octocat/hello-world");
    expect(target.messageHeadline).toBe("Initial commit");
    expect(target.tree.__typename).toBe("Tree");
    expect(target.tree.commitUrl).toBe(`${base}/octocat/hello-world/tree/${target.tree.oid}`);

    expect(repository.head.__typename).toBe("Commit");
    expect(repository.head.oid).toBe(target.oid);
    expect(repository.blob.__typename).toBe("Blob");
    expect(repository.blob.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(repository.blob.text).toContain("# hello-world");
    expect(repository.blob.byteSize).toBeGreaterThan(0);
  });

  it("returns null text for binary blobs", async () => {
    const bytes = Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00]);
    const committed = await rest(app, "/repos/octocat/hello-world/contents/assets/binary.bin", {
      method: "PUT",
      body: JSON.stringify({
        message: "Add binary asset",
        content: bytes.toString("base64"),
        branch: "main",
      }),
    });
    expect(committed.status).toBe(201);

    const response = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            binary: object(expression: "main:assets/binary.bin") {
              ... on Blob {
                isBinary
                text
                byteSize
              }
            }
            text: object(expression: "main:README.md") {
              ... on Blob {
                isBinary
                text
              }
            }
          }
        }
      `,
    );
    expectNoErrors(response);
    const repository = (response.body.data as Record<string, any>).repository;
    expect(repository.binary.isBinary).toBe(true);
    expect(repository.binary.text).toBeNull();
    expect(repository.binary.byteSize).toBe(bytes.length);
    expect(repository.text.isBinary).toBe(false);
    expect(repository.text.text).toContain("# hello-world");
  });

  it("reports rate limit details", async () => {
    const response = await graphql(
      app,
      `
        {
          rateLimit {
            limit
            cost
            remaining
            resetAt
          }
        }
      `,
    );
    expectNoErrors(response);
    const rateLimit = (response.body.data as Record<string, any>).rateLimit;
    expect(rateLimit.limit).toBe(5000);
    expect(rateLimit.cost).toBeGreaterThan(0);
    expect(rateLimit.remaining).toBe(5000 - rateLimit.cost);
    expect(Number.isFinite(Date.parse(rateLimit.resetAt))).toBe(true);
  });

  it("resolves nodes by global ID", async () => {
    const repoQuery = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            id
          }
        }
      `,
    );
    const repositoryId = (repoQuery.body.data as Record<string, any>).repository.id as string;

    const response = await graphql(
      app,
      `
        query Node($id: ID!) {
          node(id: $id) {
            id
            ... on Repository {
              nameWithOwner
            }
          }
        }
      `,
      { id: repositoryId },
    );
    expectNoErrors(response);
    const node = (response.body.data as Record<string, any>).node;
    expect(node.id).toBe(repositoryId);
    expect(node.nameWithOwner).toBe("octocat/hello-world");
  });

  it("reports malformed queries as GraphQL errors", async () => {
    const response = await graphql(app, `{ viewer { login `);
    expect(response.status).toBe(200);
    expect(response.body.data).toBeNull();
    expect(response.body.errors?.[0]?.message).toMatch(/^Syntax Error/);
  });

  it("measures syntax error columns from the first character of each line", async () => {
    // `login` starts line 3 right after four spaces, so its column is 5.
    const login = tokenize("query {\n  viewer {\n    login\n  }\n}").find((token) => token.value === "login")!;
    expect(login.location).toEqual({ line: 3, column: 5 });

    // A multiline block string moves the line counter inside the token, so the column origin must still be the start
    // of the line the closing quotes sit on: the parenthesis after them is the eighth character of line 4.
    const afterBlockString = tokenize('query {\n  viewer {\n    bio(body: """\nline""")\n  }\n}').find(
      (token) => token.value === ")",
    )!;
    expect(afterBlockString.location).toEqual({ line: 4, column: 8 });

    // The stray parenthesis is the third character of line 4, so the error must report column 3, not 4.
    const response = await graphql(app, "query {\n  viewer {\n    login\n  )\n}");
    expect(response.status).toBe(200);
    expect(response.body.data).toBeNull();
    const error = response.body.errors![0]!;
    expect(error.message).toMatch(/^Syntax Error/);
    expect(error.locations).toEqual([{ line: 4, column: 3 }]);
  });

  it("reports unknown fields as GraphQL errors", async () => {
    const response = await graphql(
      app,
      `
        {
          viewer {
            login
            nope
          }
        }
      `,
    );
    expect(response.status).toBe(200);
    expect(response.body.data).toBeNull();
    expect(response.body.errors?.[0]?.message).toBe(`Field "nope" doesn't exist on type "User".`);
  });

  it("requires variables and arguments", async () => {
    const missingVariable = await graphql(
      app,
      `
        query Repo($owner: String!, $name: String!) {
          repository(owner: $owner, name: $name) {
            name
          }
        }
      `,
    );
    expect(missingVariable.body.errors?.[0]?.message).toContain(`Variable "$owner"`);

    const missingArgument = await graphql(
      app,
      `
        {
          repository(owner: "octocat") {
            name
          }
        }
      `,
    );
    expect(missingArgument.body.errors?.[0]?.message).toContain(`argument "name"`);
  });

  it("rejects queries that exceed the depth limit", async () => {
    let selection = "oid";
    for (let level = 0; level < 14; level += 1) {
      selection = `parents(first: 1) { nodes { ${selection} } }`;
    }
    const response = await graphql(
      app,
      `{ repository(owner: "octocat", name: "hello-world") { object(expression: "main") { ... on Commit { ${selection} } } } }`,
    );
    expect(response.status).toBe(200);
    expect(response.body.data).toBeNull();
    expect(response.body.errors?.[0]?.message).toContain("exceeds the maximum allowed depth");
  });

  it("rejects request bodies over the size limit", async () => {
    const response = await graphql(app, `{ viewer { login } } # ${"x".repeat(1024 * 1024)}`);
    expect(response.status).toBe(413);
    expect(response.body.message).toBe("Request body is too large");
  });
  it("filters pull request reviews by the requested states", async () => {
    const created = createTestApp();
    app = created.app;
    const pr = await createPullRequest(app);

    for (const event of ["APPROVE", "COMMENT", "REQUEST_CHANGES"]) {
      const response = await rest(app, `/repos/octocat/hello-world/pulls/${pr.number}/reviews`, {
        method: "POST",
        body: JSON.stringify({ event, body: `${event} review` }),
      });
      expect(response.status).toBe(201);
    }

    const query = `
      query Reviews($number: Int!, $state: PullRequestReviewState!) {
        repository(owner: "octocat", name: "hello-world") {
          pullRequest(number: $number) {
            all: reviews(first: 10) {
              totalCount
              nodes {
                state
              }
            }
            approved: reviews(first: 10, states: [APPROVED]) {
              totalCount
              nodes {
                state
              }
            }
            approvedLiteral: reviews(first: 10, states: APPROVED) {
              totalCount
              nodes {
                state
              }
            }
            approvedVariable: reviews(first: 10, states: $state) {
              totalCount
              nodes {
                state
              }
            }
            changesRequested: reviews(first: 10, states: [CHANGES_REQUESTED]) {
              totalCount
              nodes {
                state
              }
            }
          }
        }
      }
    `;
    const response = await graphql(app, query, { number: pr.number, state: "APPROVED" }, { operationName: "Reviews" });
    expectNoErrors(response);
    const pullRequest = (response.body.data as Record<string, any>).repository.pullRequest;
    expect(pullRequest.all.totalCount).toBe(3);
    expect(pullRequest.all.nodes.map((node: { state: string }) => node.state).sort()).toEqual([
      "APPROVED",
      "CHANGES_REQUESTED",
      "COMMENTED",
    ]);
    expect(pullRequest.approved).toEqual({ totalCount: 1, nodes: [{ state: "APPROVED" }] });
    expect(pullRequest.approvedLiteral).toEqual(pullRequest.approved);
    expect(pullRequest.approvedVariable).toEqual(pullRequest.approved);
    expect(pullRequest.changesRequested).toEqual({ totalCount: 1, nodes: [{ state: "CHANGES_REQUESTED" }] });
  });

  it("rejects a review state filter element that is not a PullRequestReviewState", async () => {
    const created = createTestApp();
    app = created.app;
    const pr = await createPullRequest(app);

    const response = await graphql(
      app,
      `
        query InvalidStates($number: Int!) {
          repository(owner: "octocat", name: "hello-world") {
            pullRequest(number: $number) {
              reviews(first: 10, states: [NOT_A_STATE]) {
                totalCount
              }
            }
          }
        }
      `,
      { number: pr.number },
      { operationName: "InvalidStates" },
    );
    // An invalid filter value fails only the field that carries it, so the surrounding query still resolves.
    expect(response.body.data).toEqual({ repository: { pullRequest: { reviews: null } } });
    expect(response.body.errors).toHaveLength(1);
    expect(response.body.errors![0]!.type).toBe("INVALID_ARGUMENT");
    expect(response.body.errors![0]!.path).toEqual(["repository", "pullRequest", "reviews"]);
  });

  it("resolves a directory expression with and without a trailing slash", async () => {
    const created = createTestApp();
    app = created.app;
    const nested = await rest(app, "/repos/octocat/hello-world/contents/src/nested.md", {
      method: "PUT",
      body: JSON.stringify({
        message: "Add nested file",
        content: Buffer.from("# nested\n", "utf8").toString("base64"),
      }),
    });
    expect(nested.status).toBe(201);

    const query = `
      query Directory($expression: String!) {
        repository(owner: "octocat", name: "hello-world") {
          object(expression: $expression) {
            __typename
            oid
            ... on Tree {
              entries {
                name
                type
              }
            }
            ... on Blob {
              text
            }
          }
        }
      }
    `;
    const object = async (expression: string) => {
      const response = await graphql(app, query, { expression }, { operationName: "Directory" });
      expectNoErrors(response);
      return (response.body.data as Record<string, any>).repository.object;
    };

    const plain = await object("main:src");
    expect(plain.__typename).toBe("Tree");
    expect(plain.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(plain.entries).toEqual([{ name: "nested.md", type: "blob" }]);

    const slashed = await object("main:src/");
    expect(slashed.__typename).toBe("Tree");
    expect(slashed.oid).toBe(plain.oid);

    const file = await object("main:src/nested.md");
    expect(file.__typename).toBe("Blob");
    expect(file.text).toBe("# nested\n");

    expect(await object("main:src/missing")).toBeNull();
    expect(await object("main:missing/")).toBeNull();
  });
});

describe("POST /graphql createCommitOnBranch", () => {
  let app: Hono;

  beforeEach(() => {
    app = createTestApp().app;
  });

  function mutation(variables: Record<string, unknown>) {
    return graphql(
      app,
      `
        mutation CreateCommit($input: CreateCommitOnBranchInput!) {
          createCommitOnBranch(input: $input) {
            clientMutationId
            commit {
              oid
              url
              messageHeadline
              committedDate
              author {
                name
                email
              }
            }
            ref {
              name
              target {
                ... on Commit {
                  oid
                }
              }
            }
          }
        }
      `,
      { input: variables },
      { operationName: "CreateCommit" },
    );
  }

  it("rejects a batch with more file changes than the limit before writing anything", async () => {
    const head = await branchHead(app, "octocat", "hello-world", "main");
    const additions = Array.from({ length: MAX_COMMIT_FILE_CHANGES + 1 }, (_, index) => ({
      path: `bulk/file-${index}.txt`,
      contents: Buffer.from("x\n", "utf8").toString("base64"),
    }));

    const response = await mutation({
      branch: { repositoryNameWithOwner: "octocat/hello-world", branchName: "main" },
      expectedHeadOid: head,
      message: { headline: "Bulk" },
      fileChanges: { additions },
    });

    expect((response.body.data as Record<string, any>).createCommitOnBranch).toBeNull();
    expect(response.body.errors?.[0]?.message).toBe(
      `The file changes name ${MAX_COMMIT_FILE_CHANGES + 1} files, which exceeds the maximum allowed file count of ${MAX_COMMIT_FILE_CHANGES}.`,
    );
    // Nothing was written: the branch still points at the commit it pointed at before the call.
    const ref = await rest(app, "/repos/octocat/hello-world/git/ref/heads/main");
    expect(((await ref.json()) as { object: { sha: string } }).object.sha).toBe(head);
  });

  it("stops repeating one Base64 value across many files", async () => {
    const head = await branchHead(app, "octocat", "hello-world", "main");
    const blob = Buffer.alloc(200 * 1024, 0x61).toString("base64");
    const uses = Math.ceil(MAX_CONTENT_BYTES / blob.length) + 1;
    const additions = Array.from(
      { length: uses },
      (_, index) => `{ path: "reuse/file-${index}.txt", contents: $blob }`,
    ).join(", ");

    const response = await graphql(
      app,
      `
        mutation Reuse($oid: GitObjectID!, $blob: String!) {
          createCommitOnBranch(
            input: {
              branch: { repositoryNameWithOwner: "octocat/hello-world", branchName: "main" }
              expectedHeadOid: $oid
              message: { headline: "Reuse" }
              fileChanges: { additions: [${additions}] }
            }
          ) {
            commit {
              oid
            }
          }
        }
      `,
      { oid: head, blob },
      { operationName: "Reuse" },
    );

    expect(response.body.data).toBeNull();
    expect(response.body.errors?.[0]?.type).toBe("MAX_CONTENT_BYTES_EXCEEDED");
    expect(response.body.errors?.[0]?.message).toBe(
      `Request processed more than ${MAX_CONTENT_BYTES} bytes of file content, which exceeds the maximum allowed amount.`,
    );
  });

  it("rejects a file path deeper than a tree walk can expand", async () => {
    const head = await branchHead(app, "octocat", "hello-world", "main");
    const deep = `${Array.from({ length: 65 }, () => "d").join("/")}/file.txt`;

    const response = await mutation({
      branch: { repositoryNameWithOwner: "octocat/hello-world", branchName: "main" },
      expectedHeadOid: head,
      message: { headline: "Deep" },
      fileChanges: { additions: [{ path: deep, contents: Buffer.from("x\n", "utf8").toString("base64") }] },
    });

    expect((response.body.data as Record<string, any>).createCommitOnBranch).toBeNull();
    expect(response.body.errors?.[0]?.message).toBe("Tree path is deeper than 64 directories");
  });

  it("rejects a path component longer than a tree entry holds", async () => {
    const head = await branchHead(app, "octocat", "hello-world", "main");

    const response = await mutation({
      branch: { repositoryNameWithOwner: "octocat/hello-world", branchName: "main" },
      expectedHeadOid: head,
      message: { headline: "Wide" },
      fileChanges: {
        additions: [{ path: `${"a".repeat(256)}/file.txt`, contents: Buffer.from("x\n", "utf8").toString("base64") }],
      },
    });

    expect((response.body.data as Record<string, any>).createCommitOnBranch).toBeNull();
    expect(response.body.errors?.[0]?.message).toBe(
      "Tree path component is 256 bytes, longer than the 255 a component holds",
    );
  });

  it("rejects a path set whose generated directories exceed the entry budget", async () => {
    const head = await branchHead(app, "octocat", "hello-world", "main");
    const directories = Array.from({ length: 62 }, (_, index) => `d${index}`).join("/");
    const additions = Array.from({ length: 200 }, (_, index) => ({
      path: `f${index}/${directories}/file.txt`,
      contents: Buffer.from("x\n", "utf8").toString("base64"),
    }));

    const response = await mutation({
      branch: { repositoryNameWithOwner: "octocat/hello-world", branchName: "main" },
      expectedHeadOid: head,
      message: { headline: "Wide tree" },
      fileChanges: { additions },
    });

    expect((response.body.data as Record<string, any>).createCommitOnBranch).toBeNull();
    expect(response.body.errors?.[0]?.message).toBe("Git tree holds more than 10000 entries, so it cannot be written");
    const ref = await rest(app, "/repos/octocat/hello-world/git/ref/heads/main");
    expect(((await ref.json()) as { object: { sha: string } }).object.sha).toBe(head);
  });

  it("commits additions and exposes them through the REST contents API", async () => {
    const head = await branchHead(app, "octocat", "hello-world", "main");
    const response = await mutation({
      branch: { repositoryNameWithOwner: "octocat/hello-world", branchName: "main" },
      expectedHeadOid: head,
      message: { headline: "Add greeting", body: "Creates a greeting file." },
      fileChanges: {
        additions: [
          {
            path: "src/greeting.md",
            contents: Buffer.from("hello graphql\n", "utf8").toString("base64"),
          },
        ],
      },
      clientMutationId: "mutation-1",
    });

    expectNoErrors(response);
    const payload = (response.body.data as Record<string, any>).createCommitOnBranch;
    expect(payload.clientMutationId).toBe("mutation-1");
    expect(payload.commit.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(payload.commit.oid).not.toBe(head);
    expect(payload.commit.messageHeadline).toBe("Add greeting");
    expect(payload.commit.author).toEqual({ name: "The Octocat", email: "octocat@example.com" });
    expect(Number.isFinite(Date.parse(payload.commit.committedDate))).toBe(true);
    expect(payload.ref.name).toBe("main");
    expect(payload.ref.target.oid).toBe(payload.commit.oid);

    const contents = await rest(app, "/repos/octocat/hello-world/contents/src/greeting.md?ref=main");
    expect(contents.status).toBe(200);
    const file = (await contents.json()) as { content: string; encoding: string; path: string };
    expect(file.path).toBe("src/greeting.md");
    expect(file.encoding).toBe("base64");
    expect(Buffer.from(file.content, "base64").toString("utf8")).toBe("hello graphql\n");

    const commits = await rest(app, "/repos/octocat/hello-world/commits?per_page=5");
    const list = (await commits.json()) as Array<{ sha: string; commit: { message: string } }>;
    expect(list[0]!.sha).toBe(payload.commit.oid);
    expect(list[0]!.commit.message).toContain("Add greeting");
    expect(list[0]!.commit.message).toContain("Creates a greeting file.");

    expect(await branchHead(app, "octocat", "hello-world", "main")).toBe(payload.commit.oid);
  });

  it("commits deletions", async () => {
    const head = await branchHead(app, "octocat", "hello-world", "main");
    const response = await mutation({
      branch: { repositoryNameWithOwner: "octocat/hello-world", branchName: "main" },
      expectedHeadOid: head,
      message: { headline: "Remove readme" },
      fileChanges: { deletions: [{ path: "README.md" }] },
    });
    expectNoErrors(response);

    const contents = await rest(app, "/repos/octocat/hello-world/contents/README.md?ref=main");
    expect(contents.status).toBe(404);
  });

  it("rejects a stale expectedHeadOid", async () => {
    const head = await branchHead(app, "octocat", "hello-world", "main");
    const response = await mutation({
      branch: { repositoryNameWithOwner: "octocat/hello-world", branchName: "main" },
      expectedHeadOid: "0".repeat(40),
      message: { headline: "Stale" },
      fileChanges: { deletions: [{ path: "README.md" }] },
    });

    expect(response.body.errors?.length).toBeGreaterThan(0);
    expect(response.body.errors?.[0]?.type).toBe("STALE_DATA");
    expect(response.body.errors?.[0]?.message).toBe(`Branch main is at ${head} but expected ${"0".repeat(40)}.`);
    expect(await branchHead(app, "octocat", "hello-world", "main")).toBe(head);
    const contents = await rest(app, "/repos/octocat/hello-world/contents/README.md?ref=main");
    expect(contents.status).toBe(200);
  });

  it("keeps earlier mutation results and runs later ones when a resolver rejects its input", async () => {
    const repository = await rest(app, "/repos/octocat/hello-world");
    const repositoryId = ((await repository.json()) as { node_id: string }).node_id;
    const head = await branchHead(app, "octocat", "hello-world", "main");

    const response = await graphql(
      app,
      `
        mutation Chained($repositoryId: ID!) {
          first: createIssue(input: { repositoryId: $repositoryId, title: "First mutation" }) {
            issue {
              number
              title
            }
          }
          failing: createCommitOnBranch(
            input: {
              branch: { repositoryNameWithOwner: "octocat/hello-world", branchName: "main" }
              expectedHeadOid: "not-a-hex-oid"
              message: { headline: "Invalid head" }
            }
          ) {
            commit {
              oid
            }
          }
          last: createIssue(input: { repositoryId: $repositoryId, title: "Last mutation" }) {
            issue {
              number
              title
            }
          }
        }
      `,
      { repositoryId },
      { operationName: "Chained" },
    );

    // The rejected resolver input belongs to one field, so the sibling mutation results survive and the field reports
    // its own path instead of aborting the request.
    expect(response.status).toBe(200);
    const data = response.body.data as Record<string, any>;
    expect(data.first.issue.title).toBe("First mutation");
    expect(data.failing).toBeNull();
    expect(data.last.issue.title).toBe("Last mutation");
    expect(response.body.errors).toHaveLength(1);
    expect(response.body.errors![0]).toEqual({
      message: "expectedHeadOid must be a 40 character hexadecimal commit OID.",
      type: "INVALID_ARGUMENT",
      path: ["failing"],
    });

    // Both issue mutations were stored, and the rejected commit left the branch where it was.
    const issues = await rest(app, "/repos/octocat/hello-world/issues");
    const titles = ((await issues.json()) as Array<{ title: string }>).map((issue) => issue.title).sort();
    expect(titles).toEqual(["First mutation", "Last mutation"]);
    expect(await branchHead(app, "octocat", "hello-world", "main")).toBe(head);
  });

  it("rejects path traversal and absolute paths", async () => {
    const head = await branchHead(app, "octocat", "hello-world", "main");
    for (const path of ["../escape.txt", "/etc/passwd", "src/../../escape.txt"]) {
      const response = await mutation({
        branch: { repositoryNameWithOwner: "octocat/hello-world", branchName: "main" },
        expectedHeadOid: head,
        message: { headline: "Bad path" },
        fileChanges: {
          additions: [{ path, contents: Buffer.from("nope").toString("base64") }],
        },
      });
      expect(response.body.errors?.[0]?.message).toContain("Invalid file path");
    }
    expect(await branchHead(app, "octocat", "hello-world", "main")).toBe(head);
  });

  it("rejects invalid Base64 contents", async () => {
    const head = await branchHead(app, "octocat", "hello-world", "main");
    const response = await mutation({
      branch: { repositoryNameWithOwner: "octocat/hello-world", branchName: "main" },
      expectedHeadOid: head,
      message: { headline: "Bad contents" },
      fileChanges: { additions: [{ path: "file.txt", contents: "not base64!" }] },
    });
    expect(response.body.errors?.[0]?.message).toContain("not valid Base64");
  });

  it("reports a missing repository or branch", async () => {
    const missingRepo = await mutation({
      branch: { repositoryNameWithOwner: "octocat/missing", branchName: "main" },
      expectedHeadOid: "0".repeat(40),
      message: { headline: "Nope" },
      fileChanges: { additions: [] },
    });
    expect(missingRepo.body.errors?.[0]?.message).toBe(
      `Could not resolve to a Repository with the name "octocat/missing".`,
    );

    const head = await branchHead(app, "octocat", "hello-world", "main");
    const missingBranch = await mutation({
      branch: { repositoryNameWithOwner: "octocat/hello-world", branchName: "nope" },
      expectedHeadOid: head,
      message: { headline: "Nope" },
      fileChanges: { additions: [] },
    });
    expect(missingBranch.body.errors?.[0]?.message).toBe(`Could not resolve to a Branch named "nope".`);
  });

  it("accepts branch.id, the branch Ref node id, instead of repositoryNameWithOwner", async () => {
    const refId = await branchRefId(app, "octocat", "hello-world", "main");
    const head = await branchHead(app, "octocat", "hello-world", "main");

    const response = await mutation({
      branch: { id: refId },
      expectedHeadOid: head,
      message: { headline: "Add by id" },
      fileChanges: {
        additions: [{ path: "by-id.txt", contents: Buffer.from("id commit\n").toString("base64") }],
      },
    });
    expectNoErrors(response);
    const payload = (response.body.data as Record<string, any>).createCommitOnBranch;
    expect(payload.commit.messageHeadline).toBe("Add by id");

    const contents = await rest(app, "/repos/octocat/hello-world/contents/by-id.txt?ref=main");
    expect(contents.status).toBe(200);
  });

  it("refuses to write for a credential without contents write access", async () => {
    const head = await branchHead(app, "octocat", "hello-world", "main");
    const response = await graphql(
      app,
      `
        mutation Change($input: CreateCommitOnBranchInput!) {
          createCommitOnBranch(input: $input) {
            commit {
              oid
            }
          }
        }
      `,
      {
        input: {
          branch: { repositoryNameWithOwner: "octocat/hello-world", branchName: "main" },
          expectedHeadOid: head,
          message: { headline: "Outsider" },
          fileChanges: {
            additions: [{ path: "outsider.txt", contents: Buffer.from("nope").toString("base64") }],
          },
        },
      },
      { token: "outsider-token" },
    );
    expect(response.body.errors?.length).toBeGreaterThan(0);
    expectSingleNullField(response.body.data);
    expect(await branchHead(app, "octocat", "hello-world", "main")).toBe(head);
  });

  it("requires workflows write permission for commit changes under .github/workflows", async () => {
    const created = createTestApp();
    app = created.app;
    const gh = getGitHubStore(created.store);
    const project = gh.repos.findOneBy("full_name", "acme/project")!;
    const acme = gh.orgs.findOneBy("login", "acme")!;
    const installation = {
      installationId: 51,
      appId: 570,
      accountId: acme.id,
      accountType: "Organization" as const,
      permissions: { metadata: "read", contents: "write" },
      repositoryIds: [project.id],
      repositorySelection: "all" as const,
    };
    created.tokenMap.set("contents-only-token", { login: "contents[bot]", id: 950, scopes: [], installation });
    created.tokenMap.set("workflow-writer-token", {
      login: "workflow[bot]",
      id: 951,
      scopes: [],
      installation: {
        ...installation,
        installationId: 52,
        permissions: { metadata: "read", contents: "write", workflows: "write" },
      },
    });

    const commit = (token: string, expectedHeadOid: string, headline: string, fileChanges: Record<string, unknown>) =>
      graphql(
        app,
        `
          mutation WorkflowCommit($input: CreateCommitOnBranchInput!) {
            createCommitOnBranch(input: $input) {
              commit {
                oid
              }
            }
          }
        `,
        {
          input: {
            branch: { repositoryNameWithOwner: "acme/project", branchName: "main" },
            expectedHeadOid,
            message: { headline },
            fileChanges,
          },
        },
        { token, operationName: "WorkflowCommit" },
      );

    const workflowFile = {
      path: ".github/workflows/ci.yml",
      contents: Buffer.from("name: CI\n", "utf8").toString("base64"),
    };

    const head = await branchHead(app, "acme", "project", "main");
    const deniedAdd = await commit("contents-only-token", head, "Add workflow", { additions: [workflowFile] });
    expect(deniedAdd.body.data).toEqual({ createCommitOnBranch: null });
    expect(deniedAdd.body.errors).toHaveLength(1);
    expect(deniedAdd.body.errors![0]!.type).toBe("FORBIDDEN");
    expect(deniedAdd.body.errors![0]!.message).toBe("Resource not accessible by this credential.");
    expect(await branchHead(app, "acme", "project", "main")).toBe(head);

    // Paths outside .github/workflows only need Contents write.
    const ordinary = await commit("contents-only-token", head, "Add ordinary file", {
      additions: [{ path: "ordinary.txt", contents: Buffer.from("ok\n", "utf8").toString("base64") }],
    });
    expectNoErrors(ordinary);
    const afterOrdinary = await branchHead(app, "acme", "project", "main");

    const added = await commit("workflow-writer-token", afterOrdinary, "Add workflow", { additions: [workflowFile] });
    expectNoErrors(added);
    const afterAdded = await branchHead(app, "acme", "project", "main");
    const stored = await rest(app, "/repos/acme/project/contents/.github/workflows/ci.yml?ref=main");
    expect(stored.status).toBe(200);

    // Deleting a workflow file needs the same permission as adding one.
    const deniedDelete = await commit("contents-only-token", afterAdded, "Delete workflow", {
      deletions: [{ path: ".github/workflows/ci.yml" }],
    });
    expect(deniedDelete.body.data).toEqual({ createCommitOnBranch: null });
    expect(deniedDelete.body.errors).toHaveLength(1);
    expect(deniedDelete.body.errors![0]!.type).toBe("FORBIDDEN");
    expect(deniedDelete.body.errors![0]!.message).toBe("Resource not accessible by this credential.");
    expect(await branchHead(app, "acme", "project", "main")).toBe(afterAdded);

    const deleted = await commit("workflow-writer-token", afterAdded, "Delete workflow", {
      deletions: [{ path: ".github/workflows/ci.yml" }],
    });
    expectNoErrors(deleted);
    const gone = await rest(app, "/repos/acme/project/contents/.github/workflows/ci.yml?ref=main");
    expect(gone.status).toBe(404);
  });

  it("answers alike for a private repository outside the installation scope and a missing one", async () => {
    const created = createTestApp();
    app = created.app;
    const gh = getGitHubStore(created.store);
    const acme = gh.orgs.findOneBy("login", "acme")!;
    const project = gh.repos.findOneBy("full_name", "acme/project")!;
    created.tokenMap.set("scoped-token", {
      login: "scoped[bot]",
      id: 960,
      scopes: [],
      installation: {
        installationId: 61,
        appId: 571,
        accountId: acme.id,
        accountType: "Organization" as const,
        permissions: { metadata: "read", contents: "write" },
        repositoryIds: [project.id],
        repositorySelection: "all" as const,
      },
    });

    const missingRefId = Buffer.from("0:Ref999999").toString("base64").replace(/=+$/, "");

    const attempt = (branch: Record<string, unknown>) =>
      graphql(
        app,
        `
          mutation ScopedCommit($input: CreateCommitOnBranchInput!) {
            createCommitOnBranch(input: $input) {
              commit {
                oid
              }
            }
          }
        `,
        {
          input: {
            branch,
            expectedHeadOid: "0".repeat(40),
            message: { headline: "Scoped attempt" },
            fileChanges: { additions: [] },
          },
        },
        { token: "scoped-token", operationName: "ScopedCommit" },
      );

    // repositoryNameWithOwner: a repository outside the installation scope answers like a missing name.
    const hiddenName = await attempt({ repositoryNameWithOwner: "octocat/secret", branchName: "main" });
    const missingName = await attempt({ repositoryNameWithOwner: "octocat/missing", branchName: "main" });
    for (const [response, name] of [
      [hiddenName, "octocat/secret"],
      [missingName, "octocat/missing"],
    ] as const) {
      expect(response.body.data).toEqual({ createCommitOnBranch: null });
      expect(response.body.errors).toHaveLength(1);
      expect(response.body.errors![0]!.type).toBe("NOT_FOUND");
      expect(response.body.errors![0]!.message).toBe(`Could not resolve to a Repository with the name "${name}".`);
    }

    // branch.id: the same rule, keyed by the caller's own Ref node id.
    const secretRefId = await branchRefId(app, "octocat", "secret", "main");
    const hiddenId = await attempt({ id: secretRefId });
    const missingId = await attempt({ id: missingRefId });
    for (const [response, id] of [
      [hiddenId, secretRefId],
      [missingId, missingRefId],
    ] as const) {
      expect(response.body.data).toEqual({ createCommitOnBranch: null });
      expect(response.body.errors).toHaveLength(1);
      expect(response.body.errors![0]!.type).toBe("NOT_FOUND");
      expect(response.body.errors![0]!.message).toBe(`Could not resolve to a Ref with the global id '${id}'.`);
      expect(response.body.errors![0]!.message).not.toContain("octocat/secret");
    }
  });
});

describe("POST /graphql mutations", () => {
  let app: Hono;

  beforeEach(() => {
    app = createTestApp().app;
  });

  it("creates issues, comments on them, and closes and reopens them", async () => {
    const repoQuery = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            id
          }
        }
      `,
    );
    const repositoryId = (repoQuery.body.data as Record<string, any>).repository.id as string;

    const created = await graphql(
      app,
      `
        mutation NewIssue($input: CreateIssueInput!) {
          createIssue(input: $input) {
            issue {
              id
              number
              title
              state
              url
            }
          }
        }
      `,
      { input: { repositoryId, title: "GraphQL issue", body: "Filed through GraphQL" } },
    );
    expectNoErrors(created);
    const issue = (created.body.data as Record<string, any>).createIssue.issue;
    expect(issue.number).toBe(1);
    expect(issue.title).toBe("GraphQL issue");
    expect(issue.state).toBe("OPEN");

    const commented = await graphql(
      app,
      `
        mutation Comment($input: AddCommentInput!) {
          addComment(input: $input) {
            subject {
              id
            }
            commentEdge {
              node {
                id
                body
                author {
                  login
                }
              }
            }
          }
        }
      `,
      { input: { subjectId: issue.id, body: "First comment" } },
    );
    expectNoErrors(commented);
    const payload = (commented.body.data as Record<string, any>).addComment;
    expect(payload.subject.id).toBe(issue.id);
    expect(payload.commentEdge.node.body).toBe("First comment");
    expect(payload.commentEdge.node.author.login).toBe("octocat");

    const closed = await graphql(
      app,
      `
        mutation Close($input: CloseIssueInput!) {
          closeIssue(input: $input) {
            issue {
              number
              state
              stateReason
            }
          }
        }
      `,
      { input: { issueId: issue.id } },
    );
    expectNoErrors(closed);
    expect((closed.body.data as Record<string, any>).closeIssue.issue.state).toBe("CLOSED");
    expect((closed.body.data as Record<string, any>).closeIssue.issue.stateReason).toBe("COMPLETED");

    const reopened = await graphql(
      app,
      `
        mutation Reopen($input: ReopenIssueInput!) {
          reopenIssue(input: $input) {
            issue {
              number
              state
            }
          }
        }
      `,
      { input: { issueId: issue.id } },
    );
    expectNoErrors(reopened);
    expect((reopened.body.data as Record<string, any>).reopenIssue.issue.state).toBe("OPEN");

    const restIssue = await rest(app, `/repos/octocat/hello-world/issues/${issue.number}`);
    expect(restIssue.status).toBe(200);
    const restBody = (await restIssue.json()) as { comments: number; state: string };
    expect(restBody.comments).toBe(1);
    expect(restBody.state).toBe("open");

    const restComments = await rest(app, `/repos/octocat/hello-world/issues/${issue.number}/comments`);
    const comments = (await restComments.json()) as Array<{ body: string }>;
    expect(comments.map((comment) => comment.body)).toEqual(["First comment"]);
  });

  it("honors closeIssue stateReason and keeps the original closed time", async () => {
    const issue = await createIssueRest(app, "State reason issue");
    const idQuery = await graphql(
      app,
      `
        query IssueId($number: Int!) {
          repository(owner: "octocat", name: "hello-world") {
            issue(number: $number) {
              id
            }
          }
        }
      `,
      { number: issue.number },
      { operationName: "IssueId" },
    );
    expectNoErrors(idQuery);
    const issueId = (idQuery.body.data as Record<string, any>).repository.issue.id as string;

    const close = (stateReason?: string) =>
      graphql(
        app,
        `
          mutation Close($input: CloseIssueInput!) {
            closeIssue(input: $input) {
              issue {
                number
                state
                stateReason
                closedAt
              }
            }
          }
        `,
        { input: stateReason === undefined ? { issueId } : { issueId, stateReason } },
        { operationName: "Close" },
      );

    const notPlanned = await close("NOT_PLANNED");
    expectNoErrors(notPlanned);
    const first = (notPlanned.body.data as Record<string, any>).closeIssue.issue;
    expect(first.state).toBe("CLOSED");
    expect(first.stateReason).toBe("NOT_PLANNED");
    expect(first.closedAt).toBeTruthy();

    const restAfterFirst = await rest(app, `/repos/octocat/hello-world/issues/${issue.number}`);
    const restFirst = (await restAfterFirst.json()) as { state: string; state_reason: string; closed_at: string };
    expect(restFirst.state).toBe("closed");
    expect(restFirst.state_reason).toBe("not_planned");

    // Reclosing without a reason keeps the stored reason and the original closed time, as REST does.
    const reclosed = await close();
    expectNoErrors(reclosed);
    const second = (reclosed.body.data as Record<string, any>).closeIssue.issue;
    expect(second.state).toBe("CLOSED");
    expect(second.stateReason).toBe("NOT_PLANNED");
    expect(second.closedAt).toBe(first.closedAt);

    const completed = await close("COMPLETED");
    expectNoErrors(completed);
    const third = (completed.body.data as Record<string, any>).closeIssue.issue;
    expect(third.state).toBe("CLOSED");
    expect(third.stateReason).toBe("COMPLETED");
    expect(third.closedAt).toBe(first.closedAt);

    const restAfterReclose = await rest(app, `/repos/octocat/hello-world/issues/${issue.number}`);
    const restReclosed = (await restAfterReclose.json()) as { state_reason: string; closed_at: string };
    expect(restReclosed.state_reason).toBe("completed");
    expect(restReclosed.closed_at).toBe(restFirst.closed_at);

    const reopened = await graphql(
      app,
      `
        mutation Reopen($input: ReopenIssueInput!) {
          reopenIssue(input: $input) {
            issue {
              state
              stateReason
              closedAt
            }
          }
        }
      `,
      { input: { issueId } },
      { operationName: "Reopen" },
    );
    expectNoErrors(reopened);
    const reopenedIssue = (reopened.body.data as Record<string, any>).reopenIssue.issue;
    expect(reopenedIssue.state).toBe("OPEN");
    expect(reopenedIssue.stateReason).toBe("REOPENED");
    expect(reopenedIssue.closedAt).toBeNull();
  });

  it("refuses to create issues when the repository has issues disabled", async () => {
    const created = createTestApp();
    app = created.app;
    const gh = getGitHubStore(created.store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;

    const repoQuery = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            id
          }
        }
      `,
    );
    const repositoryId = (repoQuery.body.data as Record<string, any>).repository.id as string;
    gh.repos.update(repo.id, { has_issues: false });

    const response = await graphql(
      app,
      `
        mutation NewIssue($input: CreateIssueInput!) {
          createIssue(input: $input) {
            issue {
              number
            }
          }
        }
      `,
      { input: { repositoryId, title: "Disabled issues" } },
      { operationName: "NewIssue" },
    );
    expect(response.body.data).toEqual({ createIssue: null });
    expect(response.body.errors?.[0]?.message).toBe("Issues are disabled for this repository");

    const listed = await rest(app, "/repos/octocat/hello-world/issues");
    expect(listed.status).toBe(404);
  });

  it("accepts Pull Requests write for a pull request comment", async () => {
    const created = createTestApp();
    app = created.app;
    const gh = getGitHubStore(created.store);
    const hello = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const octocat = gh.users.findOneBy("login", "octocat")!;
    const pr = await createPullRequest(app);
    const installation = {
      installationId: 71,
      appId: 580,
      accountId: octocat.id,
      accountType: "User" as const,
      permissions: { metadata: "read", pull_requests: "write" },
      repositoryIds: [hello.id],
      repositorySelection: "all" as const,
    };
    created.tokenMap.set("pull-requests-write-token", { login: "octocat[bot]", id: 970, scopes: [], installation });
    created.tokenMap.set("pull-requests-read-token", {
      login: "octocat[bot]",
      id: 971,
      scopes: [],
      installation: { ...installation, installationId: 72, permissions: { metadata: "read", pull_requests: "read" } },
    });

    const subject = await graphql(
      app,
      `
        query Subject($number: Int!) {
          repository(owner: "octocat", name: "hello-world") {
            pullRequest(number: $number) {
              id
            }
          }
        }
      `,
      { number: pr.number },
      { operationName: "Subject" },
    );
    const subjectId = (subject.body.data as Record<string, any>).repository.pullRequest.id as string;

    const comment = (token: string) =>
      graphql(
        app,
        `
          mutation Comment($input: AddCommentInput!) {
            addComment(input: $input) {
              commentEdge {
                node {
                  body
                }
              }
            }
          }
        `,
        { input: { subjectId, body: "Pull request comment" } },
        { token, operationName: "Comment" },
      );

    const allowed = await comment("pull-requests-write-token");
    expectNoErrors(allowed);
    expect((allowed.body.data as Record<string, any>).addComment.commentEdge.node.body).toBe("Pull request comment");

    const listed = await rest(app, `/repos/octocat/hello-world/issues/${pr.number}/comments`);
    expect(listed.status).toBe(200);
    const comments = (await listed.json()) as Array<{ body: string }>;
    expect(comments.map((row) => row.body)).toContain("Pull request comment");

    const denied = await comment("pull-requests-read-token");
    expect(denied.body.data).toEqual({ addComment: null });
    expect(denied.body.errors).toHaveLength(1);
    expect(denied.body.errors![0]!.type).toBe("FORBIDDEN");
  });

  it("gates pull request data a mutation payload returns on pull requests read", async () => {
    const created = createTestApp();
    app = created.app;
    const gh = getGitHubStore(created.store);
    const secret = gh.repos.findOneBy("full_name", "octocat/secret")!;
    const octocat = gh.users.findOneBy("login", "octocat")!;
    const pr = await createPullRequestFrom(app, "octocat", "secret", "feature");

    // A review is pull request data, and the pull request's commits are too, so both are readable only through the
    // pull requests permission the query entrypoints require.
    const review = await rest(app, `/repos/octocat/secret/pulls/${pr.number}/reviews`, {
      method: "POST",
      body: JSON.stringify({ body: "Looks good", event: "APPROVE" }),
    });
    expect(review.status).toBe(201);

    const subject = await graphql(
      app,
      `{ repository(owner: "octocat", name: "secret") { pullRequest(number: ${pr.number}) { id } } }`,
    );
    expectNoErrors(subject);
    const pullRequestId = (subject.body.data as Record<string, any>).repository.pullRequest.id as string;

    const installation = {
      installationId: 75,
      appId: 580,
      accountId: octocat.id,
      accountType: "User" as const,
      permissions: { metadata: "read", issues: "write" },
      repositoryIds: [secret.id],
      repositorySelection: "all" as const,
    };
    created.tokenMap.set("issues-write-token", { login: "octocat[bot]", id: 975, scopes: [], installation });
    created.tokenMap.set("pull-requests-read-token", {
      login: "octocat[bot]",
      id: 976,
      scopes: [],
      installation: {
        ...installation,
        installationId: 76,
        permissions: { metadata: "read", issues: "write", pull_requests: "read", contents: "read" },
      },
    });

    const comment = (token: string) =>
      graphql(
        app,
        `
          mutation Comment($input: AddCommentInput!) {
            addComment(input: $input) {
              subject {
                ... on PullRequest {
                  reviews {
                    totalCount
                  }
                  commits {
                    totalCount
                  }
                }
              }
              commentEdge {
                node {
                  body
                }
              }
            }
          }
        `,
        { input: { subjectId: pullRequestId, body: "Issues write comment" } },
        { token, operationName: "Comment" },
      );

    // Issues write alone may comment on a pull request conversation, as the REST issue comment route allows, but the
    // pull request node it returns stays unreadable instead of handing back the reviews and commits.
    const denied = await comment("issues-write-token");
    expect((denied.body.data as Record<string, any>).addComment.subject).toBeNull();
    expect(denied.body.errors).toHaveLength(1);
    expect(denied.body.errors![0]!.type).toBe("FORBIDDEN");
    expect((denied.body.data as Record<string, any>).addComment.commentEdge.node.body).toBe("Issues write comment");
    const listed = await rest(app, `/repos/octocat/secret/issues/${pr.number}/comments`);
    expect(((await listed.json()) as Array<{ body: string }>).map((row) => row.body)).toContain("Issues write comment");

    // With pull requests read the same mutation returns the node and the data behind it.
    const allowed = await comment("pull-requests-read-token");
    expectNoErrors(allowed);
    const payload = (allowed.body.data as Record<string, any>).addComment;
    expect(payload.subject.reviews.totalCount).toBe(1);
    expect(payload.subject.commits.totalCount).toBeGreaterThan(0);
  });
});

describe("POST /graphql hardening", () => {
  let app: Hono;
  let store: Store;
  let webhooks: WebhookDispatcher;
  let tokenMap: TokenMap;

  beforeEach(() => {
    const created = createTestApp();
    app = created.app;
    store = created.store;
    webhooks = created.webhooks;
    tokenMap = created.tokenMap;
  });

  function commit(input: Record<string, unknown>, token?: string): Promise<GraphQLResponse> {
    return graphql(
      app,
      `
        mutation Commit($input: CreateCommitOnBranchInput!) {
          createCommitOnBranch(input: $input) {
            commit {
              oid
            }
          }
        }
      `,
      { input },
      { token },
    );
  }

  async function helloWorldRepositoryId(): Promise<string> {
    const response = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            id
          }
        }
      `,
    );
    return (response.body.data as Record<string, any>).repository.id as string;
  }

  it("rejects direct and indirect fragment cycles before execution", async () => {
    const indirect = await graphql(
      app,
      `
        query Cyclic {
          viewer {
            ...CycleA
          }
        }
        fragment CycleA on User {
          login
          ...CycleB
        }
        fragment CycleB on User {
          name
          ...CycleA
        }
      `,
    );
    expect(indirect.status).toBe(200);
    expect(indirect.body.data).toBeNull();
    expect(indirect.body.errors?.[0]?.message).toBe(`Cannot spread fragment "CycleA" within itself via "CycleB".`);

    const direct = await graphql(
      app,
      `
        {
          viewer {
            ...Loop
          }
        }
        fragment Loop on User {
          ...Loop
        }
      `,
    );
    expect(direct.body.data).toBeNull();
    expect(direct.body.errors?.[0]?.message).toBe(`Cannot spread fragment "Loop" within itself.`);

    const nested = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            ...RepositoryLoop
          }
        }
        fragment RepositoryLoop on Repository {
          owner {
            ...RepositoryLoop
          }
        }
      `,
    );
    expect(nested.body.data).toBeNull();
    expect(nested.body.errors?.[0]?.message).toContain(`Cannot spread fragment "RepositoryLoop"`);
  });

  it("rejects an exponential fragment bomb quickly", async () => {
    const levels = 30;
    const fragments = Array.from({ length: levels }, (_, index) =>
      index === levels - 1
        ? `fragment F${index} on Repository { name }`
        : `fragment F${index} on Repository { ...F${index + 1} ...F${index + 1} }`,
    ).join("\n");

    const started = Date.now();
    const response = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            ...F0
          }
        }
        ${fragments}
      `,
    );
    const elapsed = Date.now() - started;

    expect(response.body.data).toBeNull();
    expect(response.body.errors?.[0]?.message).toContain("exceeds the maximum allowed complexity");
    expect(elapsed).toBeLessThan(500);
  });

  it("returns a GraphQL error instead of a 500 for thousands of chained fragments", async () => {
    const count = 5000;
    const fragments = Array.from({ length: count }, (_, index) =>
      index === count - 1 ? `fragment F${index} on User { login }` : `fragment F${index} on User { ...F${index + 1} }`,
    ).join("\n");

    const started = Date.now();
    const response = await graphql(
      app,
      `
        {
          viewer {
            ...F0
          }
        }
        ${fragments}
      `,
    );
    const elapsed = Date.now() - started;

    expect(response.status).toBe(200);
    expect(response.body.data).toBeNull();
    expect(response.body.errors?.[0]?.message).toContain("exceeds the maximum allowed fragment count");
    expect(elapsed).toBeLessThan(2000);
  });

  it("expands a long chain of spread-only fragments without overflowing the stack", async () => {
    const count = 90;
    const fragments = Array.from({ length: count }, (_, index) =>
      index === count - 1 ? `fragment F${index} on User { login }` : `fragment F${index} on User { ...F${index + 1} }`,
    ).join("\n");

    const response = await graphql(
      app,
      `
        {
          viewer {
            ...F0
          }
        }
        ${fragments}
      `,
    );

    expectNoErrors(response);
    expect((response.body.data as Record<string, any>).viewer.login).toBe("octocat");
  });

  it("validates each fragment definition once through a duplicated DAG", async () => {
    const levels = 30;
    const fragments = Array.from({ length: levels }, (_, index) =>
      index === levels - 1
        ? `fragment F${index} on Repository { ...Missing }`
        : `fragment F${index} on Repository { ...F${index + 1} ...F${index + 1} }`,
    ).join("\n");

    await graphql(app, "{ viewer { login } }");

    const started = Date.now();
    const response = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            ...F0
          }
        }
        ${fragments}
      `,
    );
    const elapsed = Date.now() - started;

    expect(response.body.data).toBeNull();
    expect(response.body.errors).toEqual([{ message: `Unknown fragment "Missing".` }]);
    expect(elapsed).toBeLessThan(50);
  });

  it("caps the number of fragment validation errors it collects", async () => {
    const fragments = Array.from(
      { length: 60 },
      (_, index) => `fragment Provided${index} on Repository { ...Undefined${index} }`,
    ).join("\n");

    const response = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            ...Provided0
          }
        }
        ${fragments}
      `,
    );

    expect(response.body.data).toBeNull();
    expect(response.body.errors).toHaveLength(50);
    expect(response.body.errors?.[0]?.message).toBe(`Unknown fragment "Undefined0".`);
    expect(response.body.errors?.[49]?.message).toBe(`Unknown fragment "Undefined49".`);
  });

  it("enforces a resolved-node budget across nested connections", async () => {
    for (let index = 0; index < 20; index += 1) {
      await createIssueRest(app, `Budget issue ${index}`);
    }

    const response = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            issues(first: 20) {
              nodes {
                repository {
                  issues(first: 20) {
                    nodes {
                      number
                      repository {
                        issues(first: 20) {
                          nodes {
                            number
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      `,
    );

    expect(response.body.data).toBeNull();
    expect(response.body.errors?.[0]?.type).toBe("MAX_NODE_LIMIT_EXCEEDED");
  });

  it("rejects a clientMutationId longer than the input limit", async () => {
    const repositoryId = await helloWorldRepositoryId();
    const atLimit = "m".repeat(MAX_CLIENT_MUTATION_ID_BYTES);

    const accepted = await graphql(
      app,
      `
        mutation Create($input: CreateIssueInput!) {
          createIssue(input: $input) {
            clientMutationId
          }
        }
      `,
      { input: { repositoryId, title: "Bounded id", clientMutationId: atLimit } },
    );
    expectNoErrors(accepted);
    expect((accepted.body.data as Record<string, any>).createIssue.clientMutationId).toBe(atLimit);

    const rejected = await graphql(
      app,
      `
        mutation Create($input: CreateIssueInput!) {
          createIssue(input: $input) {
            clientMutationId
          }
        }
      `,
      { input: { repositoryId, title: "Oversized id", clientMutationId: `${atLimit}m` } },
    );
    expect(rejected.status).toBe(200);
    expectSingleNullField(rejected.body.data);
    expect(rejected.body.errors?.[0]?.type).toBe("INVALID_ARGUMENT");
    expect(rejected.body.errors?.[0]?.path).toEqual(["createIssue"]);
    expect(rejected.body.errors?.[0]?.message).toBe(
      `The clientMutationId exceeds the maximum allowed length of ${MAX_CLIENT_MUTATION_ID_BYTES} bytes.`,
    );
  });

  it("stops aliased scalar fields once the response size budget is exceeded", async () => {
    const body = "x".repeat(64 * 1024);
    const issue = await createIssueRest(app, "Large body", { body });
    const selections = aliasSelections("body", body.length);

    const response = await graphql(
      app,
      `{ repository(owner: "octocat", name: "hello-world") { issue(number: ${issue.number}) { ${selections} } } }`,
    );

    expect(response.status).toBe(200);
    expect(response.body.data).toBeNull();
    expect(response.body.errors?.[0]?.type).toBe("MAX_RESPONSE_SIZE_EXCEEDED");
    expect(response.body.errors?.[0]?.message).toBe(
      `Response size exceeds the maximum allowed budget of ${MAX_RESPONSE_BYTES} bytes.`,
    );
  });

  it("applies the response size budget to mutation payloads", async () => {
    const body = "y".repeat(64 * 1024);
    const issue = await createIssueRest(app, "Large mutation body", { body });
    const issueQuery = await graphql(
      app,
      `{ repository(owner: "octocat", name: "hello-world") { issue(number: ${issue.number}) { id } } }`,
    );
    const issueId = (issueQuery.body.data as Record<string, any>).repository.issue.id as string;
    const selections = aliasSelections("body", body.length);

    const response = await graphql(
      app,
      `
        mutation Close($input: CloseIssueInput!) {
          closeIssue(input: $input) {
            issue {
              ${selections}
            }
          }
        }
      `,
      { input: { issueId } },
    );

    expect(response.status).toBe(200);
    expect(response.body.data).toBeNull();
    expect(response.body.errors?.[0]?.type).toBe("MAX_RESPONSE_SIZE_EXCEEDED");
  });

  it("rejects a non-string clientMutationId and measures the limit in bytes", async () => {
    const repositoryId = await helloWorldRepositoryId();

    const nonString = await graphql(
      app,
      `
        mutation Create($input: CreateIssueInput!) {
          createIssue(input: $input) {
            clientMutationId
          }
        }
      `,
      { input: { repositoryId, title: "Number id", clientMutationId: 7 } },
    );
    expect(nonString.status).toBe(200);
    expectSingleNullField(nonString.body.data);
    expect(nonString.body.errors?.[0]?.type).toBe("INVALID_ARGUMENT");
    expect(nonString.body.errors?.[0]?.message).toBe("The clientMutationId must be a string.");

    const counts = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            issues {
              totalCount
            }
          }
        }
      `,
    );
    expect((counts.body.data as Record<string, any>).repository.issues.totalCount).toBe(0);

    const multibyte = "\u00e9".repeat(MAX_CLIENT_MUTATION_ID_BYTES / 2);
    expect(Buffer.byteLength(multibyte, "utf8")).toBe(MAX_CLIENT_MUTATION_ID_BYTES);

    const accepted = await graphql(
      app,
      `
        mutation Create($input: CreateIssueInput!) {
          createIssue(input: $input) {
            clientMutationId
          }
        }
      `,
      { input: { repositoryId, title: "Multibyte id", clientMutationId: multibyte } },
    );
    expectNoErrors(accepted);
    expect((accepted.body.data as Record<string, any>).createIssue.clientMutationId).toBe(multibyte);

    const rejected = await graphql(
      app,
      `
        mutation Create($input: CreateIssueInput!) {
          createIssue(input: $input) {
            clientMutationId
          }
        }
      `,
      { input: { repositoryId, title: "Multibyte id over limit", clientMutationId: `${multibyte}\u00e9` } },
    );
    expectSingleNullField(rejected.body.data);
    expect(rejected.body.errors?.[0]?.type).toBe("INVALID_ARGUMENT");
    expect(rejected.body.errors?.[0]?.message).toBe(
      `The clientMutationId exceeds the maximum allowed length of ${MAX_CLIENT_MUTATION_ID_BYTES} bytes.`,
    );

    const enumLiteral = await graphql(
      app,
      `mutation { createIssue(input: { repositoryId: "${repositoryId}", title: "Enum id", clientMutationId: FOO }) { clientMutationId } }`,
    );
    expectSingleNullField(enumLiteral.body.data);
    expect(enumLiteral.body.errors?.[0]?.type).toBe("INVALID_ARGUMENT");
    expect(enumLiteral.body.errors?.[0]?.message).toBe("The clientMutationId must be a string.");
  });

  it("rejects an enum clientMutationId inside an input variable default", async () => {
    const repositoryId = await helloWorldRepositoryId();
    const response = await graphql(
      app,
      `
        mutation Create($input: CreateIssueInput = { repositoryId: "${repositoryId}", title: "Default input", clientMutationId: FOO }) {
          createIssue(input: $input) {
            clientMutationId
          }
        }
      `,
    );
    expect(response.status).toBe(200);
    expectSingleNullField(response.body.data);
    expect(response.body.errors?.[0]?.type).toBe("INVALID_ARGUMENT");
    expect(response.body.errors?.[0]?.message).toBe("The clientMutationId must be a string.");

    const counts = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            issues {
              totalCount
            }
          }
        }
      `,
    );
    expect((counts.body.data as Record<string, any>).repository.issues.totalCount).toBe(0);
  });

  it("rejects an enum clientMutationId from a string variable default", async () => {
    const repositoryId = await helloWorldRepositoryId();
    const rejected = await graphql(
      app,
      `
        mutation Create($id: String = FOO) {
          createIssue(input: { repositoryId: "${repositoryId}", title: "Enum default", clientMutationId: $id }) {
            clientMutationId
          }
        }
      `,
    );
    expect(rejected.status).toBe(200);
    expectSingleNullField(rejected.body.data);
    expect(rejected.body.errors?.[0]?.type).toBe("INVALID_ARGUMENT");
    expect(rejected.body.errors?.[0]?.message).toBe("The clientMutationId must be a string.");

    const counts = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            issues {
              totalCount
            }
          }
        }
      `,
    );
    expect((counts.body.data as Record<string, any>).repository.issues.totalCount).toBe(0);

    const accepted = await graphql(
      app,
      `
        mutation Create($id: String = "quoted") {
          createIssue(input: { repositoryId: "${repositoryId}", title: "Quoted default", clientMutationId: $id }) {
            clientMutationId
          }
        }
      `,
    );
    expectNoErrors(accepted);
    expect((accepted.body.data as Record<string, any>).createIssue.clientMutationId).toBe("quoted");
  });

  it("bounds, deduplicates, and truncates validation diagnostics", async () => {
    const selections = Array.from({ length: 200 }, (_, index) => `alias${index}: missing${index}`).join(" ");
    const many = await graphql(app, `{ viewer { ${selections} } }`);
    expect(many.status).toBe(200);
    expect(many.body.data).toBeNull();
    expect(many.body.errors).toHaveLength(50);

    const repeated = await graphql(
      app,
      `
        {
          viewer {
            a: nope
            b: nope
            c: nope
          }
        }
      `,
    );
    expect(repeated.body.errors).toHaveLength(1);

    const longName = "n".repeat(4096);
    const long = await graphql(app, `{ viewer { ${longName} } }`);
    const message = long.body.errors?.[0]?.message ?? "";
    expect(message).toContain(`"${"n".repeat(128)}..."`);
    expect(message.length).toBeLessThan(200);

    const fragments = Array.from({ length: 60 }, (_, index) => `fragment C${index} on User { ...C${index} }`).join(
      "\n",
    );
    const cycles = await graphql(
      app,
      `
        {
          viewer {
            login
          }
        }
        ${fragments}
      `,
    );
    expect(cycles.body.data).toBeNull();
    expect(cycles.body.errors).toHaveLength(50);
    expect(cycles.body.errors?.[0]?.message).toBe(`Cannot spread fragment "C0" within itself.`);

    const variables = Array.from({ length: 60 }, (_, index) => `$v${index}`).join(", ");
    const undeclared = await graphql(app, `{ nodes(ids: [${variables}]) { __typename } }`);
    expect(undeclared.body.data).toBeNull();
    expect(undeclared.body.errors).toHaveLength(50);
    expect(undeclared.body.errors?.[0]?.message).toBe(`Variable "$v0" is not defined.`);

    const longVariable = "v".repeat(4096);
    const truncatedVariable = await graphql(app, `{ nodes(ids: [$${longVariable}]) { __typename } }`);
    const variableMessage = truncatedVariable.body.errors?.[0]?.message ?? "";
    expect(variableMessage).toContain(`"$${"v".repeat(128)}..."`);
    expect(variableMessage.length).toBeLessThan(200);
  });

  it("charges the exact JSON envelope size", () => {
    expect(JSON.stringify({ data: 0 }).length - 1).toBe(RESPONSE_ENVELOPE_BYTES);
  });

  it("rejects a single scalar larger than the response budget without growing the response", async () => {
    const body = "z".repeat(MAX_RESPONSE_BYTES + 4096);
    const issue = await createIssueRest(app, "Oversized body", { body });

    const response = await graphql(
      app,
      `{ repository(owner: "octocat", name: "hello-world") { issue(number: ${issue.number}) { body } } }`,
    );

    expect(response.status).toBe(200);
    expect(response.body.data).toBeNull();
    expect(response.body.errors?.[0]?.type).toBe("MAX_RESPONSE_SIZE_EXCEEDED");
    expect(JSON.stringify(response.body).length).toBeLessThan(1024);
  });

  it("resolves multi-alias selections through fragments in queries and mutations", async () => {
    await createIssueRest(app, "Alias source", { body: "Alias body" });
    const repositoryId = await helloWorldRepositoryId();

    const query = await graphql(
      app,
      `
        query Aliases {
          repository(owner: "octocat", name: "hello-world") {
            issue(number: 1) {
              ...IssueBody
              ... on Issue {
                second: body
              }
            }
          }
        }
        fragment IssueBody on Issue {
          first: body
          titleText: title
        }
      `,
    );
    expectNoErrors(query);
    expect(query.body.data).toEqual({
      repository: { issue: { first: "Alias body", titleText: "Alias source", second: "Alias body" } },
    });

    const mutation = await graphql(
      app,
      `
        mutation AliasedCreate($input: CreateIssueInput!) {
          createIssue(input: $input) {
            echoed: clientMutationId
            repeated: clientMutationId
            issue {
              heading: title
              text: body
            }
          }
        }
      `,
      {
        input: {
          repositoryId,
          title: "Aliased mutation",
          body: "Mutation body",
          clientMutationId: "aliased",
        },
      },
    );
    expectNoErrors(mutation);
    expect((mutation.body.data as Record<string, any>).createIssue).toEqual({
      echoed: "aliased",
      repeated: "aliased",
      issue: { heading: "Aliased mutation", text: "Mutation body" },
    });
  });

  it("applies installation permissions to private issues and contents", async () => {
    const created = createTestApp();
    app = created.app;
    store = created.store;
    tokenMap = created.tokenMap;

    const issueResponse = await rest(app, "/repos/octocat/secret/issues", {
      method: "POST",
      body: JSON.stringify({ title: "Private issue" }),
    });
    expect(issueResponse.status).toBe(201);
    const issue = (await issueResponse.json()) as { number: number };

    const gh = getGitHubStore(store);
    const owner = gh.users.findOneBy("login", "octocat")!;
    const secret = gh.repos.findOneBy("full_name", "octocat/secret")!;
    const installation = {
      installationId: 7,
      appId: 555,
      accountId: owner.id,
      accountType: "User" as const,
      permissions: { metadata: "read" },
      repositoryIds: [secret.id],
      repositorySelection: "all" as const,
    };
    tokenMap.set("metadata-token", { login: "octocat[bot]", id: 900, scopes: [], installation });

    const query = `
      {
        repository(owner: "octocat", name: "secret") {
          nameWithOwner
          issue(number: ${issue.number}) {
            title
            body
          }
          issues(first: 5) {
            totalCount
            nodes {
              title
            }
          }
          defaultBranchRef {
            name
          }
          object(expression: "main") {
            ... on Commit {
              oid
            }
          }
          releases(first: 1) {
            totalCount
          }
        }
      }
    `;

    const denied = await graphql(app, query, undefined, { token: "metadata-token" });
    expect(denied.body.errors ?? []).toEqual([]);
    const data = denied.body.data as Record<string, any>;
    expect(data.repository.nameWithOwner).toBe("octocat/secret");
    expect(data.repository.issue).toBeNull();
    expect(data.repository.issues.totalCount).toBe(0);
    expect(data.repository.issues.nodes).toEqual([]);
    expect(data.repository.defaultBranchRef).toBeNull();
    expect(data.repository.object).toBeNull();
    expect(data.repository.releases.totalCount).toBe(0);

    tokenMap.set("contents-token", {
      login: "octocat[bot]",
      id: 901,
      scopes: [],
      installation: { ...installation, permissions: { metadata: "read", contents: "read" } },
    });

    const contents = await graphql(app, query, undefined, { token: "contents-token" });
    const contentsData = contents.body.data as Record<string, any>;
    expect(contentsData.repository.defaultBranchRef.name).toBe("main");
    expect(contentsData.repository.object?.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(contentsData.repository.issue).toBeNull();
    expect(contentsData.repository.issues.totalCount).toBe(0);
  });

  it("denies commit trees and blob contents without contents permission", async () => {
    const created = createTestApp();
    app = created.app;
    store = created.store;
    tokenMap = created.tokenMap;

    const gh = getGitHubStore(store);
    const owner = gh.users.findOneBy("login", "octocat")!;
    const secret = gh.repos.findOneBy("full_name", "octocat/secret")!;
    const pr = await createPullRequestFrom(app, "octocat", "secret", "private-work");

    const installation = {
      installationId: 11,
      appId: 556,
      accountId: owner.id,
      accountType: "User" as const,
      permissions: { metadata: "read", pull_requests: "read" },
      repositoryIds: [secret.id],
      repositorySelection: "all" as const,
    };
    const pullsUser: AuthUser = { login: "octocat[bot]", id: 902, scopes: [], installation };
    tokenMap.set("pull-token", pullsUser);

    const query = `
      query Tree($number: Int!) {
        repository(owner: "octocat", name: "secret") {
          object(expression: "main:README.md") {
            oid
          }
          pullRequest(number: $number) {
            commits(first: 5) {
              totalCount
              nodes {
                commit {
                  oid
                  parents(first: 5) {
                    totalCount
                  }
                  tree {
                    oid
                    entries {
                      path
                    }
                  }
                }
              }
            }
          }
        }
      }
    `;

    const denied = await graphql(app, query, { number: pr.number }, { token: "pull-token" });
    expectNoErrors(denied);
    const deniedRepo = (denied.body.data as Record<string, any>).repository;
    expect(deniedRepo.object).toBeNull();
    expect(deniedRepo.pullRequest.commits.totalCount).toBeGreaterThan(0);
    for (const node of deniedRepo.pullRequest.commits.nodes) {
      expect(node.commit.oid).toMatch(/^[0-9a-f]{40}$/);
      expect(node.commit.tree).toBeNull();
      // Commit history is contents too, so a pull request reader cannot walk outside the pull request through parents.
      expect(node.commit.parents.totalCount).toBe(0);
    }

    const contentsUser: AuthUser = {
      login: "octocat[bot]",
      id: 903,
      scopes: [],
      installation: { ...installation, permissions: { metadata: "read", pull_requests: "read", contents: "read" } },
    };
    tokenMap.set("contents-token", contentsUser);

    const allowed = await graphql(app, query, { number: pr.number }, { token: "contents-token" });
    expectNoErrors(allowed);
    const allowedRepo = (allowed.body.data as Record<string, any>).repository;
    expect(allowedRepo.object.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(allowedRepo.pullRequest.commits.nodes[0].commit.tree.entries[0].path).toBe("README.md");
    expect(allowedRepo.pullRequest.commits.nodes[0].commit.parents.totalCount).toBeGreaterThan(0);

    // Blob text, byteSize, and isBinary are only reachable through contents-gated fields, so the resolvers are
    // exercised directly for the denied case.
    const blob = gh.blobs.findBy("repo_id", secret.id)[0]!;
    const blobFields = (githubSchema.types.Blob as ObjectTypeDefinition).fields;
    const blobParent = { __typename: "Blob", entity: blob, repository: secret };
    const contextFor = (authUser: AuthUser) => ({
      gh,
      store,
      webhooks,
      baseUrl: base,
      authUser,
      actor: null,
      variables: {},
      cost: 0,
    });

    expect(blobFields.byteSize!.resolve!(blobParent, {}, contextFor(pullsUser))).toBeNull();
    expect(blobFields.text!.resolve!(blobParent, {}, contextFor(pullsUser))).toBeNull();
    expect(blobFields.isBinary!.resolve!(blobParent, {}, contextFor(pullsUser))).toBeNull();
    expect(blobFields.byteSize!.resolve!(blobParent, {}, contextFor(contentsUser))).toBeGreaterThan(0);
    expect(blobFields.text!.resolve!(blobParent, {}, contextFor(contentsUser))).toContain("# secret");
  });

  it("resolves PullRequestCommit nodes only for commits that belong to a pull request", async () => {
    const gh = getGitHubStore(store);
    const owner = gh.users.findOneBy("login", "octocat")!;
    const secret = gh.repos.findOneBy("full_name", "octocat/secret")!;
    const installation = {
      installationId: 31,
      appId: 560,
      accountId: owner.id,
      accountType: "User" as const,
      permissions: { metadata: "read", pull_requests: "read" },
      repositoryIds: [secret.id],
      repositorySelection: "all" as const,
    };
    tokenMap.set("pull-requests-token", { login: "octocat[bot]", id: 920, scopes: [], installation });

    // A commit on a branch that no pull request includes.
    const mainHead = await branchHead(app, "octocat", "secret", "main");
    const unrelatedRef = await rest(app, "/repos/octocat/secret/git/refs", {
      method: "POST",
      body: JSON.stringify({ ref: "refs/heads/unrelated", sha: mainHead }),
    });
    expect(unrelatedRef.status).toBe(201);
    await commitFile(app, "octocat", "secret", "unrelated", "README.md", "# unrelated\n");
    const unrelatedHead = await branchHead(app, "octocat", "secret", "unrelated");
    const unrelatedCommit = gh.commits.findBy("repo_id", secret.id).find((commit) => commit.sha === unrelatedHead)!;

    const pr = await createPullRequestFrom(app, "octocat", "secret", "private-work");

    const nodeIdOf = (type: string, id: number) => Buffer.from(`0:${type}${id}`).toString("base64").replace(/=+$/, "");
    const nodeQuery = `
      query PullCommitNode($id: ID!) {
        node(id: $id) {
          __typename
          ... on PullRequestCommit {
            commit {
              oid
              messageHeadline
            }
          }
        }
      }
    `;

    // The unrelated commit belongs to no pull request, so its PullRequestCommit id stays unresolved.
    const unrelated = await graphql(
      app,
      nodeQuery,
      { id: nodeIdOf("PullRequestCommit", unrelatedCommit.id) },
      { token: "pull-requests-token" },
    );
    expectNoErrors(unrelated);
    expect(unrelated.body.data).toEqual({ node: null });

    // A commit that belongs to a readable pull request still resolves through the same kind of node id.
    const listed = await graphql(
      app,
      `
        query PullCommitIds($number: Int!) {
          repository(owner: "octocat", name: "secret") {
            pullRequest(number: $number) {
              headRefOid
              commits(first: 5) {
                nodes {
                  id
                }
              }
            }
          }
        }
      `,
      { number: pr.number },
      { operationName: "PullCommitIds" },
    );
    expectNoErrors(listed);
    const pull = (listed.body.data as Record<string, any>).repository.pullRequest;
    const included = await graphql(
      app,
      nodeQuery,
      { id: pull.commits.nodes[0].id as string },
      { token: "pull-requests-token" },
    );
    expectNoErrors(included);
    const node = (included.body.data as Record<string, any>).node;
    expect(node.__typename).toBe("PullRequestCommit");
    expect(node.commit.oid).toBe(pull.headRefOid);

    // The same commit is still out of reach through its Commit node id, which requires contents read. Both the commit
    // the caller can see through the pull request and the unrelated one answer through the direct Commit type.
    const includedCommit = gh.commits.findBy("repo_id", secret.id).find((commit) => commit.sha === pull.headRefOid)!;
    expect(includedCommit.id).not.toBe(unrelatedCommit.id);
    for (const commit of [unrelatedCommit, includedCommit]) {
      const asCommit = await graphql(
        app,
        nodeQuery,
        { id: nodeIdOf("Commit", commit.id) },
        { token: "pull-requests-token" },
      );
      expectNoErrors(asCommit);
      expect(asCommit.body.data).toEqual({ node: null });
    }
  });

  it("authorizes PullRequestCommit nodes against the pull request's repository", async () => {
    const gh = getGitHubStore(store);
    const octocat = gh.users.findOneBy("login", "octocat")!;
    const outsider = gh.users.findOneBy("login", "outsider")!;
    const secret = gh.repos.findOneBy("full_name", "octocat/secret")!;

    // The outsider collaborates on the private repository and forks it, so both sides of the pull request are private.
    gh.collaborators.insert({ repo_id: secret.id, user_id: outsider.id, permission: "push" });
    const forkResponse = await rest(
      app,
      "/repos/octocat/secret/forks",
      { method: "POST", body: JSON.stringify({ name: "secret" }) },
      "outsider-token",
    );
    expect(forkResponse.status).toBe(202);
    const fork = gh.repos.findOneBy("full_name", "outsider/secret")!;
    expect(fork.private).toBe(true);
    expect(fork.forked_from_id).toBe(secret.id);

    const forkMainResponse = await rest(app, "/repos/outsider/secret/branches/main", {}, "outsider-token");
    const forkMain = ((await forkMainResponse.json()) as { commit: { sha: string } }).commit.sha;
    const forkRef = await rest(
      app,
      "/repos/outsider/secret/git/refs",
      { method: "POST", body: JSON.stringify({ ref: "refs/heads/fork-work", sha: forkMain }) },
      "outsider-token",
    );
    expect(forkRef.status).toBe(201);
    await commitFile(app, "outsider", "secret", "fork-work", "README.md", "# fork work\n", "outsider-token");

    const created = await rest(app, "/repos/octocat/secret/pulls", {
      method: "POST",
      body: JSON.stringify({ title: "Fork work", head: "outsider:fork-work", base: "main" }),
    });
    expect(created.status).toBe(201);
    const pr = (await created.json()) as { number: number };

    const forkOnly = {
      installationId: 41,
      appId: 561,
      accountId: outsider.id,
      accountType: "User" as const,
      permissions: { metadata: "read", pull_requests: "read" },
      repositoryIds: [fork.id],
      repositorySelection: "all" as const,
    };
    const baseOnly = { ...forkOnly, installationId: 42, accountId: octocat.id, repositoryIds: [secret.id] };
    tokenMap.set("fork-only-token", { login: "outsider[bot]", id: 941, scopes: [], installation: forkOnly });
    tokenMap.set("base-only-token", { login: "octocat[bot]", id: 942, scopes: [], installation: baseOnly });

    const forkHeadResponse = await rest(app, "/repos/outsider/secret/branches/fork-work", {}, "outsider-token");
    const forkHead = ((await forkHeadResponse.json()) as { commit: { sha: string } }).commit.sha;
    const workCommit = gh.commits.findBy("repo_id", fork.id).find((commit) => commit.sha === forkHead)!;
    const nodeIdOf = (type: string, id: number) => Buffer.from(`0:${type}${id}`).toString("base64").replace(/=+$/, "");
    const workCommitId = nodeIdOf("PullRequestCommit", workCommit.id);
    const nodeQuery = `
      query PullCommitNode($id: ID!) {
        node(id: $id) {
          __typename
          ... on PullRequestCommit {
            commit {
              oid
            }
          }
        }
      }
    `;

    // A reader of the private fork alone cannot learn that the fork's commit belongs to a pull request in the private
    // base repository, even though the commit itself is stored in the fork.
    const forkReader = await graphql(app, nodeQuery, { id: workCommitId }, { token: "fork-only-token" });
    expectNoErrors(forkReader);
    expect(forkReader.body.data).toEqual({ node: null });

    // A reader of the private base repository can list the pull request's commits, and the same ids resolve through
    // Relay, so both paths agree about which commits the pull request contains.
    const listed = await graphql(
      app,
      `
        query ForkCommits($number: Int!) {
          repository(owner: "octocat", name: "secret") {
            pullRequest(number: $number) {
              commits(first: 10) {
                totalCount
                nodes {
                  id
                }
              }
            }
          }
        }
      `,
      { number: pr.number },
      { token: "base-only-token", operationName: "ForkCommits" },
    );
    expectNoErrors(listed);
    const commits = (listed.body.data as Record<string, any>).repository.pullRequest.commits;
    // The fork's synthetic root commit and the work commit, matching the REST commit list for fork pull requests.
    expect(commits.totalCount).toBe(2);
    expect(commits.nodes.map((node: { id: string }) => node.id)).toContain(workCommitId);

    const baseReader = await graphql(app, nodeQuery, { id: workCommitId }, { token: "base-only-token" });
    expectNoErrors(baseReader);
    const node = (baseReader.body.data as Record<string, any>).node;
    expect(node.__typename).toBe("PullRequestCommit");
    expect(node.commit.oid).toBe(forkHead);
  });

  it("withholds inaccessible head-repository metadata and history from pull request commits", async () => {
    const gh = getGitHubStore(store);
    const octocat = gh.users.findOneBy("login", "octocat")!;
    const outsider = gh.users.findOneBy("login", "outsider")!;
    const secret = gh.repos.findOneBy("full_name", "octocat/secret")!;

    // The outsider collaborates on the private repository and forks it, so the head repository stays private.
    gh.collaborators.insert({ repo_id: secret.id, user_id: outsider.id, permission: "push" });
    const forkResponse = await rest(
      app,
      "/repos/octocat/secret/forks",
      { method: "POST", body: JSON.stringify({ name: "secret" }) },
      "outsider-token",
    );
    expect(forkResponse.status).toBe(202);
    const fork = gh.repos.findOneBy("full_name", "outsider/secret")!;

    const forkMainResponse = await rest(app, "/repos/outsider/secret/branches/main", {}, "outsider-token");
    const forkMain = ((await forkMainResponse.json()) as { commit: { sha: string } }).commit.sha;
    await rest(
      app,
      "/repos/outsider/secret/git/refs",
      { method: "POST", body: JSON.stringify({ ref: "refs/heads/fork-work", sha: forkMain }) },
      "outsider-token",
    );
    await commitFile(app, "outsider", "secret", "fork-work", "README.md", "# fork work\n", "outsider-token");

    const created = await rest(app, "/repos/octocat/secret/pulls", {
      method: "POST",
      body: JSON.stringify({ title: "Fork work", head: "outsider:fork-work", base: "main" }),
    });
    expect(created.status).toBe(201);
    const pr = (await created.json()) as { number: number };

    const forkOnly = {
      installationId: 41,
      appId: 561,
      accountId: outsider.id,
      accountType: "User" as const,
      permissions: { metadata: "read", pull_requests: "read" },
      repositoryIds: [fork.id],
      repositorySelection: "all" as const,
    };
    const baseOnly = { ...forkOnly, installationId: 42, accountId: octocat.id, repositoryIds: [secret.id] };
    tokenMap.set("fork-only-token", { login: "outsider[bot]", id: 941, scopes: [], installation: forkOnly });
    tokenMap.set("base-only-token", { login: "octocat[bot]", id: 942, scopes: [], installation: baseOnly });

    const forkHeadResponse = await rest(app, "/repos/outsider/secret/branches/fork-work", {}, "outsider-token");
    const forkHead = ((await forkHeadResponse.json()) as { commit: { sha: string } }).commit.sha;
    const workCommit = gh.commits.findBy("repo_id", fork.id).find((commit) => commit.sha === forkHead)!;
    const workCommitId = Buffer.from(`0:PullRequestCommit${workCommit.id}`).toString("base64").replace(/=+$/, "");

    const commitVisibility = `
      commit {
        oid
        repository { nameWithOwner }
        url
        commitUrl
        commitResourcePath
        parents(first: 5) { totalCount }
      }
    `;
    const nodeQuery = `
      query PullCommitVisibility($id: ID!) {
        node(id: $id) {
          __typename
          ... on PullRequestCommit {
            ${commitVisibility}
          }
        }
      }
    `;

    // A caller that can read only the private base repository still learns the pull request membership, but the
    // private head repository's metadata and history stay hidden through the Relay node.
    const baseReader = await graphql(app, nodeQuery, { id: workCommitId }, { token: "base-only-token" });
    expectNoErrors(baseReader);
    const baseNode = (baseReader.body.data as Record<string, any>).node;
    expect(baseNode.__typename).toBe("PullRequestCommit");
    expect(baseNode.commit.oid).toBe(forkHead);
    expect(baseNode.commit.repository).toBeNull();
    expect(baseNode.commit.url).toBeNull();
    // The commit URLs and resource paths embed the head repository's name, so they stay null for the same reason.
    expect(baseNode.commit.commitUrl).toBeNull();
    expect(baseNode.commit.commitResourcePath).toBeNull();
    expect(baseNode.commit.parents.totalCount).toBe(0);
    expect(JSON.stringify(baseReader.body)).not.toContain("outsider/secret");

    // The same visibility rules apply to the pull request commit connection.
    const connectionQuery = `
      query PullCommitConnectionVisibility($number: Int!) {
        repository(owner: "octocat", name: "secret") {
          pullRequest(number: $number) {
            headRepository { nameWithOwner }
            commits(first: 10) {
              totalCount
              nodes {
                id
                ${commitVisibility}
              }
            }
          }
        }
      }
    `;
    const baseConnection = await graphql(
      app,
      connectionQuery,
      { number: pr.number },
      {
        token: "base-only-token",
        operationName: "PullCommitConnectionVisibility",
      },
    );
    expectNoErrors(baseConnection);
    const basePull = (baseConnection.body.data as Record<string, any>).repository.pullRequest;
    expect(basePull.headRepository).toBeNull();
    expect(basePull.commits.totalCount).toBe(2);
    expect(basePull.commits.nodes.find((node: Record<string, any>) => node.commit.oid === forkHead)).toBeDefined();
    for (const commitNode of basePull.commits.nodes) {
      expect(commitNode.commit.repository).toBeNull();
      expect(commitNode.commit.url).toBeNull();
      expect(commitNode.commit.commitUrl).toBeNull();
      expect(commitNode.commit.commitResourcePath).toBeNull();
      expect(commitNode.commit.parents.totalCount).toBe(0);
    }

    // A caller with access to both sides still receives the head repository metadata and history.
    const fullReader = await graphql(app, nodeQuery, { id: workCommitId }, { token: "outsider-token" });
    expectNoErrors(fullReader);
    const fullNode = (fullReader.body.data as Record<string, any>).node;
    expect(fullNode.commit.repository.nameWithOwner).toBe("outsider/secret");
    expect(fullNode.commit.url).toBe(`${base}/outsider/secret/commit/${forkHead}`);
    expect(fullNode.commit.commitUrl).toBe(`${base}/outsider/secret/commit/${forkHead}`);
    expect(fullNode.commit.commitResourcePath).toBe(`/outsider/secret/commit/${forkHead}`);
    expect(fullNode.commit.parents.totalCount).toBe(1);
  });

  it("bounds resolver work for pull request commits behind a large commit bucket and reuses graph results", async () => {
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const owner = gh.users.findOneBy("login", "octocat")!;
    const pr = await createPullRequestFrom(app, "octocat", "hello-world", "bounded-work");
    const pullRequest = gh.pullRequests.findBy("repo_id", repo.id).find((candidate) => candidate.number === pr.number)!;

    // A large bucket of commits in the same repository, none of them reachable from the pull request head.
    const at = new Date(0).toISOString();
    for (let index = 0; index < 600; index += 1) {
      gh.commits.insert({
        repo_id: repo.id,
        sha: `unrelated-${String(index).padStart(4, "0")}`,
        node_id: "",
        message: `Unrelated commit ${index}`,
        author_name: "Octocat",
        author_email: "octocat@example.com",
        author_date: at,
        committer_name: "Octocat",
        committer_email: "octocat@example.com",
        committer_date: at,
        tree_sha: "unrelated-tree",
        parent_shas: index === 0 ? [] : [`unrelated-${String(index - 1).padStart(4, "0")}`],
        user_id: owner.id,
      });
    }

    const commitsField = (githubSchema.types.PullRequest as ObjectTypeDefinition).fields.commits!;
    const context: any = {
      gh,
      store,
      webhooks,
      baseUrl: base,
      authUser: { login: "octocat", id: 1, scopes: ["repo", "user"] },
      actor: null,
      variables: {},
      cost: 0,
    };
    const parent = { entity: pullRequest, repository: repo };

    const first = (await commitsField.resolve!(parent, { first: 10 }, context)) as any;
    expect(first.totalCount).toBe(1);
    expect(first.nodes[0].sha).toBe(pullRequest.head_sha);
    // The unrelated rows are never scanned or charged, so the work tracks the reachable history only.
    expect(context.resolverWork).toBeGreaterThan(0);
    expect(context.resolverWork).toBeLessThan(50);
    const firstWork = context.resolverWork;

    const repeated = (await commitsField.resolve!(parent, { first: 10 }, context)) as any;
    // A repeated connection alias reuses the cached nodes and charges no additional work.
    expect(repeated.nodes.map((node: Record<string, any>) => node.id)).toEqual(
      first.nodes.map((node: Record<string, any>) => node.id),
    );
    expect(context.resolverWork).toBe(firstWork);

    // A distinct pull request that shares the same head and base reuses the reachability walk, yet its set
    // difference is still metered, so the second request costs additional work.
    const shared = gh.pullRequests.insert({
      node_id: "",
      number: 900,
      repo_id: pullRequest.repo_id,
      title: "Shared head",
      body: null,
      state: "open",
      locked: false,
      user_id: pullRequest.user_id,
      assignee_ids: [],
      label_ids: [],
      milestone_id: null,
      head_ref: pullRequest.head_ref,
      head_sha: pullRequest.head_sha,
      head_repo_id: pullRequest.head_repo_id,
      base_ref: pullRequest.base_ref,
      base_sha: pullRequest.base_sha,
      base_repo_id: pullRequest.base_repo_id,
      merged: false,
      merged_at: null,
      merged_by_id: null,
      merge_commit_sha: null,
      mergeable: null,
      mergeable_state: "clean",
      comments: 0,
      review_comments: 0,
      commits: 0,
      additions: 0,
      deletions: 0,
      changed_files: 0,
      draft: false,
      requested_reviewer_ids: [],
      requested_team_ids: [],
      closed_at: null,
      auto_merge: null,
    });
    const sharedResult = (await commitsField.resolve!(
      { entity: shared, repository: repo },
      { first: 10 },
      context,
    )) as any;
    expect(sharedResult.totalCount).toBe(1);
    expect(context.resolverWork).toBeGreaterThan(firstWork);
    expect(context.resolverWork).toBeLessThan(MAX_RESOLVER_WORK);
  });

  it("charges pull request candidates lazily inside a large head-repository bucket", async () => {
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const owner = gh.users.findOneBy("login", "octocat")!;

    // Prepare the pull request branch before seeding the bucket so the real pull request is inserted last.
    const mainHead = await branchHead(app, "octocat", "hello-world", "main");
    await rest(app, "/repos/octocat/hello-world/git/refs", {
      method: "POST",
      body: JSON.stringify({ ref: "refs/heads/candidate-bucket", sha: mainHead }),
    });
    await commitFile(app, "octocat", "hello-world", "candidate-bucket", "README.md", "# candidate work\n");
    const head = await branchHead(app, "octocat", "hello-world", "candidate-bucket");

    const unrelatedPr = {
      node_id: "",
      repo_id: repo.id,
      title: "Unrelated",
      body: null,
      state: "open" as const,
      locked: false,
      user_id: owner.id,
      assignee_ids: [],
      label_ids: [],
      milestone_id: null,
      head_ref: "unrelated",
      head_repo_id: repo.id,
      base_ref: "main",
      base_sha: mainHead,
      base_repo_id: repo.id,
      merged: false,
      merged_at: null,
      merged_by_id: null,
      merge_commit_sha: null,
      mergeable: null,
      mergeable_state: "clean",
      comments: 0,
      review_comments: 0,
      commits: 0,
      additions: 0,
      deletions: 0,
      changed_files: 0,
      draft: false,
      requested_reviewer_ids: [],
      requested_team_ids: [],
      closed_at: null,
      auto_merge: null,
    };
    for (let index = 0; index < 300; index += 1) {
      gh.pullRequests.insert({ ...unrelatedPr, number: 2000 + index, head_sha: `missing-head-${index}` });
    }

    const created = await rest(app, "/repos/octocat/hello-world/pulls", {
      method: "POST",
      body: JSON.stringify({ title: "Candidate work", head: "candidate-bucket", base: "main" }),
    });
    expect(created.status).toBe(201);

    const workCommit = gh.commits.findBy("repo_id", repo.id).find((commit) => commit.sha === head)!;
    const id = Buffer.from(`0:PullRequestCommit${workCommit.id}`).toString("base64").replace(/=+$/, "");
    const context: any = {
      gh,
      store,
      webhooks,
      baseUrl: base,
      authUser: { login: "octocat", id: 1, scopes: ["repo", "user"] },
      actor: null,
      variables: {},
      cost: 0,
    };

    const resolved = (await githubSchema.query.node!.resolve!(null, { id }, context)) as any;
    expect(resolved?.__typename).toBe("PullRequestCommit");
    // Every candidate examined is charged, so scanning the bucket is metered rather than free.
    expect(context.resolverWork).toBeGreaterThan(300);
    expect(context.resolverWork).toBeLessThan(MAX_RESOLVER_WORK);

    // Repeating the same Relay lookup reuses the cached membership and charges no additional work.
    const workAfterFirst = context.resolverWork;
    const again = (await githubSchema.query.node!.resolve!(null, { id }, context)) as any;
    expect(again?.__typename).toBe("PullRequestCommit");
    expect(context.resolverWork).toBe(workAfterFirst);
  });

  it("resolves a pull request commit past an unreadable prefix without charging the skipped rows", async () => {
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const mainHead = await branchHead(app, "octocat", "hello-world", "main");

    // A private repository owned by another user feeds candidates into the head-repository index while staying hidden
    // from this caller, so every one of its rows is a candidate that can only ever be skipped.
    const hiddenResponse = await rest(
      app,
      "/user/repos",
      { method: "POST", body: JSON.stringify({ name: "hidden", private: true }) },
      "outsider-token",
    );
    expect(hiddenResponse.status).toBe(201);
    const hidden = gh.repos.findOneBy("full_name", "outsider/hidden")!;
    const outsider = gh.users.findOneBy("login", "outsider")!;
    const hiddenPr = {
      node_id: "",
      title: "Hidden",
      body: null,
      state: "open" as const,
      locked: false,
      user_id: outsider.id,
      assignee_ids: [],
      label_ids: [],
      milestone_id: null,
      head_ref: "hidden",
      head_repo_id: repo.id,
      base_ref: "main",
      base_repo_id: hidden.id,
      merged: false,
      merged_at: null,
      merged_by_id: null,
      merge_commit_sha: null,
      mergeable: null,
      mergeable_state: "clean",
      comments: 0,
      review_comments: 0,
      commits: 0,
      additions: 0,
      deletions: 0,
      changed_files: 0,
      draft: false,
      requested_reviewer_ids: [],
      requested_team_ids: [],
      closed_at: null,
      auto_merge: null,
    };
    for (let index = 0; index < 300; index += 1) {
      gh.pullRequests.insert({
        ...hiddenPr,
        number: 3000 + index,
        repo_id: hidden.id,
        head_sha: `hidden-head-${index}`,
        base_sha: `hidden-base-${index}`,
      });
    }

    // The one readable pull request lands at the end of the bucket, behind the unreadable prefix.
    await createPullRequestFrom(app, "octocat", "hello-world", "readable-after-hidden");
    const head = await branchHead(app, "octocat", "hello-world", "readable-after-hidden");
    const workCommit = gh.commits.findBy("repo_id", repo.id).find((commit) => commit.sha === head)!;
    const id = Buffer.from(`0:PullRequestCommit${workCommit.id}`).toString("base64").replace(/=+$/, "");

    // Count the rows the lookup pulls from the head-repository index. An eager scan leaves that count at the whole
    // bucket even though it charges no resolver work, so the count shows whether rows are actually pulled on demand.
    let pulled = 0;
    const iterate = gh.pullRequests.iterateBy.bind(gh.pullRequests);
    const spy = vi.spyOn(gh.pullRequests, "iterateBy").mockImplementation(((field: any, value: any) => {
      const rows = iterate(field, value);
      return {
        next() {
          const next = rows.next();
          if (!next.done) pulled += 1;
          return next;
        },
        [Symbol.iterator]() {
          return this;
        },
      };
    }) as any);

    const context: any = {
      gh,
      store,
      webhooks,
      baseUrl: base,
      authUser: { login: "octocat", id: 1, scopes: ["repo", "user"] },
      actor: null,
      variables: {},
      cost: 0,
    };

    const resolved = (await githubSchema.query.node!.resolve!(null, { id }, context)) as any;
    // The unreadable prefix never hides the later readable pull request.
    expect(resolved?.__typename).toBe("PullRequestCommit");
    // Only the readable candidates are charged, so the work stays far below the 300 skipped rows.
    expect(context.resolverWork).toBeLessThan(50);
    // The prefix and the match are pulled once each, and the walk stops at the match.
    expect(pulled).toBe(301);

    // A later probe resumes the cursor where the match stopped it instead of walking the skipped prefix again.
    const baseCommit = gh.commits.findBy("repo_id", repo.id).find((commit) => commit.sha === mainHead)!;
    const unrelatedId = Buffer.from(`0:PullRequestCommit${baseCommit.id}`).toString("base64").replace(/=+$/, "");
    const probeWork = context.resolverWork;
    const unrelated = (await githubSchema.query.node!.resolve!(null, { id: unrelatedId }, context)) as any;
    expect(unrelated).toBeNull();
    expect(context.resolverWork - probeWork).toBeLessThanOrEqual(2);
    expect(pulled).toBe(301);
    spy.mockRestore();
  });

  it("stops at the first readable match in a large head-repository bucket", async () => {
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const owner = gh.users.findOneBy("login", "octocat")!;

    // The matching pull request is inserted first, so it is the first candidate in the head-repository bucket.
    await createPullRequestFrom(app, "octocat", "hello-world", "early-match");
    const head = await branchHead(app, "octocat", "hello-world", "early-match");

    const unrelatedPr = {
      node_id: "",
      repo_id: repo.id,
      title: "Unrelated",
      body: null,
      state: "open" as const,
      locked: false,
      user_id: owner.id,
      assignee_ids: [],
      label_ids: [],
      milestone_id: null,
      head_ref: "unrelated",
      head_repo_id: repo.id,
      base_ref: "main",
      base_sha: head,
      base_repo_id: repo.id,
      merged: false,
      merged_at: null,
      merged_by_id: null,
      merge_commit_sha: null,
      mergeable: null,
      mergeable_state: "clean",
      comments: 0,
      review_comments: 0,
      commits: 0,
      additions: 0,
      deletions: 0,
      changed_files: 0,
      draft: false,
      requested_reviewer_ids: [],
      requested_team_ids: [],
      closed_at: null,
      auto_merge: null,
    };
    for (let index = 0; index < 300; index += 1) {
      gh.pullRequests.insert({ ...unrelatedPr, number: 4000 + index, head_sha: `missing-head-${index}` });
    }

    const workCommit = gh.commits.findBy("repo_id", repo.id).find((commit) => commit.sha === head)!;
    const id = Buffer.from(`0:PullRequestCommit${workCommit.id}`).toString("base64").replace(/=+$/, "");

    // Count the rows pulled from the head-repository index, so an eager scan of the readable bucket is visible even
    // though it charges no resolver work.
    let pulled = 0;
    const iterate = gh.pullRequests.iterateBy.bind(gh.pullRequests);
    const spy = vi.spyOn(gh.pullRequests, "iterateBy").mockImplementation(((field: any, value: any) => {
      const rows = iterate(field, value);
      return {
        next() {
          const next = rows.next();
          if (!next.done) pulled += 1;
          return next;
        },
        [Symbol.iterator]() {
          return this;
        },
      };
    }) as any);

    const context: any = {
      gh,
      store,
      webhooks,
      baseUrl: base,
      authUser: { login: "octocat", id: 1, scopes: ["repo", "user"] },
      actor: null,
      variables: {},
      cost: 0,
    };

    const resolved = (await githubSchema.query.node!.resolve!(null, { id }, context)) as any;
    expect(resolved?.__typename).toBe("PullRequestCommit");
    // The first candidate matches, so only it is pulled and charged, and the 300 readable rows behind it stay untouched.
    expect(pulled).toBe(1);
    expect(context.resolverWork).toBeLessThan(50);

    // Repeating the same Relay lookup reuses the cached membership and charges no additional work.
    const workAfterFirst = context.resolverWork;
    const again = (await githubSchema.query.node!.resolve!(null, { id }, context)) as any;
    expect(again?.__typename).toBe("PullRequestCommit");
    expect(context.resolverWork).toBe(workAfterFirst);
    expect(pulled).toBe(1);
    spy.mockRestore();
  });

  it("lists only the commits a pull request adds over a diverged base", async () => {
    const root = await branchHead(app, "octocat", "hello-world", "main");
    const branch = await rest(app, "/repos/octocat/hello-world/git/refs", {
      method: "POST",
      body: JSON.stringify({ ref: "refs/heads/diverged", sha: root }),
    });
    expect(branch.status).toBe(201);
    await commitFile(app, "octocat", "hello-world", "diverged", "README.md", "# diverged\n");
    const divergedHead = await branchHead(app, "octocat", "hello-world", "diverged");
    // The base branch moves on before the pull request opens, so the recorded base commit is not on the head history.
    await commitFile(app, "octocat", "hello-world", "main", "README.md", "# main moved on\n");

    const created = await rest(app, "/repos/octocat/hello-world/pulls", {
      method: "POST",
      body: JSON.stringify({ title: "Diverged work", head: "diverged", base: "main" }),
    });
    expect(created.status).toBe(201);
    const pr = (await created.json()) as { number: number };

    const response = await graphql(
      app,
      `
        query DivergedCommits($number: Int!) {
          repository(owner: "octocat", name: "hello-world") {
            pullRequest(number: $number) {
              commits(first: 10) {
                totalCount
                nodes {
                  commit {
                    oid
                  }
                }
              }
            }
          }
        }
      `,
      { number: pr.number },
      { operationName: "DivergedCommits" },
    );
    expectNoErrors(response);
    const commits = (response.body.data as Record<string, any>).repository.pullRequest.commits;
    // Shared history is reachable from the base commit too, so only the commit added on the head branch remains.
    expect(commits.totalCount).toBe(1);
    expect(commits.nodes.map((node: { commit: { oid: string } }) => node.commit.oid)).toEqual([divergedHead]);
  });

  it("includes commits reachable through a merge commit's secondary parent", async () => {
    const root = await branchHead(app, "octocat", "hello-world", "main");
    for (const name of ["integration", "feature"]) {
      const branch = await rest(app, "/repos/octocat/hello-world/git/refs", {
        method: "POST",
        body: JSON.stringify({ ref: `refs/heads/${name}`, sha: root }),
      });
      expect(branch.status).toBe(201);
    }
    await commitFile(app, "octocat", "hello-world", "feature", "README.md", "# feature\n");
    const featureHead = await branchHead(app, "octocat", "hello-world", "feature");

    const inner = await rest(app, "/repos/octocat/hello-world/pulls", {
      method: "POST",
      body: JSON.stringify({ title: "Feature into integration", head: "feature", base: "integration" }),
    });
    expect(inner.status).toBe(201);
    const innerPr = (await inner.json()) as { number: number };
    const merged = await rest(app, `/repos/octocat/hello-world/pulls/${innerPr.number}/merge`, {
      method: "PUT",
      body: JSON.stringify({ merge_method: "merge" }),
    });
    expect(merged.status).toBe(200);
    const mergeCommit = (await merged.json()) as { sha: string };
    expect(mergeCommit.sha).not.toBe(featureHead);

    // The integration branch tip is a merge commit whose second parent carries the feature commit.
    const created = await rest(app, "/repos/octocat/hello-world/pulls", {
      method: "POST",
      body: JSON.stringify({ title: "Integration into main", head: "integration", base: "main" }),
    });
    expect(created.status).toBe(201);
    const pr = (await created.json()) as { number: number };

    const response = await graphql(
      app,
      `
        query MergeCommits($number: Int!) {
          repository(owner: "octocat", name: "hello-world") {
            pullRequest(number: $number) {
              commits(first: 10) {
                totalCount
                nodes {
                  commit {
                    oid
                  }
                }
              }
            }
          }
        }
      `,
      { number: pr.number },
      { operationName: "MergeCommits" },
    );
    expectNoErrors(response);
    const commits = (response.body.data as Record<string, any>).repository.pullRequest.commits;
    expect(commits.totalCount).toBe(2);
    expect(commits.nodes.map((node: { commit: { oid: string } }) => node.commit.oid)).toEqual([
      featureHead,
      mergeCommit.sha,
    ]);
  });

  it("bounds resolver work for repeated and distinct node ids", async () => {
    const gh = getGitHubStore(store);
    const owner = gh.users.findOneBy("login", "octocat")!;
    const secret = gh.repos.findOneBy("full_name", "octocat/secret")!;
    await createPullRequestFrom(app, "octocat", "secret", "budget-work");
    tokenMap.set("budget-token", {
      login: "octocat[bot]",
      id: 943,
      scopes: [],
      installation: {
        installationId: 43,
        appId: 562,
        accountId: owner.id,
        accountType: "User" as const,
        permissions: { metadata: "read", pull_requests: "read" },
        repositoryIds: [secret.id],
        repositorySelection: "all" as const,
      },
    });

    const nodeIdOf = (type: string, id: number) => Buffer.from(`0:${type}${id}`).toString("base64").replace(/=+$/, "");
    const head = await branchHead(app, "octocat", "secret", "budget-work");
    const headCommit = gh.commits.findBy("repo_id", secret.id).find((commit) => commit.sha === head)!;
    const repeatedId = nodeIdOf("PullRequestCommit", headCommit.id);
    const manyQuery = `
      query ManyNodes($ids: [ID!]!) {
        nodes(ids: $ids) {
          __typename
        }
      }
    `;

    // Repeating one id reuses the membership result, so a long batch stays inside the work budget.
    const repeatedCount = MAX_RESOLVER_WORK - 500;
    const repeated = Array.from({ length: repeatedCount }, () => repeatedId);
    const repeatedResponse = await graphql(
      app,
      manyQuery,
      { ids: repeated },
      { token: "budget-token", operationName: "ManyNodes" },
    );
    expectNoErrors(repeatedResponse);
    const repeatedNodes = (repeatedResponse.body.data as Record<string, any>).nodes;
    expect(repeatedNodes).toHaveLength(repeatedCount);
    expect(new Set(repeatedNodes.map((node: { __typename: string }) => node.__typename))).toEqual(
      new Set(["PullRequestCommit"]),
    );

    // Distinct ids cannot share that work, so the same request shape stops once the cumulative budget is spent.
    const distinct = Array.from({ length: MAX_RESOLVER_WORK + 1 }, (_, index) =>
      nodeIdOf("PullRequestCommit", 900000 + index),
    );
    const distinctResponse = await graphql(
      app,
      manyQuery,
      { ids: distinct },
      { token: "budget-token", operationName: "ManyNodes" },
    );
    expect(distinctResponse.body.data).toBeNull();
    expect(distinctResponse.body.errors).toHaveLength(1);
    expect(distinctResponse.body.errors![0]!.type).toBe("MAX_RESOLVER_WORK_EXCEEDED");
    expect(distinctResponse.body.errors![0]!.message).toBe(
      `Request spent more than ${MAX_RESOLVER_WORK} resolver work units, which exceeds the maximum allowed amount.`,
    );
  });

  it("trims blank lines at each end of a block string in one pass", () => {
    const blankLines = 400_000;
    const content = `${"\n".repeat(blankLines)}    first line\n    second line\n${"\n".repeat(blankLines)}`;
    const started = performance.now();
    const document = parseDocument(`query Block { search(query: """${content}""") { issueCount } }`);
    const elapsed = performance.now() - started;

    const field = document.operations[0]!.selectionSet[0] as FieldNode;
    expect(field.name).toBe("search");
    expect(field.arguments[0]!.value).toEqual({ kind: "string", value: "first line\nsecond line" });
    // Removing leading blank lines one at a time copies the remaining line array once per removal, so a long run of
    // blank lines turns trimming into minutes of work instead of one pass.
    expect(elapsed).toBeLessThan(2000);
  });

  it("normalizes CRLF line terminators in a block string", () => {
    const document = parseDocument('{ search(query: """\r\n   first\r\n   second\r\n""") { issueCount } }');
    const field = document.operations[0]!.selectionSet[0] as FieldNode;

    expect(field.arguments[0]!.value).toEqual({ kind: "string", value: "first\nsecond" });
  });

  it("treats only spaces and tabs as blank lines in a block string", () => {
    const document = parseDocument('{ search(query: """\n\u00a0\ntext\n""") { issueCount } }');
    const field = document.operations[0]!.selectionSet[0] as FieldNode;

    expect(field.arguments[0]!.value).toEqual({ kind: "string", value: "\u00a0\ntext" });
  });

  it("rejects duplicate variable definitions before coercing their values", async () => {
    const ids = Array.from({ length: 20_000 }, (_, index) => `${index + 1}`);
    const declarations = Array.from({ length: MAX_VARIABLE_DEFINITIONS }, () => "$ids: [ID!]!").join(", ");
    const query = `query Repeated(${declarations}) { nodes(ids: $ids) { __typename } }`;
    const started = performance.now();
    const response = await graphql(app, query, { ids }, { operationName: "Repeated" });
    const elapsed = performance.now() - started;

    expect(response.body.data).toBeNull();
    expect(response.body.errors).toEqual([{ message: 'There can be only one variable named "$ids".' }]);
    // Each declaration would otherwise coerce the same supplied list again, multiplying the list length by the number
    // of declarations.
    expect(elapsed).toBeLessThan(1000);
  });

  it("bounds the number of variable definitions one operation may declare", async () => {
    const declarations = Array.from(
      { length: MAX_VARIABLE_DEFINITIONS + 1 },
      (_, index) => `$ids${index}: [ID!]!`,
    ).join(", ");
    const response = await graphql(
      app,
      `query TooMany(${declarations}) { viewer { login } }`,
      {},
      {
        operationName: "TooMany",
      },
    );

    expect(response.body.data).toBeNull();
    expect(response.body.errors).toEqual([
      {
        message: `Query defines ${MAX_VARIABLE_DEFINITIONS + 1} variables, which exceeds the maximum allowed variable count of ${MAX_VARIABLE_DEFINITIONS}.`,
      },
    ]);
  });

  it("bounds the input work of many distinct variable definitions", async () => {
    const ids = Array.from({ length: 2200 }, () => 0);
    const declarations: string[] = [];
    const variables: Record<string, unknown> = {};
    for (let index = 0; index < MAX_VARIABLE_DEFINITIONS; index += 1) {
      declarations.push(`$ids${index}: [ID!]!`);
      variables[`ids${index}`] = ids;
    }
    expect(ids.length * MAX_VARIABLE_DEFINITIONS).toBeGreaterThan(MAX_INPUT_WORK);
    const query = `query ManyInputs(${declarations.join(", ")}) { nodes(ids: $ids0) { __typename } }`;
    const response = await graphql(app, query, variables, { operationName: "ManyInputs" });

    expect(response.body.data).toBeNull();
    expect(response.body.errors).toHaveLength(1);
    expect(response.body.errors![0]!.type).toBe("MAX_INPUT_WORK_EXCEEDED");
    expect(response.body.errors![0]!.message).toBe(
      `Request coerced more than ${MAX_INPUT_WORK} input values, which exceeds the maximum allowed input work.`,
    );
  });

  it("charges node ids before decoding them, including malformed ids", async () => {
    const ids = Array.from({ length: MAX_RESOLVER_WORK + 1 }, (_, index) => `not-a-node-id-${index}`);
    const response = await graphql(
      app,
      "query ManyIds($ids: [ID!]!) { nodes(ids: $ids) { __typename } }",
      { ids },
      { operationName: "ManyIds" },
    );

    expect(response.body.data).toBeNull();
    expect(response.body.errors?.[0]?.type).toBe("MAX_RESOLVER_WORK_EXCEEDED");
  });

  it("rejects an oversized node id before decoding it", () => {
    const compact = Buffer.from("0:User1").toString("base64");

    expect(decodeNodeId(compact)).toEqual({ type: "User", numericId: 1 });
    // The encoded value still decodes to a valid id when padded, so only the length check keeps it from being read.
    expect(decodeNodeId(`${compact}${" ".repeat(MAX_NODE_ID_LENGTH)}`)).toBeNull();
  });

  it("finds each fragment cycle once however many times an edge repeats", () => {
    const fragments = Array.from({ length: 100 }, (_, index) => {
      const next = index + 1 < 100 ? `...F${index + 1}` : "";
      const back = index > 0 ? Array.from({ length: 1000 }, () => "...F0").join(" ") : "";
      return `fragment F${index} on Item { v ${next} ${back} }`;
    });
    const document = parseDocument(`{ ...F0 }\n${fragments.join("\n")}`);

    const started = performance.now();
    const cycles = findFragmentCycles(document);
    const elapsed = performance.now() - started;

    expect(cycles).toHaveLength(MAX_DOCUMENT_VALIDATION_ERRORS);
    expect(new Set(cycles.map((cycle) => [...new Set(cycle.path)].sort().join("->"))).size).toBe(cycles.length);
    // Repeating an edge is deduplicated before the walk, so the cost follows the distinct edges instead of their count.
    expect(elapsed).toBeLessThan(250);
  });

  it("keeps one large variable list inside the input budget", async () => {
    const ids = Array.from({ length: 1000 }, (_, index) => `${index + 1}`);
    const response = await graphql(
      app,
      "query OneList($ids: [ID!]!) { nodes(ids: $ids) { __typename } }",
      { ids },
      { operationName: "OneList" },
    );

    expectNoErrors(response);
    expect((response.body.data as Record<string, any>).nodes).toHaveLength(ids.length);
  });

  it("rejects a directive argument the directive does not take", async () => {
    const values = Array.from({ length: 2000 }, (_, index) => `${index}`).join(", ");
    const response = await graphql(
      app,
      `{ repository(owner: "octocat", name: "hello-world") { issues(first: 3) { nodes { title @include(if: true, values: [${values}]) } } } }`,
    );

    expect(response.body.data).toBeNull();
    expect(response.body.errors?.[0]?.message).toBe('Unknown argument "values" on directive "@include".');
  });

  it("rejects a directive condition that is not a boolean", async () => {
    const literal = await graphql(app, "{ viewer { login @include(if: 1) } }");
    expect(literal.body.data).toBeNull();
    expect(literal.body.errors?.[0]?.message).toBe(
      'Directive "@include" argument "if" of type "Boolean!" expects a boolean value, but the document provides a value of another kind.',
    );

    const variable = await graphql(
      app,
      "query NotBoolean($flag: [ID!]!) { viewer { login @include(if: $flag) } }",
      { flag: ["1"] },
      { operationName: "NotBoolean" },
    );
    expect(variable.body.data).toBeNull();
    expect(variable.body.errors?.[0]?.message).toBe(
      'Variable "$flag" of type "[ID!]!" cannot be used for directive "@include" argument "if" of type "Boolean!".',
    );
  });

  it("rejects a directive the server does not execute", async () => {
    const response = await graphql(app, "{ viewer { login @deprecated } }");

    expect(response.body.data).toBeNull();
    expect(response.body.errors?.[0]?.message).toBe('Unknown directive "@deprecated".');
  });

  it("rejects a directive name that matches a property of Object", async () => {
    const response = await graphql(app, "{ viewer { login @constructor } }");

    expect(response.body.data).toBeNull();
    expect(response.body.errors?.[0]?.message).toBe('Unknown directive "@constructor".');
  });

  it("rejects the same directive twice on one selection", async () => {
    const response = await graphql(app, "{ viewer { login @include(if: true) @include(if: true) } }");

    expect(response.body.data).toBeNull();
    expect(response.body.errors?.[0]?.message).toBe(
      'Directive "@include" can only be used once on the same selection.',
    );
  });

  it("rejects a directive argument provided twice", async () => {
    const response = await graphql(app, "{ viewer { login @include(if: true, if: false) } }");

    expect(response.body.data).toBeNull();
    expect(response.body.errors?.[0]?.message).toBe('Directive "@include" argument "if" can only be provided once.');
  });

  it("ignores a cursor longer than any this server issues", async () => {
    for (const name of ["alpha", "beta", "gamma"]) {
      const created = await rest(app, "/repos/octocat/hello-world/labels", {
        method: "POST",
        body: JSON.stringify({ name, color: "ededed" }),
      });
      expect(created.status).toBe(201);
    }

    const page = async (selection: string, variables: Record<string, unknown> = {}): Promise<string[]> => {
      const response = await graphql(
        app,
        `query Page($after: String, $before: String) {
          repository(owner: "octocat", name: "hello-world") {
            labels(first: 10, ${selection}) {
              nodes {
                name
              }
            }
          }
        }`,
        variables,
        { operationName: "Page" },
      );
      expectNoErrors(response);
      const nodes = (response.body.data as Record<string, any>).repository.labels.nodes as Array<{ name: string }>;
      return nodes.map((label) => label.name);
    };

    const all = await page("");
    expect(all).toEqual(["alpha", "beta", "gamma"]);

    // An oversized cursor is ignored the way any cursor this server did not issue is: the page starts from the edge.
    expect(await page("after: $after", { after: `${encodeCursor(1)}${" ".repeat(200)}` })).toEqual(all);
    expect(await page("before: $before", { before: `${encodeCursor(2)}${" ".repeat(200)}` })).toEqual(all);

    // A cursor the server did issue keeps its meaning.
    expect(await page("after: $after", { after: encodeCursor(0) })).toEqual(["beta", "gamma"]);
    expect(await page("before: $before", { before: encodeCursor(2) })).toEqual(["alpha", "beta"]);
  });

  it("rejects a field argument provided twice", async () => {
    const response = await graphql(
      app,
      '{ repository(owner: "octocat", owner: "octocat", name: "hello-world") { nameWithOwner } }',
    );

    expect(response.body.data).toBeNull();
    expect(response.body.errors?.[0]?.message).toBe(
      'Argument "owner" on field "Query.repository" can only be provided once.',
    );
  });

  it("rejects a directive condition that can be null", async () => {
    const literal = await graphql(app, "{ viewer { login @include(if: null) } }");
    expect(literal.body.data).toBeNull();
    expect(literal.body.errors?.[0]?.message).toBe(
      'Directive "@include" argument "if" of type "Boolean!" expects a boolean value, but the document provides a value of another kind.',
    );

    // A nullable variable supplies null whenever the client omits it, so it cannot stand in for a non-null argument
    // unless its own default is a boolean.
    const nullable = await graphql(
      app,
      "query Nullable($flag: Boolean) { viewer { login @include(if: $flag) } }",
      {},
      { operationName: "Nullable" },
    );
    expect(nullable.body.data).toBeNull();
    expect(nullable.body.errors?.[0]?.message).toBe(
      'Variable "$flag" of type "Boolean" has no non-null default value, so it cannot be used for directive "@include" argument "if" of type "Boolean!".',
    );

    const defaulted = await graphql(
      app,
      "query Defaulted($flag: Boolean = true) { viewer { login @include(if: $flag) } }",
      {},
      { operationName: "Defaulted" },
    );
    expectNoErrors(defaulted);
    expect((defaulted.body.data as Record<string, any>).viewer.login).toBe("octocat");
  });

  it("rejects a directive condition that resolves to null through a defaulted variable", async () => {
    const query = "query Defaulted($flag: Boolean = true) { viewer { login @include(if: $flag) } }";

    const omitted = await graphql(app, query, {}, { operationName: "Defaulted" });
    expectNoErrors(omitted);
    expect((omitted.body.data as Record<string, any>).viewer.login).toBe("octocat");

    const truthy = await graphql(app, query, { flag: true }, { operationName: "Defaulted" });
    expectNoErrors(truthy);
    expect((truthy.body.data as Record<string, any>).viewer.login).toBe("octocat");

    const falsy = await graphql(app, query, { flag: false }, { operationName: "Defaulted" });
    expectNoErrors(falsy);
    expect((falsy.body.data as Record<string, any>).viewer).toEqual({});

    const explicitNull = await graphql(app, query, { flag: null }, { operationName: "Defaulted" });
    expect(explicitNull.body.data).toBeNull();
    expect(explicitNull.body.errors?.[0]?.message).toBe(
      'Variable "$flag" resolved to null, which directive "@include" argument "if" of type "Boolean!" does not accept.',
    );
  });

  it("rejects a null directive condition before a mutation executes", async () => {
    const pr = await createPullRequest(app);
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const pullRequest = gh.pullRequests.findBy("repo_id", repo.id).find((row) => row.number === pr.number)!;
    const subjectId = Buffer.from(`0:PullRequest${pullRequest.id}`).toString("base64").replace(/=+$/, "");

    const response = await graphql(
      app,
      `
        mutation Comment($flag: Boolean = true, $id: ID!) {
          addComment(input: { subjectId: $id, body: "Never stored" }) @include(if: $flag) {
            commentEdge {
              node {
                id
              }
            }
          }
        }
      `,
      { flag: null, id: subjectId },
      { operationName: "Comment" },
    );

    expect(response.body.data).toBeNull();
    expect(response.body.errors?.[0]?.message).toBe(
      'Variable "$flag" resolved to null, which directive "@include" argument "if" of type "Boolean!" does not accept.',
    );
    const comments = (await (
      await rest(app, `/repos/octocat/hello-world/issues/${pr.number}/comments`)
    ).json()) as unknown[];
    expect(comments).toEqual([]);
  });

  it("rejects directives on locations the server does not execute", async () => {
    const onOperation = await graphql(
      app,
      "query OnOperation @include(if: true) { viewer { login } }",
      {},
      {
        operationName: "OnOperation",
      },
    );
    expect(onOperation.body.errors?.[0]?.message).toBe(
      'Syntax Error: Directive "@include" cannot be used on an operation.',
    );

    const onFragment = await graphql(
      app,
      "{ ...Spread } fragment Spread on Query @skip(if: false) { viewer { login } }",
    );
    expect(onFragment.body.errors?.[0]?.message).toBe(
      'Syntax Error: Directive "@skip" cannot be used on a fragment definition.',
    );

    const onVariable = await graphql(
      app,
      "query OnVariable($flag: Boolean! @include(if: true)) { viewer { login } }",
      { flag: true },
      { operationName: "OnVariable" },
    );
    expect(onVariable.body.errors?.[0]?.message).toBe(
      'Syntax Error: Directive "@include" cannot be used on a variable definition.',
    );
  });

  it("answers identically for repositories an installation cannot see and missing ones", async () => {
    const gh = getGitHubStore(store);
    const octocat = gh.users.findOneBy("login", "octocat")!;
    const outsider = gh.users.findOneBy("login", "outsider")!;
    const secret = gh.repos.findOneBy("full_name", "octocat/secret")!;
    const secretQuery = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "secret") {
            id
          }
        }
      `,
    );
    const secretId = (secretQuery.body.data as Record<string, any>).repository.id as string;

    gh.repos.update(secret.id, { has_issues: false });

    const hidden = {
      installationId: 61,
      appId: 563,
      accountId: outsider.id,
      accountType: "User" as const,
      permissions: { metadata: "read", issues: "write" },
      repositoryIds: [] as number[],
      repositorySelection: "selected" as const,
    };
    tokenMap.set("hidden-installation", { login: "outsider[bot]", id: 951, scopes: [], installation: hidden });
    tokenMap.set("read-only-installation", {
      login: "octocat[bot]",
      id: 952,
      scopes: [],
      installation: {
        ...hidden,
        installationId: 62,
        appId: 564,
        accountId: octocat.id,
        permissions: { metadata: "read", issues: "read" },
        repositoryIds: [secret.id],
      },
    });
    tokenMap.set("issue-writer-installation", {
      login: "octocat[bot]",
      id: 953,
      scopes: [],
      installation: {
        ...hidden,
        installationId: 63,
        appId: 565,
        accountId: octocat.id,
        repositoryIds: [secret.id],
      },
    });

    const nodeIdOf = (type: string, id: number) => Buffer.from(`0:${type}${id}`).toString("base64").replace(/=+$/, "");
    const createIssue = (token: string, repositoryId: string) =>
      graphql(
        app,
        `
          mutation NewIssue($input: CreateIssueInput!) {
            createIssue(input: $input) {
              issue {
                number
              }
            }
          }
        `,
        { input: { repositoryId, title: "Visibility check" } },
        { token },
      );

    // An installation outside the private repository's access scope cannot tell it apart from a missing repository.
    const missingId = nodeIdOf("Repository", 999999);
    const hiddenResponse = await createIssue("hidden-installation", secretId);
    const missingResponse = await createIssue("hidden-installation", missingId);
    for (const [response, id] of [
      [hiddenResponse, secretId],
      [missingResponse, missingId],
    ] as const) {
      expectSingleNullField(response.body.data);
      expect(response.body.errors).toHaveLength(1);
      expect(response.body.errors![0]!.type).toBe("NOT_FOUND");
      expect(response.body.errors![0]!.message).toBe(`Could not resolve to a Repository with the global id '${id}'.`);
    }

    // An installation that can see the repository keeps the forbidden answer when it lacks issues write permission.
    const readOnlyResponse = await createIssue("read-only-installation", secretId);
    expect(readOnlyResponse.body.data).toEqual({ createIssue: null });
    expect(readOnlyResponse.body.errors).toHaveLength(1);
    expect(readOnlyResponse.body.errors![0]!.type).toBe("FORBIDDEN");
    expect(readOnlyResponse.body.errors![0]!.message).toBe("Resource not accessible by this credential.");

    // Only a caller that may write issues learns that issues are disabled for the visible repository.
    const writerResponse = await createIssue("issue-writer-installation", secretId);
    expect(writerResponse.body.data).toEqual({ createIssue: null });
    expect(writerResponse.body.errors).toHaveLength(1);
    expect(writerResponse.body.errors![0]!.message).toBe("Issues are disabled for this repository");
  });

  it("resolves IssueComment nodes only for comments on issues and pull requests", async () => {
    const gh = getGitHubStore(store);
    const owner = gh.users.findOneBy("login", "octocat")!;
    const secret = gh.repos.findOneBy("full_name", "octocat/secret")!;
    const installation = {
      installationId: 21,
      appId: 557,
      accountId: owner.id,
      accountType: "User" as const,
      permissions: { metadata: "read", issues: "read" },
      repositoryIds: [secret.id],
      repositorySelection: "all" as const,
    };
    tokenMap.set("issues-token", { login: "octocat[bot]", id: 910, scopes: [], installation });
    tokenMap.set("pull-requests-token", {
      login: "octocat[bot]",
      id: 911,
      scopes: [],
      installation: { ...installation, installationId: 22, permissions: { metadata: "read", pull_requests: "read" } },
    });

    const nodeId = (type: string, id: number) => Buffer.from(`0:${type}${id}`).toString("base64").replace(/=+$/, "");

    const issueResponse = await rest(app, "/repos/octocat/secret/issues", {
      method: "POST",
      body: JSON.stringify({ title: "Comment targets" }),
    });
    const issue = (await issueResponse.json()) as { number: number };
    const issueCommentResponse = await rest(app, `/repos/octocat/secret/issues/${issue.number}/comments`, {
      method: "POST",
      body: JSON.stringify({ body: "issue conversation" }),
    });
    expect(issueCommentResponse.status).toBe(201);
    const issueComment = (await issueCommentResponse.json()) as { id: number };

    const pr = await createPullRequestFrom(app, "octocat", "secret", "comment-work");
    const prCommentResponse = await rest(app, `/repos/octocat/secret/issues/${pr.number}/comments`, {
      method: "POST",
      body: JSON.stringify({ body: "pull request conversation" }),
    });
    expect(prCommentResponse.status).toBe(201);
    const prComment = (await prCommentResponse.json()) as { id: number };

    const reviewCommentResponse = await rest(app, `/repos/octocat/secret/pulls/${pr.number}/comments`, {
      method: "POST",
      body: JSON.stringify({ body: "review conversation" }),
    });
    expect(reviewCommentResponse.status).toBe(201);
    const reviewComment = (await reviewCommentResponse.json()) as { id: number };

    const commitCommentResponse = await rest(
      app,
      `/repos/octocat/secret/commits/${await branchHead(app, "octocat", "secret", "main")}/comments`,
      { method: "POST", body: JSON.stringify({ body: "commit conversation" }) },
    );
    expect(commitCommentResponse.status).toBe(201);
    const commitComment = (await commitCommentResponse.json()) as { id: number };

    const query = `
      query Node($id: ID!) {
        node(id: $id) {
          __typename
          ... on IssueComment {
            body
          }
        }
      }
    `;
    const resolveNode = (id: string, token: string) => graphql(app, query, { id }, { token });
    const bodyOf = (response: GraphQLResponse) => (response.body.data as Record<string, any> | null)?.node?.body;

    // The genuine issue comment stays readable with `issues: read`.
    const genuine = await resolveNode(nodeId("IssueComment", issueComment.id), "issues-token");
    expect(bodyOf(genuine)).toBe("issue conversation");

    // Reading an issue comment on a pull request needs `pull_requests`, not `issues`.
    const prDenied = await resolveNode(nodeId("IssueComment", prComment.id), "issues-token");
    expect(prDenied.body.data).toEqual({ node: null });
    const prAllowed = await resolveNode(nodeId("IssueComment", prComment.id), "pull-requests-token");
    expect(bodyOf(prAllowed)).toBe("pull request conversation");

    // Review comments and commit comments are separate node types with separate permissions.
    for (const comment of [reviewComment, commitComment]) {
      const forged = await resolveNode(nodeId("IssueComment", comment.id), "issues-token");
      expect(forged.body.data).toEqual({ node: null });
      const forgedWithPullRequests = await resolveNode(nodeId("IssueComment", comment.id), "pull-requests-token");
      expect(forgedWithPullRequests.body.data).toEqual({ node: null });
    }
  });

  it("resolves batched IssueComment ids through the composite parent index at one unit per id", () => {
    const gh = getGitHubStore(store);
    const owner = gh.users.findOneBy("login", "octocat")!;
    const repositories = ["octocat/hello-world", "octocat/secret", "acme/project"].map(
      (fullName) => gh.repos.findOneBy("full_name", fullName)!,
    );

    // Every repository stores a deep issue table, so a parent lookup that walked one repository's issues would charge
    // those rows for each comment id it resolved.
    const bodies = new Map<number, string>();
    for (const repo of repositories) {
      for (let number = 1; number <= 1000; number += 1) {
        gh.issues.insert({
          node_id: "",
          number,
          repo_id: repo.id,
          title: `Issue ${number}`,
          body: null,
          state: "open",
          state_reason: null,
          locked: false,
          active_lock_reason: null,
          user_id: owner.id,
          assignee_ids: [],
          label_ids: [],
          milestone_id: null,
          comments: 0,
          closed_at: null,
          closed_by_id: null,
          is_pull_request: false,
        });
      }
      for (let offset = 1; offset <= 12; offset += 1) {
        const body = `Comment ${offset} on ${repo.full_name}`;
        const comment = gh.comments.insert({
          node_id: "",
          repo_id: repo.id,
          issue_number: 1000 - offset,
          pull_number: null,
          commit_sha: null,
          body,
          user_id: owner.id,
          in_reply_to_id: null,
          path: null,
          position: null,
          line: null,
          side: null,
          subject_type: null,
          comment_type: "issue",
          review_id: null,
        });
        bodies.set(comment.id, body);
      }
    }

    // The parent lookup is served by the registered composite index rather than by a scan or a per-request map.
    expect(gh.issues.compositeFieldNames).toContainEqual(["repo_id", "number"]);

    const nodeField = githubSchema.query.node!;
    const nodeId = (type: string, id: number) => Buffer.from(`0:${type}${id}`).toString("base64").replace(/=+$/, "");
    const context: any = {
      gh,
      store,
      webhooks,
      baseUrl: base,
      authUser: { login: "octocat", id: owner.id, scopes: ["repo", "user"] },
      actor: null,
      variables: {},
      cost: 0,
    };

    for (const [id, body] of bodies) {
      const before = context.resolverWork ?? 0;
      const node = nodeField.resolve!(null, { id: nodeId("IssueComment", id) }, context) as Record<string, any> | null;
      expect(node?.__typename).toBe("IssueComment");
      expect(node?.body).toBe(body);
      // One unit for the distinct id, and no charge for the repository rows behind the parent lookup.
      expect(context.resolverWork).toBe(before + 1);
    }
    expect(context.resolverWork).toBe(repositories.length * 12);
    expect(context.resolverWork).toBeLessThan(MAX_RESOLVER_WORK);
  });

  it("returns null for private pull request comment ids under an issues-only installation at one unit per id", () => {
    const gh = getGitHubStore(store);
    const owner = gh.users.findOneBy("login", "octocat")!;
    const secret = gh.repos.findOneBy("full_name", "octocat/secret")!;

    // Pull requests are stored as issues, and a conversation comment hangs off one through `issue_number`.
    const commentIds: number[] = [];
    for (let number = 1; number <= 800; number += 1) {
      gh.issues.insert({
        node_id: "",
        number,
        repo_id: secret.id,
        title: `Pull request ${number}`,
        body: null,
        state: "open",
        state_reason: null,
        locked: false,
        active_lock_reason: null,
        user_id: owner.id,
        assignee_ids: [],
        label_ids: [],
        milestone_id: null,
        comments: 0,
        closed_at: null,
        closed_by_id: null,
        is_pull_request: true,
      });
      if (number > 40) continue;
      const comment = gh.comments.insert({
        node_id: "",
        repo_id: secret.id,
        issue_number: number,
        pull_number: null,
        commit_sha: null,
        body: `Conversation ${number}`,
        user_id: owner.id,
        in_reply_to_id: null,
        path: null,
        position: null,
        line: null,
        side: null,
        subject_type: null,
        comment_type: "issue",
        review_id: null,
      });
      commentIds.push(comment.id);
    }

    const context: any = {
      gh,
      store,
      webhooks,
      baseUrl: base,
      authUser: {
        login: "octocat[bot]",
        id: 910,
        scopes: [],
        installation: {
          installationId: 21,
          appId: 557,
          accountId: owner.id,
          accountType: "User",
          permissions: { metadata: "read", issues: "read" },
          repositoryIds: [secret.id],
          repositorySelection: "all",
        },
      },
      actor: null,
      variables: {},
      cost: 0,
    };

    const nodeField = githubSchema.query.node!;
    const nodeId = (id: number) => Buffer.from(`0:IssueComment${id}`).toString("base64").replace(/=+$/, "");
    for (const id of commentIds) {
      const before = context.resolverWork ?? 0;
      // The comment hangs off a pull request, which needs `pull_requests`, so the issues-only installation learns
      // nothing about it.
      expect(nodeField.resolve!(null, { id: nodeId(id) }, context)).toBeNull();
      // The permission check runs after one keyed lookup, so hundreds of stored pull request rows cost nothing.
      expect(context.resolverWork).toBe(before + 1);
    }
    expect(commentIds).toHaveLength(40);
    expect(context.resolverWork).toBe(commentIds.length);
  });

  it("hides private repository names when node access is denied", async () => {
    const issueResponse = await rest(app, "/repos/octocat/secret/issues", {
      method: "POST",
      body: JSON.stringify({ title: "Hidden issue" }),
    });
    expect(issueResponse.status).toBe(201);
    const issue = (await issueResponse.json()) as { node_id: string };

    const secretRefId = await branchRefId(app, "octocat", "secret", "main");

    const denied = await commit(
      {
        branch: { id: secretRefId },
        expectedHeadOid: "0".repeat(40),
        message: { headline: "Nope" },
        fileChanges: { additions: [] },
      },
      "outsider-token",
    );
    expect(denied.body.data).toEqual({ createCommitOnBranch: null });
    expect(denied.body.errors?.[0]?.message).toBe(`Could not resolve to a Ref with the global id '${secretRefId}'.`);
    expect(denied.body.errors?.[0]?.message).not.toContain("octocat/secret");

    const comment = await graphql(
      app,
      `
        mutation Comment($input: AddCommentInput!) {
          addComment(input: $input) {
            clientMutationId
          }
        }
      `,
      { input: { subjectId: issue.node_id, body: "Leak check" } },
      { token: "outsider-token" },
    );
    expect(comment.body.errors?.[0]?.message).toBe(
      `Could not resolve to a node with the global id of "${issue.node_id}".`,
    );
    expect(comment.body.errors?.[0]?.message).not.toContain("octocat/secret");
  });

  it("does not disclose repository state before authorizing issue writes", async () => {
    const gh = getGitHubStore(store);
    const secret = gh.repos.findOneBy("full_name", "octocat/secret")!;

    const secretQuery = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "secret") {
            id
          }
        }
      `,
    );
    const secretId = (secretQuery.body.data as Record<string, any>).repository.id as string;

    const issueResponse = await rest(app, "/repos/octocat/secret/issues", {
      method: "POST",
      body: JSON.stringify({ title: "Existing issue" }),
    });
    expect(issueResponse.status).toBe(201);
    const issue = (await issueResponse.json()) as { node_id: string };

    gh.repos.update(secret.id, { has_issues: false });

    const nodeIdOf = (type: string, id: number) => Buffer.from(`0:${type}${id}`).toString("base64").replace(/=+$/, "");

    const createIssue = (repositoryId: string) =>
      graphql(
        app,
        `
          mutation NewIssue($input: CreateIssueInput!) {
            createIssue(input: $input) {
              issue {
                number
              }
            }
          }
        `,
        { input: { repositoryId, title: "Leak check" } },
        { token: "outsider-token" },
      );

    // An inaccessible private repository with issues disabled and a nonexistent repository must be indistinguishable.
    const missingRepositoryId = nodeIdOf("Repository", 999999);
    const deniedSecret = await createIssue(secretId);
    const deniedMissing = await createIssue(missingRepositoryId);
    for (const [response, id] of [
      [deniedSecret, secretId],
      [deniedMissing, missingRepositoryId],
    ] as const) {
      expectSingleNullField(response.body.data);
      expect(response.body.errors).toHaveLength(1);
      expect(response.body.errors![0]!.type).toBe("NOT_FOUND");
      expect(response.body.errors![0]!.message).toBe(`Could not resolve to a Repository with the global id '${id}'.`);
      expect(response.body.errors![0]!.message).not.toContain("octocat/secret");
      expect(response.body.errors![0]!.message).not.toContain("Issues are disabled");
    }

    // Commenting follows the same rule: an inaccessible node and a nonexistent node answer alike.
    const addComment = (subjectId: string) =>
      graphql(
        app,
        `
          mutation Comment($input: AddCommentInput!) {
            addComment(input: $input) {
              clientMutationId
            }
          }
        `,
        { input: { subjectId, body: "Leak check" } },
        { token: "outsider-token" },
      );
    const missingIssueId = nodeIdOf("Issue", 999999);
    const deniedIssueComment = await addComment(issue.node_id);
    const deniedMissingComment = await addComment(missingIssueId);
    for (const [response, id] of [
      [deniedIssueComment, issue.node_id],
      [deniedMissingComment, missingIssueId],
    ] as const) {
      expectSingleNullField(response.body.data);
      expect(response.body.errors).toHaveLength(1);
      expect(response.body.errors![0]!.type).toBe("NOT_FOUND");
      expect(response.body.errors![0]!.message).toBe(`Could not resolve to a node with the global id of "${id}".`);
      expect(response.body.errors![0]!.message).not.toContain("octocat/secret");
    }

    // Commit creation authorizes before branch or archive state is reported, too.
    gh.repos.update(secret.id, { has_issues: true, archived: true });
    const head = await branchHead(app, "octocat", "secret", "main");
    const secretRefId = await branchRefId(app, "octocat", "secret", "main");
    const deniedCommit = await graphql(
      app,
      `
        mutation CreateCommit($input: CreateCommitOnBranchInput!) {
          createCommitOnBranch(input: $input) {
            commit {
              oid
            }
          }
        }
      `,
      {
        input: {
          branch: { id: secretRefId },
          expectedHeadOid: head,
          message: { headline: "Leak check" },
          fileChanges: { additions: [] },
        },
      },
      { token: "outsider-token" },
    );
    expect(deniedCommit.body.data).toEqual({ createCommitOnBranch: null });
    expect(deniedCommit.body.errors![0]!.type).toBe("NOT_FOUND");
    expect(deniedCommit.body.errors![0]!.message).toBe(
      `Could not resolve to a Ref with the global id '${secretRefId}'.`,
    );
    expect(deniedCommit.body.errors![0]!.message).not.toContain("archived");

    // A caller who can read the repository still gets the disabled-issues error.
    gh.repos.update(secret.id, { archived: false, has_issues: false });
    const authorized = await graphql(
      app,
      `
        mutation NewIssue($input: CreateIssueInput!) {
          createIssue(input: $input) {
            issue {
              number
            }
          }
        }
      `,
      { input: { repositoryId: secretId, title: "Authorized" } },
    );
    expect(authorized.body.data).toEqual({ createIssue: null });
    expect(authorized.body.errors![0]!.message).toBe("Issues are disabled for this repository");
  });

  it("rejects oversized chunked bodies without buffering them", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= 24) {
          controller.close();
          return;
        }
        pulled += 1;
        controller.enqueue(chunk);
      },
    });

    const response = await app.request(`${base}/graphql`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
      body,
      duplex: "half",
    } as RequestInit);

    expect(response.status).toBe(413);
    expect(((await response.json()) as { message: string }).message).toBe("Request body is too large");
    expect(pulled).toBeLessThan(24);
  });

  it("reports deeply nested documents as syntax errors instead of 500s", async () => {
    const levels = 5000;
    const selections = `${"... on User { ".repeat(levels)}__typename${" }".repeat(levels)}`;
    const nestedSelections = await graphql(app, `{ viewer { ${selections} } }`);
    expect(nestedSelections.status).toBe(200);
    expect(nestedSelections.body.errors?.[0]?.message).toContain("Syntax Error");
    expect(nestedSelections.body.errors?.[0]?.message).toContain("nesting depth");

    const deepValue = `${"[".repeat(levels)}1${"]".repeat(levels)}`;
    const nestedValues = await graphql(app, `{ repository(owner: ${deepValue}, name: "hello-world") { name } }`);
    expect(nestedValues.status).toBe(200);
    expect(nestedValues.body.errors?.[0]?.message).toContain("Syntax Error");

    const deepType = `${"[".repeat(levels)}Int${"]".repeat(levels)}`;
    const nestedTypes = await graphql(app, `query ($value: ${deepType}) { viewer { login } }`);
    expect(nestedTypes.status).toBe(200);
    expect(nestedTypes.body.errors?.[0]?.message).toContain("Syntax Error");
  });

  it("returns GraphQL errors for prototype keys and undeclared variables", async () => {
    const cases = [
      { query: "{ constructor }", field: "constructor", type: "Query" },
      { query: "{ __proto__ }", field: "__proto__", type: "Query" },
      { query: "{ viewer { __proto__ } }", field: "__proto__", type: "User" },
      { query: "mutation { toString(input: {}) { clientMutationId } }", field: "toString", type: "Mutation" },
      { query: "{ viewer { hasOwnProperty } }", field: "hasOwnProperty", type: "User" },
    ];
    for (const testCase of cases) {
      const response = await graphql(app, testCase.query);
      expect(response.status).toBe(200);
      expect(response.body.errors?.[0]?.message).toBe(
        `Field "${testCase.field}" doesn't exist on type "${testCase.type}".`,
      );
    }

    const undeclared = await graphql(
      app,
      `
        {
          repository(owner: $owner, name: "hello-world") {
            name
          }
        }
      `,
    );
    expect(undeclared.status).toBe(200);
    expect(undeclared.body.errors?.[0]?.message).toBe(`Variable "$owner" is not defined.`);
  });

  it("rejects .git path segments when committing", async () => {
    const head = await branchHead(app, "octocat", "hello-world", "main");
    for (const path of [".git/config", "a/.git/hooks/pre-commit", ".GIT/config"]) {
      const response = await commit({
        branch: { repositoryNameWithOwner: "octocat/hello-world", branchName: "main" },
        expectedHeadOid: head,
        message: { headline: "Write hook" },
        fileChanges: { additions: [{ path, contents: Buffer.from("nope").toString("base64") }] },
      });
      expect(response.body.errors?.[0]?.message).toContain(`must not contain a ".git" segment`);
    }
    expect(await branchHead(app, "octocat", "hello-world", "main")).toBe(head);
  });

  it("does not wait for slow webhook receivers when committing", async () => {
    const server = createServer((_request, response) => {
      setTimeout(() => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end("{}");
      }, 1200);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    webhooks.register({
      url: `http://127.0.0.1:${port}/hook`,
      events: ["push"],
      active: true,
      owner: "octocat",
      repo: "hello-world",
    });

    try {
      const head = await branchHead(app, "octocat", "hello-world", "main");
      const started = Date.now();
      const response = await commit({
        branch: { repositoryNameWithOwner: "octocat/hello-world", branchName: "main" },
        expectedHeadOid: head,
        message: { headline: "Slow hook" },
        fileChanges: { additions: [{ path: "slow.txt", contents: Buffer.from("slow\n").toString("base64") }] },
      });
      const elapsed = Date.now() - started;

      expectNoErrors(response);
      expect(elapsed).toBeLessThan(800);
      expect(await branchHead(app, "octocat", "hello-world", "main")).not.toBe(head);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("merges selections that share a response key", async () => {
    const response = await graphql(
      app,
      `
        {
          viewer {
            login
          }
          viewer {
            name
          }
        }
      `,
    );
    expectNoErrors(response);
    expect(response.body.data).toEqual({ viewer: { login: "octocat", name: "The Octocat" } });
  });

  it("compares expectedHeadOid case-insensitively", async () => {
    const head = await branchHead(app, "octocat", "hello-world", "main");
    const response = await commit({
      branch: { repositoryNameWithOwner: "octocat/hello-world", branchName: "main" },
      expectedHeadOid: head.toUpperCase(),
      message: { headline: "Upper case oid" },
      fileChanges: { additions: [{ path: "upper.txt", contents: Buffer.from("upper\n").toString("base64") }] },
    });
    expectNoErrors(response);
  });
});

describe("POST /graphql issue webhooks", () => {
  let app: Hono;
  let webhooks: WebhookDispatcher;
  let store: Store;

  beforeEach(() => {
    const created = createTestApp();
    app = created.app;
    webhooks = created.webhooks;
    store = created.store;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 200 })),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function registerHook() {
    webhooks.register({
      url: "https://hooks.example/receiver",
      events: ["issues", "issue_comment"],
      active: true,
      owner: "octocat",
      repo: "hello-world",
    });
  }

  async function helloWorldRepositoryId(): Promise<string> {
    const response = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            id
          }
        }
      `,
    );
    return (response.body.data as Record<string, any>).repository.id as string;
  }

  /** Lets the deliveries started by a mutation reach their recorded state. */
  async function flushDeliveries() {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it("dispatches the issues and issue_comment webhooks the REST routes dispatch", async () => {
    registerHook();
    const repositoryId = await helloWorldRepositoryId();

    const created = await graphql(
      app,
      `
        mutation NewIssue($input: CreateIssueInput!) {
          createIssue(input: $input) {
            issue {
              id
              number
            }
          }
        }
      `,
      { input: { repositoryId, title: "Webhook issue", body: "Webhook body" } },
      { operationName: "NewIssue" },
    );
    expectNoErrors(created);
    const issue = (created.body.data as Record<string, any>).createIssue.issue;

    const commented = await graphql(
      app,
      `
        mutation Comment($input: AddCommentInput!) {
          addComment(input: $input) {
            commentEdge {
              node {
                body
              }
            }
          }
        }
      `,
      { input: { subjectId: issue.id, body: "Webhook comment" } },
      { operationName: "Comment" },
    );
    expectNoErrors(commented);

    const closed = await graphql(
      app,
      `
        mutation CloseIssue($input: CloseIssueInput!) {
          closeIssue(input: $input) {
            issue {
              state
            }
          }
        }
      `,
      { input: { issueId: issue.id } },
      { operationName: "CloseIssue" },
    );
    expectNoErrors(closed);

    const reopened = await graphql(
      app,
      `
        mutation ReopenIssue($input: ReopenIssueInput!) {
          reopenIssue(input: $input) {
            issue {
              state
            }
          }
        }
      `,
      { input: { issueId: issue.id } },
      { operationName: "ReopenIssue" },
    );
    expectNoErrors(reopened);
    await flushDeliveries();

    const deliveries = webhooks.getDeliveries();
    expect(deliveries.map((delivery) => `${delivery.event}:${delivery.action}`)).toEqual([
      "issues:opened",
      "issue_comment:created",
      "issues:closed",
      "issues:reopened",
    ]);

    const [opened, commentDelivery, closedDelivery, reopenedDelivery] = deliveries;
    const openedPayload = opened!.payload as Record<string, any>;
    expect(openedPayload).toEqual(
      expect.objectContaining({
        action: "opened",
        repository: expect.objectContaining({ full_name: "octocat/hello-world" }),
        sender: expect.objectContaining({ login: "octocat" }),
        issue: expect.objectContaining({ number: issue.number, title: "Webhook issue", state: "open" }),
      }),
    );
    expect(commentDelivery!.payload).toEqual(
      expect.objectContaining({
        action: "created",
        comment: expect.objectContaining({ body: "Webhook comment" }),
        issue: expect.objectContaining({ number: issue.number }),
      }),
    );
    expect(closedDelivery!.payload).toEqual(
      expect.objectContaining({
        action: "closed",
        issue: expect.objectContaining({ number: issue.number, state: "closed" }),
      }),
    );
    expect(reopenedDelivery!.payload).toEqual(
      expect.objectContaining({
        action: "reopened",
        issue: expect.objectContaining({ number: issue.number, state: "open" }),
      }),
    );

    // The REST route publishes the same shape, so a subscriber cannot tell the two APIs apart.
    webhooks.clear();
    registerHook();
    const restCreated = await rest(app, "/repos/octocat/hello-world/issues", {
      method: "POST",
      body: JSON.stringify({ title: "REST webhook issue" }),
    });
    expect(restCreated.status).toBe(201);
    await flushDeliveries();
    const restPayload = webhooks.getDeliveries()[0]!.payload as Record<string, any>;
    expect(Object.keys(restPayload).sort()).toEqual(Object.keys(openedPayload).sort());
    expect(Object.keys(restPayload.issue).sort()).toEqual(Object.keys(openedPayload.issue).sort());
  });

  it("dispatches an issue_comment webhook for a pull request comment", async () => {
    registerHook();
    const pr = await createPullRequest(app);
    const subject = await graphql(
      app,
      `
        query Subject($number: Int!) {
          repository(owner: "octocat", name: "hello-world") {
            pullRequest(number: $number) {
              id
            }
          }
        }
      `,
      { number: pr.number },
      { operationName: "Subject" },
    );
    const subjectId = (subject.body.data as Record<string, any>).repository.pullRequest.id as string;

    const commented = await graphql(
      app,
      `
        mutation Comment($input: AddCommentInput!) {
          addComment(input: $input) {
            commentEdge {
              node {
                body
              }
            }
          }
        }
      `,
      { input: { subjectId, body: "Pull request webhook comment" } },
      { operationName: "Comment" },
    );
    expectNoErrors(commented);
    await flushDeliveries();

    const deliveries = webhooks.getDeliveries();
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.event).toBe("issue_comment");
    expect(deliveries[0]!.action).toBe("created");
    const payload = deliveries[0]!.payload as Record<string, any>;
    expect(payload.issue.number).toBe(pr.number);
    expect(payload.comment.body).toBe("Pull request webhook comment");
    expect(payload.comment.user.login).toBe("octocat");
  });

  it("publishes the persisted issue snapshot for each comment route", async () => {
    const gh = getGitHubStore(store);
    const repositoryId = await helloWorldRepositoryId();
    const issueRowOf = (number: number) => {
      const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
      return gh.issues.findBy("repo_id", repo.id).find((issue) => issue.number === number)!;
    };
    const commentMutation = `
      mutation Comment($input: AddCommentInput!) {
        addComment(input: $input) {
          commentEdge {
            node {
              body
            }
          }
        }
      }
    `;
    const lastIssuePayload = () => webhooks.getDeliveries().at(-1)!.payload as Record<string, any>;

    // GraphQL ordinary issue.
    registerHook();
    const created = await graphql(
      app,
      `
        mutation NewIssue($input: CreateIssueInput!) {
          createIssue(input: $input) {
            issue {
              id
              number
            }
          }
        }
      `,
      { input: { repositoryId, title: "GraphQL snapshot issue" } },
      { operationName: "NewIssue" },
    );
    expectNoErrors(created);
    const graphqlIssue = (created.body.data as Record<string, any>).createIssue.issue;
    const graphqlComment = await graphql(
      app,
      commentMutation,
      { input: { subjectId: graphqlIssue.id, body: "GraphQL issue comment" } },
      { operationName: "Comment" },
    );
    expectNoErrors(graphqlComment);
    await flushDeliveries();
    let payload = lastIssuePayload();
    expect(payload.issue.comments).toBe(1);
    expect(payload.issue.comments).toBe(issueRowOf(graphqlIssue.number).comments);
    expect(payload.issue.updated_at).toBe(issueRowOf(graphqlIssue.number).updated_at);

    // GraphQL pull request.
    webhooks.clear();
    registerHook();
    const pr = await createPullRequest(app);
    const subject = await graphql(
      app,
      `
        query Subject($number: Int!) {
          repository(owner: "octocat", name: "hello-world") {
            pullRequest(number: $number) {
              id
            }
          }
        }
      `,
      { number: pr.number },
      { operationName: "Subject" },
    );
    expectNoErrors(subject);
    const subjectId = (subject.body.data as Record<string, any>).repository.pullRequest.id as string;
    const prComment = await graphql(
      app,
      commentMutation,
      { input: { subjectId, body: "GraphQL PR comment" } },
      { operationName: "Comment" },
    );
    expectNoErrors(prComment);
    await flushDeliveries();
    payload = lastIssuePayload();
    expect(payload.issue.comments).toBe(1);
    expect(payload.issue.comments).toBe(issueRowOf(pr.number).comments);
    expect(payload.issue.updated_at).toBe(issueRowOf(pr.number).updated_at);

    // REST ordinary issue.
    webhooks.clear();
    registerHook();
    const restIssue = await rest(app, "/repos/octocat/hello-world/issues", {
      method: "POST",
      body: JSON.stringify({ title: "REST snapshot issue" }),
    });
    const restIssueBody = (await restIssue.json()) as { number: number };
    const restComment = await rest(app, `/repos/octocat/hello-world/issues/${restIssueBody.number}/comments`, {
      method: "POST",
      body: JSON.stringify({ body: "REST issue comment" }),
    });
    expect(restComment.status).toBe(201);
    await flushDeliveries();
    payload = lastIssuePayload();
    expect(payload.issue.comments).toBe(1);
    expect(payload.issue.comments).toBe(issueRowOf(restIssueBody.number).comments);
    expect(payload.issue.updated_at).toBe(issueRowOf(restIssueBody.number).updated_at);

    // REST pull request comment, through the same issue comment route.
    webhooks.clear();
    registerHook();
    const restPrComment = await rest(app, `/repos/octocat/hello-world/issues/${pr.number}/comments`, {
      method: "POST",
      body: JSON.stringify({ body: "REST PR comment" }),
    });
    expect(restPrComment.status).toBe(201);
    await flushDeliveries();
    payload = lastIssuePayload();
    // The GraphQL comment above already counted once, so the persisted row now reports two comments.
    expect(payload.issue.comments).toBe(2);
    expect(payload.issue.comments).toBe(issueRowOf(pr.number).comments);
    expect(payload.issue.updated_at).toBe(issueRowOf(pr.number).updated_at);
  });
});

describe("POST /graphql hidden commit budgets", () => {
  let app: Hono;
  let store: Store;

  beforeEach(() => {
    const created = createTestApp();
    app = created.app;
    store = created.store;
  });

  const nodeIdOf = (type: string, id: number) => Buffer.from(`0:${type}${id}`).toString("base64").replace(/=+$/, "");
  const manyNodes = `
    query ManyNodes($ids: [ID!]!) {
      nodes(ids: $ids) {
        __typename
      }
    }
  `;

  /** Fills a repository with pull requests whose heads contain no commits, so scanning them only costs work. */
  function seedPullRequests(repoId: number, userId: number, baseSha: string, count: number, headRepoId = repoId) {
    const gh = getGitHubStore(store);
    for (let index = 0; index < count; index += 1) {
      gh.pullRequests.insert({
        node_id: "",
        number: 6000 + index,
        repo_id: repoId,
        title: `Seeded ${index}`,
        body: null,
        state: "open",
        locked: false,
        user_id: userId,
        assignee_ids: [],
        label_ids: [],
        milestone_id: null,
        head_ref: `seeded-${index}`,
        head_sha: `seeded-head-${index}`,
        head_repo_id: headRepoId,
        base_ref: "main",
        base_sha: baseSha,
        base_repo_id: repoId,
        merged: false,
        merged_at: null,
        merged_by_id: null,
        merge_commit_sha: null,
        mergeable: null,
        mergeable_state: "clean",
        comments: 0,
        review_comments: 0,
        commits: 0,
        additions: 0,
        deletions: 0,
        changed_files: 0,
        draft: false,
        requested_reviewer_ids: [],
        requested_team_ids: [],
        closed_at: null,
        auto_merge: null,
      });
    }
  }

  it("answers alike for a hidden pull request commit id and a missing one", async () => {
    const gh = getGitHubStore(store);
    const owner = gh.users.findOneBy("login", "octocat")!;
    const secret = gh.repos.findOneBy("full_name", "octocat/secret")!;

    const mainSha = await branchHead(app, "octocat", "secret", "main");
    seedPullRequests(secret.id, owner.id, mainSha, 6000);
    await createPullRequestFrom(app, "octocat", "secret", "hidden-work");
    const head = await branchHead(app, "octocat", "secret", "hidden-work");
    const hiddenCommit = gh.commits.findBy("repo_id", secret.id).find((commit) => commit.sha === head)!;

    // Padding a nodes batch to the resolver work limit must not let a hidden commit id spend the last unit of budget.
    const padding = Array.from({ length: 4999 }, (_, index) => nodeIdOf("PullRequestCommit", 700000 + index));
    const hidden = await graphql(
      app,
      manyNodes,
      { ids: [...padding, nodeIdOf("PullRequestCommit", hiddenCommit.id)] },
      { token: "outsider-token", operationName: "ManyNodes" },
    );
    const missing = await graphql(
      app,
      manyNodes,
      { ids: [...padding, nodeIdOf("PullRequestCommit", 799999)] },
      { token: "outsider-token", operationName: "ManyNodes" },
    );

    expect(hidden.status).toBe(200);
    expect(hidden.body.errors).toBeUndefined();
    expect(hidden.body).toEqual(missing.body);
    const nodes = (hidden.body.data as Record<string, any>).nodes as unknown[];
    expect(nodes).toHaveLength(5000);
    expect(new Set(nodes)).toEqual(new Set([null]));
  });

  it("keeps charging candidate scans for pull requests the caller can read", async () => {
    const gh = getGitHubStore(store);
    const owner = gh.users.findOneBy("login", "octocat")!;
    const hello = gh.repos.findOneBy("full_name", "octocat/hello-world")!;

    const mainSha = await branchHead(app, "octocat", "hello-world", "main");
    seedPullRequests(hello.id, owner.id, mainSha, 6000);
    const mainCommit = gh.commits.findBy("repo_id", hello.id).find((commit) => commit.sha === mainSha)!;

    const response = await graphql(
      app,
      manyNodes,
      { ids: [nodeIdOf("PullRequestCommit", mainCommit.id)] },
      { operationName: "ManyNodes" },
    );
    expect(response.body.data).toBeNull();
    expect(response.body.errors).toHaveLength(1);
    expect(response.body.errors![0]!.type).toBe("MAX_RESOLVER_WORK_EXCEEDED");
  });

  it("finds a readable pull request commit behind unreadable head-repository candidates", async () => {
    const gh = getGitHubStore(store);
    const owner = gh.users.findOneBy("login", "octocat")!;
    const hello = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const secret = gh.repos.findOneBy("full_name", "octocat/secret")!;

    const mainSha = await branchHead(app, "octocat", "hello-world", "main");
    // Thousands of unreadable pull requests are indexed before the readable one, but they store their heads in the same
    // repository as it. The unreadable prefix must not stop the scan before the readable pull request is reached.
    seedPullRequests(secret.id, owner.id, mainSha, 6000, hello.id);
    await createPullRequestFrom(app, "octocat", "hello-world", "readable-work");
    const head = await branchHead(app, "octocat", "hello-world", "readable-work");
    const commit = gh.commits.findBy("repo_id", hello.id).find((candidate) => candidate.sha === head)!;

    const response = await graphql(
      app,
      manyNodes,
      { ids: [nodeIdOf("PullRequestCommit", commit.id)] },
      { token: "outsider-token", operationName: "ManyNodes" },
    );
    expectNoErrors(response);
    expect((response.body.data as Record<string, any>).nodes).toEqual([{ __typename: "PullRequestCommit" }]);
  });

  it("reuses the readable candidate selection for distinct commits in one head repository", async () => {
    const gh = getGitHubStore(store);
    const owner = gh.users.findOneBy("login", "octocat")!;
    const hello = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const secret = gh.repos.findOneBy("full_name", "octocat/secret")!;

    const mainSha = await branchHead(app, "octocat", "hello-world", "main");
    seedPullRequests(secret.id, owner.id, mainSha, 6000, hello.id);

    // A readable pull request with two commits, both stored in the same head repository.
    await rest(app, "/repos/octocat/hello-world/git/refs", {
      method: "POST",
      body: JSON.stringify({ ref: "refs/heads/multi-work", sha: mainSha }),
    });
    await commitFile(app, "octocat", "hello-world", "multi-work", "README.md", "# multi work\n");
    await commitFile(app, "octocat", "hello-world", "multi-work", "README.md", "# multi work\n\nsecond commit\n");
    const created = await rest(app, "/repos/octocat/hello-world/pulls", {
      method: "POST",
      body: JSON.stringify({ title: "Multi work", head: "multi-work", base: "main" }),
    });
    expect(created.status).toBe(201);

    const head = await branchHead(app, "octocat", "hello-world", "multi-work");
    const headCommit = gh.commits.findBy("repo_id", hello.id).find((candidate) => candidate.sha === head)!;
    const parentCommit = gh.commits
      .findBy("repo_id", hello.id)
      .find((candidate) => candidate.sha === headCommit.parent_shas[0])!;
    expect(parentCommit.id).not.toBe(headCommit.id);

    const response = await graphql(
      app,
      manyNodes,
      { ids: [nodeIdOf("PullRequestCommit", headCommit.id), nodeIdOf("PullRequestCommit", parentCommit.id)] },
      { token: "outsider-token", operationName: "ManyNodes" },
    );
    expectNoErrors(response);
    expect((response.body.data as Record<string, any>).nodes).toEqual([
      { __typename: "PullRequestCommit" },
      { __typename: "PullRequestCommit" },
    ]);
  });
});

function nodeIdOf(type: string, id: number): string {
  return Buffer.from(`0:${type}${id}`).toString("base64").replace(/=+$/, "");
}

describe("POST /graphql regressions", () => {
  let app: Hono;
  let store: Store;
  let webhooks: WebhookDispatcher;

  beforeEach(() => {
    const created = createTestApp();
    app = created.app;
    store = created.store;
    webhooks = created.webhooks;
  });

  it("gives each repository's default branch a distinct Ref id that node(id:) resolves", async () => {
    const gh = getGitHubStore(store);
    // A repository can record a default branch without a matching Ref row, which used to share one synthetic id
    // across every repository.
    for (const fullName of ["octocat/hello-world", "acme/project"]) {
      const repo = gh.repos.findOneBy("full_name", fullName)!;
      for (const ref of gh.refs.findBy("repo_id", repo.id)) gh.refs.delete(ref.id);
    }

    const query = `
      {
        first: repository(owner: "octocat", name: "hello-world") {
          defaultBranchRef { id name }
        }
        second: repository(owner: "acme", name: "project") {
          defaultBranchRef { id name }
        }
      }
    `;
    const response = await graphql(app, query);
    expectNoErrors(response);
    const data = response.body.data as Record<string, any>;
    expect(data.first.defaultBranchRef.name).toBe("main");
    expect(data.second.defaultBranchRef.name).toBe("main");
    expect(data.first.defaultBranchRef.id).not.toBe(data.second.defaultBranchRef.id);

    const nodeQuery = `
      query RefNode($id: ID!) {
        node(id: $id) {
          __typename
          ... on Ref {
            name
            prefix
            repository { nameWithOwner }
          }
        }
      }
    `;
    const cases: Array<[string, string]> = [
      ["first", "octocat/hello-world"],
      ["second", "acme/project"],
    ];
    for (const [alias, fullName] of cases) {
      const resolved = await graphql(
        app,
        nodeQuery,
        { id: data[alias].defaultBranchRef.id as string },
        { operationName: "RefNode" },
      );
      expectNoErrors(resolved);
      expect((resolved.body.data as Record<string, any>).node).toEqual({
        __typename: "Ref",
        name: "main",
        prefix: "refs/heads/",
        repository: { nameWithOwner: fullName },
      });
    }

    // The id stays stable across requests because the ref the resolver reads is a stored row.
    const repeated = await graphql(app, query);
    expectNoErrors(repeated);
    const repeatedData = repeated.body.data as Record<string, any>;
    expect(repeatedData.first.defaultBranchRef.id).toBe(data.first.defaultBranchRef.id);
    expect(repeatedData.second.defaultBranchRef.id).toBe(data.second.defaultBranchRef.id);
  });

  it("refuses issue comments and state changes when the repository has issues disabled", async () => {
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const issue = await createIssueRest(app, "Disabled issues");
    const pr = await createPullRequest(app);

    const subjectQuery = await graphql(
      app,
      `
        query Subjects($issue: Int!, $pull: Int!) {
          repository(owner: "octocat", name: "hello-world") {
            issue(number: $issue) {
              id
            }
            pullRequest(number: $pull) {
              id
            }
          }
        }
      `,
      { issue: issue.number, pull: pr.number },
      { operationName: "Subjects" },
    );
    expectNoErrors(subjectQuery);
    const subjects = (subjectQuery.body.data as Record<string, any>).repository;
    const issueId = subjects.issue.id as string;
    const pullRequestId = subjects.pullRequest.id as string;

    gh.repos.update(repo.id, { has_issues: false });

    // REST answers 404 for the same operations, so the mutations answer NOT_FOUND instead of succeeding.
    const restComment = await rest(app, `/repos/octocat/hello-world/issues/${issue.number}/comments`, {
      method: "POST",
      body: JSON.stringify({ body: "Disabled comment" }),
    });
    expect(restComment.status).toBe(404);
    const restClose = await rest(app, `/repos/octocat/hello-world/issues/${issue.number}`, {
      method: "PATCH",
      body: JSON.stringify({ state: "closed" }),
    });
    expect(restClose.status).toBe(404);

    const addComment = `
      mutation Comment($input: AddCommentInput!) {
        addComment(input: $input) {
          commentEdge { node { id } }
        }
      }
    `;
    const closeIssue = `
      mutation Close($input: CloseIssueInput!) {
        closeIssue(input: $input) {
          issue { number }
        }
      }
    `;
    const reopenIssue = `
      mutation Reopen($input: ReopenIssueInput!) {
        reopenIssue(input: $input) {
          issue { number }
        }
      }
    `;
    const attempts: Array<[string, string, Record<string, unknown>]> = [
      ["Comment", addComment, { input: { subjectId: issueId, body: "Disabled comment" } }],
      ["Close", closeIssue, { input: { issueId } }],
      ["Reopen", reopenIssue, { input: { issueId } }],
    ];
    for (const [operationName, mutation, variables] of attempts) {
      const response = await graphql(app, mutation, variables, { operationName });
      expectSingleNullField(response.body.data);
      expect(response.body.errors).toHaveLength(1);
      expect(response.body.errors![0]!.message).toBe("Issues are disabled for this repository");
      expect(response.body.errors![0]!.type).toBe("NOT_FOUND");
    }

    // Pull request conversations stay writable while issues are disabled.
    const pullComment = await graphql(
      app,
      addComment,
      { input: { subjectId: pullRequestId, body: "Still allowed" } },
      { operationName: "Comment" },
    );
    expectNoErrors(pullComment);
    expect((pullComment.body.data as Record<string, any>).addComment.commentEdge.node.id).toBeTruthy();
  });

  it("parses and executes an inline fragment that has a directive but no type condition", async () => {
    const document = parseDocument("{ viewer { ... @include(if: true) { login } } }");
    const operation = document.operations[0]!;
    const viewer = operation.selectionSet[0] as FieldNode;
    expect(viewer.name).toBe("viewer");
    const inline = viewer.selectionSet![0] as InlineFragmentNode;
    expect(inline.kind).toBe("inline");
    expect(inline.typeCondition).toBeNull();
    expect(inline.directives).toEqual([
      { name: "include", arguments: [{ name: "if", value: { kind: "boolean", value: true } }] },
    ]);
    expect(inline.selectionSet).toHaveLength(1);
    expect((inline.selectionSet[0] as FieldNode).name).toBe("login");

    const response = await graphql(
      app,
      `
        query Inline($show: Boolean!) {
          viewer {
            login
            ... @include(if: $show) {
              name
            }
            ... @skip(if: $show) {
              bio
            }
            ... {
              email
            }
          }
        }
      `,
      { show: true },
      { operationName: "Inline" },
    );
    expectNoErrors(response);
    expect((response.body.data as Record<string, any>).viewer).toEqual({
      login: "octocat",
      name: "The Octocat",
      email: "octocat@example.com",
    });
  });

  it("resolves commit author and committer users the way REST does", async () => {
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const head = await branchHead(app, "octocat", "hello-world", "main");
    const restCommit = (await (await rest(app, `/repos/octocat/hello-world/commits/${head}`)).json()) as {
      author: { login: string } | null;
      committer: { login: string } | null;
    };
    expect(restCommit.author?.login).toBe("octocat");

    const response = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            object(expression: "main") {
              ... on Commit {
                author {
                  name
                  email
                  user {
                    login
                  }
                }
                committer {
                  name
                  email
                  user {
                    login
                  }
                }
              }
            }
          }
        }
      `,
    );
    expectNoErrors(response);
    const commit = (response.body.data as Record<string, any>).repository.object;
    expect(commit.author.user?.login).toBe(restCommit.author?.login);
    expect(commit.committer.user?.login).toBe(restCommit.committer?.login);

    // The same email and login rules apply to a stored commit, and an email that matches no user leaves `user` null.
    const at = new Date(0).toISOString();
    const insertCommit = (email: string, name: string) =>
      gh.commits.insert({
        repo_id: repo.id,
        sha: `identity-${name.toLowerCase()}`,
        node_id: "",
        message: `Identity ${name}`,
        author_name: name,
        author_email: email,
        author_date: at,
        committer_name: name,
        committer_email: email,
        committer_date: at,
        tree_sha: "identity-tree",
        parent_shas: [],
        user_id: null,
      });
    const noreply = insertCommit("1234+octocat@users.noreply.github.com", "Noreply");
    const stranger = insertCommit("stranger@example.com", "Stranger");
    const actorQuery = `
      query CommitActor($id: ID!) {
        node(id: $id) {
          __typename
          ... on Commit {
            author {
              name
              email
              user { login }
            }
          }
        }
      }
    `;
    const noreplyResponse = await graphql(
      app,
      actorQuery,
      { id: nodeIdOf("Commit", noreply.id) },
      { operationName: "CommitActor" },
    );
    expectNoErrors(noreplyResponse);
    expect((noreplyResponse.body.data as Record<string, any>).node.author).toEqual({
      name: "Noreply",
      email: "1234+octocat@users.noreply.github.com",
      user: { login: "octocat" },
    });

    const strangerResponse = await graphql(
      app,
      actorQuery,
      { id: nodeIdOf("Commit", stranger.id) },
      { operationName: "CommitActor" },
    );
    expectNoErrors(strangerResponse);
    expect((strangerResponse.body.data as Record<string, any>).node.author).toEqual({
      name: "Stranger",
      email: "stranger@example.com",
      user: null,
    });
  });

  it("collapses duplicate state filters to one bounded lookup across aliases", async () => {
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const pr = await createPullRequest(app);
    for (const event of ["APPROVE", "COMMENT", "REQUEST_CHANGES"]) {
      const response = await rest(app, `/repos/octocat/hello-world/pulls/${pr.number}/reviews`, {
        method: "POST",
        body: JSON.stringify({ event, body: `${event} review` }),
      });
      expect(response.status).toBe(201);
    }
    const pullRequest = gh.pullRequests.findBy("repo_id", repo.id).find((row) => row.number === pr.number)!;

    const duplicateStates = Array.from({ length: 60 }, () => "APPROVED").join(", ");
    const aliasCount = 900;
    const aliases = Array.from(
      { length: aliasCount },
      (_, index) => `alias${index}: reviews(first: 10, states: [${duplicateStates}]) { totalCount }`,
    ).join(" ");
    const response = await graphql(
      app,
      `
        query DuplicateStates($number: Int!) {
          repository(owner: "octocat", name: "hello-world") {
            pullRequest(number: $number) { ${aliases} }
          }
        }
      `,
      { number: pr.number },
      { operationName: "DuplicateStates" },
    );
    expectNoErrors(response);
    const pull = (response.body.data as Record<string, any>).repository.pullRequest;
    expect(pull.alias0).toEqual({ totalCount: 1 });
    expect(pull[`alias${aliasCount - 1}`]).toEqual({ totalCount: 1 });

    // A resolver-level run shows the work bound: the first filtered lookup charges the scan once, and every alias
    // after it reuses the same nodes without touching the store again.
    const reviewsField = (githubSchema.types.PullRequest as ObjectTypeDefinition).fields.reviews!;
    const context: any = {
      gh,
      store,
      webhooks,
      baseUrl: base,
      authUser: { login: "octocat", id: 1, scopes: ["repo", "user"] },
      actor: null,
      variables: {},
      cost: 0,
    };
    const parent = { entity: pullRequest, repository: repo };
    const states = ["APPROVED", "APPROVED", "APPROVED"];
    const first = (await reviewsField.resolve!(parent, { first: 10, states }, context)) as any;
    expect(first.totalCount).toBe(1);
    const charged = context.resolverWork;
    expect(charged).toBe(3);
    for (let index = 0; index < aliasCount; index += 1) {
      const repeated = (await reviewsField.resolve!(parent, { first: 10, states }, context)) as any;
      expect(repeated.nodes[0]).toBe(first.nodes[0]);
    }
    expect(context.resolverWork).toBe(charged);

    // A different filter scans once on its own, and the unfiltered list is cached separately.
    const changes = (await reviewsField.resolve!(parent, { first: 10, states: ["CHANGES_REQUESTED"] }, context)) as any;
    expect(changes.totalCount).toBe(1);
    expect(context.resolverWork).toBe(charged + 3);
    const all = (await reviewsField.resolve!(parent, { first: 10 }, context)) as any;
    expect(all.totalCount).toBe(3);
    expect(context.resolverWork).toBe(charged + 6);

    // A filter longer than the accepted bound is rejected before any scan runs.
    const oversized = Array.from({ length: 5000 }, () => "APPROVED").join(", ");
    const rejected = await graphql(
      app,
      `{ repository(owner: "octocat", name: "hello-world") { pullRequest(number: ${pr.number}) {
        reviews(states: [${oversized}]) { totalCount }
      } } }`,
    );
    expect(rejected.body.data).toEqual({ repository: { pullRequest: { reviews: null } } });
    expect(rejected.body.errors?.[0]?.type).toBe("INVALID_ARGUMENT");
    expect(rejected.body.errors?.[0]?.path).toEqual(["repository", "pullRequest", "reviews"]);

    // Issue and pull request state filters validate their values the same way instead of silently ignoring them.
    const invalidIssueState = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            issues(states: [NOT_A_STATE]) {
              totalCount
            }
          }
        }
      `,
    );
    // `issues` and `pullRequests` are non-null connections, so a rejected filter value nulls the repository that holds
    // them while the rest of the response still resolves.
    expect(invalidIssueState.body.data).toEqual({ repository: null });
    expect(invalidIssueState.body.errors?.[0]?.type).toBe("INVALID_ARGUMENT");
    expect(invalidIssueState.body.errors?.[0]?.path).toEqual(["repository", "issues"]);
    const invalidPullState = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            pullRequests(states: [NOT_A_STATE]) {
              totalCount
            }
          }
        }
      `,
    );
    expect(invalidPullState.body.data).toEqual({ repository: null });
    expect(invalidPullState.body.errors?.[0]?.type).toBe("INVALID_ARGUMENT");
    expect(invalidPullState.body.errors?.[0]?.path).toEqual(["repository", "pullRequests"]);
  });

  it("resolves hundreds of aliased commit actors through one user index build", async () => {
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const head = await branchHead(app, "octocat", "hello-world", "main");
    const commit = gh.commits.findBy("repo_id", repo.id).find((row) => row.sha === head)!;

    // A large noreply address makes the per-alias lowercasing in the old scan path expensive, while the suffix still
    // names octocat. Extra users make each repeated full table scan more expensive too.
    const largeEmail = `${"7".repeat(64 * 1024)}+octocat@users.noreply.github.com`;
    gh.commits.update(commit.id, { author_email: largeEmail, committer_email: largeEmail });
    const template = gh.users.findOneBy("login", "octocat")!;
    const {
      id: _id,
      created_at: _createdAt,
      updated_at: _updatedAt,
      node_id: _nodeId,
      ...userFields
    } = template as typeof template & Record<string, unknown>;
    for (let index = 0; index < 250; index += 1) {
      gh.users.insert({
        ...userFields,
        login: `actor${index}`,
        node_id: "",
        email: `actor${index}@example.com`,
      } as never);
    }

    const restCommit = (await (await rest(app, `/repos/octocat/hello-world/commits/${head}`)).json()) as {
      author: { login: string } | null;
    };
    expect(restCommit.author?.login).toBe("octocat");

    const aliasCount = 500;
    const aliases = Array.from({ length: aliasCount }, (_, index) => {
      const fieldName = index % 2 === 0 ? "author" : "committer";
      return `alias${index}: ${fieldName} { user { login } }`;
    }).join(" ");
    const query = `
      query ManyCommitActors($id: ID!) {
        node(id: $id) {
          ... on Commit { ${aliases} }
        }
      }
    `;

    const allUsers = gh.users.all.bind(gh.users);
    let scans = 0;
    const spy = vi.spyOn(gh.users, "all").mockImplementation(() => {
      scans += 1;
      return allUsers();
    });
    const response = await graphql(
      app,
      query,
      { id: nodeIdOf("Commit", commit.id) },
      { operationName: "ManyCommitActors" },
    );
    spy.mockRestore();
    expectNoErrors(response);

    const resolved = (response.body.data as Record<string, any>).node;
    for (let index = 0; index < aliasCount; index += 1) {
      expect(resolved[`alias${index}`].user.login).toBe(restCommit.author?.login);
    }
    // Every alias shares the request-scoped index, so the user table is scanned once.
    expect(scans).toBe(1);
  });

  it("rebuilds the commit user index for each serial mutation step", async () => {
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const at = new Date(0).toISOString();
    const commit = gh.commits.insert({
      repo_id: repo.id,
      sha: "identity-new-user",
      node_id: "",
      message: "Identity new user",
      author_name: "New User",
      author_email: "new-user@example.com",
      author_date: at,
      committer_name: "New User",
      committer_email: "new-user@example.com",
      committer_date: at,
      tree_sha: "identity-tree",
      parent_shas: [],
      user_id: null,
    });
    const context: any = {
      gh,
      store,
      webhooks,
      baseUrl: base,
      authUser: { login: "octocat", id: 1, scopes: ["repo", "user"] },
      actor: null,
      variables: {},
      cost: 0,
      mutationStep: 0,
    };
    const commitFields = (githubSchema.types.Commit as ObjectTypeDefinition).fields;
    const actorFields = (githubSchema.types.GitActor as ObjectTypeDefinition).fields;
    const parent = { entity: commit, repository: repo };
    const actor = (await commitFields.author!.resolve!(parent, {}, context)) as Record<string, unknown>;
    expect(await actorFields.user!.resolve!(actor, {}, context)).toBeNull();

    const template = { ...gh.users.findOneBy("login", "octocat")! } as Record<string, unknown>;
    delete template.id;
    delete template.created_at;
    delete template.updated_at;
    delete template.node_id;
    gh.users.insert({
      ...template,
      login: "new-user",
      node_id: "",
      email: "new-user@example.com",
    } as never);

    // A new user is invisible to the index built earlier in the same mutation step.
    expect(await actorFields.user!.resolve!(actor, {}, context)).toBeNull();

    // The next serial mutation step rebuilds the index, so its payload sees the new user.
    context.mutationStep = 1;
    const rebuilt = (await actorFields.user!.resolve!(actor, {}, context)) as Record<string, any>;
    expect(rebuilt.login).toBe("new-user");
  });
});

describe("POST /graphql node and issue REST parity", () => {
  let app: Hono;
  let store: Store;
  let tokenMap: TokenMap;
  let webhooks: WebhookDispatcher;

  beforeEach(() => {
    const created = createTestApp();
    app = created.app;
    store = created.store;
    tokenMap = created.tokenMap;
    webhooks = created.webhooks;
  });

  const nodeId = (type: string, id: number) => Buffer.from(`0:${type}${id}`).toString("base64").replace(/=+$/, "");

  async function restIssue(number: number) {
    const response = await rest(app, `/repos/octocat/hello-world/issues/${number}`);
    expect(response.status).toBe(200);
    return (await response.json()) as Record<string, any>;
  }

  async function restEvents(number: number) {
    const response = await rest(app, `/repos/octocat/hello-world/issues/${number}/events`);
    expect(response.status).toBe(200);
    const events = (await response.json()) as Array<{ event: string; actor: { login: string } | null }>;
    return events.map((event) => event.event);
  }

  async function createLabel(name: string) {
    const response = await rest(app, "/repos/octocat/hello-world/labels", {
      method: "POST",
      body: JSON.stringify({ name, color: "ff0000" }),
    });
    expect(response.status).toBe(201);
    return (await response.json()) as { id: number; node_id: string; name: string };
  }

  async function createMilestone(title: string) {
    const response = await rest(app, "/repos/octocat/hello-world/milestones", {
      method: "POST",
      body: JSON.stringify({ title }),
    });
    expect(response.status).toBe(201);
    return (await response.json()) as { id: number; node_id: string; title: string; number: number };
  }

  const createIssueMutation = `
    mutation Create($input: CreateIssueInput!) {
      createIssue(input: $input) {
        issue {
          id
          number
          state
          stateReason
          closedAt
          labels(first: 10) { nodes { name } }
          assignees(first: 10) { nodes { login } }
        }
      }
    }
  `;

  const closeIssueMutation = `
    mutation Close($input: CloseIssueInput!) {
      closeIssue(input: $input) {
        issue { id number state stateReason closedAt updatedAt }
      }
    }
  `;

  const reopenIssueMutation = `
    mutation Reopen($input: ReopenIssueInput!) {
      reopenIssue(input: $input) {
        issue { id number state stateReason closedAt updatedAt }
      }
    }
  `;

  it("resolves an organization id under both emitted prefixes through node(id:) and nodes(ids:)", async () => {
    const gh = getGitHubStore(store);
    const org = gh.orgs.findOneBy("login", "acme")!;
    // The seeded organization stores its id under the `Org` prefix that `Organization.id` reports.
    expect(org.node_id).toBe(nodeId("Org", org.id));

    const organizationResponse = await graphql(
      app,
      `
        {
          organization(login: "acme") {
            id
            login
          }
        }
      `,
    );
    expectNoErrors(organizationResponse);
    const organization = (organizationResponse.body.data as Record<string, any>).organization;
    expect(organization.id).toBe(org.node_id);

    const nodeQuery = `
      query OrgNode($id: ID!) {
        node(id: $id) {
          __typename
          ... on Organization { login }
        }
      }
    `;
    for (const id of [organization.id as string, nodeId("Organization", org.id)]) {
      const resolved = await graphql(app, nodeQuery, { id }, { operationName: "OrgNode" });
      expectNoErrors(resolved);
      expect((resolved.body.data as Record<string, any>).node).toEqual({ __typename: "Organization", login: "acme" });
    }

    // nodes(ids:) shares the decoder, so both prefixes resolve there and an unknown org id stays null.
    const nodesResponse = await graphql(
      app,
      `
        query OrgNodes($ids: [ID!]!) {
          nodes(ids: $ids) {
            __typename
            ... on Organization {
              login
            }
          }
        }
      `,
      { ids: [organization.id, nodeId("Organization", org.id), nodeId("Org", 999999)] },
      { operationName: "OrgNodes" },
    );
    expectNoErrors(nodesResponse);
    expect((nodesResponse.body.data as Record<string, any>).nodes).toEqual([
      { __typename: "Organization", login: "acme" },
      { __typename: "Organization", login: "acme" },
      null,
    ]);
  });

  it("resolves every node id its encoders emit through node(id:) and nodes(ids:)", async () => {
    const gh = getGitHubStore(store);

    const bug = await createLabel("parity");
    const milestone = await createMilestone("Parity milestone");
    const issue = await createIssueRest(app, "Parity issue");
    const commentResponse = await rest(app, `/repos/octocat/hello-world/issues/${issue.number}/comments`, {
      method: "POST",
      body: JSON.stringify({ body: "Parity comment" }),
    });
    expect(commentResponse.status).toBe(201);
    await commentResponse.json();
    const releaseResponse = await rest(app, "/repos/octocat/hello-world/releases", {
      method: "POST",
      body: JSON.stringify({ tag_name: "parity-v1", name: "Parity" }),
    });
    expect(releaseResponse.status).toBe(201);
    await releaseResponse.json();
    const pr = await createPullRequest(app);
    const reviewResponse = await rest(app, `/repos/octocat/hello-world/pulls/${pr.number}/reviews`, {
      method: "POST",
      body: JSON.stringify({ event: "APPROVE", body: "Parity review" }),
    });
    expect(reviewResponse.status).toBe(201);

    // A bot the way the webhook helper stores one, so the Bot prefix is covered by the same sweep.
    const template = { ...gh.users.findOneBy("login", "octocat")! } as Record<string, unknown>;
    delete template.id;
    delete template.created_at;
    delete template.updated_at;
    delete template.node_id;
    const bot = gh.users.insert({ ...template, login: "parity[bot]", node_id: "", type: "Bot" } as never);
    gh.users.update(bot.id, { node_id: nodeId("Bot", bot.id) });
    expect(bug.node_id).toBe(nodeId("Label", bug.id));
    expect(milestone.node_id).toBe(nodeId("Milestone", milestone.id));

    const collection = await graphql(
      app,
      `
        {
          viewer {
            id
          }
          organization(login: "acme") {
            id
          }
          repository(owner: "octocat", name: "hello-world") {
            id
            defaultBranchRef {
              id
            }
            commit: object(expression: "main") {
              __typename
              id
            }
            blob: object(expression: "main:README.md") {
              __typename
              id
            }
            tree: object(expression: "main:") {
              __typename
              id
            }
            issues(first: 10) {
              nodes {
                id
                comments(first: 10) {
                  nodes {
                    id
                  }
                }
              }
            }
            labels(first: 10) {
              nodes {
                id
              }
            }
            releases(first: 10) {
              nodes {
                id
              }
            }
            pullRequests(first: 10) {
              nodes {
                id
                reviews(first: 10) {
                  nodes {
                    id
                  }
                }
                commits(first: 10) {
                  nodes {
                    id
                  }
                }
              }
            }
          }
        }
      `,
    );
    expectNoErrors(collection);
    const data = collection.body.data as Record<string, any>;
    const ids: Array<[string, string]> = [
      ["User", data.viewer.id],
      ["Bot", nodeId("Bot", bot.id)],
      ["Organization", data.organization.id],
      ["Repository", data.repository.id],
      ["Ref", data.repository.defaultBranchRef.id],
      ["Commit", data.repository.commit.id],
      ["Blob", data.repository.blob.id],
      ["Tree", data.repository.tree.id],
    ];
    for (const issueNode of data.repository.issues.nodes) {
      ids.push(["Issue", issueNode.id]);
      for (const commentNode of issueNode.comments.nodes) ids.push(["IssueComment", commentNode.id]);
    }
    for (const labelNode of data.repository.labels.nodes) ids.push(["Label", labelNode.id]);
    for (const releaseNode of data.repository.releases.nodes) ids.push(["Release", releaseNode.id]);
    for (const pullNode of data.repository.pullRequests.nodes) {
      ids.push(["PullRequest", pullNode.id]);
      for (const reviewNode of pullNode.reviews.nodes) ids.push(["PullRequestReview", reviewNode.id]);
      for (const commitNode of pullNode.commits.nodes) ids.push(["PullRequestCommit", commitNode.id]);
    }

    // Every Node type the schema exposes is covered by an id an encoder produced.
    expect([...new Set(ids.map(([typename]) => typename))].sort()).toEqual([
      "Blob",
      "Bot",
      "Commit",
      "Issue",
      "IssueComment",
      "Label",
      "Organization",
      "PullRequest",
      "PullRequestCommit",
      "PullRequestReview",
      "Ref",
      "Release",
      "Repository",
      "Tree",
      "User",
    ]);

    const nodeQuery = `query NodeType($id: ID!) { node(id: $id) { __typename } }`;
    for (const [typename, id] of ids) {
      const response = await graphql(app, nodeQuery, { id }, { operationName: "NodeType" });
      expectNoErrors(response);
      expect((response.body.data as Record<string, any>).node).toEqual({ __typename: typename });
    }

    const nodesResponse = await graphql(
      app,
      `
        query NodeTypes($ids: [ID!]!) {
          nodes(ids: $ids) {
            __typename
          }
        }
      `,
      { ids: ids.map(([, id]) => id) },
      { operationName: "NodeTypes" },
    );
    expectNoErrors(nodesResponse);
    expect((nodesResponse.body.data as Record<string, any>).nodes).toEqual(
      ids.map(([typename]) => ({ __typename: typename })),
    );
  });

  it("records the issue timeline events REST reports for GraphQL creates, closes, and reopens", async () => {
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const openBefore = gh.repos.get(repo.id)!.open_issues_count;

    const created = await graphql(
      app,
      createIssueMutation,
      { input: { repositoryId: nodeId("Repository", repo.id), title: "GraphQL timeline issue", body: "Body" } },
      { operationName: "Create" },
    );
    expectNoErrors(created);
    const issue = (created.body.data as Record<string, any>).createIssue.issue;
    expect(await restEvents(issue.number)).toEqual(["opened"]);
    // The REST view reports the same issue the mutation created.
    expect(await restIssue(issue.number)).toMatchObject({
      state: "open",
      state_reason: null,
      closed_by: null,
      closed_at: null,
    });
    expect(gh.repos.get(repo.id)!.open_issues_count).toBe(openBefore + 1);

    const closed = await graphql(app, closeIssueMutation, { input: { issueId: issue.id } }, { operationName: "Close" });
    expectNoErrors(closed);
    expect(await restEvents(issue.number)).toEqual(["opened", "closed"]);
    const closedView = await restIssue(issue.number);
    expect(closedView.state).toBe("closed");
    expect(closedView.closed_by.login).toBe("octocat");
    expect(gh.repos.get(repo.id)!.open_issues_count).toBe(openBefore);

    const reopened = await graphql(
      app,
      reopenIssueMutation,
      { input: { issueId: issue.id } },
      { operationName: "Reopen" },
    );
    expectNoErrors(reopened);
    expect(await restEvents(issue.number)).toEqual(["opened", "closed", "reopened"]);
    const reopenedView = await restIssue(issue.number);
    expect(reopenedView.state).toBe("open");
    expect(reopenedView.state_reason).toBe("reopened");
    expect(gh.repos.get(repo.id)!.open_issues_count).toBe(openBefore + 1);
  });

  it("attaches labels, assignees, and a milestone to an issue created through GraphQL", async () => {
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const bug = await createLabel("bug");
    const docs = await createLabel("docs");
    const milestone = await createMilestone("v1");
    const viewer = await graphql(app, "{ viewer { id } }");
    expectNoErrors(viewer);
    const userId = (viewer.body.data as Record<string, any>).viewer.id as string;

    const created = await graphql(
      app,
      createIssueMutation,
      {
        input: {
          repositoryId: nodeId("Repository", repo.id),
          title: "GraphQL relations",
          labelIds: [bug.node_id, docs.node_id, bug.node_id],
          assigneeIds: [userId],
          milestoneId: milestone.node_id,
        },
      },
      { operationName: "Create" },
    );
    expectNoErrors(created);
    const issue = (created.body.data as Record<string, any>).createIssue.issue;
    expect(issue.labels.nodes).toEqual([{ name: "bug" }, { name: "docs" }]);
    expect(issue.assignees.nodes).toEqual([{ login: "octocat" }]);

    // REST reports the relations the mutation attached, including the milestone.
    const restView = await restIssue(issue.number);
    expect(restView.labels.map((label: { name: string }) => label.name)).toEqual(["bug", "docs"]);
    expect(restView.assignees.map((assignee: { login: string }) => assignee.login)).toEqual(["octocat"]);
    expect(restView.milestone).toMatchObject({ number: milestone.number, title: "v1" });
    // REST creation records only the opened event for the relations, so GraphQL does the same.
    expect(await restEvents(issue.number)).toEqual(["opened"]);

    // A label or milestone from another repository and an assignee that is not a user cannot be attached, which is
    // the validation the REST route applies to a label id it does not find in the repository.
    const otherRepo = gh.repos.findOneBy("full_name", "acme/project")!;
    const foreignLabel = await createLabel("foreign");
    gh.labels.update(foreignLabel.id, { repo_id: otherRepo.id });
    const foreignMilestone = await createMilestone("Foreign milestone");
    gh.milestones.update(foreignMilestone.id, { repo_id: otherRepo.id });
    const orgId = nodeId("Org", gh.orgs.findOneBy("login", "acme")!.id);

    const rejections: Array<Record<string, unknown>> = [
      { labelIds: [foreignLabel.node_id] },
      { labelIds: [nodeId("Label", 999999)] },
      { labelIds: ["not-a-node-id"] },
      { assigneeIds: [orgId] },
      { assigneeIds: [bug.node_id] },
      { milestoneId: foreignMilestone.node_id },
      { milestoneId: nodeId("Milestone", 999999) },
      // An empty string is a supplied id, so it is validated rather than treated as an omitted milestone.
      { milestoneId: "" },
    ];
    for (const rejection of rejections) {
      const response = await graphql(
        app,
        createIssueMutation,
        { input: { repositoryId: nodeId("Repository", repo.id), title: "Rejected relations", ...rejection } },
        { operationName: "Create" },
      );
      expect(response.body.data).toEqual({ createIssue: null });
      expect(response.body.errors).toHaveLength(1);
      expect(response.body.errors![0]!.type).toBe("NOT_FOUND");
      expect(response.body.errors![0]!.message).toContain("Could not resolve to a node with the global id");
    }

    // Relations are resolved only after the visibility and write checks, so a refused caller spends no lookups.
    const secret = gh.repos.findOneBy("full_name", "octocat/secret")!;
    const labelLookup = vi.spyOn(gh.labels, "get");
    const denied = await graphql(
      app,
      createIssueMutation,
      {
        input: { repositoryId: nodeId("Repository", secret.id), title: "Denied relations", labelIds: [bug.node_id] },
      },
      { operationName: "Create", token: "outsider-token" },
    );
    labelLookup.mockRestore();
    expect(denied.body.data).toEqual({ createIssue: null });
    expect(denied.body.errors![0]!.type).toBe("NOT_FOUND");
    expect(labelLookup).not.toHaveBeenCalled();
  });

  it("refuses a pull request backing issue row in closeIssue and reopenIssue", async () => {
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const pr = await createPullRequest(app);
    const row = gh.issues
      .findBy("repo_id", repo.id)
      .find((candidate) => candidate.number === pr.number && candidate.is_pull_request)!;
    expect(row).toBeTruthy();
    const backingId = nodeId("Issue", row.id);
    const openBefore = gh.repos.get(repo.id)!.open_issues_count;

    // node(id:) refuses the row, so the state mutations answer the same way.
    const nodeResponse = await graphql(
      app,
      `
        query One($id: ID!) {
          node(id: $id) {
            __typename
          }
        }
      `,
      { id: backingId },
      { operationName: "One" },
    );
    expectNoErrors(nodeResponse);
    expect((nodeResponse.body.data as Record<string, any>).node).toBeNull();

    const closed = await graphql(
      app,
      closeIssueMutation,
      { input: { issueId: backingId } },
      { operationName: "Close" },
    );
    expect(closed.body.data).toEqual({ closeIssue: null });
    expect(closed.body.errors).toHaveLength(1);
    expect(closed.body.errors![0]!.type).toBe("NOT_FOUND");
    expect(closed.body.errors![0]!.message).toContain("Could not resolve to a node with the global id");
    expect(gh.issues.get(row.id)!.state).toBe("open");
    expect(gh.repos.get(repo.id)!.open_issues_count).toBe(openBefore);
    expect(gh.issueEvents.findBy("repo_id", repo.id).filter((event) => event.issue_number === pr.number)).toEqual([]);
    const openPr = (await (await rest(app, `/repos/octocat/hello-world/pulls/${pr.number}`)).json()) as {
      state: string;
    };
    expect(openPr.state).toBe("open");

    // A closed pull request still refuses a reopen through its backing row.
    const restClosed = await rest(app, `/repos/octocat/hello-world/pulls/${pr.number}`, {
      method: "PATCH",
      body: JSON.stringify({ state: "closed" }),
    });
    expect(restClosed.status).toBe(200);
    const rowAfterRestClose = gh.issues.get(row.id)!.state;
    const countAfterRestClose = gh.repos.get(repo.id)!.open_issues_count;
    const reopened = await graphql(
      app,
      reopenIssueMutation,
      { input: { issueId: backingId } },
      { operationName: "Reopen" },
    );
    expect(reopened.body.data).toEqual({ reopenIssue: null });
    expect(reopened.body.errors).toHaveLength(1);
    expect(reopened.body.errors![0]!.type).toBe("NOT_FOUND");
    expect(gh.issues.get(row.id)!.state).toBe(rowAfterRestClose);
    expect(gh.repos.get(repo.id)!.open_issues_count).toBe(countAfterRestClose);
    expect(gh.issueEvents.findBy("repo_id", repo.id).filter((event) => event.issue_number === pr.number)).toEqual([]);
    const closedPr = (await (await rest(app, `/repos/octocat/hello-world/pulls/${pr.number}`)).json()) as {
      state: string;
    };
    expect(closedPr.state).toBe("closed");
  });

  it("refuses a pull request backing issue row as an addComment subject", async () => {
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const pr = await createPullRequest(app);
    const row = gh.issues
      .findBy("repo_id", repo.id)
      .find((candidate) => candidate.number === pr.number && candidate.is_pull_request)!;
    expect(row).toBeTruthy();
    const backingId = nodeId("Issue", row.id);
    const commentsBefore = gh.comments.findBy("repo_id", repo.id).length;

    const addComment = (subjectId: string, body: string) =>
      graphql(
        app,
        `
          mutation Comment($input: AddCommentInput!) {
            addComment(input: $input) {
              subject {
                __typename
              }
              commentEdge {
                node {
                  body
                }
              }
            }
          }
        `,
        { input: { subjectId, body } },
        { operationName: "Comment" },
      );

    // node(id:) resolves the backing row to null, so the mutation answers the same way instead of writing a comment the
    // pull request conversation never lists as a pull request comment.
    const refused = await addComment(backingId, "Backing row comment");
    expect(refused.body.data).toEqual({ addComment: null });
    expect(refused.body.errors).toHaveLength(1);
    expect(refused.body.errors![0]!.type).toBe("NOT_FOUND");
    expect(refused.body.errors![0]!.message).toContain("Could not resolve to a node with the global id");
    expect(gh.comments.findBy("repo_id", repo.id).length).toBe(commentsBefore);
    const listed = await rest(app, `/repos/octocat/hello-world/issues/${pr.number}/comments`);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual([]);

    // The pull request's own node id is still a valid subject.
    const subject = await graphql(
      app,
      `{ repository(owner: "octocat", name: "hello-world") { pullRequest(number: ${pr.number}) { id } } }`,
    );
    const pullRequestId = (subject.body.data as Record<string, any>).repository.pullRequest.id as string;
    const accepted = await addComment(pullRequestId, "Pull request comment");
    expectNoErrors(accepted);
    const payload = (accepted.body.data as Record<string, any>).addComment;
    expect(payload.subject.__typename).toBe("PullRequest");
    expect(payload.commentEdge.node.body).toBe("Pull request comment");
  });

  it("stamps the closer on closeIssue and clears it on reopenIssue", async () => {
    const issue = await createIssueRest(app, "Closer issue");
    const issueId = nodeId("Issue", issue.id);

    const closed = await graphql(app, closeIssueMutation, { input: { issueId } }, { operationName: "Close" });
    expectNoErrors(closed);
    const closedView = await restIssue(issue.number);
    expect(closedView.state).toBe("closed");
    expect(closedView.closed_by.login).toBe("octocat");
    expect(closedView.closed_at).not.toBeNull();

    const reopened = await graphql(app, reopenIssueMutation, { input: { issueId } }, { operationName: "Reopen" });
    expectNoErrors(reopened);
    const reopenedView = await restIssue(issue.number);
    expect(reopenedView.state).toBe("open");
    expect(reopenedView.closed_by).toBeNull();
    expect(reopenedView.closed_at).toBeNull();
  });

  it("keeps state, reason, count, and timeline when a state mutation repeats its state", async () => {
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const issue = await createIssueRest(app, "Repeat state issue");
    const issueId = nodeId("Issue", issue.id);
    const openBefore = gh.repos.get(repo.id)!.open_issues_count;

    // Reopening an open issue keeps its state and reason instead of writing a reopened reason and a duplicate event.
    const repeatedReopen = await graphql(app, reopenIssueMutation, { input: { issueId } }, { operationName: "Reopen" });
    expectNoErrors(repeatedReopen);
    expect((repeatedReopen.body.data as Record<string, any>).reopenIssue.issue.stateReason).toBeNull();
    const openView = await restIssue(issue.number);
    expect(openView.state).toBe("open");
    expect(openView.state_reason).toBeNull();
    expect(gh.repos.get(repo.id)!.open_issues_count).toBe(openBefore);
    expect(await restEvents(issue.number)).toEqual(["opened"]);

    // REST closes the issue first, then a repeated GraphQL close keeps the original closer, time, and reason.
    const restClose = await rest(app, `/repos/octocat/hello-world/issues/${issue.number}`, {
      method: "PATCH",
      body: JSON.stringify({ state: "closed" }),
    });
    expect(restClose.status).toBe(200);
    const closedBefore = await restIssue(issue.number);
    const repeatedClose = await graphql(app, closeIssueMutation, { input: { issueId } }, { operationName: "Close" });
    expectNoErrors(repeatedClose);
    const closedAfter = await restIssue(issue.number);
    expect(closedAfter.closed_at).toBe(closedBefore.closed_at);
    expect(closedAfter.closed_by.login).toBe(closedBefore.closed_by.login);
    expect(closedAfter.state_reason).toBe("completed");
    expect(await restEvents(issue.number)).toEqual(["opened", "closed"]);

    // A repeated close still applies an explicitly requested reason, the one field REST writes without a transition.
    const reasoned = await graphql(
      app,
      closeIssueMutation,
      { input: { issueId, stateReason: "NOT_PLANNED" } },
      { operationName: "Close" },
    );
    expectNoErrors(reasoned);
    const reasonedView = await restIssue(issue.number);
    expect(reasonedView.state_reason).toBe("not_planned");
    expect(reasonedView.closed_at).toBe(closedBefore.closed_at);
    expect(await restEvents(issue.number)).toEqual(["opened", "closed"]);
  });

  it("refreshes updatedAt on a repeated state mutation like the REST PATCH route", async () => {
    const gh = getGitHubStore(store);
    const issue = await createIssueRest(app, "Repeated state timestamp");
    const issueId = nodeId("Issue", issue.id);
    const before = gh.issues.get(issue.id)!.updated_at;

    // Freezing only Date keeps the request on real timers while making the refreshed timestamp exact.
    vi.useFakeTimers({ toFake: ["Date"] });
    let repeated: GraphQLResponse;
    try {
      vi.setSystemTime(new Date("2031-07-04T12:34:56.789Z"));
      repeated = await graphql(app, reopenIssueMutation, { input: { issueId } }, { operationName: "Reopen" });
    } finally {
      vi.useRealTimers();
    }
    expectNoErrors(repeated);
    const payload = (repeated.body.data as Record<string, any>).reopenIssue.issue;
    // Reopening an open issue keeps its state and reason but writes the row, so updatedAt advances the way REST PATCH
    // advances it. The open count and the event timeline still only change on a real transition.
    expect(payload.state).toBe("OPEN");
    expect(payload.stateReason).toBeNull();
    expect(payload.updatedAt).toBe("2031-07-04T12:34:56.789Z");
    expect(gh.issues.get(issue.id)!.updated_at).toBe("2031-07-04T12:34:56.789Z");
    expect(gh.issues.get(issue.id)!.updated_at).not.toBe(before);
    expect(await restEvents(issue.number)).toEqual(["opened"]);
  });

  it("resolves tree and blob object ids in object(expression:)", async () => {
    const gh = getGitHubStore(store);
    // A nested file gives the repository a subtree whose own object id can be listed and resolved.
    const nested = await rest(app, "/repos/octocat/hello-world/contents/src/index.ts", {
      method: "PUT",
      body: JSON.stringify({
        message: "Add src/index.ts",
        content: Buffer.from("export const value = 1;\n", "utf8").toString("base64"),
      }),
    });
    expect(nested.status).toBe(201);
    const head = await branchHead(app, "octocat", "hello-world", "main");
    const commit = (await (await rest(app, `/repos/octocat/hello-world/git/commits/${head}`)).json()) as {
      tree: { sha: string };
    };
    const root = (await (await rest(app, `/repos/octocat/hello-world/git/trees/${commit.tree.sha}`)).json()) as {
      tree: Array<{ path: string; type: string; sha: string }>;
    };
    const src = root.tree.find((entry) => entry.path === "src" && entry.type === "tree")!;
    const readme = root.tree.find((entry) => entry.path === "README.md" && entry.type === "blob")!;
    expect(src).toBeTruthy();
    expect(readme).toBeTruthy();
    const srcListing = (await (await rest(app, `/repos/octocat/hello-world/git/trees/${src.sha}`)).json()) as {
      tree: Array<{ path: string; type: string; sha: string }>;
    };
    const index = srcListing.tree.find((entry) => entry.path === "index.ts" && entry.type === "blob")!;
    expect(index).toBeTruthy();

    const query = `
      query ObjectExpression($expression: String!) {
        repository(owner: "octocat", name: "hello-world") {
          object(expression: $expression) { __typename oid }
        }
      }
    `;
    const cases: Array<[string, Record<string, unknown> | null]> = [
      [commit.tree.sha, { __typename: "Tree", oid: commit.tree.sha }],
      [`${commit.tree.sha}:`, { __typename: "Tree", oid: commit.tree.sha }],
      [commit.tree.sha.slice(0, 12), { __typename: "Tree", oid: commit.tree.sha }],
      [`${commit.tree.sha}:src`, { __typename: "Tree", oid: src.sha }],
      [`${commit.tree.sha}:src/`, { __typename: "Tree", oid: src.sha }],
      [`${commit.tree.sha}:src/index.ts`, { __typename: "Blob", oid: index.sha }],
      [readme.sha, { __typename: "Blob", oid: readme.sha }],
      [`${readme.sha}:src`, null],
      ["main", { __typename: "Commit", oid: head }],
      ["main:src/index.ts", { __typename: "Blob", oid: index.sha }],
    ];
    for (const [expression, expected] of cases) {
      const response = await graphql(app, query, { expression }, { operationName: "ObjectExpression" });
      expectNoErrors(response);
      expect((response.body.data as Record<string, any>).repository.object).toEqual(expected);
    }

    // An object id from another repository never resolves against this one.
    const otherRepo = gh.repos.findOneBy("full_name", "acme/project")!;
    const otherTree = gh.trees.findBy("repo_id", otherRepo.id)[0];
    expect(otherTree).toBeTruthy();
    const foreign = await graphql(app, query, { expression: otherTree!.sha }, { operationName: "ObjectExpression" });
    expectNoErrors(foreign);
    expect((foreign.body.data as Record<string, any>).repository.object).toBeNull();

    // A metadata-only installation reads the repository but not the contents behind an object id.
    const secret = gh.repos.findOneBy("full_name", "octocat/secret")!;
    const secretTree = gh.trees.findBy("repo_id", secret.id)[0]!;
    const owner = gh.users.findOneBy("login", "octocat")!;
    tokenMap.set("metadata-token", {
      login: "octocat[bot]",
      id: 900,
      scopes: [],
      installation: {
        installationId: 7,
        appId: 555,
        accountId: owner.id,
        accountType: "User" as const,
        permissions: { metadata: "read" },
        repositoryIds: [secret.id],
        repositorySelection: "all" as const,
      },
    });
    const gated = await graphql(
      app,
      `
        query SecretObject($expression: String!) {
          repository(owner: "octocat", name: "secret") {
            nameWithOwner
            object(expression: $expression) {
              __typename
              oid
            }
          }
        }
      `,
      { expression: secretTree.sha },
      { operationName: "SecretObject", token: "metadata-token" },
    );
    expectNoErrors(gated);
    expect((gated.body.data as Record<string, any>).repository).toEqual({
      nameWithOwner: "octocat/secret",
      object: null,
    });
  });

  it("charges object rows and walks only the requested path instead of flattening the tree", async () => {
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;

    // A tree persisted on its own, with no commit referencing it, holds a large sibling subtree next to the small
    // directory the request reads. This is the shape of a tree written through POST /git/trees.
    const leaf = findOrCreateBlob(gh, repo.id, Buffer.from("leaf\n", "utf8"));
    const small = findOrCreateTree(gh, repo.id, [
      { path: "leaf.txt", mode: "100644", type: "blob", sha: leaf.sha, size: leaf.size },
    ]);
    const bigEntries = Array.from({ length: 600 }, (_, index) => {
      const blob = findOrCreateBlob(gh, repo.id, Buffer.from(`file ${index}\n`, "utf8"));
      return {
        path: `file-${String(index).padStart(4, "0")}.txt`,
        mode: "100644",
        type: "blob" as const,
        sha: blob.sha,
        size: blob.size,
      };
    });
    const big = findOrCreateTree(gh, repo.id, bigEntries);
    const root = findOrCreateTree(gh, repo.id, [
      { path: "big", mode: "040000", type: "tree", sha: big.sha },
      { path: "small", mode: "040000", type: "tree", sha: small.sha },
    ]);

    const objectField = (githubSchema.types.Repository as ObjectTypeDefinition).fields.object!;
    const contextFor = (resolverWork = 0): any => ({
      gh,
      store,
      webhooks,
      baseUrl: base,
      authUser: { login: "octocat", id: 1, scopes: ["repo", "user"] },
      actor: null,
      variables: {},
      cost: 0,
      resolverWork,
    });
    const parent = { entity: repo };

    // Reading a path inside the small directory reads the two root entries, the small tree, and its one entry.
    // Flattening the tree instead would visit all 600 entries under the sibling subtree.
    const context = contextFor();
    const blob = objectField.resolve!(parent, { expression: `${root.sha}:small/leaf.txt` }, context) as any;
    expect(blob.__typename).toBe("Blob");
    expect(blob.sha).toBe(leaf.sha);
    expect(context.resolverWork).toBeGreaterThan(0);
    expect(context.resolverWork).toBeLessThan(50);

    // An abbreviated OID scans repository rows and charges every row it examines.
    const abbreviated = contextFor();
    const tree = objectField.resolve!(parent, { expression: root.sha.slice(0, 12) }, abbreviated) as any;
    expect(tree.__typename).toBe("Tree");
    expect(tree.sha).toBe(root.sha);
    expect(abbreviated.resolverWork).toBeGreaterThan(1);

    // A prefix that matches nothing still charges each scanned row, so a nearly spent budget fails closed instead
    // of scanning an unbounded collection.
    const exhausted = contextFor(MAX_RESOLVER_WORK - 1);
    expect(() => objectField.resolve!(parent, { expression: "abcdef" }, exhausted)).toThrowError(
      /exceeds the maximum allowed amount/,
    );
  });
});

describe("POST /graphql error propagation and ordering", () => {
  let app: Hono;
  let store: Store;

  beforeEach(() => {
    const created = createTestApp();
    app = created.app;
    store = created.store;
  });

  const nodeIdOf = (type: string, id: number) => Buffer.from(`0:${type}${id}`).toString("base64").replace(/=+$/, "");

  /** Numbers returned by a repository issue or pull request connection, in response order. */
  async function connectionNumbers(connection: "issues" | "pullRequests", orderBy?: string): Promise<number[]> {
    const selection = orderBy ? `first: 10, orderBy: { ${orderBy} }` : "first: 10";
    const response = await graphql(
      app,
      `{ repository(owner: "octocat", name: "hello-world") { ${connection}(${selection}) { nodes { number } } } }`,
    );
    expectNoErrors(response);
    const nodes = (response.body.data as Record<string, any>).repository[connection].nodes as Array<{ number: number }>;
    return nodes.map((node) => node.number);
  }

  it("keeps the earlier mutation result when a later root mutation fails", async () => {
    const gh = getGitHubStore(store);
    const repositoryId = nodeIdOf("Repository", gh.repos.findOneBy("full_name", "octocat/hello-world")!.id);
    const mutation = `
      mutation TwoMutations($ok: CreateIssueInput!, $bad: CreateIssueInput!) {
        first: createIssue(input: $ok) { issue { number title } }
        second: createIssue(input: $bad) { issue { number } }
      }
    `;

    const forward = await graphql(
      app,
      mutation,
      {
        ok: { repositoryId, title: "Applied first" },
        bad: { repositoryId: nodeIdOf("Repository", 999999), title: "Fails second" },
      },
      { operationName: "TwoMutations" },
    );
    const forwardData = forward.body.data as Record<string, any>;
    expect(forwardData.first.issue.title).toBe("Applied first");
    expect(forwardData.second).toBeNull();
    expect(forward.body.errors).toHaveLength(1);
    expect(forward.body.errors![0]!.type).toBe("NOT_FOUND");
    expect(forward.body.errors![0]!.path).toEqual(["second"]);

    // Root mutation fields run in document order, so a failure in the first field still lets the second one apply.
    const failingFirst = await graphql(
      app,
      `
        mutation FailingFirst($bad: CreateIssueInput!, $ok: CreateIssueInput!) {
          first: createIssue(input: $bad) {
            issue {
              number
            }
          }
          second: createIssue(input: $ok) {
            issue {
              number
              title
            }
          }
        }
      `,
      {
        bad: { repositoryId: nodeIdOf("Repository", 999999), title: "Fails first" },
        ok: { repositoryId, title: "Applied second" },
      },
      { operationName: "FailingFirst" },
    );
    const failingFirstData = failingFirst.body.data as Record<string, any>;
    expect(failingFirstData.first).toBeNull();
    expect(failingFirstData.second.issue.title).toBe("Applied second");
    expect(failingFirst.body.errors).toHaveLength(1);
    expect(failingFirst.body.errors![0]!.path).toEqual(["first"]);

    const listed = await rest(app, "/repos/octocat/hello-world/issues");
    const issues = (await listed.json()) as Array<{ title: string }>;
    expect(issues.map((issue) => issue.title).sort()).toEqual(["Applied first", "Applied second"]);
  });

  it("resolves commits and objects when foreign repositories store a sha first", async () => {
    const gh = getGitHubStore(store);
    const hello = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const project = gh.repos.findOneBy("full_name", "acme/project")!;
    const seededSha = await branchHead(app, "octocat", "hello-world", "main");
    const templateCommit = gh.commits.findOneByFields({ repo_id: hello.id, sha: seededSha })!;
    const headTree = gh.trees.findOneByFields({ repo_id: hello.id, sha: templateCommit.tree_sha })!;
    const blob = findOrCreateBlob(gh, hello.id, Buffer.from("shared object\n", "utf8"));

    const withoutRowMetadata = <T extends { id: number; created_at: string; updated_at: string }>(row: T) => {
      const { id: _id, created_at: _createdAt, updated_at: _updatedAt, ...rest } = row;
      return rest;
    };
    const commitTemplate = withoutRowMetadata(templateCommit);
    const treeTemplate = withoutRowMetadata(headTree);
    const blobTemplate = withoutRowMetadata(blob);

    // Other repositories can store the same commit shas before this repository stores its own rows, so the sha-index
    // prefix for a parent commit must never be scanned or charged by this repository's lookup.
    const parentSha = "a".repeat(40);
    const headSha = "b".repeat(40);
    for (let index = 0; index < 5001; index += 1) {
      gh.commits.insert({ ...commitTemplate, repo_id: project.id, sha: parentSha, parent_shas: [] });
      gh.trees.insert({ ...treeTemplate, repo_id: project.id });
      gh.blobs.insert({ ...blobTemplate, repo_id: project.id });
    }
    gh.commits.insert({ ...commitTemplate, sha: parentSha, parent_shas: [] });
    gh.commits.insert({ ...commitTemplate, sha: headSha, parent_shas: [parentSha] });
    gh.refs.update(gh.refs.findBy("repo_id", hello.id).find((ref) => ref.ref === "refs/heads/main")!.id, {
      sha: headSha,
    });
    gh.branches.update(gh.branches.findBy("repo_id", hello.id).find((branch) => branch.name === "main")!.id, {
      sha: headSha,
    });

    const commitResponse = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            object(expression: "${headSha}") {
              ... on Commit {
                oid
                tree {
                  oid
                }
                parents(first: 5) {
                  totalCount
                  nodes {
                    oid
                  }
                }
              }
            }
          }
        }
      `,
    );
    expectNoErrors(commitResponse);
    const resolvedCommit = (commitResponse.body.data as Record<string, any>).repository.object;
    expect(resolvedCommit.oid).toBe(headSha);
    expect(resolvedCommit.tree.oid).toBe(templateCommit.tree_sha);
    expect(resolvedCommit.parents.totalCount).toBe(1);
    expect(resolvedCommit.parents.nodes[0].oid).toBe(parentSha);

    const blobResponse = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            object(expression: "${blob.sha}") {
              ... on Blob {
                oid
              }
            }
          }
        }
      `,
    );
    expectNoErrors(blobResponse);
    expect((blobResponse.body.data as Record<string, any>).repository.object.oid).toBe(blob.sha);
  });

  it("preserves an existing executable mode when createCommitOnBranch updates the file", async () => {
    const gh = getGitHubStore(store);
    const hello = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const owner = gh.users.findOneBy("login", "octocat")!;
    const blob = findOrCreateBlob(gh, hello.id, Buffer.from("#!/bin/sh\necho old\n", "utf8"));
    const tree = findOrCreateTree(gh, hello.id, [
      { path: "run.sh", mode: "100755", type: "blob", sha: blob.sha, size: blob.size },
    ]);
    const now = new Date().toISOString();
    const seeded = findOrCreateCommit(gh, hello.id, {
      message: "Add executable",
      author_name: "The Octocat",
      author_email: "octocat@example.com",
      author_date: now,
      committer_name: "GitHub",
      committer_email: "noreply@github.com",
      committer_date: now,
      tree_sha: tree.sha,
      parent_shas: [],
      user_id: owner.id,
    });
    gh.refs.update(gh.refs.findBy("repo_id", hello.id).find((ref) => ref.ref === "refs/heads/main")!.id, {
      sha: seeded.sha,
    });
    gh.branches.update(gh.branches.findBy("repo_id", hello.id).find((branch) => branch.name === "main")!.id, {
      sha: seeded.sha,
    });

    const response = await graphql(
      app,
      `
        mutation UpdateExecutable($input: CreateCommitOnBranchInput!) {
          createCommitOnBranch(input: $input) {
            commit {
              oid
            }
          }
        }
      `,
      {
        input: {
          branch: { repositoryNameWithOwner: "octocat/hello-world", branchName: "main" },
          expectedHeadOid: seeded.sha,
          message: { headline: "Update executable" },
          fileChanges: {
            additions: [
              { path: "run.sh", contents: Buffer.from("#!/bin/sh\necho new\n", "utf8").toString("base64") },
              { path: "plain.txt", contents: Buffer.from("plain\n", "utf8").toString("base64") },
            ],
          },
        },
      },
      { operationName: "UpdateExecutable" },
    );
    expectNoErrors(response);
    const head = (response.body.data as Record<string, any>).createCommitOnBranch.commit.oid as string;
    const headCommit = gh.commits.findOneByFields({ repo_id: hello.id, sha: head })!;
    const headTree = gh.trees.findOneByFields({ repo_id: hello.id, sha: headCommit.tree_sha })!;
    const modes = new Map(headTree.tree.map((entry) => [entry.path, entry.mode]));
    expect(modes.get("run.sh")).toBe("100755");
    expect(modes.get("plain.txt")).toBe("100644");
  });

  it("rejects a deletion for a path that is missing from the base tree", async () => {
    const gh = getGitHubStore(store);
    const hello = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const head = await branchHead(app, "octocat", "hello-world", "main");
    const commitsBefore = gh.commits.findBy("repo_id", hello.id).length;

    const response = await graphql(
      app,
      `
        mutation DeleteMissing($input: CreateCommitOnBranchInput!) {
          createCommitOnBranch(input: $input) {
            commit {
              oid
            }
          }
        }
      `,
      {
        input: {
          branch: { repositoryNameWithOwner: "octocat/hello-world", branchName: "main" },
          expectedHeadOid: head,
          message: { headline: "Delete missing" },
          fileChanges: { deletions: [{ path: "missing.txt" }] },
        },
      },
      { operationName: "DeleteMissing" },
    );

    expect(response.body.data).toEqual({ createCommitOnBranch: null });
    expect(response.body.errors).toHaveLength(1);
    expect(response.body.errors![0]!.message).toContain("does not exist in the tree at expectedHeadOid");
    expect(gh.commits.findBy("repo_id", hello.id)).toHaveLength(commitsBefore);
    expect(await branchHead(app, "octocat", "hello-world", "main")).toBe(head);
  });

  it("orders issues and pull requests by orderBy.field and orderBy.direction", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2024-01-01T00:00:00.000Z"));
      const firstIssue = await createIssueRest(app, "Older creation");
      vi.setSystemTime(new Date("2024-01-02T00:00:00.000Z"));
      const secondIssue = await createIssueRest(app, "Newer creation");
      // A comment bumps the second issue's own updated_at.
      await rest(app, `/repos/octocat/hello-world/issues/${secondIssue.number}/comments`, {
        method: "POST",
        body: JSON.stringify({ body: "One comment" }),
      });
      // Editing the first issue makes it the most recently updated one, so UPDATED_AT order differs from CREATED_AT.
      vi.setSystemTime(new Date("2024-01-04T00:00:00.000Z"));
      const edited = await rest(app, `/repos/octocat/hello-world/issues/${firstIssue.number}`, {
        method: "PATCH",
        body: JSON.stringify({ title: "Older creation, edited" }),
      });
      expect(edited.status).toBe(200);

      expect(await connectionNumbers("issues", "field: CREATED_AT, direction: ASC")).toEqual([
        firstIssue.number,
        secondIssue.number,
      ]);
      expect(await connectionNumbers("issues", "field: UPDATED_AT, direction: ASC")).toEqual([
        secondIssue.number,
        firstIssue.number,
      ]);
      expect(await connectionNumbers("issues", "field: UPDATED_AT, direction: DESC")).toEqual([
        firstIssue.number,
        secondIssue.number,
      ]);
      expect(await connectionNumbers("issues", "field: COMMENTS, direction: ASC")).toEqual([
        firstIssue.number,
        secondIssue.number,
      ]);

      vi.setSystemTime(new Date("2024-02-01T00:00:00.000Z"));
      const firstPull = await createPullRequestFrom(app, "octocat", "hello-world", "order-one");
      vi.setSystemTime(new Date("2024-02-02T00:00:00.000Z"));
      const secondPull = await createPullRequestFrom(app, "octocat", "hello-world", "order-two");
      vi.setSystemTime(new Date("2024-02-04T00:00:00.000Z"));
      const editedPull = await rest(app, `/repos/octocat/hello-world/pulls/${firstPull.number}`, {
        method: "PATCH",
        body: JSON.stringify({ title: "order-one edited" }),
      });
      expect(editedPull.status).toBe(200);

      expect(await connectionNumbers("pullRequests", "field: CREATED_AT, direction: ASC")).toEqual([
        firstPull.number,
        secondPull.number,
      ]);
      expect(await connectionNumbers("pullRequests", "field: UPDATED_AT, direction: ASC")).toEqual([
        secondPull.number,
        firstPull.number,
      ]);
      expect(await connectionNumbers("pullRequests", "field: UPDATED_AT, direction: DESC")).toEqual([
        firstPull.number,
        secondPull.number,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sorts repository labels by name ascending by default and honors orderBy", async () => {
    const gh = getGitHubStore(store);
    const create = async (name: string) => {
      const response = await rest(app, "/repos/octocat/hello-world/labels", {
        method: "POST",
        body: JSON.stringify({ name, color: "ededed" }),
      });
      expect(response.status).toBe(201);
      return (await response.json()) as { id: number; name: string };
    };
    const zebra = await create("zebra");
    const apple = await create("apple");
    const mango = await create("Mango");
    gh.labels.update(zebra.id, { created_at: "2024-01-01T00:00:00.000Z" });
    gh.labels.update(apple.id, { created_at: "2024-01-02T00:00:00.000Z" });
    gh.labels.update(mango.id, { created_at: "2024-01-03T00:00:00.000Z" });

    const labelNames = async (orderBy?: string): Promise<string[]> => {
      const selection = orderBy ? `first: 10, orderBy: { ${orderBy} }` : "first: 10";
      const response = await graphql(
        app,
        `{ repository(owner: "octocat", name: "hello-world") { labels(${selection}) { nodes { name } } } }`,
      );
      expectNoErrors(response);
      const nodes = (response.body.data as Record<string, any>).repository.labels.nodes as Array<{ name: string }>;
      return nodes.map((node) => node.name);
    };

    expect(await labelNames()).toEqual(["apple", "Mango", "zebra"]);
    expect(await labelNames("field: NAME, direction: ASC")).toEqual(["apple", "Mango", "zebra"]);
    expect(await labelNames("field: NAME, direction: DESC")).toEqual(["zebra", "Mango", "apple"]);
    expect(await labelNames("field: CREATED_AT, direction: ASC")).toEqual(["zebra", "apple", "Mango"]);
    expect(await labelNames("field: CREATED_AT, direction: DESC")).toEqual(["Mango", "apple", "zebra"]);
  });
});

describe("GraphQL executor non-null propagation", () => {
  function run(query: string, schema: Schema): Promise<GraphQLResult> {
    return execute({
      schema,
      document: parseDocument(query),
      ctx: { variables: {}, actor: null } as unknown as ExecutionContext,
    });
  }

  /** Runs a query while keeping the execution context, so a test can inspect the response bytes it charged. */
  async function runTracked(query: string, schema: Schema): Promise<{ ctx: ExecutionContext; result: GraphQLResult }> {
    const ctx = { variables: {}, actor: null } as unknown as ExecutionContext;
    const result = await execute({ schema, document: parseDocument(query), ctx });
    return { ctx, result };
  }

  it("coerces a directive condition once per document node, not once per result object", async () => {
    const runWith = async (count: number): Promise<number> => {
      const items = Array.from({ length: count }, (_, index) => ({ __typename: "Item", id: `${index + 1}` }));
      const schema: Schema = {
        query: { items: { type: "[Item!]!", resolve: () => items } },
        mutation: {},
        types: { Item: { kind: "object", fields: { id: { type: "String!" } } } },
      };

      const ctx = { variables: { show: true }, actor: null } as unknown as ExecutionContext;
      const result = await execute({
        schema,
        document: parseDocument("query Included($show: Boolean!) { items { id @include(if: $show) } }"),
        ctx,
      });

      expect(result.errors).toEqual([]);
      expect((result.data as Record<string, any>).items).toHaveLength(count);
      return ctx.inputWork ?? 0;
    };

    // The selection set runs once per item. Its directive resolves once, so the input work it costs is the same for a
    // short list and a long one, and it is charged at all.
    const few = await runWith(2);
    const many = await runWith(300);
    expect(few).toBeGreaterThan(0);
    expect(many).toBe(few);
  });

  it("keeps input work flat as the number of parent objects grows", async () => {
    const ids = Array.from({ length: 40 }, (_, index) => `${index + 1}`);
    const argList = `ids: [${ids.map((id) => `"${id}"`).join(", ")}]`;

    const runWith = async (count: number): Promise<number> => {
      const items = Array.from({ length: count }, (_, index) => ({ __typename: "Item", id: `${index + 1}` }));
      const schema: Schema = {
        query: { items: { type: "[Item!]!", resolve: () => items } },
        mutation: {},
        types: {
          Item: {
            kind: "object",
            fields: {
              id: { type: "String!" },
              entries: {
                type: "[Entry!]!",
                args: { ids: { type: "[String!]!" } },
                resolve: (_parent, args) => (args.ids as string[]).map((id) => ({ __typename: "Entry", value: id })),
              },
            },
          },
          Entry: { kind: "object", fields: { value: { type: "String!" } } },
        },
      };

      const ctx = { variables: {}, actor: null } as unknown as ExecutionContext;
      const result = await execute({
        schema,
        // Two selections share the response key `entries`, so they are merged into one field before it runs.
        document: parseDocument(
          `{ items { id entries(${argList}) @include(if: true) { value } entries(${argList}) @include(if: true) { value } } }`,
        ),
        ctx,
      });

      expect(result.errors).toEqual([]);
      expect((result.data as Record<string, any>).items).toHaveLength(count);
      return ctx.inputWork ?? 0;
    };

    // The merged field and its directives are evaluated once for the request, however many parent objects carry them.
    const few = await runWith(2);
    const many = await runWith(100);
    expect(few).toBeGreaterThan(0);
    expect(many).toBe(few);
  });

  it("expands a fragment once per collection however many times it is spread", async () => {
    const subfields = ["b", "c", "d", "e", "f", "g", "h", "i", "j", "k"];
    const schema: Schema = {
      query: { items: { type: "[Item!]!", resolve: () => [{ __typename: "Item" }] } },
      mutation: {},
      types: {
        Item: { kind: "object", fields: { a: { type: "A", resolve: () => ({ __typename: "A" }) } } },
        A: {
          kind: "object",
          fields: Object.fromEntries(subfields.map((name) => [name, { type: "String", resolve: () => name }])),
        },
      },
    };

    const spreads = Array.from({ length: 4000 }, () => "...F").join(" ");
    const document = parseDocument(`{ items { ${spreads} } } fragment F on Item { a { ${subfields.join(" ")} } }`);

    const ctx = { variables: {}, actor: null } as unknown as ExecutionContext;
    const started = performance.now();
    const result = await execute({ schema, document, ctx });
    const elapsed = performance.now() - started;

    expect(result.errors).toEqual([]);
    const [item] = (result.data as Record<string, any>).items as Array<Record<string, any>>;
    expect(Object.keys(item!.a as Record<string, unknown>)).toEqual(subfields);
    // The fragment is expanded once per collection, so the merged selection set does not grow with the spread count.
    expect(elapsed).toBeLessThan(300);
  });

  it("charges every member of a JSON input object to the input budget", async () => {
    const schema: Schema = {
      query: {
        echo: { type: "String", args: { input: { type: "EchoInput!" } }, resolve: () => "ok" },
      },
      mutation: {},
      types: {},
    };

    const input = { a: 1, b: 2, c: { d: 3, e: 4 }, f: [5, 6, 7] };
    const ctx = { variables: { input }, actor: null } as unknown as ExecutionContext;
    const result = await execute({
      schema,
      document: parseDocument("query Echo($input: EchoInput!) { echo(input: $input) }"),
      ctx,
    });

    expect(result.errors).toEqual([]);
    // Two units for the non-null wrapper and its inner type, then one for each of the seven members reached.
    expect(ctx.inputWork ?? 0).toBeGreaterThanOrEqual(9);
  });

  it("nulls the response when a non-null root field resolves to undefined", async () => {
    const schema: Schema = {
      query: { alias: { type: "String!", resolve: () => undefined } },
      mutation: {},
      types: {},
    };

    const result = await run("{ alias }", schema);

    expect(result.data).toBeNull();
    expect(result.errors).toEqual([
      { message: 'Cannot return null for non-nullable field "alias".', type: "INTERNAL", path: ["alias"] },
    ]);
  });

  it("nulls a list that holds a null non-null element and reports the element path", async () => {
    const schema: Schema = {
      query: {
        alias: { type: "[String!]", resolve: () => ["ok", null] },
        sibling: { type: "String", resolve: () => "kept" },
      },
      mutation: {},
      types: {},
    };

    const result = await run("{ alias sibling }", schema);

    expect(result.data).toEqual({ alias: null, sibling: "kept" });
    expect(result.errors).toEqual([
      { message: 'Cannot return null for non-nullable field "alias.1".', type: "INTERNAL", path: ["alias", 1] },
    ]);
  });

  it("charges a replacement null and its field error against the response size budget", async () => {
    const schema: Schema = {
      query: {
        alias: {
          type: "String",
          resolve: () => {
            throw new Error("boom");
          },
        },
      },
      mutation: {},
      types: {},
    };

    const { ctx, result } = await runTracked("{ alias }", schema);

    expect(result.data).toEqual({ alias: null });
    expect(result.errors).toEqual([{ message: "boom", type: "INTERNAL", path: ["alias"] }]);
    // The budget mirrors the serialized response, so the null that replaced the failed field and the error payload
    // that explains it are both charged.
    expect(ctx.responseBytes).toBe(Buffer.byteLength(JSON.stringify(result), "utf8"));
  });

  it("stops at the response size budget and answers with one bounded error when many fields fail", async () => {
    const failingFields: Record<string, FieldDefinition> = {};
    for (let index = 0; index < 200; index += 1) {
      failingFields[`f${index}`] = {
        type: "String",
        resolve: () => {
          throw new Error("boom");
        },
      };
    }
    const schema: Schema = {
      query: {
        alias: {
          type: "[Thing]",
          resolve: () => Array.from({ length: 500 }, () => ({ __typename: "Thing" })),
        },
      },
      mutation: {},
      types: { Thing: { kind: "object", fields: failingFields } },
    };
    const selection = Object.keys(failingFields).join(" ");

    const { ctx, result } = await runTracked(`{ alias { ${selection} } }`, schema);

    expect(result.data).toBeNull();
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.type).toBe("MAX_RESPONSE_SIZE_EXCEEDED");
    expect(ctx.responseBytes).toBeGreaterThan(MAX_RESPONSE_BYTES);
    // The accumulated field errors are replaced by the single budget error, so the response stays far below the cap.
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThan(1024);
  });
});

describe("POST /graphql review regressions", () => {
  let app: Hono;
  let store: Store;
  let tokenMap: TokenMap;

  beforeEach(() => {
    const created = createTestApp();
    app = created.app;
    store = created.store;
    tokenMap = created.tokenMap;
  });

  it("restores a snapshot written before pull_requests indexed head_repo_id", async () => {
    await createPullRequest(app);
    const snapshot = store.snapshot();
    const pulls = snapshot.collections["github.pull_requests"]!;
    // A snapshot from before the index was added lists only the older index fields.
    pulls.indexFields = pulls.indexFields.filter((field) => field !== "head_repo_id");

    const restored = new Store();
    expect(() => restored.restore(snapshot)).not.toThrow();
    const gh = getGitHubStore(restored);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    expect(gh.pullRequests.findBy("head_repo_id", repo.id)).toHaveLength(1);

    // Restoring the older snapshot into a store whose schema already registered the index also works.
    const live = new Store();
    getGitHubStore(live);
    expect(() => live.restore(snapshot)).not.toThrow();
    expect(getGitHubStore(live).pullRequests.findBy("head_repo_id", repo.id)).toHaveLength(1);
  });

  it("answers an empty string for User.email when the user has no email", async () => {
    const response = await graphql(
      app,
      `
        {
          user(login: "outsider") {
            login
            email
          }
          viewer {
            email
          }
        }
      `,
    );
    expectNoErrors(response);
    const data = response.body.data as Record<string, any>;
    expect(data.user).toEqual({ login: "outsider", email: "" });
    expect(data.viewer.email).toBe("octocat@example.com");
  });

  it("resolves installation bot rows as User where the schema declares User", async () => {
    const gh = getGitHubStore(store);
    const owner = gh.users.findOneBy("login", "octocat")!;
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    tokenMap.set("bot-token", {
      login: "octocat[bot]",
      id: 990,
      scopes: [],
      installation: {
        installationId: 91,
        appId: 591,
        accountId: owner.id,
        accountType: "User" as const,
        permissions: { metadata: "read", contents: "read" },
        repositoryIds: [repo.id],
        repositorySelection: "all" as const,
      },
    });

    const viewer = await graphql(
      app,
      `
        {
          viewer {
            __typename
            login
            name
            email
            bio
          }
        }
      `,
      undefined,
      {
        token: "bot-token",
      },
    );
    expectNoErrors(viewer);
    const bot = (viewer.body.data as Record<string, any>).viewer;
    expect(bot.__typename).toBe("User");
    expect(typeof bot.email).toBe("string");

    const byLogin = await graphql(
      app,
      `
        query ($login: String!) {
          user(login: $login) {
            __typename
            login
            name
          }
        }
      `,
      {
        login: bot.login,
      },
    );
    expectNoErrors(byLogin);
    expect((byLogin.body.data as Record<string, any>).user).toMatchObject({ __typename: "User", login: bot.login });
  });

  it("accepts GitHub's CommittableBranch fields and rejects others", async () => {
    const head = await branchHead(app, "octocat", "hello-world", "main");
    const commit = (branch: Record<string, unknown>) =>
      graphql(
        app,
        `
          mutation ($input: CreateCommitOnBranchInput!) {
            createCommitOnBranch(input: $input) {
              commit {
                oid
              }
              ref {
                name
              }
            }
          }
        `,
        {
          input: {
            branch,
            expectedHeadOid: head,
            message: { headline: "Branch input" },
            fileChanges: { additions: [{ path: "branch.txt", contents: Buffer.from("x\n").toString("base64") }] },
          },
        },
      );

    const repoBody = (await (await rest(app, "/repos/octocat/hello-world")).json()) as { node_id: string };
    const unknown = await commit({ repositoryId: repoBody.node_id, branchName: "main" });
    expect(unknown.body.data).toEqual({ createCommitOnBranch: null });
    expect(unknown.body.errors?.[0]?.type).toBe("INVALID_ARGUMENT");
    expect(unknown.body.errors?.[0]?.message).toBe(
      "InputObject 'CommittableBranch' doesn't accept argument 'repositoryId'.",
    );

    const refId = await branchRefId(app, "octocat", "hello-world", "main");
    const mismatch = await commit({ id: refId, branchName: "other" });
    expect(mismatch.body.errors?.[0]?.type).toBe("INVALID_ARGUMENT");
    expect(await branchHead(app, "octocat", "hello-world", "main")).toBe(head);

    const byId = await commit({ id: refId });
    expectNoErrors(byId);
    expect((byId.body.data as Record<string, any>).createCommitOnBranch.ref.name).toBe("main");
    expect(await branchHead(app, "octocat", "hello-world", "main")).not.toBe(head);
  });

  it("coerces a single variable value to a list and rejects variables of the wrong type", async () => {
    const repoQuery = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            id
          }
        }
      `,
    );
    const repoId = (repoQuery.body.data as Record<string, any>).repository.id as string;

    const single = await graphql(
      app,
      `
        query ($ids: [ID!]!) {
          nodes(ids: $ids) {
            id
          }
        }
      `,
      { ids: repoId },
    );
    expectNoErrors(single);
    expect((single.body.data as Record<string, any>).nodes).toEqual([{ id: repoId }]);

    const literal = await graphql(app, `{ nodes(ids: "${repoId}") { id } }`);
    expectNoErrors(literal);
    expect((literal.body.data as Record<string, any>).nodes).toEqual([{ id: repoId }]);

    const wrongInt = await graphql(
      app,
      `
        query ($first: Int) {
          repository(owner: "octocat", name: "hello-world") {
            issues(first: $first) {
              totalCount
            }
          }
        }
      `,
      { first: "ten" },
    );
    expect(wrongInt.body.data).toBeNull();
    expect(wrongInt.body.errors?.[0]?.message).toBe(
      'Variable "$first" got invalid value "ten"; Int cannot represent non-integer value: "ten"',
    );

    const nullForNonNull = await graphql(
      app,
      `
        query ($ids: [ID!]!) {
          nodes(ids: $ids) {
            id
          }
        }
      `,
      { ids: [null] },
    );
    expect(nullForNonNull.body.data).toBeNull();
    expect(nullForNonNull.body.errors?.[0]?.message).toContain('Variable "$ids" got invalid value [null]');

    const tooLarge = await graphql(
      app,
      `
        query ($first: Int) {
          repository(owner: "octocat", name: "hello-world") {
            issues(first: $first) {
              totalCount
            }
          }
        }
      `,
      { first: 2 ** 40 },
    );
    expect(tooLarge.body.errors?.[0]?.message).toContain("Int cannot represent non 32-bit signed integer value");

    const numericId = await graphql(
      app,
      `
        query ($id: ID!) {
          node(id: $id) {
            id
          }
        }
      `,
      { id: 12 },
    );
    expectNoErrors(numericId);
    expect((numericId.body.data as Record<string, any>).node).toBeNull();
  });

  it("rejects selections that share a response key but cannot be merged", async () => {
    const differentFields = await graphql(
      app,
      `
        {
          viewer {
            x: login
            x: name
          }
        }
      `,
    );
    expect(differentFields.body.data).toBeNull();
    expect(differentFields.body.errors?.[0]?.message).toBe(
      'Fields "x" conflict because "login" and "name" are different fields. Use different aliases on the fields to fetch both if this was intentional.',
    );

    await createIssueRest(app, "One");
    await createIssueRest(app, "Two");
    const differentArgs = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            a: issue(number: 1) {
              title
            }
            a: issue(number: 2) {
              title
            }
          }
        }
      `,
    );
    expect(differentArgs.body.data).toBeNull();
    expect(differentArgs.body.errors?.[0]?.message).toContain("they have differing arguments");

    const nested = await graphql(
      app,
      `
        {
          viewer {
            login
          }
          ...V
        }
        fragment V on Query {
          viewer {
            login: name
          }
        }
      `,
    );
    expect(nested.body.data).toBeNull();
    expect(nested.body.errors?.[0]?.message).toContain('Fields "login" conflict');

    const conflictingTypes = await graphql(
      app,
      `
        query ($id: ID!) {
          node(id: $id) {
            ... on Issue {
              n: title
            }
            ... on PullRequest {
              n: number
            }
          }
        }
      `,
      { id: "x" },
    );
    expect(conflictingTypes.body.data).toBeNull();
    expect(conflictingTypes.body.errors?.[0]?.message).toContain("they return conflicting types");

    // Fields that repeat the same field and arguments still merge, and exclusive object types may differ.
    const merged = await graphql(
      app,
      `
        query ($id: ID!) {
          viewer {
            login
          }
          viewer {
            name
          }
          node(id: $id) {
            ... on Issue {
              t: title
            }
            ... on PullRequest {
              t: title
            }
          }
        }
      `,
      { id: "x" },
    );
    expectNoErrors(merged);
    expect((merged.body.data as Record<string, any>).viewer).toEqual({ login: "octocat", name: "The Octocat" });
  });

  it("checks unaliased __typename against other fields that share its response key", async () => {
    const aliasedOverTypename = await graphql(
      app,
      `
        {
          viewer {
            __typename
            __typename: login
          }
        }
      `,
    );
    expect(aliasedOverTypename.body.data).toBeNull();
    expect(aliasedOverTypename.body.errors?.[0]?.message).toBe(
      'Fields "__typename" conflict because "__typename" and "login" are different fields. Use different aliases on the fields to fetch both if this was intentional.',
    );

    const repeated = await graphql(
      app,
      `
        {
          viewer {
            __typename
            __typename
            login
          }
        }
      `,
    );
    expectNoErrors(repeated);
    expect((repeated.body.data as Record<string, any>).viewer).toEqual({ __typename: "User", login: "octocat" });
  });

  it("decides field exclusivity for each pair when merged sub-selections come from different parent types", async () => {
    // The two Issue.repository selections can apply to the same object, so their "n" fields must still conflict even
    // though the PullRequest.repository selection that shares the key is exclusive with both.
    const pairwise = await graphql(
      app,
      `
        query ($id: ID!) {
          node(id: $id) {
            ... on Issue {
              repository {
                n: name
              }
            }
            ... on Issue {
              repository {
                n: nameWithOwner
              }
            }
            ... on PullRequest {
              repository {
                n: name
              }
            }
          }
        }
      `,
      { id: "x" },
    );
    expect(pairwise.body.data).toBeNull();
    expect(pairwise.body.errors?.[0]?.message).toBe(
      'Fields "n" conflict because "name" and "nameWithOwner" are different fields. Use different aliases on the fields to fetch both if this was intentional.',
    );

    // Selections reached only through exclusive object types may still pick different fields for one key.
    const exclusive = await graphql(
      app,
      `
        query ($id: ID!) {
          node(id: $id) {
            ... on Issue {
              repository {
                n: name
              }
            }
            ... on PullRequest {
              repository {
                n: nameWithOwner
              }
            }
          }
        }
      `,
      { id: "x" },
    );
    expectNoErrors(exclusive);
  });

  it("counts argument nodes against the field conflict comparison budget", async () => {
    // Arguments are sized by the request body alone, so the overlapping fields check charges every member and value
    // it walks. Two fields sharing a response key with identical large arguments stop the check once the budget is
    // spent, so the conflicting pair further down is never reached. Without the charge, the check walks both argument
    // trees in full and still reports that conflict.
    const members = (count: number) => Array.from({ length: count }, (_, index) => `f${index}: ${index}`).join(", ");
    const document = (count: number) => `
      mutation {
        m: createCommitOnBranch(input: { ${members(count)} }) {
          clientMutationId
        }
        m: createCommitOnBranch(input: { ${members(count)} }) {
          clientMutationId
        }
        z: createIssue(input: { repositoryId: "x", title: "t" }) {
          clientMutationId
        }
        z: addComment(input: { subjectId: "x", body: "b" }) {
          clientMutationId
        }
      }
    `;

    const conflicts = (response: GraphQLResponse) =>
      (response.body.errors ?? []).filter((error) => error.message.includes("conflict")).length;

    const small = await graphql(app, document(2));
    expect(conflicts(small)).toBe(1);

    // The rule can only pass a document it has fully checked, so a document that spends the comparison budget is
    // refused instead of running with the conflict it never reached.
    const large = await graphql(app, document(21_000));
    expect(large.body.data).toBeNull();
    expect(large.body.errors).toHaveLength(1);
    expect(large.body.errors?.[0]?.message).toBe(
      `Query spends more than ${MAX_FIELD_CONFLICT_COMPARISONS} comparisons checking overlapping fields, which exceeds the maximum allowed amount.`,
    );
    // Validation ran before any resolver: the issue the mutation would have created is not there.
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    expect(gh.issues.findBy("repo_id", repo.id).some((issue) => issue.title === "t")).toBe(false);
  });

  it("returns addComment's subject and a commentEdge cursor at the comment's position", async () => {
    const issue = await createIssueRest(app, "Cursor issue");
    const issueQuery = await graphql(
      app,
      `{ repository(owner: "octocat", name: "hello-world") { issue(number: ${issue.number}) { id } } }`,
    );
    const issueId = (issueQuery.body.data as Record<string, any>).repository.issue.id as string;

    const addComment = (body: string) =>
      graphql(
        app,
        `
          mutation ($input: AddCommentInput!) {
            addComment(input: $input) {
              subject {
                __typename
                id
                ... on Issue {
                  number
                }
              }
              commentEdge {
                cursor
                node {
                  body
                }
              }
            }
          }
        `,
        { input: { subjectId: issueId, body } },
      );

    const first = await addComment("first");
    const second = await addComment("second");
    expectNoErrors(first);
    expectNoErrors(second);
    const firstPayload = (first.body.data as Record<string, any>).addComment;
    const secondPayload = (second.body.data as Record<string, any>).addComment;
    expect(firstPayload.subject).toEqual({ __typename: "Issue", id: issueId, number: issue.number });
    expect(firstPayload.commentEdge.cursor).not.toBe(secondPayload.commentEdge.cursor);

    const page = (after: string) =>
      graphql(
        app,
        `query($after: String) { repository(owner: "octocat", name: "hello-world") { issue(number: ${issue.number}) { comments(first: 10, after: $after) { nodes { body } edges { cursor } } } } }`,
        { after },
      );
    const afterFirst = await page(firstPayload.commentEdge.cursor);
    const afterFirstComments = (afterFirst.body.data as Record<string, any>).repository.issue.comments;
    expect(afterFirstComments.nodes).toEqual([{ body: "second" }]);
    expect(afterFirstComments.edges[0].cursor).toBe(secondPayload.commentEdge.cursor);

    const afterSecond = await page(secondPayload.commentEdge.cursor);
    expect((afterSecond.body.data as Record<string, any>).repository.issue.comments.nodes).toEqual([]);

    const pr = await createPullRequest(app);
    const prQuery = await graphql(
      app,
      `{ repository(owner: "octocat", name: "hello-world") { pullRequest(number: ${pr.number}) { id } } }`,
    );
    const prId = (prQuery.body.data as Record<string, any>).repository.pullRequest.id as string;
    const prComment = await graphql(
      app,
      `
        mutation ($input: AddCommentInput!) {
          addComment(input: $input) {
            subject {
              __typename
              id
            }
            commentEdge {
              cursor
            }
          }
        }
      `,
      { input: { subjectId: prId, body: "on the pull request" } },
    );
    expectNoErrors(prComment);
    expect((prComment.body.data as Record<string, any>).addComment.subject).toEqual({
      __typename: "PullRequest",
      id: prId,
    });
  });

  it("returns addComment's cursor in a repository with more comments than the resolver work budget", async () => {
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const owner = gh.users.findOneBy("login", "octocat")!;
    const busy = await createIssueRest(app, "Busy issue");
    const target = await createIssueRest(app, "Quiet issue");
    // Comments elsewhere in the repository are more than one request may charge, so a charged scan would fail here.
    for (let index = 0; index <= MAX_RESOLVER_WORK; index += 1) {
      gh.comments.insert({
        node_id: "",
        repo_id: repo.id,
        issue_number: busy.number,
        pull_number: null,
        commit_sha: null,
        body: `bulk ${index}`,
        user_id: owner.id,
        in_reply_to_id: null,
        path: null,
        position: null,
        line: null,
        side: null,
        subject_type: null,
        comment_type: "issue",
        review_id: null,
      } as Parameters<typeof gh.comments.insert>[0]);
    }
    const before = gh.comments.findBy("repo_id", repo.id).length;
    const targetQuery = await graphql(
      app,
      `{ repository(owner: "octocat", name: "hello-world") { issue(number: ${target.number}) { id } } }`,
    );
    const targetId = (targetQuery.body.data as Record<string, any>).repository.issue.id as string;

    const commented = await graphql(
      app,
      `
        mutation ($input: AddCommentInput!) {
          addComment(input: $input) {
            commentEdge {
              cursor
              node {
                body
              }
            }
          }
        }
      `,
      { input: { subjectId: targetId, body: "after the bulk" } },
    );
    expectNoErrors(commented);
    const edge = (commented.body.data as Record<string, any>).addComment.commentEdge;
    expect(edge.node.body).toBe("after the bulk");
    expect(gh.comments.findBy("repo_id", repo.id)).toHaveLength(before + 1);
    expect(gh.issues.findOneBy("node_id", targetId)?.comments).toBe(1);

    // Listing scans and charges the same rows, so the bulk comments are removed before the cursor is compared.
    for (const comment of gh.comments.findBy("issue_number", busy.number)) gh.comments.delete(comment.id);
    const listed = await graphql(
      app,
      `{ repository(owner: "octocat", name: "hello-world") { issue(number: ${target.number}) { comments(first: 5) { nodes { body } edges { cursor } } } } }`,
    );
    expectNoErrors(listed);
    const comments = (listed.body.data as Record<string, any>).repository.issue.comments;
    expect(comments.nodes).toEqual([{ body: "after the bulk" }]);
    expect(comments.edges[0].cursor).toBe(edge.cursor);
  });

  it("bounds the conversation scan addComment pays for", async () => {
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const owner = gh.users.findOneBy("login", "octocat")!;
    const busy = await createIssueRest(app, "Busy conversation");
    for (let index = 0; index <= MAX_RESOLVER_WORK; index += 1) {
      gh.comments.insert({
        node_id: "",
        repo_id: repo.id,
        issue_number: busy.number,
        pull_number: null,
        commit_sha: null,
        body: `bulk ${index}`,
        user_id: owner.id,
        in_reply_to_id: null,
        path: null,
        position: null,
        line: null,
        side: null,
        subject_type: null,
        comment_type: "issue",
        review_id: null,
      } as Parameters<typeof gh.comments.insert>[0]);
    }

    const query = await graphql(
      app,
      `{ repository(owner: "octocat", name: "hello-world") { issue(number: ${busy.number}) { id } } }`,
    );
    const issueId = (query.body.data as Record<string, any>).repository.issue.id as string;
    const existing = gh.comments.findBy("issue_number", busy.number).length;

    // Counting the conversation is charged row by row, so a conversation larger than one request may spend stops the
    // mutation before it persists anything.
    const response = await graphql(
      app,
      `
        mutation ($input: AddCommentInput!) {
          addComment(input: $input) {
            commentEdge {
              node {
                id
              }
            }
          }
        }
      `,
      { input: { subjectId: issueId, body: "too late" } },
    );

    expect(response.body.data).toBeNull();
    expect(response.body.errors?.[0]?.type).toBe("MAX_RESOLVER_WORK_EXCEEDED");
    expect(gh.comments.findBy("issue_number", busy.number)).toHaveLength(existing);
  });

  it("resolves GitActor.user for a bot commit email with User fields", async () => {
    const gh = getGitHubStore(store);
    const repo = gh.repos.findOneBy("full_name", "octocat/hello-world")!;
    const template = { ...gh.users.findOneBy("login", "octocat")! } as Record<string, unknown>;
    delete template.id;
    delete template.created_at;
    delete template.updated_at;
    delete template.node_id;
    const bot = gh.users.insert({
      ...template,
      login: "actor[bot]",
      name: "Actor Bot",
      email: "actor-bot@example.com",
      node_id: "",
      type: "Bot",
    } as never);
    gh.users.update(bot.id, { node_id: nodeIdOf("Bot", bot.id) });
    const at = new Date(0).toISOString();
    const commit = gh.commits.insert({
      repo_id: repo.id,
      sha: "bot-actor-commit",
      node_id: "",
      message: "Bot actor",
      author_name: "Actor Bot",
      author_email: "actor-bot@example.com",
      author_date: at,
      committer_name: "Actor Bot",
      committer_email: "actor-bot@example.com",
      committer_date: at,
      tree_sha: "bot-actor-tree",
      parent_shas: [],
      user_id: null,
    });

    const response = await graphql(
      app,
      `
        query ($id: ID!) {
          node(id: $id) {
            ... on Commit {
              author {
                email
                user {
                  __typename
                  login
                  name
                }
              }
            }
          }
        }
      `,
      { id: nodeIdOf("Commit", commit.id) },
    );
    expectNoErrors(response);
    expect((response.body.data as Record<string, any>).node.author).toEqual({
      email: "actor-bot@example.com",
      user: { __typename: "User", login: "actor[bot]", name: "Actor Bot" },
    });
  });

  it("resolves Ref.target of an annotated tag ref to its Tag object", async () => {
    const head = await branchHead(app, "octocat", "hello-world", "main");
    const tagResponse = await rest(app, "/repos/octocat/hello-world/git/tags", {
      method: "POST",
      body: JSON.stringify({
        tag: "ann",
        message: "Annotated release",
        object: head,
        type: "commit",
        tagger: { name: "Tagger", email: "tagger@example.com", date: "2026-01-01T00:00:00Z" },
      }),
    });
    expect(tagResponse.status).toBe(201);
    const tagSha = ((await tagResponse.json()) as { sha: string }).sha;
    const refResponse = await rest(app, "/repos/octocat/hello-world/git/refs", {
      method: "POST",
      body: JSON.stringify({ ref: "refs/tags/ann", sha: tagSha }),
    });
    expect(refResponse.status).toBe(201);

    const response = await graphql(
      app,
      `
        {
          repository(owner: "octocat", name: "hello-world") {
            ref(qualifiedName: "refs/tags/ann") {
              target {
                __typename
                oid
                ... on Tag {
                  id
                  name
                  message
                  tagger {
                    name
                    email
                  }
                  target {
                    __typename
                    oid
                  }
                }
              }
            }
            branch: ref(qualifiedName: "refs/heads/main") {
              target {
                __typename
                oid
              }
            }
          }
        }
      `,
    );
    expectNoErrors(response);
    const repository = (response.body.data as Record<string, any>).repository;
    expect(repository.ref.target).toMatchObject({
      __typename: "Tag",
      oid: tagSha,
      name: "ann",
      message: "Annotated release",
      tagger: { name: "Tagger", email: "tagger@example.com" },
      target: { __typename: "Commit", oid: head },
    });
    expect(repository.branch.target).toEqual({ __typename: "Commit", oid: head });

    const node = await graphql(
      app,
      `
        query ($id: ID!) {
          node(id: $id) {
            __typename
            ... on Tag {
              name
            }
          }
        }
      `,
      {
        id: repository.ref.target.id,
      },
    );
    expectNoErrors(node);
    expect((node.body.data as Record<string, any>).node).toEqual({ __typename: "Tag", name: "ann" });
  });

  it("orders releases by NAME or CREATED_AT and rejects unknown order fields", async () => {
    for (const [tag, name] of [
      ["v1", "beta"],
      ["v2", "alpha"],
      ["v3", "gamma"],
    ]) {
      const res = await rest(app, "/repos/octocat/hello-world/releases", {
        method: "POST",
        body: JSON.stringify({ tag_name: tag, name }),
      });
      expect(res.status).toBe(201);
    }
    const releases = (orderBy: string) =>
      graphql(
        app,
        `{ repository(owner: "octocat", name: "hello-world") { releases(first: 10, orderBy: ${orderBy}) { nodes { name } } } }`,
      );
    const names = (response: GraphQLResponse) =>
      ((response.body.data as Record<string, any>).repository.releases.nodes as Array<{ name: string }>).map(
        (node) => node.name,
      );

    const byNameAsc = await releases("{ field: NAME, direction: ASC }");
    expectNoErrors(byNameAsc);
    expect(names(byNameAsc)).toEqual(["alpha", "beta", "gamma"]);

    const byNameDesc = await releases("{ field: NAME, direction: DESC }");
    expect(names(byNameDesc)).toEqual(["gamma", "beta", "alpha"]);

    const byCreatedAsc = await releases("{ field: CREATED_AT, direction: ASC }");
    expect(names(byCreatedAsc)).toEqual(["beta", "alpha", "gamma"]);

    const unknown = await releases("{ field: TAG_NAME, direction: ASC }");
    expect(unknown.body.errors?.[0]?.type).toBe("INVALID_ARGUMENT");
    expect(unknown.body.errors?.[0]?.message).toBe('Argument "orderBy.field" must be one of CREATED_AT, NAME.');
  });

  it("answers an oversized body with HTTP 413 and a GraphQL errors entry", async () => {
    const response = await graphql(app, `{ viewer { login } } # ${"x".repeat(1024 * 1024)}`);
    expect(response.status).toBe(413);
    expect(response.body.message).toBe("Request body is too large");
    expect(response.body.data).toBeNull();
    expect(response.body.errors).toEqual([{ message: "Request body is too large", type: "UNKNOWN" }]);
  });
});
