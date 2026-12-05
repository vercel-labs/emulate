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

const LINTED_FILES = [
  "packages/emulate/src/registry.ts",
  "apps/web/lib/playground/services/index.ts",
  "apps/web/lib/playground/sw/worker.ts",
];

function writeFixtureFile(root: string, relativePath: string, contents: string) {
  const target = path.join(root, relativePath);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

function buildFixture({ wired }: { wired: boolean }) {
  const root = mkdtempSync(path.join(os.tmpdir(), "emulate-playground-lint-"));

  writeFixtureFile(
    root,
    "packages/emulate/src/registry.ts",
    'export const SERVICE_NAME_LIST = ["vercel", "demo"] as const;\n',
  );

  const dependencies: Record<string, string> = { "@emulators/vercel": "workspace:*" };
  if (wired) dependencies["@emulators/demo"] = "workspace:*";
  writeFixtureFile(
    root,
    "apps/web/package.json",
    `${JSON.stringify({ name: "fixture-web", dependencies }, null, 2)}\n`,
  );

  writeFixtureFile(root, "apps/web/lib/playground/services/vercel.ts", 'export const vercel = { name: "vercel" };\n');
  writeFixtureFile(
    root,
    "apps/web/lib/playground/sw/worker.ts",
    [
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
  );
  writeFixtureFile(
    root,
    "apps/web/lib/playground/services/index.ts",
    [
      'import { vercel } from "./vercel";',
      ...(wired ? ['import { demo } from "./demo";'] : []),
      "",
      "const consoleServices = [vercel" + (wired ? ", demo" : "") + "];",
      "",
      "export { consoleServices };",
      "",
    ].join("\n"),
  );

  if (wired) {
    writeFixtureFile(root, "apps/web/lib/playground/services/demo.ts", 'export const demo = { name: "demo" };\n');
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

function runOxlint(root: string) {
  const result = spawnSync(OXLINT_BIN, ["--config", path.join(root, ".oxlintrc.json"), ...LINTED_FILES], {
    cwd: root,
    encoding: "utf8",
  });
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

function ruleDiagnostics(output: string) {
  return output
    .split("\n")
    .filter((line) => line.includes("emulate(service-in-playground)"))
    .map((line) => line.replace(/^\s+/, ""));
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
