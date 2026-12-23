import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildDeps, status } from "../src/cli.ts";
import { openLedger } from "../src/ledger.ts";
import { acquireStateLock } from "../src/lock.ts";
import { issuesToItems, openQueue } from "../src/queue.ts";
import {
  buildDepsForTarget,
  checkShift,
  loadShiftConfig,
  reportShift,
  runShift,
  satisfiesComparator,
  shiftStatus,
  stopShift
} from "../src/shift.ts";
import type {
  BugReport,
  CheckRun,
  CoderPort,
  CoderRequest,
  CoderResult,
  CommandResult,
  CommitResult,
  Config,
  CreatePullRequestInput,
  FallbackPort,
  ForgePort,
  InvestigationBrief,
  InvestigatorPort,
  InvestigatorRequest,
  InvestigatorResult,
  Item,
  LedgerEvent,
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
  TriageBatchRequest,
  TriageBatchResult,
  TriagePort,
  Workspace,
  WorkspacePort
} from "../src/types.ts";

const dirs: string[] = [];
const envNames = [
  "GITHUB_TOKEN_FILE",
  "SONAR_TOKEN_FILE",
  "SARVAM_KEY_FILE",
  "NIGHT_SHIFT_SHIFT_CONFIG"
] as const;
const savedEnv = new Map<string, string | undefined>();

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-shift-"));
  dirs.push(dir);
  return dir;
}

function setEnv(name: string, value: string | undefined): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  for (const name of envNames) {
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }
});

