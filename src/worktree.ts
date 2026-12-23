import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { defineHarness } from "@future-agi/omega-sdk";
import { runTracked, type TrackedResult } from "./children.ts";
import { tokenize } from "./command.ts";
import { readSecret } from "./config.ts";
import { clearStaleGitLocks } from "./git-recovery.ts";
import { itemBranch, itemWorktreeName, nightTag } from "./night-tag.ts";
import { readJson, writeJsonAtomic } from "./store.ts";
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
const GIT_SAFETY_ARGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.quotePath=false"
];
const SECRET_ENV = /(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|_KEY)(?:_FILE)?$/i;
const DROPPED_ENV = new Set(["SSH_AUTH_SOCK", "SSH_ASKPASS", "GIT_ASKPASS"]);

export class RefusedError extends Error {}

export interface WorkspaceOptions {
  repoDir?: string;
}

interface GitOptions {
  env?: NodeJS.ProcessEnv;
  retries?: number;
}

interface Pin {
  repoRoot: string;
  base: string;
  approved?: string;
  last?: string;
}

interface PinStore {
  get(itemId: string): Pin | null;
  save(itemId: string, pin: Pin): void;
}

interface OurWorktree {
  path: string;
  gitDir: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

/** Copy process.env without secrets, git config overrides or ssh agent settings. */
export function childEnv(options: { keepTirion?: boolean } = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (options.keepTirion === true && name.startsWith("TIRION_")) {
      env[name] = value;
      continue;
    }
    if (SECRET_ENV.test(name)) continue;
    if (name.startsWith("GIT_CONFIG_")) continue;
    if (DROPPED_ENV.has(name)) continue;
    env[name] = value;
  }
  return env;
}

async function gitRun(cwd: string, args: string[], options: GitOptions = {}): Promise<TrackedResult> {
  const env = options.env ?? childEnv();
  const retries = options.retries ?? 0;
  let last: TrackedResult = { exitCode: 1, stdout: "", stderr: "", timedOut: false };
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    last = await runTracked("git", [...GIT_SAFETY_ARGS, ...args], {
      cwd,
      timeoutMs: GIT_TIMEOUT_MS,
      env
    });
    if (last.exitCode === 0) return last;
    if (attempt < retries) await sleep(RETRY_BACKOFF_MS * (attempt + 1));
  }
  return last;
}

async function git(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
  const result = await gitRun(cwd, args, options);
  if (result.exitCode === 0) return result.stdout;
  const message = result.stderr.trim() || `exit code ${result.exitCode}`;
  throw new Error(`git ${args.join(" ")} failed: ${message}`);
}

async function refExists(cwd: string, ref: string): Promise<boolean> {
  const result = await gitRun(cwd, ["rev-parse", "--verify", "--quiet", ref]);
  return result.exitCode === 0;
}

function isLineTerminator(ch: string): boolean {
  return ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
}

function isWhitespaceChar(ch: string): boolean {
  return ch !== "" && /\s/.test(ch);
}

function parseGitDirFile(text: string): string | null {
  let index = text.indexOf("gitdir:");
  while (index !== -1) {
    const atLineStart = index === 0 || isLineTerminator(text.charAt(index - 1));
    if (atLineStart) {
      const start = index + 7;
      let pos = start;
      while (pos < text.length && isWhitespaceChar(text.charAt(pos))) pos += 1;
      if (pos < text.length && !isLineTerminator(text.charAt(pos))) {
        let end = pos;
        while (end < text.length && !isLineTerminator(text.charAt(end))) end += 1;
        return text.slice(pos, end);
      }
      let lastNonTerminator = -1;
      for (let scan = start; scan < pos; scan += 1) {
        if (!isLineTerminator(text.charAt(scan))) lastNonTerminator = scan;
      }
      if (lastNonTerminator !== -1) return text.charAt(lastNonTerminator);
    }
    index = text.indexOf("gitdir:", index + 1);
  }
  return null;
}

