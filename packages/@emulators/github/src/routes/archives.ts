import { crc32, gzipSync } from "zlib";
import { ApiError } from "@emulators/core";
import type { AppEnv, Context, RouteContext } from "@emulators/core";
import { getGitHubStore } from "../store.js";
import type { GitHubStore } from "../store.js";
import type { GitHubCommit, GitHubRepo, GitHubTree } from "../entities.js";
import { lookupRepo } from "../helpers.js";
import { assertRepoContentsRead, notFoundResponse, ownerLoginOf } from "../route-helpers.js";
import { blobBytes, resolveRefToCommit } from "../git-helpers.js";
import {
  MAX_EXPANDED_DEPTH,
  MAX_EXPANDED_ENTRIES,
  MAX_EXPANDED_METADATA_BYTES,
  MAX_PATH_BYTES,
  MAX_PATH_COMPONENT_BYTES,
  measurePath,
} from "../path-limits.js";

type ArchiveFormat = "tarball" | "zipball";

interface ArchiveEntry {
  /** Slash separated path inside the archive. Directory paths end with "/". */
  path: string;
  /**
   * `path` encoded once as UTF-8. Sorting and the ZIP writer compare and emit this buffer, and the
   * tar writer reuses its byte length instead of measuring the string again.
   */
  nameBytes: Buffer;
  kind: "file" | "directory" | "symlink";
  /** Unix permission bits, for example 0o644 or 0o755. */
  mode: number;
  /** File bytes, or the link target for symlinks. Empty for directories. */
  data: Buffer;
}

/**
 * Builds an entry and encodes its path once, so sorting and the ZIP writer reuse the buffer and
 * the tar writer reuses its byte length.
 */
function archiveEntry(path: string, kind: ArchiveEntry["kind"], mode: number, data: Buffer): ArchiveEntry {
  return { path, nameBytes: Buffer.from(path, "utf8"), kind, mode, data };
}

const FORMATS: Record<ArchiveFormat, { segment: string; extension: string; contentType: string }> = {
  tarball: { segment: "legacy.tar.gz", extension: "tar.gz", contentType: "application/x-gzip" },
  zipball: { segment: "legacy.zip", extension: "zip", contentType: "application/zip" },
};

const EMPTY = Buffer.alloc(0);
const TAR_BLOCK = 512;
const TAR_RECORD = 10240;
const TAR_NAME_LENGTH = 100;
const TAR_PREFIX_LENGTH = 155;
/** Largest mtime the 11 octal digits of a ustar header hold: 2242-03-16T12:56:31Z. */
const TAR_MTIME_MAX = 0o77777777777;

// GitHub caps archive download work, and so does the emulator: a tree walk that expands
// without limits buffers every blob and can exhaust memory before a response exists.
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
/** ZIP local header and central directory record sizes, before the file name. */
const ZIP_LOCAL_RECORD_BYTES = 30;
const ZIP_CENTRAL_RECORD_BYTES = 46;
/**
 * Metadata one entry adds around its path in both formats: a ustar header, the pax header a
 * long path or link target needs, and the ZIP local and central records.
 */
const ENTRY_METADATA_OVERHEAD_BYTES = TAR_BLOCK * 2 + ZIP_LOCAL_RECORD_BYTES + ZIP_CENTRAL_RECORD_BYTES;
/** Copies of a name the formats keep: the pax record text, the ZIP local name, and the ZIP central name. */
const ENTRY_PATH_COPIES = 3;
/** A chain of symlinks counts as a loop once it runs this long, which mirrors the kernel. */
const SYMLINK_HOP_LIMIT = 40;
/** Largest link target the archive follows, in UTF-8 bytes. */
const MAX_SYMLINK_TARGET_BYTES = 1024;
/** Largest number of path segments a link target may hold. */
const MAX_SYMLINK_COMPONENTS = 64;
/** Segments one chain may walk, so a target of many segments cannot cost more than this to resolve. */
const MAX_SYMLINK_STEPS = 256;

const ENTRY_BUDGET_MESSAGE = `Repository tree has more than ${MAX_EXPANDED_ENTRIES} archive entries, so it cannot be archived`;
const DEPTH_BUDGET_MESSAGE = `Repository tree is deeper than ${MAX_EXPANDED_DEPTH} directories, so it cannot be archived`;
const BYTE_BUDGET_MESSAGE = `Repository tree holds more than ${MAX_ARCHIVE_BYTES} bytes of file content, so it cannot be archived`;
const COMPONENT_BUDGET_MESSAGE = `Repository tree holds a path component longer than ${MAX_PATH_COMPONENT_BYTES} bytes, so it cannot be archived`;
const PATH_BUDGET_MESSAGE = `Repository tree holds an archive path longer than ${MAX_PATH_BYTES} bytes, so it cannot be archived`;
const METADATA_BUDGET_MESSAGE = `Repository tree expands past ${MAX_EXPANDED_METADATA_BYTES / (1024 * 1024)} MiB of path metadata, so it cannot be archived`;

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const WINDOWS_ABSOLUTE_TARGET = /^[a-zA-Z]:/;

