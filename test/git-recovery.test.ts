import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clearStaleGitLocks } from "../src/git-recovery.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-git-recovery-"));
  dirs.push(dir);
  return dir;
}

function gitSync(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function setupRepo(): { root: string; repo: string } {
  const root = tempDir();
  const repo = join(root, "repo");
  mkdirSync(repo);
  gitSync(repo, ["init", "-q", "-b", "master"]);
  gitSync(repo, ["config", "user.name", "Test"]);
  gitSync(repo, ["config", "user.email", "test@example.com"]);
  writeFileSync(join(repo, "file.txt"), "base\n");
  gitSync(repo, ["add", "."]);
  gitSync(repo, ["commit", "-q", "-m", "initial"]);
  return { root, repo };
}

function plant(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "lock\n");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("clearStaleGitLocks", () => {
  it("removes index, HEAD, requested ref and common locks when no gc is running", async () => {
    const { repo } = setupRepo();
    const gitDir = join(repo, ".git");
    const indexLock = join(gitDir, "index.lock");
    const headLock = join(gitDir, "HEAD.lock");
    const itemRefLock = join(gitDir, "refs", "heads", "night-shift", "item.lock");
    const baseRefLock = join(gitDir, "refs", "remotes", "origin", "master.lock");
    const otherRefLock = join(gitDir, "refs", "heads", "other.lock");
    const packedRefsLock = join(gitDir, "packed-refs.lock");
    const configLock = join(gitDir, "config.lock");
    const shallowLock = join(gitDir, "shallow.lock");
    for (const path of [
      indexLock,
      headLock,
      itemRefLock,
      baseRefLock,
      otherRefLock,
      packedRefsLock,
      configLock,
      shallowLock
    ]) {
      plant(path);
    }

    await clearStaleGitLocks(repo, ["refs/heads/night-shift/item", "refs/remotes/origin/master"]);

    expect(existsSync(indexLock)).toBe(false);
    expect(existsSync(headLock)).toBe(false);
    expect(existsSync(itemRefLock)).toBe(false);
    expect(existsSync(baseRefLock)).toBe(false);
    expect(existsSync(packedRefsLock)).toBe(false);
    expect(existsSync(configLock)).toBe(false);
    expect(existsSync(shallowLock)).toBe(false);
    expect(existsSync(otherRefLock)).toBe(true);
  }, 30_000);

  it("keeps common locks while gc.pid exists", async () => {
    const { repo } = setupRepo();
    const gitDir = join(repo, ".git");
    const indexLock = join(gitDir, "index.lock");
    const headLock = join(gitDir, "HEAD.lock");
    const itemRefLock = join(gitDir, "refs", "heads", "night-shift", "item.lock");
    const packedRefsLock = join(gitDir, "packed-refs.lock");
    const configLock = join(gitDir, "config.lock");
    const shallowLock = join(gitDir, "shallow.lock");
    const gcPid = join(gitDir, "gc.pid");
    for (const path of [
      indexLock,
      headLock,
      itemRefLock,
      packedRefsLock,
      configLock,
      shallowLock,
      gcPid
    ]) {
      plant(path);
    }

    await clearStaleGitLocks(repo, ["refs/heads/night-shift/item"]);

    expect(existsSync(indexLock)).toBe(false);
    expect(existsSync(headLock)).toBe(false);
    expect(existsSync(itemRefLock)).toBe(false);
    expect(existsSync(packedRefsLock)).toBe(true);
    expect(existsSync(configLock)).toBe(true);
    expect(existsSync(shallowLock)).toBe(true);
    expect(existsSync(gcPid)).toBe(true);
  }, 30_000);

  it("clears locks in a linked worktree without touching the main index lock", async () => {
    const { root, repo } = setupRepo();
    const worktree = join(root, "worktree");
    gitSync(repo, ["worktree", "add", "-q", "-b", "wt-branch", worktree]);
    const worktreeGitDir = gitSync(worktree, ["rev-parse", "--absolute-git-dir"]).trim();
    const worktreeIndexLock = join(worktreeGitDir, "index.lock");
    const worktreeHeadLock = join(worktreeGitDir, "HEAD.lock");
    const mainIndexLock = join(repo, ".git", "index.lock");
    const refLock = join(repo, ".git", "refs", "heads", "wt-branch.lock");
    for (const path of [worktreeIndexLock, worktreeHeadLock, mainIndexLock, refLock]) {
      plant(path);
    }

    await clearStaleGitLocks(worktree, ["refs/heads/wt-branch"]);

    expect(existsSync(worktreeIndexLock)).toBe(false);
    expect(existsSync(worktreeHeadLock)).toBe(false);
    expect(existsSync(refLock)).toBe(false);
    expect(existsSync(mainIndexLock)).toBe(true);
  }, 30_000);

  it("ignores missing files and non-git directories", async () => {
    const { repo } = setupRepo();
    await expect(clearStaleGitLocks(repo, ["refs/heads/missing"])).resolves.toBeUndefined();
    const plain = tempDir();
    await expect(clearStaleGitLocks(plain)).resolves.toBeUndefined();
  }, 30_000);
});
