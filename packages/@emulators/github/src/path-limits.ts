import { ApiError } from "@emulators/core";

/**
 * Limits on the paths a tree holds and on what a tree walk may expand from them. A stored tree
 * keeps one name per entry, and every walk turns those names into full paths, so a name a caller
 * controls reaches two places: the tree that stores it and the walk that expands it. The limits
 * below sit on both, and every writer and every walk shares them, so one shape cannot arrive
 * through a path that skipped a check.
 */

/** Longest single path component, in UTF-8 bytes, which is the common filesystem name limit. */
export const MAX_PATH_COMPONENT_BYTES = 255;

/** Longest full slash separated path, in UTF-8 bytes, which is the common PATH_MAX. */
export const MAX_PATH_BYTES = 4096;

/**
 * Most entries one walk may expand. A tree may point at the same subtree from several paths, so
 * the number of spelled paths grows with the spellings rather than with the stored trees.
 */
export const MAX_EXPANDED_ENTRIES = 10_000;

/** Deepest directory chain one walk may expand, counting the components of a full path. */
export const MAX_EXPANDED_DEPTH = 64;

/**
 * Path metadata one walk may hold at once, counting the copies the archive formats keep of every
 * name. The per path limits bound one path; this bounds the paths together, which is what a long
 * parent directory above thousands of tiny files multiplies.
 */
export const MAX_EXPANDED_METADATA_BYTES = 32 * 1024 * 1024;

/** UTF-8 byte length of a string, without encoding it into a buffer. */
export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Full byte length, longest component, and slash depth of a slash separated path. */
export interface PathMeasure {
  /** UTF-8 byte length of the whole path. */
  bytes: number;
  /** UTF-8 byte length of the longest slash separated component. */
  longestComponent: number;
  /** Slash separators in the path, so `a/b/c` has a depth of two. */
  depth: number;
}

/**
 * Measures a slash separated path in one pass over its code units, so a caller can apply the
 * component, full path, and depth limits before it splits or joins anything. Nothing is
 * allocated: the byte total, the longest component, and the slash count come out of one scan.
 * A surrogate pair counts as the four bytes UTF-8 gives it, and a lone surrogate counts as the
 * three bytes of the replacement character that UTF-8 encoding emits.
 */
export function measurePath(path: string): PathMeasure {
  let bytes = 0;
  let componentBytes = 0;
  let longestComponent = 0;
  let depth = 0;
  for (let index = 0; index < path.length; index += 1) {
    const code = path.charCodeAt(index);
    if (code === 0x2f) {
      depth += 1;
      if (componentBytes > longestComponent) longestComponent = componentBytes;
      componentBytes = 0;
      bytes += 1;
      continue;
    }
    if (code < 0x80) {
      componentBytes += 1;
      bytes += 1;
      continue;
    }
    if (code < 0x800) {
      componentBytes += 2;
      bytes += 2;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < path.length) {
      const next = path.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
        componentBytes += 4;
        bytes += 4;
        continue;
      }
    }
    componentBytes += 3;
    bytes += 3;
  }
  if (componentBytes > longestComponent) longestComponent = componentBytes;
  return { bytes, longestComponent, depth };
}

/**
 * Rejects a measured path past the component or full path byte limit. Shared by the writers that
 * store a name and the walks that expand one, so the two cannot apply different limits.
 */
export function assertPathByteLimits(measured: PathMeasure): void {
  if (measured.longestComponent > MAX_PATH_COMPONENT_BYTES) {
    throw new ApiError(
      422,
      `Tree path component is ${measured.longestComponent} bytes, longer than the ${MAX_PATH_COMPONENT_BYTES} a component holds`,
    );
  }
  if (measured.bytes > MAX_PATH_BYTES) {
    throw new ApiError(
      422,
      `Tree path is ${measured.bytes} bytes, longer than the ${MAX_PATH_BYTES} a tree path holds`,
    );
  }
}

/**
 * Rejects a measured path deeper than the directory chain an expansion may hold. The count is
 * the components of the path, so a single name that carries slashes is measured here rather than
 * after a walk has joined and retained it.
 */
export function assertPathDepthLimit(measured: PathMeasure): void {
  if (measured.depth + 1 > MAX_EXPANDED_DEPTH) {
    throw new ApiError(422, `Tree path is deeper than ${MAX_EXPANDED_DEPTH} directories`);
  }
}

/**
 * Reports whether a slash separated path holds an empty, `.`, or `..` component. The scan steps
 * over separators in place, so a caller can reject the shape before splitting the string.
 */
