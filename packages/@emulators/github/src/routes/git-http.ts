import { createHash } from "node:crypto";
import { join } from "node:path";
import { deflateSync, gunzipSync } from "node:zlib";
import { ApiError, type AuthUser, type ContentfulStatusCode, type Context, type RouteContext } from "@emulators/core";
import type {
  GitHubBranch,
  GitHubCommit,
  GitHubRawGitObject,
  GitHubRef,
  GitHubRepo,
  GitHubTag,
  GitHubTree,
} from "../entities.js";
import {
  blobBytes,
  findOrCreateBlob,
  gitCommitContent,
  gitIdentityDate,
  resolveCommitUser,
  treeContent,
} from "../git-helpers.js";
import { formatRepo, formatUser, generateNodeId, lookupRepo, timestamp } from "../helpers.js";
import { getGitHubStore } from "../store.js";
import { hasWebhookListeners } from "../webhook-targets.js";
import { MAX_EXPANDED_DEPTH, MAX_PATH_BYTES, MAX_PATH_COMPONENT_BYTES, measurePath } from "../path-limits.js";
import type { GitHubStore } from "../store.js";
import {
  assertAuthenticatedActor,
  assertBranchUpdateAllowed,
  assertRepoContentsWrite,
  canReadRepoContents,
  conflictingRefName,
  ownerLoginOf,
} from "../route-helpers.js";

/**
 * Git smart HTTP (clone, fetch and push) over the emulator's in-memory objects.
 *
 * Every request mirrors the repository into a throwaway bare repository and runs the system git binary against it:
 * upload-pack serves reads and receive-pack accepts writes. A push is checked against the same store the REST API
 * writes to before any ref moves, then its refs and the objects they reach are imported with the digests git gave
 * them. Only branch and tag refs are mirrored, because those are the refs the REST API models.
 *
 * The process and filesystem work lives behind GitExecutor, which the Node entry injects. The browser entry leaves
 * it unset and serves the REST API only.
 */

const ZERO_SHA = "0".repeat(40);

/** How much a git request may carry. Every bound is in bytes except the object count. */
export interface GitTransportLimits {
  /** The largest request body, as sent. */
  maxRequestBytes: number;
  /** The largest single object a push may bring in, once expanded. */
  maxObjectBytes: number;
  /** The most bytes a push may bring in across all of its new objects, once expanded. */
  maxPushBytes: number;
  /** The most new objects one push may bring in. */
  maxPushObjects: number;
}

/** What an executor reports in stderr when it ends git because the output passed `maxOutputBytes`. */
export const OUTPUT_LIMIT_MESSAGE = "git output passed its size limit";

export const DEFAULT_GIT_TRANSPORT_LIMITS: GitTransportLimits = {
  maxRequestBytes: 64 * 1024 * 1024,
  maxObjectBytes: 50 * 1024 * 1024,
  maxPushBytes: 128 * 1024 * 1024,
  maxPushObjects: 200_000,
};
const FLUSH_PACKET = Buffer.from("0000");

type GitService = "git-upload-pack" | "git-receive-pack";
type GitObjectType = "blob" | "tree" | "commit" | "tag";

export interface GitRunOptions {
  input?: Buffer;
  /** The protocol version the client asked for in its Git-Protocol header. */
  protocol?: string;
  /** Ends git and fails the command once its output passes this many bytes, rather than buffering all of it. */
  maxOutputBytes?: number;
}

export interface GitCommandResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

/** The environment work the transport needs: a scratch directory and the git binary. */
export interface GitExecutor {
  createWorkspace(): Promise<string>;
  makeDirectory(path: string): Promise<void>;
  writeFile(path: string, data: Buffer): Promise<void>;
  removeTree(path: string): Promise<void>;
  run(args: string[], cwd: string, options?: GitRunOptions): Promise<GitCommandResult>;
}

interface RepositoryWorkspace {
  root: string;
  bareDir: string;
  /** The commits and tags the mirror's refs pointed at before git ran, which a push's new objects are measured from. */
  baseTips: string[];
}

interface Rejection {
  status: number;
  message: string;
}

interface PushCommand {
  old: string;
  new: string;
  ref: string;
}

interface ParsedIdentity {
  name: string;
  email: string;
  date: string;
}

interface StoredObject {
  type: GitObjectType;
  content: Buffer;
}

const GIT_TRANSPORT_ROUTES: Array<{ method: string; pattern: RegExp }> = [
  { method: "GET", pattern: /^\/([^/]+)\/([^/]+)\/info\/refs$/ },
  { method: "POST", pattern: /^\/([^/]+)\/([^/]+)\/git-upload-pack$/ },
  { method: "POST", pattern: /^\/([^/]+)\/([^/]+)\/git-receive-pack$/ },
];

/** True only for the three requests git itself makes with credentials, so other routes keep their own handling. */
export function isGitTransportRequest(method: string, path: string): boolean {
  const verb = method.toUpperCase();
  return GIT_TRANSPORT_ROUTES.some((route) => route.method === verb && route.pattern.test(path));
}

/** Reads the token a git client presents, from Basic, Bearer or token credentials. */
export function credentialToken(header: string): string | undefined {
  const value = header.trim();
  if (!value) return undefined;

  const basic = /^Basic\s+(.+)$/i.exec(value);
  if (basic) {
    const decoded = Buffer.from(basic[1], "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    if (separator < 0) return decoded || undefined;
    const user = decoded.slice(0, separator);
    const password = decoded.slice(separator + 1);
    if (!password || password === "x-oauth-basic") return user || undefined;
    return password;
  }

  const other = /^(Bearer|token)\s+(.+)$/i.exec(value);
  return other ? other[2].trim() || undefined : undefined;
}

/**
 * Git's own rules for a ref name, from check-ref-format. The name becomes a path below the mirror, so a name git
 * would refuse is refused here before anything is fetched, unpacked or stored.
 */
export function isValidGitRefName(ref: string): boolean {
  if (ref.length === 0 || ref.length > 255) return false;
  if (!ref.startsWith("refs/")) return false;
  if (ref.endsWith("/") || ref.endsWith(".") || ref.endsWith(".lock")) return false;
  if (ref.includes("//") || ref.includes("..") || ref.includes("@{")) return false;
  if (/[\u0000-\u0020\u007f~^:?*[\\]/.test(ref)) return false;
  const parts = ref.split("/");
  if (parts.length < 3) return false;
  return parts.every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"));
}

/** Only the ref kinds the REST API models are mirrored and persisted. */
function isMirroredRef(ref: string): boolean {
  return isValidGitRefName(ref) && (ref.startsWith("refs/heads/") || ref.startsWith("refs/tags/"));
}

/** A repository owner or name segment safe to use for a lookup. */
function isSafeSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 100 &&
    value !== "." &&
    value !== ".." &&
    !/[\u0000-\u001f\u007f/\\]/.test(value)
  );
}

function gitText(c: Context, status: number, message: string): Response {
  const headers: Record<string, string> = {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-cache",
  };
  if (status === 401) headers["WWW-Authenticate"] = 'Basic realm="GitHub"';
  return c.body(`${message}\n`, status as ContentfulStatusCode, headers);
}

