import { existsSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { runTracked } from "./children.ts";

const GIT_TIMEOUT_MS = 120_000;

interface GitDirectories {
  gitDir: string;
  commonDir: string;
}

function removeIfExists(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function gitDirectories(dir: string): Promise<GitDirectories | null> {
  if (!existsSync(dir)) return null;
  const result = await runTracked("git", ["-C", dir, "rev-parse", "--git-dir", "--git-common-dir"], {
    cwd: dir,
    timeoutMs: GIT_TIMEOUT_MS
  });
  if (result.exitCode !== 0) return null;
  const lines = result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const gitDir = lines[0];
  const commonDir = lines[1];
  if (gitDir === undefined || commonDir === undefined) return null;
  return {
    gitDir: resolve(dir, gitDir),
    commonDir: resolve(dir, commonDir)
  };
}

/**
 * Remove git lock files left behind by a killed process.
 * Only index/HEAD locks in the git directory, the requested ref locks, and
 * common-directory locks when no gc is running are removed.
 */
export async function clearStaleGitLocks(dir: string, refs: string[] = []): Promise<void> {
  const dirs = await gitDirectories(dir);
  if (dirs === null) return;
  removeIfExists(join(dirs.gitDir, "index.lock"));
  removeIfExists(join(dirs.gitDir, "HEAD.lock"));
  for (const ref of refs) {
    removeIfExists(join(dirs.commonDir, `${ref}.lock`));
  }
  if (!existsSync(join(dirs.commonDir, "gc.pid"))) {
    removeIfExists(join(dirs.commonDir, "packed-refs.lock"));
    removeIfExists(join(dirs.commonDir, "config.lock"));
    removeIfExists(join(dirs.commonDir, "shallow.lock"));
  }
}
