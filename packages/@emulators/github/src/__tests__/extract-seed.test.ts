import { describe, expect, it } from "vitest";
import {
  Hono,
  Store,
  WebhookDispatcher,
  authMiddleware,
  createApiErrorHandler,
  createErrorHandler,
  type RecordedExchange,
  type TokenMap,
} from "@emulators/core";
import { githubPlugin, seedFromConfig, type GitHubSeedConfig } from "../index.js";

const base = "http://localhost:4000";

function exchange(path: string, responseBody: unknown, responseStatus = 200): RecordedExchange {
  return {
    method: "GET",
    path,
    requestHeaders: {},
    responseStatus,
    responseHeaders: {},
    responseBody,
    truncated: false,
  };
}

function extract(recordings: RecordedExchange[]): GitHubSeedConfig {
  return githubPlugin.extractSeed!(recordings) as GitHubSeedConfig;
}

function createTestApp(seed: GitHubSeedConfig): Hono {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map();
  tokenMap.set("test-token", { login: "octocat", id: 1, scopes: ["repo", "user", "admin:org"] });

  const app = new Hono();
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use("*", authMiddleware(tokenMap));
  githubPlugin.register(app as any, store, webhooks, base, tokenMap);
  githubPlugin.seed?.(store, base);
  seedFromConfig(store, base, seed);
  return app;
}

function auth(): Record<string, string> {
  return { Authorization: "Bearer test-token" };
}