/**
 * GitHub names the archive root `<owner>-<repo>-<short sha>`. Reject any path that
 * could escape it, so a tree with hostile entry names cannot write outside the
 * extracted directory.
 */
function archiveSafePath(path: string): string | undefined {
  if (!path || path.includes("\0") || path.includes("\\")) return undefined;
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return undefined;
  return path;
}

function archivePrefix(repo: GitHubRepo, commit: GitHubCommit): string {
  return `${repo.full_name.replace(/\//g, "-")}-${commit.sha.slice(0, 7)}`;
}

/**
 * A symlink target that cannot leave the archive on its own: relative, without
 * control characters, backslashes, or a Windows drive prefix.
 */
function isArchiveRelativeTarget(target: string): boolean {
  if (!target || target.startsWith("/") || target.includes("\\")) return false;
  if (WINDOWS_ABSOLUTE_TARGET.test(target)) return false;
  return !CONTROL_CHARACTERS.test(target);
}

/** Link targets of a tree, indexed for both an exact and a case-insensitive lookup. */
interface SymlinkTargets {
  /** Archive path -> link target. */
  exact: Map<string, string>;
  /** Lowercased archive path -> link target, for the lookup macOS and Windows do. */
  folded: Map<string, string>;
  /** Lowercased paths that two links claim with different targets, so neither is followed. */
  ambiguous: Set<string>;
  /** Lowercased paths of links that were dropped, so a chain cannot lean on one of them. */
  omitted: Set<string>;
}

/**
 * Indexes the links that are still in the archive. The folded map lets a chain follow a link
 * whose path is spelled in another case, which is how extractors on a case-insensitive
 * filesystem resolve it, and the omitted set tells a chain that the link it reached was
 * dropped and would leave the chain dangling.
 */
function indexSymlinkTargets(links: Map<string, string>, omitted: Set<string>): SymlinkTargets {
  const targets: SymlinkTargets = { exact: new Map(links), folded: new Map(), ambiguous: new Set(), omitted };
  for (const [path, target] of links) {
    const key = path.toLowerCase();
    if (targets.ambiguous.has(key)) continue;
    const seen = targets.folded.get(key);
    if (seen === undefined) {
      targets.folded.set(key, target);
    } else if (seen !== target) {
      targets.folded.delete(key);
      targets.ambiguous.add(key);
    }
  }
  return targets;
}

/**
 * Resolves a symlink target the way an extractor would, following chained links in the
 * archive, and returns the archive path it lands on. A case-sensitive filesystem follows a
 * link only at its exact spelling, which is what `caseFolded` switches. Returns undefined
 * when the target climbs above the archive root, walks past the step budget, follows a chain
 * past the hop limit, or reaches a link that was dropped.
 */
function resolveSymlinkPath(
  linkPath: string,
  target: string,
  targets: SymlinkTargets,
  caseFolded: boolean,
): string | undefined {
  const resolved = linkPath.split("/");
  // Start in the directory that holds the link, never above the archive root entry.
  resolved.pop();
  // Keep the joined path in step with the segments, so a target of many segments costs one
  // concatenation per segment instead of a rebuild of the whole path.
  let prefix = resolved.join("/");
  // Read the target from the front by popping a reversed copy, so every segment costs the same.
  const pending = target.split("/").reverse();
  let hops = 0;
  let steps = 0;

  while (pending.length > 0) {
    if (++steps > MAX_SYMLINK_STEPS) return undefined;
    const segment = pending.pop()!;
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (resolved.length <= 1) return undefined;
      const leaving = resolved.pop()!;
      prefix = prefix.slice(0, prefix.length - leaving.length - 1);
      continue;
    }
    resolved.push(segment);
    prefix = `${prefix}/${segment}`;
    const key = prefix.toLowerCase();
    // A chain that reaches a path whose link was dropped would dangle, so it goes too.
    if (targets.omitted.has(key)) return undefined;
    // A path two links claim under one casing has no single target on a filesystem that
    // ignores case, so a chain through it cannot be shown to stay inside the root.
    const chained = caseFolded
      ? targets.ambiguous.has(key)
        ? undefined
        : (targets.exact.get(prefix) ?? targets.folded.get(key))
      : targets.exact.get(prefix);
    if (chained === undefined) continue;
    if (++hops > SYMLINK_HOP_LIMIT) return undefined;
    resolved.pop();
    prefix = prefix.slice(0, prefix.length - segment.length - 1);
    const chainedSegments = chained.split("/");
    for (let index = chainedSegments.length - 1; index >= 0; index -= 1) pending.push(chainedSegments[index]);
  }

  return prefix;
}