export function hasInvalidPathSegment(path: string): boolean {
  let start = 0;
  for (;;) {
    const slash = path.indexOf("/", start);
    const end = slash === -1 ? path.length : slash;
    const length = end - start;
    if (length === 0) return true;
    if (length === 1 && path.charCodeAt(start) === 0x2e) return true;
    if (length === 2 && path.charCodeAt(start) === 0x2e && path.charCodeAt(start + 1) === 0x2e) return true;
    if (slash === -1) return false;
    start = slash + 1;
  }
}

/**
 * Rejects a set of pending tree paths past the entry or path metadata budget. A writer calls
 * this before it builds or hashes a hierarchy, so a request that names more paths than a walk
 * could ever expand stops before the work starts.
 */
export function assertWriterPathBudget(entries: number, pathBytes: number): void {
  if (entries > MAX_EXPANDED_ENTRIES) {
    throw new ApiError(422, `Git tree holds more than ${MAX_EXPANDED_ENTRIES} entries, so it cannot be written`);
  }
  if (pathBytes > MAX_EXPANDED_METADATA_BYTES) {
    throw new ApiError(
      422,
      `Git tree paths hold more than ${MAX_EXPANDED_METADATA_BYTES / (1024 * 1024)} MiB of path metadata, so it cannot be written`,
    );
  }
}

/**
 * Rejects a set of pending full paths, together with every distinct parent directory a writer
 * generates for them, past the entry or path metadata budget. A tree that stores a flat name makes
 * a directory for each parent inside it, and a walk charges each of those parents as an entry of
 * its own plus the byte a trailing separator adds, so a writer that counted only the paths it was
 * given could store a tree that no walk can expand.
 *
 * Each distinct parent is charged once, at the full path the writer generates for it. The scan
 * stops at the first path that passes a budget, so a request naming far more directories than a
 * walk holds is rejected before the whole set of names is built.
 */
export function assertGeneratedPathBudget(paths: Iterable<string>): void {
  const parents = new Set<string>();
  let entries = 0;
  let pathBytes = 0;
  const charge = () => assertWriterPathBudget(entries + parents.size, pathBytes);
  for (const path of paths) {
    entries += 1;
    pathBytes += utf8Bytes(path);
    charge();
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
      const parent = path.slice(0, slash);
      if (parents.has(parent)) continue;
      parents.add(parent);
      pathBytes += utf8Bytes(parent) + 1;
      charge();
    }
  }
}

/** A stored tree entry as the expansion budget reads it. */
export interface BudgetTreeEntry {
  path: string;
  type: string;
  sha: string;
}

/** Reads the entries a stored tree holds, or undefined when the store has no tree at that sha. */
export type BudgetTreeReader = (sha: string) => readonly BudgetTreeEntry[] | undefined;

/**
 * A directory an update builds, before any of its trees are materialized. The entries the update
 * writes sit on top of the stored tree `baseSha` points at, so the merged hierarchy is what a walk
 * would expand.
 */
export interface PendingTreeDirectory {
  /** Stored tree this directory starts from, before the update's own entries and deletions apply. */
  baseSha?: string;
  /** Files the update writes here, keyed by the name each one stores. */
  files: ReadonlyMap<string, { type: string }>;
  /** Directories the update writes here, keyed by the name each one stores. */
  dirs: ReadonlyMap<string, PendingTreeDirectory>;
  /** Names the update deletes here. */
  deletions: ReadonlySet<string>;
}

/**
 * Rejects an update whose merged tree expands past the entry or path metadata budget.
 *
 * The pass reads the stored trees the merged hierarchy reaches and retains only the distinct
 * directory names it charged, so it stops at the first entry a walk could not hold, before a blob
 * or tree is materialized. The count includes the entries a base tree keeps, every descendant of a
 * tree entry the update keeps or merges in, and every parent a flat path generates. Each distinct
 * directory is charged once, at its full path with the trailing separator a walk adds, so an
 * explicit directory and a parent generated for the same name count once. A stored tree reached
 * from two paths is charged at both; only a stored tree that reaches itself inside one walk is
 * skipped, because every directory an update builds gets a sha of its own.
 *
 * Per path byte and depth limits are not re-applied here. The paths the update names carry them
 * already, and a recursive listing reports a composed path past a per path limit as truncated
 * rather than refusing the stored tree.
 */