function packetLine(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const length = (payload.byteLength + 4).toString(16).padStart(4, "0");
  return Buffer.concat([Buffer.from(length, "ascii"), payload]);
}

function objectSha(type: GitObjectType, content: Buffer): string {
  const header = Buffer.from(`${type} ${content.byteLength}\0`, "utf8");
  return createHash("sha1").update(header).update(content).digest("hex");
}

function tagContent(tag: GitHubTag): Buffer {
  const headers = [
    `object ${tag.object_sha}`,
    `type ${tag.object_type}`,
    `tag ${tag.tag}`,
    `tagger ${tag.tagger_name} <${tag.tagger_email}> ${gitIdentityDate(tag.tagger_date)}`,
  ];
  const message = tag.message.endsWith("\n") ? tag.message : `${tag.message}\n`;
  return Buffer.from(`${headers.join("\n")}\n\n${message}`, "utf8");
}

/** Runs at most `limit` workers at once, so a large repository does not exhaust open files. */
async function mapLimit<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

function rawObjectMap(gh: GitHubStore, repoId: number): Map<string, GitHubRawGitObject> {
  return new Map(gh.rawGitObjects.findBy("repo_id", repoId).map((object) => [object.sha, object]));
}

function storeRawObject(
  gh: GitHubStore,
  repoId: number,
  rawShas: Set<string>,
  type: GitObjectType,
  sha: string,
  content: Buffer,
): void {
  if (rawShas.has(sha)) return;
  rawShas.add(sha);
  gh.rawGitObjects.insert({
    repo_id: repoId,
    sha,
    type,
    content: content.toString("base64"),
    size: content.byteLength,
  } as Omit<GitHubRawGitObject, "id" | "created_at" | "updated_at">);
}

/**
 * The objects a clone of this repository receives. A pushed object whose exact bytes the REST projection cannot
 * reproduce, such as a signed commit, is served from its stored copy so its digest still matches the ref.
 */
function collectObjects(gh: GitHubStore, repoId: number): StoredObject[] {
  const raw = rawObjectMap(gh, repoId);
  const objects: StoredObject[] = [];

  for (const blob of gh.blobs.findBy("repo_id", repoId)) {
    objects.push({ type: "blob", content: blobBytes(blob) });
  }
  for (const tree of gh.trees.findBy("repo_id", repoId)) {
    const stored = raw.get(tree.sha);
    if (stored) {
      objects.push({ type: "tree", content: Buffer.from(stored.content, "base64") });
      continue;
    }
    try {
      objects.push({ type: "tree", content: treeContent(tree.tree) });
    } catch {
      // Skip a tree the emulator cannot encode rather than failing the whole request.
    }
  }
  for (const commit of gh.commits.findBy("repo_id", repoId)) {
    const stored = raw.get(commit.sha);
    if (stored) {
      objects.push({ type: "commit", content: Buffer.from(stored.content, "base64") });
      continue;
    }
    try {
      objects.push({ type: "commit", content: gitCommitContent(commitProjection(commit)) });
    } catch {
      // Skip a commit the emulator cannot encode rather than failing the whole request.
    }
  }
  for (const tag of gh.tags.findBy("repo_id", repoId)) {
    const stored = raw.get(tag.sha);
    if (stored) {
      objects.push({ type: "tag", content: Buffer.from(stored.content, "base64") });
      continue;
    }
    try {
      const content = tagContent(tag);
      // Tag objects created through the REST API carry a synthetic digest, so only a matching one can be served.
      if (objectSha("tag", content) === tag.sha) objects.push({ type: "tag", content });
    } catch {
      // Skip a tag the emulator cannot encode rather than failing the whole request.
    }
  }
  return objects;
}

function commitProjection(commit: GitHubCommit) {
  return {
    message: commit.message,
    author_name: commit.author_name,
    author_email: commit.author_email,
    author_date: commit.author_date,
    committer_name: commit.committer_name,
    committer_email: commit.committer_email,
    committer_date: commit.committer_date,
    tree_sha: commit.tree_sha,
    parent_shas: commit.parent_shas,
    user_id: commit.user_id,
  };
}

async function writeLooseObject(executor: GitExecutor, objectsDir: string, object: StoredObject): Promise<string> {
  const sha = objectSha(object.type, object.content);
  const directory = join(objectsDir, sha.slice(0, 2));
  await executor.makeDirectory(directory);
  await executor.writeFile(
    join(directory, sha.slice(2)),
    deflateSync(Buffer.concat([Buffer.from(`${object.type} ${object.content.byteLength}\0`, "utf8"), object.content])),
  );
  return sha;
}

/** Writes the refs whose objects the mirror holds, so a push never sees a ref it cannot resolve. */
async function writeRefs(
  gh: GitHubStore,
  repo: GitHubRepo,
  objects: Set<string>,
  bareDir: string,
  executor: GitExecutor,
): Promise<string[]> {
  const refs = new Map<string, string>();
  for (const row of gh.refs.findBy("repo_id", repo.id)) {
    if (!isMirroredRef(row.ref) || !objects.has(row.sha)) continue;
    refs.set(row.ref, row.sha);
  }
  for (const branch of gh.branches.findBy("repo_id", repo.id)) {
    const ref = `refs/heads/${branch.name}`;
    if (refs.has(ref) || !isMirroredRef(ref) || !objects.has(branch.sha)) continue;
    refs.set(ref, branch.sha);
  }

  await Promise.all(
    [...refs.entries()].map(async ([ref, sha]) => {
      const path = join(bareDir, ...ref.split("/"));
      await executor.makeDirectory(join(path, ".."));
      await executor.writeFile(path, Buffer.from(`${sha}\n`));
    }),
  );
  return [...new Set(refs.values())];
}

async function createWorkspace(
  gh: GitHubStore,
  repo: GitHubRepo,
  executor: GitExecutor,
  limits: GitTransportLimits,
): Promise<RepositoryWorkspace> {
  const root = await executor.createWorkspace();
  try {
    const bareDir = join(root, "repo.git");
    const objectsDir = join(bareDir, "objects");
    await executor.makeDirectory(objectsDir);
    await executor.makeDirectory(join(bareDir, "refs", "heads"));
    await executor.makeDirectory(join(bareDir, "refs", "tags"));
    const defaultBranch = isMirroredRef(`refs/heads/${repo.default_branch}`) ? repo.default_branch : "main";
    await executor.writeFile(join(bareDir, "HEAD"), Buffer.from(`ref: refs/heads/${defaultBranch}\n`));
    await executor.writeFile(
      join(bareDir, "config"),
      Buffer.from(
        [
          "[core]",
          "\trepositoryformatversion = 0",
          "\tbare = true",
          "\tfilemode = true",
          // A pushed pack is kept as sent rather than expanded into loose objects, and git refuses a larger one.
          "[receive]",
          "\tunpackLimit = 1",
          `\tmaxInputSize = ${limits.maxRequestBytes}`,
          "",
        ].join("\n"),
      ),
    );

    const objects = collectObjects(gh, repo.id);
    const shas = await mapLimit(objects, 32, (object) => writeLooseObject(executor, objectsDir, object));
    const baseTips = await writeRefs(gh, repo, new Set(shas), bareDir, executor);
    return { root, bareDir, baseTips };
  } catch (error) {
    await executor.removeTree(root);
    throw error;
  }
}