afterEach(() => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function defaultIssues(): SonarIssue[] {
  return [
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
}

function validDiff(file: string): string {
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    "@@ -1,1 +1,1 @@",
    "-const value = 1;",
    "+const value = 2;"
  ].join("\n") + "\n";
}

class FakeSonar implements SonarPort {
  issues: SonarIssue[];
  listCalls = 0;

  constructor(issues: SonarIssue[]) {
    this.issues = issues;
  }

  async listIssues(): Promise<SonarIssue[]> {
    this.listCalls += 1;
    return this.issues.map((issue) => ({ ...issue }));
  }

  async getIssue(key: string): Promise<SonarIssue> {
    const issue = this.issues.find((entry) => entry.key === key);
    if (issue === undefined) throw new Error(`Sonar issue not found: ${key}`);
    return { ...issue };
  }
}

class FakeForge implements ForgePort {
  repo: RepoInfo;
  prs: PullRequest[] = [];
  mergeCalls: { number: number; sha: string }[] = [];
  headSha = "";
  failGetRepo?: Error;
  failGetRepoOnce?: Error;
  onMerge?: () => void;

  constructor(name: string) {
    this.repo = {
      owner: "rajj28",
      name,
      fork: true,
      parent: { owner: "upstream", name },
      defaultBranch: "master"
    };
  }

  async getRepo(): Promise<RepoInfo> {
    if (this.failGetRepoOnce !== undefined) {
      const error = this.failGetRepoOnce;
      this.failGetRepoOnce = undefined;
      throw error;
    }
    if (this.failGetRepo !== undefined) throw this.failGetRepo;
    return { ...this.repo };
  }

  async findPullRequest(branch: string): Promise<PullRequest | null> {
    const pr = this.prs.find((entry) => entry.branch === branch);
    return pr === undefined ? null : { ...pr };
  }

  async createPullRequest(input: CreatePullRequestInput): Promise<PullRequest> {
    const existing = this.prs.find((entry) => entry.branch === input.branch);
    if (existing !== undefined) return { ...existing };
    const number = this.prs.length + 1;
    const pr: PullRequest = {
      number,
      url: `https://github.com/rajj28/${this.repo.name}/pull/${number}`,
      branch: input.branch,
      baseBranch: input.base,
      headSha: this.headSha,
      state: "open",
      merged: false
    };
    this.prs.push(pr);
    return { ...pr };
  }

  async getPullRequest(number: number): Promise<PullRequest> {
    const pr = this.prs.find((entry) => entry.number === number);
    if (pr === undefined) throw new Error(`Pull request not found: ${number}`);
    return { ...pr };
  }

  async listCheckRuns(sha: string): Promise<CheckRun[]> {
    return [
      {
        id: 1,
        name: "SonarQube Cloud",
        status: "completed",
        conclusion: "success",
        headSha: sha,
        appSlug: "sonarqubecloud"
      }
    ];
  }

  async mergePullRequest(number: number, sha: string): Promise<MergeResult> {
    this.mergeCalls.push({ number, sha });
    const pr = this.prs.find((entry) => entry.number === number);
    if (pr === undefined) return { merged: false, message: "not found" };
    if (pr.merged) return { merged: true, sha: pr.headSha };
    if (pr.headSha !== sha) return { merged: false, message: "sha mismatch" };
    pr.merged = true;
    pr.state = "closed";
    this.onMerge?.();
    return { merged: true, sha };
  }
}

class FakeWorkspace implements WorkspacePort {
  repoDir: string;
  forge: FakeForge;

  constructor(repoDir: string, forge: FakeForge) {
    this.repoDir = repoDir;
    this.forge = forge;
  }

  async prepare(item: Item): Promise<Workspace> {
    return {
      itemId: item.id,
      branch: `night-shift/${item.id}`,
      path: join(this.repoDir, ".worktrees", item.id),
      baseBranch: "master"
    };
  }

  async diff(item: Item): Promise<string> {
    return validDiff(item.file);
  }

  async run(): Promise<CommandResult> {
    return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
  }

  async commit(item: Item): Promise<CommitResult> {
    return { sha: `sha-${item.id}`, committed: true };
  }

  async push(item: Item): Promise<PushResult> {
    const sha = `sha-${item.id}`;
    this.forge.headSha = sha;
    return { branch: `night-shift/${item.id}`, sha, pushed: true };
  }

  async cleanup(): Promise<void> {
    // Nothing to clean up in the fake.
  }

  async prepareProof(item: Item): Promise<Workspace> {
    return this.prepare(item);
  }

  async copyProofFile(): Promise<void> {
    // Nothing to copy in the fake.
  }

  async runProof(): Promise<CommandResult> {
    return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
  }

  async cleanupProof(): Promise<void> {
    // Nothing to clean up in the fake.
  }

  async proofFileExists(): Promise<boolean> {
    return false;
  }
}

class FakeCoder implements CoderPort {
  calls: CoderRequest[] = [];
  onFix?: (request: CoderRequest) => void;

  async fix(request: CoderRequest): Promise<CoderResult> {
    this.calls.push(request);
    this.onFix?.(request);
    return {
      ok: true,
      summary: "fixed",
      changedFiles: [request.item.file],
      usage: { inputTokens: 10, cachedInputTokens: 1, outputTokens: 2, costInr: 0.01 }
    };
  }
}

const SHIFT_BRIEF: InvestigationBrief = {
  wrong: "The variable is unused.",
  cause: "It was left behind after a refactor.",
  rootCause: "The unused variable was left behind after a refactor.",
  files: [{ path: "src/lib/a.js", reason: "the faulty file" }],
  mustNotChange: ["public API"],
  tests: ["test/foo.test.js"],
  risk: "low",
  riskReason: "Only removes an unused local."
};

class FakeInvestigator implements InvestigatorPort {
  calls: InvestigatorRequest[] = [];
  result: InvestigatorResult = {
    ok: true,
    brief: { ...SHIFT_BRIEF },
    modelCalls: 2,
    toolCalls: 1,
    durationMs: 5
  };

  async investigate(request: InvestigatorRequest): Promise<InvestigatorResult> {
    this.calls.push(request);
    return { ...this.result };
  }
}

class FakeScan implements ScanPort {
  async resolveBaseSha(base: string): Promise<string> {
    return `base-${base}`;
  }

  async scanPullRequest(input: ScanPullRequestInput): Promise<ScanResult> {
    return { ok: true, sha: input.sha, seconds: 1, result: "success" };
  }

  async scanBranch(input: ScanBranchInput): Promise<ScanResult> {
    return { ok: true, sha: input.sha, seconds: 1, result: "success" };
  }
}

class FakeTriage implements TriagePort {
  reports: BugReport[] = [{ number: 1, title: "ready report", body: "body" }];
  batchCalls: TriageBatchRequest[] = [];
  signals: (AbortSignal | undefined)[] = [];
  hang = false;

  async listReports(): Promise<BugReport[]> {
    return this.reports.map((report) => ({ ...report }));
  }

  async triageBatch(request: TriageBatchRequest): Promise<TriageBatchResult> {
    this.batchCalls.push(request);
    this.signals.push(request.signal);
    if (this.hang) {
      return new Promise<TriageBatchResult>((resolve) => {
        const signal = request.signal;
        const aborted = (): TriageBatchResult => ({
          ok: false,
          reason: "aborted",
          serviceProblem: false,
          modelCalls: 0,
          toolCalls: 0,
          durationMs: 0
        });
        if (signal === undefined) return;
        if (signal.aborted) {
          resolve(aborted());
          return;
        }
        signal.addEventListener("abort", () => resolve(aborted()), { once: true });
      });
    }
    return {
      ok: true,
      answers: request.reports.map((report) => ({
        number: report.number,
        kind: "ready",
        file: "src/lib/a.js",
        severity: "wrong result",
        why: "Wrong."
      })),
      modelCalls: 1,
      toolCalls: 0,
      durationMs: 1
    };
  }
}

interface TargetHarness {
  name: string;
  repoDir: string;
  configPath: string;
  config: Config;
  stateDir: string;
  runsDir: string;
  issues: SonarIssue[];
  sonar: FakeSonar;
  forge: FakeForge;
  workspace: FakeWorkspace;
  coder: FakeCoder;
  investigator: FakeInvestigator;
  scan: FakeScan;
  ports: {
    sonar: SonarPort;
    forge: ForgePort;
    workspace: WorkspacePort;
    coder: CoderPort;
    investigator?: InvestigatorPort;
    scan: ScanPort;
  };
}

interface TargetOptions {
  issues?: SonarIssue[];
  packageJson?: unknown;
  nodeModules?: boolean;
  remote?: string;
  investigator?: boolean;
  triage?: boolean;
  fallback?: boolean;
}

function createTarget(root: string, name: string, options: TargetOptions = {}): TargetHarness {
  const repoDir = join(root, `${name}-fork`);
  mkdirSync(join(repoDir, "src", "lib"), { recursive: true });
  writeFileSync(join(repoDir, "src", "lib", "a.js"), "const value = 1;\n");
  writeFileSync(join(repoDir, "src", "lib", "b.js"), "const value = 1;\n");
  const packageJson = options.packageJson ?? {
    name,
    engines: { node: ">=22.18" },
    devEngines: { runtime: { name: "node", version: ">=22.18" } }
  };
  writeFileSync(join(repoDir, "package.json"), JSON.stringify(packageJson, null, 2));
  if (options.nodeModules !== false) mkdirSync(join(repoDir, "node_modules"), { recursive: true });
  git(repoDir, ["init", "-q", "-b", "master"]);
  git(repoDir, ["config", "user.name", "Test"]);
  git(repoDir, ["config", "user.email", "test@example.com"]);
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-q", "-m", "initial"]);
  git(repoDir, ["remote", "add", "origin", options.remote ?? `https://github.com/rajj28/${name}.git`]);
  const stateDir = join(root, `state-${name}`);
  const runsDir = join(root, "runs");
  const config: Config = {
    target: { owner: "rajj28", repo: name, branch: "master", upstream: `upstream/${name}` },
    github: { apiUrl: "https://api.github.com" },
    sonar: {
      hostUrl: "https://sonarcloud.io",
      organization: "rajj28",
      projectKey: `rajj28_${name}`,
      scan: "automatic"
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
    ...(options.investigator === true
      ? { investigator: { baseUrl: "https://api.sarvam.ai/v2", maxModelCalls: 6, timeoutMs: 60000 } }
      : {}),
    ...(options.triage === true
      ? { triage: { repo: `josdejong/${name}`, label: "bug", max: 60 } }
      : {}),
    ...(options.fallback === true
      ? { fallback: [{ name: "backup", coder: { configSet: "backup", model: "backup-model" } }] }
      : {}),
    paths: {
      stateDir,
      runsDir,
      worktreesDir: ".worktrees",
      targetDir: repoDir
    }
  };
  const configPath = join(root, `config-${name}.json`);
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  const issues = options.issues ?? defaultIssues();
  const sonar = new FakeSonar(issues);
  const forge = new FakeForge(name);
  const workspace = new FakeWorkspace(repoDir, forge);
  const coder = new FakeCoder();
  const investigator = new FakeInvestigator();
  const scan = new FakeScan();
  return {
    name,
    repoDir,
    configPath,
    config,
    stateDir,
    runsDir,
    issues,
    sonar,
    forge,
    workspace,
    coder,
    investigator,
    scan,
    ports: {
      sonar,
      forge,
      workspace,
      coder,
      ...(options.investigator === true ? { investigator } : {}),
      scan
    }
  };
}

function writeShiftConfig(root: string, nightHours: number, targets: TargetHarness[]): string {
  const path = join(root, "shift.json");
  writeFileSync(
    path,
    JSON.stringify({ nightHours, targets: targets.map((target) => target.configPath) }, null, 2)
  );
  return path;
}

function createClock(start = "2026-01-01T22:00:00.000Z") {
  let current = new Date(start);
  return {
    now: () => new Date(current),
    sleep: async (ms: number): Promise<void> => {
      current = new Date(current.getTime() + ms);
    },
    advance: (ms: number): void => {
      current = new Date(current.getTime() + ms);
    }
  };
}

function portsFor(targets: TargetHarness[]) {
  const byRepo = new Map(targets.map((target) => [target.config.target.repo, target.ports]));
  return (config: Config) => byRepo.get(config.target.repo) ?? {};
}

function readLedger(runDir: string): LedgerEvent[] {
  return openLedger(runDir).read();
}

function readShiftEvents(shiftDir: string): Record<string, unknown>[] {
  const path = join(shiftDir, "shift.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("loadShiftConfig", () => {
  it("loads targets and rejects empty, duplicate and invalid shift configs", () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    const knex = createTarget(root, "knex");
    const path = writeShiftConfig(root, 8, [moment, knex]);
    const loaded = loadShiftConfig(path);
    expect(loaded.config.nightHours).toBe(8);
    expect(loaded.targets.map((target) => target.config.target.repo)).toEqual(["moment", "knex"]);

    const emptyPath = join(root, "empty.json");
    writeFileSync(emptyPath, JSON.stringify({ nightHours: 8, targets: [] }));
    expect(() => loadShiftConfig(emptyPath)).toThrow(/at least one target/);

    const badHours = join(root, "bad-hours.json");
    writeFileSync(badHours, JSON.stringify({ nightHours: -1, targets: [moment.configPath] }));
    expect(() => loadShiftConfig(badHours)).toThrow(/nightHours/);

    const badTargets = join(root, "bad-targets.json");
    writeFileSync(badTargets, JSON.stringify({ nightHours: 8, targets: "nope" }));
    expect(() => loadShiftConfig(badTargets)).toThrow(/targets/);

    const missing = join(root, "missing.json");
    expect(() => loadShiftConfig(missing)).toThrow(/Cannot read shift config/);

    const duplicateRepoConfig = join(root, "duplicate-repo.json");
    const duplicateRepo = structuredClone(moment.config);
    duplicateRepo.paths.targetDir = join(root, "other-moment-fork");
    duplicateRepo.paths.stateDir = join(root, "other-state-moment");
    writeFileSync(duplicateRepoConfig, JSON.stringify(duplicateRepo));
    const duplicateRepoShift = join(root, "duplicate-repo-shift.json");
    writeFileSync(
      duplicateRepoShift,
      JSON.stringify({ nightHours: 8, targets: [moment.configPath, duplicateRepoConfig] })
    );
    expect(() => loadShiftConfig(duplicateRepoShift)).toThrow(/duplicate target owner\/repo/);

    const duplicateTargetDirConfig = join(root, "duplicate-target-dir.json");
    const duplicateTargetDir = structuredClone(knex.config);
    duplicateTargetDir.paths.targetDir = moment.config.paths.targetDir;
    duplicateTargetDir.paths.stateDir = join(root, "other-state-knex");
    writeFileSync(duplicateTargetDirConfig, JSON.stringify(duplicateTargetDir));
    const duplicateTargetDirShift = join(root, "duplicate-target-dir-shift.json");
    writeFileSync(
      duplicateTargetDirShift,
      JSON.stringify({ nightHours: 8, targets: [moment.configPath, duplicateTargetDirConfig] })
    );
    expect(() => loadShiftConfig(duplicateTargetDirShift)).toThrow(/duplicate targetDir/);

    const duplicateStateDirConfig = join(root, "duplicate-state-dir.json");
    const duplicateStateDir = structuredClone(knex.config);
    duplicateStateDir.paths.targetDir = join(root, "other-knex-fork");
    duplicateStateDir.paths.stateDir = moment.config.paths.stateDir;
    writeFileSync(duplicateStateDirConfig, JSON.stringify(duplicateStateDir));
    const duplicateStateDirShift = join(root, "duplicate-state-dir-shift.json");
    writeFileSync(
      duplicateStateDirShift,
      JSON.stringify({ nightHours: 8, targets: [moment.configPath, duplicateStateDirConfig] })
    );
    expect(() => loadShiftConfig(duplicateStateDirShift)).toThrow(/duplicate stateDir/);
  });

  it("loads the repository shift.json with the four targets in order", () => {
    const loaded = loadShiftConfig(join(process.cwd(), "shift.json"));
    expect(loaded.config.nightHours).toBe(6.5);
    expect(loaded.config.targets).toEqual([
      "night-shift.mathjs.json",
      "night-shift.knex.json",
      "night-shift.nodemailer.json",
      "night-shift.config.json"
    ]);
    expect(loaded.targets.map((target) => target.config.target.repo)).toEqual([
      "mathjs",
      "knex",
      "nodemailer",
      "moment"
    ]);
  });

  it("validates the optional credits block in shift.json", () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    const credits = { balance: 100, readAt: "2026-01-01T00:00:00.000Z", alertAt: 20, currency: "INR" };
    const path = join(root, "credits.json");
    writeFileSync(path, JSON.stringify({ nightHours: 8, targets: [moment.configPath], credits }));
    expect(loadShiftConfig(path).config.credits).toEqual(credits);

    const badCurrency = join(root, "bad-currency.json");
    writeFileSync(badCurrency, JSON.stringify({ nightHours: 8, targets: [moment.configPath], credits: { ...credits, currency: "USD" } }));
    expect(() => loadShiftConfig(badCurrency)).toThrow(/credits.currency/);

    const badReadAt = join(root, "bad-read-at.json");
    writeFileSync(badReadAt, JSON.stringify({ nightHours: 8, targets: [moment.configPath], credits: { ...credits, readAt: "yesterday" } }));
    expect(() => loadShiftConfig(badReadAt)).toThrow(/credits.readAt/);

    const badBalance = join(root, "bad-balance.json");
    writeFileSync(badBalance, JSON.stringify({ nightHours: 8, targets: [moment.configPath], credits: { ...credits, balance: -1 } }));
    expect(() => loadShiftConfig(badBalance)).toThrow(/credits.balance/);
  });
});

