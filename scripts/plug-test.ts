import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.ts";
import { createCrew } from "../src/crew.ts";
import { createLessons } from "../src/lessons.ts";
import { openLedger } from "../src/ledger.ts";
import { issuesToItems, openQueue } from "../src/queue.ts";
import { runShift, type ShiftPorts } from "../src/shift.ts";
import { appendLine, readJson, writeJsonAtomic } from "../src/store.ts";
import type {
  CheckRun,
  CoderPort,
  CoderResult,
  CommandResult,
  CommitResult,
  Config,
  CreatePullRequestInput,
  CrewDeps,
  ForgePort,
  Item,
  MergeResult,
  PullRequest,
  PushResult,
  RepoInfo,
  ScanBranchInput,
  ScanPort,
  ScanPullRequestInput,
  ScanResult,
  SonarIssue,
  SonarPort,
  Workspace,
  WorkspacePort
} from "../src/types.ts";

const STEP_DELAY_MS = 40;
const SCAN_DELAY_MS = 100;
const CHILD_TIMEOUT_MS = 30_000;
const RUN_ID = "plug-run";
const SHIFT_ID = "plug-shift";

const FIXTURE_ISSUES: SonarIssue[] = [
  {
    key: "k1",
    rule: "javascript:S7773",
    file: "src/lib/a.js",
    line: 1,
    message: "use Number",
    status: "OPEN"
  },
  {
    key: "k2",
    rule: "javascript:S6861",
    file: "src/lib/b.js",
    line: 2,
    message: "use const",
    status: "OPEN"
  }
];

const SHIFT_ISSUES_A: SonarIssue[] = [
  {
    key: "s1",
    rule: "javascript:S7773",
    file: "src/lib/a.js",
    line: 1,
    message: "use Number",
    status: "OPEN"
  },
  {
    key: "s2",
    rule: "javascript:S6861",
    file: "src/lib/b.js",
    line: 2,
    message: "use const",
    status: "OPEN"
  }
];

const SHIFT_ISSUES_B: SonarIssue[] = [
  {
    key: "s3",
    rule: "javascript:S7773",
    file: "src/lib/c.js",
    line: 1,
    message: "use Number",
    status: "OPEN"
  },
  {
    key: "s4",
    rule: "javascript:S6861",
    file: "src/lib/d.js",
    line: 2,
    message: "use const",
    status: "OPEN"
  }
];

interface FakePr {
  number: number;
  url: string;
  branch: string;
  baseBranch: string;
  headSha: string;
  state: "open" | "closed";
  merged: boolean;
}

interface LedgerLine {
  kind: string;
  itemId?: string;
  attempt?: number;
  step?: string;
  ts?: string;
  data?: Record<string, unknown>;
}

interface ChildArgs {
  workdir: string;
  runId: string;
  mode: "run" | "resume" | "shift";
  seed: number;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function fixtureConfig(): Config {
  return {
    target: { owner: "rajj28", repo: "express", branch: "master", upstream: "expressjs/express" },
    github: { apiUrl: "https://api.github.com" },
    sonar: {
      hostUrl: "https://sonarcloud.io",
      organization: "rajj28",
      projectKey: "rajj28_express",
      scan: "crew"
    },
    commands: { test: "npm test", lint: "npm run lint" },
    rules: {
      allow: ["javascript:S7773", "javascript:S6861"],
      include: ["src/lib/"],
      exclude: []
    },
    limits: { retries: 2, maxChangedLines: 200, itemTimeoutMs: 5000, nightHours: 1 },
    tirion: {
      modelProfile: "sarvam",
      profiles: {
        sarvam: {
          provider: "sarvam",
          model: "deepseekv4.1-flash-1214",
          pricing: {
            currency: "INR",
            inputPerMillion: 14,
            cachedInputPerMillion: 0.25,
            outputPerMillion: 55
          }
        }
      }
    },
    paths: { stateDir: "state", runsDir: "runs", worktreesDir: ".worktrees", targetDir: "repo" }
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function setupFixtureRepo(workdir: string): void {
  const repo = join(workdir, "repo");
  mkdirSync(join(repo, "src", "lib"), { recursive: true });
  writeFileSync(join(repo, "src", "lib", "a.js"), "const value = 1;\n");
  writeFileSync(join(repo, "src", "lib", "b.js"), "const value = 1;\n");
  git(repo, ["init", "-q", "-b", "master"]);
  git(repo, ["config", "user.name", "Plug Test"]);
  git(repo, ["config", "user.email", "plug@example.invalid"]);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "fixture"]);
  git(repo, ["remote", "add", "origin", "https://github.com/rajj28/express.git"]);
}

function setupShiftFixtureRepo(workdir: string, dirName: string, repoName: string): void {
  const repo = join(workdir, dirName);
  mkdirSync(join(repo, "src", "lib"), { recursive: true });
  for (const file of ["a.js", "b.js", "c.js", "d.js"]) {
    writeFileSync(join(repo, "src", "lib", file), "const value = 1;\n");
  }
  git(repo, ["init", "-q", "-b", "master"]);
  git(repo, ["config", "user.name", "Plug Test"]);
  git(repo, ["config", "user.email", "plug@example.invalid"]);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "fixture"]);
  git(repo, ["remote", "add", "origin", `https://github.com/rajj28/${repoName}.git`]);
}

function shiftFixtureConfig(repoName: string): Config {
  const base = fixtureConfig();
  return {
    ...base,
    target: { owner: "rajj28", repo: repoName, branch: "master", upstream: `upstream/${repoName}` },
    sonar: { ...base.sonar, projectKey: `rajj28_${repoName}` },
    paths: {
      stateDir: `state-${repoName}`,
      runsDir: "runs",
      worktreesDir: ".worktrees",
      targetDir: `repo-${repoName}`
    }
  };
}

function diffFor(file: string, attempt = 1): string {
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    "@@ -1,1 +1,1 @@",
    "-const value = 1;",
    `+const value = ${attempt + 1};`
  ].join("\n") + "\n";
}

