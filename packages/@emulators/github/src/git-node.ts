import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import {
  OUTPUT_LIMIT_MESSAGE,
  type GitCommandResult,
  type GitExecutor,
  type GitRunOptions,
} from "./routes/git-http.js";

/**
 * The Node implementation of the git transport's environment work. Only a Node entry imports this module, so a
 * browser bundle never pulls in the process and filesystem APIs a git server needs.
 */

const GIT_TIMEOUT_MS = 60_000;

/** Kills git and any hook or helper it started, not just the process this module spawned. */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === "win32") child.kill("SIGKILL");
    else process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/**
 * The environment the server's git runs with. Every variable git reads under the GIT_ prefix is dropped from the
 * emulator's own environment, so an inherited GIT_DIR, GIT_OBJECT_DIRECTORY, GIT_CONFIG_COUNT, GIT_EXEC_PATH or
 * similar cannot point the server at another repository or inject configuration such as a hooks path. Only the
 * settings this module chooses are set.
 */
export function gitEnvironment(base: NodeJS.ProcessEnv, protocol: string | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (key.toUpperCase().startsWith("GIT_")) continue;
    env[key] = value;
  }
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    GIT_PROTOCOL: protocol ?? "",
    LC_ALL: "C",
  };
}

function runGit(args: string[], cwd: string, options: GitRunOptions = {}): Promise<GitCommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      // Its own process group, so a timeout can end every process git started.
      detached: process.platform !== "win32",
      env: gitEnvironment(process.env, options.protocol),
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let overLimit = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, GIT_TIMEOUT_MS);
    timer.unref();

    // A git process that exits before reading all of its input closes the pipe, and a write error there must not
    // become an unhandled error event.
    child.stdin.on("error", () => {});
    child.stdout.on("data", (chunk: Buffer) => {
      if (overLimit) return;
      stdoutBytes += chunk.byteLength;
      if (options.maxOutputBytes !== undefined && stdoutBytes > options.maxOutputBytes) {
        // Stop collecting and end git, so a command whose output outgrows its bound never buffers all of it.
        overLimit = true;
        stdout.length = 0;
        killTree(child);
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const message = Buffer.concat(stderr).toString("utf8");
      if (overLimit) {
        resolve({ code: null, stdout: Buffer.alloc(0), stderr: `${message}\n${OUTPUT_LIMIT_MESSAGE}`.trim() });
        return;
      }
      resolve({
        code: timedOut ? null : code,
        stdout: Buffer.concat(stdout),
        stderr: timedOut ? `${message}\ngit timed out`.trim() : message,
      });
    });
    child.stdin.end(options.input);
  });
}

export const nodeGitExecutor: GitExecutor = {
  createWorkspace() {
    return mkdtemp(join(tmpdir(), "emulate-git-"));
  },
  async makeDirectory(path) {
    await mkdir(path, { recursive: true });
  },
  async writeFile(path, data) {
    await writeFile(path, data);
  },
  async removeTree(path) {
    await rm(path, { recursive: true, force: true }).catch(() => {});
  },
  run: runGit,
};
