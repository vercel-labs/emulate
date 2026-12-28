import { describe, it, expect } from "vitest";
import { createServer } from "@emulators/core";
import * as browserEntry from "../browser.js";
import { seedFromConfig } from "../plugin.js";

const base = "http://127.0.0.1:4321";

/**
 * The browser entry is what a browser bundle resolves. It serves the REST API and registers no git routes, so the
 * worker it is bundled into never needs the process and filesystem APIs the transport runs on.
 */
describe("browser entry", () => {
  it("serves the REST API without the git transport", async () => {
    const server = createServer(browserEntry.githubPlugin, { baseUrl: base });
    seedFromConfig(server.store, base, { users: [{ login: "octocat" }], repos: [{ owner: "octocat", name: "hello" }] });

    const repo = await server.app.request(`${base}/repos/octocat/hello`);
    expect(repo.status).toBe(200);

    const refs = await server.app.request(`${base}/octocat/hello/info/refs?service=git-upload-pack`);
    expect(refs.status).toBe(404);
  });
});