/**
 * A link is safe only when both extractors stay inside the archive root: the one on a
 * case-sensitive filesystem, which follows the exact spelling, and the one on a
 * case-insensitive filesystem, which follows any casing the archive holds.
 */
function staysInsideArchive(linkPath: string, target: string, targets: SymlinkTargets): boolean {
  return (
    resolveSymlinkPath(linkPath, target, targets, false) !== undefined &&
    resolveSymlinkPath(linkPath, target, targets, true) !== undefined
  );
}

/**
 * Reads a link target, or returns undefined when it is past the byte or segment budget. The
 * byte check runs on the stored bytes first, so a target over the budget is never decoded.
 */
function symlinkTarget(data: Buffer): string | undefined {
  if (data.byteLength > MAX_SYMLINK_TARGET_BYTES) return undefined;
  const target = data.toString("utf8");
  // Invalid UTF-8 decodes to replacement characters, which take more bytes than they replace.
  if (Buffer.byteLength(target, "utf8") > MAX_SYMLINK_TARGET_BYTES) return undefined;
  if (target.split("/").length > MAX_SYMLINK_COMPONENTS) return undefined;
  return target;
}

/**
 * Drops the symlinks that would write outside the extracted directory: absolute targets,
 * targets carrying control characters, targets past the byte or segment budget, and targets
 * that resolve outside the archive root under either casing, including through a chain of
 * symlinks. It runs on the entries that survive case collision pruning, so every chain is
 * judged against the links the archive really holds, and it repeats until the surviving set
 * stops changing, because dropping a link can strand the links that reach through it.
 * Relative links that stay inside the root are kept, as GitHub keeps them.
 */
function dropEscapingSymlinks(entries: ArchiveEntry[]): ArchiveEntry[] {
  const links = new Map<string, string>();
  const omitted = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== "symlink") continue;
    const target = symlinkTarget(entry.data);
    if (target === undefined) omitted.add(entry.path.toLowerCase());
    else links.set(entry.path, target);
  }

  // Every pass drops at least one link, and a chain reaches at most SYMLINK_HOP_LIMIT links,
  // so the loop settles in at most SYMLINK_HOP_LIMIT + 1 passes.
  for (;;) {
    const targets = indexSymlinkTargets(links, omitted);
    const escaping: string[] = [];
    for (const [path, target] of links) {
      if (!isArchiveRelativeTarget(target) || !staysInsideArchive(path, target, targets)) escaping.push(path);
    }
    if (escaping.length === 0) break;
    for (const path of escaping) {
      links.delete(path);
      omitted.add(path.toLowerCase());
    }
  }

  return entries.filter((entry) => entry.kind !== "symlink" || links.has(entry.path));
}

/** A tree entry that ends up as a file, a symlink, or a submodule in the archive. */
type TreeBlobEntry = { mode: string; type: "blob" | "commit"; sha: string; size?: number };

/**
 * Flattens the tree into full paths while enforcing the entry, depth, path, and path metadata
 * budgets as it expands. A tree may point at the same subtree from several paths, so the number
 * of paths grows with the number of reachable spellings instead of the number of stored trees,
 * and a walk that collects first and checks second can exhaust memory. Checking inside the walk
 * stops at the budget right away, and each name is measured once, in bytes and in components,
 * before the joined path exists, so a long or deep name is rejected before it is allocated. The
 * walk returns the path metadata it charged, so directory names generated from the retained
 * paths continue the same budget instead of starting a second one.
 */
