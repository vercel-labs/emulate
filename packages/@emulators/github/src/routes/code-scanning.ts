import { gunzipSync } from "node:zlib";
import type { AppEnv, Context, RouteContext } from "@emulators/core";
import { ApiError, parseJsonBody } from "@emulators/core";
import { getGitHubStore } from "../store.js";
import type { GitHubRepo } from "../entities.js";
import { generateSha, lookupRepo, timestamp } from "../helpers.js";
import { assertRepoPermission, assertRepoWrite, notFoundResponse, ownerLoginOf } from "../route-helpers.js";

/** GitHub caps a gzipped SARIF upload at 10 MiB and decompresses it in memory, so the emulator caps both. */
const MAX_GZIP_BYTES = 10 * 1024 * 1024;
/** Base64 grows 4 bytes for every 3, so a larger body cannot decode to an acceptable payload. */
const MAX_ENCODED_CHARS = Math.ceil((MAX_GZIP_BYTES * 4) / 3) + 4;
/** A SARIF document that expands past this is refused rather than buffered, which also defuses a gzip bomb. */
const MAX_DECOMPRESSED_BYTES = 25 * 1024 * 1024;

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;

const SARIF_VERSION = "2.1.0";

function invalidSarif(reason: string): ApiError {
  return new ApiError(400, `Invalid SARIF. ${reason}`);
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new ApiError(422, `Invalid request. "${field}" wasn't supplied.`);
  }
  return value.trim();
}

/**
 * Decodes the `sarif` field GitHub expects: base64 of a gzipped SARIF 2.1.0 document. Uploads the API cannot process
 * are refused up front with the status GitHub uses, so a scanning tool sees the same failure in the emulator that it
 * would see in production.
 */
function decodeSarif(encoded: string): void {
  if (encoded.length > MAX_ENCODED_CHARS) {
    throw new ApiError(413, "The SARIF file is too large.");
  }
  if (!BASE64_PATTERN.test(encoded)) {
    throw invalidSarif("The sarif field must be base64 encoded.");
  }

  const compressed = Buffer.from(encoded, "base64");
  if (compressed.byteLength === 0) throw invalidSarif("The sarif field is empty.");
  if (compressed.byteLength > MAX_GZIP_BYTES) {
    throw new ApiError(413, "The SARIF file is too large.");
  }

  let json: string;
  try {
    json = Buffer.from(gunzipSync(compressed, { maxOutputLength: MAX_DECOMPRESSED_BYTES })).toString("utf8");
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ERR_BUFFER_TOO_LARGE") {
      throw new ApiError(413, "The SARIF file is too large.");
    }
    throw invalidSarif("The sarif field must be gzipped.");
  }

  let document: unknown;
  try {
    document = JSON.parse(json);
  } catch {
    throw invalidSarif("The decompressed sarif field is not valid JSON.");
  }

  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw invalidSarif("The SARIF document must be an object.");
  }
  const sarif = document as Record<string, unknown>;
  if (sarif.version !== SARIF_VERSION) {
    throw invalidSarif(`The SARIF document must declare version ${SARIF_VERSION}.`);
  }
  const runs = sarif.runs;
  if (!Array.isArray(runs) || runs.length === 0) {
    throw invalidSarif("The SARIF document must contain at least one run.");
  }
  if (runs.some((run) => !run || typeof run !== "object" || Array.isArray(run))) {
    throw invalidSarif("Every run in the SARIF document must be an object.");
  }
}

export function codeScanningRoutes({ app, store, baseUrl }: RouteContext): void {
  const gh = getGitHubStore(store);

  const repoFor = (c: Context<AppEnv>): GitHubRepo => {
    const repo = lookupRepo(gh, c.req.param("owner")!, c.req.param("repo")!);
    if (!repo) throw notFoundResponse();
    return repo;
  };

  const sarifUrl = (repo: GitHubRepo, sarifId: string) =>
    `${baseUrl}/repos/${ownerLoginOf(gh, repo)}/${repo.name}/code-scanning/sarifs/${sarifId}`;

  app.post("/repos/:owner/:repo/code-scanning/sarifs", async (c) => {
    const repo = repoFor(c);
    // Installation tokens need security_events write. User tokens only need the repository to be readable, like the
    // other write routes that do not model classic scopes.
    assertRepoWrite(gh, c.get("authUser"), repo, "security_events");
    const body = await parseJsonBody(c);

    const commitSha = requiredString(body.commit_sha, "commit_sha");
    if (!COMMIT_SHA_PATTERN.test(commitSha)) {
      throw new ApiError(422, 'Invalid request. "commit_sha" is not a full commit SHA.');
    }
    const ref = requiredString(body.ref, "ref");
    const encoded = requiredString(body.sarif, "sarif");
    decodeSarif(encoded);

    // GitHub answers with an id and processes the analysis in the background. The emulator has no worker, so the
    // analysis is finished by the time the upload returns and the id is readable straight away. Ids are 40 hex
    // characters, the shape GitHub uses.
    const sarifId = generateSha();
    gh.codeScanningSarifs.insert({
      sarif_id: sarifId,
      repo_id: repo.id,
      commit_sha: commitSha.toLowerCase(),
      ref,
      uploaded_at: timestamp(),
      processing_status: "complete",
    });

    return c.json({ id: sarifId, url: sarifUrl(repo, sarifId) }, 202);
  });

  app.get("/repos/:owner/:repo/code-scanning/sarifs/:sarif_id", (c) => {
    const repo = repoFor(c);
    assertRepoPermission(gh, c.get("authUser"), repo, "security_events");
    const sarifId = c.req.param("sarif_id")!;
    const row = gh.codeScanningSarifs.findBy("repo_id", repo.id).find((item) => item.sarif_id === sarifId);
    if (!row) throw notFoundResponse();

    const complete = row.processing_status === "complete";
    return c.json({
      processing_status: row.processing_status,
      // GitHub links to the analyses the upload produced. Analyses and their alerts are not emulated, so the URL is
      // shaped like GitHub's and points at a route the emulator does not serve yet.
      analyses_url: complete
        ? `${baseUrl}/repos/${ownerLoginOf(gh, repo)}/${repo.name}/code-scanning/analyses?sarif_id=${row.sarif_id}`
        : null,
      errors: [],
    });
  });
}