function readPrs(workdir: string): FakePr[] {
  return readJson<FakePr[]>(join(workdir, "prs.json")) ?? [];
}

function writePrs(workdir: string, prs: FakePr[]): void {
  writeJsonAtomic(join(workdir, "prs.json"), prs);
}

function readPushes(workdir: string): Record<string, string> {
  return readJson<Record<string, string>>(join(workdir, "pushes.json")) ?? {};
}

function readCommits(workdir: string): Record<string, string> {
  return readJson<Record<string, string>>(join(workdir, "commits.json")) ?? {};
}

interface Outage {
  remaining: number;
  target: string;
}

function writeOutage(workdir: string, outage: Outage): void {
  writeJsonAtomic(join(workdir, "outage.json"), outage);
}

function consumeOutage(workdir: string, target: string): boolean {
  const outage = readJson<Outage>(join(workdir, "outage.json"));
  if (outage === null || outage.remaining <= 0 || outage.target !== target) return false;
  writeJsonAtomic(join(workdir, "outage.json"), { ...outage, remaining: outage.remaining - 1 });
  recordEffect(workdir, { kind: "outage.injected", target });
  return true;
}

function recordEffect(workdir: string, effect: Record<string, unknown>): void {
  appendLine(
    join(workdir, "effects.jsonl"),
    JSON.stringify({ ts: new Date().toISOString(), ...effect })
  );
}

function createFakeSonar(workdir: string): SonarPort {
  const issues = readJson<SonarIssue[]>(join(workdir, "sonar-issues.json")) ?? [];
  return {
    async listIssues(): Promise<SonarIssue[]> {
      return issues.map((issue) => ({ ...issue }));
    },
    async getIssue(key: string): Promise<SonarIssue> {
      await delay(STEP_DELAY_MS);
      if (consumeOutage(workdir, "sonar.getIssue")) {
        throw Object.assign(new Error("HTTP 503 from SonarQube"), { status: 503 });
      }
      const issue = issues.find((entry) => entry.key === key);
      if (issue === undefined) throw new Error(`Sonar issue not found: ${key}`);
      return { ...issue };
    }
  };
}

function createFakeForge(workdir: string): ForgePort {
  return {
    async getRepo(): Promise<RepoInfo> {
      return {
        owner: "rajj28",
        name: "express",
        fork: true,
        parent: { owner: "expressjs", name: "express" },
        defaultBranch: "master"
      };
    },
    async findPullRequest(branch: string): Promise<PullRequest | null> {
      await delay(STEP_DELAY_MS);
      const prs = readPrs(workdir);
      const matches = prs.filter((pr) => pr.branch === branch);
      const chosen = matches.find((pr) => pr.state === "open") ?? matches[0];
      return chosen === undefined ? null : { ...chosen };
    },
    async createPullRequest(input: CreatePullRequestInput): Promise<PullRequest> {
      await delay(STEP_DELAY_MS);
      const prs = readPrs(workdir);
      const existing = prs.find((pr) => pr.branch === input.branch);
      if (existing !== undefined) return { ...existing };
      const pushes = readPushes(workdir);
      const headSha = pushes[input.branch] ?? `sha-${input.branch}`;
      const number = prs.reduce((max, pr) => Math.max(max, pr.number), 0) + 1;
      const pr: FakePr = {
        number,
        url: `https://github.com/rajj28/express/pull/${number}`,
        branch: input.branch,
        baseBranch: input.base,
        headSha,
        state: "open",
        merged: false
      };
      writePrs(workdir, [...prs, pr]);
      recordEffect(workdir, { kind: "pr.created", branch: input.branch, number });
      return { ...pr };
    },
    async getPullRequest(number: number): Promise<PullRequest> {
      await delay(STEP_DELAY_MS);
      const pr = readPrs(workdir).find((entry) => entry.number === number);
      if (pr === undefined) throw new Error(`Pull request not found: ${number}`);
      return { ...pr };
    },
    async listCheckRuns(sha: string): Promise<CheckRun[]> {
      await delay(STEP_DELAY_MS);
      const checks = readJson<Record<string, CheckRun[]>>(join(workdir, "checks.json")) ?? {};
      return checks[sha] ?? [];
    },
    async mergePullRequest(number: number, sha: string): Promise<MergeResult> {
      await delay(STEP_DELAY_MS);
      const prs = readPrs(workdir);
      const index = prs.findIndex((entry) => entry.number === number);
      const pr = prs[index];
      if (pr === undefined) return { merged: false, message: "pull request not found" };
      if (pr.merged) return { merged: true, sha: pr.headSha, message: "already merged" };
      if (pr.headSha !== sha) {
        return { merged: false, message: `head ${pr.headSha} does not match ${sha}` };
      }
      prs[index] = { ...pr, merged: true, state: "closed" };
      writePrs(workdir, prs);
      recordEffect(workdir, { kind: "pr.merged", branch: pr.branch, number });
      return { merged: true, sha: pr.headSha, message: "merged" };
    }
  };
}

