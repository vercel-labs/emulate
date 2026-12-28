import type { WebhookDispatcher } from "@emulators/core";
import type { GitHubAppInstallation } from "./entities.js";
import type { GitHubStore } from "./store.js";

/**
 * Who receives a repository's webhooks: the hooks registered with the dispatcher, and the installations of GitHub
 * Apps that have a webhook URL and subscribe to the event.
 */

export function findInstallationsForRepo(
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

/** Whether dispatching this event would reach anyone, so a costly payload can be skipped when nobody listens. */
export function hasWebhookListeners(
  gh: GitHubStore,
  webhooks: WebhookDispatcher,
  event: string,
  ownerLogin: string,
  repoName: string,
): boolean {
  const subscribed = webhooks
    .getSubscriptions(ownerLogin, repoName)
    .some((sub) => sub.active && (sub.events.includes("*") || sub.events.includes(event)));
  if (subscribed) return true;
  return findInstallationsForRepo(gh, ownerLogin, repoName, event).some(
    (installation) => gh.apps.all().find((app) => app.app_id === installation.app_id)?.webhook_url,
  );
}
