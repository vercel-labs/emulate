import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, gunzipSync } from "node:zlib";
import { beforeEach, describe, expect, it } from "vitest";
import {
  Hono,
  Store,
  WebhookDispatcher,
  authMiddleware,
  createApiErrorHandler,
  createErrorHandler,
} from "@emulators/core";
import type { TokenMap } from "@emulators/core";
import { getGitHubStore, githubPlugin, seedFromConfig } from "../index.js";
import { findOrCreateBlob, findOrCreateCommit, findOrCreateTree } from "../git-helpers.js";
import { assertZip32Bounds } from "../routes/archives.js";

const base = "http://localhost:4000";
const repoPath = `${base}/repos/octocat/hello-world`;

function createTestApp() {
  const store = new Store();
  const webhooks = new WebhookDispatcher();
  const tokenMap: TokenMap = new Map([
    ["test-token", { login: "octocat", id: 1, scopes: ["repo", "user"] }],
    ["outsider-token", { login: "outsider", id: 2, scopes: ["repo"] }],
  ]);

  const app = new Hono();
  app.onError(createApiErrorHandler());
  app.use("*", createErrorHandler());
  app.use("*", authMiddleware(tokenMap));
  githubPlugin.register(app as any, store, webhooks, base, tokenMap);
  githubPlugin.seed?.(store, base);
  seedFromConfig(store, base, {
    users: [{ login: "octocat" }, { login: "outsider" }],
    repos: [
      { owner: "octocat", name: "hello-world" },
      { owner: "octocat", name: "secret", private: true },
      { owner: "octocat", name: "empty-repo", auto_init: false },
    ],
  });
  return { app, store };
}

function authHeaders(token = "test-token"): Record<string, string> {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

async function headSha(app: Hono, branch = "main"): Promise<string> {
  const res = await app.request(`${repoPath}/git/ref/heads/${branch}`, { headers: authHeaders() });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { object: { sha: string } };
  return body.object.sha;
}

async function putFile(app: Hono, path: string, text: string): Promise<void> {
  const res = await app.request(`${repoPath}/contents/${path}`, {
    method: "PUT",
    headers: authHeaders(),
    body: JSON.stringify({ message: `Add ${path}`, content: Buffer.from(text, "utf8").toString("base64") }),
  });
  expect(res.status).toBe(201);
}

async function createRef(app: Hono, ref: string, sha: string): Promise<void> {
  const res = await app.request(`${repoPath}/git/refs`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ ref, sha }),
  });
  expect(res.status).toBe(201);
}

function readString(block: Buffer, offset: number, length: number): string {
  const slice = block.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString("utf8");
}

interface TarEntry {
  path: string;
  mode: number;
  mtime: number;
  paxMtime?: number;
  type: string;
  linkname: string;
  data: Buffer;
}

/** Minimal ustar/pax reader so the assertions do not depend on test order or tooling. */
function readTarball(archive: Buffer): TarEntry[] {
  const tar = gunzipSync(archive);
  const entries: TarEntry[] = [];
  let offset = 0;
  let paxPath: string | undefined;
  let paxLink: string | undefined;
  let paxMtime: number | undefined;

  while (offset + 512 <= tar.byteLength) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;

    const expectedChecksum = Number.parseInt(readString(header, 148, 8), 8);
    const checksumHeader = Buffer.from(header);
    checksumHeader.fill(0x20, 148, 156);
    let checksum = 0;
    for (const byte of checksumHeader) checksum += byte;
    expect(expectedChecksum, "tar header checksum").toBe(checksum);

    const name = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    const mode = Number.parseInt(readString(header, 100, 8), 8);
    const mtime = Number.parseInt(readString(header, 136, 12), 8);
    const size = Number.parseInt(readString(header, 124, 12), 8);
    const typeflag = String.fromCharCode(header[156]);
    const linkname = readString(header, 157, 100);
    const dataStart = offset + 512;
    const data = tar.subarray(dataStart, dataStart + size);

    if (typeflag === "x") {
      const text = data.toString("utf8");
      paxPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(text)?.[1] ?? paxPath;
      paxLink = /(?:^|\n)\d+ linkpath=([^\n]*)\n/.exec(text)?.[1] ?? paxLink;
      const paxMtimeMatch = /(?:^|\n)\d+ mtime=(-?\d+)\n/.exec(text)?.[1];
      if (paxMtimeMatch !== undefined) paxMtime = Number(paxMtimeMatch);
    } else if (typeflag !== "g") {
      entries.push({
        path: paxPath ?? (prefix ? `${prefix}/${name}` : name),
        mode,
        mtime,
        paxMtime,
        type: typeflag,
        linkname: paxLink ?? linkname,
        data: Buffer.from(data),
      });
      paxPath = undefined;
      paxLink = undefined;
      paxMtime = undefined;
    }

    offset = dataStart + Math.ceil(size / 512) * 512;
  }

  return entries;
}

