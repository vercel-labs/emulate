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
