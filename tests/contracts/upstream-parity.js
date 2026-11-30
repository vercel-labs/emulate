import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Reads the upstream baseUrl, version, and credential env var names from a package.json manifest. */
export function readUpstreamManifest(packageJsonPath) {
  const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  const upstream = pkg.emulate?.upstream;
  if (
    !upstream ||
    typeof upstream.baseUrl !== "string" ||
    typeof upstream.version !== "string" ||
    typeof upstream.tokenEnv !== "string"
  ) {
    throw new Error(`${packageJsonPath} must define emulate.upstream.{baseUrl, version, tokenEnv}`);
  }
  return {
    name: String(pkg.name ?? "unknown"),
    baseUrl: upstream.baseUrl.replace(/\/+$/, ""),
    version: upstream.version,
    tokenEnv: upstream.tokenEnv,
    urlEnv: typeof upstream.urlEnv === "string" ? upstream.urlEnv : undefined,
  };
}

/** Converts a JSON value into a normalized structural shape for cross-target parity comparison. */
export function describeShape(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return "number";
  if (typeof value === "string") {
    return ISO_DATETIME_RE.test(value) ? "iso-datetime" : "string";
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return [];
    const shapes = value.map(describeShape);
    if (shapes.every(isPlainObject)) {
      const merged = {};
      for (const entry of shapes) {
        for (const [key, val] of Object.entries(entry)) {
          if (!(key in merged) || merged[key] === "null") {
            merged[key] = val;
          }
        }
      }
      return [sortObjectKeys(merged)];
    }
    return [shapes[0]];
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = describeShape(value[key]);
    }
    return out;
  }
  return typeof value;
}

function sortObjectKeys(obj) {
  const sorted = {};
  for (const key of Object.keys(obj).sort()) {
    sorted[key] = obj[key];
  }
  return sorted;
}

/** Reads an HTTP response and extracts its status, selected headers, normalized JSON shape, and parsed body. */
export async function captureResponse(res, compareHeaders = ["content-type"]) {
  const headers = {};
  for (const name of compareHeaders) {
    const key = name.toLowerCase();
    const val = res.headers.get(key);
    if (key === "content-type") {
      headers[key] = val ? val.split(";")[0].trim().toLowerCase() : "absent";
    } else {
      headers[key] = val ? "present" : "absent";
    }
  }
  const text = await res.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return {
    status: res.status,
    headers,
    shape: describeShape(body),
    body,
  };
}

function diffShapes(emulateShape, upstreamShape, relPath, prefix, nullable, ignoreUpstream) {
  const fullPath = relPath ? `${prefix}.${relPath}` : prefix;
  if (emulateShape === upstreamShape) return [];
  if ((emulateShape === "null" || upstreamShape === "null") && nullable.has(relPath)) {
    return [];
  }
  if (Array.isArray(emulateShape) && Array.isArray(upstreamShape)) {
    if (emulateShape.length === 0 && upstreamShape.length === 0) return [];
    if (emulateShape.length === 0 || upstreamShape.length === 0) {
      return [
        `${fullPath}: emulate array length=${emulateShape.length}, upstream array length=${upstreamShape.length}`,
      ];
    }
    const nextRel = relPath ? `${relPath}[]` : "[]";
    return diffShapes(emulateShape[0], upstreamShape[0], nextRel, prefix, nullable, ignoreUpstream);
  }
  if (isPlainObject(emulateShape) && isPlainObject(upstreamShape)) {
    const diffs = [];
    for (const [key, val] of Object.entries(emulateShape)) {
      const nextRel = relPath ? `${relPath}.${key}` : key;
      if (!(key in upstreamShape)) {
        diffs.push(`${prefix}.${nextRel}: present in emulate (${JSON.stringify(val)}) but absent in upstream`);
        continue;
      }
      diffs.push(...diffShapes(val, upstreamShape[key], nextRel, prefix, nullable, ignoreUpstream));
    }
    for (const [key, val] of Object.entries(upstreamShape)) {
      const nextRel = relPath ? `${relPath}.${key}` : key;
      if (!(key in emulateShape) && !ignoreUpstream.has(nextRel)) {
        diffs.push(`${prefix}.${nextRel}: missing in emulate (upstream has ${JSON.stringify(val)})`);
      }
    }
    return diffs;
  }
  return [`${fullPath}: emulate has ${JSON.stringify(emulateShape)}, upstream has ${JSON.stringify(upstreamShape)}`];
}

