import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const REGISTRY_PATH = "packages/emulate/src/registry.ts";
const WEB_PACKAGE_PATH = "apps/web/package.json";
const WORKER_PATH = "apps/web/lib/playground/sw/worker.ts";
const SERVICES_DIR = "apps/web/lib/playground/services";
const INDEX_PATH = `${SERVICES_DIR}/index.ts`;

const PUNCTUATION = new Set(["{", "}", "[", "]", "(", ")", ",", ":", ";", "=", "*"]);
const DECLARATION_KEYWORDS = new Set(["const", "let", "var"]);
const SIMPLE_ESCAPES = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0" };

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

/** Decodes the body of a string literal, resolving the escapes that can appear in names and keys. */
function decodeStringLiteral(body) {
  let value = "";
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char !== "\\") {
      value += char;
      continue;
    }
    const next = body[index + 1];
    if (next === undefined) break;
    if (Object.hasOwn(SIMPLE_ESCAPES, next)) {
      value += SIMPLE_ESCAPES[next];
      index += 1;
      continue;
    }
    if (next === "u" && body[index + 2] === "{") {
      const close = body.indexOf("}", index + 3);
      if (close !== -1) {
        value += String.fromCodePoint(Number.parseInt(body.slice(index + 3, close), 16) || 0);
        index = close;
        continue;
      }
    }
    if (next === "u") {
      value += String.fromCharCode(Number.parseInt(body.slice(index + 2, index + 6), 16) || 0);
      index += 5;
      continue;
    }
    if (next === "x") {
      value += String.fromCharCode(Number.parseInt(body.slice(index + 2, index + 4), 16) || 0);
      index += 3;
      continue;
    }
    value += next;
    index += 1;
  }
  return value;
}

/** Returns the index just past the string literal that starts at `start`, honoring escapes and template spans. */
function readStringEnd(source, start) {
  const quote = source[start];
  let index = start + 1;
  let depth = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (quote === "`" && char === "$" && source[index + 1] === "{") {
      depth += 1;
      index += 2;
      continue;
    }
    if (quote === "`" && depth > 0 && char === "}") {
      depth -= 1;
      index += 1;
      continue;
    }
    if (quote === "`" && depth > 0 && (char === '"' || char === "'" || char === "`")) {
      index = readStringEnd(source, index);
      continue;
    }
    if (char === quote && depth === 0) return index + 1;
    index += 1;
  }
  return source.length;
}

/** Splits JavaScript or TypeScript source into tokens, dropping whitespace, comments, and noise. */
function tokenize(source) {
  const tokens = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === "/" && source[index + 1] === "/") {
      const newline = source.indexOf("\n", index + 2);
      index = newline === -1 ? source.length : newline + 1;
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      const close = source.indexOf("*/", index + 2);
      index = close === -1 ? source.length : close + 2;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      const end = readStringEnd(source, index);
      tokens.push({ type: "string", value: decodeStringLiteral(source.slice(index + 1, end - 1)), start: index, end });
      index = end;
      continue;
    }
    if (/[A-Za-z_$]/.test(char)) {
      let end = index + 1;
      while (end < source.length && /[A-Za-z0-9_$]/.test(source[end])) end += 1;
      tokens.push({ type: "identifier", value: source.slice(index, end), start: index, end });
      index = end;
      continue;
    }
    if (/[0-9]/.test(char)) {
      let end = index + 1;
      while (end < source.length && /[0-9A-Za-z_.]/.test(source[end])) end += 1;
      tokens.push({ type: "number", value: source.slice(index, end), start: index, end });
      index = end;
      continue;
    }
    if (PUNCTUATION.has(char)) {
      tokens.push({ type: "punctuation", value: char, start: index, end: index + 1 });
      index += 1;
      continue;
    }
    tokens.push({ type: "other", value: char, start: index, end: index + 1 });
    index += 1;
  }
  return tokens;
}

/** Returns the index of the `=` that starts a declaration initializer, skipping arrow function types. */
function findAssignment(tokens, start) {
  let depth = 0;
  for (let index = start; index < tokens.length; index += 1) {
    const value = tokens[index].value;
    if (value === "(" || value === "[" || value === "{") {
      depth += 1;
      continue;
    }
    if (value === ")" || value === "]" || value === "}") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (value === ";") return -1;
    if (value === "=" && depth === 0 && tokens[index + 1]?.value !== ">") return index;
  }
  return -1;
}

/** Returns the tokens of the declaration initializer for `name`, or null when there is no `const`/`let`/`var` declaration. */
function readInitializer(source, name) {
  const tokens = tokenize(source);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type !== "identifier" || token.value !== name) continue;
    const keyword = tokens[index - 1];
    if (!keyword || keyword.type !== "identifier" || !DECLARATION_KEYWORDS.has(keyword.value)) continue;
    const assignment = findAssignment(tokens, index + 1);
    if (assignment === -1) continue;
    return { tokens, start: assignment + 1 };
  }
  return null;
}