describe("runShift", () => {
  it("runs targets in order, shares nightEnd, writes ledgers, shift log and reports", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    const knex = createTarget(root, "knex");
    const shiftConfigPath = writeShiftConfig(root, 0.002, [moment, knex]);
    const clock = createClock();
    const result = await runShift({
      shiftConfigPath,
      shiftId: "shift-test",
      now: clock.now,
      ports: portsFor([moment, knex]),
      crewOptions: { sleep: clock.sleep, sonarPollMs: 1000, gateTimeoutMs: 1000, gatePollMs: 10 }
    });

    expect(result.shiftId).toBe("shift-test");
    expect(result.finished).toBe(true);
    expect(result.stopped).toBe(false);
    expect(result.targets.map((target) => target.repo)).toEqual(["moment", "knex"]);
    expect(result.targets.every((target) => target.status === "finished")).toBe(true);
    expect(result.targets[0]?.merged).toHaveLength(2);
    expect(result.targets[1]?.merged).toHaveLength(2);
    expect(moment.coder.calls).toHaveLength(2);
    expect(knex.coder.calls).toHaveLength(2);

    const shiftDir = join(root, "runs", "shift-test");
    const events = readShiftEvents(shiftDir);
    expect(events.map((event) => event.kind)).toEqual([
      "shift.started",
      "target.started",
      "target.finished",
      "target.started",
      "target.finished",
      "shift.finished"
    ]);
    expect(events[0]?.data).toMatchObject({ nightEnd: result.nightEnd, nightHours: 0.002 });
    expect(events[1]?.target).toBe("moment");
    expect(events[2]?.data).toMatchObject({ merged: 2, needsYou: 0 });
    expect(events[3]?.target).toBe("knex");
    expect(events[4]?.data).toMatchObject({ merged: 2, needsYou: 0 });
    expect(events[5]?.data).toMatchObject({ reason: "all targets finished" });

    const momentLedger = readLedger(join(root, "runs", "shift-test-moment"));
    const knexLedger = readLedger(join(root, "runs", "shift-test-knex"));
    expect(momentLedger.some((event) => event.kind === "crew.started")).toBe(true);
    expect(knexLedger.some((event) => event.kind === "crew.started")).toBe(true);
    const momentStopped = momentLedger.find((event) => event.kind === "crew.stopped");
    const knexStopped = knexLedger.find((event) => event.kind === "crew.stopped");
    expect(momentStopped?.data).toMatchObject({ reason: "queue empty" });
    expect(knexStopped?.data?.reason).toBeUndefined();

    expect(existsSync(join(shiftDir, "MORNING.md"))).toBe(true);
    expect(existsSync(join(shiftDir, "LOG.md"))).toBe(true);
    const morning = readFileSync(join(shiftDir, "MORNING.md"), "utf8");
    expect(morning).toContain("# Morning report — shift-test");
    expect(morning).toContain("- Merged: 4");
    expect(morning).toContain("- Needs you: 0");
    expect(morning).toContain("### moment");
    expect(morning).toContain("### knex");
    const log = readFileSync(join(shiftDir, "LOG.md"), "utf8");
    expect(log).toContain("shift started");
    expect(log).toContain("started target moment");
    expect(log).toContain("finished target moment");
    expect(log).toContain("started target knex");
    expect(log).toContain("finished target knex");
    expect(log).toContain("shift finished");

    const shiftState = shiftStatus({ shiftConfigPath, shiftId: "shift-test" });
    expect(shiftState.shiftId).toBe("shift-test");
    expect(shiftState.finished).toBe(true);
    expect(shiftState.targets).toHaveLength(2);
    expect(shiftState.targets.every((target) => target.status === "finished")).toBe(true);
    expect(shiftState.targets[0]?.merged).toHaveLength(2);

    const cliStatus = await status({ configPath: moment.configPath, shiftConfigPath });
    expect(cliStatus.shift?.targets).toHaveLength(2);

    const markdown = reportShift({ shiftConfigPath });
    expect(markdown).toContain("# Morning report — shift-test");
  }, 30_000);

  it("repairs a torn shift.jsonl line on append and reads the new events", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment", { issues: [] });
    const shiftConfigPath = writeShiftConfig(root, 0.002, [moment]);
    const clock = createClock();
    const shiftId = "shift-torn";
    const shiftDir = join(root, "runs", shiftId);
    mkdirSync(shiftDir, { recursive: true });
    const started = {
      ts: clock.now().toISOString(),
      kind: "shift.started",
      shiftId,
      data: {
        nightEnd: new Date(clock.now().getTime() + 3_600_000).toISOString(),
        nightHours: 1,
        targets: [
          {
            repo: "moment",
            runId: `${shiftId}-moment`,
            runDir: join(root, "runs", `${shiftId}-moment`)
          }
        ]
      }
    };
    writeFileSync(
      join(shiftDir, "shift.jsonl"),
      `${JSON.stringify(started)}\n{"ts":"2026-01-01T00:00:01.000Z","kind":"target.started"`
    );

    const result = await runShift({
      shiftConfigPath,
      shiftId,
      now: clock.now,
      ports: portsFor([moment]),
      crewOptions: { sleep: clock.sleep, sonarPollMs: 1000, gateTimeoutMs: 1000, gatePollMs: 10 }
    });

    expect(result.finished).toBe(true);
    const events = readShiftEvents(shiftDir);
    expect(events[0]?.kind).toBe("shift.started");
    expect(events.some((event) => event.kind === "shift.resumed")).toBe(true);
    expect(events.some((event) => event.kind === "shift.finished")).toBe(true);
    const lines = readFileSync(join(shiftDir, "shift.jsonl"), "utf8")
      .trim()
      .split("\n");
    for (const line of lines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  }, 30_000);

  it("resumes an interrupted target without repeating finished items or changing nightEnd", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    const knex = createTarget(root, "knex");
    const shiftConfigPath = writeShiftConfig(root, 1, [moment, knex]);
    const clock = createClock();
    const shiftId = "shift-resume";
    const shiftDir = join(root, "runs", shiftId);
    const momentRunDir = join(root, "runs", `${shiftId}-moment`);
    const knexRunDir = join(root, "runs", `${shiftId}-knex`);
    const originalNightEnd = new Date(clock.now().getTime() + 5000).toISOString();
    mkdirSync(shiftDir, { recursive: true });
    writeFileSync(
      join(shiftDir, "shift.jsonl"),
      [
        {
          ts: clock.now().toISOString(),
          kind: "shift.started",
          shiftId,
          data: {
            nightEnd: originalNightEnd,
            nightHours: 1,
            targets: [
              { repo: "moment", runId: `${shiftId}-moment`, runDir: momentRunDir },
              { repo: "knex", runId: `${shiftId}-knex`, runDir: knexRunDir }
            ]
          }
        },
        {
          ts: clock.now().toISOString(),
          kind: "target.started",
          shiftId,
          target: "moment",
          runId: `${shiftId}-moment`
        },
        {
          ts: clock.now().toISOString(),
          kind: "target.finished",
          shiftId,
          target: "moment",
          runId: `${shiftId}-moment`,
          data: { merged: 2, needsYou: 0 }
        },
        {
          ts: clock.now().toISOString(),
          kind: "target.started",
          shiftId,
          target: "knex",
          runId: `${shiftId}-knex`
        }
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n"
    );
    const momentItems = issuesToItems(defaultIssues(), moment.config);
    const momentLedger = openLedger(momentRunDir);
    momentLedger.append({
      ts: clock.now().toISOString(),
      runId: `${shiftId}-moment`,
      agent: "dispatcher",
      kind: "crew.started"
    });
    for (const item of momentItems) {
      momentLedger.append({
        ts: clock.now().toISOString(),
        runId: `${shiftId}-moment`,
        itemId: item.id,
        attempt: 1,
        agent: "gatekeeper",
        kind: "item.merged",
        data: { prNumber: 1, prUrl: `https://github.com/rajj28/moment/pull/1` }
      });
    }
    momentLedger.append({
      ts: clock.now().toISOString(),
      runId: `${shiftId}-moment`,
      agent: "dispatcher",
      kind: "crew.stopped"
    });
    const momentEventCount = momentLedger.read().length;

    const knexItems = issuesToItems(defaultIssues(), knex.config);
    const firstKnexItem = knexItems[0];
    const secondKnexItem = knexItems[1];
    if (firstKnexItem === undefined || secondKnexItem === undefined) throw new Error("missing items");
    const knexLedger = openLedger(knexRunDir);
    knexLedger.append({
      ts: clock.now().toISOString(),
      runId: `${shiftId}-knex`,
      agent: "dispatcher",
      kind: "crew.started"
    });
    knexLedger.append({
      ts: clock.now().toISOString(),
      runId: `${shiftId}-knex`,
      itemId: firstKnexItem.id,
      attempt: 1,
      agent: "investigator",
      kind: "step.finished",
      step: "investigate",
      data: { ok: true }
    });
    knexLedger.append({
      ts: clock.now().toISOString(),
      runId: `${shiftId}-knex`,
      itemId: firstKnexItem.id,
      attempt: 1,
      agent: "coder",
      kind: "step.finished",
      step: "code",
      data: { ok: true, summary: "cached", changedFiles: [firstKnexItem.file] }
    });
    openQueue(knex.stateDir).replaceAll([
      { ...firstKnexItem, status: "active", attempts: 1 },
      secondKnexItem
    ]);

    const result = await runShift({
      shiftConfigPath,
      shiftId,
      now: clock.now,
      ports: portsFor([moment, knex]),
      crewOptions: { sleep: clock.sleep, sonarPollMs: 1000, gateTimeoutMs: 1000, gatePollMs: 10 }
    });

    expect(result.nightEnd).toBe(originalNightEnd);
    expect(result.targets[0]?.status).toBe("finished");
    expect(result.targets[0]?.merged).toHaveLength(2);
    expect(result.targets[1]?.status).toBe("finished");
    expect(result.targets[1]?.merged).toHaveLength(2);
    expect(moment.coder.calls).toHaveLength(0);
    expect(knex.coder.calls).toHaveLength(1);
    expect(readLedger(momentRunDir)).toHaveLength(momentEventCount);

    const knexEvents = readLedger(knexRunDir);
    expect(knexEvents.some((event) => event.kind === "crew.resumed")).toBe(true);
    expect(
      knexEvents.filter(
        (event) =>
          event.kind === "step.finished" &&
          event.itemId === firstKnexItem.id &&
          event.attempt === 1 &&
          event.step === "investigate"
      )
    ).toHaveLength(1);
    expect(
      knexEvents.filter(
        (event) =>
          event.kind === "step.finished" &&
          event.itemId === firstKnexItem.id &&
          event.attempt === 1 &&
          event.step === "code"
      )
    ).toHaveLength(1);
    expect(knexEvents.filter((event) => event.kind === "item.merged")).toHaveLength(2);

    const shiftEvents = readShiftEvents(shiftDir);
    expect(shiftEvents.some((event) => event.kind === "shift.resumed")).toBe(true);
    expect(shiftEvents.filter((event) => event.kind === "target.started" && event.target === "moment")).toHaveLength(1);
    expect(shiftEvents.some((event) => event.kind === "target.finished" && event.target === "knex")).toBe(true);
    expect(shiftEvents.some((event) => event.kind === "shift.finished")).toBe(true);
  }, 30_000);

  it("logs a redacted target failure and continues to the next target", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    const knex = createTarget(root, "knex");
    const shiftConfigPath = writeShiftConfig(root, 0.002, [moment, knex]);
    const clock = createClock();
    const secret = `ghp_${"a".repeat(36)}`;
    const token = "ghp_" + "a".repeat(36);
    const secretPath = join(root, "github-token");
    writeFileSync(secretPath, `${token}\n`);
    setEnv("GITHUB_TOKEN_FILE", secretPath);
    moment.forge.failGetRepo = new Error(`boom ${token}`);

    const result = await runShift({
      shiftConfigPath,
      shiftId: "shift-fail",
      now: clock.now,
      ports: portsFor([moment, knex]),
      crewOptions: { sleep: clock.sleep, sonarPollMs: 1000, gateTimeoutMs: 1000, gatePollMs: 10 }
    });

    expect(result.targets[0]?.status).toBe("failed");
    expect(result.targets[0]?.error).toContain("[redacted]");
    expect(result.targets[0]?.error).not.toContain(token);
    expect(result.targets[1]?.status).toBe("finished");
    expect(result.targets[1]?.merged).toHaveLength(2);
    expect(knex.coder.calls).toHaveLength(2);

    const shiftDir = join(root, "runs", "shift-fail");
    const events = readShiftEvents(shiftDir);
    const failed = events.find((event) => event.kind === "target.failed");
    expect(failed?.target).toBe("moment");
    expect(String((failed?.data as Record<string, unknown>).error)).toContain("[redacted]");
    expect(String((failed?.data as Record<string, unknown>).error)).not.toContain(token);
    expect(events.some((event) => event.kind === "shift.finished")).toBe(true);

    const morning = readFileSync(join(shiftDir, "MORNING.md"), "utf8");
    expect(morning).toContain("- What went wrong: 2 failures");
    expect(morning).toContain("- **moment** stopped with an error:");
    expect(morning).not.toContain(token);
    const log = readFileSync(join(shiftDir, "LOG.md"), "utf8");
    expect(log).toContain("target moment failed:");
    expect(log).not.toContain(token);
  }, 30_000);

  it("does not start another target after STOP appears between targets", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    const knex = createTarget(root, "knex");
    const shiftConfigPath = writeShiftConfig(root, 0.002, [moment, knex]);
    const clock = createClock();
    moment.coder.onFix = () => {
      mkdirSync(knex.stateDir, { recursive: true });
      writeFileSync(join(knex.stateDir, "STOP"), "stop\n");
    };

    const result = await runShift({
      shiftConfigPath,
      shiftId: "shift-stop",
      now: clock.now,
      ports: portsFor([moment, knex]),
      crewOptions: { sleep: clock.sleep, sonarPollMs: 1000, gateTimeoutMs: 1000, gatePollMs: 10 }
    });

    expect(result.stopped).toBe(true);
    expect(result.targets).toHaveLength(1);
    expect(result.targets[0]?.repo).toBe("moment");
    expect(result.targets[0]?.merged).toHaveLength(2);
    expect(knex.coder.calls).toHaveLength(0);
    expect(existsSync(join(root, "runs", "shift-stop-knex", "ledger.jsonl"))).toBe(false);
    const events = readShiftEvents(join(root, "runs", "shift-stop"));
    expect(events.some((event) => event.kind === "target.started" && event.target === "knex")).toBe(false);
    expect(events.find((event) => event.kind === "shift.finished")?.data).toMatchObject({
      reason: "STOP file found"
    });
  }, 30_000);

  it("writes STOP for every target and reports pending targets before a shift starts", () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    const knex = createTarget(root, "knex");
    const shiftConfigPath = writeShiftConfig(root, 8, [moment, knex]);
    const pending = shiftStatus({ shiftConfigPath });
    expect(pending.shiftId).toBeNull();
    expect(pending.targets.map((target) => target.status)).toEqual(["pending", "pending"]);

    const paths = stopShift({ shiftConfigPath });
    expect(paths).toEqual([join(moment.stateDir, "STOP"), join(knex.stateDir, "STOP")]);
    expect(existsSync(paths[0] ?? "")).toBe(true);
    expect(existsSync(paths[1] ?? "")).toBe(true);
  }, 30_000);

  it("retries a failed target once with crew.resume when at least 20 minutes are left", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    const knex = createTarget(root, "knex");
    const shiftConfigPath = writeShiftConfig(root, 1, [moment, knex]);
    const clock = createClock();
    moment.forge.failGetRepoOnce = new Error("temporary failure");

    const result = await runShift({
      shiftConfigPath,
      shiftId: "shift-retry",
      now: clock.now,
      ports: portsFor([moment, knex]),
      crewOptions: { sleep: clock.sleep, sonarPollMs: 1000, gateTimeoutMs: 1000, gatePollMs: 10 }
    });

    expect(result.targets[0]?.status).toBe("finished");
    expect(result.targets[0]?.merged).toHaveLength(2);
    expect(result.targets[1]?.status).toBe("finished");
    expect(moment.coder.calls).toHaveLength(2);
    const shiftDir = join(root, "runs", "shift-retry");
    const events = readShiftEvents(shiftDir);
    expect(events.some((event) => event.kind === "target.failed" && event.target === "moment")).toBe(true);
    expect(events.some((event) => event.kind === "target.retry.started" && event.target === "moment")).toBe(true);
    expect(events.some((event) => event.kind === "target.retry.finished" && event.target === "moment")).toBe(true);
    const morning = readFileSync(join(shiftDir, "MORNING.md"), "utf8");
    expect(morning).toContain("- **moment** stopped with an error: temporary failure. The crew tried again: merged 2, needs you 0.");
  }, 30_000);

  it("does not retry a failed target when less than 20 minutes are left", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    const knex = createTarget(root, "knex");
    const shiftConfigPath = writeShiftConfig(root, 0.3, [moment, knex]);
    const clock = createClock();
    moment.forge.failGetRepoOnce = new Error("temporary failure");

    const result = await runShift({
      shiftConfigPath,
      shiftId: "shift-no-retry",
      now: clock.now,
      ports: portsFor([moment, knex]),
      crewOptions: { sleep: clock.sleep, sonarPollMs: 1000, gateTimeoutMs: 1000, gatePollMs: 10 }
    });

    expect(result.targets[0]?.status).toBe("failed");
    const events = readShiftEvents(join(root, "runs", "shift-no-retry"));
    expect(events.some((event) => event.kind === "target.retry.started")).toBe(false);
    const morning = readFileSync(join(root, "runs", "shift-no-retry", "MORNING.md"), "utf8");
    expect(morning).not.toContain("Tried again");
  }, 30_000);

  it("retries a failed target on a restarted shift", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    const knex = createTarget(root, "knex");
    const shiftConfigPath = writeShiftConfig(root, 1, [moment, knex]);
    const clock = createClock();
    const shiftId = "shift-restart-retry";
    const shiftDir = join(root, "runs", shiftId);
    const momentRunDir = join(root, "runs", `${shiftId}-moment`);
    const knexRunDir = join(root, "runs", `${shiftId}-knex`);
    mkdirSync(shiftDir, { recursive: true });
    writeFileSync(
      join(shiftDir, "shift.jsonl"),
      [
        {
          ts: clock.now().toISOString(),
          kind: "shift.started",
          shiftId,
          data: {
            nightEnd: new Date(clock.now().getTime() + 3_600_000).toISOString(),
            nightHours: 1,
            targets: [
              { repo: "moment", runId: `${shiftId}-moment`, runDir: momentRunDir },
              { repo: "knex", runId: `${shiftId}-knex`, runDir: knexRunDir }
            ]
          }
        },
        {
          ts: clock.now().toISOString(),
          kind: "target.started",
          shiftId,
          target: "moment",
          runId: `${shiftId}-moment`
        },
        {
          ts: clock.now().toISOString(),
          kind: "target.failed",
          shiftId,
          target: "moment",
          runId: `${shiftId}-moment`,
          data: { error: "temporary failure" }
        },
        {
          ts: clock.now().toISOString(),
          kind: "target.started",
          shiftId,
          target: "knex",
          runId: `${shiftId}-knex`
        },
        {
          ts: clock.now().toISOString(),
          kind: "target.finished",
          shiftId,
          target: "knex",
          runId: `${shiftId}-knex`,
          data: { merged: 0, needsYou: 0 }
        }
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n"
    );

    const result = await runShift({
      shiftConfigPath,
      shiftId,
      now: clock.now,
      ports: portsFor([moment, knex]),
      crewOptions: { sleep: clock.sleep, sonarPollMs: 1000, gateTimeoutMs: 1000, gatePollMs: 10 }
    });

    expect(result.targets[0]?.status).toBe("finished");
    expect(result.targets[0]?.merged).toHaveLength(2);
    expect(moment.coder.calls).toHaveLength(2);
    const events = readShiftEvents(shiftDir);
    expect(events.some((event) => event.kind === "shift.resumed")).toBe(true);
    expect(events.some((event) => event.kind === "target.retry.finished" && event.target === "moment")).toBe(true);
  }, 30_000);

  it("refuses to run while another live lock is held on a target and releases earlier locks", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    const knex = createTarget(root, "knex");
    const shiftConfigPath = writeShiftConfig(root, 1, [moment, knex]);
    const clock = createClock();
    const held = acquireStateLock(knex.stateDir);
    try {
      await expect(
        runShift({
          shiftConfigPath,
          shiftId: "shift-locked",
          now: clock.now,
          ports: portsFor([moment, knex]),
          crewOptions: { sleep: clock.sleep, sonarPollMs: 1000, gateTimeoutMs: 1000, gatePollMs: 10 }
        })
      ).rejects.toThrow(/already running/);
      expect(moment.coder.calls).toHaveLength(0);
      expect(existsSync(join(root, "runs", "shift-locked"))).toBe(false);
      expect(existsSync(join(root, "runs", "current-shift.json"))).toBe(false);
      const firstLock = acquireStateLock(moment.stateDir);
      firstLock.release();
    } finally {
      held.release();
    }
  }, 30_000);

  it("only the last target that still has a turn waits when its queue is empty", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    const knex = createTarget(root, "knex");
    const shiftConfigPath = writeShiftConfig(root, 0.4, [moment, knex]);
    const clock = createClock();
    moment.forge.failGetRepoOnce = new Error("moment failed");
    knex.forge.failGetRepoOnce = new Error("knex failed");

    await runShift({
      shiftConfigPath,
      shiftId: "shift-wait",
      now: clock.now,
      ports: portsFor([moment, knex]),
      crewOptions: { sleep: clock.sleep, sonarPollMs: 1000, gateTimeoutMs: 1000, gatePollMs: 10 }
    });

    const momentStopped = readLedger(join(root, "runs", "shift-wait-moment"))
      .filter((event) => event.kind === "crew.stopped")
      .at(-1);
    const knexStopped = readLedger(join(root, "runs", "shift-wait-knex"))
      .filter((event) => event.kind === "crew.stopped")
      .at(-1);
    expect(momentStopped?.data).toMatchObject({ reason: "queue empty" });
    expect(knexStopped?.data?.reason).toBeUndefined();
  }, 30_000);

  it("passes the investigator brief to the coder in a shift", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment", { investigator: true });
    const shiftConfigPath = writeShiftConfig(root, 0.002, [moment]);
    const clock = createClock();
    const result = await runShift({
      shiftConfigPath,
      shiftId: "shift-investigator",
      now: clock.now,
      ports: portsFor([moment]),
      crewOptions: { sleep: clock.sleep, sonarPollMs: 1000, gateTimeoutMs: 1000, gatePollMs: 10 }
    });

    expect(result.targets[0]?.merged).toHaveLength(2);
    expect(moment.investigator.calls).toHaveLength(2);
    expect(moment.coder.calls[0]?.brief).toEqual(SHIFT_BRIEF);
  });

  it("runs triage through the port in a shift and writes the Bug reports sorted section", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment", { triage: true });
    const shiftConfigPath = writeShiftConfig(root, 0.01, [moment]);
    const clock = createClock();
    const triage = new FakeTriage();
    const result = await runShift({
      shiftConfigPath,
      shiftId: "shift-triage",
      now: clock.now,
      ports: { ...moment.ports, triage },
      crewOptions: { sleep: clock.sleep, sonarPollMs: 1000, gateTimeoutMs: 1000, gatePollMs: 10 }
    });

    expect(result.targets[0]?.status).toBe("finished");
    expect(triage.batchCalls.length).toBeGreaterThan(0);
    const morning = readFileSync(join(root, "runs", "shift-triage", "MORNING.md"), "utf8");
    expect(morning).toContain("## Bug reports sorted");
    expect(morning).toContain("ready report");
  }, 30_000);

  it("does not create the real triage agent when a fake coder is passed", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment", { triage: true });
    const shiftConfigPath = writeShiftConfig(root, 0.002, [moment]);
    const clock = createClock();
    const result = await runShift({
      shiftConfigPath,
      shiftId: "shift-no-real-triage",
      now: clock.now,
      ports: portsFor([moment]),
      crewOptions: { sleep: clock.sleep, sonarPollMs: 1000, gateTimeoutMs: 1000, gatePollMs: 10 }
    });

    expect(result.targets[0]?.status).toBe("finished");
    const ledger = readLedger(join(root, "runs", "shift-no-real-triage-moment"));
    expect(ledger.some((event) => event.kind.startsWith("triage."))).toBe(false);
  }, 30_000);

  it("stops a target's triage when its work ends and never delays the next target", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment", { triage: true });
    const knex = createTarget(root, "knex");
    const shiftConfigPath = writeShiftConfig(root, 0.002, [moment, knex]);
    const clock = createClock();
    const triage = new FakeTriage();
    triage.hang = true;
    const result = await runShift({
      shiftConfigPath,
      shiftId: "shift-triage-stop",
      now: clock.now,
      ports: (config: Config) =>
        config.target.repo === "moment" ? { ...moment.ports, triage } : knex.ports,
      crewOptions: { sleep: clock.sleep, sonarPollMs: 1000, gateTimeoutMs: 1000, gatePollMs: 10 }
    });

    expect(result.targets.map((target) => target.status)).toEqual(["finished", "finished"]);
    expect(result.targets[0]?.merged).toHaveLength(2);
    expect(result.targets[1]?.merged).toHaveLength(2);
    expect(triage.batchCalls.length).toBeGreaterThan(0);
    expect(triage.signals[0]?.aborted).toBe(true);
    expect(knex.coder.calls).toHaveLength(2);
  }, 30_000);

  it("stops a target's triage when the night ends", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment", { triage: true });
    const shiftConfigPath = writeShiftConfig(root, 0.002, [moment]);
    const clock = createClock();
    const triage = new FakeTriage();
    triage.hang = true;
    const result = await runShift({
      shiftConfigPath,
      shiftId: "shift-triage-night-end",
      now: clock.now,
      ports: { ...moment.ports, triage },
      crewOptions: { sleep: clock.sleep, sonarPollMs: 1000, gateTimeoutMs: 1000, gatePollMs: 10 }
    });

    expect(result.finished).toBe(true);
    expect(triage.batchCalls.length).toBeGreaterThan(0);
    expect(triage.signals[0]?.aborted).toBe(true);
  }, 30_000);

  it("builds every optional dependency for a full config in both paths", () => {
    const root = tempDir();
    const moment = createTarget(root, "moment", { investigator: true, triage: true, fallback: true });
    const credits = {
      balance: 100,
      readAt: "2026-01-01T00:00:00.000Z",
      alertAt: 20,
      currency: "INR" as const
    };
    const shiftConfigPath = join(root, "shift-full.json");
    writeFileSync(
      shiftConfigPath,
      JSON.stringify({ nightHours: 8, targets: [moment.configPath], credits })
    );
    const loaded = loadShiftConfig(shiftConfigPath);
    const fallback: FallbackPort = {
      available: async () => ({ available: true }),
      probeMain: async () => ({ ok: true })
    };
    const now = (): Date => new Date("2026-01-01T00:00:00.000Z");
    const creditLedgers = (): LedgerEvent[][] => [];
    const ports = { sonar: moment.sonar, forge: moment.forge, fallback };
    const cliDeps = buildDeps(moment.config, "run-cli", {
      ports,
      credits,
      creditLedgers,
      now
    });
    const shiftDeps = buildDepsForTarget(
      moment.config,
      "run-shift",
      { now },
      ports,
      { loaded, shiftId: "shift-full" }
    );
    const rows: { name: string; cli: unknown; shift: unknown }[] = [
      { name: "investigator", cli: cliDeps.investigator, shift: shiftDeps.investigator },
      { name: "reviewer", cli: cliDeps.reviewer, shift: shiftDeps.reviewer },
      { name: "scan", cli: cliDeps.scan, shift: shiftDeps.scan },
      { name: "triage", cli: cliDeps.triage, shift: shiftDeps.triage },
      { name: "fallback", cli: cliDeps.fallback, shift: shiftDeps.fallback },
      { name: "credits", cli: cliDeps.credits, shift: shiftDeps.credits },
      { name: "creditLedgers", cli: cliDeps.creditLedgers, shift: shiftDeps.creditLedgers },
      { name: "now", cli: cliDeps.now, shift: shiftDeps.now }
    ];
    for (const row of rows) {
      expect(row.cli, `${row.name} in cli`).toBeDefined();
      expect(row.shift, `${row.name} in shift`).toBeDefined();
    }
    expect(cliDeps.fallback).toBe(fallback);
    expect(shiftDeps.fallback).toBe(fallback);
    expect(cliDeps.credits).toEqual(credits);
    expect(shiftDeps.credits).toEqual(credits);
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { fetch: fetchFn, calls };
}

function createTirionScript(root: string): string {
  const path = join(root, "tirion.sh");
  writeFileSync(path, "#!/bin/sh\necho tirion 1.0\n");
  chmodSync(path, 0o755);
  return path;
}

function createFenceTirionScript(
  root: string,
  decision: string,
  exitCode: number
): { path: string; logFile: string } {
  const logFile = join(root, "tirion-fence.log");
  const path = join(root, "tirion-fence.sh");
  writeFileSync(
    path,
    `#!/bin/sh
printf '%s\\n' "$*" >> "${logFile}"
if [ "$1" = "--version" ]; then
  echo "tirion 1.0"
  exit 0
fi
echo "decision   ${decision}"
exit ${exitCode}
`
  );
  chmodSync(path, 0o755);
  return { path, logFile };
}

function passingFetch() {
  return fakeFetch((url) => {
    if (url.includes("/repos/")) return jsonResponse({ permissions: { push: true } });
    if (url.includes("/api/authentication/validate")) return jsonResponse({ valid: true });
    if (url.includes("/api/components/show")) {
      const component = new URL(url).searchParams.get("component") ?? "";
      return jsonResponse({ component: { key: component } });
    }
    throw new Error(`Unexpected URL ${url}`);
  });
}

describe("checkShift", () => {
  it("passes every check for every target with fakes and never prints tokens", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    const knex = createTarget(root, "knex");
    const shiftConfigPath = writeShiftConfig(root, 8, [moment, knex]);
    const tirionBin = createTirionScript(root);
    const { fetch } = passingFetch();
    const githubToken = "ghp_test_token_1234567890";
    const sonarToken = "squ_test_token_1234567890";

    const summary = await checkShift({
      shiftConfigPath,
      fetch,
      githubToken,
      sonarToken,
      nodeVersion: "22.18.0",
      tirionBin
    });

    expect(summary.ok).toBe(true);
    expect(summary.results).toHaveLength(13);
    expect(summary.results.every((result) => result.ok)).toBe(true);
    expect(summary.results.map((result) => result.check)).toEqual([
      "clone",
      "clean",
      "node",
      "node_modules",
      "github",
      "sonar",
      "clone",
      "clean",
      "node",
      "node_modules",
      "github",
      "sonar",
      "tirion"
    ]);
    for (const result of summary.results) {
      expect(result.detail).not.toContain(githubToken);
      expect(result.detail).not.toContain(sonarToken);
    }
  });

  it("reports every failing check without printing tokens", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment", {
      packageJson: { name: "moment", engines: { node: ">=99" } },
      nodeModules: false,
      remote: "https://github.com/other/moment.git"
    });
    writeFileSync(join(moment.repoDir, "dirty.txt"), "dirty\n");
    const shiftConfigPath = writeShiftConfig(root, 8, [moment]);
    const { fetch } = fakeFetch((url) => {
      if (url.includes("/repos/")) return jsonResponse({ message: "forbidden" }, 403);
      if (url.includes("/api/authentication/validate")) return jsonResponse({ valid: true });
      if (url.includes("/api/components/show")) return jsonResponse({ component: {} });
      throw new Error(`Unexpected URL ${url}`);
    });
    const githubToken = "ghp_test_token_1234567890";
    const sonarToken = "squ_test_token_1234567890";

    const summary = await checkShift({
      shiftConfigPath,
      fetch,
      githubToken,
      sonarToken,
      nodeVersion: "22.18.0",
      tirionBin: join(root, "missing-tirion")
    });

    expect(summary.ok).toBe(false);
    const byCheck = new Map(summary.results.map((result) => [result.check, result]));
    expect(byCheck.get("clone")?.ok).toBe(false);
    expect(byCheck.get("clone")?.detail).toContain("does not match");
    expect(byCheck.get("clean")?.ok).toBe(false);
    expect(byCheck.get("clean")?.detail).toContain("uncommitted changes");
    expect(byCheck.get("node")?.ok).toBe(false);
    expect(byCheck.get("node")?.detail).toContain("does not satisfy engines.node >=99");
    expect(byCheck.get("node_modules")?.ok).toBe(false);
    expect(byCheck.get("github")?.ok).toBe(false);
    expect(byCheck.get("github")?.detail).toContain("HTTP 403");
    expect(byCheck.get("sonar")?.ok).toBe(false);
    expect(byCheck.get("sonar")?.detail).toContain("components/show");
    expect(byCheck.get("sonar")?.detail).toContain("not found");
    expect(byCheck.get("tirion")?.ok).toBe(false);
    for (const result of summary.results) {
      expect(result.detail).not.toContain(githubToken);
      expect(result.detail).not.toContain(sonarToken);
    }
  });

  it("checks the tirion config set denies the crew folder when configured", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    moment.config.tirion.configSet = "night-shift-coder";
    writeFileSync(moment.configPath, JSON.stringify(moment.config, null, 2));
    const shiftConfigPath = writeShiftConfig(root, 8, [moment]);
    const { fetch } = passingFetch();
    const { path: tirionBin, logFile } = createFenceTirionScript(root, "deny", 0);

    const summary = await checkShift({
      shiftConfigPath,
      fetch,
      githubToken: "ghp_test_token_1234567890",
      sonarToken: "squ_test_token_1234567890",
      nodeVersion: "22.18.0",
      tirionBin
    });

    expect(summary.ok).toBe(true);
    const fence = summary.results.find((result) => result.check === "config-set");
    expect(fence?.ok).toBe(true);
    expect(fence?.detail).toContain("night-shift-coder");
    const log = readFileSync(logFile, "utf8");
    expect(log).toContain(
      `--config-set night-shift-coder permissions check read --target ${join(process.cwd(), "README.md")}`
    );
  });

  it("fails the config set check when the decision is allow", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    moment.config.tirion.configSet = "night-shift-coder";
    writeFileSync(moment.configPath, JSON.stringify(moment.config, null, 2));
    const shiftConfigPath = writeShiftConfig(root, 8, [moment]);
    const { fetch } = passingFetch();
    const { path: tirionBin } = createFenceTirionScript(root, "allow", 0);

    const summary = await checkShift({
      shiftConfigPath,
      fetch,
      githubToken: "ghp_test_token_1234567890",
      sonarToken: "squ_test_token_1234567890",
      nodeVersion: "22.18.0",
      tirionBin
    });

    expect(summary.ok).toBe(false);
    const fence = summary.results.find((result) => result.check === "config-set");
    expect(fence?.ok).toBe(false);
    expect(fence?.detail).toContain("night-shift-coder");
    expect(fence?.detail).toContain("does not deny");
  });

  it("reads the permission decision from lines without a regular expression", async () => {
    const cases: { output: string; denies: boolean }[] = [
      { output: "decision   deny\n", denies: true },
      { output: "decision   allow\n", denies: false },
      { output: "decision   deny   extra\n", denies: false },
      { output: "decision   deny\r\n", denies: true }
    ];
    for (const { output, denies } of cases) {
      const root = tempDir();
      const moment = createTarget(root, "moment");
      moment.config.tirion.configSet = "night-shift-coder";
      writeFileSync(moment.configPath, JSON.stringify(moment.config, null, 2));
      const shiftConfigPath = writeShiftConfig(root, 8, [moment]);
      const { fetch } = passingFetch();
      const outputFile = join(root, "tirion-output.txt");
      writeFileSync(outputFile, output);
      const tirionBin = join(root, "tirion-fence.sh");
      writeFileSync(
        tirionBin,
        `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo "tirion 1.0"\n  exit 0\nfi\ncat "${outputFile}"\n`
      );
      chmodSync(tirionBin, 0o755);

      const summary = await checkShift({
        shiftConfigPath,
        fetch,
        githubToken: "ghp_test_token_1234567890",
        sonarToken: "squ_test_token_1234567890",
        nodeVersion: "22.18.0",
        tirionBin
      });

      const fence = summary.results.find((result) => result.check === "config-set");
      expect(fence?.ok).toBe(denies);
    }
  });

  it("fails the config set check on a non-zero exit even when the decision says deny", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    moment.config.tirion.configSet = "night-shift-coder";
    writeFileSync(moment.configPath, JSON.stringify(moment.config, null, 2));
    const shiftConfigPath = writeShiftConfig(root, 8, [moment]);
    const { fetch } = passingFetch();
    const { path: tirionBin } = createFenceTirionScript(root, "deny", 1);

    const summary = await checkShift({
      shiftConfigPath,
      fetch,
      githubToken: "ghp_test_token_1234567890",
      sonarToken: "squ_test_token_1234567890",
      nodeVersion: "22.18.0",
      tirionBin
    });

    expect(summary.ok).toBe(false);
    const fence = summary.results.find((result) => result.check === "config-set");
    expect(fence?.ok).toBe(false);
    expect(fence?.detail).toContain("night-shift-coder");
    expect(fence?.detail).toContain("missing or does not deny");
  });

  it("reports which Sonar check failed when authentication/validate rejects the token", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    const shiftConfigPath = writeShiftConfig(root, 8, [moment]);
    const tirionBin = createTirionScript(root);
    const { fetch, calls } = fakeFetch((url) => {
      if (url.includes("/repos/")) return jsonResponse({ permissions: { push: true } });
      if (url.includes("/api/authentication/validate")) return jsonResponse({ valid: false });
      throw new Error(`Unexpected URL ${url}`);
    });

    const summary = await checkShift({
      shiftConfigPath,
      fetch,
      githubToken: "ghp_test_token_1234567890",
      sonarToken: "squ_test_token_1234567890",
      nodeVersion: "22.18.0",
      tirionBin
    });

    const sonar = summary.results.find((result) => result.check === "sonar");
    expect(sonar?.ok).toBe(false);
    expect(sonar?.detail).toContain("authentication/validate");
    expect(sonar?.detail).toContain("not valid");
    expect(calls.some((call) => call.url.includes("/api/components/show"))).toBe(false);
    expect(calls.some((call) => call.url.includes("/api/projects/search"))).toBe(false);
  });

  it("reports which Sonar check failed when components/show does not return the project", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    const shiftConfigPath = writeShiftConfig(root, 8, [moment]);
    const tirionBin = createTirionScript(root);
    const { fetch, calls } = fakeFetch((url) => {
      if (url.includes("/repos/")) return jsonResponse({ permissions: { push: true } });
      if (url.includes("/api/authentication/validate")) return jsonResponse({ valid: true });
      if (url.includes("/api/components/show")) return jsonResponse({ component: { key: "other_project" } });
      throw new Error(`Unexpected URL ${url}`);
    });

    const summary = await checkShift({
      shiftConfigPath,
      fetch,
      githubToken: "ghp_test_token_1234567890",
      sonarToken: "squ_test_token_1234567890",
      nodeVersion: "22.18.0",
      tirionBin
    });

    const sonar = summary.results.find((result) => result.check === "sonar");
    expect(sonar?.ok).toBe(false);
    expect(sonar?.detail).toContain("components/show");
    expect(sonar?.detail).toContain("not found");
    const componentCall = calls.find((call) => call.url.includes("/api/components/show"));
    expect(componentCall?.url).toContain("component=rajj28_moment");
    expect(calls.some((call) => call.url.includes("/api/projects/search"))).toBe(false);
  });

  it("reports which Sonar check failed on HTTP errors", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    const shiftConfigPath = writeShiftConfig(root, 8, [moment]);
    const tirionBin = createTirionScript(root);
    const { fetch } = fakeFetch((url) => {
      if (url.includes("/repos/")) return jsonResponse({ permissions: { push: true } });
      if (url.includes("/api/authentication/validate")) return jsonResponse({}, 400);
      throw new Error(`Unexpected URL ${url}`);
    });

    const summary = await checkShift({
      shiftConfigPath,
      fetch,
      githubToken: "ghp_test_token_1234567890",
      sonarToken: "squ_test_token_1234567890",
      nodeVersion: "22.18.0",
      tirionBin
    });

    const sonar = summary.results.find((result) => result.check === "sonar");
    expect(sonar?.ok).toBe(false);
    expect(sonar?.detail).toContain("authentication/validate");
    expect(sonar?.detail).toContain("HTTP 400");
  });

  it("reports a missing clone and missing tokens", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    moment.config.paths.targetDir = join(root, "missing-clone");
    writeFileSync(moment.configPath, JSON.stringify(moment.config, null, 2));
    const shiftConfigPath = writeShiftConfig(root, 8, [moment]);
    const tirionBin = createTirionScript(root);
    const { fetch } = passingFetch();

    const missingClone = await checkShift({
      shiftConfigPath,
      fetch,
      githubToken: "ghp_test_token_1234567890",
      sonarToken: "squ_test_token_1234567890",
      nodeVersion: "22.18.0",
      tirionBin
    });
    expect(missingClone.ok).toBe(false);
    const clone = missingClone.results.find((result) => result.check === "clone");
    expect(clone?.ok).toBe(false);
    expect(clone?.detail).toContain("clone not found");
    expect(missingClone.results.find((result) => result.check === "clean")?.detail).toContain(
      "clone not found"
    );
    expect(missingClone.results.find((result) => result.check === "node")?.detail).toContain(
      "package.json not found"
    );
    expect(missingClone.results.find((result) => result.check === "node_modules")?.ok).toBe(false);

    const noTokens = await checkShift({
      shiftConfigPath,
      fetch: fakeFetch(() => {
        throw new Error("fetch should not be called without tokens");
      }).fetch,
      nodeVersion: "22.18.0",
      tirionBin
    });
    expect(noTokens.results.find((result) => result.check === "github")?.detail).toContain(
      "missing GitHub token"
    );
    expect(noTokens.results.find((result) => result.check === "sonar")?.detail).toContain(
      "missing Sonar token"
    );
  });

  it("checks engines and devEngines ranges and invalid package.json files", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    const shiftConfigPath = writeShiftConfig(root, 8, [moment]);
    const tirionBin = createTirionScript(root);
    const { fetch } = passingFetch();
    const packagePath = join(moment.repoDir, "package.json");

    async function nodeResult(pkg: unknown, nodeVersion: string) {
      writeFileSync(packagePath, JSON.stringify(pkg));
      const summary = await checkShift({
        shiftConfigPath,
        fetch,
        githubToken: "ghp_test_token_1234567890",
        sonarToken: "squ_test_token_1234567890",
        nodeVersion,
        tirionBin
      });
      return summary.results.find((result) => result.check === "node");
    }

    const cases: [unknown, string, boolean][] = [
      [{ engines: { node: ">=22.18" } }, "22.18.0", true],
      [{ engines: { node: ">=22.18" } }, "22.17.0", false],
      [{ engines: { node: "22.x" } }, "22.18.0", true],
      [{ engines: { node: "22.x" } }, "23.0.0", false],
      [{ engines: { node: ">=22.18 <23" } }, "22.18.0", true],
      [{ engines: { node: ">=22.18 <23" } }, "23.0.0", false],
      [{ engines: { node: "^22.18.0" } }, "22.18.0", true],
      [{ engines: { node: "^22.18.0" } }, "23.0.0", false],
      [{ engines: { node: "~22.18.0" } }, "22.18.5", true],
      [{ engines: { node: "~22.18.0" } }, "22.19.0", false],
      [{ engines: { node: ">=22.18.0 <23 || >=24" } }, "24.0.0", true],
      [{ engines: { node: ">=22.18.0 <23 || >=24" } }, "23.0.0", false],
      [{ engines: { node: "22.18.0" } }, "22.18.0", true],
      [{ engines: { node: "22.18.0" } }, "22.18.1", false],
      [{ engines: { node: ">=22.18.0" } }, "22.18.0", true],
      [{ engines: { node: ">22.18.0" } }, "22.18.1", true],
      [{ engines: { node: "<=22.18.0" } }, "22.18.0", true],
      [{ engines: { node: "<22.18.0" } }, "22.17.0", true],
      [{ engines: { node: "=22.18.0" } }, "22.18.0", true],
      [{ engines: { node: "*" } }, "22.18.0", true],
      [{ engines: { node: "x" } }, "22.18.0", true],
      [{ engines: { node: "^0.2.3" } }, "0.2.5", true],
      [{ engines: { node: "^0.2.3" } }, "0.3.0", false],
      [{ engines: { node: "^0.0.3" } }, "0.0.3", true],
      [{ engines: { node: "^0.0.3" } }, "0.0.4", false],
      [{ engines: { node: "~22" } }, "22.5.0", true],
      [{ engines: { node: "~22" } }, "23.0.0", false],
      [{ engines: { node: ">=22" } }, "22.0.0", true],
      [{ engines: { node: ">22" } }, "23.0.0", true],
      [{ engines: { node: "<22" } }, "21.0.0", true],
      [{ engines: { node: "<=22" } }, "22.9.0", true],
      [{ engines: { node: "^22" } }, "22.9.0", true],
      [{ engines: { node: "22" } }, "22.9.0", true],
      [{ engines: { node: "22.18" } }, "22.18.9", true],
      [{ engines: { node: "22.18" } }, "22.19.0", false],
      [{ engines: { node: "22.18.x" } }, "22.18.9", true],
      [{ engines: { node: "22.18.x" } }, "22.19.0", false],
      [{ engines: { node: ">= 18" } }, "24.24.0", true],
      [{ engines: { node: ">= 18" } }, "16.0.0", false],
      [{ engines: { node: ">= 18 < 24" } }, "24.24.0", false],
      [{ engines: { node: "^ 24.1.0" } }, "24.24.0", true],
      [
        { engines: { node: ">=22.18.0" }, devEngines: { runtime: { name: "node", version: ">=22.18.0" } } },
        "22.18.0",
        true
      ],
      [
        { engines: { node: ">=22.18.0" }, devEngines: { runtime: { name: "npm", version: ">=99" } } },
        "22.18.0",
        true
      ],
      [
        { engines: { node: ">=22.18.0" }, devEngines: { runtime: [{ name: "node", version: ">=99" }] } },
        "22.18.0",
        false
      ],
      [
        { engines: { node: ">=22.18.0" }, devEngines: [{ name: "node", version: ">=99" }] },
        "22.18.0",
        false
      ],
      [{ name: "x" }, "22.18.0", true]
    ];
    for (const [pkg, nodeVersion, expected] of cases) {
      const result = await nodeResult(pkg, nodeVersion);
      expect(result?.ok, `${JSON.stringify(pkg)} with node ${nodeVersion}`).toBe(expected);
    }

    rmSync(packagePath, { force: true });
    const missing = await checkShift({
      shiftConfigPath,
      fetch,
      githubToken: "ghp_test_token_1234567890",
      sonarToken: "squ_test_token_1234567890",
      nodeVersion: "22.18.0",
      tirionBin
    });
    expect(missing.results.find((result) => result.check === "node")?.detail).toContain(
      "package.json not found"
    );

    writeFileSync(packagePath, "{ bad");
    const invalid = await checkShift({
      shiftConfigPath,
      fetch,
      githubToken: "ghp_test_token_1234567890",
      sonarToken: "squ_test_token_1234567890",
      nodeVersion: "22.18.0",
      tirionBin
    });
    expect(invalid.results.find((result) => result.check === "node")?.detail).toContain(
      "not valid JSON"
    );

    writeFileSync(packagePath, "[]");
    const notObject = await checkShift({
      shiftConfigPath,
      fetch,
      githubToken: "ghp_test_token_1234567890",
      sonarToken: "squ_test_token_1234567890",
      nodeVersion: "22.18.0",
      tirionBin
    });
    expect(notObject.results.find((result) => result.check === "node")?.detail).toContain(
      "not an object"
    );
  });

  it("redacts SARVAM_KEY_FILE from check output", async () => {
    const root = tempDir();
    const moment = createTarget(root, "moment");
    const shiftConfigPath = writeShiftConfig(root, 8, [moment]);
    const secret = "sarvam-secret-value-123";
    const secretPath = join(root, "sarvam-key");
    writeFileSync(secretPath, `${secret}\n`);
    setEnv("SARVAM_KEY_FILE", secretPath);
    const tirionPath = join(root, "tirion-fail.sh");
    writeFileSync(tirionPath, `#!/bin/sh\necho "failed with ${secret}" >&2\nexit 1\n`);
    chmodSync(tirionPath, 0o755);
    const { fetch } = passingFetch();

    const summary = await checkShift({
      shiftConfigPath,
      fetch,
      githubToken: "ghp_test_token_1234567890",
      sonarToken: "squ_test_token_1234567890",
      nodeVersion: "22.18.0",
      tirionBin: tirionPath
    });

    const tirion = summary.results.find((result) => result.check === "tirion");
    expect(tirion?.ok).toBe(false);
    expect(tirion?.detail).toContain("[redacted]");
    expect(tirion?.detail).not.toContain(secret);
  });
});

describe("satisfiesComparator", () => {
  const version = { major: 22, minor: 18, patch: 0 };

  it("handles normal and edge comparator inputs", () => {
    expect(satisfiesComparator(version, ">=22.18")).toBe(true);
    expect(satisfiesComparator(version, ">=22.18.0")).toBe(true);
    expect(satisfiesComparator(version, ">=22.19.0")).toBe(false);
    expect(satisfiesComparator(version, ">=")).toBe(true);
    expect(satisfiesComparator(version, ">= \n 22.18.0")).toBe(true);
    expect(satisfiesComparator(version, "22.18.0\nx")).toBe(false);
  });

  it("handles a 50,000-character hostile input quickly", () => {
    const hostile = `>=${' '.repeat(50_000)}x\ny`;
    const started = performance.now();
    expect(satisfiesComparator(version, hostile)).toBe(false);
    expect(performance.now() - started).toBeLessThan(200);
  });
});
