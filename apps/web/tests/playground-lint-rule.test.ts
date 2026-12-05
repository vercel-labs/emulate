import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const OXLINT_BIN = path.join(REPO_ROOT, "node_modules/.bin/oxlint");
const PLUGIN_PATH = path.join(REPO_ROOT, "scripts/oxlint-playground-plugin.mjs");

const REGISTRY_FILE = "packages/emulate/src/registry.ts";
const INDEX_FILE = "apps/web/lib/playground/services/index.ts";
const WORKER_FILE = "apps/web/lib/playground/sw/worker.ts";

const LINTED_FILES = [REGISTRY_FILE, INDEX_FILE, WORKER_FILE];

function writeFixtureFile(root: string, relativePath: string, contents: string) {
  const target = path.join(root, relativePath);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

function createFixture(files: Record<string, string>) {
  const root = mkdtempSync(path.join(os.tmpdir(), "emulate-playground-lint-"));
  for (const [relativePath, contents] of Object.entries(files)) {
    writeFixtureFile(root, relativePath, contents);
  }
  writeFixtureFile(
    root,
    ".oxlintrc.json",
    `${JSON.stringify(
      {
        jsPlugins: [PLUGIN_PATH],
        categories: { correctness: "off" },
        rules: { "emulate/service-in-playground": ["error", { repoRoot: root }] },
      },
      null,
      2,
    )}\n`,
  );
  return root;
}

function packageJson(services: string[]) {
  const dependencies = Object.fromEntries(services.map((name) => [`@emulators/${name}`, "workspace:*"]));
  return `${JSON.stringify({ name: "fixture-web", dependencies }, null, 2)}\n`;
}

function serviceFiles(services: string[]) {
  return Object.fromEntries(
    services.map((name) => [
      `apps/web/lib/playground/services/${name}.ts`,
      `export const ${name} = { name: "${name}" };\n`,
    ]),
  );
}

function buildFixture({ wired }: { wired: boolean }) {
  const dependencies: Record<string, string> = { "@emulators/vercel": "workspace:*" };
  if (wired) dependencies["@emulators/demo"] = "workspace:*";

  return createFixture({
    [REGISTRY_FILE]: 'export const SERVICE_NAME_LIST = ["vercel", "demo"] as const;\n',
    "apps/web/package.json": `${JSON.stringify({ name: "fixture-web", dependencies }, null, 2)}\n`,
    "apps/web/lib/playground/services/vercel.ts": 'export const vercel = { name: "vercel" };\n',
    [WORKER_FILE]: [
      'import * as vercel from "@emulators/vercel";',
      ...(wired ? ['import * as demo from "@emulators/demo";'] : []),
      "",
      "const emulators = {",
      "  vercel,",
      ...(wired ? ["  demo,"] : []),
      "};",
      "",
      "export { emulators };",
      "",
    ].join("\n"),
    [INDEX_FILE]: [
      'import { vercel } from "./vercel";',
      ...(wired ? ['import { demo } from "./demo";'] : []),
      "",
      "const consoleServices = [vercel" + (wired ? ", demo" : "") + "];",
      "",
      "export { consoleServices };",
      "",
    ].join("\n"),
    ...(wired ? { "apps/web/lib/playground/services/demo.ts": 'export const demo = { name: "demo" };\n' } : {}),
  });
}

interface OxlintDiagnostic {
  code?: string;
  filename?: string;
  message?: string;
}

function runOxlint(root: string, files: string[] = LINTED_FILES) {
  const result = spawnSync(OXLINT_BIN, ["--format", "json", "--config", path.join(root, ".oxlintrc.json"), ...files], {
    cwd: root,
    encoding: "utf8",
  });
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

function ruleDiagnostics(output: string) {
  const start = output.indexOf("{");
  if (start === -1) return [];
  const parsed = JSON.parse(output.slice(start)) as { diagnostics?: OxlintDiagnostic[] };
  return (parsed.diagnostics ?? [])
    .filter((diagnostic) => diagnostic.code === "emulate(service-in-playground)")
    .map((diagnostic) => `${diagnostic.filename ?? ""}: ${diagnostic.message ?? ""}`);
}

function diagnosticsFor(output: string, file: string) {
  return ruleDiagnostics(output).filter((line) => line.startsWith(`${file}:`));
}

test("a registry service with no playground wiring fails on each playground file", () => {
  const root = buildFixture({ wired: false });
  try {
    const { status, output } = runOxlint(root);
    assert.notEqual(status, 0, `expected a lint failure, got:\n${output}`);

    const diagnostics = ruleDiagnostics(output);
    assert.ok(diagnostics.length >= LINTED_FILES.length, `expected one diagnostic per file, got:\n${output}`);

    for (const file of LINTED_FILES) {
      const line = diagnostics.find((diagnostic) => diagnostic.startsWith(`${file}:`));
      assert.ok(line, `expected a diagnostic for ${file}, got:\n${output}`);
      assert.match(line, /"demo"/, `expected the message to name demo, got: ${line}`);
    }

    const registryLine = diagnostics.find((diagnostic) => diagnostic.startsWith(LINTED_FILES[0]));
    assert.match(registryLine ?? "", /apps\/web\/package\.json dependencies is missing "@emulators\/demo"/);
    assert.match(
      registryLine ?? "",
      /apps\/web\/lib\/playground\/sw\/worker\.ts is missing an import from "@emulators\/demo"/,
    );
    assert.match(registryLine ?? "", /apps\/web\/lib\/playground\/services\/demo\.ts does not exist/);
    assert.match(
      registryLine ?? "",
      /apps\/web\/lib\/playground\/services\/index\.ts is missing "demo" in consoleServices/,
    );

    const indexLine = diagnostics.find((diagnostic) => diagnostic.startsWith(LINTED_FILES[1]));
    assert.match(indexLine ?? "", /consoleServices is missing "demo"/);

    const workerLine = diagnostics.find((diagnostic) => diagnostic.startsWith(LINTED_FILES[2]));
    assert.match(workerLine ?? "", /missing import from "@emulators\/demo"/);
    assert.match(workerLine ?? "", /missing "demo" in const emulators/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("wiring the registry service into the playground passes with no rule errors", () => {
  const root = buildFixture({ wired: true });
  try {
    const { status, output } = runOxlint(root);
    assert.equal(status, 0, `expected a clean lint run, got:\n${output}`);
    assert.deepEqual(ruleDiagnostics(output), [], `expected no emulate rule diagnostics, got:\n${output}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an aliased console service import passes the registry and index checks", () => {
  const root = createFixture({
    [REGISTRY_FILE]: 'export const SERVICE_NAME_LIST = ["demo"] as const;\n',
    "apps/web/package.json": packageJson(["demo"]),
    ...serviceFiles(["demo"]),
    [INDEX_FILE]: [
      'import { demo as demoService } from "./demo";',
      "",
      "const consoleServices = [demoService];",
      "",
      "export { consoleServices };",
      "",
    ].join("\n"),
    [WORKER_FILE]: [
      'import * as demo from "@emulators/demo";',
      "",
      "const emulators = { demo };",
      "",
      "export { emulators };",
      "",
    ].join("\n"),
  });
  try {
    const { status, output } = runOxlint(root);
    assert.equal(status, 0, `expected a clean lint run, got:\n${output}`);
    assert.deepEqual(ruleDiagnostics(output), [], `expected no emulate rule diagnostics, got:\n${output}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("comments in SERVICE_NAME_LIST neither invent services nor hide ones after them", () => {
  const root = createFixture({
    [REGISTRY_FILE]: [
      "export const SERVICE_NAME_LIST = [",
      '  "demo",',
      '  // "ghost-service",',
      "  // names [stable]",
      '  "vercel",',
      "] as const;",
      "",
    ].join("\n"),
    [INDEX_FILE]: ["const consoleServices = [];", "", "export { consoleServices };", ""].join("\n"),
    [WORKER_FILE]: ["const emulators = {};", "", "export { emulators };", ""].join("\n"),
  });
  try {
    const { status, output } = runOxlint(root);
    assert.notEqual(status, 0, `expected a lint failure, got:\n${output}`);

    const diagnostics = ruleDiagnostics(output);
    assert.ok(
      !diagnostics.some((line) => line.includes("ghost-service")),
      `expected no ghost-service diagnostic, got:\n${output}`,
    );

    const indexDiagnostics = diagnosticsFor(output, INDEX_FILE);
    assert.ok(
      indexDiagnostics.some((line) => line.includes('"demo"')),
      `expected demo to be checked, got:\n${output}`,
    );
    assert.ok(
      indexDiagnostics.some((line) => line.includes('"vercel"')),
      `expected vercel to be checked after the comment, got:\n${output}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("swapped emulator bindings fail the registry and worker checks", () => {
  const root = createFixture({
    [REGISTRY_FILE]: 'export const SERVICE_NAME_LIST = ["alpha", "beta"] as const;\n',
    "apps/web/package.json": packageJson(["alpha", "beta"]),
    ...serviceFiles(["alpha", "beta"]),
    [INDEX_FILE]: [
      'import { alpha } from "./alpha";',
      'import { beta } from "./beta";',
      "",
      "const consoleServices = [alpha, beta];",
      "",
      "export { consoleServices };",
      "",
    ].join("\n"),
    [WORKER_FILE]: [
      'import * as alpha from "@emulators/alpha";',
      'import * as beta from "@emulators/beta";',
      "",
      "const emulators = { alpha: beta, beta: alpha };",
      "",
      "export { emulators };",
      "",
    ].join("\n"),
  });
  try {
    const { status, output } = runOxlint(root, [REGISTRY_FILE, WORKER_FILE]);
    assert.notEqual(status, 0, `expected a lint failure, got:\n${output}`);

    for (const file of [REGISTRY_FILE, WORKER_FILE]) {
      const lines = diagnosticsFor(output, file);
      for (const name of ["alpha", "beta"]) {
        assert.ok(
          lines.some((line) => line.includes(`"${name}"`)),
          `expected ${file} to flag ${name}, got:\n${output}`,
        );
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a type-only emulator import fails the registry and worker checks", () => {
  const root = createFixture({
    [REGISTRY_FILE]: 'export const SERVICE_NAME_LIST = ["demo"] as const;\n',
    "apps/web/package.json": packageJson(["demo"]),
    ...serviceFiles(["demo"]),
    [INDEX_FILE]: [
      'import { demo } from "./demo";',
      "",
      "const consoleServices = [demo];",
      "",
      "export { consoleServices };",
      "",
    ].join("\n"),
    [WORKER_FILE]: [
      'import type * as demo from "@emulators/demo";',
      "",
      "const emulators = { demo };",
      "",
      "export { emulators };",
      "",
    ].join("\n"),
  });
  try {
    const { status, output } = runOxlint(root, [REGISTRY_FILE, WORKER_FILE]);
    assert.notEqual(status, 0, `expected a lint failure, got:\n${output}`);

    for (const file of [REGISTRY_FILE, WORKER_FILE]) {
      assert.ok(
        diagnosticsFor(output, file).some((line) => line.includes('"demo"') && line.includes("@emulators/demo")),
        `expected ${file} to reject the type-only import, got:\n${output}`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a missing consoleServices declaration fails the console index", () => {
  const root = createFixture({
    [REGISTRY_FILE]: 'export const SERVICE_NAME_LIST = ["demo"] as const;\n',
    "apps/web/package.json": packageJson(["demo"]),
    ...serviceFiles(["demo"]),
    [INDEX_FILE]: ["const consoleServices = buildServices();", "", "export { consoleServices };", ""].join("\n"),
    [WORKER_FILE]: [
      'import * as demo from "@emulators/demo";',
      "",
      "const emulators = { demo };",
      "",
      "export { emulators };",
      "",
    ].join("\n"),
  });
  try {
    const { status, output } = runOxlint(root, [REGISTRY_FILE, INDEX_FILE]);
    assert.notEqual(status, 0, `expected a lint failure, got:\n${output}`);
    assert.ok(
      diagnosticsFor(output, INDEX_FILE).some((line) => line.includes("must declare const consoleServices")),
      `expected the index file to require consoleServices, got:\n${output}`,
    );
    assert.ok(
      diagnosticsFor(output, REGISTRY_FILE).some((line) => line.includes("does not declare const consoleServices")),
      `expected the registry check to report the missing declaration, got:\n${output}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("non-literal declarations are reported for each playground file", () => {
  const root = createFixture({
    [REGISTRY_FILE]: "export const SERVICE_NAME_LIST = buildRegistry();\n",
    [INDEX_FILE]: ["const consoleServices = buildServices();", "", "export { consoleServices };", ""].join("\n"),
    [WORKER_FILE]: ["const emulators = buildEmulators();", "", "export { emulators };", ""].join("\n"),
  });
  try {
    const { status, output } = runOxlint(root);
    assert.notEqual(status, 0, `expected a lint failure, got:\n${output}`);
    assert.ok(
      diagnosticsFor(output, REGISTRY_FILE).some((line) => line.includes("must declare const SERVICE_NAME_LIST")),
      `expected the registry to require SERVICE_NAME_LIST, got:\n${output}`,
    );
    assert.ok(
      diagnosticsFor(output, INDEX_FILE).some((line) => line.includes("must declare const consoleServices")),
      `expected the index to require consoleServices, got:\n${output}`,
    );
    assert.ok(
      diagnosticsFor(output, WORKER_FILE).some((line) => line.includes("must declare const emulators")),
      `expected the worker to require emulators, got:\n${output}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