/** Splits the top-level entries of an array literal into token lists, or returns null when it is not an array. */
function readArrayElements(tokens, start) {
  if (tokens[start]?.value !== "[") return null;
  const elements = [];
  let current = [];
  let depth = 0;
  for (let index = start + 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (depth === 0 && token.value === "]") {
      if (current.length > 0) elements.push(current);
      return elements;
    }
    if (depth === 0 && token.value === ",") {
      if (current.length > 0) elements.push(current);
      current = [];
      continue;
    }
    if (token.value === "(" || token.value === "[" || token.value === "{") depth += 1;
    else if (token.value === ")" || token.value === "]" || token.value === "}") depth -= 1;
    current.push(token);
  }
  return null;
}

/** Splits the top-level entries of an object literal into token lists, or returns null when it is not an object. */
function readObjectProperties(tokens, start) {
  if (tokens[start]?.value !== "{") return null;
  const properties = [];
  let current = [];
  let depth = 0;
  for (let index = start + 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (depth === 0 && token.value === "}") {
      if (current.length > 0) properties.push(current);
      return properties;
    }
    if (depth === 0 && token.value === ",") {
      if (current.length > 0) properties.push(current);
      current = [];
      continue;
    }
    if (token.value === "(" || token.value === "[" || token.value === "{") depth += 1;
    else if (token.value === ")" || token.value === "]" || token.value === "}") depth -= 1;
    current.push(token);
  }
  return null;
}

/** Reads one `key: value` or shorthand property, returning the key and the value identifier when it has one. */
function readProperty(entry) {
  const [first] = entry;
  if (!first) return null;
  if (first.type === "identifier" && entry.length === 1) return { key: first.value, value: first.value };
  if (first.type !== "identifier" && first.type !== "string") return null;
  if (entry[1]?.value !== ":") return null;
  const rest = entry.slice(2);
  if (rest.length === 0) return null;
  const identifier = rest[0].type === "identifier" ? rest[0].value : null;
  const wrapped = rest.length === 1 || rest[1]?.value === "as" || rest[1]?.value === "satisfies";
  return { key: first.value, value: wrapped ? identifier : null };
}

/** Returns the non-type import declarations of a token list with the local name bound by each specifier. */
function parseImports(tokens) {
  const imports = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type !== "identifier" || token.value !== "import") continue;
    if (tokens[index - 1]?.value === ".") continue;
    if (tokens[index + 1]?.value === "(") continue;

    let cursor = index + 1;
    let typeOnly = false;
    const typeNext = tokens[cursor + 1];
    if (tokens[cursor]?.value === "type" && typeNext?.value !== "from" && typeNext?.type !== "other") {
      if (typeNext?.value === "*" || typeNext?.value === "{" || typeNext?.type === "identifier") {
        typeOnly = true;
        cursor += 1;
      }
    }

    const specifiers = [];
    let module = null;
    while (cursor < tokens.length) {
      const current = tokens[cursor];
      if (current.value === ";") break;
      if (current.type === "string") {
        module = current.value;
        break;
      }
      if (current.value === "from") {
        const next = tokens[cursor + 1];
        if (next?.type === "string") {
          module = next.value;
          break;
        }
        cursor += 1;
        continue;
      }
      if (current.value === "*") {
        const local = tokens[cursor + 1]?.value === "as" ? tokens[cursor + 2] : null;
        if (local?.type === "identifier") {
          if (!typeOnly) specifiers.push(local.value);
          cursor += 3;
          continue;
        }
        cursor += 1;
        continue;
      }
      if (current.value === "{") {
        cursor += 1;
        while (cursor < tokens.length && tokens[cursor].value !== "}") {
          const specifier = tokens[cursor];
          const typeModifier =
            specifier.value === "type" && tokens[cursor + 1]?.type === "identifier" && tokens[cursor + 1]?.value !== "as";
          if (typeModifier) {
            cursor += 1;
            while (cursor < tokens.length && tokens[cursor].value !== "," && tokens[cursor].value !== "}") cursor += 1;
            continue;
          }
          if (specifier.value === ",") {
            cursor += 1;
            continue;
          }
          if (specifier.type === "identifier") {
            const aliased = tokens[cursor + 1]?.value === "as" && tokens[cursor + 2]?.type === "identifier";
            if (!typeOnly) specifiers.push(aliased ? tokens[cursor + 2].value : specifier.value);
            cursor += aliased ? 3 : 1;
            continue;
          }
          cursor += 1;
        }
        cursor += 1;
        continue;
      }
      if (current.type === "identifier") {
        if (!typeOnly) specifiers.push(current.value);
        cursor += 1;
        continue;
      }
      cursor += 1;
    }

    if (typeof module === "string") imports.push({ module, specifiers });
    index = cursor;
  }
  return imports;
}