describe("githubPlugin.extractSeed", () => {
  it("extracts users, orgs, and repos from recorded responses", () => {
    const seed = extract([
      exchange("/user", {
        login: "octocat",
        id: 1,
        type: "User",
        name: "The Octocat",
        email: "octocat@github.com",
        bio: "I am the Octocat",
        company: "GitHub",
        location: "San Francisco",
        blog: "https://github.blog",
        twitter_username: "octocat",
        site_admin: false,
      }),
      exchange("/users/monacat", { login: "monacat", id: 2, type: "User", name: "Mona Cat" }),
      exchange("/orgs/acme?per_page=100", {
        login: "acme",
        id: 3,
        type: "Organization",
        name: "Acme",
        description: "Acme Corp",
        email: "info@acme.example",
      }),
      exchange("/user/orgs", [{ login: "globex", type: "Organization", description: "Globex" }]),
      exchange("/repos/acme/widgets", {
        full_name: "acme/widgets",
        name: "widgets",
        private: false,
        description: "Widgets for everyone",
        language: "TypeScript",
        topics: ["widgets", "tools"],
        default_branch: "develop",
        owner: { login: "acme", type: "Organization" },
      }),
      exchange("/user/repos", [
        {
          full_name: "octocat/hello-world",
          private: false,
          description: "This your first repo!",
          language: "Ruby",
          owner: { login: "octocat", type: "User" },
        },
        { full_name: "globex/tools", private: true, owner: { login: "globex", type: "Organization" } },
      ]),
    ]);

    expect(seed).toEqual({
      users: [
        {
          login: "octocat",
          name: "The Octocat",
          email: "octocat@github.com",
          bio: "I am the Octocat",
          company: "GitHub",
          location: "San Francisco",
          blog: "https://github.blog",
          twitter_username: "octocat",
          site_admin: false,
        },
        { login: "monacat", name: "Mona Cat" },
      ],
      orgs: [
        { login: "acme", name: "Acme", description: "Acme Corp", email: "info@acme.example" },
        { login: "globex", description: "Globex", members: [{ login: "octocat" }] },
      ],
      repos: [
        {
          owner: "acme",
          name: "widgets",
          description: "Widgets for everyone",
          language: "TypeScript",
          default_branch: "develop",
          private: false,
          topics: ["widgets", "tools"],
        },
        {
          owner: "octocat",
          name: "hello-world",
          description: "This your first repo!",
          language: "Ruby",
          private: false,
        },
        { owner: "globex", name: "tools", private: true },
      ],
    });
  });

  it("adds a repo owner that no other recorded response mentioned", () => {
    const seed = extract([
      exchange("/repos/acme/widgets", { full_name: "acme/widgets", owner: { login: "acme", type: "Organization" } }),
      exchange("/user/repos", [{ full_name: "solo/project", owner: { login: "solo" } }]),
    ]);

    expect(seed.orgs).toEqual([{ login: "acme" }]);
    expect(seed.users).toEqual([{ login: "solo" }]);
    expect(seed.repos).toEqual([
      { owner: "acme", name: "widgets" },
      { owner: "solo", name: "project" },
    ]);
  });

  it("skips a truncated response even when a body was captured", () => {
    const seed = extract([
      { ...exchange("/user", { login: "octocat", name: "The Octocat" }), truncated: true },
      {
        ...exchange("/user/repos", [{ full_name: "octocat/hello-world", owner: { login: "octocat" } }]),
        truncated: true,
      },
    ]);

    expect(seed).toEqual({});
  });

  it("skips a repo whose full_name is not exactly owner/name", () => {
    const seed = extract([
      exchange("/user/repos", [
        { full_name: "acme/widgets/extra", owner: { login: "acme", type: "Organization" } },
        { full_name: "solo/project", owner: { login: "solo" } },
      ]),
    ]);

    expect(seed).toEqual({
      users: [{ login: "solo" }],
      repos: [{ owner: "solo", name: "project" }],
    });
  });

  it("uses the recorded owner casing so seedFromConfig finds the owner", async () => {
    const org = exchange("/orgs/Acme", { login: "Acme", type: "Organization" });
    const repo = exchange("/repos/acme/widgets", {
      full_name: "acme/widgets",
      owner: { login: "acme", type: "Organization" },
    });

    const seed = extract([org, repo]);
    expect(seed).toEqual({ orgs: [{ login: "Acme" }], repos: [{ owner: "Acme", name: "widgets" }] });
    expect(extract([repo, org])).toEqual(seed);

    const app = createTestApp(seed);
    const response = await app.request(`${base}/repos/Acme/widgets`, { headers: auth() });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ full_name: "Acme/widgets", owner: { login: "Acme" } });
  });

  it("keeps the authenticated user's org memberships so /user/orgs replays them", async () => {
    const user = exchange("/user", { login: "octocat", id: 1, type: "User" });
    const memberships = exchange("/user/orgs", [
      { login: "acme", id: 3, type: "Organization" },
      { login: "globex", id: 4, type: "Organization" },
    ]);

    for (const recordings of [
      [user, memberships],
      [memberships, user],
    ]) {
      const seed = extract(recordings);
      expect(seed.orgs).toEqual([
        { login: "acme", members: [{ login: "octocat" }] },
        { login: "globex", members: [{ login: "octocat" }] },
      ]);

      const app = createTestApp(seed);
      const response = await app.request(`${base}/user/orgs`, { headers: auth() });
      expect(response.status).toBe(200);
      expect(((await response.json()) as Array<{ login: string }>).map((org) => org.login)).toEqual(["acme", "globex"]);
    }
  });

  it("does not fabricate /user/orgs memberships when multiple authenticated users were recorded", () => {
    const seed = extract([
      exchange("/user", { login: "alice", name: "Alice" }),
      exchange("/user", { login: "bob", name: "Bob" }),
      exchange("/user/orgs", [{ login: "acme", id: 3, type: "Organization" }]),
    ]);

    expect(seed.orgs).toEqual([{ login: "acme" }]);
  });

  it("merges repeats and skips failed, empty, and non-object bodies", () => {
    const seed = extract([
      exchange("/user", { login: "octocat", name: "The Octocat" }),
      exchange("/users/octocat", { login: "octocat", bio: "I am the Octocat" }),
      exchange("/repos/octocat/hello-world", {
        full_name: "octocat/hello-world",
        owner: { login: "octocat", type: "User" },
      }),
      exchange("/repos/octocat/hello-world", { full_name: "octocat/hello-world", description: "first" }),
      exchange("/user", null),
      exchange("/user", "not json"),
      exchange("/user", 42),
      exchange("/repos/octocat/hello-world", { full_name: "octocat/hello-world" }, 500),
      { ...exchange("/repos/octocat/hello-world", undefined), truncated: true },
      exchange("/user/repos", [null, "text", 7, {}]),
      exchange("/orgs/acme", { message: "Not Found" }, 404),
    ]);

    expect(seed).toEqual({
      users: [{ login: "octocat", name: "The Octocat", bio: "I am the Octocat" }],
      repos: [{ owner: "octocat", name: "hello-world", description: "first" }],
    });
  });

  it("returns an empty seed when nothing was recorded", () => {
    expect(extract([])).toEqual({});
    expect(extract([exchange("/repos/acme/widgets", { message: "Not Found" }, 404)])).toEqual({});
  });

  it("seeds the extracted repos so GitHub serves them", async () => {
    const seed = extract([
      exchange("/repos/acme/widgets", {
        full_name: "acme/widgets",
        description: "Widgets for everyone",
        language: "TypeScript",
        default_branch: "develop",
        private: false,
        owner: { login: "acme", type: "Organization" },
      }),
      exchange("/user/repos", [
        {
          full_name: "octocat/hello-world",
          description: "This your first repo!",
          language: "Ruby",
          private: false,
          owner: { login: "octocat", type: "User" },
        },
      ]),
    ]);
    const app = createTestApp(seed);

    const orgRepo = await app.request(`${base}/repos/acme/widgets`, { headers: auth() });
    expect(orgRepo.status).toBe(200);
    expect(await orgRepo.json()).toMatchObject({
      full_name: "acme/widgets",
      description: "Widgets for everyone",
      language: "TypeScript",
      default_branch: "develop",
      private: false,
      owner: { login: "acme", type: "Organization" },
    });

    const userRepo = await app.request(`${base}/repos/octocat/hello-world`, { headers: auth() });
    expect(userRepo.status).toBe(200);
    expect(await userRepo.json()).toMatchObject({ full_name: "octocat/hello-world", owner: { login: "octocat" } });

    expect((await app.request(`${base}/orgs/acme`, { headers: auth() })).status).toBe(200);
    expect((await app.request(`${base}/users/octocat`, { headers: auth() })).status).toBe(200);
  });
});
