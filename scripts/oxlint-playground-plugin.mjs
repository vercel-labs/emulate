import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const REGISTRY_PATH = "packages/emulate/src/registry.ts";
const WEB_PACKAGE_PATH = "apps/web/package.json";
const WORKER_PATH = "apps/web/lib/playground/sw/worker.ts";
const SERVICES_DIR = "apps/web/lib/playground/services";
const INDEX_PATH = `${SERVICES_DIR}/index.ts`;

/**
 * Returns the absolute path with symlinks resolved, so a path under /tmp compares equal to its /private/tmp form.
 * Falls back to the plain absolute path when it does not exist.
 */
function canonicalPath(target) {
  const absolute = path.resolve(target);
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

/** Unwraps TypeScript `as` and `satisfies` wrappers so `[...] as const` yields its array literal. */
function unwrapExpression(node) {
  let current = node ?? null;
  while (current && (current.type === "TSAsExpression" || current.type === "TSSatisfiesExpression")) {
    current = current.expression ?? null;
  }
  return current;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readText(repoRoot, relativePath) {
  try {
    return readFileSync(path.join(repoRoot, relativePath), "utf8");
  } catch {
    return null;
  }
}

function readJson(repoRoot, relativePath) {
  const source = readText(repoRoot, relativePath);
  if (source === null) return null;
  try {
    return JSON.parse(source);
  } catch {
    return null;
  }
}

function decodeStringLiteral(raw) {
  if (raw.startsWith('"')) return JSON.parse(raw);
  return raw.slice(1, -1).replace(/\\(['"\\])/g, "$1");
}

function arrayBlock(source, variableName) {
  if (source === null) return null;
  const match = source.match(new RegExp(`const\\s+${escapeRegExp(variableName)}\\b[^=]*=\\s*\\[([\\s\\S]*?)\\]`));
  return match ? match[1] : null;
}

function objectBlock(source, variableName) {
  if (source === null) return null;
  const match = source.match(new RegExp(`const\\s+${escapeRegExp(variableName)}\\b[^=]*=\\s*\\{([\\s\\S]*?)\\}`));
  return match ? match[1] : null;
}

function hasIdentifier(source, name) {
  if (source === null) return false;
  return new RegExp(`(^|[^\\w$])${escapeRegExp(name)}([^\\w$]|$)`).test(source);
}

function hasModuleReference(source, moduleName) {
  if (source === null) return false;
  return new RegExp(`(?:from|import)\\s*\\(?\\s*["']${escapeRegExp(moduleName)}["']`).test(source);
}

/** Reads the service names declared by `const SERVICE_NAME_LIST = [...] as const` in the registry. */
function readRegistryServices(repoRoot = REPO_ROOT) {
  const block = arrayBlock(readText(repoRoot, REGISTRY_PATH), "SERVICE_NAME_LIST");
  if (block === null) return [];
  const services = [];
  for (const match of block.matchAll(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g)) {
    try {
      services.push(decodeStringLiteral(match[0]));
    } catch {
      continue;
    }
  }
  return services;
}

/** Returns one description for each playground integration that `serviceName` is missing. */
function checkPlaygroundForService(repoRoot, serviceName) {
  const missing = [];

  const pkg = readJson(repoRoot, WEB_PACKAGE_PATH);
  const dependencies =
    pkg && typeof pkg === "object" && typeof pkg.dependencies === "object" && pkg.dependencies !== null
      ? pkg.dependencies
      : {};
  if (!Object.hasOwn(dependencies, `@emulators/${serviceName}`)) {
    missing.push(`apps/web/package.json dependencies is missing "@emulators/${serviceName}"`);
  }

  const worker = readText(repoRoot, WORKER_PATH);
  if (!hasModuleReference(worker, `@emulators/${serviceName}`)) {
    missing.push(`apps/web/lib/playground/sw/worker.ts is missing an import from "@emulators/${serviceName}"`);
  }
  if (!hasIdentifier(objectBlock(worker, "emulators"), serviceName)) {
    missing.push(`apps/web/lib/playground/sw/worker.ts is missing "${serviceName}" in const emulators`);
  }

  const serviceFile = `${SERVICES_DIR}/${serviceName}.ts`;
  if (!existsSync(path.join(repoRoot, serviceFile))) {
    missing.push(`${serviceFile} does not exist`);
  }

  const index = readText(repoRoot, INDEX_PATH);
  if (!hasIdentifier(arrayBlock(index, "consoleServices"), serviceName)) {
    missing.push(`apps/web/lib/playground/services/index.ts is missing "${serviceName}" in consoleServices`);
  }

  return missing;
}

function registryVisitors(context, repoRoot) {
  return {
    VariableDeclarator(node) {
      if (node.id?.type !== "Identifier" || node.id.name !== "SERVICE_NAME_LIST") return;
      const array = unwrapExpression(node.init);
      if (array?.type !== "ArrayExpression") return;
      for (const element of array.elements) {
        if (element?.type !== "Literal" || typeof element.value !== "string") continue;
        const missing = checkPlaygroundForService(repoRoot, element.value);
        if (missing.length === 0) continue;
        context.report({
          node: element,
          message: `Service "${element.value}" is registered in ${REGISTRY_PATH} but is not wired into the apps/web playground: ${missing.join("; ")}. Add it to the playground in the same change.`,
        });
      }
    },
  };
}

function indexVisitors(context, repoRoot) {
  const importedNames = new Map();
  return {
    ImportDeclaration(node) {
      const source = node.source?.value;
      if (typeof source !== "string" || !source.startsWith("./")) return;
      const basename = path.basename(source).replace(/\.[^./]+$/, "");
      for (const specifier of node.specifiers ?? []) {
        const local = specifier.local?.name;
        if (local) importedNames.set(local, basename);
      }
    },
    VariableDeclarator(node) {
      if (node.id?.type !== "Identifier" || node.id.name !== "consoleServices") return;
      const array = unwrapExpression(node.init);
      if (array?.type !== "ArrayExpression") return;
      const present = new Set();
      for (const element of array.elements) {
        if (element?.type !== "Identifier") continue;
        present.add(importedNames.get(element.name) ?? element.name);
      }
      for (const serviceName of readRegistryServices(repoRoot)) {
        const inConsole = present.has(serviceName);
        const fileExists = existsSync(path.join(repoRoot, `${SERVICES_DIR}/${serviceName}.ts`));
        if (inConsole && fileExists) continue;
        const reason = inConsole
          ? `${SERVICES_DIR}/${serviceName}.ts does not exist`
          : `consoleServices is missing "${serviceName}"`;
        context.report({
          node,
          message: `Service "${serviceName}" is registered in ${REGISTRY_PATH} but apps/web/lib/playground/services/index.ts does not expose it: ${reason}.`,
        });
      }
    },
  };
}

function workerVisitors(context, repoRoot) {
  const imported = new Set();
  const emulators = new Set();
  let emulatorsNode = null;
  return {
    ImportDeclaration(node) {
      const source = node.source?.value;
      if (typeof source !== "string" || !source.startsWith("@emulators/")) return;
      imported.add(source.slice("@emulators/".length));
    },
    VariableDeclarator(node) {
      if (node.id?.type !== "Identifier" || node.id.name !== "emulators") return;
      const object = unwrapExpression(node.init);
      if (object?.type !== "ObjectExpression") return;
      emulatorsNode = node;
      for (const property of object.properties ?? []) {
        const key = property?.key;
        if (!property.computed && key?.type === "Identifier") emulators.add(key.name);
        else if (key?.type === "Literal" && typeof key.value === "string") emulators.add(key.value);
      }
    },
    "Program:exit"(program) {
      for (const serviceName of readRegistryServices(repoRoot)) {
        const problems = [];
        if (!imported.has(serviceName)) problems.push(`missing import from "@emulators/${serviceName}"`);
        if (!emulators.has(serviceName)) problems.push(`missing "${serviceName}" in const emulators`);
        if (problems.length === 0) continue;
        context.report({
          node: emulatorsNode ?? program,
          message: `Service "${serviceName}" is registered in ${REGISTRY_PATH} but apps/web/lib/playground/sw/worker.ts does not run it: ${problems.join("; ")}.`,
        });
      }
    },
  };
}

/** Flags a service that the registry knows but the apps/web playground does not serve. */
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

    if (rel === REGISTRY_PATH) return registryVisitors(context, repoRoot);
    if (rel === INDEX_PATH) return indexVisitors(context, repoRoot);
    if (rel === WORKER_PATH) return workerVisitors(context, repoRoot);
    return {};
  },
};

export { checkPlaygroundForService, readRegistryServices, unwrapExpression };

export default {
  meta: { name: "emulate" },
  rules: {
    "service-in-playground": serviceInPlayground,
  },
};