async function disposeWorkspace(executor: GitExecutor, workspace: RepositoryWorkspace): Promise<void> {
  await executor.removeTree(workspace.root);
}

/** Parses the command list a push starts with, or undefined when the request is not a well formed push. */
export function parseReceiveCommands(body: Buffer): PushCommand[] | undefined {
  const commands: PushCommand[] = [];
  let offset = 0;
  let first = true;

  while (offset + 4 <= body.byteLength) {
    const length = Number.parseInt(body.subarray(offset, offset + 4).toString("ascii"), 16);
    if (!Number.isFinite(length)) return undefined;
    offset += 4;
    if (length === 0) return commands;
    if (length < 5 || offset + length - 4 > body.byteLength) return undefined;

    const payload = body.subarray(offset, offset + length - 4);
    offset += length - 4;
    const nul = first ? payload.indexOf(0x00) : -1;
    first = false;
    const line = (nul >= 0 ? payload.subarray(0, nul) : payload).toString("utf8").replace(/\n$/, "");
    const [oldSha, newSha, ref] = line.split(" ");
    if (!oldSha || !newSha || !ref) return undefined;
    if (!/^[0-9a-f]{40}$/.test(oldSha) || !/^[0-9a-f]{40}$/.test(newSha)) return undefined;
    commands.push({ old: oldSha, new: newSha, ref });
  }
  return undefined;
}

/** Parses `Name <email> <epoch seconds> <utc offset>` into the ISO form the REST API stores. */
function parseIdentity(value: string | undefined): ParsedIdentity {
  if (!value) return { name: "", email: "", date: "" };
  const match = /^(.*) <([^>]*)> (\d+) ([+-]\d{4})$/.exec(value);
  if (!match) return { name: value, email: "", date: "" };
  const [, name, email, seconds, offset] = match;
  const sign = offset.startsWith("-") ? -1 : 1;
  const offsetSeconds = sign * (Number(offset.slice(1, 3)) * 3600 + Number(offset.slice(3, 5)) * 60);
  const local = new Date((Number(seconds) + offsetSeconds) * 1000).toISOString().slice(0, 19);
  return { name, email, date: `${local}${offset.slice(0, 3)}:${offset.slice(3)}` };
}

interface ParsedCommit {
  tree: string;
  parents: string[];
  author: ParsedIdentity;
  committer: ParsedIdentity;
  message: string;
}

function parseCommit(content: Buffer): ParsedCommit {
  const text = content.toString("utf8");
  const separator = text.indexOf("\n\n");
  const headerText = separator < 0 ? text : text.slice(0, separator);
  const body = separator < 0 ? "" : text.slice(separator + 2);
  let tree = "";
  const parents: string[] = [];
  let author: ParsedIdentity = { name: "", email: "", date: "" };
  let committer: ParsedIdentity = { name: "", email: "", date: "" };
  for (const line of headerText.split("\n")) {
    if (line.startsWith("tree ")) tree = line.slice(5);
    else if (line.startsWith("parent ")) parents.push(line.slice(7));
    else if (line.startsWith("author ")) author = parseIdentity(line.slice(7));
    else if (line.startsWith("committer ")) committer = parseIdentity(line.slice(10));
  }
  return { tree, parents, author, committer, message: body.endsWith("\n") ? body.slice(0, -1) : body };
}

function padMode(mode: string): string {
  return mode.length === 5 ? `0${mode}` : mode;
}

function parseTree(content: Buffer): GitHubTree["tree"] {
  const entries: GitHubTree["tree"] = [];
  let offset = 0;
  while (offset < content.length) {
    const space = content.indexOf(0x20, offset);
    if (space < 0) break;
    const nul = content.indexOf(0x00, space + 1);
    if (nul < 0) break;
    const mode = padMode(content.subarray(offset, space).toString("utf8"));
    const path = content.subarray(space + 1, nul).toString("utf8");
    const sha = content.subarray(nul + 1, nul + 21).toString("hex");
    offset = nul + 21;
    entries.push({ path, mode, type: mode === "040000" ? "tree" : mode === "160000" ? "commit" : "blob", sha });
  }
  return entries;
}

interface ParsedTag {
  object: string;
  type: string;
  tag: string;
  tagger: ParsedIdentity;
  message: string;
}

function parseTag(content: Buffer): ParsedTag {
  const text = content.toString("utf8");
  const separator = text.indexOf("\n\n");
  const headerText = separator < 0 ? text : text.slice(0, separator);
  const body = separator < 0 ? "" : text.slice(separator + 2);
  const parsed: ParsedTag = {
    object: "",
    type: "",
    tag: "",
    tagger: { name: "", email: "", date: "" },
    message: body.endsWith("\n") ? body.slice(0, -1) : body,
  };
  for (const line of headerText.split("\n")) {
    if (line.startsWith("object ")) parsed.object = line.slice(7);
    else if (line.startsWith("type ")) parsed.type = line.slice(5);
    else if (line.startsWith("tag ")) parsed.tag = line.slice(4);
    else if (line.startsWith("tagger ")) parsed.tagger = parseIdentity(line.slice(7));
  }
  return parsed;
}

/**
 * Imports one object, keeping the digest git gave it. The projection feeds the REST API, and when re-encoding it
 * would not reproduce the received bytes, those bytes are kept as well so a later clone serves the same object.
 */
function importObject(
  gh: GitHubStore,
  repoId: number,
  rawShas: Set<string>,
  sha: string,
  type: string,
  content: Buffer,
): void {
  switch (type) {
    case "blob": {
      findOrCreateBlob(gh, repoId, content);
      return;
    }
    case "tree": {
      const entries = parseTree(content);
      const row = gh.trees.insert({
        repo_id: repoId,
        sha,
        node_id: "",
        tree: entries,
        truncated: false,
      } as Omit<GitHubTree, "id" | "created_at" | "updated_at">);
      gh.trees.update(row.id, { node_id: generateNodeId("Tree", row.id) });
      if (objectSha("tree", treeContent(entries)) !== sha) storeRawObject(gh, repoId, rawShas, "tree", sha, content);
      return;
    }
    case "commit": {
      const commit = parseCommit(content);
      const row = gh.commits.insert({
        repo_id: repoId,
        sha,
        node_id: "",
        message: commit.message,
        author_name: commit.author.name,
        author_email: commit.author.email,
        author_date: commit.author.date,
        committer_name: commit.committer.name,
        committer_email: commit.committer.email,
        committer_date: commit.committer.date,
        tree_sha: commit.tree,
        parent_shas: commit.parents,
        user_id: resolveCommitUser(gh, commit.author.email)?.id ?? null,
      } as Omit<GitHubCommit, "id" | "created_at" | "updated_at">);
      gh.commits.update(row.id, { node_id: generateNodeId("Commit", row.id) });
      const saved = gh.commits.get(row.id)!;
      let reproduced = false;
      try {
        reproduced = objectSha("commit", gitCommitContent(commitProjection(saved))) === sha;
      } catch {
        reproduced = false;
      }
      if (!reproduced) storeRawObject(gh, repoId, rawShas, "commit", sha, content);
      return;
    }
    case "tag": {
      const tag = parseTag(content);
      const row = gh.tags.insert({
        repo_id: repoId,
        sha,
        node_id: "",
        tag: tag.tag,
        message: tag.message,
        tagger_name: tag.tagger.name,
        tagger_email: tag.tagger.email,
        tagger_date: tag.tagger.date,
        object_type: tag.type,
        object_sha: tag.object,
      } as Omit<GitHubTag, "id" | "created_at" | "updated_at">);
      gh.tags.update(row.id, { node_id: generateNodeId("Tag", row.id) });
      const saved = gh.tags.get(row.id)!;
      let reproduced = false;
      try {
        reproduced = objectSha("tag", tagContent(saved)) === sha;
      } catch {
        reproduced = false;
      }
      if (!reproduced) storeRawObject(gh, repoId, rawShas, "tag", sha, content);
      return;
    }
    default:
      return;
  }
}