export function assertExpandedTreeBudget(root: PendingTreeDirectory, readTree: BudgetTreeReader): void {
  const directories = new Set<string>();
  const ancestors = new Set<string>();
  let files = 0;
  let pathBytes = 0;

  function chargeFile(bytes: number): void {
    files += 1;
    pathBytes += bytes;
    assertWriterPathBudget(files + directories.size, pathBytes);
  }

  function chargeDirectory(fullPath: string, bytes: number): void {
    if (directories.has(fullPath)) return;
    directories.add(fullPath);
    pathBytes += bytes + 1;
    assertWriterPathBudget(files + directories.size, pathBytes);
  }

  function chargeFlatParents(prefix: string, prefixBytes: number, name: string): void {
    let dirBytes = prefixBytes;
    let start = 0;
    for (let slash = name.indexOf("/"); slash !== -1; slash = name.indexOf("/", start)) {
      const seg = name.slice(start, slash);
      dirBytes += (dirBytes > 0 ? 1 : 0) + utf8Bytes(seg);
      const dirPath = prefix ? `${prefix}/${name.slice(0, slash)}` : name.slice(0, slash);
      chargeDirectory(dirPath, dirBytes);
      start = slash + 1;
    }
  }

  function joined(prefix: string, name: string): string {
    return prefix ? `${prefix}/${name}` : name;
  }

  function checkDepth(prefixComponents: number, depth: number): number {
    const components = prefixComponents + depth + 1;
    if (components > MAX_EXPANDED_DEPTH) {
      throw new ApiError(422, `Tree path is deeper than ${MAX_EXPANDED_DEPTH} directories`);
    }
    return components;
  }

  function visitFile(name: string, prefix: string, prefixBytes: number, prefixComponents: number): void {
    const measured = measurePath(name);
    checkDepth(prefixComponents, measured.depth);
    const bytes = prefixBytes + (prefix ? 1 : 0) + measured.bytes;
    chargeFile(bytes);
    if (measured.depth > 0) chargeFlatParents(prefix, prefixBytes, name);
  }

  function visitStoredEntry(
    entry: BudgetTreeEntry,
    prefix: string,
    prefixBytes: number,
    prefixComponents: number,
  ): void {
    if (entry.type !== "tree") {
      visitFile(entry.path, prefix, prefixBytes, prefixComponents);
      return;
    }
    const measured = measurePath(entry.path);
    const components = checkDepth(prefixComponents, measured.depth);
    const bytes = prefixBytes + (prefix ? 1 : 0) + measured.bytes;
    const fullPath = joined(prefix, entry.path);
    chargeDirectory(fullPath, bytes);
    if (measured.depth > 0) chargeFlatParents(prefix, prefixBytes, entry.path);
    if (ancestors.has(entry.sha)) return;
    const children = readTree(entry.sha);
    if (!children) return;
    ancestors.add(entry.sha);
    try {
      for (const child of children) visitStoredEntry(child, fullPath, bytes, components);
    } finally {
      ancestors.delete(entry.sha);
    }
  }

  function visitPendingDirectory(
    name: string,
    child: PendingTreeDirectory,
    prefix: string,
    prefixBytes: number,
    prefixComponents: number,
  ): void {
    const measured = measurePath(name);
    const components = checkDepth(prefixComponents, measured.depth);
    const bytes = prefixBytes + (prefix ? 1 : 0) + measured.bytes;
    const fullPath = joined(prefix, name);
    chargeDirectory(fullPath, bytes);
    if (measured.depth > 0) chargeFlatParents(prefix, prefixBytes, name);
    walkDirectory(child, fullPath, bytes, components);
  }

  /**
   * Walks one directory an update builds: the stored entries its base tree keeps, then the
   * directories and files the update writes. A pending directory is always entered with an empty
   * stored ancestor path, so its base sha joins that path only while its own entries are read, and
   * a stored tree that reaches itself through them stops there. The directories below it are not
   * stored yet and will hash to a new sha, so each one is walked afresh: two of them may start
   * from the same stored tree without either being a cycle, and skipping the second would leave
   * every descendant it holds uncharged.
   */
  function walkDirectory(
    pending: PendingTreeDirectory,
    prefix: string,
    prefixBytes: number,
    prefixComponents: number,
  ): void {
    if (pending.baseSha) {
      const base = readTree(pending.baseSha);
      if (base) {
        ancestors.add(pending.baseSha);
        try {
          for (const entry of base) {
            if (pending.deletions.has(entry.path) || pending.files.has(entry.path) || pending.dirs.has(entry.path)) {
              continue;
            }
            visitStoredEntry(entry, prefix, prefixBytes, prefixComponents);
          }
        } finally {
          ancestors.delete(pending.baseSha);
        }
      }
    }
    for (const [name, child] of pending.dirs) {
      visitPendingDirectory(name, child, prefix, prefixBytes, prefixComponents);
    }
    for (const [name] of pending.files) {
      visitFile(name, prefix, prefixBytes, prefixComponents);
    }
  }

  walkDirectory(root, "", 0, 0);
}