/** Returns the service names declared in the registry array, ignoring comments and other elements. */
function readRegistryServices(repoRoot = REPO_ROOT) {
  const source = readText(repoRoot, REGISTRY_PATH);
  if (source === null) return [];
  const declaration = readInitializer(source, "SERVICE_NAME_LIST");
  if (declaration === null) return [];
  const elements = readArrayElements(declaration.tokens, declaration.start);
  if (elements === null) return [];
  return elements.filter((element) => element.length === 1 && element[0].type === "string").map((element) => element[0].value);
}

/** Reads the console index, mapping each array identifier through the relative module it was imported from. */
function readConsoleServices(source) {
  const declaration = readInitializer(source, "consoleServices");
  if (declaration === null) return { declared: false, services: new Set() };
  const elements = readArrayElements(declaration.tokens, declaration.start);
  if (elements === null) return { declared: false, services: new Set() };

  const localToService = new Map();
  for (const entry of parseImports(declaration.tokens)) {
    if (!entry.module.startsWith("./")) continue;
    const basename = path.basename(entry.module).replace(/\.[^./]+$/, "");
    for (const local of entry.specifiers) localToService.set(local, basename);
  }

  const services = new Set();
  for (const element of elements) {
    if (element.length !== 1 || element[0].type !== "identifier") continue;
    const local = element[0].value;
    services.add(localToService.get(local) ?? local);
  }
  return { declared: true, services };
}

/** Reads the worker, mapping each `@emulators/<pkg>` import to its local name and each emulators entry to its value. */
function readWorker(source) {
  const declaration = readInitializer(source, "emulators");
  if (declaration === null) return { declared: false, imports: new Map(), emulators: new Map() };
  const properties = readObjectProperties(declaration.tokens, declaration.start);
  if (properties === null) return { declared: false, imports: new Map(), emulators: new Map() };

  const imports = new Map();
  for (const entry of parseImports(declaration.tokens)) {
    if (!entry.module.startsWith("@emulators/")) continue;
    const pkg = entry.module.slice("@emulators/".length);
    for (const local of entry.specifiers) imports.set(local, pkg);
  }

  const emulators = new Map();
  for (const entry of properties) {
    const property = readProperty(entry);
    if (property !== null) emulators.set(property.key, property.value);
  }
  return { declared: true, imports, emulators };
}

/** Returns true when some local binding imports the package of `serviceName`. */
function importsService(imports, serviceName) {
  for (const pkg of imports.values()) {
    if (pkg === serviceName) return true;
  }
  return false;
}

/** Returns null when `serviceName` is wired to its own package, otherwise describes the broken binding. */
function describeBinding(imports, emulators, serviceName) {
  if (!emulators.has(serviceName)) return { missing: true, value: null };
  const value = emulators.get(serviceName);
  if (value && imports.get(value) === serviceName) return null;
  return { missing: false, value };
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

  const workerSource = readText(repoRoot, WORKER_PATH);
  const worker =
    workerSource === null
      ? { declared: false, imports: new Map(), emulators: new Map() }
      : readWorker(workerSource);
  if (!importsService(worker.imports, serviceName)) {
    missing.push(`apps/web/lib/playground/sw/worker.ts is missing an import from "@emulators/${serviceName}"`);
  }
  if (!worker.declared) {
    missing.push("apps/web/lib/playground/sw/worker.ts does not declare const emulators = { ... }");
  } else {
    const binding = describeBinding(worker.imports, worker.emulators, serviceName);
    if (binding?.missing) {
      missing.push(`apps/web/lib/playground/sw/worker.ts is missing "${serviceName}" in const emulators`);
    } else if (binding) {
      missing.push(
        binding.value
          ? `apps/web/lib/playground/sw/worker.ts binds "${serviceName}" to "${binding.value}", which is not an import from "@emulators/${serviceName}"`
          : `apps/web/lib/playground/sw/worker.ts binds "${serviceName}" to a value that is not an imported identifier`,
      );
    }
  }

  const serviceFile = `${SERVICES_DIR}/${serviceName}.ts`;
  if (!existsSync(path.join(repoRoot, serviceFile))) {
    missing.push(`${serviceFile} does not exist`);
  }

  const indexSource = readText(repoRoot, INDEX_PATH);
  const index = indexSource === null ? { declared: false, services: new Set() } : readConsoleServices(indexSource);
  if (!index.declared) {
    missing.push("apps/web/lib/playground/services/index.ts does not declare const consoleServices = [ ... ]");
  } else if (!index.services.has(serviceName)) {
    missing.push(`apps/web/lib/playground/services/index.ts is missing "${serviceName}" in consoleServices`);
  }

  return missing;
}