function knownObjectShas(gh: GitHubStore, repoId: number): Set<string> {
  const shas = new Set<string>();
  for (const blob of gh.blobs.findBy("repo_id", repoId)) shas.add(blob.sha);
  for (const tree of gh.trees.findBy("repo_id", repoId)) shas.add(tree.sha);
  for (const commit of gh.commits.findBy("repo_id", repoId)) shas.add(commit.sha);
  for (const tag of gh.tags.findBy("repo_id", repoId)) shas.add(tag.sha);
  return shas;
}

function pushTooLarge(message: string): Rejection {
  return { status: 413, message };
}

/**
 * Imports the objects a push brought in that the store does not hold yet. Only objects reachable from the pushed
 * tips and not from the refs the mirror started with are read, and their expanded sizes are checked against the
 * limits before any content is read, so a small pack that expands to a very large object is refused without
 * being loaded.
 */
async function importObjects(
  gh: GitHubStore,
  repoId: number,
  workspace: RepositoryWorkspace,
  executor: GitExecutor,
  tips: string[],
  limits: GitTransportLimits,
): Promise<Rejection | undefined> {
  if (tips.length === 0) return undefined;
  const { bareDir } = workspace;
  const known = knownObjectShas(gh, repoId);
  const lineBytes = 41;
  const listing = await executor.run(["rev-list", "--objects", "--no-object-names", "--stdin"], bareDir, {
    input: Buffer.from([...tips, "--not", ...workspace.baseTips, ""].join("\n")),
    maxOutputBytes: (limits.maxPushObjects + known.size + 1) * lineBytes,
  });
  if (listing.code === null && listing.stderr.includes(OUTPUT_LIMIT_MESSAGE)) {
    return pushTooLarge(`A push may bring in at most ${limits.maxPushObjects} new objects.`);
  }
  if (listing.code !== 0) throw new Error(listing.stderr.trim() || "git rev-list failed");

  const pending: string[] = [];
  for (const line of listing.stdout.toString("utf8").split("\n")) {
    const sha = line.slice(0, 40);
    if (sha.length !== 40 || known.has(sha)) continue;
    known.add(sha);
    pending.push(sha);
  }
  if (pending.length === 0) return undefined;
  if (pending.length > limits.maxPushObjects) {
    return pushTooLarge(`A push may bring in at most ${limits.maxPushObjects} new objects.`);
  }

  const input = Buffer.from(`${pending.join("\n")}\n`);
  const check = await executor.run(["cat-file", "--batch-check"], bareDir, {
    input,
    maxOutputBytes: pending.length * 80,
  });
  if (check.code !== 0) throw new Error(check.stderr.trim() || "git cat-file failed");
  let total = 0;
  for (const line of check.stdout.toString("utf8").split("\n")) {
    if (!line) continue;
    const size = Number(line.split(" ")[2]);
    if (!Number.isFinite(size)) throw new Error(`git cat-file could not read an object: ${line}`);
    if (size > limits.maxObjectBytes) {
      return pushTooLarge(`A pushed object may be at most ${limits.maxObjectBytes} bytes; one is ${size} bytes.`);
    }
    total += size;
    if (total > limits.maxPushBytes) {
      return pushTooLarge(`A push may bring in at most ${limits.maxPushBytes} bytes of objects.`);
    }
  }

  const batch = await executor.run(["cat-file", "--batch"], bareDir, {
    input,
    maxOutputBytes: total + pending.length * 80,
  });
  if (batch.code !== 0) throw new Error(batch.stderr.trim() || "git cat-file failed");

  const rawShas = new Set(gh.rawGitObjects.findBy("repo_id", repoId).map((object) => object.sha));
  const output = batch.stdout;
  let offset = 0;
  while (offset < output.length) {
    const newline = output.indexOf(0x0a, offset);
    if (newline < 0) break;
    const header = output.subarray(offset, newline).toString("utf8");
    offset = newline + 1;
    const [sha, type, sizeText] = header.split(" ");
    const size = Number(sizeText);
    if (!sha || !type || !Number.isFinite(size)) continue;
    const content = output.subarray(offset, offset + size);
    offset += size + 1;
    importObject(gh, repoId, rawShas, sha, type, content);
  }
  return undefined;
}

function storeRefSha(gh: GitHubStore, repoId: number, ref: string): string {
  const row = gh.refs.findBy("repo_id", repoId).find((candidate) => candidate.ref === ref);
  if (row) return row.sha;
  if (ref.startsWith("refs/heads/")) {
    const name = ref.slice("refs/heads/".length);
    const branch = gh.branches.findBy("repo_id", repoId).find((candidate) => candidate.name === name);
    if (branch) return branch.sha;
  }
  return ZERO_SHA;
}

function syncBranch(gh: GitHubStore, repoId: number, ref: string, sha: string): void {
  if (!ref.startsWith("refs/heads/")) return;
  const name = ref.slice("refs/heads/".length);
  const branch = gh.branches.findBy("repo_id", repoId).find((candidate) => candidate.name === name);
  if (branch) {
    gh.branches.update(branch.id, { sha });
    return;
  }
  gh.branches.insert({ repo_id: repoId, name, sha, protected: false } as Omit<
    GitHubBranch,
    "id" | "created_at" | "updated_at"
  >);
}

function deleteBranch(gh: GitHubStore, repoId: number, ref: string): void {
  if (!ref.startsWith("refs/heads/")) return;
  const name = ref.slice("refs/heads/".length);
  const branch = gh.branches.findBy("repo_id", repoId).find((candidate) => candidate.name === name);
  if (branch) gh.branches.delete(branch.id);
}

function applyRef(gh: GitHubStore, repoId: number, ref: string, sha: string): void {
  const existing = gh.refs.findBy("repo_id", repoId).find((row) => row.ref === ref);
  if (existing) {
    if (existing.sha !== sha) gh.refs.update(existing.id, { sha });
  } else {
    const row = gh.refs.insert({ repo_id: repoId, ref, sha, node_id: "" } as Omit<
      GitHubRef,
      "id" | "created_at" | "updated_at"
    >);
    gh.refs.update(row.id, { node_id: generateNodeId("Ref", row.id) });
  }
  syncBranch(gh, repoId, ref, sha);
}