function walkTreeWithinBudget(
  gh: GitHubStore,
  repoId: number,
  treeSha: string,
  rootBytes: number,
): { blobs: Map<string, TreeBlobEntry>; metadataBytes: number } {
  const trees = new Map<string, GitHubTree>(gh.trees.findBy("repo_id", repoId).map((tree) => [tree.sha, tree]));
  const blobs = new Map<string, TreeBlobEntry>();
  let visited = 0;
  // Path metadata the walk has expanded so far, in the copies both archive formats keep.
  let metadataBytes = 0;

  const walk = (sha: string, prefix: string, prefixBytes: number, prefixComponents: number, ancestors: Set<string>) => {
    // A subtree that is its own ancestor would walk forever.
    if (ancestors.has(sha)) return;
    const tree = trees.get(sha);
    if (!tree) return;
    const nextAncestors = new Set(ancestors).add(sha);
    for (const entry of tree.tree) {
      const measured = measurePath(entry.path);
      if (measured.longestComponent > MAX_PATH_COMPONENT_BYTES) throw new ApiError(422, COMPONENT_BUDGET_MESSAGE);
      const pathBytes = prefixBytes + 1 + measured.bytes;
      if (pathBytes > MAX_PATH_BYTES) throw new ApiError(422, PATH_BUDGET_MESSAGE);
      // A flat entry carries slashes of its own, so the components of the whole path are known
      // before the path is joined, not only from the number of subtree frames walked.
      const components = prefixComponents + measured.depth + 1;
      if (components > MAX_EXPANDED_DEPTH) throw new ApiError(422, DEPTH_BUDGET_MESSAGE);
      metadataBytes += pathBytes * ENTRY_PATH_COPIES + ENTRY_METADATA_OVERHEAD_BYTES;
      if (metadataBytes > MAX_EXPANDED_METADATA_BYTES) throw new ApiError(422, METADATA_BUDGET_MESSAGE);
      if (++visited > MAX_EXPANDED_ENTRIES) throw new ApiError(422, ENTRY_BUDGET_MESSAGE);
      const path = prefix ? `${prefix}/${entry.path}` : entry.path;
      if (entry.type === "tree") walk(entry.sha, path, pathBytes, components, nextAncestors);
      else blobs.set(path, { mode: entry.mode, type: entry.type, sha: entry.sha, size: entry.size });
    }
  };

  walk(treeSha, "", rootBytes, 0, new Set());
  return { blobs, metadataBytes };
}

function collectEntries(gh: GitHubStore, repo: GitHubRepo, commit: GitHubCommit, prefix: string): ArchiveEntry[] {
  // The archive root is generated rather than stored, so it is validated and charged on its own
  // before any entry measures a path from it.
  const root = measurePath(prefix);
  if (root.longestComponent > MAX_PATH_COMPONENT_BYTES) throw new ApiError(422, COMPONENT_BUDGET_MESSAGE);
  if (root.bytes > MAX_PATH_BYTES) throw new ApiError(422, PATH_BUDGET_MESSAGE);

  const walked = walkTreeWithinBudget(gh, repo.id, commit.tree_sha, root.bytes);
  const paths = walked.blobs;
  const blobs = new Map(gh.blobs.findBy("repo_id", repo.id).map((blob) => [blob.sha, blob]));
  const entries = new Map<string, ArchiveEntry>();
  const directories = new Set<string>();
  let totalBytes = 0;
  // The walk's path metadata continues here, so generated directory names count against the same
  // budget. A path can name a parent that was admitted already; the lookup rejects it before
  // anything is measured or retained, and the entry and depth budgets bound how many names one
  // retained path can carry, so a repeated parent cannot drive work past those limits.
  let metadataBytes = walked.metadataBytes;

  const addDirectory = (path: string) => {
    if (directories.has(path)) return;
    const name = `${path}/`;
    const measured = measurePath(name);
    // The emitted name carries the trailing slash, so its length is what the limits measure.
    if (measured.longestComponent > MAX_PATH_COMPONENT_BYTES) throw new ApiError(422, COMPONENT_BUDGET_MESSAGE);
    if (measured.bytes > MAX_PATH_BYTES) throw new ApiError(422, PATH_BUDGET_MESSAGE);
    if (entries.size >= MAX_EXPANDED_ENTRIES) throw new ApiError(422, ENTRY_BUDGET_MESSAGE);
    metadataBytes += measured.bytes * ENTRY_PATH_COPIES + ENTRY_METADATA_OVERHEAD_BYTES;
    if (metadataBytes > MAX_EXPANDED_METADATA_BYTES) throw new ApiError(422, METADATA_BUDGET_MESSAGE);
    directories.add(path);
    entries.set(name, archiveEntry(name, "directory", 0o755, EMPTY));
  };

  // Directories come from the archive-safe paths themselves, so a rejected path
  // cannot leave a parent directory behind.
  addDirectory(prefix);
  for (const path of paths.keys()) {
    const safe = archiveSafePath(path);
    if (!safe) continue;
    // Each parent is admitted from the path itself, without building a segment array first.
    for (let slash = safe.indexOf("/"); slash !== -1; slash = safe.indexOf("/", slash + 1)) {
      addDirectory(`${prefix}/${safe.slice(0, slash)}`);
    }
  }

  for (const [path, entry] of paths) {
    const safe = archiveSafePath(path);
    if (!safe) continue;
    const archivePath = `${prefix}/${safe}`;
    if (entry.type === "commit" || entry.mode === "160000") {
      // Submodules are empty directories in a git archive.
      addDirectory(archivePath);
      continue;
    }
    const blob = blobs.get(entry.sha);
    if (!blob) continue;
    const data = blobBytes(blob);
    totalBytes += data.byteLength;
    if (totalBytes > MAX_ARCHIVE_BYTES) throw new ApiError(413, BYTE_BUDGET_MESSAGE);
    if (entries.size >= MAX_EXPANDED_ENTRIES) throw new ApiError(422, ENTRY_BUDGET_MESSAGE);
    entries.set(
      archivePath,
      entry.mode === "120000"
        ? archiveEntry(archivePath, "symlink", 0o777, data)
        : archiveEntry(archivePath, "file", entry.mode === "100755" ? 0o755 : 0o644, data),
    );
  }

  // A path pair that collides on a case-insensitive filesystem cannot both be extracted, so
  // the survivor is settled first: a link that only stays inside the root through a colliding
  // spelling must not outlive the entry it leaned on.
  const pruned = dropCaseCollisions(sortEntries([...entries.values()]));
  return dropSymlinkChildren(sanitizeEntries(dropEscapingSymlinks(pruned)));
}