function createFakeWorkspace(workdir: string): WorkspacePort {
  const repoDir = join(workdir, "repo");
  const failingItemId = issuesToItems(FIXTURE_ISSUES, fixtureConfig())[0]?.id ?? "";
  return {
    async prepare(item: Item): Promise<Workspace> {
      await delay(STEP_DELAY_MS);
      return {
        itemId: item.id,
        branch: `night-shift/${item.id}`,
        path: join(repoDir, ".worktrees", item.id),
        baseBranch: "master"
      };
    },
    async diff(item: Item): Promise<string> {
      await delay(STEP_DELAY_MS);
      return diffFor(item.file, item.attempts);
    },
    async run(item: Item, command: string, _timeoutMs: number): Promise<CommandResult> {
      await delay(STEP_DELAY_MS);
      recordEffect(workdir, { kind: "workspace.run", itemId: item.id, command });
      if (item.id === failingItemId && command === "npm test") {
        const failuresPath = join(workdir, "test-failures.json");
        const failures = readJson<Record<string, number>>(failuresPath) ?? {};
        if ((failures[item.id] ?? 0) === 0) {
          writeJsonAtomic(failuresPath, { ...failures, [item.id]: 1 });
          return { exitCode: 1, stdout: "", stderr: "test failed on first try", timedOut: false };
        }
      }
      return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    },
    async commit(item: Item, _message: string): Promise<CommitResult> {
      await delay(STEP_DELAY_MS);
      const commits = readCommits(workdir);
      const existing = commits[item.id];
      if (existing !== undefined) return { sha: existing, committed: false };
      const sha = `sha-${item.id}`;
      writeJsonAtomic(join(workdir, "commits.json"), { ...commits, [item.id]: sha });
      recordEffect(workdir, { kind: "workspace.commit", itemId: item.id, sha });
      return { sha, committed: true };
    },
    async push(item: Item): Promise<PushResult> {
      await delay(STEP_DELAY_MS);
      const branch = `night-shift/${item.id}`;
      const pushes = readPushes(workdir);
      const existing = pushes[branch];
      if (existing !== undefined) return { branch, sha: existing, pushed: false };
      const sha = `sha-${item.id}`;
      writeJsonAtomic(join(workdir, "pushes.json"), { ...pushes, [branch]: sha });
      recordEffect(workdir, { kind: "workspace.push", itemId: item.id, branch, sha });
      return { branch, sha, pushed: true };
    },
    async cleanup(item: Item): Promise<void> {
      await delay(STEP_DELAY_MS);
      recordEffect(workdir, { kind: "workspace.cleanup", itemId: item.id });
    },
    async prepareProof(item: Item): Promise<Workspace> {
      await delay(STEP_DELAY_MS);
      return {
        itemId: `${item.id}-proof`,
        branch: `proof/${item.id}`,
        path: join(repoDir, ".worktrees", `${item.id}-proof`),
        baseBranch: "master"
      };
    },
    async copyProofFile(): Promise<void> {
      await delay(STEP_DELAY_MS);
    },
    async runProof(): Promise<CommandResult> {
      await delay(STEP_DELAY_MS);
      return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
    },
    async cleanupProof(): Promise<void> {
      await delay(STEP_DELAY_MS);
    },
    async proofFileExists(): Promise<boolean> {
      return false;
    }
  };
}

function createFakeScan(workdir: string): ScanPort {
  return {
    async resolveBaseSha(base: string): Promise<string> {
      await delay(STEP_DELAY_MS);
      return `base-${base}`;
    },
    async scanPullRequest(input: ScanPullRequestInput): Promise<ScanResult> {
      recordEffect(workdir, {
        kind: "scan.started",
        sha: input.sha,
        prNumber: input.prNumber
      });
      await delay(SCAN_DELAY_MS);
      const checks = readJson<Record<string, CheckRun[]>>(join(workdir, "checks.json")) ?? {};
      checks[input.sha] = [
        {
          id: 1,
          name: "SonarQube Cloud",
          status: "completed",
          conclusion: "success",
          headSha: input.sha,
          appSlug: "sonarqubecloud"
        }
      ];
      writeJsonAtomic(join(workdir, "checks.json"), checks);
      recordEffect(workdir, { kind: "scan.finished", sha: input.sha });
      return { ok: true, sha: input.sha, seconds: 1, result: "success" };
    },
    async scanBranch(input: ScanBranchInput): Promise<ScanResult> {
      recordEffect(workdir, { kind: "scan.branch", base: input.base, sha: input.sha });
      await delay(STEP_DELAY_MS);
      return { ok: true, sha: input.sha, seconds: 1, result: "success" };
    }
  };
}

function createFakeCoder(workdir: string): CoderPort {
  return {
    async fix(request): Promise<CoderResult> {
      await delay(STEP_DELAY_MS);
      const dir = join(workdir, "coder");
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `${request.item.id}-attempt-${request.attempt}.json`);
      const existing = readJson<CoderResult>(path);
      if (existing !== null) return existing;
      const result: CoderResult = {
        ok: true,
        summary: `fixed ${request.item.file}`,
        changedFiles: [request.item.file],
        usage: { inputTokens: 100, cachedInputTokens: 10, outputTokens: 20, costInr: 0.01 }
      };
      writeJsonAtomic(path, result);
      recordEffect(workdir, {
        kind: "coder.fix",
        itemId: request.item.id,
        attempt: request.attempt
      });
      return result;
    }
  };
}

function createShiftFakeSonar(workdir: string, repoName: string): SonarPort {
  const issues = readJson<SonarIssue[]>(join(workdir, `sonar-issues-${repoName}.json`)) ?? [];
  return {
    async listIssues(): Promise<SonarIssue[]> {
      return issues.map((issue) => ({ ...issue }));
    },
    async getIssue(key: string): Promise<SonarIssue> {
      await delay(STEP_DELAY_MS);
      const issue = issues.find((entry) => entry.key === key);
      if (issue === undefined) throw new Error(`Sonar issue not found: ${key}`);
      return { ...issue };
    }
  };
}

