import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY_PATH = "packages/emulate/src/registry.ts";

function canonicalPath(target) {
  const absolute = path.resolve(target);
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

function readText(repoRoot, relativePath) {
  try {
    return readFileSync(path.join(repoRoot, relativePath), "utf8");
  } catch {
    return "";
  }
}

function includesSpecifier(source, specifier) {
  return source.includes(`"${specifier}"`) || source.includes(`'${specifier}'`);
}

function declarationBody(source, name, open, close) {
  const start = source.indexOf(`const ${name}`);
  if (start === -1) return "";
  const eq = source.indexOf("=", start);
  if (eq === -1) return "";
  const openIndex = source.indexOf(open, eq);
  if (openIndex === -1) return "";
  const closeIndex = source.indexOf(close, openIndex + 1);
  return closeIndex === -1 ? "" : source.slice(openIndex + 1, closeIndex);
}

function includesName(block, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`).test(block);
}

/** Flags any service in `SERVICE_NAME_LIST` that does not have matching playground wiring in `apps/web`. */
const serviceInPlayground = {
  meta: {
    schema: [
      {
        type: "object",
        properties: { repoRoot: { type: "string" } },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const repoRoot = canonicalPath(context.options?.[0]?.repoRoot ?? REPO_ROOT);
    const filename = canonicalPath(context.filename ?? "");
    const rel = path.relative(repoRoot, filename).split(path.sep).join("/");
    if (rel !== REGISTRY_PATH) return {};

    let dependencies = {};
    try {
      const pkg = JSON.parse(readText(repoRoot, "apps/web/package.json"));
      if (pkg && typeof pkg.dependencies === "object" && pkg.dependencies !== null) {
        dependencies = pkg.dependencies;
      }
    } catch {
      dependencies = {};
    }
    const workerSource = readText(repoRoot, "apps/web/lib/playground/sw/worker.ts");
    const emulatorsBody = declarationBody(workerSource, "emulators", "{", "}");
    const indexSource = readText(repoRoot, "apps/web/lib/playground/services/index.ts");
    const consoleServicesBody = declarationBody(indexSource, "consoleServices", "[", "]");

    return {
      VariableDeclarator(node) {
        if (node.id?.type !== "Identifier" || node.id.name !== "SERVICE_NAME_LIST") return;
        let init = node.init;
        while (init && (init.type === "TSAsExpression" || init.type === "TSSatisfiesExpression")) {
          init = init.expression;
        }
        if (init?.type !== "ArrayExpression") return;

        for (const element of init.elements) {
          if (element?.type !== "Literal" || typeof element.value !== "string") continue;
          const name = element.value;
          const missing = [];
          if (!existsSync(path.join(repoRoot, `apps/web/lib/playground/services/${name}.ts`))) {
            missing.push(`apps/web/lib/playground/services/${name}.ts`);
          }
          if (!Object.hasOwn(dependencies, `@emulators/${name}`)) {
            missing.push(`apps/web/package.json (@emulators/${name})`);
          }
          if (!includesSpecifier(workerSource, `@emulators/${name}`) || !includesName(emulatorsBody, name)) {
            missing.push(`apps/web/lib/playground/sw/worker.ts`);
          }
          if (!includesSpecifier(indexSource, `./${name}`) || !includesName(consoleServicesBody, name)) {
            missing.push(`apps/web/lib/playground/services/index.ts`);
          }
          if (missing.length > 0) {
            context.report({
              node: element,
              message: `Service "${name}" must also be wired into the apps/web playground (missing: ${missing.join(", ")}).`,
            });
          }
        }
      },
    };
  },
};

export default {
  meta: { name: "emulate" },
  rules: {
    "service-in-playground": serviceInPlayground,
  },
};