function removeRef(gh: GitHubStore, repoId: number, ref: string): void {
  const existing = gh.refs.findBy("repo_id", repoId).find((row) => row.ref === ref);
  if (existing) gh.refs.delete(existing.id);
  deleteBranch(gh, repoId, ref);
}

interface CommitShape {
  force: boolean;
  parentCount: number;
}

/** What the shared branch policy needs to know about the commits a push brings in. */
async function commitShape(
  executor: GitExecutor,
  bareDir: string,
  oldSha: string,
  newSha: string,
): Promise<CommitShape> {
  const parents = await executor.run(["rev-list", "--parents", "-n", "1", newSha], bareDir);
  if (parents.code !== 0) throw new Error(parents.stderr.trim() || "git could not read the pushed commit");
  const parentCount = Math.max(0, parents.stdout.toString("utf8").trim().split(" ").length - 1);

  let force = false;
  if (oldSha !== ZERO_SHA) {
    const ancestor = await executor.run(["merge-base", "--is-ancestor", oldSha, newSha], bareDir);
    force = ancestor.code !== 0;
  }
  return { force, parentCount };
}

/** The ref updates git itself carried out in the mirror. A command git refused, such as deleting HEAD, is left out. */
async function acceptedByGit(executor: GitExecutor, bareDir: string, commands: PushCommand[]): Promise<PushCommand[]> {
  const listing = await executor.run(
    ["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/tags"],
    bareDir,
  );
  if (listing.code !== 0) throw new Error(listing.stderr.trim() || "git for-each-ref failed");
  const mirror = new Map<string, string>();
  for (const line of listing.stdout.toString("utf8").split("\n")) {
    const space = line.indexOf(" ");
    if (space === 40) mirror.set(line.slice(space + 1), line.slice(0, space));
  }
  return commands.filter((command) =>
    command.new === ZERO_SHA ? !mirror.has(command.ref) : mirror.get(command.ref) === command.new,
  );
}

function staleRef(ref: string): Rejection {
  return { status: 409, message: `The ref ${ref} changed since it was advertised. Fetch and push again.` };
}

/**
 * Checks a push against the store as it is at this moment, in one synchronous step. The repository is read again
 * rather than taken from the start of the request, so a default branch, permission, archive or protection change
 * that landed while git ran applies to this push. A ref must still hold the value the client expected, the default
 * branch cannot be deleted, and every branch moves only the way the shared branch policy allows: the actor's bypass
 * and restrictions, required reviews, required checks on the pushed commit, signatures and linear history all come
 * from the same rules the REST API applies to a branch update.
 */
function pushRejection(
  gh: GitHubStore,
  repoId: number,
  user: AuthUser,
  changes: PushCommand[],
  shapes: Map<string, CommitShape>,
): Rejection | undefined {
  const repo = gh.repos.get(repoId);
  if (!repo) return { status: 404, message: "Repository not found." };
  const denied = authorize(gh, user, repo, "git-receive-pack");
  if (denied) return denied;

  for (const change of changes) {
    if (storeRefSha(gh, repo.id, change.ref) !== change.old) return staleRef(change.ref);
  }
  const removed = changes.filter((change) => change.new === ZERO_SHA).map((change) => change.ref);
  const created = changes.filter((change) => change.old === ZERO_SHA && change.new !== ZERO_SHA);
  for (const change of created) {
    const pending = created.filter((other) => other !== change).map((other) => other.ref);
    const existing = conflictingRefName(gh, repo.id, change.ref, { pending, removed });
    if (existing) return { status: 409, message: `Cannot create ${change.ref}: it conflicts with ${existing}.` };
  }

  const defaultRef = `refs/heads/${repo.default_branch}`;
  if (changes.some((change) => change.new === ZERO_SHA && change.ref === defaultRef)) {
    return { status: 422, message: "Cannot delete the default branch" };
  }

  try {
    const actor = assertAuthenticatedActor(gh, user);
    for (const change of changes) {
      if (!change.ref.startsWith("refs/heads/")) continue;
      const deletion = change.new === ZERO_SHA;
      const shape = shapes.get(change.ref) ?? { force: false, parentCount: 0 };
      assertBranchUpdateAllowed(gh, actor, repo, change.ref.slice("refs/heads/".length), {
        force: shape.force,
        parentCount: shape.parentCount,
        deletion,
        currentSha: change.old === ZERO_SHA ? undefined : change.old,
        targetSha: deletion ? undefined : change.new,
      });
    }
  } catch (error) {
    if (error instanceof ApiError) return { status: error.status, message: error.message };
    throw error;
  }
  return undefined;
}

/**
 * Applies the refs a push changed. Only updates git carried out are recorded. The whole push is checked before its
 * objects are imported, so a push the store refuses up front leaves nothing behind, and checked again once they are,
 * in the same synchronous step that persists the refs. That second check sees the pushed commits, which the linear
 * history rule walks, and any REST write that landed while git unpacked the pack, so a push never overwrites a
 * change it did not see.
 */
async function applyPush(args: {
  gh: GitHubStore;
  repo: GitHubRepo;
  user: AuthUser;
  executor: GitExecutor;
  workspace: RepositoryWorkspace;
  commands: PushCommand[];
  limits: GitTransportLimits;
}): Promise<Rejection | AppliedPush> {
  const { gh, repo, user, executor, workspace } = args;
  const nothing: AppliedPush = { applied: [], forced: new Set() };
  const requested = args.commands.filter((command) => command.old !== command.new);
  if (requested.length === 0) return nothing;

  // The command list was validated before git ran; persisting a ref runs the same check again.
  for (const change of requested) {
    if (!isMirroredRef(change.ref)) return { status: 422, message: `Unsupported ref name: ${change.ref}` };
  }

  // A ref that moved since it was advertised is a conflict for the client, even though git refused it too.
  for (const change of requested) {
    if (storeRefSha(gh, repo.id, change.ref) !== change.old) return staleRef(change.ref);
  }

  const changes = await acceptedByGit(executor, workspace.bareDir, requested);
  if (changes.length === 0) return nothing;

  const shapes = new Map<string, CommitShape>();
  for (const change of changes) {
    if (!change.ref.startsWith("refs/heads/") || change.new === ZERO_SHA) continue;
    shapes.set(change.ref, await commitShape(executor, workspace.bareDir, change.old, change.new));
  }

  const early = pushRejection(gh, repo.id, user, changes, shapes);
  if (early) return early;

  const tips = [...new Set(changes.filter((change) => change.new !== ZERO_SHA).map((change) => change.new))];
  const tooLarge = await importObjects(gh, repo.id, workspace, executor, tips, args.limits);
  if (tooLarge) return tooLarge;

  const late = pushRejection(gh, repo.id, user, changes, shapes);
  if (late) return late;
  for (const change of changes) {
    if (change.new === ZERO_SHA) removeRef(gh, repo.id, change.ref);
    else applyRef(gh, repo.id, change.ref, change.new);
  }
  gh.repos.update(repo.id, { pushed_at: timestamp() });
  const forced = new Set(changes.filter((change) => shapes.get(change.ref)?.force).map((change) => change.ref));
  return { applied: changes, forced };
}