function createShiftFakeForge(workdir: string, config: Config): ForgePort {
  return {
    async getRepo(): Promise<RepoInfo> {
      return {
        owner: config.target.owner,
        name: config.target.repo,
        fork: true,
        parent: { owner: "upstream", name: config.target.repo },
        defaultBranch: config.target.branch
      };
    },
    async findPullRequest(branch: string): Promise<PullRequest | null> {
      await delay(STEP_DELAY_MS);
      const prs = readPrs(workdir);
      const matches = prs.filter((pr) => pr.branch === branch);
      const chosen = matches.find((pr) => pr.state === "open") ?? matches[0];
      return chosen === undefined ? null : { ...chosen };
    },
    async createPullRequest(input: CreatePullRequestInput): Promise<PullRequest> {
      await delay(STEP_DELAY_MS);
      const prs = readPrs(workdir);
      const existing = prs.find((pr) => pr.branch === input.branch);
      if (existing !== undefined) return { ...existing };
      const pushes = readPushes(workdir);
      const headSha = pushes[input.branch] ?? `sha-${input.branch}`;
      const number = prs.reduce((max, pr) => Math.max(max, pr.number), 0) + 1;
      const pr: FakePr = {
        number,
        url: `https://github.com/${config.target.owner}/${config.target.repo}/pull/${number}`,
        branch: input.branch,
        baseBranch: input.base,
        headSha,
        state: "open",
        merged: false
      };
      writePrs(workdir, [...prs, pr]);
      recordEffect(workdir, { kind: "pr.created", branch: input.branch, number });
      return { ...pr };
    },
    async getPullRequest(number: number): Promise<PullRequest> {
      await delay(STEP_DELAY_MS);
      const pr = readPrs(workdir).find((entry) => entry.number === number);
      if (pr === undefined) throw new Error(`Pull request not found: ${number}`);
      return { ...pr };
    },
    async listCheckRuns(sha: string): Promise<CheckRun[]> {
      await delay(STEP_DELAY_MS);
      const checks = readJson<Record<string, CheckRun[]>>(join(workdir, "checks.json")) ?? {};
      return checks[sha] ?? [];
    },
    async mergePullRequest(number: number, sha: string): Promise<MergeResult> {
      await delay(STEP_DELAY_MS);
      const prs = readPrs(workdir);
      const index = prs.findIndex((entry) => entry.number === number);
      const pr = prs[index];
      if (pr === undefined) return { merged: false, message: "pull request not found" };
      if (pr.merged) return { merged: true, sha: pr.headSha, message: "already merged" };
      if (pr.headSha !== sha) {
        return { merged: false, message: `head ${pr.headSha} does not match ${sha}` };
      }
      prs[index] = { ...pr, merged: true, state: "closed" };
      writePrs(workdir, prs);
      recordEffect(workdir, { kind: "pr.merged", branch: pr.branch, number });
      return { merged: true, sha: pr.headSha, message: "merged" };
    }
  };
}

function createShiftFakeWorkspace(workdir: string, config: Config): WorkspacePort {
  const repoDir = join(workdir, config.paths.targetDir);
  return {
    async prepare(item: Item): Promise<Workspace> {
      await delay(STEP_DELAY_MS);
      return {
        itemId: item.id,
        branch: `night-shift/${item.id}`,
        path: join(repoDir, ".worktrees", item.id),
        baseBranch: config.target.branch
      };
    },
    async diff(item: Item): Promise<string> {
      await delay(STEP_DELAY_MS);
      return diffFor(item.file, item.attempts);
    },
    async run(item: Item, command: string, _timeoutMs: number): Promise<CommandResult> {
      await delay(STEP_DELAY_MS);
      recordEffect(workdir, { kind: "workspace.run", itemId: item.id, command });
      return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    },
    async commit(item: Item, _message: string): Promise<CommitResult> {
      await delay(STEP_DELAY_MS);
      const commits = readCommits(workdir);
      const existing = commits[item.id];
      if (existing !== undefined) return { sha: existing, committed: false };
      const sha = `sha-${item.id}`;
      writeJsonAtomic(join(workdir, "commits.json"), { ...commits, [item.id]: sha });
      recordEffect(workdir, { kind: "workspace.commit", itemId: item.id, sha });
      return { sha, committed: true };
    },
    async push(item: Item): Promise<PushResult> {
      await delay(STEP_DELAY_MS);
      const branch = `night-shift/${item.id}`;
      const pushes = readPushes(workdir);
      const existing = pushes[branch];
      if (existing !== undefined) return { branch, sha: existing, pushed: false };
      const sha = `sha-${item.id}`;
      writeJsonAtomic(join(workdir, "pushes.json"), { ...pushes, [branch]: sha });
      recordEffect(workdir, { kind: "workspace.push", itemId: item.id, branch, sha });
      return { branch, sha, pushed: true };
    },
    async cleanup(item: Item): Promise<void> {
      await delay(STEP_DELAY_MS);
      recordEffect(workdir, { kind: "workspace.cleanup", itemId: item.id });
    },
    async prepareProof(item: Item): Promise<Workspace> {
      await delay(STEP_DELAY_MS);
      return {
        itemId: `${item.id}-proof`,
        branch: `proof/${item.id}`,
        path: join(repoDir, ".worktrees", `${item.id}-proof`),
        baseBranch: config.target.branch
      };
    },
    async copyProofFile(): Promise<void> {
      await delay(STEP_DELAY_MS);
    },
    async runProof(): Promise<CommandResult> {
      await delay(STEP_DELAY_MS);
      return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
    },
    async cleanupProof(): Promise<void> {
      await delay(STEP_DELAY_MS);
    },
    async proofFileExists(): Promise<boolean> {
      return false;
    }
  };
}

function createShiftPorts(workdir: string, config: Config): ShiftPorts {
  return {
    sonar: createShiftFakeSonar(workdir, config.target.repo),
    forge: createShiftFakeForge(workdir, config),
    workspace: createShiftFakeWorkspace(workdir, config),
    coder: createFakeCoder(workdir),
    scan: createFakeScan(workdir)
  };
}

async function shiftChildMain(args: ChildArgs): Promise<number> {
  const shiftConfigPath = join(args.workdir, "shift.json");
  let current = Date.now();
  const now = (): Date => new Date(current);
  const sleep = async (ms: number): Promise<void> => {
    await delay(15);
    current += ms;
  };
  const result = await runShift({
    shiftConfigPath,
    shiftId: args.runId,
    now,
    ports: (config) => createShiftPorts(args.workdir, config),
    crewOptions: { sonarPollMs: 10, gateTimeoutMs: 1000, gatePollMs: 10, sleep }
  });
  console.log(JSON.stringify(result));
  return 0;
}

