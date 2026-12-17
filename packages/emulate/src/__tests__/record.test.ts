import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createPortProbe, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { parse as parseYaml } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { createProgram } from "../program.js";

const cli = resolve(dirname(fileURLToPath(import.meta.url)), "../../dist/index.js");

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

interface CliRun {
  child: ChildProcess;
  stdout(): string;
  stderr(): string;
  exited: Promise<number | null>;
}

const servers: Array<{ close(): Promise<void> }> = [];
const children: ChildProcess[] = [];
const directories: string[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function upstream(handler: Handler): Promise<number> {
  const server = createServer(handler);
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  servers.push({
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  });
  return (server.address() as AddressInfo).port;
}

async function availablePort(): Promise<number> {
  const server = createPortProbe();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((done, fail) => server.close((error) => (error ? fail(error) : done())));
  return port;
}

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "emulate-record-"));
  directories.push(directory);
  return directory;
}

function spawnCli(args: string[], cwd: string): CliRun {
  const child = spawn(process.execPath, [cli, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let out = "";
  let err = "";
  child.stdout!.on("data", (chunk: Buffer) => {
    out += chunk.toString();
  });
  child.stderr!.on("data", (chunk: Buffer) => {
    err += chunk.toString();
  });
  const exited = once(child, "exit").then(([code]) => code);
  return { child, stdout: () => out, stderr: () => err, exited };
}

async function runCli(args: string[], cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const run = spawnCli(args, cwd);
  const code = await run.exited;
  return { code, stdout: run.stdout(), stderr: run.stderr() };
}

async function waitForReady(run: CliRun, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!run.stdout().includes("press Ctrl+C")) {
    if (run.child.exitCode !== null || run.child.signalCode !== null) {
      throw new Error(`record exited before it was ready: ${run.stderr()}`);
    }
    if (Date.now() > deadline) throw new Error(`record did not start: ${run.stdout()}${run.stderr()}`);
    await new Promise((done) => setTimeout(done, 25));
  }
}

function recordArgs(service: string, upstreamPort: number, port: number, output: string): string[] {
  return [
    "record",
    "--service",
    service,
    "--upstream",
    `http://127.0.0.1:${upstreamPort}`,
    "--port",
    String(port),
    "--output",
    output,
  ];
}

async function rejectsPort(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/user`, { signal: AbortSignal.timeout(500) });
    return false;
  } catch {
    return true;
  }
}

describe("emulate record", () => {
  it("forwards gzip responses and writes a seed config on interrupt", { timeout: 30_000 }, async () => {
    const payload = { login: "octocat", id: 1, name: "Octo Cat", email: "octocat@example.com" };
    const upstreamPort = await upstream((_request, response) => {
      const body = gzipSync(Buffer.from(JSON.stringify(payload)));
      response.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "content-length": String(body.byteLength),
      });
      response.end(body);
    });
    const directory = tempDirectory();
    const output = join(directory, "emulate.config.yaml");
    const port = await availablePort();
    const run = spawnCli(
      [
        "record",
        "--service",
        "github",
        "--upstream",
        `http://127.0.0.1:${upstreamPort}/`,
        "--port",
        String(port),
        "--output",
        output,
      ],
      directory,
    );
    await waitForReady(run);

    const response = await fetch(`http://127.0.0.1:${port}/user`, {
      headers: { authorization: "Bearer request-secret-token" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("content-length")).toBeNull();
    expect(await response.json()).toEqual(payload);

    expect(run.stdout()).toContain(`http://127.0.0.1:${upstreamPort}`);

    run.child.kill("SIGINT");
    expect(await run.exited).toBe(0);

    const written = readFileSync(output, "utf-8");
    expect(parseYaml(written)).toEqual({
      github: { users: [{ login: "octocat", name: "Octo Cat", email: "octocat@example.com" }] },
    });
    expect(written).not.toContain("request-secret-token");
  });

  it("refuses to overwrite the output file without --force", { timeout: 30_000 }, async () => {
    const upstreamPort = await upstream((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ login: "octocat" }));
    });
    const directory = tempDirectory();
    const output = join(directory, "emulate.config.yaml");
    writeFileSync(output, "github:\n  users:\n    - login: existing\n");

    const refused = await runCli(recordArgs("github", upstreamPort, await availablePort(), output), directory);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("already exists");
    expect(refused.stdout).not.toContain("press Ctrl+C");
    expect(readFileSync(output, "utf-8")).toContain("existing");

    const port = await availablePort();
    const run = spawnCli([...recordArgs("github", upstreamPort, port, output), "--force"], directory);
    await waitForReady(run);
    const response = await fetch(`http://127.0.0.1:${port}/user`);
    expect(response.status).toBe(200);
    run.child.kill("SIGINT");
    expect(await run.exited).toBe(0);

    const written = readFileSync(output, "utf-8");
    expect(parseYaml(written)).toEqual({ github: { users: [{ login: "octocat" }] } });
    expect(written).not.toContain("existing");
  });

  it("writes the seed file owner-only on a fresh write and on a --force overwrite", { timeout: 30_000 }, async () => {
    const upstreamPort = await upstream((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ login: "octocat" }));
    });
    const directory = tempDirectory();
    const output = join(directory, "emulate.config.yaml");
    const posix = process.platform !== "win32";

    const freshPort = await availablePort();
    const fresh = spawnCli(recordArgs("github", upstreamPort, freshPort, output), directory);
    await waitForReady(fresh);
    expect((await fetch(`http://127.0.0.1:${freshPort}/user`)).status).toBe(200);
    fresh.child.kill("SIGINT");
    expect(await fresh.exited).toBe(0);
    if (posix) expect(statSync(output).mode & 0o777).toBe(0o600);

    if (posix) chmodSync(output, 0o644);

    const forcedPort = await availablePort();
    const forced = spawnCli([...recordArgs("github", upstreamPort, forcedPort, output), "--force"], directory);
    await waitForReady(forced);
    expect((await fetch(`http://127.0.0.1:${forcedPort}/user`)).status).toBe(200);
    forced.child.kill("SIGINT");
    expect(await forced.exited).toBe(0);
    if (posix) expect(statSync(output).mode & 0o777).toBe(0o600);
    expect(readFileSync(output, "utf-8")).toContain("octocat");
  });

  it.each(["missing", "__proto__", "toString"])(
    "rejects unknown service %s before binding",
    { timeout: 30_000 },
    async (service) => {
      const directory = tempDirectory();
      const output = join(directory, "emulate.config.yaml");
      const port = await availablePort();

      const result = await runCli(recordArgs(service, 1, port, output), directory);

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("Unknown service");
      expect(result.stdout).not.toContain("press Ctrl+C");
      expect(existsSync(output)).toBe(false);
      expect(await rejectsPort(port)).toBe(true);
    },
  );

  it("rejects an invalid upstream before binding", { timeout: 30_000 }, async () => {
    const directory = tempDirectory();
    const output = join(directory, "emulate.config.yaml");
    const port = await availablePort();

    const result = await runCli(
      ["record", "--service", "github", "--upstream", "not a url", "--port", String(port), "--output", output],
      directory,
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("http or https");
    expect(result.stdout).not.toContain("press Ctrl+C");
    expect(existsSync(output)).toBe(false);
    expect(await rejectsPort(port)).toBe(true);
  });

  it.each(["127.0.0.1", "0.0.0.0"])(
    "rejects credentialed upstream URLs on %s before binding",
    { timeout: 30_000 },
    async (host) => {
      const directory = tempDirectory();
      const output = join(directory, "emulate.config.yaml");
      const port = await availablePort();

      const result = await runCli(
        [
          "record",
          "--service",
          "github",
          "--upstream",
          "http://deploy:upstream-secret@127.0.0.1:1/",
          "--port",
          String(port),
          "--host",
          host,
          "--output",
          output,
        ],
        directory,
      );

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("embedded credentials");
      expect(result.stderr).not.toContain("upstream-secret");
      expect(result.stdout).not.toContain("press Ctrl+C");
      expect(existsSync(output)).toBe(false);
      expect(await rejectsPort(port)).toBe(true);
    },
  );

  it("blocks cross-site browser requests before forwarding upstream", { timeout: 30_000 }, async () => {
    let upstreamHits = 0;
    const upstreamPort = await upstream((_req, res) => {
      upstreamHits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const directory = tempDirectory();
    const output = join(directory, "emulate.config.yaml");
    const port = await availablePort();

    const run = spawnCli(recordArgs("github", upstreamPort, port, output), directory);
    await waitForReady(run);
    const crossSite = await fetch(`http://127.0.0.1:${port}/user`, {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site", origin: "https://evil.example" },
    });
    expect(crossSite.status).toBe(403);
    const foreignOrigin = await fetch(`http://127.0.0.1:${port}/user`, {
      method: "POST",
      headers: { origin: "https://evil.example" },
    });
    expect(foreignOrigin.status).toBe(403);
    expect(upstreamHits).toBe(0);

    run.child.kill("SIGINT");
    expect(await run.exited).toBe(0);
  });

  it.each(["junk", ".5"])("rejects malformed port suffix %s before binding", { timeout: 30_000 }, async (suffix) => {
    const directory = tempDirectory();
    const output = join(directory, "emulate.config.yaml");
    const port = await availablePort();

    const result = await runCli(
      [
        "record",
        "--service",
        "github",
        "--upstream",
        "http://127.0.0.1:1",
        "--port",
        `${port}${suffix}`,
        "--output",
        output,
      ],
      directory,
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Invalid port");
    expect(result.stdout).not.toContain("press Ctrl+C");
    expect(existsSync(output)).toBe(false);
    expect(await rejectsPort(port)).toBe(true);
  });

  it("brackets an IPv6 listen address in the banner", { timeout: 30_000 }, async () => {
    const upstreamPort = await upstream((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ login: "octocat" }));
    });
    const directory = tempDirectory();
    const output = join(directory, "emulate.config.yaml");
    const port = await availablePort();

    const run = spawnCli(
      [
        "record",
        "--service",
        "github",
        "--upstream",
        `http://127.0.0.1:${upstreamPort}`,
        "--port",
        String(port),
        "--host",
        "::1",
        "--output",
        output,
      ],
      directory,
    );
    await waitForReady(run);

    expect(run.stdout()).toContain(`http://[::1]:${port}`);

    run.child.kill("SIGINT");
    expect(await run.exited).toBe(0);
  });

  it(
    "exits and writes completed recordings on SIGINT while another response body is stalled",
    { timeout: 30_000 },
    async () => {
      let stalledStarted!: () => void;
      const stalledReady = new Promise<void>((resolve) => {
        stalledStarted = resolve;
      });
      const stalledResponses: Array<{ destroy: () => void }> = [];
      const upstreamPort = await upstream((request, response) => {
        if (request.url === "/user") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ login: "octocat", name: "The Octocat" }));
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.flushHeaders();
        response.write('{"partial":');
        stalledResponses.push(response);
        stalledStarted();
      });
      const directory = tempDirectory();
      const output = join(directory, "emulate.config.yaml");
      const port = await availablePort();

      const run = spawnCli(
        [
          "record",
          "--service",
          "github",
          "--upstream",
          `http://127.0.0.1:${upstreamPort}`,
          "--port",
          String(port),
          "--output",
          output,
        ],
        directory,
      );
      await waitForReady(run);

      try {
        const userRes = await fetch(`http://127.0.0.1:${port}/user`);
        expect(userRes.status).toBe(200);
        await userRes.json();

        const stalledFetch = fetch(`http://127.0.0.1:${port}/stalled`).catch(() => undefined);
        await stalledReady;

        run.child.kill("SIGINT");
        expect(await run.exited).toBe(0);
        await stalledFetch;

        const parsed = parseYaml(readFileSync(output, "utf-8")) as { github: { users: Array<{ login: string }> } };
        expect(parsed.github.users).toEqual([{ login: "octocat", name: "The Octocat" }]);
      } finally {
        for (const response of stalledResponses) response.destroy();
      }
    },
  );

  it("documents the command without adding it to the MCP tool surface", async () => {
    const help = await runCli(["record", "--help"], tempDirectory());
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("--upstream");
    expect(help.stdout).toContain("--force");
    expect(createProgram().commands.map((command) => command.name())).not.toContain("record");
  });
});
