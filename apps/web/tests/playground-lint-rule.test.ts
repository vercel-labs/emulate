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

interface OxlintDiagnostic {
  code?: string;
  message?: string;
}

function writeFile(root: string, relativePath: string, contents: string) {
  const target = path.join(root, relativePath);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

function runFixture(mode: "missing" | "imported-only" | "wired") {
  const root = mkdtempSync(path.join(os.tmpdir(), "emulate-playground-lint-"));
  try {
    const hasDep = mode !== "missing";
    const registered = mode === "wired";
    const dependencies: Record<string, string> = { "@emulators/vercel": "workspace:*" };
    if (hasDep) dependencies["@emulators/demo"] = "workspace:*";

    writeFile(root, REGISTRY_FILE, 'export const SERVICE_NAME_LIST = ["vercel", "demo"] as const;\n');
    writeFile(root, "apps/web/package.json", JSON.stringify({ dependencies }));
    writeFile(root, "apps/web/lib/playground/services/vercel.ts", "export const vercel = {};\n");
    writeFile(
      root,
      "apps/web/lib/playground/sw/worker.ts",
      [
        'import * as vercel from "@emulators/vercel";',
        ...(hasDep ? ['import * as demo from "@emulators/demo";'] : []),
        `const emulators = { vercel${registered ? ", demo" : ""} };`,
      ].join("\n") + "\n",
    );
    writeFile(
      root,
      "apps/web/lib/playground/services/index.ts",
      [
        'import { vercel } from "./vercel";',
        ...(hasDep ? ['import { demo } from "./demo";'] : []),
        `export const consoleServices = [vercel${registered ? ", demo" : ""}];`,
      ].join("\n") + "\n",
    );
    if (hasDep) writeFile(root, "apps/web/lib/playground/services/demo.ts", "export const demo = {};\n");
    writeFile(
      root,
      ".oxlintrc.json",
      JSON.stringify({
        jsPlugins: [PLUGIN_PATH],
        categories: { correctness: "off" },
        rules: { "emulate/service-in-playground": ["error", { repoRoot: root }] },
      }),
    );

    const result = spawnSync(
      OXLINT_BIN,
      ["--format", "json", "--config", path.join(root, ".oxlintrc.json"), REGISTRY_FILE],
      { cwd: root, encoding: "utf8" },
    );
    const stdout = result.stdout ?? "";
    const parsed = JSON.parse(stdout.slice(stdout.indexOf("{"))) as { diagnostics?: OxlintDiagnostic[] };
    return {
      status: result.status,
      messages: (parsed.diagnostics ?? [])
        .filter((d) => d.code === "emulate(service-in-playground)")
        .map((d) => d.message ?? ""),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("reports a registry service that is missing playground files", () => {
  const { status, messages } = runFixture("missing");
  assert.notEqual(status, 0);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /"demo"/);
  assert.match(messages[0], /apps\/web\/lib\/playground\/services\/demo\.ts/);
  assert.match(messages[0], /apps\/web\/package\.json/);
  assert.match(messages[0], /apps\/web\/lib\/playground\/sw\/worker\.ts/);
  assert.match(messages[0], /apps\/web\/lib\/playground\/services\/index\.ts/);
});

test("reports a service that is imported but omitted from emulators or consoleServices", () => {
  const { status, messages } = runFixture("imported-only");
  assert.notEqual(status, 0);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /apps\/web\/lib\/playground\/sw\/worker\.ts/);
  assert.match(messages[0], /apps\/web\/lib\/playground\/services\/index\.ts/);
});

test("passes when every registry service is wired into the playground", () => {
  const { status, messages } = runFixture("wired");
  assert.equal(status, 0);
  assert.deepEqual(messages, []);
});