async function childMain(args: ChildArgs): Promise<number> {
  if (args.mode === "shift") return shiftChildMain(args);
  const config = loadConfig(join(args.workdir, "config.json"));
  const runDir = join(args.workdir, "runs", args.runId);
  const ledger = openLedger(runDir);
  const queue = openQueue(join(args.workdir, "state"));
  let current = Date.now();
  const now = (): Date => new Date(current);
  const sleep = async (ms: number): Promise<void> => {
    await delay(15);
    current += ms;
  };
  const deps: CrewDeps = {
    config,
    ledger,
    queue,
    sonar: createFakeSonar(args.workdir),
    forge: createFakeForge(args.workdir),
    workspace: createFakeWorkspace(args.workdir),
    coder: createFakeCoder(args.workdir),
    scan: createFakeScan(args.workdir),
    now
  };
  const crew = createCrew(deps, {
    maxItems: FIXTURE_ISSUES.length,
    sonarPollMs: 10,
    gateTimeoutMs: 1000,
    gatePollMs: 10,
    sleep
  });
  const result = args.mode === "resume" ? await crew.resume(args.runId) : await crew.run(args.runId);
  console.log(JSON.stringify(result));
  return 0;
}

function parseChildArgs(argv: string[]): ChildArgs | null {
  if (!argv.includes("--child")) return null;
  let workdir = "";
  let runId = RUN_ID;
  let mode: "run" | "resume" | "shift" = "run";
  let seed = 1;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--child") {
      workdir = argv[index + 1] ?? "";
      index += 1;
    } else if (arg === "--run-id") {
      runId = argv[index + 1] ?? runId;
      index += 1;
    } else if (arg === "--mode") {
      const value = argv[index + 1];
      mode = value === "resume" ? "resume" : value === "shift" ? "shift" : "run";
      index += 1;
    } else if (arg === "--seed") {
      seed = Number(argv[index + 1] ?? "1");
      index += 1;
    }
  }
  if (workdir === "") throw new Error("--child requires a workdir");
  return { workdir, runId, mode, seed };
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickKillOrdinals(seed: number): number[] {
  const random = mulberry32(seed);
  const firstRetryOrdinal = 6;
  const lastOrdinal = 20;
  const pool = Array.from(
    { length: lastOrdinal - firstRetryOrdinal + 1 },
    (_, index) => firstRetryOrdinal + index
  );
  const picked: number[] = [];
  for (let index = 0; index < 3; index += 1) {
    const position = Math.floor(random() * pool.length);
    const [value] = pool.splice(position, 1);
    if (value !== undefined) picked.push(value);
  }
  return picked.sort((a, b) => a - b);
}

function readLedgerEvents(ledgerPath: string): LedgerLine[] {
  if (!existsSync(ledgerPath)) return [];
  const lines = readFileSync(ledgerPath, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "");
  const events: LedgerLine[] = [];
  for (const line of lines) {
    try {
      events.push(JSON.parse(line) as LedgerLine);
    } catch {
      // A crash can leave a partial final line.
    }
  }
  return events;
}

function readJsonLines(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "");
  const result: Record<string, unknown>[] = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        result.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Ignore a partial line.
    }
  }
  return result;
}

function spawnChild(
  workdir: string,
  runId: string,
  mode: "run" | "resume" | "shift",
  seed: number,
  extraEnv: Record<string, string> = {}
): { child: ReturnType<typeof spawn>; stdout: () => string; stderr: () => string; exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }> } {
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(import.meta.url),
      "--child",
      workdir,
      "--run-id",
      runId,
      "--mode",
      mode,
      "--seed",
      String(seed)
    ],
    {
      cwd: workdir,
      env: { ...process.env, NODE_NO_WARNINGS: "1", ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk) => {
    stdout += String(chunk);
  });
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolveExit) => {
      child.once("exit", (code, signal) => resolveExit({ code, signal }));
    }
  );
  return { child, stdout: () => stdout, stderr: () => stderr, exited };
}

async function runChildUntilKill(
  workdir: string,
  runId: string,
  mode: "run" | "resume",
  seed: number,
  targetOrdinal: number,
  killNumber: number
): Promise<string> {
  const ledgerPath = join(workdir, "runs", runId, "ledger.jsonl");
  const { child, stdout, stderr, exited } = spawnChild(workdir, runId, mode, seed);
  let killed = false;
  let killPoint = "";
  const deadline = Date.now() + CHILD_TIMEOUT_MS;
  while (!killed) {
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      await exited;
      throw new Error(`Child timed out before kill ${killNumber}`);
    }
    const events = readLedgerEvents(ledgerPath);
    const started = events.filter((event) => event.kind === "step.started");
    if (started.length >= targetOrdinal) {
      const latest = started[started.length - 1];
      if (latest !== undefined) {
        const finished = events.some(
          (event) =>
            event.kind === "step.finished" &&
            event.itemId === latest.itemId &&
            event.attempt === latest.attempt &&
            event.step === latest.step
        );
        if (!finished) {
          killPoint = `item=${latest.itemId ?? "?"} attempt=${latest.attempt ?? "?"} step=${latest.step ?? "?"} (step.started #${started.length})`;
          child.kill("SIGKILL");
          killed = true;
          break;
        }
      }
    }
    if (child.exitCode !== null || child.signalCode !== null) break;
    await delay(2);
  }
  const result = await exited;
  if (!killed) {
    throw new Error(
      `Child exited before kill ${killNumber} (code ${result.code}, signal ${result.signal}). stdout: ${stdout().trim()} stderr: ${stderr().trim()}`
    );
  }
  return killPoint;
}

async function runChildUntilFailedStep(
  workdir: string,
  runId: string,
  mode: "run" | "resume",
  seed: number,
  killNumber: number
): Promise<string> {
  const ledgerPath = join(workdir, "runs", runId, "ledger.jsonl");
  const { child, stdout, stderr, exited } = spawnChild(workdir, runId, mode, seed, {
    NIGHT_SHIFT_TEST_PAUSE_AFTER_FAILURE_MS: "3000"
  });
  let killed = false;
  let killPoint = "";
  const deadline = Date.now() + CHILD_TIMEOUT_MS;
  while (!killed) {
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      await exited;
      throw new Error(`Child timed out before failure kill ${killNumber}`);
    }
    const events = readLedgerEvents(ledgerPath);
    const failed = events.find(
      (event) =>
        event.kind === "step.finished" &&
        event.step === "test" &&
        typeof event.data === "object" &&
        event.data !== null &&
        event.data.ok === false
    );
    if (failed !== undefined) {
      killPoint = `item=${failed.itemId ?? "?"} attempt=${failed.attempt ?? "?"} step=${failed.step ?? "?"} (try failed)`;
      child.kill("SIGKILL");
      killed = true;
      break;
    }
    if (child.exitCode !== null || child.signalCode !== null) break;
    await delay(2);
  }
  const result = await exited;
  if (!killed) {
    throw new Error(
      `Child exited before failure kill ${killNumber} (code ${result.code}, signal ${result.signal}). stdout: ${stdout().trim()} stderr: ${stderr().trim()}`
    );
  }
  return killPoint;
}