function worktreeGitDir(path: string): string | null {
  const dotGit = join(path, ".git");
  if (!existsSync(dotGit)) return null;
  try {
    if (statSync(dotGit).isDirectory()) return dotGit;
    const text = readFileSync(dotGit, "utf8");
    const target = parseGitDirFile(text);
    return target === null ? null : resolve(path, target.trim());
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
  const result = await gitRun(repoRoot, ["worktree", "list", "--porcelain"]);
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

function nightTagFor(config: Config): string {
  return nightTag(resolve(process.cwd(), config.paths.stateDir));
}

function workspaceFor(config: Config, repoRoot: string, item: Item): Workspace {
  const tag = nightTagFor(config);
  return {
    itemId: item.id,
    branch: itemBranch(item.id, tag),
    path: resolve(repoRoot, config.paths.worktreesDir, itemWorktreeName(item.id, tag)),
    baseBranch: config.target.branch
  };
}

function proofWorkspaceFor(config: Config, repoRoot: string, item: Item): Workspace {
  const tag = nightTagFor(config);
  return {
    itemId: `${item.id}-proof`,
    branch: `proof/${item.id}`,
    path: resolve(repoRoot, config.paths.worktreesDir, itemWorktreeName(`${item.id}-proof`, tag)),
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

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function targetNodeModulesFor(config: Config, repoRoot: string): string | null {
  return config.paths.linkNodeModules === true ? join(repoRoot, "node_modules") : null;
}

function removeNodeModulesLink(workspacePath: string, targetNodeModules: string): void {
  const linkPath = join(workspacePath, "node_modules");
  try {
    if (!lstatSync(linkPath).isSymbolicLink()) return;
  } catch {
    return;
  }
  let linkTarget: string;
  try {
    linkTarget = readlinkSync(linkPath);
  } catch {
    return;
  }
  if (resolve(workspacePath, linkTarget) !== resolve(targetNodeModules)) return;
  unlinkSync(linkPath);
}

function linkNodeModules(workspacePath: string, targetNodeModules: string): void {
  if (!isDirectory(targetNodeModules)) return;
  const linkPath = join(workspacePath, "node_modules");
  try {
    lstatSync(linkPath);
    return;
  } catch {
    // The working copy has no node_modules entry yet.
  }
  symlinkSync(resolve(targetNodeModules), linkPath, "dir");
}

function authEnv(): NodeJS.ProcessEnv {
  const env = childEnv();
  const tokenFile = process.env.GITHUB_TOKEN_FILE;
  if (tokenFile === undefined || tokenFile.trim() === "") return env;
  const token = readSecret("GITHUB_TOKEN_FILE");
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_CONFIG_COUNT = "1";
  env.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraHeader";
  env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${basic}`;
  return env;
}

function pinPathFor(config: Config, itemId: string): string {
  return join(resolve(process.cwd(), config.paths.stateDir), "pins", `${itemId}.json`);
}

function createPinStore(config: Config): PinStore {
  const cache = new Map<string, Pin>();
  return {
    get(itemId: string): Pin | null {
      const cached = cache.get(itemId);
      if (cached !== undefined) return cached;
      let loaded: Pin | null = null;
      try {
        loaded = readJson<Pin>(pinPathFor(config, itemId));
      } catch {
        loaded = null;
      }
      if (
        loaded === null ||
        typeof loaded.repoRoot !== "string" ||
        typeof loaded.base !== "string"
      ) {
        return null;
      }
      cache.set(itemId, loaded);
      return loaded;
    },
    save(itemId: string, pin: Pin): void {
      cache.set(itemId, pin);
      writeJsonAtomic(pinPathFor(config, itemId), pin);
    }
  };
}

async function pinBaseValid(repoRoot: string, pin: Pin): Promise<boolean> {
  if (resolve(pin.repoRoot) !== resolve(repoRoot)) return false;
  const result = await gitRun(repoRoot, ["cat-file", "-e", `${pin.base}^{commit}`]);
  return result.exitCode === 0;
}

async function ensurePinForExisting(
  pins: PinStore,
  repoRoot: string,
  item: Item,
  workspace: Workspace,
  baseRef: string,
  existing: Pin | null
): Promise<void> {
  if (existing !== null && (await pinBaseValid(repoRoot, existing))) return;
  const mergeBase = (await git(repoRoot, ["merge-base", baseRef, workspace.branch])).trim();
  pins.save(item.id, { repoRoot: resolve(repoRoot), base: mergeBase });
}

async function requirePin(
  pins: PinStore,
  repoRoot: string,
  item: Item,
  workspace: Workspace
): Promise<Pin> {
  const existing = pins.get(item.id);
  if (existing !== null && resolve(existing.repoRoot) === resolve(repoRoot)) return existing;
  const baseRef = await resolveBaseRef(repoRoot, workspace.baseBranch);
  const base = (await git(repoRoot, ["rev-parse", `${baseRef}^{commit}`])).trim();
  const pin: Pin = { repoRoot: resolve(repoRoot), base };
  pins.save(item.id, pin);
  return pin;
}

async function assertOurWorktree(repoRoot: string, path: string): Promise<OurWorktree> {
  const dotGit = join(path, ".git");
  let isFile = false;
  try {
    isFile = lstatSync(dotGit).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) throw new Error(`worktree is not ours: ${path}`);
  const text = readFileSync(dotGit, "utf8");
  const target = parseGitDirFile(text);
  if (target === null) throw new Error(`worktree is not ours: ${path}`);
  const gitDir = realpathSync(resolve(path, target.trim()));
  const commonRaw = (await git(repoRoot, ["rev-parse", "--git-common-dir"])).trim();
  const commonDir = realpathSync(resolve(repoRoot, commonRaw));
  const worktreesRoot = `${join(commonDir, "worktrees")}${sep}`;
  if (!gitDir.startsWith(worktreesRoot)) throw new Error(`worktree is not ours: ${path}`);
  return { path, gitDir };
}

function wtArgs(wt: OurWorktree, args: string[]): string[] {
  return [`--git-dir=${wt.gitDir}`, `--work-tree=${wt.path}`, ...args];
}

async function snapshot(
  wt: OurWorktree,
  base: string,
  clean: boolean,
  targetNodeModules: string | null
): Promise<string> {
  if (targetNodeModules !== null) removeNodeModulesLink(wt.path, targetNodeModules);
  const tempDir = mkdtempSync(join(tmpdir(), "night-shift-index-"));
  const env = childEnv();
  env.GIT_INDEX_FILE = join(tempDir, "index");
  try {
    await git(wt.path, wtArgs(wt, ["read-tree", base]), { env });
    await git(wt.path, wtArgs(wt, ["add", "-A", "--", "."]), { env });
    const tree = (await git(wt.path, wtArgs(wt, ["write-tree"]), { env })).trim();
    if (clean) {
      await git(wt.path, wtArgs(wt, ["clean", "-ffdXq"]), { env });
    }
    return tree;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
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
  const tag = nightTagFor(config);
  return [`refs/heads/${itemBranch(item.id, tag)}`, `refs/remotes/${REMOTE}/${config.target.branch}`];
}

async function prepare(
  config: Config,
  repoRoot: string,
  item: Item,
  pins: PinStore
): Promise<Workspace> {
  const workspace = workspaceFor(config, repoRoot, item);
  await clearStaleGitLocks(repoRoot, repoRefs(config, item));
  await fetchOrigin(repoRoot, workspace.baseBranch);
  const baseRef = await resolveBaseRef(repoRoot, workspace.baseBranch);
  await git(repoRoot, ["worktree", "prune"]);
  const existingPin = pins.get(item.id);
  if (isCompleteWorktree(workspace.path)) {
    await clearStaleGitLocks(workspace.path);
    const targetNodeModules = targetNodeModulesFor(config, repoRoot);
    if (targetNodeModules !== null) removeNodeModulesLink(workspace.path, targetNodeModules);
    await ensurePinForExisting(pins, repoRoot, item, workspace, baseRef, existingPin);
    return workspace;
  }
  await removeWorktree(repoRoot, workspace.path);
  mkdirSync(dirname(workspace.path), { recursive: true });
  const branchRef = `refs/heads/${workspace.branch}`;
  if (await refExists(repoRoot, branchRef)) {
    await ensurePinForExisting(pins, repoRoot, item, workspace, baseRef, existingPin);
    await git(repoRoot, ["worktree", "add", workspace.path, workspace.branch]);
  } else {
    const base = (await git(repoRoot, ["rev-parse", `${baseRef}^{commit}`])).trim();
    pins.save(item.id, { repoRoot: resolve(repoRoot), base });
    await git(repoRoot, ["worktree", "add", "-b", workspace.branch, workspace.path, base]);
  }
  return workspace;
}

async function diff(
  config: Config,
  repoRoot: string,
  item: Item,
  pins: PinStore
): Promise<string> {
  const workspace = workspaceFor(config, repoRoot, item);
  const pin = await requirePin(pins, repoRoot, item, workspace);
  const wt = await assertOurWorktree(repoRoot, workspace.path);
  const tree = await snapshot(wt, pin.base, true, targetNodeModulesFor(config, repoRoot));
  pin.approved = tree;
  pins.save(item.id, pin);
  return git(wt.path, wtArgs(wt, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--text",
    pin.base,
    tree
  ]));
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
  env?: Record<string, string>;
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
        timeoutMs,
        env: { ...childEnv(), ...(options.env ?? {}) }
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
  repoRoot: string,
  item: Item,
  workspacePath: string,
  command: string,
  timeoutMs: number,
  extraEnv?: Record<string, string>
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
    ...(extraEnv !== undefined ? { env: extraEnv } : {}),
    onResult: (result) => {
      captured = result;
    }
  });
  const targetNodeModules = targetNodeModulesFor(config, repoRoot);
  if (targetNodeModules !== null) linkNodeModules(workspacePath, targetNodeModules);
  try {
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
  } finally {
    if (targetNodeModules !== null) removeNodeModulesLink(workspacePath, targetNodeModules);
  }
}

async function run(
  config: Config,
  repoRoot: string,
  item: Item,
  command: string,
  timeoutMs: number,
  env?: Record<string, string>
): Promise<CommandResult> {
  const workspace = workspaceFor(config, repoRoot, item);
  return runInWorkspace(config, repoRoot, item, workspace.path, command, timeoutMs, env);
}

async function runProof(
  config: Config,
  repoRoot: string,
  item: Item,
  command: string,
  timeoutMs: number
): Promise<CommandResult> {
  const workspace = proofWorkspaceFor(config, repoRoot, item);
  return runInWorkspace(config, repoRoot, item, workspace.path, command, timeoutMs);
}

async function commit(
  config: Config,
  repoRoot: string,
  item: Item,
  message: string,
  pins: PinStore
): Promise<CommitResult> {
  const workspace = workspaceFor(config, repoRoot, item);
  const pin = await requirePin(pins, repoRoot, item, workspace);
  if (pin.approved === undefined) {
    throw new RefusedError("refusing to commit: the diff has not been approved by the guard");
  }
  const wt = await assertOurWorktree(repoRoot, workspace.path);
  await clearStaleGitLocks(workspace.path);
  const tree = await snapshot(wt, pin.base, false, targetNodeModulesFor(config, repoRoot));
  if (tree !== pin.approved) {
    const names = (
      await git(wt.path, wtArgs(wt, ["diff", "--name-only", "-z", pin.approved, tree]))
    )
      .split("\0")
      .filter((name) => name !== "");
    throw new RefusedError(
      `refusing to commit: files changed after the guard: ${names.join(", ")}`
    );
  }
  const parent = pin.last ?? pin.base;
  const parentTree = (
    await git(wt.path, wtArgs(wt, ["rev-parse", `${parent}^{tree}`]))
  ).trim();
  let sha: string;
  let committed: boolean;
  if (tree === parentTree) {
    sha = parent;
    committed = false;
  } else {
    sha = (
      await git(wt.path, wtArgs(wt, [
        "commit-tree",
        tree,
        "-p",
        parent,
        "-m",
        withTrailer(message, item.id)
      ]))
    ).trim();
    committed = true;
    pin.last = sha;
    pins.save(item.id, pin);
  }
  await git(wt.path, wtArgs(wt, ["symbolic-ref", "HEAD", `refs/heads/${workspace.branch}`]));
  await git(wt.path, wtArgs(wt, ["reset", "-q", "--mixed", sha]));
  return { sha, committed };
}

async function push(
  config: Config,
  repoRoot: string,
  item: Item,
  pins: PinStore
): Promise<PushResult> {
  const workspace = workspaceFor(config, repoRoot, item);
  const pin = pins.get(item.id);
  if (pin === null || pin.last === undefined) {
    throw new RefusedError("refusing to push: nothing has been committed");
  }
  const sha = pin.last;
  const env = authEnv();
  const remoteLine = await git(repoRoot, ["ls-remote", REMOTE, `refs/heads/${workspace.branch}`], {
    env,
    retries: NETWORK_RETRIES
  });
  if (parseRemoteSha(remoteLine) === sha) {
    return { branch: workspace.branch, sha, pushed: false };
  }
  await git(repoRoot, ["push", REMOTE, `${sha}:refs/heads/${workspace.branch}`], {
    env,
    retries: NETWORK_RETRIES
  });
  return { branch: workspace.branch, sha, pushed: true };
}

async function removeWorktree(repoRoot: string, path: string): Promise<void> {
  if (existsSync(path)) {
    const result = await gitRun(repoRoot, ["worktree", "remove", "--force", "--force", path]);
    if (result.exitCode !== 0) rmSync(path, { recursive: true, force: true });
  }
  if (await isWorktreeRegistered(repoRoot, path)) {
    await gitRun(repoRoot, ["worktree", "unlock", path]);
  }
  await gitRun(repoRoot, ["worktree", "prune"]);
}

async function cleanup(
  config: Config,
  repoRoot: string,
  item: Item
): Promise<void> {
  const workspace = workspaceFor(config, repoRoot, item);
  await removeWorktree(repoRoot, workspace.path);
}

async function resetToBase(
  config: Config,
  repoRoot: string,
  item: Item,
  pins: PinStore
): Promise<void> {
  const workspace = workspaceFor(config, repoRoot, item);
  const pin = await requirePin(pins, repoRoot, item, workspace);
  const wt = await assertOurWorktree(repoRoot, workspace.path);
  await clearStaleGitLocks(workspace.path);
  await git(wt.path, wtArgs(wt, ["reset", "--hard", pin.base]));
  await git(wt.path, wtArgs(wt, ["clean", "-ffd"]));
  pin.approved = undefined;
  pin.last = undefined;
  pins.save(item.id, pin);
}

async function prepareProof(
  config: Config,
  repoRoot: string,
  item: Item,
  pins: PinStore
): Promise<Workspace> {
  const workspace = proofWorkspaceFor(config, repoRoot, item);
  await clearStaleGitLocks(repoRoot, repoRefs(config, item));
  await fetchOrigin(repoRoot, workspace.baseBranch);
  await git(repoRoot, ["worktree", "prune"]);
  await removeWorktree(repoRoot, workspace.path);
  mkdirSync(dirname(workspace.path), { recursive: true });
  const pin = await requirePin(pins, repoRoot, item, workspace);
  await git(repoRoot, ["worktree", "add", "--detach", workspace.path, pin.base]);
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

export interface BaselineCommandResult {
  name: "test" | "lint";
  command: string;
  ok: boolean;
  durationMs: number;
  lines: string[];
}

export interface BaselineResult {
  ok: boolean;
  results: BaselineCommandResult[];
}

const BASELINE_WORKTREE = "baseline-check";

function baselineWorkspacePath(config: Config, repoRoot: string): string {
  return resolve(repoRoot, config.paths.worktreesDir, BASELINE_WORKTREE);
}

function baselineItem(): Item {
  return {
    id: BASELINE_WORKTREE,
    rule: "",
    file: "",
    issueKeys: [],
    messages: [],
    status: "queued",
    attempts: 0
  };
}

function baselineErrorLines(result: CommandResult): string[] {
  const text = `${result.stdout}\n${result.stderr}`.replace(/\r\n/g, "\n");
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  const tail = lines.slice(-5);
  if (result.timedOut) tail.push("timed out");
  if (tail.length === 0) tail.push(`exit code ${result.exitCode}`);
  return tail.slice(-5);
}

async function prepareBaseline(config: Config, repoRoot: string): Promise<string> {
  const path = baselineWorkspacePath(config, repoRoot);
  await fetchOrigin(repoRoot, config.target.branch);
  const baseRef = await resolveBaseRef(repoRoot, config.target.branch);
  const base = (await git(repoRoot, ["rev-parse", `${baseRef}^{commit}`])).trim();
  await git(repoRoot, ["worktree", "prune"]);
  await removeWorktree(repoRoot, path);
  mkdirSync(dirname(path), { recursive: true });
  await git(repoRoot, ["worktree", "add", "--detach", path, base]);
  return path;
}

/** Run the configured test and lint commands on the unchanged base commit. */
export async function runBaselineCheck(
  config: Config,
  options: WorkspaceOptions = {}
): Promise<BaselineResult> {
  const repoRoot = options.repoDir === undefined ? process.cwd() : resolve(options.repoDir);
  const path = baselineWorkspacePath(config, repoRoot);
  const item = baselineItem();
  const allCommands: { name: "test" | "lint"; command: string }[] = [
    { name: "test", command: config.commands.test },
    { name: "lint", command: config.commands.lint }
  ];
  const commands = allCommands.filter((entry) => entry.command.trim() !== "");
  const results: BaselineCommandResult[] = [];
  const coverageDir = mkdtempSync(join(tmpdir(), "night-shift-coverage-"));
  try {
    await prepareBaseline(config, repoRoot);
    for (const entry of commands) {
      const started = Date.now();
      const result = await runInWorkspace(
        config,
        repoRoot,
        item,
        path,
        entry.command,
        config.limits.itemTimeoutMs,
        entry.name === "test" ? { NIGHT_SHIFT_COVERAGE_DIR: coverageDir } : undefined
      );
      const durationMs = Date.now() - started;
      const ok = !result.timedOut && result.exitCode === 0;
      results.push({
        name: entry.name,
        command: entry.command,
        ok,
        durationMs,
        lines: ok ? [] : baselineErrorLines(result)
      });
    }
  } finally {
    await removeWorktree(repoRoot, path);
    rmSync(coverageDir, { recursive: true, force: true });
  }
  return { ok: results.every((result) => result.ok), results };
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
  const pins = createPinStore(config);
  return {
    prepare: (item) => prepare(config, repoRoot(), item, pins),
    diff: (item) => diff(config, repoRoot(), item, pins),
    run: (item, command, timeoutMs, env) => run(config, repoRoot(), item, command, timeoutMs, env),
    commit: (item, message) => commit(config, repoRoot(), item, message, pins),
    push: (item) => push(config, repoRoot(), item, pins),
    cleanup: (item) => cleanup(config, repoRoot(), item),
    prepareProof: (item) => prepareProof(config, repoRoot(), item, pins),
    copyProofFile: (item, relativePath) => copyProofFile(config, repoRoot(), item, relativePath),
    runProof: (item, command, timeoutMs) => runProof(config, repoRoot(), item, command, timeoutMs),
    cleanupProof: (item) => cleanupProof(config, repoRoot(), item),
    proofFileExists: (item, relativePath) => proofFileExists(config, repoRoot(), item, relativePath),
    reset: (item) => resetToBase(config, repoRoot(), item, pins)
  };
}