/**
 * Sorts entries by the byte order of their paths, which keeps collision winners stable. Every
 * entry carries its path encoded once, so a comparison compares two buffers and allocates nothing.
 */
function sortEntries(entries: ArchiveEntry[]): ArchiveEntry[] {
  return entries.sort((left, right) => Buffer.compare(left.nameBytes, right.nameBytes));
}

/**
 * Drops the entries that would overwrite a file with a directory. Git cannot represent that
 * shape, but the emulator's tree API accepts flat paths, so the archive enforces it. It runs
 * after symlink validation, so a link that leaves the archive does not shadow the directory
 * of the same name.
 */
function sanitizeEntries(entries: ArchiveEntry[]): ArchiveEntry[] {
  const parents = new Set<string>();
  for (const entry of entries) {
    const segments = entry.path.replace(/\/$/, "").split("/");
    for (let index = 1; index < segments.length; index++) parents.add(segments.slice(0, index).join("/"));
  }

  // A path that holds other paths wins over a file of the same name.
  const shadows = new Set(
    entries
      .filter((entry) => entry.kind === "file" && parents.has(entry.path.replace(/\/$/, "")))
      .map((entry) => entry.path.replace(/\/$/, "")),
  );
  const files = new Set(
    entries
      .filter((entry) => entry.kind !== "directory" && !shadows.has(entry.path.replace(/\/$/, "")))
      .map((entry) => entry.path.replace(/\/$/, "")),
  );

  const kept = entries.filter((entry) => {
    const path = entry.path.replace(/\/$/, "");
    if (entry.kind !== "directory" && shadows.has(path)) return false;
    if (entry.kind === "directory" && files.has(path)) return false;
    return true;
  });
  return sortEntries(kept);
}

/**
 * Drops the entries that would extract through a symlink, since extracting through a link
 * could write outside the archive even when the link itself stays inside. A symlink keeps
 * its own entry, so it has to be settled after the links that survive validation.
 */
function dropSymlinkChildren(entries: ArchiveEntry[]): ArchiveEntry[] {
  const symlinks = new Set(entries.filter((entry) => entry.kind === "symlink").map((entry) => entry.path));
  return entries.filter((entry) => {
    const segments = entry.path.replace(/\/$/, "").split("/");
    for (let index = 1; index < segments.length; index++) {
      if (symlinks.has(segments.slice(0, index).join("/"))) return false;
    }
    return true;
  });
}

/**
 * Keeps the first entry of any path pair that collides on a case-insensitive
 * filesystem, checking every parent component too, so the tar and zip archives of
 * one tree hold the same entries. Entries arrive sorted, so the winner is stable.
 */
function dropCaseCollisions(entries: ArchiveEntry[]): ArchiveEntry[] {
  const known = new Map<string, string>();
  return entries.filter((entry) => {
    const segments = entry.path.replace(/\/$/, "").split("/");
    const components = segments.map((_, index) => segments.slice(0, index + 1).join("/"));
    const collides = components.some((component) => {
      const existing = known.get(component.toLowerCase());
      return existing !== undefined && existing !== component;
    });
    if (collides) return false;
    for (const component of components) known.set(component.toLowerCase(), component);
    return true;
  });
}

