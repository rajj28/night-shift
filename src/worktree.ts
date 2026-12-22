import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { defineHarness } from "@future-agi/omega-sdk";
import { runTracked } from "./children.ts";
import { readSecret } from "./config.ts";
import { clearStaleGitLocks } from "./git-recovery.ts";
import type {
  CommandResult,
  CommitResult,
  Config,
  Item,
  PushResult,
  Workspace,
  WorkspacePort
} from "./types.ts";

const GIT_TIMEOUT_MS = 120_000;
const NETWORK_RETRIES = 2;
const RETRY_BACKOFF_MS = 200;
const REMOTE = "origin";

export interface WorkspaceOptions {
  repoDir?: string;
}

interface GitOptions {
  env?: NodeJS.ProcessEnv;
  retries?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function git(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
  const retries = options.retries ?? 0;
  let lastMessage = "";
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const result = await runTracked("git", args, { cwd, timeoutMs: GIT_TIMEOUT_MS, env: options.env });
    if (result.exitCode === 0) return result.stdout;
    lastMessage = result.stderr.trim() || `exit code ${result.exitCode}`;
    if (attempt < retries) await sleep(RETRY_BACKOFF_MS * (attempt + 1));
  }
  throw new Error(`git ${args.join(" ")} failed: ${lastMessage}`);
}

async function refExists(cwd: string, ref: string): Promise<boolean> {
  const result = await runTracked("git", ["rev-parse", "--verify", "--quiet", ref], {
    cwd,
    timeoutMs: GIT_TIMEOUT_MS
  });
  return result.exitCode === 0;
}

function worktreeGitDir(path: string): string | null {
  const dotGit = join(path, ".git");
  if (!existsSync(dotGit)) return null;
  try {
    if (statSync(dotGit).isDirectory()) return dotGit;
    const text = readFileSync(dotGit, "utf8");
    const match = /^gitdir:\s*(.+)$/m.exec(text);
    if (match === null) return null;
    const target = match[1];
    return target === undefined ? null : resolve(path, target.trim());
  } catch {
    return null;
  }
}

function isCompleteWorktree(path: string): boolean {
  const gitDir = worktreeGitDir(path);
  if (gitDir === null) return false;
  return existsSync(join(gitDir, "index")) && !existsSync(join(gitDir, "locked"));
}

async function isWorktreeRegistered(repoRoot: string, path: string): Promise<boolean> {
  const result = await runTracked("git", ["worktree", "list", "--porcelain"], {
    cwd: repoRoot,
    timeoutMs: GIT_TIMEOUT_MS
  });
  if (result.exitCode !== 0) return false;
  const target = resolve(path);
  return result.stdout
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .some((line) => resolve(line.slice("worktree ".length).trim()) === target);
}

async function fetchOrigin(repoRoot: string, baseBranch: string): Promise<void> {
  const remotes = await git(repoRoot, ["remote"]);
  const names = remotes.split("\n").map((line) => line.trim());
  if (!names.includes(REMOTE)) return;
  await git(repoRoot, ["fetch", REMOTE, baseBranch], { retries: NETWORK_RETRIES });
}

async function resolveBaseRef(repoRoot: string, baseBranch: string): Promise<string> {
  const remoteRef = `refs/remotes/${REMOTE}/${baseBranch}`;
  if (await refExists(repoRoot, remoteRef)) return `${REMOTE}/${baseBranch}`;
  return baseBranch;
}

function workspaceFor(config: Config, repoRoot: string, item: Item): Workspace {
  return {
    itemId: item.id,
    branch: `night-shift/${item.id}`,
    path: resolve(repoRoot, config.paths.worktreesDir, item.id),
    baseBranch: config.target.branch
  };
}

function proofWorkspaceFor(config: Config, repoRoot: string, item: Item): Workspace {
  return {
    itemId: `${item.id}-proof`,
    branch: `proof/${item.id}`,
    path: resolve(repoRoot, config.paths.worktreesDir, `${item.id}-proof`),
    baseBranch: config.target.branch
  };
}