interface ZipEntry {
  name: string;
  mode: number;
  data: Buffer;
  dosTime: number;
  dosDate: number;
}

/** Reads a stored-entry zip through its central directory and verifies every CRC. */
function readZipball(archive: Buffer): ZipEntry[] {
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(end, "zip end of central directory").toBeGreaterThanOrEqual(0);
  const count = archive.readUInt16LE(end + 10);
  let offset = archive.readUInt32LE(end + 16);
  const entries: ZipEntry[] = [];

  for (let index = 0; index < count; index++) {
    expect(archive.readUInt32LE(offset), "zip central header").toBe(0x02014b50);
    const method = archive.readUInt16LE(offset + 10);
    const checksum = archive.readUInt32LE(offset + 16);
    const size = archive.readUInt32LE(offset + 24);
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const external = archive.readUInt32LE(offset + 38);
    const localOffset = archive.readUInt32LE(offset + 42);
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");

    const localNameLength = archive.readUInt16LE(localOffset + 26);
    const localExtraLength = archive.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const data = archive.subarray(dataStart, dataStart + size);
    expect(method, `${name} compression method`).toBe(0);
    expect(crc32(data), `${name} crc`).toBe(checksum);

    entries.push({
      name,
      mode: external >>> 16,
      data: Buffer.from(data),
      dosTime: archive.readUInt16LE(offset + 12),
      dosDate: archive.readUInt16LE(offset + 14),
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}

/** Reads the packed MS-DOS timestamp from a zip entry back into an ISO instant. */
function dosTimestamp(entry: ZipEntry): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const year = 1980 + ((entry.dosDate >> 9) & 0x7f);
  const month = (entry.dosDate >> 5) & 0x0f;
  const day = entry.dosDate & 0x1f;
  const hours = (entry.dosTime >> 11) & 0x1f;
  const minutes = (entry.dosTime >> 5) & 0x3f;
  const seconds = (entry.dosTime & 0x1f) * 2;
  return `${year}-${pad(month)}-${pad(day)}T${pad(hours)}:${pad(minutes)}:${pad(seconds)}Z`;
}

function entryData(entries: Array<{ path?: string; name?: string; data: Buffer }>, path: string): string | undefined {
  const entry = entries.find((candidate) => (candidate.path ?? candidate.name) === path);
  return entry ? entry.data.toString("utf8") : undefined;
}

async function archiveBody(app: Hono, location: string, token = "test-token"): Promise<Buffer> {
  const res = await app.request(location, { headers: authHeaders(token) });
  expect(res.status).toBe(200);
  return Buffer.from(await res.arrayBuffer());
}

type TreeEntry = {
  path: string;
  mode: string;
  type: "blob" | "tree" | "commit";
  sha: string;
  size?: number;
};

function testRepo(store: Store) {
  return getGitHubStore(store).repos.findOneBy("full_name", "octocat/hello-world")!;
}

function testBlob(store: Store, content: string | Buffer) {
  const repo = testRepo(store);
  return findOrCreateBlob(
    getGitHubStore(store),
    repo.id,
    typeof content === "string" ? Buffer.from(content, "utf8") : content,
  );
}

function blobEntry(store: Store, path: string, content: string | Buffer = "safe\n", mode = "100644"): TreeEntry {
  const blob = testBlob(store, content);
  return { path, mode, type: "blob", sha: blob.sha, size: blob.size };
}

function linkEntry(store: Store, path: string, target: string): TreeEntry {
  const blob = testBlob(store, target);
  return { path, mode: "120000", type: "blob", sha: blob.sha, size: blob.size };
}

/** Commits a hand-built tree on a new branch, passing commit timestamps through unchanged. */
async function commitTree(
  app: Hono,
  store: Store,
  branch: string,
  entries: TreeEntry[],
  committerDate = new Date().toISOString(),
): Promise<{ sha: string; prefix: string }> {
  const gh = getGitHubStore(store);
  const repo = testRepo(store);
  const tree = findOrCreateTree(gh, repo.id, entries);
  const commit = findOrCreateCommit(gh, repo.id, {
    message: `Tree for ${branch}`,
    author_name: "octocat",
    author_email: "octocat@localhost",
    author_date: committerDate,
    committer_name: "octocat",
    committer_email: "octocat@localhost",
    committer_date: committerDate,
    tree_sha: tree.sha,
    parent_shas: [],
    user_id: null,
  });
  await createRef(app, `refs/heads/${branch}`, commit.sha);
  return { sha: commit.sha, prefix: `octocat-hello-world-${commit.sha.slice(0, 7)}` };
}

/** Commits an already built tree on a new branch, for trees the flat helpers cannot spell. */
async function commitTreeSha(
  app: Hono,
  store: Store,
  branch: string,
  treeSha: string,
): Promise<{ sha: string; prefix: string }> {
  const gh = getGitHubStore(store);
  const repo = testRepo(store);
  const committerDate = new Date().toISOString();
  const commit = findOrCreateCommit(gh, repo.id, {
    message: `Tree for ${branch}`,
    author_name: "octocat",
    author_email: "octocat@localhost",
    author_date: committerDate,
    committer_name: "octocat",
    committer_email: "octocat@localhost",
    committer_date: committerDate,
    tree_sha: treeSha,
    parent_shas: [],
    user_id: null,
  });
  await createRef(app, `refs/heads/${branch}`, commit.sha);
  return { sha: commit.sha, prefix: `octocat-hello-world-${commit.sha.slice(0, 7)}` };
}

async function archiveDownload(app: Hono, format: "tarball" | "zipball", ref: string): Promise<Buffer> {
  const redirect = await app.request(`${repoPath}/${format}/${ref}`, { headers: authHeaders() });
  expect(redirect.status).toBe(302);
  return archiveBody(app, redirect.headers.get("location")!);
}

describe("GitHub archive redirects", () => {
  let app: Hono;
  let store: Store;
  let readmeCommit: string;
  let taggedCommit: string;
  let headCommit: string;

  beforeEach(async () => {
    const fixture = createTestApp();
    app = fixture.app;
    store = fixture.store;

    readmeCommit = await headSha(app);
    await putFile(app, "docs/guide.md", "# Guide\n");
    taggedCommit = await headSha(app);
    await createRef(app, "refs/tags/v1.0.0", taggedCommit);
    await createRef(app, "refs/heads/feature", taggedCommit);
    await putFile(app, "src/index.js", "console.log(1)\n");
    await putFile(
      app,
      "docs/a-really-long-directory-name-for-archive-entries/another-long-directory-name/notes.md",
      "long path\n",
    );
    headCommit = await headSha(app);
    expect(new Set([readmeCommit, taggedCommit, headCommit]).size).toBe(3);
  });

  it("redirects the default branch tarball to the archive download", async () => {
    const res = await app.request(`${repoPath}/tarball`, { headers: authHeaders() });

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${base}/octocat/hello-world/legacy.tar.gz/${headCommit}`);

    const entries = readTarball(await archiveBody(app, res.headers.get("location")!));
    const prefix = `octocat-hello-world-${headCommit.slice(0, 7)}`;

    expect(entries[0]).toMatchObject({ path: `${prefix}/`, type: "5", mode: 0o755 });
    expect(entryData(entries, `${prefix}/README.md`)).toBe("# hello-world\n");
    expect(entryData(entries, `${prefix}/docs/guide.md`)).toBe("# Guide\n");
    expect(entryData(entries, `${prefix}/src/index.js`)).toBe("console.log(1)\n");
    expect(
      entryData(
        entries,
        `${prefix}/docs/a-really-long-directory-name-for-archive-entries/another-long-directory-name/notes.md`,
      ),
    ).toBe("long path\n");
    expect(entries.filter((entry) => entry.type === "0").every((entry) => entry.mode === 0o644)).toBe(true);
    for (const entry of entries) expect(entry.path.startsWith(`${prefix}/`)).toBe(true);
  });

  it("serves the download with gzip headers and a GitHub style file name", async () => {
    const redirect = await app.request(`${repoPath}/tarball/main`, { headers: authHeaders() });
    expect(redirect.status).toBe(302);
    const res = await app.request(redirect.headers.get("location")!, { headers: authHeaders() });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-gzip");
    const prefix = `octocat-hello-world-${headCommit.slice(0, 7)}`;
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename=${prefix}.tar.gz`);
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(res.headers.get("content-length")).toBe(String(bytes.byteLength));
    expect(bytes.subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]));
  });

  it("resolves branches, tags, and commit shas", async () => {
    const cases = [
      { ref: "feature", sha: taggedCommit },
      { ref: "v1.0.0", sha: taggedCommit },
      { ref: "refs/tags/v1.0.0", sha: taggedCommit },
      { ref: taggedCommit, sha: taggedCommit },
      { ref: taggedCommit.slice(0, 7), sha: taggedCommit },
      { ref: "HEAD", sha: headCommit },
    ];

    for (const { ref, sha } of cases) {
      const res = await app.request(`${repoPath}/tarball/${ref}`, { headers: authHeaders() });
      expect(res.status, ref).toBe(302);
      expect(res.headers.get("location"), ref).toBe(`${base}/octocat/hello-world/legacy.tar.gz/${sha}`);
    }

    const branch = await app.request(`${repoPath}/tarball/feature`, { headers: authHeaders() });
    const entries = readTarball(await archiveBody(app, branch.headers.get("location")!));
    const prefix = `octocat-hello-world-${taggedCommit.slice(0, 7)}`;
    expect(entryData(entries, `${prefix}/docs/guide.md`)).toBe("# Guide\n");
    expect(entryData(entries, `${prefix}/src/index.js`)).toBeUndefined();
  });

  it("resolves refs that contain slashes", async () => {
    await createRef(app, "refs/heads/release/1.x", taggedCommit);
    const res = await app.request(`${repoPath}/tarball/release/1.x`, { headers: authHeaders() });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${base}/octocat/hello-world/legacy.tar.gz/${taggedCommit}`);
  });

  it("serves a zipball with stored entries and GitHub style directory names", async () => {
    const res = await app.request(`${repoPath}/zipball`, { headers: authHeaders() });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${base}/octocat/hello-world/legacy.zip/${headCommit}`);

    const download = await app.request(res.headers.get("location")!, { headers: authHeaders() });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("application/zip");

    const entries = readZipball(await archiveBody(app, res.headers.get("location")!));
    const prefix = `octocat-hello-world-${headCommit.slice(0, 7)}`;
    expect(entries.map((entry) => entry.name)).toContain(`${prefix}/`);
    expect(entries.map((entry) => entry.name)).toContain(`${prefix}/docs/`);
    expect(entryData(entries, `${prefix}/README.md`)).toBe("# hello-world\n");
    expect(entryData(entries, `${prefix}/src/index.js`)).toBe("console.log(1)\n");
    const directory = entries.find((entry) => entry.name === `${prefix}/docs/`)!;
    expect(directory.mode & 0o170000).toBe(0o040000);
    const file = entries.find((entry) => entry.name === `${prefix}/README.md`)!;
    expect(file.mode & 0o777).toBe(0o644);
    expect(file.mode & 0o170000).toBe(0o100000);
  });

  it("answers 404 for unknown repositories, refs, and empty repositories", async () => {
    const unknownRepo = await app.request(`${base}/repos/octocat/nope/tarball`, { headers: authHeaders() });
    expect(unknownRepo.status).toBe(404);
    const unknownRef = await app.request(`${repoPath}/tarball/nope`, { headers: authHeaders() });
    expect(unknownRef.status).toBe(404);
    const unknownRefDownload = await app.request(`${base}/octocat/hello-world/legacy.tar.gz/deadbeef`, {
      headers: authHeaders(),
    });
    expect(unknownRefDownload.status).toBe(404);
    const empty = await app.request(`${base}/repos/octocat/empty-repo/tarball`, { headers: authHeaders() });
    expect(empty.status).toBe(404);
  });

  it("requires repository read access for private repositories", async () => {
    const anonymous = await app.request(`${base}/repos/octocat/secret/tarball`);
    expect(anonymous.status).toBe(404);
    const outsider = await app.request(`${base}/repos/octocat/secret/tarball`, {
      headers: authHeaders("outsider-token"),
    });
    expect(outsider.status).toBe(404);
    const anonymousDownload = await app.request(`${base}/octocat/secret/legacy.tar.gz/${headCommit}`);
    expect(anonymousDownload.status).toBe(404);

    const owner = await app.request(`${base}/repos/octocat/secret/tarball`, { headers: authHeaders() });
    expect(owner.status).toBe(302);
    const location = owner.headers.get("location")!;
    expect(location.startsWith(`${base}/octocat/secret/legacy.tar.gz/`)).toBe(true);
    const download = await app.request(location, { headers: authHeaders() });
    expect(download.status).toBe(200);
    expect(readTarball(Buffer.from(await download.arrayBuffer())).length).toBeGreaterThan(0);
  });

  it("omits escaping symlinks and keeps the relative ones inside the archive root", async () => {
    const { prefix } = await commitTree(app, store, "hostile", [
      blobEntry(store, "ok.txt"),
      blobEntry(store, "../escape.txt"),
      blobEntry(store, "/absolute.txt"),
      blobEntry(store, "nested/../../escape.txt"),
      blobEntry(store, "conflict"),
      blobEntry(store, "conflict/inside.txt"),
      blobEntry(store, "CASE.txt"),
      blobEntry(store, "case.txt"),
      linkEntry(store, "link", "../../etc/passwd"),
      blobEntry(store, "link/child.txt"),
      linkEntry(store, "absolute-link", "/etc/passwd"),
      linkEntry(store, "drive-link", "C:/windows/system32"),
      linkEntry(store, "chain-drive", "drive-link"),
      linkEntry(store, "nul-link", "a\0b"),
      linkEntry(store, "escape-chain", "link"),
      linkEntry(store, "chain-escape", "escape-chain"),
      linkEntry(store, "safe-link", "ok.txt"),
      linkEntry(store, "nested/safe-link", "../ok.txt"),
      linkEntry(store, "chain-link", "safe-link"),
    ]);

    const expected = [
      `${prefix}/`,
      `${prefix}/CASE.txt`,
      `${prefix}/chain-link`,
      `${prefix}/conflict/`,
      `${prefix}/conflict/inside.txt`,
      `${prefix}/link/`,
      `${prefix}/link/child.txt`,
      `${prefix}/nested/`,
      `${prefix}/nested/safe-link`,
      `${prefix}/ok.txt`,
      `${prefix}/safe-link`,
    ];

    const entries = readTarball(await archiveDownload(app, "tarball", "hostile"));
    expect(entries.map((entry) => entry.path)).toEqual(expected);
    for (const entry of entries) {
      expect(entry.path.startsWith(`${prefix}/`)).toBe(true);
      expect(entry.path.split("/")).not.toContain("..");
    }

    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    expect(byPath.get(`${prefix}/safe-link`)).toMatchObject({ type: "2", linkname: "ok.txt" });
    expect(byPath.get(`${prefix}/nested/safe-link`)).toMatchObject({ type: "2", linkname: "../ok.txt" });
    expect(byPath.get(`${prefix}/chain-link`)).toMatchObject({ type: "2", linkname: "safe-link" });
    // "chain-drive" follows "drive-link" into a Windows path, which is only unsafe once the
    // link it reaches is dropped, so it takes a second pass to settle.
    for (const dropped of [
      "link",
      "absolute-link",
      "drive-link",
      "chain-drive",
      "nul-link",
      "escape-chain",
      "chain-escape",
      "case.txt",
    ]) {
      expect(byPath.has(`${prefix}/${dropped}`), dropped).toBe(false);
    }

    const zip = readZipball(await archiveDownload(app, "zipball", "hostile"));
    expect(zip.map((entry) => entry.name)).toEqual(expected);
    expect(zip.find((entry) => entry.name === `${prefix}/safe-link`)?.data.toString("utf8")).toBe("ok.txt");
  });

  it("rejects archive trees past the entry, depth, and size budgets", async () => {
    const filler = blobEntry(store, "filler.txt");
    const many = await commitTree(
      app,
      store,
      "too-many-entries",
      Array.from({ length: 10_001 }, (_, index) => ({ ...filler, path: `file-${index}.txt` })),
    );
    const tooMany = await app.request(`${base}/octocat/hello-world/legacy.tar.gz/${many.sha}`, {
      headers: authHeaders(),
    });
    expect(tooMany.status).toBe(422);
    expect(((await tooMany.json()) as { message: string }).message).toContain("10000 archive entries");

    const deepPath = `${Array.from({ length: 64 }, () => "d").join("/")}/file.txt`;
    const deep = await commitTree(app, store, "too-deep", [blobEntry(store, deepPath)]);
    const tooDeep = await app.request(`${base}/octocat/hello-world/legacy.zip/${deep.sha}`, { headers: authHeaders() });
    expect(tooDeep.status).toBe(422);
    expect(((await tooDeep.json()) as { message: string }).message).toContain("deeper than 64 directories");

    const big = await commitTree(app, store, "too-large", [
      blobEntry(store, "big.bin", Buffer.alloc(50 * 1024 * 1024 + 1, 0x61)),
    ]);
    const tooLarge = await app.request(`${base}/octocat/hello-world/legacy.tar.gz/${big.sha}`, {
      headers: authHeaders(),
    });
    expect(tooLarge.status).toBe(413);
    expect(((await tooLarge.json()) as { message: string }).message).toContain("cannot be archived");
  });

  it("rejects a long parent component above many tiny files in both archive formats", async () => {
    const gh = getGitHubStore(store);
    const repo = testRepo(store);
    const parent = "p".repeat(4_096);
    const files = findOrCreateTree(
      gh,
      repo.id,
      Array.from({ length: 256 }, (_, index) => blobEntry(store, `file-${index}.txt`)),
    );
    const tree = findOrCreateTree(gh, repo.id, [{ path: parent, mode: "040000", type: "tree", sha: files.sha }]);
    const commit = await commitTreeSha(app, store, "long-parent", tree.sha);

    for (const segment of ["legacy.tar.gz", "legacy.zip"]) {
      const res = await app.request(`${base}/octocat/hello-world/${segment}/${commit.sha}`, { headers: authHeaders() });
      expect(res.status, segment).toBe(422);
      expect(((await res.json()) as { message: string }).message, segment).toContain(
        "path component longer than 255 bytes",
      );
    }
  });

  it("rejects an archive path past the full path limit in both archive formats", async () => {
    const gh = getGitHubStore(store);
    const repo = testRepo(store);
    let nested = findOrCreateTree(gh, repo.id, [blobEntry(store, "leaf.txt")]).sha;
    for (let level = 0; level < 17; level += 1) {
      nested = findOrCreateTree(gh, repo.id, [
        { path: "d".repeat(250), mode: "040000", type: "tree", sha: nested },
      ]).sha;
    }
    const commit = await commitTreeSha(app, store, "long-path", nested);

    for (const segment of ["legacy.tar.gz", "legacy.zip"]) {
      const res = await app.request(`${base}/octocat/hello-world/${segment}/${commit.sha}`, { headers: authHeaders() });
      expect(res.status, segment).toBe(422);
      expect(((await res.json()) as { message: string }).message, segment).toContain(
        "archive path longer than 4096 bytes",
      );
    }
  });

  it("stops a long parent above thousands of tiny files at the path metadata budget", async () => {
    const gh = getGitHubStore(store);
    const repo = testRepo(store);
    const fileName = (index: number) => `f${String(index).padStart(4, "0")}-${"n".repeat(140)}.txt`;
    let nested = findOrCreateTree(
      gh,
      repo.id,
      Array.from({ length: 5_000 }, (_, index) => blobEntry(store, fileName(index))),
    ).sha;
    // Eight nested directories of the longest component the limit allows put every tiny file
    // more than 2100 bytes deep, so the expanded metadata passes the budget while each path
    // stays inside the component and full path limits.
    for (let level = 0; level < 8; level += 1) {
      nested = findOrCreateTree(gh, repo.id, [
        { path: "d".repeat(250), mode: "040000", type: "tree", sha: nested },
      ]).sha;
    }
    const commit = await commitTreeSha(app, store, "long-parent-many-files", nested);

    for (const segment of ["legacy.tar.gz", "legacy.zip"]) {
      const res = await app.request(`${base}/octocat/hello-world/${segment}/${commit.sha}`, { headers: authHeaders() });
      expect(res.status, segment).toBe(422);
      expect(((await res.json()) as { message: string }).message, segment).toContain("32 MiB of path metadata");
    }
  });

  it("measures path components in UTF-8 bytes at the boundary", async () => {
    // 127 two-byte characters plus one ASCII byte is exactly the 255 byte component limit.
    const allowed = `${"é".repeat(127)}a`;
    const allowedTree = await commitTree(app, store, "utf8-component-allowed", [blobEntry(store, allowed)]);
    const tar = readTarball(await archiveDownload(app, "tarball", allowedTree.sha));
    expect(tar.some((entry) => entry.path === `${allowedTree.prefix}/${allowed}`)).toBe(true);

    // The same content one byte longer crosses the limit.
    const rejected = `${"é".repeat(127)}ab`;
    const rejectedTree = await commitTree(app, store, "utf8-component-rejected", [blobEntry(store, rejected)]);
    for (const segment of ["legacy.tar.gz", "legacy.zip"]) {
      const res = await app.request(`${base}/octocat/hello-world/${segment}/${rejectedTree.sha}`, {
        headers: authHeaders(),
      });
      expect(res.status, segment).toBe(422);
      expect(((await res.json()) as { message: string }).message, segment).toContain(
        "path component longer than 255 bytes",
      );
    }
  });

  it("charges generated parent directories against the archive entry budget", async () => {
    const gh = getGitHubStore(store);
    const repo = testRepo(store);
    // Each flat path names its own parent, so 5,001 files need 5,001 generated directories and
    // the archive asks for more entries than the tree stores.
    const tree = findOrCreateTree(
      gh,
      repo.id,
      Array.from({ length: 5_001 }, (_, index) => blobEntry(store, `d${index}/f`)),
    );
    const commit = await commitTreeSha(app, store, "implicit-directories", tree.sha);
    const res = await app.request(`${base}/octocat/hello-world/legacy.tar.gz/${commit.sha}`, {
      headers: authHeaders(),
    });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { message: string }).message).toContain("10000 archive entries");
  });

  it("stops a tree that reuses subtrees at the entry budget instead of expanding every path", async () => {
    const gh = getGitHubStore(store);
    const repo = testRepo(store);
    const leaf = findOrCreateTree(gh, repo.id, [blobEntry(store, "leaf.txt")]);
    // Every level points at the level below twice, so 40 stored trees spell 2^40
    // paths. A walk that collects the paths before checking the budget never returns.
    let shared = leaf.sha;
    for (let level = 0; level < 40; level += 1) {
      shared = findOrCreateTree(gh, repo.id, [
        { path: "a", mode: "040000", type: "tree", sha: shared },
        { path: "b", mode: "040000", type: "tree", sha: shared },
      ]).sha;
    }
    const dag = await commitTreeSha(app, store, "shared-subtrees", shared);
    for (const segment of ["legacy.tar.gz", "legacy.zip"]) {
      const res = await app.request(`${base}/octocat/hello-world/${segment}/${dag.sha}`, { headers: authHeaders() });
      expect(res.status).toBe(422);
      expect(((await res.json()) as { message: string }).message).toContain("10000 archive entries");
    }

    // A chain of subtrees stays far under the entry budget and still has to stop at the depth budget.
    let nested = findOrCreateTree(gh, repo.id, [blobEntry(store, "leaf.txt")]).sha;
    for (let level = 0; level < 70; level += 1) {
      nested = findOrCreateTree(gh, repo.id, [{ path: `d${level}`, mode: "040000", type: "tree", sha: nested }]).sha;
    }
    const deep = await commitTreeSha(app, store, "nested-subtrees", nested);
    const tooDeep = await app.request(`${base}/octocat/hello-world/legacy.tar.gz/${deep.sha}`, {
      headers: authHeaders(),
    });
    expect(tooDeep.status).toBe(422);
    expect(((await tooDeep.json()) as { message: string }).message).toContain("deeper than 64 directories");
  });

  it("follows chained symlinks under any casing so a case variant cannot escape the root", async () => {
    const { prefix } = await commitTree(app, store, "case-chain", [
      blobEntry(store, "inside.txt"),
      blobEntry(store, "Dup"),
      linkEntry(store, "SubDir/Link", "../../etc/passwd"),
      linkEntry(store, "evil", "subdir/link"),
      linkEntry(store, "evil-upper", "SUBDIR/LINK"),
      linkEntry(store, "SubDir/SafeLink", "inside.txt"),
      linkEntry(store, "safe-variant", "subdir/safelink"),
      linkEntry(store, "dup", "../../etc/passwd"),
      linkEntry(store, "via-dup", "DUP"),
      linkEntry(store, "Amb", "inside.txt"),
      linkEntry(store, "amb", "../../etc/passwd"),
      linkEntry(store, "via-amb", "AMB"),
    ]);

    const entries = readTarball(await archiveDownload(app, "tarball", "case-chain"));
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));

    expect(byPath.get(`${prefix}/safe-variant`)).toMatchObject({ type: "2", linkname: "subdir/safelink" });
    expect(byPath.get(`${prefix}/Amb`)).toMatchObject({ type: "2", linkname: "inside.txt" });
    // "dup" and "amb" lose the case collision to "Dup" and "Amb", so a chain that spells
    // either one follows the entry that survives and stays inside the root.
    expect(byPath.get(`${prefix}/via-dup`)).toMatchObject({ type: "2", linkname: "DUP" });
    expect(byPath.get(`${prefix}/via-amb`)).toMatchObject({ type: "2", linkname: "AMB" });
    for (const dropped of ["SubDir/Link", "evil", "evil-upper", "dup", "amb"]) {
      expect(byPath.has(`${prefix}/${dropped}`), dropped).toBe(false);
    }
    expect(byPath.get(`${prefix}/Dup`)).toMatchObject({ type: "0" });

    const zip = readZipball(await archiveDownload(app, "zipball", "case-chain"));
    for (const dropped of ["SubDir/Link", "evil", "evil-upper", "dup", "amb"]) {
      expect(
        zip.some((entry) => entry.name === `${prefix}/${dropped}`),
        dropped,
      ).toBe(false);
    }
  });

  it("drops a symlink whose chain only stays inside through a colliding entry", async () => {
    const { prefix } = await commitTree(app, store, "case-prune", [
      blobEntry(store, "ok.txt"),
      blobEntry(store, "Sub/keep.txt"),
      linkEntry(store, "sub", "a/b/c"),
      linkEntry(store, "safe", "Sub/keep.txt"),
      linkEntry(store, "escape", "SUB/../../etc/passwd"),
    ]);

    const entries = readTarball(await archiveDownload(app, "tarball", "case-prune"));
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));

    // "sub" loses the case collision to "Sub", so SUB holds no link to follow and the
    // chain climbs two levels above the archive root. The link has to go with it.
    expect(byPath.has(`${prefix}/sub`)).toBe(false);
    expect(byPath.get(`${prefix}/Sub/keep.txt`)).toBeDefined();
    expect(byPath.has(`${prefix}/escape`)).toBe(false);
    expect(byPath.get(`${prefix}/safe`)).toMatchObject({ type: "2", linkname: "Sub/keep.txt" });

    const zip = readZipball(await archiveDownload(app, "zipball", "case-prune"));
    expect(zip.map((entry) => entry.name)).toEqual(entries.map((entry) => entry.path));
  });

  it("omits symlink targets past the length and segment budgets", async () => {
    const huge = Array.from({ length: 4_000 }, (_, index) => `d${index}`).join("/");
    const many = Array.from({ length: 65 }, (_, index) => `c${index}`).join("/");
    const { prefix } = await commitTree(app, store, "bounded-links", [
      blobEntry(store, "ok.txt"),
      linkEntry(store, "huge", huge),
      linkEntry(store, "many", many),
      linkEntry(store, "safe", "ok.txt"),
    ]);

    const started = performance.now();
    const entries = readTarball(await archiveDownload(app, "tarball", "bounded-links"));
    const elapsed = performance.now() - started;
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));

    expect(byPath.has(`${prefix}/huge`)).toBe(false);
    expect(byPath.has(`${prefix}/many`)).toBe(false);
    expect(byPath.get(`${prefix}/safe`)).toMatchObject({ type: "2", linkname: "ok.txt" });
    expect(elapsed).toBeLessThan(1_000);
  });

  it("clamps commit timestamps that fall outside the tar and zip ranges", async () => {
    const dated = (branch: string, committerDate: string) =>
      commitTree(app, store, branch, [blobEntry(store, "dated.txt", "dated\n")], committerDate);
    const twentyTwoHundred = await dated("dated-2200", "2200-06-15T12:00:00Z");
    const twentyThreeHundred = await dated("dated-2300", "2300-06-15T12:00:00Z");
    const beforeEpoch = await dated("dated-1960", "1960-01-01T00:00:00Z");

    const secondsOf = (date: string) => Date.parse(date) / 1000;
    const tarEntryFor = async (branch: string, prefix: string) => {
      const entries = readTarball(await archiveDownload(app, "tarball", branch));
      return entries.find((entry) => entry.path === `${prefix}/dated.txt`)!;
    };
    const zipEntryFor = async (branch: string, prefix: string) => {
      const entries = readZipball(await archiveDownload(app, "zipball", branch));
      return entries.find((entry) => entry.name === `${prefix}/dated.txt`)!;
    };

    expect(await tarEntryFor("dated-2200", twentyTwoHundred.prefix)).toMatchObject({
      mtime: secondsOf("2200-06-15T12:00:00Z"),
      paxMtime: undefined,
    });
    expect(dosTimestamp(await zipEntryFor("dated-2200", twentyTwoHundred.prefix))).toBe("2107-12-31T23:59:58Z");

    expect(await tarEntryFor("dated-2300", twentyThreeHundred.prefix)).toMatchObject({
      mtime: 0o77777777777,
      paxMtime: secondsOf("2300-06-15T12:00:00Z"),
    });
    expect(dosTimestamp(await zipEntryFor("dated-2300", twentyThreeHundred.prefix))).toBe("2107-12-31T23:59:58Z");

    expect(await tarEntryFor("dated-1960", beforeEpoch.prefix)).toMatchObject({
      mtime: 0,
      paxMtime: secondsOf("1960-01-01T00:00:00Z"),
    });
    expect(dosTimestamp(await zipEntryFor("dated-1960", beforeEpoch.prefix))).toBe("1980-01-01T00:00:00Z");
  });
});

