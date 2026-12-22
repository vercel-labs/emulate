import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "@emulators/core";
import { Store } from "@emulators/core";
import { WebhookDispatcher } from "@emulators/core";
import { authMiddleware, createApiErrorHandler, createErrorHandler, type TokenMap } from "@emulators/core";
import { githubPlugin, seedFromConfig } from "../index.js";
import { getGitHubStore } from "../store.js";

const base = "http://localhost:4000";

function createTestApp(options: { strictScopes?: boolean } = {}) {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map([
    ["repro_token", { login: "octocat", id: 1, scopes: ["repo", "admin:org"] }],
    ["member-token", { login: "member", id: 2, scopes: ["repo"] }],
    ["outsider-token", { login: "outsider", id: 3, scopes: ["repo"] }],
    ["puller-token", { login: "puller", id: 4, scopes: ["repo"] }],
    ["triager-token", { login: "triager", id: 5, scopes: ["repo"] }],
    ["writer-token", { login: "writer", id: 6, scopes: ["repo"] }],
    ["adminuser-token", { login: "adminuser", id: 7, scopes: ["repo"] }],
  ]);

  const app = new Hono();
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use("*", authMiddleware(tokenMap));
  app.use("*", async (c, next) => {
    if (c.req.header("Authorization") === "Bearer test-app-jwt") {
      c.set("authApp", { appId: 9, slug: "vars-app", name: "Vars App" });
    }
    await next();
  });
  githubPlugin.register(app as any, store, webhooks, base, tokenMap);
  githubPlugin.seed?.(store, base);
  seedFromConfig(store, base, {
    strict_scopes: options.strictScopes ?? false,
    users: [
      { login: "octocat" },
      { login: "member" },
      { login: "outsider" },
      { login: "puller" },
      { login: "triager" },
      { login: "writer" },
      { login: "adminuser" },
    ],
    orgs: [{ login: "my-org", members: [{ login: "octocat", role: "admin" }, { login: "member" }] }],
    repos: [
      { owner: "octocat", name: "hello-world" },
      { owner: "my-org", name: "org-repo" },
      { owner: "my-org", name: "public-repo" },
      { owner: "my-org", name: "private-repo", private: true },
    ],
    apps: [
      {
        app_id: 9,
        slug: "vars-app",
        name: "Vars App",
        private_key: "test-key",
        permissions: {
          actions_variables: "write",
          organization_actions_variables: "write",
        },
        installations: [
          {
            installation_id: 42,
            account: "octocat",
            repository_selection: "all",
            permissions: { actions_variables: "read", contents: "read" },
          },
          {
            installation_id: 43,
            account: "my-org",
            repository_selection: "all",
            permissions: {
              actions_variables: "write",
              organization_actions_variables: "write",
            },
          },
        ],
      },
    ],
  });

  return { app, tokenMap, store };
}