function tarSeconds(mtime: Date): number {
  const milliseconds = mtime.getTime();
  return Number.isFinite(milliseconds) ? Math.floor(milliseconds / 1000) : 0;
}

/** Clamps a timestamp to the range a ustar header can write. */
function tarHeaderSeconds(seconds: number): number {
  return Math.min(TAR_MTIME_MAX, Math.max(0, seconds));
}

function padToBlock(data: Buffer): Buffer {
  const remainder = data.byteLength % TAR_BLOCK;
  return remainder === 0 ? data : Buffer.concat([data, Buffer.alloc(TAR_BLOCK - remainder)]);
}

function writeOctal(header: Buffer, offset: number, length: number, value: number): void {
  header.write(value.toString(8).padStart(length - 1, "0"), offset, length - 1, "ascii");
}

interface TarHeaderFields {
  name: string;
  prefix?: string;
  mode: number;
  size: number;
  mtime: number;
  typeflag: "0" | "2" | "5" | "x";
  linkname?: string;
}

function tarHeader(fields: TarHeaderFields): Buffer {
  const header = Buffer.alloc(TAR_BLOCK);
  header.write(fields.name, 0, TAR_NAME_LENGTH, "utf8");
  writeOctal(header, 100, 8, fields.mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, fields.size);
  writeOctal(header, 136, 12, fields.mtime);
  header.write(fields.typeflag, 156, 1, "ascii");
  header.write(fields.linkname ?? "", 157, TAR_NAME_LENGTH, "utf8");
  header.write("ustar", 257, 5, "ascii");
  header.write("00", 263, 2, "ascii");
  header.write("root", 265, 32, "utf8");
  header.write("root", 297, 32, "utf8");
  if (fields.prefix) header.write(fields.prefix, 345, TAR_PREFIX_LENGTH, "utf8");

  header.fill(0x20, 148, 156);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, "0"), 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

/** Split a long path across the ustar name and prefix fields, when it fits. */
function splitTarName(path: string, pathBytes: number): { name: string; prefix: string } | undefined {
  if (pathBytes <= TAR_NAME_LENGTH) return { name: path, prefix: "" };
  for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
    const prefix = path.slice(0, slash);
    const name = path.slice(slash + 1);
    if (!name) continue;
    if (Buffer.byteLength(prefix, "utf8") <= TAR_PREFIX_LENGTH && Buffer.byteLength(name, "utf8") <= TAR_NAME_LENGTH) {
      return { name, prefix };
    }
  }
  return undefined;
}

/** A pax extended header record: its leading length counts itself. */
function paxRecord(key: string, value: string): Buffer {
  const payload = ` ${key}=${value}\n`;
  const payloadLength = Buffer.byteLength(payload, "utf8");
  let total = payloadLength + 1;
  for (;;) {
    const next = String(total).length + payloadLength;
    if (next === total) break;
    total = next;
  }
  return Buffer.from(`${total}${payload}`, "utf8");
}

function tarEntry(entry: ArchiveEntry, mtime: number): Buffer[] {
  const typeflag = entry.kind === "directory" ? "5" : entry.kind === "symlink" ? "2" : "0";
  const data = entry.kind === "file" ? entry.data : EMPTY;
  const linkname = entry.kind === "symlink" ? entry.data.toString("utf8") : "";
  const split = splitTarName(entry.path, entry.nameBytes.byteLength);

  const records: Buffer[] = [];
  if (!split) records.push(paxRecord("path", entry.path));
  if (Buffer.byteLength(linkname, "utf8") > TAR_NAME_LENGTH) records.push(paxRecord("linkpath", linkname));
  // The ustar mtime holds 11 octal digits. A commit timestamp outside that range, or
  // a negative one, travels in a pax extended header while the ustar header keeps a
  // clamped fallback, so a far future commit cannot truncate or overflow the field.
  const outOfRange = mtime < 0 || mtime > TAR_MTIME_MAX;
  if (outOfRange) records.push(paxRecord("mtime", String(mtime)));
  const headerMtime = tarHeaderSeconds(mtime);

  const blocks: Buffer[] = [];
  if (records.length > 0) {
    const pax = Buffer.concat(records);
    blocks.push(
      tarHeader({ name: "PaxHeaders", mode: 0o644, size: pax.byteLength, mtime: headerMtime, typeflag: "x" }),
      padToBlock(pax),
    );
  }
  blocks.push(
    tarHeader({
      name: split?.name ?? entry.path,
      prefix: split?.prefix,
      mode: entry.mode,
      size: data.byteLength,
      mtime: headerMtime,
      typeflag,
      linkname,
    }),
  );
  if (data.byteLength > 0) blocks.push(padToBlock(data));
  return blocks;
}