describe("ZIP32 preflight", () => {
  const statusOf = (entries: Array<{ path: string; size: number }>): number | undefined => {
    try {
      assertZip32Bounds(entries);
      return undefined;
    } catch (err) {
      return (err as { status?: number }).status;
    }
  };

  it("accepts archives inside the ZIP32 field limits", () => {
    expect(statusOf([])).toBeUndefined();
    expect(statusOf([{ path: "README.md", size: 1024 }])).toBeUndefined();
  });

  it("rejects archives past the ZIP32 field limits with a 422", () => {
    expect(statusOf(Array.from({ length: 65_536 }, (_, index) => ({ path: `f${index}`, size: 0 })))).toBe(422);
    expect(statusOf([{ path: "a".repeat(65_536), size: 0 }])).toBe(422);
    expect(statusOf([{ path: "a", size: 0xffffffff }])).toBe(422);
    expect(
      statusOf([
        { path: "a", size: 0xfffffffe },
        { path: "b", size: 0 },
      ]),
    ).toBe(422);
  });
});

const describeWithArchiveTools = process.platform === "win32" ? describe.skip : describe;

describeWithArchiveTools("GitHub archives with system tools", () => {
  let app: Hono;

  beforeEach(async () => {
    app = createTestApp().app;
    await putFile(app, "docs/guide.md", "# Guide\n");
    await putFile(
      app,
      "docs/a-really-long-directory-name-for-archive-entries/another-long-directory-name/notes.md",
      "long path\n",
    );
  });

  it("extracts the tarball with tar and the zipball with unzip", async () => {
    const head = await headSha(app);
    const prefix = `octocat-hello-world-${head.slice(0, 7)}`;
    const dir = mkdtempSync(join(tmpdir(), "emulate-github-archive-"));
    try {
      const tarball = await app.request(`${repoPath}/tarball`, { headers: authHeaders() });
      const tarPath = join(dir, "archive.tar.gz");
      writeFileSync(tarPath, await archiveBody(app, tarball.headers.get("location")!));

      const listed = execFileSync("tar", ["-tzf", tarPath], { encoding: "utf8" }).trim().split("\n");
      expect(listed).toContain(`${prefix}/README.md`);
      expect(listed).toContain(`${prefix}/docs/guide.md`);
      expect(listed).toContain(
        `${prefix}/docs/a-really-long-directory-name-for-archive-entries/another-long-directory-name/notes.md`,
      );

      execFileSync("tar", ["-xzf", tarPath, "-C", dir]);
      expect(readFileSync(join(dir, prefix, "README.md"), "utf8")).toBe("# hello-world\n");
      expect(readFileSync(join(dir, prefix, "docs", "guide.md"), "utf8")).toBe("# Guide\n");

      const zipball = await app.request(`${repoPath}/zipball`, { headers: authHeaders() });
      const zipPath = join(dir, "archive.zip");
      writeFileSync(zipPath, await archiveBody(app, zipball.headers.get("location")!));
      execFileSync("unzip", ["-qq", zipPath, "-d", join(dir, "unzipped")]);
      expect(readFileSync(join(dir, "unzipped", prefix, "docs", "guide.md"), "utf8")).toBe("# Guide\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