function registryVisitors(context, repoRoot) {
  let foundRegistry = false;
  return {
    VariableDeclarator(node) {
      if (node.id?.type !== "Identifier" || node.id.name !== "SERVICE_NAME_LIST") return;
      const array = unwrapExpression(node.init);
      if (array?.type !== "ArrayExpression") return;
      foundRegistry = true;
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
    "Program:exit"(program) {
      if (foundRegistry) return;
      context.report({
        node: program,
        message: `${REGISTRY_PATH} must declare const SERVICE_NAME_LIST = [...] so the playground rule can read the registered services.`,
      });
    },
  };
}

function indexVisitors(context, repoRoot) {
  const importedNames = new Map();
  let foundConsoleServices = false;
  return {
    ImportDeclaration(node) {
      const source = node.source?.value;
      if (typeof source !== "string" || !source.startsWith("./")) return;
      if (node.importKind === "type") return;
      const basename = path.basename(source).replace(/\.[^./]+$/, "");
      for (const specifier of node.specifiers ?? []) {
        if (specifier.importKind === "type") continue;
        const local = specifier.local?.name;
        if (local) importedNames.set(local, basename);
      }
    },
    VariableDeclarator(node) {
      if (node.id?.type !== "Identifier" || node.id.name !== "consoleServices") return;
      const array = unwrapExpression(node.init);
      if (array?.type !== "ArrayExpression") return;
      foundConsoleServices = true;
      const present = new Set();
      for (const element of array.elements) {
        if (element?.type !== "Identifier") continue;
        present.add(importedNames.get(element.name) ?? element.name);
      }
      for (const serviceName of readRegistryServices(repoRoot)) {
        if (present.has(serviceName) && existsSync(path.join(repoRoot, `${SERVICES_DIR}/${serviceName}.ts`))) continue;
        const reason = present.has(serviceName)
          ? `${SERVICES_DIR}/${serviceName}.ts does not exist`
          : `consoleServices is missing "${serviceName}"`;
        context.report({
          node,
          message: `Service "${serviceName}" is registered in ${REGISTRY_PATH} but apps/web/lib/playground/services/index.ts does not expose it: ${reason}.`,
        });
      }
    },
    "Program:exit"(program) {
      if (foundConsoleServices) return;
      context.report({
        node: program,
        message: `${INDEX_PATH} must declare const consoleServices = [...] so the playground rule can check the console services.`,
      });
    },
  };
}

function workerVisitors(context, repoRoot) {
  const state = { declared: false, imports: new Map(), emulators: new Map() };
  let reportNode = null;
  return {
    ImportDeclaration(node) {
      const source = node.source?.value;
      if (typeof source !== "string" || !source.startsWith("@emulators/")) return;
      if (node.importKind === "type") return;
      const pkg = source.slice("@emulators/".length);
      for (const specifier of node.specifiers ?? []) {
        if (specifier.importKind === "type") continue;
        const local = specifier.local?.name;
        if (local) state.imports.set(local, pkg);
      }
    },
    VariableDeclarator(node) {
      if (node.id?.type !== "Identifier" || node.id.name !== "emulators") return;
      const object = unwrapExpression(node.init);
      if (object?.type !== "ObjectExpression") return;
      state.declared = true;
      reportNode = node;
      for (const property of object.properties ?? []) {
        if (property?.type !== "Property" || property.computed) continue;
        const key =
          property.key?.type === "Identifier"
            ? property.key.name
            : property.key?.type === "Literal" && typeof property.key.value === "string"
              ? property.key.value
              : null;
        if (key === null) continue;
        state.emulators.set(key, property.value?.type === "Identifier" ? property.value.name : null);
      }
    },
    "Program:exit"(program) {
      if (!state.declared) {
        context.report({
          node: program,
          message: `${WORKER_PATH} must declare const emulators = { ... } so the playground rule can check the emulators it runs.`,
        });
        return;
      }
      for (const serviceName of readRegistryServices(repoRoot)) {
        const problems = [];
        if (!importsService(state.imports, serviceName)) {
          problems.push(`missing import from "@emulators/${serviceName}"`);
        }
        const binding = describeBinding(state.imports, state.emulators, serviceName);
        if (binding?.missing) {
          problems.push(`missing "${serviceName}" in const emulators`);
        } else if (binding) {
          problems.push(
            binding.value
              ? `"${serviceName}" is bound to "${binding.value}", which is not an import from "@emulators/${serviceName}"`
              : `"${serviceName}" is not bound to an imported identifier`,
          );
        }
        if (problems.length === 0) continue;
        context.report({
          node: reportNode ?? program,
          message: `Service "${serviceName}" is registered in ${REGISTRY_PATH} but ${WORKER_PATH} does not run it: ${problems.join("; ")}.`,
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