/** Gzipped POSIX ustar archive. Paths too long for ustar use pax extended headers. */
function createTarball(entries: ArchiveEntry[], mtime: Date): Buffer {
  const seconds = tarSeconds(mtime);
  const blocks: Buffer[] = [];
  for (const entry of entries) blocks.push(...tarEntry(entry, seconds));
  blocks.push(Buffer.alloc(TAR_BLOCK * 2));

  const tar = Buffer.concat(blocks);
  const remainder = tar.byteLength % TAR_RECORD;
  const padded = remainder === 0 ? tar : Buffer.concat([tar, Buffer.alloc(TAR_RECORD - remainder)]);
  return gzipSync(padded, { level: 9 });
}

/** DOS timestamps hold years 1980 to 2107 and even seconds. */
const DOS_DATE_MIN = Date.UTC(1980, 0, 1, 0, 0, 0);
const DOS_DATE_MAX = Date.UTC(2107, 11, 31, 23, 59, 58);

function dosDateTime(date: Date): { time: number; date: number } {
  const milliseconds = date.getTime();
  // Clamp before reading the parts: a commit dated before 1980 or after 2107 would
  // put a negative or 8 bit year into the packed fields and overflow the write.
  const clamped = Number.isFinite(milliseconds)
    ? Math.min(DOS_DATE_MAX, Math.max(DOS_DATE_MIN, milliseconds))
    : DOS_DATE_MIN;
  const valid = new Date(clamped);
  return {
    time: (valid.getUTCHours() << 11) | (valid.getUTCMinutes() << 5) | (valid.getUTCSeconds() >> 1),
    date: ((valid.getUTCFullYear() - 1980) << 9) | ((valid.getUTCMonth() + 1) << 5) | valid.getUTCDate(),
  };
}

const ZIP_LOCAL_HEADER = 0x04034b50;
const ZIP_CENTRAL_HEADER = 0x02014b50;
const ZIP_END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const ZIP_VERSION = 20;
const ZIP_MADE_BY_UNIX = (3 << 8) | ZIP_VERSION;
const ZIP_UTF8_NAMES = 0x0800;
const ZIP_DIRECTORY_ATTRIBUTE = 0x10;
const ZIP32_MAX = 0xffffffff;
const ZIP32_FIELD_MAX = 0xffff;

interface Zip32EntrySize {
  path: string;
  /** Stored size in bytes; symlinks store their target text. */
  size: number;
}

/**
 * Checks the ZIP32 field limits before a single buffer is allocated. File names,
 * the entry count, every size, and every offset are 16 or 32 bits wide, and writing
 * a value past the field throws a RangeError once the buffers already exist.
 */
export function assertZip32Bounds(entries: Zip32EntrySize[]): void {
  if (entries.length > ZIP32_FIELD_MAX) {
    throw new ApiError(
      422,
      `Archive has ${entries.length} entries, more than the ${ZIP32_FIELD_MAX} a ZIP32 archive holds`,
    );
  }

  let offset = 0;
  let centralSize = 0;
  for (const entry of entries) {
    const nameLength = Buffer.byteLength(entry.path, "utf8");
    if (nameLength > ZIP32_FIELD_MAX) {
      throw new ApiError(
        422,
        `Archive entry path is ${nameLength} bytes, longer than the ${ZIP32_FIELD_MAX} a ZIP32 file name holds`,
      );
    }
    if (entry.size >= ZIP32_MAX) {
      throw new ApiError(422, `Archive entry is ${entry.size} bytes, larger than a ZIP32 archive records`);
    }
    if (offset >= ZIP32_MAX) {
      throw new ApiError(422, `Archive grows past the ZIP32 offset limit of ${ZIP32_MAX} bytes`);
    }
    centralSize += 46 + nameLength;
    if (centralSize >= ZIP32_MAX) {
      throw new ApiError(422, `Archive central directory grows past the ZIP32 offset limit of ${ZIP32_MAX} bytes`);
    }
    offset += 30 + nameLength + entry.size;
  }
  if (offset >= ZIP32_MAX) {
    throw new ApiError(422, `Archive grows past the ZIP32 offset limit of ${ZIP32_MAX} bytes`);
  }
}