function safeJoin(root: string, relativePath: string): string {
  const base = resolve(root);
  const target = resolve(base, relativePath);
  if (target !== base && !target.startsWith(`${base}${sep}`)) {
    throw new Error(`Path escapes worktree: ${relativePath}`);
  }
  return target;
}

function authEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const tokenFile = process.env.GITHUB_TOKEN_FILE;
  if (tokenFile === undefined || tokenFile.trim() === "") return env;
  const token = readSecret("GITHUB_TOKEN_FILE");
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_CONFIG_COUNT = "1";
  env.GIT_CONFIG_KEY_0 = "http.extraHeader";
  env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${basic}`;
  return env;
}

function tokenize(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let hasToken = false;
  for (const char of command) {
    if (quote !== null) {
      if (char === quote) quote = null;
      else current += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      hasToken = true;
    } else if (/\s/.test(char)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      current += char;
      hasToken = true;
    }
  }
  if (quote !== null) throw new Error(`Unterminated quote in command: ${command}`);
  if (hasToken) tokens.push(current);
  return tokens;
}

function withTrailer(message: string, itemId: string): string {
  const trailer = `Night-Shift-Item: ${itemId}`;
  if (message.includes(trailer)) return message;
  const trimmed = message.trimEnd();
  return trimmed === "" ? trailer : `${trimmed}\n\n${trailer}`;
}

function parseRemoteSha(output: string): string | null {
  const line = output.split("\n").find((entry) => entry.trim() !== "");
  if (line === undefined) return null;
  const sha = line.split("\t")[0]?.trim();
  return sha === undefined || sha === "" ? null : sha;
}

function repoRefs(config: Config, item: Item): string[] {
  return [`refs/heads/night-shift/${item.id}`, `refs/remotes/${REMOTE}/${config.target.branch}`];
}

async function prepare(config: Config, repoRoot: string, item: Item): Promise<Workspace> {
  const workspace = workspaceFor(config, repoRoot, item);
  await clearStaleGitLocks(repoRoot, repoRefs(config, item));
  await fetchOrigin(repoRoot, workspace.baseBranch);
  const baseRef = await resolveBaseRef(repoRoot, workspace.baseBranch);
  await git(repoRoot, ["worktree", "prune"]);
  if (isCompleteWorktree(workspace.path)) {
    await clearStaleGitLocks(workspace.path);
    return workspace;
  }
  await removeWorktree(repoRoot, workspace.path);
  mkdirSync(dirname(workspace.path), { recursive: true });
  const branchRef = `refs/heads/${workspace.branch}`;
  if (await refExists(repoRoot, branchRef)) {
    await git(repoRoot, ["worktree", "add", workspace.path, workspace.branch]);
  } else {
    await git(repoRoot, ["worktree", "add", "-b", workspace.branch, workspace.path, baseRef]);
  }
  return workspace;
}

async function diff(config: Config, repoRoot: string, item: Item): Promise<string> {
  const workspace = workspaceFor(config, repoRoot, item);
  const baseRef = await resolveBaseRef(repoRoot, workspace.baseBranch);
  await runTracked("git", ["-C", workspace.path, "add", "-N", "--", "."], {
    cwd: workspace.path,
    timeoutMs: GIT_TIMEOUT_MS
  });
  const mergeBase = await runTracked("git", ["-C", workspace.path, "merge-base", baseRef, "HEAD"], {
    cwd: workspace.path,
    timeoutMs: GIT_TIMEOUT_MS
  });
  const base = mergeBase.exitCode === 0 && mergeBase.stdout.trim() !== "" ? mergeBase.stdout.trim() : baseRef;
  return git(workspace.path, ["diff", base]);
}

interface GovernedExecInput {
  command: string;
  args?: readonly string[];
}

interface GovernedExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
  evidence: {
    command: string[];
    cwd: string;
    exitCode: number;
    durationMs: number;
    metadata: { terminationReason: string };
  };
}

function governedRootFor(config: Config): string {
  return resolve(process.cwd(), config.paths.stateDir, "governed");
}

interface WorktreeProviderOptions {
  workspacePath: string;
  itemId: string;
  timeoutMs: number;
  onResult: (result: CommandResult) => void;
}

function createWorktreeProvider(options: WorktreeProviderOptions) {
  const { workspacePath, itemId, timeoutMs, onResult } = options;
  return {
    kind: "worktree",
    async createWorkspace() {
      return {
        id: `worktree-${itemId}`,
        rootDir: workspacePath,
        providerId: "night-shift-worktree",
        createdAt: new Date().toISOString()
      };
    },
    async exec(_workspace: unknown, input: GovernedExecInput): Promise<GovernedExecResult> {
      const started = Date.now();
      const result = await runTracked(input.command, [...(input.args ?? [])], {
        cwd: workspacePath,
        timeoutMs
      });
      onResult(result);
      const durationMs = Date.now() - started;
      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: result.timedOut,
        truncated: false,
        durationMs,
        evidence: {
          command: [input.command, ...(input.args ?? [])],
          cwd: workspacePath,
          exitCode: result.exitCode,
          durationMs,
          metadata: { terminationReason: result.timedOut ? "timeout" : "exited" }
        }
      };
    },
    async collectArtifacts(): Promise<never[]> {
      return [];
    },
    async destroyWorkspace(): Promise<void> {
      // The worktree belongs to the item; the governed command must not delete it.
    }
  };
}

async function runInWorkspace(
  config: Config,
  item: Item,
  workspacePath: string,
  command: string,
  timeoutMs: number
): Promise<CommandResult> {
  const tokens = tokenize(command);
  const program = tokens[0];
  if (program === undefined) throw new Error("Command is empty");
  const args = tokens.slice(1);
  let captured: CommandResult | undefined;
  const provider = createWorktreeProvider({
    workspacePath,
    itemId: item.id,
    timeoutMs,
    onResult: (result) => {
      captured = result;
    }
  });
  const harness = await defineHarness({
    name: "night-shift",
    rootDir: governedRootFor(config),
    sandbox: provider
  }).start();
  try {
    const result = await harness.runGovernedCommand({
      command: program,
      args,
      label: `night-shift ${item.id}`
    });
    const commandResult = captured ?? {
      exitCode: 1,
      stdout: "",
      stderr: "governed command produced no result",
      timedOut: false
    };
    return { ...commandResult, receiptStatus: result.receipt.status };
  } finally {
    await harness.stop();
  }
}

async function run(
  config: Config,
  repoRoot: string,
  item: Item,
  command: string,
  timeoutMs: number
): Promise<CommandResult> {
  const workspace = workspaceFor(config, repoRoot, item);
  return runInWorkspace(config, item, workspace.path, command, timeoutMs);
}

async function runProof(
  config: Config,
  repoRoot: string,
  item: Item,
  command: string,
  timeoutMs: number
): Promise<CommandResult> {
  const workspace = proofWorkspaceFor(config, repoRoot, item);
  return runInWorkspace(config, item, workspace.path, command, timeoutMs);
}

async function commit(config: Config, repoRoot: string, item: Item, message: string): Promise<CommitResult> {
  const workspace = workspaceFor(config, repoRoot, item);
  await clearStaleGitLocks(workspace.path);
  await git(workspace.path, ["add", "-A"]);
  const status = await git(workspace.path, ["status", "--porcelain"]);
  if (status.trim() === "") {
    const sha = (await git(workspace.path, ["rev-parse", "HEAD"])).trim();
    return { sha, committed: false };
  }
  await git(workspace.path, ["commit", "-m", withTrailer(message, item.id)]);
  const sha = (await git(workspace.path, ["rev-parse", "HEAD"])).trim();
  return { sha, committed: true };
}

async function push(config: Config, repoRoot: string, item: Item): Promise<PushResult> {
  const workspace = workspaceFor(config, repoRoot, item);
  const sha = (await git(workspace.path, ["rev-parse", "HEAD"])).trim();
  const env = authEnv();
  const remoteLine = await git(workspace.path, ["ls-remote", REMOTE, `refs/heads/${workspace.branch}`], {
    env,
    retries: NETWORK_RETRIES
  });
  if (parseRemoteSha(remoteLine) === sha) {
    return { branch: workspace.branch, sha, pushed: false };
  }
  await git(workspace.path, ["push", REMOTE, `${workspace.branch}:refs/heads/${workspace.branch}`], {
    env,
    retries: NETWORK_RETRIES
  });
  return { branch: workspace.branch, sha, pushed: true };
}

async function removeWorktree(repoRoot: string, path: string): Promise<void> {
  if (existsSync(path)) {
    const result = await runTracked("git", ["worktree", "remove", "--force", "--force", path], {
      cwd: repoRoot,
      timeoutMs: GIT_TIMEOUT_MS
    });
    if (result.exitCode !== 0) rmSync(path, { recursive: true, force: true });
  }
  if (await isWorktreeRegistered(repoRoot, path)) {
    await runTracked("git", ["worktree", "unlock", path], {
      cwd: repoRoot,
      timeoutMs: GIT_TIMEOUT_MS
    });
  }
  await runTracked("git", ["worktree", "prune"], { cwd: repoRoot, timeoutMs: GIT_TIMEOUT_MS });
}

async function cleanup(config: Config, repoRoot: string, item: Item): Promise<void> {
  const workspace = workspaceFor(config, repoRoot, item);
  await removeWorktree(repoRoot, workspace.path);
}

async function prepareProof(config: Config, repoRoot: string, item: Item): Promise<Workspace> {
  const workspace = proofWorkspaceFor(config, repoRoot, item);
  await clearStaleGitLocks(repoRoot, repoRefs(config, item));
  await fetchOrigin(repoRoot, workspace.baseBranch);
  const baseRef = await resolveBaseRef(repoRoot, workspace.baseBranch);
  await git(repoRoot, ["worktree", "prune"]);
  await removeWorktree(repoRoot, workspace.path);
  mkdirSync(dirname(workspace.path), { recursive: true });
  await git(repoRoot, ["worktree", "add", "--detach", workspace.path, baseRef]);
  return workspace;
}

async function copyProofFile(
  config: Config,
  repoRoot: string,
  item: Item,
  relativePath: string
): Promise<void> {
  const source = safeJoin(workspaceFor(config, repoRoot, item).path, relativePath);
  const target = safeJoin(proofWorkspaceFor(config, repoRoot, item).path, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
}

async function cleanupProof(config: Config, repoRoot: string, item: Item): Promise<void> {
  const workspace = proofWorkspaceFor(config, repoRoot, item);
  await removeWorktree(repoRoot, workspace.path);
}

async function proofFileExists(
  config: Config,
  repoRoot: string,
  item: Item,
  relativePath: string
): Promise<boolean> {
  const path = safeJoin(workspaceFor(config, repoRoot, item).path, relativePath);
  return existsSync(path) && statSync(path).isFile();
}

/** Create the workspace port backed by git worktrees in the current repository. */
export function createWorkspace(config: Config, options: WorkspaceOptions = {}): WorkspacePort {
  const fixedRoot = options.repoDir === undefined ? undefined : resolve(options.repoDir);
  const repoRoot = (): string => fixedRoot ?? process.cwd();
  return {
    prepare: (item) => prepare(config, repoRoot(), item),
    diff: (item) => diff(config, repoRoot(), item),
    run: (item, command, timeoutMs) => run(config, repoRoot(), item, command, timeoutMs),
    commit: (item, message) => commit(config, repoRoot(), item, message),
    push: (item) => push(config, repoRoot(), item),
    cleanup: (item) => cleanup(config, repoRoot(), item),
    prepareProof: (item) => prepareProof(config, repoRoot(), item),
    copyProofFile: (item, relativePath) => copyProofFile(config, repoRoot(), item, relativePath),
    runProof: (item, command, timeoutMs) => runProof(config, repoRoot(), item, command, timeoutMs),
    cleanupProof: (item) => cleanupProof(config, repoRoot(), item),
    proofFileExists: (item, relativePath) => proofFileExists(config, repoRoot(), item, relativePath)
  };
}