interface AppliedPush {
  applied: PushCommand[];
  /** The refs this push moved to a commit that does not descend from the one they held. */
  forced: Set<string>;
}

/** The most commits one push event lists for a ref, the newest ones, as GitHub's event listing does. */
const MAX_PUSH_EVENT_COMMITS = 20;

/**
 * What building the events for one whole push may spend, however many refs it updates: commits listed, commits
 * walked to find them, tree entries compared for file lists and paths listed. Past it, lists are cut short.
 */
interface EventBudget {
  commits: number;
  walkedCommits: number;
  treeEntries: number;
  paths: number;
  /** Bytes of text the events may carry: listed paths, commit messages, and author and committer identities. */
  bytes: number;
}

const PUSH_EVENT_BUDGET: EventBudget = {
  commits: 200,
  walkedCommits: 50_000,
  treeEntries: 50_000,
  paths: 3_000,
  bytes: 1024 * 1024,
};

/** Charges text to the budget, cutting it to what is left, so the events of one push carry a bounded amount. */
function chargeText(budget: EventBudget, text: string): string {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= budget.bytes) {
    budget.bytes -= bytes;
    return text;
  }
  const kept = Buffer.from(text, "utf8")
    .subarray(0, Math.max(0, budget.bytes))
    .toString("utf8")
    .replace(/\uFFFD$/, "");
  budget.bytes = 0;
  return kept;
}

