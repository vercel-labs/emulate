import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeForJson(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : normalizeForJson(item)));
  }
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const normalized = normalizeForJson(value[key]);
    if (normalized !== undefined) {
      out[key] = normalized;
    }
  }
  return out;
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const entries = [];
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        entries.push(`${JSON.stringify(key)}:${canonicalJson(value[key])}`);
      }
    }
    return `{${entries.join(",")}}`;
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

/** Converts a JSON value into a normalized structural shape while preserving every distinct array item shape. */
export function describeShape(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return "number";
  if (typeof value === "string") {
    return ISO_DATETIME_RE.test(value) ? "iso-datetime" : "string";
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return [];
    const distinct = new Map();
    for (const item of value) {
      const shape = describeShape(item);
      distinct.set(canonicalJson(shape), shape);
    }
    return [...distinct.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, shape]) => shape);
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
    const diffs = new Set();
    for (const emuItem of emulateShape) {
      let best = null;
      for (const upItem of upstreamShape) {
        const candidate = diffShapes(emuItem, upItem, nextRel, prefix, nullable, ignoreUpstream);
        if (candidate.length === 0) {
          best = [];
          break;
        }
        if (best === null || candidate.length < best.length) {
          best = candidate;
        }
      }
      for (const d of best ?? []) diffs.add(d);
    }
    for (const upItem of upstreamShape) {
      let best = null;
      for (const emuItem of emulateShape) {
        const candidate = diffShapes(emuItem, upItem, nextRel, prefix, nullable, ignoreUpstream);
        if (candidate.length === 0) {
          best = [];
          break;
        }
        if (best === null || candidate.length < best.length) {
          best = candidate;
        }
      }
      for (const d of best ?? []) diffs.add(d);
    }
    return [...diffs];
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
  const normalizedEmulate = normalizeForJson(emulateSteps) ?? {};
  const normalizedUpstream = normalizeForJson(upstreamSteps) ?? {};
  const diffs = [];
  const names = new Set([...Object.keys(normalizedEmulate), ...Object.keys(normalizedUpstream)]);
  for (const stepName of names) {
    const emu = normalizedEmulate[stepName];
    const up = normalizedUpstream[stepName];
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

function assertAllowedLiveOrigin(manifest, liveBaseUrl) {
  const expectedOrigin = new URL(manifest.baseUrl).origin;
  const actualOrigin = new URL(liveBaseUrl).origin;
  if (actualOrigin !== expectedOrigin && process.env.EMULATE_PARITY_ALLOW_CUSTOM_ORIGIN !== "1") {
    throw new Error(
      `Refusing to send ${manifest.tokenEnv} to ${actualOrigin} (expected ${expectedOrigin}). Set EMULATE_PARITY_ALLOW_CUSTOM_ORIGIN=1 to explicitly allow a non-manifest origin.`,
    );
  }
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
  const timeoutMs = liveToken ? 60_000 : 15_000;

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
        if (liveToken) {
          assertAllowedLiveOrigin(manifest, liveBaseUrl);
        }

        const controller = new AbortController();
        const timer = setTimeout(
          () => controller.abort(new Error("Parity run timed out")),
          Math.max(1_000, timeoutMs - 500),
        );
        const localTarget = await createLocalTarget();
        const emulateResults = {};
        const upstreamResults = {};

        try {
          const activeLocal = { ...localTarget, signal: controller.signal };
          for (const scenario of scenarios) {
            emulateResults[scenario.name] = normalizeForJson(await scenario.run(activeLocal));
          }

          if (liveToken) {
            const upstreamTarget = {
              baseUrl: liveBaseUrl,
              version: manifest.version,
              live: true,
              headers: authHeaders(liveToken),
              signal: controller.signal,
            };
            for (const scenario of scenarios) {
              upstreamResults[scenario.name] = normalizeForJson(await scenario.run(upstreamTarget));
            }
            if (recordMode && snapshotPath) {
              mkdirSync(dirname(snapshotPath), { recursive: true });
              writeFileSync(
                snapshotPath,
                JSON.stringify(
                  {
                    package: manifest.name,
                    baseUrl: liveBaseUrl,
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
            expect(snapshot.package).toBe(manifest.name);
            expect(snapshot.baseUrl).toBe(manifest.baseUrl);
            expect(snapshot.version).toBe(manifest.version);
            Object.assign(upstreamResults, normalizeForJson(snapshot.scenarios ?? {}));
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
          clearTimeout(timer);
          controller.abort();
          await localTarget.close();
        }
      },
      timeoutMs,
    );
  });
}