function authHeaders(token = "repro_token"): Record<string, string> {
  return { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" };
}

function jsonHeaders(token = "repro_token"): Record<string, string> {
  return { ...authHeaders(token), "Content-Type": "application/json" };
}

async function issueInstallationToken(app: Hono, installationId: number, requestBody?: Record<string, unknown>) {
  const response = await app.request(`${base}/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    headers: jsonHeaders("test-app-jwt"),
    ...(requestBody ? { body: JSON.stringify(requestBody) } : {}),
  });
  const body = (await response.json()) as { token: string };
  return { response, token: body.token };
}

describe("GitHub Actions variables", () => {
  let app: Hono;

  beforeEach(() => {
    app = createTestApp().app;
  });

  it("creates, lists, gets, updates, and deletes repository variables in plain text", async () => {
    const missing = await app.request(`${base}/repos/octocat/hello-world/actions/variables/MY_VAR`, {
      headers: authHeaders(),
    });
    expect(missing.status).toBe(404);

    const created = await app.request(`${base}/repos/octocat/hello-world/actions/variables`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ name: "MY_VAR", value: "one" }),
    });
    expect(created.status).toBe(201);
    expect(await created.text()).toBe("");

    const duplicate = await app.request(`${base}/repos/octocat/hello-world/actions/variables`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ name: "MY_VAR", value: "again" }),
    });
    expect(duplicate.status).toBe(409);

    const listed = await app.request(`${base}/repos/octocat/hello-world/actions/variables`, {
      headers: authHeaders(),
    });
    expect(listed.status).toBe(200);
    const listBody = (await listed.json()) as {
      total_count: number;
      variables: Array<{ name: string; value: string; created_at: string; updated_at: string }>;
    };
    expect(listBody.total_count).toBe(1);
    expect(listBody.variables[0]).toMatchObject({ name: "MY_VAR", value: "one" });
    expect(listBody.variables[0]?.created_at).toEqual(expect.any(String));
    expect(listBody.variables[0]?.updated_at).toEqual(expect.any(String));

    const got = await app.request(`${base}/repos/octocat/hello-world/actions/variables/MY_VAR`, {
      headers: authHeaders(),
    });
    expect(got.status).toBe(200);
    expect(await got.json()).toMatchObject({ name: "MY_VAR", value: "one" });

    const missingPatch = await app.request(`${base}/repos/octocat/hello-world/actions/variables/ABSENT`, {
      method: "PATCH",
      headers: jsonHeaders(),
      body: JSON.stringify({ value: "nope" }),
    });
    expect(missingPatch.status).toBe(404);

    const patched = await app.request(`${base}/repos/octocat/hello-world/actions/variables/MY_VAR`, {
      method: "PATCH",
      headers: jsonHeaders(),
      body: JSON.stringify({ name: "RENAMED", value: "two" }),
    });
    expect(patched.status).toBe(204);

    const renamed = await app.request(`${base}/repos/octocat/hello-world/actions/variables/RENAMED`, {
      headers: authHeaders(),
    });
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toMatchObject({ name: "RENAMED", value: "two" });

    const deleted = await app.request(`${base}/repos/octocat/hello-world/actions/variables/RENAMED`, {
      method: "DELETE",
      headers: authHeaders(),
    });
    expect(deleted.status).toBe(204);
    expect(
      (await app.request(`${base}/repos/octocat/hello-world/actions/variables/RENAMED`, { headers: authHeaders() }))
        .status,
    ).toBe(404);
  });

  it("paginates repository variables with per_page capped at 30", async () => {
    for (let i = 0; i < 3; i++) {
      const created = await app.request(`${base}/repos/octocat/hello-world/actions/variables`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ name: `VAR_${i}`, value: String(i) }),
      });
      expect(created.status).toBe(201);
    }

    const page = await app.request(`${base}/repos/octocat/hello-world/actions/variables?per_page=2&page=2`, {
      headers: authHeaders(),
    });
    expect(page.status).toBe(200);
    const body = (await page.json()) as { total_count: number; variables: Array<{ name: string }> };
    expect(body.total_count).toBe(3);
    expect(body.variables).toHaveLength(1);
    expect(page.headers.get("Link")).toContain('rel="prev"');

    const capped = await app.request(`${base}/repos/octocat/hello-world/actions/variables?per_page=100`, {
      headers: authHeaders(),
    });
    expect(capped.headers.get("Link")).toBeNull();
    expect(((await capped.json()) as { variables: unknown[] }).variables).toHaveLength(3);
  });

  it("serves organization variables, visibility, and repository selection", async () => {
    const orgList = await app.request(`${base}/orgs/my-org/actions/variables`, { headers: authHeaders() });
    expect(orgList.status).toBe(200);
    expect(await orgList.json()).toEqual({ total_count: 0, variables: [] });

    const repo = await app.request(`${base}/repos/my-org/org-repo`, { headers: authHeaders() });
    const publicRepo = await app.request(`${base}/repos/my-org/public-repo`, { headers: authHeaders() });
    const privateRepo = await app.request(`${base}/repos/my-org/private-repo`, { headers: authHeaders() });
    const repoId = ((await repo.json()) as { id: number }).id;
    const publicRepoId = ((await publicRepo.json()) as { id: number }).id;
    const privateRepoId = ((await privateRepo.json()) as { id: number }).id;

    const created = await app.request(`${base}/orgs/my-org/actions/variables`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        name: "ALLOWLIST",
        value: "one",
        visibility: "selected",
        selected_repository_ids: [repoId],
      }),
    });
    expect(created.status).toBe(201);

    const got = await app.request(`${base}/orgs/my-org/actions/variables/ALLOWLIST`, { headers: authHeaders() });
    expect(got.status).toBe(200);
    const gotBody = (await got.json()) as {
      name: string;
      value: string;
      visibility: string;
      selected_repositories_url: string;
    };
    expect(gotBody).toMatchObject({ name: "ALLOWLIST", value: "one", visibility: "selected" });
    expect(gotBody.selected_repositories_url).toBe(`${base}/orgs/my-org/actions/variables/ALLOWLIST/repositories`);

    const shared = await app.request(`${base}/repos/my-org/org-repo/actions/organization-variables`, {
      headers: authHeaders(),
    });
    expect(shared.status).toBe(200);
    expect(await shared.json()).toMatchObject({
      total_count: 1,
      variables: [{ name: "ALLOWLIST", value: "one" }],
    });
    expect(
      (await app.request(`${base}/repos/my-org/public-repo/actions/organization-variables`, { headers: authHeaders() }))
        .status,
    ).toBe(200);
    const publicShared = (await (
      await app.request(`${base}/repos/my-org/public-repo/actions/organization-variables`, { headers: authHeaders() })
    ).json()) as { total_count: number };
    expect(publicShared.total_count).toBe(0);

    const notSelected = await app.request(`${base}/orgs/my-org/actions/variables`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ name: "ALL_VAR", value: "all", visibility: "all" }),
    });
    expect(notSelected.status).toBe(201);
    const conflict = await app.request(`${base}/orgs/my-org/actions/variables/ALL_VAR/repositories`, {
      headers: authHeaders(),
    });
    expect(conflict.status).toBe(409);

    const selected = await app.request(`${base}/orgs/my-org/actions/variables/ALLOWLIST/repositories`, {
      headers: authHeaders(),
    });
    expect(selected.status).toBe(200);
    const selectedBody = (await selected.json()) as { total_count: number; repositories: Array<{ id: number }> };
    expect(selectedBody.total_count).toBe(1);
    expect(selectedBody.repositories.map((item) => item.id)).toEqual([repoId]);

    const replaced = await app.request(`${base}/orgs/my-org/actions/variables/ALLOWLIST/repositories`, {
      method: "PUT",
      headers: jsonHeaders(),
      body: JSON.stringify({ selected_repository_ids: [publicRepoId, privateRepoId] }),
    });
    expect(replaced.status).toBe(204);

    const added = await app.request(`${base}/orgs/my-org/actions/variables/ALLOWLIST/repositories/${repoId}`, {
      method: "PUT",
      headers: authHeaders(),
    });
    expect(added.status).toBe(204);

    const removed = await app.request(`${base}/orgs/my-org/actions/variables/ALLOWLIST/repositories/${publicRepoId}`, {
      method: "DELETE",
      headers: authHeaders(),
    });
    expect(removed.status).toBe(204);

    const privateOnly = await app.request(`${base}/orgs/my-org/actions/variables`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ name: "PRIVATE_VAR", value: "secret-ish", visibility: "private" }),
    });
    expect(privateOnly.status).toBe(201);
    const privateShared = (await (
      await app.request(`${base}/repos/my-org/private-repo/actions/organization-variables`, {
        headers: authHeaders(),
      })
    ).json()) as { variables: Array<{ name: string }> };
    expect(privateShared.variables.map((item) => item.name).sort()).toEqual(
      ["ALLOWLIST", "ALL_VAR", "PRIVATE_VAR"].sort(),
    );
    const publicAfter = (await (
      await app.request(`${base}/repos/my-org/public-repo/actions/organization-variables`, { headers: authHeaders() })
    ).json()) as { variables: Array<{ name: string }> };
    expect(publicAfter.variables.map((item) => item.name)).toEqual(["ALL_VAR"]);

    const userRepo = await app.request(`${base}/repos/octocat/hello-world/actions/organization-variables`, {
      headers: authHeaders(),
    });
    expect(userRepo.status).toBe(404);
  });

  it("requires collaborator access and GitHub App variable permissions", async () => {
    const anon = await app.request(`${base}/repos/octocat/hello-world/actions/variables`);
    expect(anon.status).toBe(401);

    const outsider = await app.request(`${base}/repos/octocat/hello-world/actions/variables`, {
      headers: authHeaders("outsider-token"),
    });
    expect(outsider.status).toBe(403);

    const memberDenied = await app.request(`${base}/orgs/my-org/actions/variables`, {
      headers: authHeaders("member-token"),
    });
    expect(memberDenied.status).toBe(403);

    const hidden = await app.request(`${base}/repos/my-org/private-repo/actions/variables`, {
      headers: authHeaders("outsider-token"),
    });
    expect(hidden.status).toBe(404);

    const reader = await issueInstallationToken(app, 42);
    expect(reader.response.status).toBe(201);
    const readOk = await app.request(`${base}/repos/octocat/hello-world/actions/variables`, {
      headers: authHeaders(reader.token),
    });
    expect(readOk.status).toBe(200);
    const writeDenied = await app.request(`${base}/repos/octocat/hello-world/actions/variables`, {
      method: "POST",
      headers: jsonHeaders(reader.token),
      body: JSON.stringify({ name: "APP_VAR", value: "no" }),
    });
    expect(writeDenied.status).toBe(403);

    const noPerm = await issueInstallationToken(app, 42, { permissions: { contents: "read" } });
    expect(noPerm.response.status).toBe(201);
    const denied = await app.request(`${base}/repos/octocat/hello-world/actions/variables`, {
      headers: authHeaders(noPerm.token),
    });
    expect(denied.status).toBe(403);

    const orgApp = await issueInstallationToken(app, 43);
    expect(orgApp.response.status).toBe(201);
    const orgWrite = await app.request(`${base}/orgs/my-org/actions/variables`, {
      method: "POST",
      headers: jsonHeaders(orgApp.token),
      body: JSON.stringify({ name: "ORG_APP", value: "yes", visibility: "all" }),
    });
    expect(orgWrite.status).toBe(201);

    const orgReadOnly = await issueInstallationToken(app, 43, {
      permissions: { organization_actions_variables: "read" },
    });
    const orgWriteDenied = await app.request(`${base}/orgs/my-org/actions/variables`, {
      method: "POST",
      headers: jsonHeaders(orgReadOnly.token),
      body: JSON.stringify({ name: "ORG_APP_2", value: "no", visibility: "all" }),
    });
    expect(orgWriteDenied.status).toBe(403);
  });

  it("stores variable names in canonical uppercase and matches them case-insensitively", async () => {
    const created = await app.request(`${base}/repos/octocat/hello-world/actions/variables`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ name: "my_var", value: "one" }),
    });
    expect(created.status).toBe(201);

    const canonical = await app.request(`${base}/repos/octocat/hello-world/actions/variables/MY_VAR`, {
      headers: authHeaders(),
    });
    expect(canonical.status).toBe(200);
    expect(await canonical.json()).toMatchObject({ name: "MY_VAR", value: "one" });

    const lowerCaseLookup = await app.request(`${base}/repos/octocat/hello-world/actions/variables/my_var`, {
      headers: authHeaders(),
    });
    expect(lowerCaseLookup.status).toBe(200);
    expect(await lowerCaseLookup.json()).toMatchObject({ name: "MY_VAR", value: "one" });

    const listed = (await (
      await app.request(`${base}/repos/octocat/hello-world/actions/variables`, { headers: authHeaders() })
    ).json()) as { total_count: number; variables: Array<{ name: string }> };
    expect(listed.total_count).toBe(1);
    expect(listed.variables.map((item) => item.name)).toEqual(["MY_VAR"]);

    const duplicate = await app.request(`${base}/repos/octocat/hello-world/actions/variables`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ name: "My_Var", value: "again" }),
    });
    expect(duplicate.status).toBe(409);

    const patched = await app.request(`${base}/repos/octocat/hello-world/actions/variables/my_var`, {
      method: "PATCH",
      headers: jsonHeaders(),
      body: JSON.stringify({ value: "two" }),
    });
    expect(patched.status).toBe(204);
    expect(
      await (
        await app.request(`${base}/repos/octocat/hello-world/actions/variables/MY_VAR`, { headers: authHeaders() })
      ).json(),
    ).toMatchObject({ name: "MY_VAR", value: "two" });

    const renamed = await app.request(`${base}/repos/octocat/hello-world/actions/variables/MY_VAR`, {
      method: "PATCH",
      headers: jsonHeaders(),
      body: JSON.stringify({ name: "renamed_var" }),
    });
    expect(renamed.status).toBe(204);
    expect(
      await (
        await app.request(`${base}/repos/octocat/hello-world/actions/variables/RENAMED_VAR`, {
          headers: authHeaders(),
        })
      ).json(),
    ).toMatchObject({ name: "RENAMED_VAR" });

    const orgCreated = await app.request(`${base}/orgs/my-org/actions/variables`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ name: "org_var", value: "one", visibility: "all" }),
    });
    expect(orgCreated.status).toBe(201);
    const orgGot = await app.request(`${base}/orgs/my-org/actions/variables/ORG_VAR`, { headers: authHeaders() });
    expect(orgGot.status).toBe(200);
    expect(await orgGot.json()).toMatchObject({ name: "ORG_VAR", value: "one" });
    const orgDuplicate = await app.request(`${base}/orgs/my-org/actions/variables`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ name: "Org_Var", value: "again", visibility: "all" }),
    });
    expect(orgDuplicate.status).toBe(409);
  });

  for (const strictScopes of [false, true]) {
    it(`keeps read-only collaborators out of repository Actions variables and secrets (strict_scopes: ${strictScopes})`, async () => {
      const { app: strictApp } = createTestApp({ strictScopes });

      for (const [username, permission] of [
        ["puller", "pull"],
        ["triager", "triage"],
        ["writer", "push"],
        ["adminuser", "admin"],
      ] as const) {
        const added = await strictApp.request(`${base}/repos/octocat/hello-world/collaborators/${username}`, {
          method: "PUT",
          headers: jsonHeaders(),
          body: JSON.stringify({ permission }),
        });
        expect(added.status).toBe(201);
      }

      const seeded = await strictApp.request(`${base}/repos/octocat/hello-world/actions/variables`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ name: "BASE_VAR", value: "one" }),
      });
      expect(seeded.status).toBe(201);

      for (const token of ["puller-token", "triager-token"]) {
        const created = await strictApp.request(`${base}/repos/octocat/hello-world/actions/variables`, {
          method: "POST",
          headers: jsonHeaders(token),
          body: JSON.stringify({ name: "DENIED_VAR", value: "no" }),
        });
        expect(created.status).toBe(403);

        const patched = await strictApp.request(`${base}/repos/octocat/hello-world/actions/variables/BASE_VAR`, {
          method: "PATCH",
          headers: jsonHeaders(token),
          body: JSON.stringify({ value: "no" }),
        });
        expect(patched.status).toBe(403);

        const deleted = await strictApp.request(`${base}/repos/octocat/hello-world/actions/variables/BASE_VAR`, {
          method: "DELETE",
          headers: authHeaders(token),
        });
        expect(deleted.status).toBe(403);

        const secret = await strictApp.request(`${base}/repos/octocat/hello-world/actions/secrets/DENIED_SECRET`, {
          method: "PUT",
          headers: jsonHeaders(token),
          body: JSON.stringify({ encrypted_value: "x", key_id: "k" }),
        });
        expect(secret.status).toBe(403);

        const secretDeleted = await strictApp.request(
          `${base}/repos/octocat/hello-world/actions/secrets/DENIED_SECRET`,
          { method: "DELETE", headers: authHeaders(token) },
        );
        expect(secretDeleted.status).toBe(403);
      }

      const readOnly = await strictApp.request(`${base}/repos/octocat/hello-world/actions/variables/BASE_VAR`, {
        headers: authHeaders("puller-token"),
      });
      expect(readOnly.status).toBe(200);

      for (const token of ["writer-token", "adminuser-token", "repro_token"]) {
        const created = await strictApp.request(`${base}/repos/octocat/hello-world/actions/variables`, {
          method: "POST",
          headers: jsonHeaders(token),
          body: JSON.stringify({ name: "ALLOWED_VAR", value: "yes" }),
        });
        expect(created.status).toBe(201);

        const patched = await strictApp.request(`${base}/repos/octocat/hello-world/actions/variables/ALLOWED_VAR`, {
          method: "PATCH",
          headers: jsonHeaders(token),
          body: JSON.stringify({ value: "still yes" }),
        });
        expect(patched.status).toBe(204);

        const deleted = await strictApp.request(`${base}/repos/octocat/hello-world/actions/variables/ALLOWED_VAR`, {
          method: "DELETE",
          headers: authHeaders(token),
        });
        expect(deleted.status).toBe(204);
      }

      const adminSecret = await strictApp.request(`${base}/repos/octocat/hello-world/actions/secrets/ADMIN_SECRET`, {
        method: "PUT",
        headers: jsonHeaders("adminuser-token"),
        body: JSON.stringify({ encrypted_value: "x", key_id: "k" }),
      });
      expect(adminSecret.status).toBe(201);
      const adminSecretDelete = await strictApp.request(
        `${base}/repos/octocat/hello-world/actions/secrets/ADMIN_SECRET`,
        { method: "DELETE", headers: authHeaders("adminuser-token") },
      );
      expect(adminSecretDelete.status).toBe(204);

      const memberSecret = await strictApp.request(`${base}/repos/my-org/org-repo/actions/secrets/MEMBER_SECRET`, {
        method: "PUT",
        headers: jsonHeaders("member-token"),
        body: JSON.stringify({ encrypted_value: "x", key_id: "k" }),
      });
      expect(memberSecret.status).toBe(403);
    });
  }

  it("drops transferred repositories from organization variable selections and listings", async () => {
    const { app: transferApp, store } = createTestApp();

    const privateRepo = (await (
      await transferApp.request(`${base}/repos/my-org/private-repo`, { headers: authHeaders() })
    ).json()) as { id: number };
    const privateRepoId = privateRepo.id;

    const created = await transferApp.request(`${base}/orgs/my-org/actions/variables`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({
        name: "CANARY",
        value: "one",
        visibility: "selected",
        selected_repository_ids: [privateRepoId],
      }),
    });
    expect(created.status).toBe(201);

    const before = (await (
      await transferApp.request(`${base}/orgs/my-org/actions/variables/CANARY/repositories`, {
        headers: authHeaders(),
      })
    ).json()) as { total_count: number; repositories: Array<{ id: number }> };
    expect(before.repositories.map((repo) => repo.id)).toEqual([privateRepoId]);

    const transferred = await transferApp.request(`${base}/repos/my-org/private-repo/transfer`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ new_owner: "outsider" }),
    });
    expect(transferred.status).toBe(200);
    expect(await transferred.json()).toMatchObject({ full_name: "outsider/private-repo", private: true });

    const after = (await (
      await transferApp.request(`${base}/orgs/my-org/actions/variables/CANARY/repositories`, {
        headers: authHeaders(),
      })
    ).json()) as { total_count: number; repositories: Array<{ id: number }> };
    expect(after.total_count).toBe(0);
    expect(after.repositories).toEqual([]);

    const gh = getGitHubStore(store);
    const variable = gh.variables.findOneBy("name", "CANARY")!;
    gh.variables.update(variable.id, { selected_repository_ids: [privateRepoId] });

    const stale = (await (
      await transferApp.request(`${base}/orgs/my-org/actions/variables/CANARY/repositories`, {
        headers: authHeaders(),
      })
    ).json()) as { total_count: number; repositories: Array<{ id: number }> };
    expect(stale.total_count).toBe(0);
    expect(stale.repositories).toEqual([]);

    const orgVariables = (await (
      await transferApp.request(`${base}/repos/my-org/org-repo/actions/organization-variables`, {
        headers: authHeaders(),
      })
    ).json()) as { total_count: number };
    expect(orgVariables.total_count).toBe(0);
  });
});