async function runChildUntilServiceWait(
  workdir: string,
  runId: string,
  mode: "run" | "resume",
  seed: number,
  killNumber: number
): Promise<string> {
  const ledgerPath = join(workdir, "runs", runId, "ledger.jsonl");
  const { child, stdout, stderr, exited } = spawnChild(workdir, runId, mode, seed);
  let killed = false;
  let killPoint = "";
  const deadline = Date.now() + CHILD_TIMEOUT_MS;
  while (!killed) {
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      await exited;
      throw new Error(`Child timed out before service wait kill ${killNumber}`);
    }
    const events = readLedgerEvents(ledgerPath);
    const waiting = events.find((event) => event.kind === "service.waiting");
    if (waiting !== undefined) {
      const data = waiting.data ?? {};
      killPoint = `item=${waiting.itemId ?? "?"} attempt=${waiting.attempt ?? "?"} step=${waiting.step ?? "?"} service=${String(data.service ?? "?")} (service wait)`;
      child.kill("SIGKILL");
      killed = true;
      break;
    }
    if (child.exitCode !== null || child.signalCode !== null) break;
    await delay(2);
  }
  const result = await exited;
  if (!killed) {
    throw new Error(
      `Child exited before service wait kill ${killNumber} (code ${result.code}, signal ${result.signal}). stdout: ${stdout().trim()} stderr: ${stderr().trim()}`
    );
  }
  return killPoint;
}

async function runChildUntilScanKill(
  workdir: string,
  runId: string,
  mode: "run" | "resume",
  seed: number,
  killNumber: number
): Promise<string> {
  const effectsPath = join(workdir, "effects.jsonl");
  const { child, stdout, stderr, exited } = spawnChild(workdir, runId, mode, seed);
  let killed = false;
  let killPoint = "";
  const deadline = Date.now() + CHILD_TIMEOUT_MS;
  while (!killed) {
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      await exited;
      throw new Error(`Child timed out before scan kill ${killNumber}`);
    }
    const effects = readJsonLines(effectsPath);
    const started = effects.find((effect) => effect.kind === "scan.started");
    if (started !== undefined) {
      killPoint = `sha=${String(started.sha ?? "?")} pr=${String(started.prNumber ?? "?")} (scan)`;
      child.kill("SIGKILL");
      killed = true;
      break;
    }
    if (child.exitCode !== null || child.signalCode !== null) break;
    await delay(2);
  }
  const result = await exited;
  if (!killed) {
    throw new Error(
      `Child exited before scan kill ${killNumber} (code ${result.code}, signal ${result.signal}). stdout: ${stdout().trim()} stderr: ${stderr().trim()}`
    );
  }
  return killPoint;
}

async function runChildToCompletion(
  workdir: string,
  runId: string,
  mode: "run" | "resume" | "shift",
  seed: number
): Promise<void> {
  const { child, stdout, stderr, exited } = spawnChild(workdir, runId, mode, seed);
  const timer = setTimeout(() => child.kill("SIGKILL"), CHILD_TIMEOUT_MS);
  const result = await exited;
  clearTimeout(timer);
  if (result.code !== 0) {
    throw new Error(
      `Final child exited with code ${result.code} signal ${result.signal}. stdout: ${stdout().trim()} stderr: ${stderr().trim()}`
    );
  }
}

async function runChildUntilShiftKill(
  workdir: string,
  shiftId: string,
  mode: "run" | "resume" | "shift",
  seed: number,
  killNumber: number
): Promise<string> {
  const shiftLogPath = join(workdir, "runs", shiftId, "shift.jsonl");
  const secondLedgerPath = join(workdir, "runs", `${shiftId}-moment`, "ledger.jsonl");
  const { child, stdout, stderr, exited } = spawnChild(workdir, shiftId, mode, seed);
  let killed = false;
  let killPoint = "";
  const deadline = Date.now() + CHILD_TIMEOUT_MS;
  while (!killed) {
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      await exited;
      throw new Error(`Child timed out before shift kill ${killNumber}`);
    }
    const shiftEvents = readJsonLines(shiftLogPath);
    const secondStarted = shiftEvents.some(
      (event) => event.kind === "target.started" && event.target === "moment"
    );
    if (secondStarted) {
      const events = readLedgerEvents(secondLedgerPath);
      const started = events.filter((event) => event.kind === "step.started");
      if (started.length > 0) {
        const latest = started[started.length - 1];
        if (latest !== undefined) {
          const finished = events.some(
            (event) =>
              event.kind === "step.finished" &&
              event.itemId === latest.itemId &&
              event.attempt === latest.attempt &&
              event.step === latest.step
          );
          if (!finished) {
            killPoint = `target=moment item=${latest.itemId ?? "?"} attempt=${latest.attempt ?? "?"} step=${latest.step ?? "?"} (shift second target)`;
            child.kill("SIGKILL");
            killed = true;
            break;
          }
        }
      }
    }
    if (child.exitCode !== null || child.signalCode !== null) break;
    await delay(2);
  }
  const result = await exited;
  if (!killed) {
    throw new Error(
      `Child exited before shift kill ${killNumber} (code ${result.code}, signal ${result.signal}). stdout: ${stdout().trim()} stderr: ${stderr().trim()}`
    );
  }
  return killPoint;
}