/**
 * Zip archive with stored entries and Unix modes in the external attributes, like
 * `git archive --format=zip`. Zip64 is not supported.
 */
function createZipball(entries: ArchiveEntry[], mtime: Date): Buffer {
  assertZip32Bounds(
    entries.map((entry) => ({ path: entry.path, size: entry.kind === "directory" ? 0 : entry.data.byteLength })),
  );
  const { time, date } = dosDateTime(mtime);
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = entry.nameBytes;
    const data = entry.kind === "directory" ? EMPTY : entry.data;
    const checksum = crc32(data);
    const typeBits = entry.kind === "directory" ? 0o040000 : entry.kind === "symlink" ? 0o120000 : 0o100000;
    const external =
      (((typeBits | entry.mode) << 16) | (entry.kind === "directory" ? ZIP_DIRECTORY_ATTRIBUTE : 0)) >>> 0;

    const local = Buffer.alloc(ZIP_LOCAL_RECORD_BYTES);
    local.writeUInt32LE(ZIP_LOCAL_HEADER, 0);
    local.writeUInt16LE(ZIP_VERSION, 4);
    local.writeUInt16LE(ZIP_UTF8_NAMES, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.byteLength, 18);
    local.writeUInt32LE(data.byteLength, 22);
    local.writeUInt16LE(name.byteLength, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(ZIP_CENTRAL_RECORD_BYTES);
    central.writeUInt32LE(ZIP_CENTRAL_HEADER, 0);
    central.writeUInt16LE(ZIP_MADE_BY_UNIX, 4);
    central.writeUInt16LE(ZIP_VERSION, 6);
    central.writeUInt16LE(ZIP_UTF8_NAMES, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.byteLength, 20);
    central.writeUInt32LE(data.byteLength, 24);
    central.writeUInt16LE(name.byteLength, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(external, 38);
    central.writeUInt32LE(offset, 42);

    localParts.push(local, name, data);
    centralParts.push(central, name);
    offset += local.byteLength + name.byteLength + data.byteLength;
  }

  const centralSize = centralParts.reduce((total, part) => total + part.byteLength, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(ZIP_END_OF_CENTRAL_DIRECTORY, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, end]);
}

export function archivesRoutes({ app, store, baseUrl }: RouteContext): void {
  const gh = getGitHubStore(store);

  const commitFor = (c: Context<AppEnv>, repo: GitHubRepo): GitHubCommit => {
    const ref = c.req.param("ref");
    const commit = resolveRefToCommit(gh, repo, ref || undefined);
    if (!commit) throw notFoundResponse();
    return commit;
  };

  const redirect = (c: Context<AppEnv>, format: ArchiveFormat) => {
    const owner = c.req.param("owner")!;
    const repo = lookupRepo(gh, owner, c.req.param("repo")!);
    if (!repo) throw notFoundResponse();
    assertRepoContentsRead(gh, c.get("authUser"), repo);

    const commit = commitFor(c, repo);
    const location = `${baseUrl}/${encodeURIComponent(ownerLoginOf(gh, repo))}/${encodeURIComponent(repo.name)}/${FORMATS[format].segment}/${commit.sha}`;
    return c.redirect(location, 302);
  };

  const download = (c: Context<AppEnv>, format: ArchiveFormat) => {
    const owner = c.req.param("owner")!;
    const repo = lookupRepo(gh, owner, c.req.param("repo")!);
    if (!repo) throw notFoundResponse();
    assertRepoContentsRead(gh, c.get("authUser"), repo);

    const commit = commitFor(c, repo);
    const prefix = archivePrefix(repo, commit);
    const entries = collectEntries(gh, repo, commit, prefix);
    const mtime = new Date(commit.committer_date);
    const bytes = format === "tarball" ? createTarball(entries, mtime) : createZipball(entries, mtime);
    const filename = `${prefix}.${FORMATS[format].extension}`;

    return c.file(bytes, FORMATS[format].contentType, {
      "Content-Disposition": `attachment; filename=${filename}`,
      "Content-Length": String(bytes.byteLength),
    });
  };

  for (const format of ["tarball", "zipball"] as const) {
    app.get(`/repos/:owner/:repo/${format}`, (c) => redirect(c, format));
    app.get(`/repos/:owner/:repo/${format}/`, (c) => redirect(c, format));
    app.get(`/repos/:owner/:repo/${format}/:ref{.+}`, (c) => redirect(c, format));
    app.get(`/:owner/:repo/${FORMATS[format].segment}/:ref{.+}`, (c) => download(c, format));
  }
}
