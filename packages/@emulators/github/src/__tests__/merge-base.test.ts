import { describe, expect, it } from "vitest";
import { Store } from "@emulators/core";
import { getGitHubStore } from "../store.js";
import { findMergeBase, findOrCreateCommit } from "../git-helpers.js";

const repoId = 1;
const date = "2024-01-01T00:00:00Z";

function createCommit(store: Store, message: string, parentShas: string[]): string {
  const gh = getGitHubStore(store);
  return findOrCreateCommit(gh, repoId, {
    message,
    author_name: "Octocat",
    author_email: "octocat@localhost",
    author_date: date,
    committer_name: "Octocat",
    committer_email: "octocat@localhost",
    committer_date: date,
    tree_sha: `tree-${message}`,
    parent_shas: parentShas,
    user_id: null,
  }).sha;
}

describe("findMergeBase", () => {
  it("ignores a common ancestor that another common ancestor already dominates", () => {
    const store = new Store();

    // A -- B -- Y1 -- Y2 -- Y3
    // |                      \
    // +-------------------- E (base tip: Y3 merged with A)
    //
    // B -- H (head tip)
    //
    // A is an ancestor of B, so B is the merge base. A only looks closer
    // because the base tip reaches it directly.
    const a = createCommit(store, "A", []);
    const b = createCommit(store, "B", [a]);
    const y1 = createCommit(store, "Y1", [b]);
    const y2 = createCommit(store, "Y2", [y1]);
    const y3 = createCommit(store, "Y3", [y2]);
    const baseTip = createCommit(store, "E", [y3, a]);
    const headTip = createCommit(store, "H", [b]);

    const mergeBase = findMergeBase(getGitHubStore(store), repoId, baseTip, headTip);
    expect(mergeBase?.sha).toBe(b);
  });

  it("still finds the branch point in a one-sided history", () => {
    const store = new Store();
    const a = createCommit(store, "root", []);
    const b = createCommit(store, "base", [a]);
    const c = createCommit(store, "head", [a]);

    expect(findMergeBase(getGitHubStore(store), repoId, b, c)?.sha).toBe(a);
  });
});