/** Compares captured scenario steps from emulate against upstream and returns all mismatches. */
export function diffParityCaptures(emulateSteps, upstreamSteps) {
  const diffs = [];
  const names = new Set([...Object.keys(emulateSteps), ...Object.keys(upstreamSteps)]);
  for (const stepName of names) {
    const emu = emulateSteps[stepName];
    const up = upstreamSteps[stepName];
    if (!emu) {
      diffs.push(`${stepName}: missing from emulate capture`);
      continue;
    }
    if (!up) {
      diffs.push(`${stepName}: missing from upstream capture`);
      continue;
    }
    if (emu.status !== up.status) {
      diffs.push(`${stepName}.status: emulate=${emu.status}, upstream=${up.status}`);
    }
    if (emu.headers || up.headers) {
      const emuHeaders = emu.headers ?? {};
      const upHeaders = up.headers ?? {};
      for (const key of new Set([...Object.keys(emuHeaders), ...Object.keys(upHeaders)])) {
        if (emuHeaders[key] !== upHeaders[key]) {
          diffs.push(`${stepName}.headers.${key}: emulate=${emuHeaders[key]}, upstream=${upHeaders[key]}`);
        }
      }
    }
    if (emu.invariant !== undefined || up.invariant !== undefined) {
      if (canonicalJson(emu.invariant) !== canonicalJson(up.invariant)) {
        diffs.push(
          `${stepName}.invariant: emulate=${canonicalJson(emu.invariant)}, upstream=${canonicalJson(up.invariant)}`,
        );
      }
    }
    if (emu.shape !== undefined || up.shape !== undefined) {
      const nullable = new Set([...(emu.nullable ?? []), ...(up.nullable ?? [])]);
      const ignoreUpstream = new Set([...(emu.ignoreUpstream ?? []), ...(up.ignoreUpstream ?? [])]);
      diffs.push(
        ...diffShapes(emu.shape ?? "null", up.shape ?? "null", "", `${stepName}.body`, nullable, ignoreUpstream),
      );
    }
  }
  return diffs;
}

/** Registers a Vitest differential parity suite comparing emulate against its manifest-pinned upstream API. */
export function upstreamParityContract({
  describe,
  it,
  expect,
  packageJsonPath,
  snapshotPath,
  createLocalTarget,
  authHeaders,
  scenarios,
}) {
  const manifest = readUpstreamManifest(packageJsonPath);
  const liveToken = process.env[manifest.tokenEnv];
  const liveBaseUrl = ((manifest.urlEnv && process.env[manifest.urlEnv]) || manifest.baseUrl).replace(/\/+$/, "");
  const recordMode = process.env.EMULATE_PARITY_RECORD === "1";

  describe(`${manifest.name} upstream parity (${manifest.version})`, () => {
    it(
      "matches upstream behavior across parity scenarios",
      async () => {
        const hasSnapshot = Boolean(snapshotPath && existsSync(snapshotPath));
        if (!liveToken && !hasSnapshot) {
          throw new Error(
            `No upstream parity reference for ${manifest.name} (${manifest.version}): set ${manifest.tokenEnv} to diff live or record ${snapshotPath ?? "a snapshot"} with EMULATE_PARITY_RECORD=1.`,
          );
        }

        const localTarget = await createLocalTarget();
        const emulateResults = {};
        const upstreamResults = {};

        try {
          for (const scenario of scenarios) {
            emulateResults[scenario.name] = await scenario.run(localTarget);
          }

          if (liveToken) {
            const upstreamTarget = {
              baseUrl: liveBaseUrl,
              version: manifest.version,
              live: true,
              headers: authHeaders(liveToken),
            };
            for (const scenario of scenarios) {
              upstreamResults[scenario.name] = await scenario.run(upstreamTarget);
            }
            if (recordMode && snapshotPath) {
              mkdirSync(dirname(snapshotPath), { recursive: true });
              writeFileSync(
                snapshotPath,
                JSON.stringify(
                  {
                    package: manifest.name,
                    baseUrl: manifest.baseUrl,
                    version: manifest.version,
                    scenarios: upstreamResults,
                  },
                  null,
                  2,
                ) + "\n",
              );
            }
          } else {
            const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8"));
            expect(snapshot.version).toBe(manifest.version);
            Object.assign(upstreamResults, snapshot.scenarios ?? {});
          }

          const allDiffs = [];
          for (const scenario of scenarios) {
            const diffs = diffParityCaptures(emulateResults[scenario.name] ?? {}, upstreamResults[scenario.name] ?? {});
            for (const diff of diffs) {
              allDiffs.push(`[${scenario.name}] ${diff}`);
            }
          }
          expect(allDiffs).toEqual([]);
        } finally {
          await localTarget.close();
        }
      },
      liveToken ? 60_000 : 15_000,
    );
  });
}