async function checkShiftResults(
  workdir: string,
  shiftId: string,
  configs: Config[],
  issuesList: SonarIssue[][]
): Promise<{
  repeated: number;
  duplicatePrs: number;
  lost: string[];
  details: string[];
  excludeOk: boolean;
  shiftResumed: boolean;
  reportsExist: boolean;
}> {
  let repeated = 0;
  const details: string[] = [];
  const lost: string[] = [];
  let excludeOk = true;
  for (let index = 0; index < configs.length; index += 1) {
    const config = configs[index];
    const issues = issuesList[index];
    if (config === undefined || issues === undefined) continue;
    const runId = `${shiftId}-${config.target.repo}`;
    const ledgerPath = join(workdir, config.paths.runsDir, runId, "ledger.jsonl");
    const events = readLedgerEvents(ledgerPath);
    const counts = new Map<string, number>();
    for (const event of events) {
      if (event.kind !== "step.finished") continue;
      if (event.itemId === undefined || event.attempt === undefined || event.step === undefined) continue;
      const key = `${event.itemId}\u0000${event.attempt}\u0000${event.step}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    for (const [key, count] of counts) {
      if (count > 1) {
        repeated += count - 1;
        details.push(`repeated step: ${key.replace(/\u0000/g, " ")} x${count}`);
      }
    }
    const expected = issuesToItems(issues, config).map((item) => item.id);
    const terminal = new Set<string>();
    for (const event of events) {
      if (
        (event.kind === "item.merged" || event.kind === "item.needs-you") &&
        event.itemId !== undefined
      ) {
        terminal.add(event.itemId);
      }
    }
    const queue = openQueue(join(workdir, config.paths.stateDir));
    const queueItems = queue.list();
    for (const id of expected) {
      const queueItem = queueItems.find((item) => item.id === id);
      if (
        !terminal.has(id) ||
        queueItem === undefined ||
        (queueItem.status !== "merged" && queueItem.status !== "needs-you")
      ) {
        lost.push(`${config.target.repo}:${id}`);
      }
    }
    const excludePath = join(workdir, config.paths.targetDir, ".git", "info", "exclude");
    const exclude = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
    const repoExcludeOk = exclude
      .split("\n")
      .some((line) => line.trim() === ".worktrees/" || line.trim() === ".worktrees");
    if (!repoExcludeOk) excludeOk = false;
  }
  const effects = readJsonLines(join(workdir, "effects.jsonl"));
  const prCounts = new Map<string, number>();
  for (const effect of effects) {
    if (effect.kind === "pr.created" && typeof effect.branch === "string") {
      prCounts.set(effect.branch, (prCounts.get(effect.branch) ?? 0) + 1);
    }
  }
  let duplicatePrs = 0;
  for (const [branch, count] of prCounts) {
    if (count > 1) {
      duplicatePrs += count - 1;
      details.push(`duplicate PR creation: ${branch} x${count}`);
    }
  }
  const shiftEvents = readJsonLines(join(workdir, "runs", shiftId, "shift.jsonl"));
  const shiftResumed = shiftEvents.some((event) => event.kind === "shift.resumed");
  const shiftFinished = shiftEvents.some((event) => event.kind === "shift.finished");
  const reportsExist =
    existsSync(join(workdir, "runs", shiftId, "MORNING.md")) &&
    existsSync(join(workdir, "runs", shiftId, "LOG.md"));
  if (!shiftFinished) details.push("shift did not finish");
  return {
    repeated,
    duplicatePrs,
    lost,
    details,
    excludeOk,
    shiftResumed: shiftResumed && shiftFinished,
    reportsExist
  };
}

async function checkResults(
  workdir: string,
  runId: string,
  config: Config
): Promise<{
  repeated: number;
  duplicatePrs: number;
  lost: string[];
  details: string[];
  failedLessons: number;
  successLessons: number;
}> {
  const ledgerPath = join(workdir, "runs", runId, "ledger.jsonl");
  const events = readLedgerEvents(ledgerPath);
  const counts = new Map<string, number>();
  for (const event of events) {
    if (event.kind !== "step.finished") continue;
    if (event.itemId === undefined || event.attempt === undefined || event.step === undefined) continue;
    const key = `${event.itemId}\u0000${event.attempt}\u0000${event.step}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let repeated = 0;
  const details: string[] = [];
  for (const [key, count] of counts) {
    if (count > 1) {
      repeated += count - 1;
      details.push(`repeated step: ${key.replace(/\u0000/g, " ")} x${count}`);
    }
  }
  const effects = readJsonLines(join(workdir, "effects.jsonl"));
  const prCounts = new Map<string, number>();
  for (const effect of effects) {
    if (effect.kind === "pr.created" && typeof effect.branch === "string") {
      prCounts.set(effect.branch, (prCounts.get(effect.branch) ?? 0) + 1);
    }
  }
  let duplicatePrs = 0;
  for (const [branch, count] of prCounts) {
    if (count > 1) {
      duplicatePrs += count - 1;
      details.push(`duplicate PR creation: ${branch} x${count}`);
    }
  }
  const expected = issuesToItems(FIXTURE_ISSUES, config).map((item) => item.id);
  const terminal = new Set<string>();
  for (const event of events) {
    if (
      (event.kind === "item.merged" || event.kind === "item.needs-you") &&
      event.itemId !== undefined
    ) {
      terminal.add(event.itemId);
    }
  }
  const queue = openQueue(join(workdir, "state"));
  const queueItems = queue.list();
  const lost: string[] = [];
  for (const id of expected) {
    const queueItem = queueItems.find((item) => item.id === id);
    if (
      !terminal.has(id) ||
      queueItem === undefined ||
      (queueItem.status !== "merged" && queueItem.status !== "needs-you")
    ) {
      lost.push(id);
    }
  }
  const failingItemId = issuesToItems(FIXTURE_ISSUES, config)[0]?.id ?? "";
  const lessons = createLessons(config, {
    filePath: join(workdir, "state", "lessons.json")
  });
  const lessonRecords = await lessons.list();
  const failedLessons = lessonRecords.filter(
    (lesson) =>
      lesson.itemId === failingItemId && lesson.attempt === 1 && lesson.step === "test"
  ).length;
  const successLessons = lessonRecords.filter(
    (lesson) =>
      lesson.itemId === failingItemId && lesson.attempt === 2 && lesson.step === "merge"
  ).length;
  return { repeated, duplicatePrs, lost, details, failedLessons, successLessons };
}

async function runShiftPlugScenario(seed: number): Promise<{ ok: boolean; workdir: string }> {
  const workdir = mkdtempSync(join(tmpdir(), "night-shift-plug-shift-"));
  const configA = shiftFixtureConfig("express");
  const configB = shiftFixtureConfig("moment");
  setupShiftFixtureRepo(workdir, "repo-express", "express");
  setupShiftFixtureRepo(workdir, "repo-moment", "moment");
  writeFileSync(join(workdir, "config-express.json"), JSON.stringify(configA, null, 2));
  writeFileSync(join(workdir, "config-moment.json"), JSON.stringify(configB, null, 2));
  writeFileSync(
    join(workdir, "shift.json"),
    JSON.stringify(
      { nightHours: 0.005, targets: ["config-express.json", "config-moment.json"] },
      null,
      2
    )
  );
  writeFileSync(join(workdir, "sonar-issues-express.json"), JSON.stringify(SHIFT_ISSUES_A, null, 2));
  writeFileSync(join(workdir, "sonar-issues-moment.json"), JSON.stringify(SHIFT_ISSUES_B, null, 2));
  const killPoint = await runChildUntilShiftKill(workdir, SHIFT_ID, "shift", seed, 1);
  console.log(`kill shift: ${killPoint}`);
  await runChildToCompletion(workdir, SHIFT_ID, "shift", seed);
  const result = await checkShiftResults(
    workdir,
    SHIFT_ID,
    [configA, configB],
    [SHIFT_ISSUES_A, SHIFT_ISSUES_B]
  );
  console.log(`shift work repeated: ${result.repeated}`);
  console.log(`shift items lost: ${result.lost.length}`);
  console.log(`shift duplicate PRs: ${result.duplicatePrs}`);
  console.log(`shift worktrees excluded: ${result.excludeOk}`);
  console.log(`shift resumed: ${result.shiftResumed}`);
  console.log(`shift reports: ${result.reportsExist}`);
  for (const detail of result.details) console.log(`  ${detail}`);
  const ok =
    result.repeated === 0 &&
    result.lost.length === 0 &&
    result.duplicatePrs === 0 &&
    result.excludeOk &&
    result.shiftResumed &&
    result.reportsExist;
  if (ok) rmSync(workdir, { recursive: true, force: true });
  return { ok, workdir };
}

async function parentMain(seed: number): Promise<number> {
  const workdir = mkdtempSync(join(tmpdir(), "night-shift-plug-"));
  const config = fixtureConfig();
  setupFixtureRepo(workdir);
  writeFileSync(join(workdir, "config.json"), JSON.stringify(config, null, 2));
  writeFileSync(join(workdir, "sonar-issues.json"), JSON.stringify(FIXTURE_ISSUES, null, 2));
  const ordinals = pickKillOrdinals(seed);
  console.log(`seed: ${seed}`);
  console.log(`kill ordinals: ${ordinals.join(", ")}`);
  writeOutage(workdir, { remaining: 1, target: "sonar.getIssue" });
  const outageKill = await runChildUntilServiceWait(workdir, RUN_ID, "run", seed, 1);
  console.log(`kill outage: ${outageKill}`);
  const failureKill = await runChildUntilFailedStep(workdir, RUN_ID, "resume", seed, 1);
  console.log(`kill failure: ${failureKill}`);
  const scanKill = await runChildUntilScanKill(workdir, RUN_ID, "resume", seed, 1);
  console.log(`kill scan: ${scanKill}`);
  let mode: "run" | "resume" = "resume";
  for (let index = 0; index < ordinals.length; index += 1) {
    const ordinal = ordinals[index];
    if (ordinal === undefined) continue;
    const killPoint = await runChildUntilKill(workdir, RUN_ID, mode, seed, ordinal, index + 1);
    console.log(`kill ${index + 1}: ${killPoint}`);
    mode = "resume";
  }
  await runChildToCompletion(workdir, RUN_ID, mode, seed);
  const result = await checkResults(workdir, RUN_ID, config);
  const excludePath = join(workdir, "repo", ".git", "info", "exclude");
  const exclude = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
  const excludeOk = exclude
    .split("\n")
    .some((line) => line.trim() === ".worktrees/" || line.trim() === ".worktrees");
  console.log(`work repeated: ${result.repeated}`);
  console.log(`items lost: ${result.lost.length}`);
  console.log(`duplicate PRs: ${result.duplicatePrs}`);
  console.log(`worktrees excluded: ${excludeOk}`);
  console.log(`lessons for failed try: ${result.failedLessons}`);
  console.log(`lessons for merged retry: ${result.successLessons}`);
  for (const detail of result.details) console.log(`  ${detail}`);
  const failed =
    result.repeated > 0 ||
    result.lost.length > 0 ||
    result.duplicatePrs > 0 ||
    !excludeOk ||
    result.failedLessons !== 1 ||
    result.successLessons !== 1;
  if (failed) {
    console.log(`workdir kept at ${workdir}`);
    return 1;
  }
  const shiftResult = await runShiftPlugScenario(seed);
  if (!shiftResult.ok) {
    console.log(`shift workdir kept at ${shiftResult.workdir}`);
    return 1;
  }
  rmSync(workdir, { recursive: true, force: true });
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const child = parseChildArgs(argv);
  if (child !== null) {
    try {
      return await childMain(child);
    } catch (error) {
      console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
      return 1;
    }
  }
  let seed = 1;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--seed") {
      seed = Number(argv[index + 1] ?? "1");
      index += 1;
    } else if (arg?.startsWith("--seed=")) {
      seed = Number(arg.slice("--seed=".length));
    }
  }
  if (!Number.isFinite(seed)) {
    console.error("--seed must be a number");
    return 1;
  }
  try {
    return await parentMain(seed);
  } catch (error) {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    return 1;
  }
}

const entry = process.argv[1];
if (entry !== undefined && resolve(entry) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
