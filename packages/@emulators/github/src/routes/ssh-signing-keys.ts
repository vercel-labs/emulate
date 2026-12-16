import type { AppEnv, AuthUser, Context, RouteContext } from "@emulators/core";
import { ApiError, parsePagination, setLinkHeader } from "@emulators/core";
import { assertAuthenticatedUser, notFoundResponse } from "../route-helpers.js";
import { getGitHubStore, type GitHubStore } from "../store.js";
import type { GitHubSshSigningKey, GitHubUser } from "../entities.js";
import { InvalidSshPublicKeyError, parseSshPublicKey, type ParsedSshPublicKey } from "../ssh-public-keys.js";

/** Upper bound for the raw JSON request body of `POST /user/ssh_signing_keys`. */
const MAX_BODY_BYTES = 32 * 1024;

const READ_SCOPES = ["admin:ssh_signing_key", "write:ssh_signing_key", "read:ssh_signing_key"];
const WRITE_SCOPES = ["admin:ssh_signing_key", "write:ssh_signing_key"];
/** Deletion is admin-only: GitHub's REST spec does not accept `write:ssh_signing_key` there. */
const DELETE_SCOPES = ["admin:ssh_signing_key"];

type SshSigningKeyAccess = "read" | "write" | "delete";

const ACCESS_SCOPES: Record<SshSigningKeyAccess, readonly string[]> = {
  read: READ_SCOPES,
  write: WRITE_SCOPES,
  delete: DELETE_SCOPES,
};

function authenticatedUser(gh: GitHubStore, authUser: AuthUser | undefined) {
  if (authUser?.installation) {
    throw new ApiError(403, "Resource not accessible by integration");
  }
  return assertAuthenticatedUser(gh, authUser);
}

function formatSshSigningKey(key: GitHubSshSigningKey) {
  const { id, key: publicKey, title, created_at } = key;
  return { id, key: publicKey, title, created_at };
}

/**
 * Resolves a user by login the way GitHub's REST API does, so `octocat` and `OctoCat` name the same account.
 */
function findUserByLogin(gh: GitHubStore, login: string): GitHubUser | undefined {
  const exact = gh.users.findOneBy("login", login);
  if (exact) return exact;
  const normalized = login.toLowerCase();
  return gh.users.all().find((user) => user.login.toLowerCase() === normalized);
}

function keysForUser(gh: GitHubStore, userId: number): GitHubSshSigningKey[] {
  return gh.sshSigningKeys.findBy("user_id", userId).sort((left, right) => right.id - left.id);
}

function validationError(field: string, code: string): ApiError {
  return new ApiError(422, "Validation Failed", [{ resource: "PublicKey", field, code }]);
}

function parseJsonBodyWithLimit(text: string): Record<string, unknown> {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ApiError(400, "Problems parsing JSON");
  }
  if (body && typeof body === "object" && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  return {};
}

/**
 * Reads a JSON request body, rejecting oversized payloads before parsing.
 *
 * The declared `Content-Length` is checked first when present, and the decoded byte length is checked again so a
 * chunked or mislabeled request cannot bypass the cap.
 */
async function readLimitedJsonBody(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  const declared = c.req.header("content-length");
  if (declared !== undefined && Number(declared) > MAX_BODY_BYTES) {
    throw new ApiError(413, "Request body too large");
  }
  let text: string;
  try {
    text = await c.req.text();
  } catch {
    throw new ApiError(400, "Problems parsing JSON");
  }
  if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) {
    throw new ApiError(413, "Request body too large");
  }
  if (text.trim() === "") {
    throw new ApiError(400, "Problems parsing JSON");
  }
  return parseJsonBodyWithLimit(text);
}

export function sshSigningKeysRoutes({ app, store }: RouteContext): void {
  const gh = getGitHubStore(store);

  // SSH signing key scopes follow GitHub's classic OAuth scopes: `write:ssh_signing_key` includes read access and
  // `admin:ssh_signing_key` includes both. Deletion is admin-only, matching the REST spec. Permissive mode keeps
  // accepting tokens without these scopes.
  function requireSshSigningKeyScope(c: Context<AppEnv>, access: SshSigningKeyAccess): void {
    if (store.getData<boolean>("github.strict_scopes") !== true) return;
    const allowed = ACCESS_SCOPES[access];
    const granted = c.get("authScopes") ?? [];
    if (allowed.some((scope) => granted.includes(scope))) return;
    throw new ApiError(
      403,
      `Must have at least one of the following scopes: ${allowed.map((scope) => `'${scope}'`).join(", ")}`,
    );
  }

  app.get("/user/ssh_signing_keys", (c) => {
    const user = authenticatedUser(gh, c.get("authUser"));
    requireSshSigningKeyScope(c, "read");
    const { page, per_page } = parsePagination(c);
    const keys = keysForUser(gh, user.id);
    setLinkHeader(c, keys.length, page, per_page);
    return c.json(keys.slice((page - 1) * per_page, page * per_page).map(formatSshSigningKey));
  });

  app.get("/users/:username/ssh_signing_keys", (c) => {
    const user = findUserByLogin(gh, c.req.param("username"));
    if (!user) {
      throw notFoundResponse();
    }
    const { page, per_page } = parsePagination(c);
    const keys = keysForUser(gh, user.id);
    setLinkHeader(c, keys.length, page, per_page);
    return c.json(keys.slice((page - 1) * per_page, page * per_page).map(formatSshSigningKey));
  });

  app.post("/user/ssh_signing_keys", async (c) => {
    const user = authenticatedUser(gh, c.get("authUser"));
    requireSshSigningKeyScope(c, "write");
    const body = await readLimitedJsonBody(c);
    const key = body.key;
    const title = body.title;
    if (typeof key !== "string") {
      throw validationError("key", "missing");
    }
    if (title !== undefined && typeof title !== "string") {
      throw validationError("title", "invalid");
    }

    let parsed: ParsedSshPublicKey;
    try {
      parsed = parseSshPublicKey(key);
    } catch (error) {
      if (error instanceof InvalidSshPublicKeyError) {
        throw validationError("key", "invalid");
      }
      throw error;
    }

    if (gh.sshSigningKeys.findOneBy("fingerprint", parsed.fingerprint)) {
      throw validationError("key", "already_exists");
    }

    const record = gh.sshSigningKeys.insert({
      user_id: user.id,
      fingerprint: parsed.fingerprint,
      key: parsed.key,
      title: title ?? "",
    });
    c.header("Location", `/user/ssh_signing_keys/${record.id}`);
    return c.json(formatSshSigningKey(record), 201);
  });

  app.get("/user/ssh_signing_keys/:ssh_signing_key_id", (c) => {
    const user = authenticatedUser(gh, c.get("authUser"));
    requireSshSigningKeyScope(c, "read");
    const key = gh.sshSigningKeys.get(Number(c.req.param("ssh_signing_key_id")));
    if (!key || key.user_id !== user.id) {
      throw notFoundResponse();
    }
    return c.json(formatSshSigningKey(key));
  });

  app.delete("/user/ssh_signing_keys/:ssh_signing_key_id", (c) => {
    const user = authenticatedUser(gh, c.get("authUser"));
    requireSshSigningKeyScope(c, "delete");
    const key = gh.sshSigningKeys.get(Number(c.req.param("ssh_signing_key_id")));
    if (!key || key.user_id !== user.id) {
      throw notFoundResponse();
    }
    gh.sshSigningKeys.delete(key.id);
    return c.body(null, 204);
  });
}
