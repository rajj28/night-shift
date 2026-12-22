import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureNightTag, itemBranch } from "../src/night-tag.ts";
import { childEnv, createWorkspace, RefusedError, runBaselineCheck } from "../src/worktree.ts";
import type { Config, Item } from "../src/types.ts";

const dirs: string[] = [];
const envNames = [
  "PATH",
  "GIT_ARG_LOG",
  "GITHUB_TOKEN_FILE",
  "SONAR_TOKEN_FILE",
  "SARVAM_KEY_FILE",
  "GITHUB_TOKEN",
  "TIRION_API_KEY"
] as const;
const savedEnv = new Map<string, string | undefined>();

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-worktree-"));
  dirs.push(dir);
  return dir;
}

function gitSync(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function installGitWrapper(root: string): void {
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const binDir = join(root, "bin");
  mkdirSync(binDir);
  const script = `#!/bin/sh
if [ -n "$GIT_ARG_LOG" ]; then
  printf '%s\\n' "$*" >> "$GIT_ARG_LOG"
fi
is_push=0
for arg in "$@"; do
  if [ "$arg" = "push" ]; then is_push=1; break; fi
done
if [ "$is_push" = "1" ]; then
  while [ "$1" != "push" ]; do shift; done
  shift
  remote=""
  refspec=""
  for arg in "$@"; do
    case "$arg" in
      -*) ;;
      *)
        if [ -z "$remote" ]; then
          remote="$arg"
        elif [ -z "$refspec" ]; then
          refspec="$arg"
        fi
        ;;
    esac
  done
  remote_url=$("${realGit}" remote get-url "$remote")
  src="\${refspec%%:*}"
  dst="\${refspec#*:}"
  if [ "$src" = "$refspec" ]; then
    dst="refs/heads/$src"
  fi
  exec "${realGit}" -C "$remote_url" fetch "$PWD" "$src:$dst"
fi
exec "${realGit}" "$@"
`;
  const wrapper = join(binDir, "git");
  writeFileSync(wrapper, script);
  chmodSync(wrapper, 0o755);
  process.env.PATH = `${binDir}:${savedEnv.get("PATH") ?? ""}`;
}

function setupRepo(): { root: string; repo: string; remote: string } {
  const root = tempDir();
  installGitWrapper(root);
  const remote = join(root, "remote.git");
  const repo = join(root, "repo");
  mkdirSync(repo);
  gitSync(root, ["init", "--bare", "-b", "master", remote]);
  gitSync(repo, ["init", "-b", "master"]);
  gitSync(repo, ["config", "user.name", "Test"]);
  gitSync(repo, ["config", "user.email", "test@example.com"]);
  writeFileSync(join(repo, "file.txt"), "base\n");
  gitSync(repo, ["add", "."]);
  gitSync(repo, ["commit", "-m", "initial"]);
  gitSync(repo, ["remote", "add", "origin", remote]);
  gitSync(remote, ["fetch", repo, "refs/heads/master:refs/heads/master"]);
  gitSync(repo, ["fetch", "origin"]);
  return { root, repo, remote };
}

function makeConfig(root: string): Config {
  return {
    target: { owner: "rajj28", repo: "express", branch: "master" },
    github: { apiUrl: "https://api.github.com" },
    sonar: { hostUrl: "https://sonarcloud.io", organization: "org", projectKey: "key", scan: "automatic" },
    commands: { test: "npm test", lint: "npm run lint" },
    rules: { allow: [], include: [], exclude: [] },
    limits: { retries: 2, maxChangedLines: 200, itemTimeoutMs: 5000, nightHours: 8 },
    tirion: {
      modelProfile: "sarvam",
      profiles: {
        sarvam: {
          provider: "sarvam",
          model: "deepseekv4.1-flash-1214",
          pricing: { currency: "INR", inputPerMillion: 14, cachedInputPerMillion: 0.25, outputPerMillion: 55 }
        }
      }
    },
    paths: {
      stateDir: join(root, "state"),
      runsDir: join(root, "runs"),
      worktreesDir: join(root, "worktrees"),
      targetDir: join(root, "target")
    }
  };
}

function makeItem(id = "rule-file"): Item {
  return {
    id,
    rule: "javascript:S1481",
    file: "file.txt",
    issueKeys: ["key-1"],
    messages: [{ line: 1, message: "Remove unused variable" }],
    status: "queued",
    attempts: 0
  };
}

beforeEach(() => {
  for (const name of envNames) savedEnv.set(name, process.env[name]);
});

afterEach(() => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("createWorkspace", () => {
  it("creates a worktree and branch from origin/master", async () => {
    const { root, repo } = setupRepo();
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    const ws = await workspace.prepare(item);

    expect(ws.itemId).toBe(item.id);
    expect(ws.branch).toBe("night-shift/rule-file");
    expect(ws.baseBranch).toBe("master");
    expect(existsSync(join(ws.path, "file.txt"))).toBe(true);
    expect(readFileSync(join(ws.path, "file.txt"), "utf8")).toBe("base\n");
    expect(gitSync(repo, ["branch", "--list", "night-shift/rule-file"])).toContain("night-shift/rule-file");
  });

  it("ignores an old local branch, worktree and remote branch when the state folder is fresh", async () => {
    const { root, repo, remote } = setupRepo();
    const item = makeItem();
    const oldBranch = `night-shift/${item.id}`;
    const oldWorktree = join(root, "worktrees", item.id);
    gitSync(repo, ["branch", oldBranch, "master"]);
    mkdirSync(dirname(oldWorktree), { recursive: true });
    gitSync(repo, ["worktree", "add", oldWorktree, oldBranch]);
    gitSync(remote, ["fetch", repo, `refs/heads/${oldBranch}:refs/heads/${oldBranch}`]);

    const stateDir = join(root, "state");
    const tag = ensureNightTag(stateDir, new Date("2026-01-02T03:04:05.000Z"));
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const ws = await workspace.prepare(item);

    expect(ws.branch).toBe(itemBranch(item.id, tag));
    expect(ws.branch).toBe(`night-shift/${tag}/${item.id}`);
    expect(ws.path).toBe(join(root, "worktrees", tag, item.id));
    expect(ws.path).not.toBe(oldWorktree);
    expect(existsSync(oldWorktree)).toBe(true);
    expect(readFileSync(join(ws.path, "file.txt"), "utf8")).toBe("base\n");
    expect(gitSync(repo, ["rev-parse", "--verify", `refs/heads/${oldBranch}`]).trim()).toMatch(
      /^[0-9a-f]{40}$/
    );
    expect(gitSync(remote, ["rev-parse", "--verify", `refs/heads/${oldBranch}`]).trim()).toMatch(
      /^[0-9a-f]{40}$/
    );

    writeFileSync(join(ws.path, "file.txt"), "changed\n");
    await workspace.diff(item);
    const commit = await workspace.commit(item, "Fix");
    const pushed = await workspace.push(item);
    expect(pushed.pushed).toBe(true);
    expect(gitSync(remote, ["rev-parse", `refs/heads/${ws.branch}`]).trim()).toBe(commit.sha);
    expect(gitSync(remote, ["rev-parse", `refs/heads/${oldBranch}`]).trim()).toBe(
      gitSync(repo, ["rev-parse", "master"]).trim()
    );
  });

  it("keeps the same branch when a night resumes after a crash", async () => {
    const { root, repo } = setupRepo();
    const item = makeItem();
    const stateDir = join(root, "state");
    const tag = ensureNightTag(stateDir, new Date("2026-01-02T03:04:05.000Z"));
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const first = await workspace.prepare(item);
    expect(first.branch).toBe(`night-shift/${tag}/${item.id}`);
    writeFileSync(join(first.path, "file.txt"), "changed\n");
    await workspace.diff(item);
    await workspace.commit(item, "Fix");
    await workspace.cleanup(item);

    const resumedTag = ensureNightTag(stateDir, new Date("2026-01-03T04:05:06.000Z"));
    expect(resumedTag).toBe(tag);
    const second = await workspace.prepare(item);
    expect(second.branch).toBe(first.branch);
    expect(second.path).toBe(first.path);
    expect(readFileSync(join(second.path, "file.txt"), "utf8")).toBe("changed\n");
  });

  it("keeps the old branch and worktree names for an old state folder with queue.json", async () => {
    const { root, repo } = setupRepo();
    const item = makeItem();
    const stateDir = join(root, "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "queue.json"), JSON.stringify({ items: [] }));

    expect(ensureNightTag(stateDir, new Date("2026-01-02T03:04:05.000Z"))).toBe("");
    expect(existsSync(join(stateDir, "night-tag"))).toBe(false);
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const ws = await workspace.prepare(item);
    expect(ws.branch).toBe(`night-shift/${item.id}`);
    expect(ws.path).toBe(join(root, "worktrees", item.id));
    expect(gitSync(repo, ["rev-parse", "--verify", `refs/heads/night-shift/${item.id}`]).trim()).toMatch(
      /^[0-9a-f]{40}$/
    );
  });

  it("puts the proof worktree under the night tag", async () => {
    const { root, repo } = setupRepo();
    const item = makeItem();
    const stateDir = join(root, "state");
    const tag = ensureNightTag(stateDir, new Date("2026-01-02T03:04:05.000Z"));
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    await workspace.prepare(item);
    const proof = await workspace.prepareProof(item);
    expect(proof.path).toBe(join(root, "worktrees", tag, `${item.id}-proof`));
    await workspace.cleanupProof(item);
  });

  it("reuses an existing worktree and keeps its changes", async () => {
    const { root, repo } = setupRepo();
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    const first = await workspace.prepare(item);
    writeFileSync(join(first.path, "file.txt"), "changed\n");

    const second = await workspace.prepare(item);
    expect(second.path).toBe(first.path);
    expect(readFileSync(join(second.path, "file.txt"), "utf8")).toBe("changed\n");
  });

  it("branches from the latest origin/master", async () => {
    const { root, repo, remote } = setupRepo();
    const other = join(root, "other");
    gitSync(root, ["clone", remote, other]);
    gitSync(other, ["config", "user.name", "Other"]);
    gitSync(other, ["config", "user.email", "other@example.com"]);
    writeFileSync(join(other, "new.txt"), "new\n");
    gitSync(other, ["add", "."]);
    gitSync(other, ["commit", "-m", "remote update"]);
    gitSync(remote, ["fetch", other, "refs/heads/master:refs/heads/master"]);

    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const ws = await workspace.prepare(makeItem());
    expect(existsSync(join(ws.path, "new.txt"))).toBe(true);
  });

  it("returns the worktree diff including untracked and committed changes", async () => {
    const { root, repo } = setupRepo();
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    const ws = await workspace.prepare(item);
    writeFileSync(join(ws.path, "file.txt"), "changed\n");
    writeFileSync(join(ws.path, "added.txt"), "new\n");

    const uncommitted = await workspace.diff(item);
    expect(uncommitted).toContain("changed");
    expect(uncommitted).toContain("added.txt");

    await workspace.commit(item, "Change file");
    const committed = await workspace.diff(item);
    expect(committed).toContain("changed");
    expect(committed).toContain("added.txt");
  });

  it("runs a command in the worktree and reports exit codes and timeouts", async () => {
    const { root, repo } = setupRepo();
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    const ws = await workspace.prepare(item);

    const ok = await workspace.run(item, 'node -e "console.log(process.cwd())"', 5000);
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout.trim()).toBe(ws.path);
    expect(ok.receiptStatus).toBe("passed");

    const failed = await workspace.run(item, 'node -e "process.exit(3)"', 5000);
    expect(failed.exitCode).toBe(3);
    expect(failed.receiptStatus).toBe("failed");

    const timedOut = await workspace.run(item, 'node -e "setTimeout(() => {}, 5000)"', 100);
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.receiptStatus).toBe("failed");

    const decisionsPath = join(root, "state", "governed", "promotion", "decisions.jsonl");
    expect(existsSync(decisionsPath)).toBe(true);
    const decisions = readFileSync(decisionsPath, "utf8");
    expect(decisions).toContain('"status":"passed"');
    expect(decisions).toContain('"status":"failed"');
  });

  it("commits changes with the item trailer and is idempotent", async () => {
    const { root, repo } = setupRepo();
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    const ws = await workspace.prepare(item);
    writeFileSync(join(ws.path, "file.txt"), "changed\n");
    await workspace.diff(item);

    const first = await workspace.commit(item, "Fix unused variable");
    expect(first.committed).toBe(true);
    expect(first.sha).toMatch(/^[0-9a-f]{40}$/);
    const message = gitSync(ws.path, ["log", "-1", "--format=%B"]);
    expect(message).toContain("Fix unused variable");
    expect(message).toContain("Night-Shift-Item: rule-file");

    const second = await workspace.commit(item, "Fix unused variable");
    expect(second.committed).toBe(false);
    expect(second.sha).toBe(first.sha);
  });

  it("pushes the branch and skips when the remote already has the sha", async () => {
    const { root, repo, remote } = setupRepo();
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    const ws = await workspace.prepare(item);
    writeFileSync(join(ws.path, "file.txt"), "changed\n");
    await workspace.diff(item);
    const commit = await workspace.commit(item, "Fix");

    const first = await workspace.push(item);
    expect(first.pushed).toBe(true);
    expect(first.sha).toBe(commit.sha);
    expect(gitSync(remote, ["rev-parse", "refs/heads/night-shift/rule-file"]).trim()).toBe(commit.sha);

    const second = await workspace.push(item);
    expect(second.pushed).toBe(false);
    expect(second.sha).toBe(commit.sha);
  });

  it("keeps the GitHub token out of git arguments and the remote URL", async () => {
    const { root, repo } = setupRepo();
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    const ws = await workspace.prepare(item);
    writeFileSync(join(ws.path, "file.txt"), "changed\n");
    await workspace.diff(item);
    await workspace.commit(item, "Fix");

    const token = "ghp_supersecrettoken123";
    const tokenFile = join(root, "token");
    writeFileSync(tokenFile, token);
    const logFile = join(root, "git-args.log");
    process.env.GITHUB_TOKEN_FILE = tokenFile;
    process.env.GIT_ARG_LOG = logFile;

    const result = await workspace.push(item);
    expect(result.pushed).toBe(true);
    expect(readFileSync(logFile, "utf8")).not.toContain(token);
    expect(gitSync(repo, ["remote", "get-url", "origin"])).not.toContain(token);
  });

  it("removes the worktree but keeps the branch", async () => {
    const { root, repo } = setupRepo();
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    const ws = await workspace.prepare(item);

    await workspace.cleanup(item);
    expect(existsSync(ws.path)).toBe(false);
    expect(gitSync(repo, ["branch", "--list", "night-shift/rule-file"])).toContain("night-shift/rule-file");

    await workspace.cleanup(item);
  });

  it("recreates a worktree for an existing branch", async () => {
    const { root, repo } = setupRepo();
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    const first = await workspace.prepare(item);
    writeFileSync(join(first.path, "file.txt"), "changed\n");
    await workspace.diff(item);
    await workspace.commit(item, "Fix");
    await workspace.cleanup(item);

    const second = await workspace.prepare(item);
    expect(readFileSync(join(second.path, "file.txt"), "utf8")).toBe("changed\n");
  });

  it("creates a temporary proof worktree at the base commit, copies one file and cleans it up", async () => {
    const { root, repo } = setupRepo();
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    const itemWorkspace = await workspace.prepare(item);
    writeFileSync(join(itemWorkspace.path, "file.txt"), "fixed\n");
    mkdirSync(join(itemWorkspace.path, "test", "proof"), { recursive: true });
    writeFileSync(join(itemWorkspace.path, "test", "proof", "item.test.js"), "assert.equal(1, 1);\n");

    expect(await workspace.proofFileExists(item, "test/proof/item.test.js")).toBe(true);
    expect(await workspace.proofFileExists(item, "test/proof/missing.test.js")).toBe(false);

    const proofWorkspace = await workspace.prepareProof(item);
    expect(proofWorkspace.path).not.toBe(itemWorkspace.path);
    expect(readFileSync(join(proofWorkspace.path, "file.txt"), "utf8")).toBe("base\n");
    expect(existsSync(join(proofWorkspace.path, "test", "proof", "item.test.js"))).toBe(false);

    await workspace.copyProofFile(item, "test/proof/item.test.js");
    expect(readFileSync(join(proofWorkspace.path, "test", "proof", "item.test.js"), "utf8")).toBe(
      "assert.equal(1, 1);\n"
    );

    const run = await workspace.runProof(item, 'node -e "console.log(process.cwd())"', 5000);
    expect(run.exitCode).toBe(0);
    expect(run.stdout.trim()).toBe(proofWorkspace.path);

    await workspace.cleanupProof(item);
    expect(existsSync(proofWorkspace.path)).toBe(false);
  });

  it("removes a leftover proof worktree when preparing again", async () => {
    const { root, repo } = setupRepo();
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    await workspace.prepare(item);
    const first = await workspace.prepareProof(item);
    writeFileSync(join(first.path, "leftover.txt"), "leftover\n");

    const second = await workspace.prepareProof(item);
    expect(second.path).toBe(first.path);
    expect(existsSync(join(second.path, "leftover.txt"))).toBe(false);
    expect(readFileSync(join(second.path, "file.txt"), "utf8")).toBe("base\n");
    await workspace.cleanupProof(item);
  });

  it("recreates an interrupted worktree with all files and an empty diff", async () => {
    const { root, repo } = setupRepo();
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    const first = await workspace.prepare(item);
    const gitDir = gitSync(first.path, ["rev-parse", "--absolute-git-dir"]).trim();
    rmSync(join(gitDir, "index"));
    writeFileSync(join(gitDir, "locked"), "");
    writeFileSync(join(gitDir, "index.lock"), "");
    rmSync(join(first.path, "file.txt"));

    const second = await workspace.prepare(item);
    expect(second.path).toBe(first.path);
    expect(readFileSync(join(second.path, "file.txt"), "utf8")).toBe("base\n");
    expect((await workspace.diff(item)).trim()).toBe("");
  });

  it("recreates an interrupted proof worktree when the directory exists", async () => {
    const { root, repo } = setupRepo();
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    await workspace.prepare(item);
    const first = await workspace.prepareProof(item);
    const gitDir = gitSync(first.path, ["rev-parse", "--absolute-git-dir"]).trim();
    rmSync(join(gitDir, "index"));
    writeFileSync(join(gitDir, "locked"), "");
    writeFileSync(join(gitDir, "index.lock"), "");
    rmSync(join(first.path, "file.txt"));

    const second = await workspace.prepareProof(item);
    expect(second.path).toBe(first.path);
    expect(readFileSync(join(second.path, "file.txt"), "utf8")).toBe("base\n");
    expect(gitSync(second.path, ["status", "--porcelain"]).trim()).toBe("");
    await workspace.cleanupProof(item);
  });

  it("recreates an interrupted proof worktree when the directory is missing", async () => {
    const { root, repo } = setupRepo();
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    await workspace.prepare(item);
    const first = await workspace.prepareProof(item);
    const gitDir = gitSync(first.path, ["rev-parse", "--absolute-git-dir"]).trim();
    writeFileSync(join(gitDir, "locked"), "");
    rmSync(first.path, { recursive: true, force: true });

    const second = await workspace.prepareProof(item);
    expect(second.path).toBe(first.path);
    expect(readFileSync(join(second.path, "file.txt"), "utf8")).toBe("base\n");
    expect(gitSync(second.path, ["status", "--porcelain"]).trim()).toBe("");
    await workspace.cleanupProof(item);
  });

  it("keeps an uncommitted edit in a complete worktree with a stale index.lock and can commit", async () => {
    const { root, repo } = setupRepo();
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    const first = await workspace.prepare(item);
    writeFileSync(join(first.path, "file.txt"), "changed\n");
    const gitDir = gitSync(first.path, ["rev-parse", "--absolute-git-dir"]).trim();
    writeFileSync(join(gitDir, "index.lock"), "");

    const second = await workspace.prepare(item);
    expect(readFileSync(join(second.path, "file.txt"), "utf8")).toBe("changed\n");
    writeFileSync(join(gitDir, "index.lock"), "");
    await workspace.diff(item);
    writeFileSync(join(gitDir, "index.lock"), "");
    const commit = await workspace.commit(item, "Fix");
    expect(commit.committed).toBe(true);
    expect(gitSync(second.path, ["show", "HEAD:file.txt"])).toBe("changed\n");
  });

  it("recovers from a killed git worktree add", async () => {
    const { root, repo, remote } = setupRepo();
    const manyDir = join(repo, "many");
    mkdirSync(manyDir, { recursive: true });
    for (let index = 0; index < 2500; index += 1) {
      writeFileSync(join(manyDir, `file-${index}.txt`), `content ${index}\n`);
    }
    gitSync(repo, ["add", "."]);
    gitSync(repo, ["commit", "-q", "-m", "many files"]);
    gitSync(remote, ["fetch", repo, "refs/heads/master:refs/heads/master"]);
    gitSync(repo, ["fetch", "origin"]);

    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    const worktreePath = join(root, "worktrees", item.id);
    mkdirSync(dirname(worktreePath), { recursive: true });
    const child = spawn(
      "git",
      ["worktree", "add", "-b", `night-shift/${item.id}`, worktreePath, "origin/master"],
      { cwd: repo, detached: true, stdio: "ignore" }
    );
    const exited = new Promise<void>((resolveExit) => {
      child.once("exit", () => resolveExit());
      child.once("error", () => resolveExit());
    });
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // The process group may already be gone.
      }
    }
    await exited;

    const ws = await workspace.prepare(item);
    expect(ws.path).toBe(worktreePath);
    expect(existsSync(join(ws.path, "file.txt"))).toBe(true);
    expect(existsSync(join(ws.path, "many", "file-0.txt"))).toBe(true);
    expect((await workspace.diff(item)).trim()).toBe("");
  });

  it("refuses to commit files changed after the guard", async () => {
    const { root, repo, remote } = setupRepo();
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    const ws = await workspace.prepare(item);
    const base = gitSync(repo, ["rev-parse", "refs/heads/night-shift/rule-file"]).trim();
    writeFileSync(join(ws.path, "file.txt"), "changed\n");
    await workspace.diff(item);
    writeFileSync(join(ws.path, "new.txt"), "new\n");
    writeFileSync(join(ws.path, "file.txt"), "changed again\n");

    await expect(workspace.commit(item, "Fix")).rejects.toThrow(RefusedError);
    await expect(workspace.commit(item, "Fix")).rejects.toThrow(/new\.txt/);
    await expect(workspace.commit(item, "Fix")).rejects.toThrow(/file\.txt/);
    expect(gitSync(repo, ["rev-parse", "refs/heads/night-shift/rule-file"]).trim()).toBe(base);
    expect(gitSync(remote, ["branch", "--list", "night-shift/rule-file"]).trim()).toBe("");
  });

  it("never runs pre-commit, pre-push or post-checkout hooks", async () => {
    const { root, repo } = setupRepo();
    const marker = join(root, "hook-ran");
    const hooksDir = join(repo, ".git", "hooks");
    mkdirSync(hooksDir, { recursive: true });
    for (const hook of ["pre-commit", "pre-push", "post-checkout"]) {
      const path = join(hooksDir, hook);
      writeFileSync(path, `#!/bin/sh\ntouch '${marker}'\n`);
      chmodSync(path, 0o755);
    }
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    const ws = await workspace.prepare(item);
    writeFileSync(join(ws.path, "file.txt"), "changed\n");
    await workspace.diff(item);
    await workspace.commit(item, "Fix");
    await workspace.push(item);

    expect(existsSync(marker)).toBe(false);
  });

  it("hides secret env vars from run() and keeps PATH and HOME in childEnv", async () => {
    const { root, repo } = setupRepo();
    process.env.GITHUB_TOKEN_FILE = "/tmp/github-token";
    process.env.SONAR_TOKEN_FILE = "/tmp/sonar-token";
    process.env.SARVAM_KEY_FILE = "/tmp/sarvam-key";
    process.env.GITHUB_TOKEN = "ghp_secret";
    process.env.TIRION_API_KEY = "kept";
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    await workspace.prepare(item);

    const result = await workspace.run(
      item,
      "node -e \"console.log(Object.keys(process.env).join(' '))\"",
      5000
    );
    expect(result.exitCode).toBe(0);
    const names = result.stdout.trim().split(/\s+/);
    expect(names).not.toContain("GITHUB_TOKEN_FILE");
    expect(names).not.toContain("SONAR_TOKEN_FILE");
    expect(names).not.toContain("SARVAM_KEY_FILE");
    expect(names).not.toContain("GITHUB_TOKEN");
    expect(names).toContain("PATH");
    expect(names).toContain("HOME");

    const env = childEnv();
    expect(env.PATH).toBe(process.env.PATH);
    expect(env.HOME).toBe(process.env.HOME);
    expect(env.TIRION_API_KEY).toBeUndefined();
    expect(childEnv({ keepTirion: true }).TIRION_API_KEY).toBe("kept");
  });

  it("ignores commits made inside the worktree and pins the base commit", async () => {
    const { root, repo } = setupRepo();
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    const ws = await workspace.prepare(item);
    const base = gitSync(repo, ["rev-parse", "refs/heads/night-shift/rule-file"]).trim();
    writeFileSync(join(ws.path, "file.txt"), "changed\n");
    gitSync(ws.path, ["add", "."]);
    gitSync(ws.path, ["commit", "-m", "coder commit"]);
    gitSync(ws.path, ["update-ref", "refs/remotes/origin/master", "HEAD"]);

    const diff = await workspace.diff(item);
    expect(diff).toContain("changed");
    const commit = await workspace.commit(item, "Fix");
    const parents = gitSync(repo, ["rev-list", "--parents", "-n", "1", commit.sha]).trim().split(" ");
    expect(parents).toEqual([commit.sha, base]);
  });

  it("removes ignored node_modules after diff but keeps a symlink target outside", async () => {
    const { root, repo } = setupRepo();
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(join(repo, ".git", "info", "exclude"), "node_modules\n");
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    const ws = await workspace.prepare(item);
    mkdirSync(join(ws.path, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(ws.path, "node_modules", ".bin", "x"), "#!/bin/sh\n");
    gitSync(ws.path, ["add", "-f", "node_modules/.bin/x"]);

    await workspace.diff(item);
    expect(existsSync(join(ws.path, "node_modules", ".bin", "x"))).toBe(false);

    const outside = join(root, "outside", "node_modules", ".bin");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "y"), "keep\n");
    symlinkSync(join(root, "outside", "node_modules"), join(ws.path, "node_modules"));
    await workspace.diff(item);
    expect(existsSync(join(ws.path, "node_modules"))).toBe(false);
    expect(readFileSync(join(outside, "y"), "utf8")).toBe("keep\n");
  });

  it("links target node_modules while a command runs and removes it afterwards", async () => {
    const { root, repo } = setupRepo();
    mkdirSync(join(repo, "node_modules", "x"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "x", "index.js"), "module.exports = 42;\n");
    const config = makeConfig(root);
    config.paths.linkNodeModules = true;
    const workspace = createWorkspace(config, { repoDir: repo });
    const item = makeItem();
    const ws = await workspace.prepare(item);

    const result = await workspace.run(
      item,
      'node -e "const fs=require(\'fs\');console.log(fs.lstatSync(\'node_modules\').isSymbolicLink(),fs.readFileSync(\'node_modules/x/index.js\',\'utf8\').trim())"',
      5000
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("true module.exports = 42;");
    expect(existsSync(join(ws.path, "node_modules"))).toBe(false);
    expect(readFileSync(join(repo, "node_modules", "x", "index.js"), "utf8")).toBe(
      "module.exports = 42;\n"
    );
  });

  it("removes the node_modules link after a failing command", async () => {
    const { root, repo } = setupRepo();
    mkdirSync(join(repo, "node_modules", "x"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "x", "index.js"), "module.exports = 42;\n");
    const config = makeConfig(root);
    config.paths.linkNodeModules = true;
    const workspace = createWorkspace(config, { repoDir: repo });
    const item = makeItem();
    const ws = await workspace.prepare(item);

    const result = await workspace.run(
      item,
      'node -e "require(\'fs\').accessSync(\'node_modules/x/index.js\');process.exit(3)"',
      5000
    );
    expect(result.exitCode).toBe(3);
    expect(existsSync(join(ws.path, "node_modules"))).toBe(false);
    expect(readFileSync(join(repo, "node_modules", "x", "index.js"), "utf8")).toBe(
      "module.exports = 42;\n"
    );
  });

  it("removes a leftover node_modules link before committing and keeps it out of the commit", async () => {
    const { root, repo } = setupRepo();
    mkdirSync(join(repo, "node_modules", "x"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "x", "index.js"), "module.exports = 42;\n");
    const config = makeConfig(root);
    config.paths.linkNodeModules = true;
    const workspace = createWorkspace(config, { repoDir: repo });
    const item = makeItem();
    const ws = await workspace.prepare(item);
    writeFileSync(join(ws.path, "file.txt"), "changed\n");
    await workspace.diff(item);
    symlinkSync(join(repo, "node_modules"), join(ws.path, "node_modules"));

    const commit = await workspace.commit(item, "Fix");
    expect(commit.committed).toBe(true);
    expect(existsSync(join(ws.path, "node_modules"))).toBe(false);
    const files = gitSync(ws.path, ["ls-tree", "-r", "--name-only", commit.sha]);
    expect(files).not.toContain("node_modules");
    expect(files).toContain("file.txt");
    expect(readFileSync(join(repo, "node_modules", "x", "index.js"), "utf8")).toBe(
      "module.exports = 42;\n"
    );
  });

  it("removes a leftover node_modules link when reusing a worktree", async () => {
    const { root, repo } = setupRepo();
    mkdirSync(join(repo, "node_modules", "x"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "x", "index.js"), "module.exports = 42;\n");
    const config = makeConfig(root);
    config.paths.linkNodeModules = true;
    const workspace = createWorkspace(config, { repoDir: repo });
    const item = makeItem();
    const first = await workspace.prepare(item);
    symlinkSync(join(repo, "node_modules"), join(first.path, "node_modules"));

    const second = await workspace.prepare(item);
    expect(existsSync(join(second.path, "node_modules"))).toBe(false);
    expect(readFileSync(join(repo, "node_modules", "x", "index.js"), "utf8")).toBe(
      "module.exports = 42;\n"
    );
  });

  it("leaves a real node_modules directory in the worktree alone", async () => {
    const { root, repo } = setupRepo();
    mkdirSync(join(repo, "node_modules", "x"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "x", "index.js"), "target\n");
    const config = makeConfig(root);
    config.paths.linkNodeModules = true;
    const workspace = createWorkspace(config, { repoDir: repo });
    const item = makeItem();
    const ws = await workspace.prepare(item);
    mkdirSync(join(ws.path, "node_modules", "local"), { recursive: true });
    writeFileSync(join(ws.path, "node_modules", "local", "index.js"), "local\n");

    const result = await workspace.run(
      item,
      'node -e "console.log(require(\'fs\').readFileSync(\'node_modules/local/index.js\',\'utf8\').trim())"',
      5000
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("local");
    expect(lstatSync(join(ws.path, "node_modules")).isDirectory()).toBe(true);
    expect(lstatSync(join(ws.path, "node_modules")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(ws.path, "node_modules", "local", "index.js"), "utf8")).toBe("local\n");
  });

  it("does not link node_modules when the option is off", async () => {
    const { root, repo } = setupRepo();
    mkdirSync(join(repo, "node_modules", "x"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "x", "index.js"), "target\n");
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    const ws = await workspace.prepare(item);

    const result = await workspace.run(
      item,
      'node -e "console.log(require(\'fs\').existsSync(\'node_modules\'))"',
      5000
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("false");
    expect(existsSync(join(ws.path, "node_modules"))).toBe(false);
  });

  it("refuses commit without diff and stacks a second commit on the first", async () => {
    const { root, repo, remote } = setupRepo();
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    const ws = await workspace.prepare(item);
    writeFileSync(join(ws.path, "file.txt"), "one\n");
    await expect(workspace.commit(item, "Fix")).rejects.toThrow(RefusedError);

    await workspace.diff(item);
    const first = await workspace.commit(item, "First");
    expect(first.committed).toBe(true);
    const firstPush = await workspace.push(item);
    expect(firstPush.pushed).toBe(true);

    writeFileSync(join(ws.path, "file.txt"), "two\n");
    await workspace.diff(item);
    const second = await workspace.commit(item, "Second");
    expect(second.committed).toBe(true);
    expect(gitSync(repo, ["rev-parse", `${second.sha}^`]).trim()).toBe(first.sha);
    const secondPush = await workspace.push(item);
    expect(secondPush.pushed).toBe(true);
    expect(gitSync(remote, ["rev-parse", "refs/heads/night-shift/rule-file"]).trim()).toBe(second.sha);
  });

  it("reads a gitdir file with a long whitespace run quickly", async () => {
    const { root, repo } = setupRepo();
    const workspace = createWorkspace(makeConfig(root), { repoDir: repo });
    const item = makeItem();
    const ws = await workspace.prepare(item);
    const gitDir = gitSync(ws.path, ["rev-parse", "--absolute-git-dir"]).trim();
    writeFileSync(join(ws.path, ".git"), `gitdir:${" ".repeat(50_000)}${gitDir}\n`);
    const started = performance.now();
    const diff = await workspace.diff(item);
    expect(diff.trim()).toBe("");
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("runs the baseline on the base commit, links node_modules and removes only its worktree", async () => {
    const { root, repo } = setupRepo();
    const config = makeConfig(root);
    config.paths.linkNodeModules = true;
    mkdirSync(join(repo, "node_modules"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "marker.txt"), "ok\n");
    config.commands = {
      test: "node -e \"const fs=require('fs');process.exit(fs.existsSync('node_modules/marker.txt')&&fs.readFileSync('file.txt','utf8').startsWith('base')?0:1)\"",
      lint: "node -e \"process.exit(0)\""
    };
    const workspace = createWorkspace(config, { repoDir: repo });
    const item = makeItem();
    const ws = await workspace.prepare(item);
    writeFileSync(join(ws.path, "file.txt"), "changed\n");
    const baselinePath = join(root, "worktrees", "baseline-check");
    mkdirSync(dirname(baselinePath), { recursive: true });
    gitSync(repo, ["worktree", "add", "--detach", baselinePath, "master"]);
    expect(existsSync(baselinePath)).toBe(true);

    const result = await runBaselineCheck(config, { repoDir: repo });

    expect(result.ok).toBe(true);
    expect(result.results.map((entry) => entry.name)).toEqual(["test", "lint"]);
    expect(result.results.every((entry) => entry.ok)).toBe(true);
    expect(result.results.every((entry) => entry.lines.length === 0)).toBe(true);
    expect(existsSync(baselinePath)).toBe(false);
    expect(gitSync(repo, ["worktree", "list", "--porcelain"])).not.toContain("baseline-check");
    expect(existsSync(ws.path)).toBe(true);
    expect(readFileSync(join(ws.path, "file.txt"), "utf8")).toBe("changed\n");
  });

  it("reports a failing baseline command and still removes its worktree", async () => {
    const { root, repo } = setupRepo();
    const config = makeConfig(root);
    config.commands = {
      test: "node -e \"for (let i = 1; i <= 8; i += 1) console.error('line ' + i); process.exit(2)\"",
      lint: "node -e \"process.exit(0)\""
    };
    const workspace = createWorkspace(config, { repoDir: repo });
    const ws = await workspace.prepare(makeItem());
    const baselinePath = join(root, "worktrees", "baseline-check");

    const result = await runBaselineCheck(config, { repoDir: repo });

    expect(result.ok).toBe(false);
    const testResult = result.results.find((entry) => entry.name === "test");
    expect(testResult?.ok).toBe(false);
    expect(testResult?.lines).toEqual(["line 4", "line 5", "line 6", "line 7", "line 8"]);
    expect(result.results.find((entry) => entry.name === "lint")?.ok).toBe(true);
    expect(existsSync(baselinePath)).toBe(false);
    expect(existsSync(ws.path)).toBe(true);
  });
});