function shortRefName(ref: string): string {
  return ref.replace(/^refs\/(heads|tags)\//, "");
}

interface EventIndex {
  commits: Map<string, GitHubCommit>;
  trees: Map<string, GitHubTree>;
  tags: Map<string, GitHubTag>;
  budget: EventBudget;
  /** Commits each base reaches, walked once per push. */
  reached: Map<string, Set<string> | undefined>;
}

/** The commit a ref points at, following an annotated tag to the commit it names. */
function peeledCommit(index: EventIndex, sha: string): GitHubCommit | undefined {
  let current = sha;
  for (let depth = 0; depth < 10; depth++) {
    const commit = index.commits.get(current);
    if (commit) return commit;
    const tag = index.tags.get(current);
    if (!tag) return undefined;
    current = tag.object_sha;
  }
  return undefined;
}

interface FileChanges {
  added: string[];
  removed: string[];
  modified: string[];
}

/**
 * Compares two trees by entry, descending only into subtrees whose digests differ, so the work follows what a
 * commit changed rather than the size of the tree. Every path is held to the same component, length and depth
 * limits a tree walk applies, measured before it is joined, and every listed path is charged to the byte budget.
 * Returns false once a limit or the budget stops the compare, which leaves the lists cut short.
 */
function compareTrees(
  index: EventIndex,
  before: string | undefined,
  after: string | undefined,
  prefix: string,
  prefixBytes: number,
  prefixDepth: number,
  out: FileChanges,
): boolean {
  if (before === after) return true;
  const left = new Map((before ? (index.trees.get(before)?.tree ?? []) : []).map((entry) => [entry.path, entry]));
  const right = new Map((after ? (index.trees.get(after)?.tree ?? []) : []).map((entry) => [entry.path, entry]));
  const budget = index.budget;
  const list = (bucket: string[], path: string, bytes: number): boolean => {
    if (budget.paths <= 0 || budget.bytes < bytes) return false;
    budget.paths--;
    budget.bytes -= bytes;
    bucket.push(path);
    return true;
  };

  for (const name of new Set([...left.keys(), ...right.keys()])) {
    if (budget.treeEntries <= 0) return false;
    budget.treeEntries--;
    const was = left.get(name);
    const now = right.get(name);
    if (was && now && was.sha === now.sha && was.mode === now.mode) continue;

    const measured = measurePath(name);
    if (measured.longestComponent > MAX_PATH_COMPONENT_BYTES) return false;
    const pathBytes = prefix ? prefixBytes + measured.bytes : measured.bytes;
    if (pathBytes > MAX_PATH_BYTES) return false;
    const depth = prefixDepth + measured.depth + 1;
    if (depth > MAX_EXPANDED_DEPTH) return false;
    const path = `${prefix}${name}`;

    const wasTree = was?.type === "tree";
    const nowTree = now?.type === "tree";
    if (wasTree || nowTree) {
      const below = compareTrees(
        index,
        wasTree ? was.sha : undefined,
        nowTree ? now.sha : undefined,
        `${path}/`,
        pathBytes + 1,
        depth,
        out,
      );
      if (!below) return false;
      if (was && !wasTree && !list(out.removed, path, pathBytes)) return false;
      if (now && !nowTree && !list(out.added, path, pathBytes)) return false;
      continue;
    }
    if (!was) {
      if (!list(out.added, path, pathBytes)) return false;
    } else if (!now) {
      if (!list(out.removed, path, pathBytes)) return false;
    } else if (!list(out.modified, path, pathBytes)) return false;
  }
  return true;
}

/** The paths a commit adds, removes and modifies against its first parent, cut short when the budget is spent. */
function commitFileChanges(index: EventIndex, commit: GitHubCommit): FileChanges {
  const out: FileChanges = { added: [], removed: [], modified: [] };
  const parent = commit.parent_shas[0] ? index.commits.get(commit.parent_shas[0]) : undefined;
  compareTrees(index, parent?.tree_sha, commit.tree_sha, "", 0, 0, out);
  return out;
}

/** The commits a base reaches, or undefined when walking them would pass the budget. */
function reachedFrom(index: EventIndex, base: string): Set<string> | undefined {
  if (index.reached.has(base)) return index.reached.get(base);
  const reached = new Set<string>();
  const stack = [base];
  let complete = true;
  while (stack.length) {
    const sha = stack.pop()!;
    if (reached.has(sha)) continue;
    if (index.budget.walkedCommits <= 0) {
      complete = false;
      break;
    }
    index.budget.walkedCommits--;
    reached.add(sha);
    const commit = index.commits.get(sha);
    if (commit) stack.push(...commit.parent_shas);
  }
  const result = complete ? reached : undefined;
  index.reached.set(base, result);
  return result;
}

/**
 * The newest commits a ref update brings in, listed oldest first: those the new value reaches and the old one does
 * not. A new branch is measured against the default branch, so it lists only the commits the default branch does
 * not hold. The list is empty when walking the history for it would pass the budget.
 */
function introducedCommits(index: EventIndex, change: PushCommand, defaultSha: string | undefined): GitHubCommit[] {
  if (change.new === ZERO_SHA || !change.ref.startsWith("refs/heads/")) return [];
  const base = change.old !== ZERO_SHA ? change.old : defaultSha;
  const excluded = base ? reachedFrom(index, base) : new Set<string>();
  if (!excluded) return [];

  const found: GitHubCommit[] = [];
  const seen = new Set<string>();
  const pending = [change.new];
  while (pending.length) {
    const sha = pending.pop()!;
    if (seen.has(sha) || excluded.has(sha)) continue;
    if (index.budget.walkedCommits <= 0) return [];
    index.budget.walkedCommits--;
    seen.add(sha);
    const commit = index.commits.get(sha);
    if (!commit) continue;
    found.push(commit);
    pending.push(...commit.parent_shas);
  }
  const newest = found
    .sort((left, right) => left.committer_date.localeCompare(right.committer_date) || left.id - right.id)
    .slice(-MAX_PUSH_EVENT_COMMITS);
  const kept = newest.slice(Math.max(0, newest.length - index.budget.commits));
  index.budget.commits -= kept.length;
  return kept;
}

/**
 * Sends the events a push to GitHub sends once its refs are recorded: `push` for every ref it changed, `create` for
 * every branch or tag it created and `delete` for every one it deleted, through the same dispatcher as the REST API.
 * Nothing is built for an event nobody receives, and the commits and file lists of a push event share one budget
 * for the whole push.
 */
async function dispatchPushEvents(
  ctx: RouteContext,
  gh: GitHubStore,
  repoId: number,
  user: AuthUser,
  pushed: AppliedPush,
): Promise<void> {
  const repo = gh.repos.get(repoId);
  if (!repo || pushed.applied.length === 0) return;
  const { baseUrl, webhooks } = ctx;
  const owner = ownerLoginOf(gh, repo);
  const listens = (event: string) => hasWebhookListeners(gh, webhooks, event, owner, repo.name);
  const sendPush = listens("push");
  const sendCreate = pushed.applied.some((change) => change.old === ZERO_SHA) && listens("create");
  const sendDelete = pushed.applied.some((change) => change.new === ZERO_SHA) && listens("delete");
  if (!sendPush && !sendCreate && !sendDelete) return;

  const actor = assertAuthenticatedActor(gh, user);
  const repository = formatRepo(repo, gh, baseUrl);
  const sender = formatUser(actor, baseUrl);
  const htmlUrl = `${baseUrl}/${repo.full_name}`;

  if (sendPush) {
    const index: EventIndex = {
      commits: new Map(gh.commits.findBy("repo_id", repo.id).map((commit) => [commit.sha, commit])),
      trees: new Map(gh.trees.findBy("repo_id", repo.id).map((tree) => [tree.sha, tree])),
      tags: new Map(gh.tags.findBy("repo_id", repo.id).map((tag) => [tag.sha, tag])),
      budget: { ...PUSH_EVENT_BUDGET },
      reached: new Map(),
    };
    const defaultSha = gh.branches
      .findBy("repo_id", repo.id)
      .find((branch) => branch.name === repo.default_branch)?.sha;
    const describe = (commit: GitHubCommit) => ({
      id: commit.sha,
      tree_id: commit.tree_sha,
      distinct: true,
      message: chargeText(index.budget, commit.message),
      timestamp: commit.committer_date,
      url: `${htmlUrl}/commit/${commit.sha}`,
      author: {
        name: chargeText(index.budget, commit.author_name),
        email: chargeText(index.budget, commit.author_email),
      },
      committer: {
        name: chargeText(index.budget, commit.committer_name),
        email: chargeText(index.budget, commit.committer_email),
      },
      ...commitFileChanges(index, commit),
    });

    for (const change of pushed.applied) {
      const deleted = change.new === ZERO_SHA;
      const isDefault = change.ref === `refs/heads/${repo.default_branch}`;
      const listed = introducedCommits(index, change, isDefault ? undefined : defaultSha).map(describe);
      const head = deleted ? undefined : peeledCommit(index, change.new);
      await webhooks.dispatch(
        "push",
        undefined,
        {
          ref: change.ref,
          before: change.old,
          after: change.new,
          created: change.old === ZERO_SHA,
          deleted,
          forced: pushed.forced.has(change.ref),
          base_ref: null,
          compare: `${htmlUrl}/compare/${change.old.slice(0, 12)}...${change.new.slice(0, 12)}`,
          commits: listed,
          head_commit: head ? (listed.find((commit) => commit.id === head.sha) ?? describe(head)) : null,
          repository,
          pusher: { name: actor.login, email: actor.email },
          sender,
        },
        owner,
        repo.name,
      );
    }
  }

  for (const change of pushed.applied) {
    const created = change.old === ZERO_SHA;
    const deleted = change.new === ZERO_SHA;
    if ((created && !sendCreate) || (deleted && !sendDelete) || (!created && !deleted)) continue;
    await webhooks.dispatch(
      created ? "create" : "delete",
      undefined,
      {
        ref: shortRefName(change.ref),
        ref_type: change.ref.startsWith("refs/tags/") ? "tag" : "branch",
        ...(created ? { master_branch: repo.default_branch, description: repo.description } : {}),
        pusher_type: "user",
        repository,
        sender,
      },
      owner,
      repo.name,
    );
  }
}

/**
 * Reads a git request body. Git compresses a larger fetch request with gzip and says so in Content-Encoding, so
 * such a body is inflated before git sees it, with the same cap on its inflated size as on the body as sent.
 */
async function readRequestBody(c: Context, limit: number): Promise<{ body: Buffer } | Rejection> {
  const tooLarge: Rejection = { status: 413, message: "Request body is too large." };
  const declared = Number(c.req.header("Content-Length") ?? "0");
  if (Number.isFinite(declared) && declared > limit) return tooLarge;
  const encoding = (c.req.header("Content-Encoding") ?? "").trim().toLowerCase();
  if (encoding !== "" && encoding !== "identity" && encoding !== "gzip" && encoding !== "x-gzip") {
    return { status: 415, message: `Unsupported content encoding: ${encoding}` };
  }

  const raw = await readBodyLimited(c, limit);
  if (!raw) return tooLarge;
  if (encoding !== "gzip" && encoding !== "x-gzip") return { body: raw };
  try {
    return { body: gunzipSync(raw, { maxOutputLength: limit }) };
  } catch (error) {
    if (error instanceof RangeError || (error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") return tooLarge;
    return { status: 400, message: "The request body is not valid gzip." };
  }
}

/** Reads the request body, refusing it as soon as it passes the cap instead of buffering it whole. */
async function readBodyLimited(c: Context, limit: number): Promise<Buffer | undefined> {
  const stream = c.req.raw.body;
  if (!stream) return Buffer.alloc(0);

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The reader is already released when the body was cancelled.
    }
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

/**
 * The repository a path names. Git appends `.git` to the clone URL it is handed, so both spellings resolve to the
 * same repository.
 */
function targetRepo(ctx: RouteContext, c: Context): GitHubRepo | undefined {
  const owner = c.req.param("owner");
  const rawName = c.req.param("repo");
  if (!owner || !rawName || !isSafeSegment(owner)) return undefined;
  const name = rawName.replace(/\.git$/, "");
  if (!isSafeSegment(name)) return undefined;
  return lookupRepo(getGitHubStore(ctx.store), owner, name);
}

/**
 * Applies the REST API's visibility and permission rules. A caller who presents no credentials to a private
 * repository is asked for them, which is how git starts an authenticated exchange, and a caller who presents
 * credentials that cannot see the repository gets the same answer as a missing one.
 */
function authorize(
  gh: GitHubStore,
  user: AuthUser | undefined,
  repo: GitHubRepo,
  service: GitService,
): Rejection | undefined {
  const anonymousOutsider = !user && repo.private;
  if (service === "git-upload-pack") {
    if (canReadRepoContents(gh, user, repo)) return undefined;
    if (anonymousOutsider) return { status: 401, message: "Authentication required for this repository." };
    return { status: 404, message: "Repository not found." };
  }
  try {
    assertRepoContentsWrite(gh, user, repo);
    return undefined;
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    if (error.status === 401) return { status: 401, message: "Authentication required for pushes." };
    if (error.status === 404 && anonymousOutsider) {
      return { status: 401, message: "Authentication required for pushes." };
    }
    return { status: error.status, message: error.message };
  }
}

/**
 * Git speaks its own protocol version negotiation through this header. Forwarding the version the client asked for
 * keeps newer markers such as an unborn HEAD, which tells a clone of an empty repository which branch to check out.
 */
function requestedProtocol(c: Context): string | undefined {
  const header = c.req.header("Git-Protocol")?.trim();
  return header === "version=2" ? header : undefined;
}

async function handleInfoRefs(
  ctx: RouteContext,
  c: Context,
  service: GitService,
  executor: GitExecutor,
  limits: GitTransportLimits,
): Promise<Response> {
  const gh = getGitHubStore(ctx.store);
  const repo = targetRepo(ctx, c);
  if (!repo) return gitText(c, 404, "Repository not found.");

  const rejection = authorize(gh, c.get("authUser"), repo, service);
  if (rejection) return gitText(c, rejection.status, rejection.message);

  const workspace = await createWorkspace(gh, repo, executor, limits);
  try {
    const result = await executor.run(
      [
        service === "git-upload-pack" ? "upload-pack" : "receive-pack",
        "--stateless-rpc",
        "--advertise-refs",
        workspace.bareDir,
      ],
      workspace.bareDir,
      { protocol: requestedProtocol(c) },
    );
    if (result.code !== 0) return gitText(c, 500, result.stderr.trim() || "git advertise-refs failed");

    const body = Buffer.concat([packetLine(`# service=${service}\n`), FLUSH_PACKET, result.stdout]);
    return c.body(body, 200, {
      "Content-Type": `application/x-${service}-advertisement`,
      "Cache-Control": "no-cache",
    });
  } finally {
    await disposeWorkspace(executor, workspace);
  }
}

async function handleUploadPack(
  ctx: RouteContext,
  c: Context,
  executor: GitExecutor,
  limits: GitTransportLimits,
): Promise<Response> {
  const gh = getGitHubStore(ctx.store);
  const repo = targetRepo(ctx, c);
  if (!repo) return gitText(c, 404, "Repository not found.");

  const rejection = authorize(gh, c.get("authUser"), repo, "git-upload-pack");
  if (rejection) return gitText(c, rejection.status, rejection.message);

  const expected = "application/x-git-upload-pack-request";
  const contentType = (c.req.header("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
  if (contentType !== expected) return gitText(c, 415, `Expected ${expected} as the request content type.`);

  const read = await readRequestBody(c, limits.maxRequestBytes);
  if ("status" in read) return gitText(c, read.status, read.message);
  const { body } = read;

  const workspace = await createWorkspace(gh, repo, executor, limits);
  try {
    const result = await executor.run(["upload-pack", "--stateless-rpc", workspace.bareDir], workspace.bareDir, {
      input: body,
      protocol: requestedProtocol(c),
    });
    if (result.code !== 0) return gitText(c, 500, result.stderr.trim() || "git upload-pack failed");
    return c.body(result.stdout, 200, {
      "Content-Type": "application/x-git-upload-pack-result",
      "Cache-Control": "no-cache",
    });
  } finally {
    await disposeWorkspace(executor, workspace);
  }
}

async function handleReceivePack(
  ctx: RouteContext,
  c: Context,
  executor: GitExecutor,
  limits: GitTransportLimits,
): Promise<Response> {
  const gh = getGitHubStore(ctx.store);
  const repo = targetRepo(ctx, c);
  if (!repo) return gitText(c, 404, "Repository not found.");

  const user = c.get("authUser");
  const rejection = authorize(gh, user, repo, "git-receive-pack");
  if (rejection) return gitText(c, rejection.status, rejection.message);
  if (!user) return gitText(c, 401, "Authentication required for pushes.");

  const expected = "application/x-git-receive-pack-request";
  const contentType = (c.req.header("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
  if (contentType !== expected) return gitText(c, 415, `Expected ${expected} as the request content type.`);

  const read = await readRequestBody(c, limits.maxRequestBytes);
  if ("status" in read) return gitText(c, read.status, read.message);
  const { body } = read;

  const commands = parseReceiveCommands(body);
  if (!commands) return gitText(c, 400, "Malformed receive-pack request.");
  const unsupported = commands.find((command) => !isMirroredRef(command.ref));
  if (unsupported) return gitText(c, 422, `Unsupported ref name: ${unsupported.ref}`);

  const workspace = await createWorkspace(gh, repo, executor, limits);
  try {
    const result = await executor.run(["receive-pack", "--stateless-rpc", workspace.bareDir], workspace.bareDir, {
      input: body,
    });
    if (result.code !== 0) return gitText(c, 500, result.stderr.trim() || "git receive-pack failed");

    const outcome = await applyPush({ gh, repo, user, executor, workspace, commands, limits });
    if ("status" in outcome) return gitText(c, outcome.status, outcome.message);
    await dispatchPushEvents(ctx, gh, repo.id, user, outcome);

    return c.body(result.stdout, 200, {
      "Content-Type": "application/x-git-receive-pack-result",
      "Cache-Control": "no-cache",
    });
  } finally {
    await disposeWorkspace(executor, workspace);
  }
}

/**
 * Serves clone, fetch and push over Git smart HTTP at the same paths a GitHub remote uses. Reads follow the REST
 * API's repository visibility rules, writes follow its contents write rules including archived repositories, and a
 * token may arrive as a Basic credential, which is how git sends it.
 */
export function gitHttpRoutes(
  ctx: RouteContext,
  executor: GitExecutor | undefined,
  limits: Partial<GitTransportLimits> = {},
): void {
  if (!executor) return;
  const bounds: GitTransportLimits = { ...DEFAULT_GIT_TRANSPORT_LIMITS, ...limits };
  const { app } = ctx;

  app.get("/:owner/:repo/info/refs", (c) => {
    const service = c.req.query("service");
    if (service !== "git-upload-pack" && service !== "git-receive-pack") {
      return gitText(c, 400, "The dumb HTTP transport is not supported.");
    }
    return handleInfoRefs(ctx, c, service, executor, bounds);
  });

  app.post("/:owner/:repo/git-upload-pack", (c) => handleUploadPack(ctx, c, executor, bounds));
  app.post("/:owner/:repo/git-receive-pack", (c) => handleReceivePack(ctx, c, executor, bounds));
}
