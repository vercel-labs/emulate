import type { WebhookDispatcher } from "@emulators/core";
import type { GitHubComment, GitHubIssue, GitHubRepo, GitHubUser } from "./entities.js";
import { formatComment, formatIssue, formatRepo, formatUser } from "./helpers.js";
import { ownerLoginOf } from "./route-helpers.js";
import type { GitHubStore } from "./store.js";

/** Issue state changes the `issues` webhook reports. */
export type IssueWebhookAction = "opened" | "closed" | "reopened";

/**
 * Delivers the `issues` webhook for an issue opening, closing, or reopening. The REST issue routes and the GraphQL
 * mutations share this helper so both APIs publish the same event, action, and payload for the same change.
 */
export function dispatchIssueWebhook(
  webhooks: WebhookDispatcher,
  gh: GitHubStore,
  repo: GitHubRepo,
  issue: GitHubIssue,
  action: IssueWebhookAction,
  actor: GitHubUser,
  baseUrl: string,
): Promise<void> {
  return webhooks.dispatch(
    "issues",
    action,
    {
      action,
      issue: formatIssue(issue, gh, baseUrl),
      repository: formatRepo(repo, gh, baseUrl),
      sender: formatUser(actor, baseUrl),
    },
    ownerLoginOf(gh, repo),
    repo.name,
  );
}

/**
 * Delivers the `issue_comment` created webhook for a comment on an issue or a pull request. The REST issue comment
 * route and the GraphQL `addComment` mutation share this helper so both APIs publish the same payload.
 */
export function dispatchIssueCommentWebhook(
  webhooks: WebhookDispatcher,
  gh: GitHubStore,
  repo: GitHubRepo,
  issue: GitHubIssue,
  comment: GitHubComment,
  actor: GitHubUser,
  baseUrl: string,
): Promise<void> {
  return webhooks.dispatch(
    "issue_comment",
    "created",
    {
      action: "created",
      comment: formatComment(comment, gh, baseUrl),
      issue: formatIssue(issue, gh, baseUrl),
      repository: formatRepo(repo, gh, baseUrl),
      sender: formatUser(actor, baseUrl),
    },
    ownerLoginOf(gh, repo),
    repo.name,
  );
}
