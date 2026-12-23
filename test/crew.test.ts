import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { functionModel } from "@future-agi/omega-core/testing";
import { createCrew, createCrewTeam, CREW_AGENT_IDS } from "../src/crew.ts";
import { createOmegaReviewer } from "../src/reviewer.ts";
import { itemBranch, nightTag } from "../src/night-tag.ts";
import { RefusedError } from "../src/worktree.ts";
import { createLessons } from "../src/lessons.ts";
import { openLedger } from "../src/ledger.ts";
import { issuesToItems, openQueue, REPORTED_BUG_RULE, type DurableQueue } from "../src/queue.ts";
import { writeMorningReport } from "../src/report.ts";
import type {
  CheckRun,
  CoderPort,
  CoderRequest,
  CoderResult,
  CommandResult,
  CommitResult,
  Config,
  CreatePullRequestInput,
  CrewDeps,
  FallbackAvailability,
  FallbackConfig,
  FallbackPort,
  ForgePort,
  InvestigationBrief,
  InvestigatorPort,
  InvestigatorRequest,
  InvestigatorResult,
  Item,
  Ledger,
  LessonsPort,
  MergeResult,
  ModelProbeResult,
  ModelRole,
  PullRequest,
  PullRequestFindings,
  PushResult,
  RepoInfo,
  ReviewRequest,
  ReviewResult,
  ReviewerPort,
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

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-crew-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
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

function validDiff(file: string, value = 2): string {
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    "@@ -1,1 +1,1 @@",
    "-const value = 1;",
    `+const value = ${value};`
  ].join("\n") + "\n";
}

function badDiff(): string {
  return [
    "diff --git a/other.js b/other.js",
    "--- a/other.js",
    "+++ b/other.js",
    "@@ -1,1 +1,1 @@",
    "-const value = 1;",
    "+const value = 2;"
  ].join("\n") + "\n";
}

interface Shared {
  headSha: string;
}

class FakeSonar implements SonarPort {
  issues: SonarIssue[];
  listCalls = 0;
  getIssueCalls: string[] = [];
  onList?: () => void;
  getIssueError?: (key: string) => unknown;
  countIssues?: (options?: { allRules?: boolean }) => Promise<number>;
  pullRequestFindingsCalls: number[] = [];
  pullRequestFindingsResult?: PullRequestFindings;
  pullRequestFindingsError?: unknown;
  pullRequestFindingsFor?: (prNumber: number) => PullRequestFindings | undefined;

  constructor(issues: SonarIssue[]) {
    this.issues = issues;
  }

  async listIssues(): Promise<SonarIssue[]> {
    this.listCalls += 1;
    this.onList?.();
    return this.issues.map((issue) => ({ ...issue }));
  }

  async getIssue(key: string): Promise<SonarIssue> {
    this.getIssueCalls.push(key);
    const error = this.getIssueError?.(key);
    if (error !== undefined) throw error;
    const issue = this.issues.find((entry) => entry.key === key);
    if (issue === undefined) throw new Error(`Sonar issue not found: ${key}`);
    return { ...issue };
  }

  async pullRequestFindings(prNumber: number): Promise<PullRequestFindings> {
    this.pullRequestFindingsCalls.push(prNumber);
    if (this.pullRequestFindingsError !== undefined) throw this.pullRequestFindingsError;
    const custom = this.pullRequestFindingsFor?.(prNumber);
    if (custom !== undefined) return custom;
    return this.pullRequestFindingsResult ?? { issues: [], conditions: [] };
  }
}

class FakeForge implements ForgePort {
  repo: RepoInfo = {
    owner: "rajj28",
    name: "express",
    fork: true,
    parent: { owner: "expressjs", name: "express" },
    defaultBranch: "master"
  };
  prs: PullRequest[] = [];
  createCalls: CreatePullRequestInput[] = [];
  mergeCalls: { number: number; sha: string }[] = [];
  listCheckRunsCalls: string[] = [];
  getPullRequestCalls = 0;
  createHeadSha?: string;
  headShaForGet?: (pr: PullRequest, call: number) => string | undefined;
  checkStatus: CheckRun["status"] = "completed";
  checkConclusion: string | null = "success";
  checkRunsFor?: (sha: string) => CheckRun[];
  onMerge?: () => void;
  shared: Shared;

  constructor(shared: Shared) {
    this.shared = shared;
  }

  async getRepo(): Promise<RepoInfo> {
    return { ...this.repo };
  }

  async findPullRequest(branch: string): Promise<PullRequest | null> {
    const pr = this.prs.find((entry) => entry.branch === branch);
    return pr === undefined ? null : { ...pr };
  }

  async createPullRequest(input: CreatePullRequestInput): Promise<PullRequest> {
    this.createCalls.push(input);
    const existing = this.prs.find((entry) => entry.branch === input.branch);
    if (existing !== undefined) return { ...existing };
    const number = this.prs.length + 1;
    const pr: PullRequest = {
      number,
      url: `https://github.com/rajj28/express/pull/${number}`,
      branch: input.branch,
      baseBranch: input.base,
      headSha: this.createHeadSha ?? this.shared.headSha,
      state: "open",
      merged: false
    };
    this.prs.push(pr);
    return { ...pr };
  }

  async getPullRequest(number: number): Promise<PullRequest> {
    this.getPullRequestCalls += 1;
    const pr = this.prs.find((entry) => entry.number === number);
    if (pr === undefined) throw new Error(`Pull request not found: ${number}`);
    const nextSha = this.headShaForGet?.(pr, this.getPullRequestCalls);
    if (nextSha !== undefined) pr.headSha = nextSha;
    return { ...pr };
  }

  async listCheckRuns(sha: string): Promise<CheckRun[]> {
    this.listCheckRunsCalls.push(sha);
    if (this.checkRunsFor !== undefined) return this.checkRunsFor(sha);
    return [
      {
        id: 1,
        name: "SonarQube Cloud",
        status: this.checkStatus,
        conclusion: this.checkConclusion,
        headSha: sha,
        appSlug: "sonarqubecloud"
      }
    ];
  }

  async mergePullRequest(number: number, sha: string): Promise<MergeResult> {
    this.mergeCalls.push({ number, sha });
    const pr = this.prs.find((entry) => entry.number === number);
    if (pr === undefined) return { merged: false, message: "pull request not found" };
    if (pr.merged) return { merged: true, sha: pr.headSha, message: "already merged" };
    if (pr.headSha !== sha) return { merged: false, message: "head sha mismatch" };
    pr.merged = true;
    pr.state = "closed";
    this.onMerge?.();
    return { merged: true, sha };
  }
}

class FakeWorkspace implements WorkspacePort {
  repo: string;
  shared: Shared;
  diffText: (item: Item) => string = (item) =>
    validDiff(item.file, Math.max(1, item.attempts) + 1);
  runResult: CommandResult = { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
  prepareCalls: string[] = [];
  diffCalls: string[] = [];
  runCalls: { itemId: string; command: string }[] = [];
  runEnvs: { itemId: string; command: string; env?: Record<string, string> }[] = [];
  onRun?: (item: Item, command: string, env?: Record<string, string>) => void;
  commitCalls: string[] = [];
  commitMessages: { itemId: string; message: string }[] = [];
  pushCalls: string[] = [];
  cleanupCalls: string[] = [];
  proofExists: (item: Item, path: string) => boolean = () => false;
  proofRunResult: (item: Item, command: string) => CommandResult = () => ({
    exitCode: 1,
    stdout: "AssertionError: expected 1 to equal 2\n1 failing",
    stderr: "",
    timedOut: false
  });
  prepareProofCalls: string[] = [];
  copyProofCalls: { itemId: string; path: string }[] = [];
  runProofCalls: { itemId: string; command: string }[] = [];
  proofTimeouts: number[] = [];
  cleanupProofCalls: string[] = [];
  callOrder: string[] = [];

  constructor(repo: string, shared: Shared) {
    this.repo = repo;
    this.shared = shared;
  }

  async prepare(item: Item): Promise<Workspace> {
    this.prepareCalls.push(item.id);
    return {
      itemId: item.id,
      branch: `night-shift/${item.id}`,
      path: join(this.repo, ".worktrees", item.id),
      baseBranch: "master"
    };
  }

  async diff(item: Item): Promise<string> {
    this.diffCalls.push(item.id);
    return this.diffText(item);
  }

  async run(
    item: Item,
    command: string,
    _timeoutMs?: number,
    env?: Record<string, string>
  ): Promise<CommandResult> {
    this.runCalls.push({ itemId: item.id, command });
    this.runEnvs.push({ itemId: item.id, command, ...(env !== undefined ? { env } : {}) });
    this.onRun?.(item, command, env);
    this.callOrder.push(`run:${command}`);
    return { ...this.runResult };
  }

  async commit(item: Item, message = ""): Promise<CommitResult> {
    this.commitCalls.push(item.id);
    this.commitMessages.push({ itemId: item.id, message });
    return { sha: `sha-${item.id}`, committed: true };
  }

  async push(item: Item): Promise<PushResult> {
    this.pushCalls.push(item.id);
    const sha = `sha-${item.id}`;
    this.shared.headSha = sha;
    return { branch: `night-shift/${item.id}`, sha, pushed: true };
  }

  async cleanup(item: Item): Promise<void> {
    this.cleanupCalls.push(item.id);
  }

  async prepareProof(item: Item): Promise<Workspace> {
    this.prepareProofCalls.push(item.id);
    this.callOrder.push("prepareProof");
    return {
      itemId: `${item.id}-proof`,
      branch: `proof/${item.id}`,
      path: join(this.repo, ".worktrees", `${item.id}-proof`),
      baseBranch: "master"
    };
  }

  async copyProofFile(item: Item, relativePath: string): Promise<void> {
    this.copyProofCalls.push({ itemId: item.id, path: relativePath });
    this.callOrder.push("copyProofFile");
  }

  async runProof(item: Item, command: string, timeoutMs?: number): Promise<CommandResult> {
    this.runProofCalls.push({ itemId: item.id, command });
    if (timeoutMs !== undefined) this.proofTimeouts.push(timeoutMs);
    this.callOrder.push(`runProof:${command}`);
    return { ...this.proofRunResult(item, command) };
  }

  async cleanupProof(item: Item): Promise<void> {
    this.cleanupProofCalls.push(item.id);
    this.callOrder.push("cleanupProof");
  }

  async proofFileExists(item: Item, relativePath: string): Promise<boolean> {
    return this.proofExists(item, relativePath);
  }
}

class FakeScan implements ScanPort {
  resolveCalls: string[] = [];
  prCalls: ScanPullRequestInput[] = [];
  branchCalls: ScanBranchInput[] = [];
  baseSha = "base-sha";
  prResult: ScanResult = { ok: true, sha: "", seconds: 1, result: "success" };
  branchResult: ScanResult = { ok: true, sha: "", seconds: 1, result: "success" };
  prResultFor?: (input: ScanPullRequestInput) => ScanResult | undefined;
  branchResultFor?: (input: ScanBranchInput) => ScanResult | undefined;
  resolveError?: unknown;
  onPrScan?: (input: ScanPullRequestInput) => void;
  onBranchScan?: (input: ScanBranchInput) => void;

  async resolveBaseSha(base: string): Promise<string> {
    this.resolveCalls.push(base);
    if (this.resolveError !== undefined) throw this.resolveError;
    return this.baseSha;
  }

  async scanPullRequest(input: ScanPullRequestInput): Promise<ScanResult> {
    this.prCalls.push(input);
    this.onPrScan?.(input);
    const custom = this.prResultFor?.(input);
    return { ...(custom ?? this.prResult), sha: input.sha };
  }

  async scanBranch(input: ScanBranchInput): Promise<ScanResult> {
    this.branchCalls.push(input);
    this.onBranchScan?.(input);
    const custom = this.branchResultFor?.(input);
    return { ...(custom ?? this.branchResult), sha: input.sha };
  }
}

class FakeTriage implements TriagePort {
  reports = [{ number: 9999, title: "ready report", body: "body" }];
  listError?: unknown;
  batchResult: TriageBatchResult = {
    ok: true,
    answers: [
      { number: 9999, kind: "ready", file: "src/lib/a.js", severity: "wrong result", why: "Wrong." }
    ],
    modelCalls: 1,
    toolCalls: 0,
    durationMs: 1,
    usage: { inputTokens: 100, cachedInputTokens: 10, outputTokens: 20, costInr: 0.01 }
  };
  batchCalls: TriageBatchRequest[] = [];
  hang = false;

  async listReports() {
    if (this.listError !== undefined) throw this.listError;
    return this.reports.map((report) => ({ ...report }));
  }

  async triageBatch(request: TriageBatchRequest): Promise<TriageBatchResult> {
    this.batchCalls.push(request);
    if (this.hang) return new Promise<TriageBatchResult>(() => undefined);
    return { ...this.batchResult };
  }
}

class FakeFallback implements FallbackPort {
  availableResult: FallbackAvailability = { available: true };
  probeMainResult: ModelProbeResult = { ok: true };
  availableCalls: FallbackConfig[] = [];
  probeMainCalls: ModelRole[] = [];

  async available(backup: FallbackConfig): Promise<FallbackAvailability> {
    this.availableCalls.push(backup);
    return { ...this.availableResult };
  }

  async probeMain(role: ModelRole): Promise<ModelProbeResult> {
    this.probeMainCalls.push(role);
    return { ...this.probeMainResult };
  }
}

class FakeCoder implements CoderPort {
  calls: CoderRequest[] = [];
  result: CoderResult = {
    ok: true,
    summary: "fixed",
    changedFiles: [],
    usage: { inputTokens: 10, cachedInputTokens: 1, outputTokens: 2, costInr: 0.01 }
  };
  onFix?: (request: CoderRequest) => void;
  resultFor?: (request: CoderRequest) => CoderResult | undefined;

  async fix(request: CoderRequest): Promise<CoderResult> {
    this.calls.push(request);
    this.onFix?.(request);
    const custom = this.resultFor?.(request);
    if (custom !== undefined) return custom;
    return {
      ...this.result,
      changedFiles:
        this.result.changedFiles.length > 0 ? this.result.changedFiles : [request.item.file]
    };
  }
}

const DEFAULT_BRIEF: InvestigationBrief = {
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
    brief: { ...DEFAULT_BRIEF },
    modelCalls: 2,
    toolCalls: 1,
    durationMs: 5,
    usage: { inputTokens: 100, cachedInputTokens: 10, outputTokens: 20, costInr: 0.01 }
  };
  onInvestigate?: (request: InvestigatorRequest) => void;
  resultFor?: (request: InvestigatorRequest) => InvestigatorResult | undefined;
  error?: unknown;

  async investigate(request: InvestigatorRequest): Promise<InvestigatorResult> {
    this.calls.push(request);
    this.onInvestigate?.(request);
    if (this.error !== undefined) throw this.error;
    const custom = this.resultFor?.(request);
    if (custom !== undefined) return custom;
    return { ...this.result };
  }
}

class FakeReviewer implements ReviewerPort {
  calls: ReviewRequest[] = [];
  result: ReviewResult = {
    ok: true,
    verdict: "approve",
    reason: "The fix is complete.",
    findings: [],
    modelCalls: 2,
    toolCalls: 1,
    durationMs: 5,
    usage: { inputTokens: 100, cachedInputTokens: 10, outputTokens: 20, costInr: 0.01 }
  };
  onReview?: (request: ReviewRequest) => void;
  resultFor?: (request: ReviewRequest) => ReviewResult | undefined;
  error?: unknown;

  async review(request: ReviewRequest): Promise<ReviewResult> {
    this.calls.push(request);
    this.onReview?.(request);
    if (this.error !== undefined) throw this.error;
    const custom = this.resultFor?.(request);
    if (custom !== undefined) return custom;
    return { ...this.result };
  }
}

interface Harness {
  root: string;
  repo: string;
  config: Config;
  ledger: Ledger;
  queue: DurableQueue;
  sonar: FakeSonar;
  forge: FakeForge;
  workspace: FakeWorkspace;
  coder: FakeCoder;
  investigator: FakeInvestigator;
  reviewer: FakeReviewer;
  scan: FakeScan;
  deps: CrewDeps;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  shared: Shared;
  runId: string;
  runDir: string;
}

function testConfig(root: string, overrides: Partial<Config> = {}): Config {
  return {
    target: { owner: "rajj28", repo: "express", branch: "master", upstream: "expressjs/express" },
    github: { apiUrl: "https://api.github.com" },
    sonar: {
      hostUrl: "https://sonarcloud.io",
      organization: "rajj28",
      projectKey: "rajj28_express",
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
    paths: {
      stateDir: join(root, "state"),
      runsDir: join(root, "runs"),
      worktreesDir: ".worktrees",
      targetDir: join(root, "repo")
    },
    ...overrides
  };
}

function setupHarness(
  options: {
    issues?: SonarIssue[];
    retries?: number;
    nightHours?: number;
    maxItems?: number;
    investigator?: boolean;
    reviewer?: boolean;
  } = {}
): Harness {
  const root = tempDir();
  const repo = join(root, "repo");
  mkdirSync(join(repo, "src", "lib"), { recursive: true });
  writeFileSync(join(repo, "src", "lib", "a.js"), "const value = 1;\n");
  writeFileSync(join(repo, "src", "lib", "b.js"), "const value = 1;\n");
  git(repo, ["init", "-q", "-b", "master"]);
  git(repo, ["config", "user.name", "Test"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "initial"]);
  git(repo, ["remote", "add", "origin", "https://github.com/rajj28/express.git"]);
  const config = testConfig(root, {
    limits: {
      retries: options.retries ?? 2,
      maxChangedLines: 200,
      itemTimeoutMs: 5000,
      nightHours: options.nightHours ?? 1
    }
  });
  const runId = "run-1";
  const runDir = join(root, "runs", runId);
  const ledger = openLedger(runDir);
  const queue = openQueue(join(root, "state"));
  const shared: Shared = { headSha: "" };
  const sonar = new FakeSonar(options.issues ?? defaultIssues());
  const forge = new FakeForge(shared);
  const workspace = new FakeWorkspace(repo, shared);
  const coder = new FakeCoder();
  const investigator = new FakeInvestigator();
  const reviewer = new FakeReviewer();
  const scan = new FakeScan();
  let current = new Date("2026-01-01T00:00:00.000Z");
  const now = (): Date => new Date(current);
  const sleep = async (ms: number): Promise<void> => {
    current = new Date(current.getTime() + ms);
  };
  const deps: CrewDeps = { config, ledger, queue, sonar, forge, workspace, coder, scan, now };
  if (options.investigator === true) deps.investigator = investigator;
  if (options.reviewer === true) deps.reviewer = reviewer;
  return {
    root,
    repo,
    config,
    ledger,
    queue,
    sonar,
    forge,
    workspace,
    coder,
    investigator,
    reviewer,
    scan,
    deps,
    now,
    sleep,
    shared,
    runId,
    runDir
  };
}

function crewOptions(h: Harness, maxItems?: number) {
  return {
    sleep: h.sleep,
    sonarPollMs: 1000,
    gateTimeoutMs: 1000,
    gatePollMs: 10,
    ...(maxItems !== undefined ? { maxItems } : {})
  };
}

describe("createCrewTeam", () => {
  it("defines the six crew agents and their handoffs with defineTeam", () => {
    const team = createCrewTeam();
    const agentNodes = team.nodes.filter((node) => node.kind === "agent");
    expect(agentNodes).toHaveLength(6);
    expect(agentNodes.map((node) => node.id)).toEqual([
      "agent_1_dispatcher",
      "agent_2_investigator",
      "agent_3_coder",
      "agent_4_reviewer",
      "agent_5_gatekeeper",
      "agent_6_night-editor"
    ]);
    expect(CREW_AGENT_IDS).toEqual([
      "dispatcher",
      "investigator",
      "coder",
      "reviewer",
      "gatekeeper",
      "night-editor"
    ]);
    expect(team.edges.length).toBeGreaterThanOrEqual(4);
  });
});

describe("createCrew", () => {
  it("runs a full night, merges both items and logs every step and handoff", async () => {
    const h = setupHarness();
    const crew = createCrew(h.deps, crewOptions(h, 2));
    const result = await crew.run(h.runId);

    expect(result.runId).toBe(h.runId);
    expect(result.merged).toEqual([
      "javascript-s7773-src-lib-a-js",
      "javascript-s6861-src-lib-b-js"
    ]);
    expect(result.needsYou).toEqual([]);
    expect(result.stopped).toBe(true);
    expect(h.queue.list().every((item) => item.status === "merged")).toBe(true);
    expect(h.forge.prs).toHaveLength(2);
    expect(h.forge.mergeCalls).toHaveLength(2);
    for (const call of h.forge.mergeCalls) {
      const pr = h.forge.prs.find((entry) => entry.number === call.number);
      expect(pr?.headSha).toBe(call.sha);
    }
    const events = h.ledger.read();
    expect(events.some((event) => event.kind === "crew.started")).toBe(true);
    expect(events.some((event) => event.kind === "crew.stopped")).toBe(true);
    expect(events.filter((event) => event.kind === "step.finished")).toHaveLength(16);
    expect(events.some((event) => event.kind === "handoff" && event.to === "night-editor")).toBe(
      true
    );
    expect(events.filter((event) => event.kind === "item.merged")).toHaveLength(2);
    expect(readFileSync(join(h.repo, ".git", "info", "exclude"), "utf8")).toContain(".worktrees/");
    expect(existsSync(join(h.runDir, "checkpoints.jsonl"))).toBe(true);
    expect(existsSync(join(h.runDir, "MORNING.md"))).toBe(true);
  });

  it("stops when the night length is over", async () => {
    const h = setupHarness({ nightHours: 0 });
    const crew = createCrew(h.deps, crewOptions(h));
    const result = await crew.run(h.runId);
    expect(result.merged).toEqual([]);
    expect(result.stopped).toBe(false);
    expect(h.coder.calls).toHaveLength(0);
    const events = h.ledger.read();
    expect(events.some((event) => event.kind === "crew.started")).toBe(true);
    expect(events.some((event) => event.kind === "crew.stopped")).toBe(true);
  });

  it("uses nightEnd instead of nightHours", async () => {
    const h = setupHarness({ nightHours: 0 });
    const future = new Date(h.now().getTime() + 3_600_000);
    const crew = createCrew(h.deps, { ...crewOptions(h, 1), nightEnd: future });
    const result = await crew.run(h.runId);
    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.coder.calls).toHaveLength(1);

    const h2 = setupHarness({ nightHours: 1 });
    const past = new Date(h2.now().getTime() - 1);
    const crew2 = createCrew(h2.deps, { ...crewOptions(h2), nightEnd: past });
    const result2 = await crew2.run(h2.runId);
    expect(result2.merged).toEqual([]);
    expect(h2.coder.calls).toHaveLength(0);
  });

  it("finishes normally with a clear reason when the queue is empty and whenEmpty is finish", async () => {
    const h = setupHarness({ issues: [] });
    const crew = createCrew(h.deps, { ...crewOptions(h), whenEmpty: "finish" });
    const result = await crew.run(h.runId);
    expect(result.stopped).toBe(true);
    expect(result.stopReason).toBe("queue empty");
    expect(h.coder.calls).toHaveLength(0);
    const stopped = h.ledger.read().find((event) => event.kind === "crew.stopped");
    expect(stopped?.data).toMatchObject({ reason: "queue empty" });
  });

  it("checks Sonar again at intervals while the queue is empty", async () => {
    const h = setupHarness({ nightHours: 0.001 });
    let calls = 0;
    h.sonar.onList = () => {
      calls += 1;
      if (calls === 1) h.sonar.issues = [];
      else h.sonar.issues = defaultIssues();
    };
    const crew = createCrew(h.deps, crewOptions(h));
    const result = await crew.run(h.runId);
    expect(result.merged).toHaveLength(2);
    expect(h.sonar.listCalls).toBeGreaterThanOrEqual(2);
  });

  it("stops cleanly when a STOP file exists", async () => {
    const h = setupHarness();
    mkdirSync(join(h.root, "state"), { recursive: true });
    writeFileSync(join(h.root, "state", "STOP"), "stop\n");
    const crew = createCrew(h.deps, crewOptions(h));
    const result = await crew.run(h.runId);
    expect(result.stopped).toBe(true);
    expect(result.merged).toEqual([]);
    expect(h.coder.calls).toHaveLength(0);
    const stopped = h.ledger.read().find((event) => event.kind === "crew.stopped");
    expect(stopped?.data).toMatchObject({ reason: "STOP file found" });
  });

  it("stops after the current step on STOP and resumes without repeating finished steps", async () => {
    const h = setupHarness();
    h.coder.onFix = () => {
      mkdirSync(join(h.root, "state"), { recursive: true });
      writeFileSync(join(h.root, "state", "STOP"), "stop\n");
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const first = await crew.run(h.runId);
    expect(first.stopped).toBe(true);
    expect(first.merged).toEqual([]);
    expect(h.coder.calls).toHaveLength(1);
    const item = h.queue.list()[0];
    expect(item?.status).toBe("active");
    expect(item?.attempts).toBe(1);
    const finishedBefore = h.ledger
      .read()
      .filter((event) => event.kind === "step.finished")
      .map((event) => event.step);
    expect(finishedBefore).toContain("investigate");
    expect(finishedBefore).toContain("code");
    expect(finishedBefore).not.toContain("guard");

    rmSync(join(h.root, "state", "STOP"), { force: true });
    const resumed = await crew.resume(h.runId);
    expect(resumed.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.coder.calls).toHaveLength(1);
    const events = h.ledger.read();
    expect(events.some((event) => event.kind === "crew.resumed")).toBe(true);
    const finished = events.filter((event) => event.kind === "step.finished");
    const keys = finished.map((event) => `${event.itemId}:${event.attempt}:${event.step}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("retries code with guard findings and then marks the item needs-you", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 1 });
    h.workspace.diffText = () => badDiff();
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    expect(result.merged).toEqual([]);
    expect(result.needsYou).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.coder.calls).toHaveLength(2);
    expect(h.coder.calls[1]?.findings.join(" ")).toContain("file outside item");
    expect(h.queue.get("javascript-s7773-src-lib-a-js")?.status).toBe("needs-you");
  });

  it("marks an item needs-you when the fix produces no diff", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.workspace.diffText = () => "";
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    expect(result.needsYou).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.coder.calls).toHaveLength(1);
    const item = h.queue.get("javascript-s7773-src-lib-a-js");
    expect(item?.status).toBe("needs-you");
    expect(item?.reason).toBe("no diff produced");
  });

  it("never merges when the gate check is not green", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 0 });
    h.forge.checkConclusion = "failure";
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    expect(result.merged).toEqual([]);
    expect(result.needsYou).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.forge.mergeCalls).toHaveLength(0);
    expect(h.coder.calls).toHaveLength(1);
    expect(h.ledger.read().some((event) => event.kind === "service.waiting")).toBe(false);
  });

  it("treats a timed out gate check as not green", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 0 });
    h.forge.checkStatus = "in_progress";
    h.forge.checkConclusion = null;
    const crew = createCrew(h.deps, {
      ...crewOptions(h, 1),
      gateTimeoutMs: 100,
      gatePollMs: 10
    });
    const result = await crew.run(h.runId);
    expect(result.merged).toEqual([]);
    expect(result.needsYou).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.forge.mergeCalls).toHaveLength(0);
  });

  it("passes SonarQube gate findings to the next coder attempt", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 1 });
    h.forge.checkConclusion = "failure";
    h.sonar.pullRequestFindingsResult = {
      issues: [
        {
          key: "k9",
          rule: "javascript:S1234",
          file: "src/lib/a.js",
          line: 7,
          message: "Fix this",
          status: "OPEN"
        }
      ],
      totalIssues: 1,
      conditions: [
        { metric: "new_coverage", actual: "72.5", threshold: "80", comparator: "LT" }
      ]
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual([]);
    expect(h.coder.calls).toHaveLength(2);
    const findings = h.coder.calls[1]?.findings ?? [];
    expect(findings[0]).toBe("SonarQube check concluded failure");
    expect(findings).toContain("Quality gate: new_coverage is 72.5, must not be below 80");
    expect(findings).toContain("New issue javascript:S1234 at src/lib/a.js:7: Fix this");
    expect(h.sonar.pullRequestFindingsCalls).toEqual([1, 1]);
    const gateEvent = h.ledger
      .read()
      .find((event) => event.kind === "step.finished" && event.step === "gate");
    expect(gateEvent?.data?.error).toBe("SonarQube check concluded failure");
    expect(gateEvent?.data?.findings).toEqual(findings);
  });

  it("caps gate findings and reports how many more new issues there are", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 1 });
    h.forge.checkConclusion = "failure";
    const conditions = Array.from({ length: 7 }, (_, index) => ({
      metric: `metric_${index + 1}`,
      actual: String(index + 1),
      threshold: "10",
      comparator: "GT"
    }));
    const issues = Array.from({ length: 12 }, (_, index) => ({
      key: `k${index + 1}`,
      rule: `javascript:S${index + 1}`,
      file: "src/lib/a.js",
      line: index + 1,
      message: `message ${index + 1}`,
      status: "OPEN"
    }));
    h.sonar.pullRequestFindingsResult = { issues, totalIssues: 25, conditions };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await crew.run(h.runId);

    const findings = h.coder.calls[1]?.findings ?? [];
    expect(findings).toHaveLength(17);
    expect(findings[0]).toBe("SonarQube check concluded failure");
    expect(findings[1]).toBe("Quality gate: metric_1 is 1, must not be above 10");
    expect(findings[5]).toBe("Quality gate: metric_5 is 5, must not be above 10");
    expect(findings[6]).toBe("New issue javascript:S1 at src/lib/a.js:1: message 1");
    expect(findings[15]).toBe("New issue javascript:S10 at src/lib/a.js:10: message 10");
    expect(findings[16]).toBe("and 15 more new issues");
    expect(findings.join("\n")).not.toContain("metric_6");
    expect(findings.join("\n")).not.toContain("javascript:S11");
  });

  it("sanitizes gate issue messages to one line without secrets", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 1 });
    h.forge.checkConclusion = "failure";
    const token = `ghp_${"a".repeat(36)}`;
    h.sonar.pullRequestFindingsResult = {
      issues: [
        {
          key: "k1",
          rule: "javascript:S1",
          file: "src/lib/a.js",
          line: 3,
          message: `first line\nsecond line\twith   spaces ${token}`,
          status: "OPEN"
        }
      ],
      totalIssues: 1,
      conditions: []
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await crew.run(h.runId);

    const findings = h.coder.calls[1]?.findings ?? [];
    expect(findings).toHaveLength(2);
    expect(findings[1]).toBe(
      "New issue javascript:S1 at src/lib/a.js:3: first line second line with spaces [redacted]"
    );
    expect(findings[1]).not.toContain(token);
  });

  it("keeps today's gate findings when the findings call throws", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 1 });
    h.forge.checkConclusion = "failure";
    h.sonar.pullRequestFindingsError = new Error("boom");
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual([]);
    expect(h.coder.calls[1]?.findings).toEqual(["SonarQube check concluded failure"]);
    expect(h.ledger.read().some((event) => event.kind === "service.waiting")).toBe(false);
  });

  it("keeps today's gate findings when the port has no findings method", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 1 });
    h.forge.checkConclusion = "failure";
    (h.sonar as unknown as { pullRequestFindings?: unknown }).pullRequestFindings = undefined;
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await crew.run(h.runId);

    expect(h.coder.calls[1]?.findings).toEqual(["SonarQube check concluded failure"]);
  });

  it("keeps today's gate findings when nothing comes back", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 1 });
    h.forge.checkConclusion = "failure";
    h.sonar.pullRequestFindingsResult = { issues: [], conditions: [] };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await crew.run(h.runId);

    expect(h.coder.calls[1]?.findings).toEqual(["SonarQube check concluded failure"]);
  });

  it("retries gate findings when SonarQube details lag behind the failed check", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 1 });
    h.forge.checkConclusion = "failure";
    let calls = 0;
    h.sonar.pullRequestFindingsFor = () => {
      calls += 1;
      if (calls === 1) return { issues: [], conditions: [] };
      return {
        issues: [
          {
            key: "k9",
            rule: "javascript:S1234",
            file: "src/lib/a.js",
            line: 7,
            message: "Fix this",
            status: "OPEN"
          }
        ],
        conditions: []
      };
    };
    const sleeps: number[] = [];
    const crew = createCrew(h.deps, {
      ...crewOptions(h, 1),
      sleep: async (ms) => {
        sleeps.push(ms);
        await h.sleep(ms);
      }
    });
    await crew.run(h.runId);

    expect(h.sonar.pullRequestFindingsCalls).toEqual([1, 1, 1]);
    expect(h.coder.calls[1]?.findings).toContain("New issue javascript:S1234 at src/lib/a.js:7: Fix this");
    expect(sleeps).toContain(5000);
  });

  it("does not fetch findings on a passing gate, a missing check or a timeout", async () => {
    const passing = setupHarness({ issues: [defaultIssues()[0]!], retries: 0 });
    await createCrew(passing.deps, crewOptions(passing, 1)).run(passing.runId);
    expect(passing.sonar.pullRequestFindingsCalls).toEqual([]);

    const missing = setupHarness({ issues: [defaultIssues()[0]!], retries: 0 });
    missing.forge.checkRunsFor = () => [];
    await createCrew(missing.deps, {
      ...crewOptions(missing, 1),
      gateTimeoutMs: 100,
      gatePollMs: 10
    }).run(missing.runId);
    expect(missing.sonar.pullRequestFindingsCalls).toEqual([]);

    const timeout = setupHarness({ issues: [defaultIssues()[0]!], retries: 0 });
    timeout.forge.checkStatus = "in_progress";
    timeout.forge.checkConclusion = null;
    await createCrew(timeout.deps, {
      ...crewOptions(timeout, 1),
      gateTimeoutMs: 100,
      gatePollMs: 10
    }).run(timeout.runId);
    expect(timeout.sonar.pullRequestFindingsCalls).toEqual([]);
  });

  it("marks an item needs-you when the issue no longer exists", async () => {
    const h = setupHarness({ issues: [] });
    const item = issuesToItems(defaultIssues(), h.config)[0]!;
    h.queue.save({ ...item, status: "active", attempts: 1 });
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    expect(result.needsYou).toEqual([item.id]);
    expect(h.coder.calls).toHaveLength(0);
  });

  it("keeps going when one item fails", async () => {
    const h = setupHarness({ retries: 0 });
    h.workspace.diffText = (item) =>
      item.file === "src/lib/a.js" ? badDiff() : validDiff(item.file);
    const crew = createCrew(h.deps, crewOptions(h, 2));
    const result = await crew.run(h.runId);
    expect(result.needsYou).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(result.merged).toEqual(["javascript-s6861-src-lib-b-js"]);
  });

  it("does not repeat a step that already has step.finished in the ledger", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    const item = issuesToItems(defaultIssues(), h.config)[0]!;
    h.queue.save({ ...item, status: "active", attempts: 1 });
    h.ledger.append({
      ts: "2026-01-01T00:00:00.000Z",
      runId: h.runId,
      agent: "dispatcher",
      kind: "crew.started"
    });
    h.ledger.append({
      ts: "2026-01-01T00:00:01.000Z",
      runId: h.runId,
      itemId: item.id,
      attempt: 1,
      agent: "investigator",
      kind: "step.finished",
      step: "investigate",
      data: { ok: true }
    });
    h.ledger.append({
      ts: "2026-01-01T00:00:02.000Z",
      runId: h.runId,
      itemId: item.id,
      attempt: 1,
      agent: "coder",
      kind: "step.finished",
      step: "code",
      data: { ok: true, summary: "cached", changedFiles: [item.file] }
    });
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    expect(result.merged).toEqual([item.id]);
    expect(h.coder.calls).toHaveLength(0);
    const finished = h.ledger
      .read()
      .filter((event) => event.kind === "step.finished" && event.step === "code");
    expect(finished).toHaveLength(1);
  });

  it("resumes an interrupted run when run is called again", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.ledger.append({
      ts: "2026-01-01T00:00:00.000Z",
      runId: h.runId,
      agent: "dispatcher",
      kind: "crew.started"
    });
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    const events = h.ledger.read();
    expect(events.filter((event) => event.kind === "crew.started")).toHaveLength(1);
    expect(events.filter((event) => event.kind === "crew.resumed")).toHaveLength(1);
  });

  it("stops after maxItems items", async () => {
    const h = setupHarness();
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    expect(result.merged).toHaveLength(1);
    expect(result.stopped).toBe(true);
    const items = h.queue.list();
    expect(items.filter((item) => item.status === "merged")).toHaveLength(1);
    expect(items.filter((item) => item.status === "queued")).toHaveLength(1);
  });

  it("refuses to start when the clone origin is not the configured owner/repo", async () => {
    const h = setupHarness();
    git(h.repo, ["remote", "set-url", "origin", "https://github.com/other/express.git"]);
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await expect(crew.run(h.runId)).rejects.toThrow(/not rajj28\/express/);
    expect(h.coder.calls).toHaveLength(0);
  });

  it("refuses to start when the GitHub repository is not a fork", async () => {
    const h = setupHarness();
    h.forge.repo.fork = false;
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await expect(crew.run(h.runId)).rejects.toThrow(/not a fork/);
    expect(h.coder.calls).toHaveLength(0);
  });

  it("saves a failed-try lesson, recalls it for the next item, and saves what worked after a retry", async () => {
    const issues: SonarIssue[] = [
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
        rule: "javascript:S7773",
        file: "src/lib/b.js",
        line: 2,
        message: "use Number",
        status: "OPEN"
      }
    ];
    const h = setupHarness({ issues });
    let guardCalls = 0;
    h.workspace.diffText = (item) => {
      guardCalls += 1;
      return guardCalls === 1 ? badDiff() : validDiff(item.file);
    };
    const crew = createCrew(h.deps, crewOptions(h, 2));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual([
      "javascript-s7773-src-lib-a-js",
      "javascript-s7773-src-lib-b-js"
    ]);
    expect(h.coder.calls).toHaveLength(3);
    const recalled = h.coder.calls[2]?.lessons ?? [];
    expect(
      recalled.some(
        (lesson) => lesson.includes("javascript:S7773") && lesson.includes("src/lib/a.js")
      )
    ).toBe(true);

    const lessons = createLessons(h.config, {
      filePath: join(h.root, "state", "lessons.json")
    });
    const listed = await lessons.list();
    expect(
      listed.filter(
        (lesson) =>
          lesson.itemId === "javascript-s7773-src-lib-a-js" &&
          lesson.attempt === 1 &&
          lesson.step === "guard"
      )
    ).toHaveLength(1);
    expect(
      listed.filter(
        (lesson) =>
          lesson.itemId === "javascript-s7773-src-lib-a-js" &&
          lesson.attempt === 2 &&
          lesson.step === "merge"
      )
    ).toHaveLength(1);
    const savedEvents = h.ledger.read().filter((event) => event.kind === "lesson.saved");
    expect(savedEvents.length).toBeGreaterThanOrEqual(2);
  });

  it("sets NIGHT_SHIFT_COVERAGE_DIR only for commands.test and records a non-empty lcov report", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    const itemId = "javascript-s7773-src-lib-a-js";
    const coverageDir = join(h.root, "state", "coverage", itemId);
    h.workspace.onRun = (_item, command, env) => {
      if (command === "npm test" && env?.NIGHT_SHIFT_COVERAGE_DIR !== undefined) {
        writeFileSync(join(env.NIGHT_SHIFT_COVERAGE_DIR, "lcov.info"), "SF:src/lib/a.js\nend_of_record\n");
      }
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await crew.run(h.runId);

    const testRun = h.workspace.runEnvs.find((call) => call.command === "npm test");
    const lintRun = h.workspace.runEnvs.find((call) => call.command === "npm run lint");
    expect(testRun?.env).toEqual({ NIGHT_SHIFT_COVERAGE_DIR: coverageDir });
    expect(lintRun?.env).toBeUndefined();
    const testFinished = h.ledger
      .read()
      .find((event) => event.kind === "step.finished" && event.step === "test" && event.data?.ok === true);
    expect(testFinished?.data?.coverageReport).toBe(join(coverageDir, "lcov.info"));
    expect(existsSync(coverageDir)).toBe(false);
  });

  it("passes the coverage report to the pull request scan and marks scan.started coverage", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.sonar.scan = "crew";
    h.forge.checkRunsFor = (sha) =>
      h.scan.prCalls.length > 0
        ? [{ id: 1, name: "SonarQube Cloud", status: "completed", conclusion: "success", headSha: sha, appSlug: "sonarqubecloud" }]
        : [];
    h.workspace.onRun = (_item, command, env) => {
      if (command === "npm test" && env?.NIGHT_SHIFT_COVERAGE_DIR !== undefined) {
        writeFileSync(join(env.NIGHT_SHIFT_COVERAGE_DIR, "lcov.info"), "SF:src/lib/a.js\nend_of_record\n");
      }
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await crew.run(h.runId);

    const itemId = "javascript-s7773-src-lib-a-js";
    expect(h.scan.prCalls[0]?.coverageReport).toBe(
      join(h.root, "state", "coverage", itemId, "lcov.info")
    );
    const started = h.ledger
      .read()
      .find((event) => event.kind === "scan.started" && event.data?.scanKind === "pull-request");
    expect(started?.data?.coverage).toBe(true);
  });

  it("never uses a stale coverage report from an earlier attempt", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 1 });
    h.config.sonar.scan = "crew";
    let testRuns = 0;
    h.workspace.onRun = (_item, command, env) => {
      if (command !== "npm test" || env?.NIGHT_SHIFT_COVERAGE_DIR === undefined) return;
      testRuns += 1;
      if (testRuns === 1) {
        writeFileSync(join(env.NIGHT_SHIFT_COVERAGE_DIR, "lcov.info"), "SF:src/lib/a.js\nend_of_record\n");
      }
    };
    h.forge.checkRunsFor = (sha) =>
      h.scan.prCalls.length >= 2
        ? [{ id: 1, name: "SonarQube Cloud", status: "completed", conclusion: "success", headSha: sha, appSlug: "sonarqubecloud" }]
        : [];
    h.scan.prResultFor = (input) =>
      h.scan.prCalls.length === 1
        ? { ok: false, sha: input.sha, seconds: 1, result: "failed", reason: "bad" }
        : { ok: true, sha: input.sha, seconds: 1, result: "success" };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await crew.run(h.runId);

    expect(h.scan.prCalls).toHaveLength(2);
    expect(h.scan.prCalls[0]?.coverageReport).toBeDefined();
    expect(h.scan.prCalls[1]?.coverageReport).toBeUndefined();
    const started = h.ledger
      .read()
      .filter((event) => event.kind === "scan.started" && event.data?.scanKind === "pull-request");
    expect(started.map((event) => event.data?.coverage)).toEqual([true, false]);
  });

  it("fails the test step when commands.test fails and records no coverage report", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 0 });
    h.workspace.onRun = (_item, command, env) => {
      h.workspace.runResult =
        command === "npm test"
          ? { exitCode: 1, stdout: "", stderr: "boom", timedOut: false }
          : { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
      if (command === "npm test" && env?.NIGHT_SHIFT_COVERAGE_DIR !== undefined) {
        writeFileSync(join(env.NIGHT_SHIFT_COVERAGE_DIR, "lcov.info"), "SF:src/lib/a.js\nend_of_record\n");
      }
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.needsYou).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.workspace.runCalls.map((call) => call.command)).toEqual([
      "npm run lint",
      "npm test"
    ]);
    const testFinished = h.ledger
      .read()
      .find((event) => event.kind === "step.finished" && event.step === "test");
    expect(testFinished?.data?.ok).toBe(false);
    expect(testFinished?.data?.findings).toEqual(["npm test failed (exit 1): boom"]);
    expect(testFinished?.data?.coverageReport).toBeUndefined();
  });

  it("runs lint before the full tests and stops at a lint failure without running the tests", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 0 });
    h.workspace.onRun = (_item, command) => {
      h.workspace.runResult =
        command === "npm run lint"
          ? { exitCode: 1, stdout: "", stderr: "lint boom", timedOut: false }
          : { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";

    expect(result.needsYou).toEqual([itemId]);
    expect(h.workspace.runCalls.map((call) => call.command)).toEqual(["npm run lint"]);
    const testFinished = h.ledger
      .read()
      .find((event) => event.kind === "step.finished" && event.step === "test");
    expect(testFinished?.data?.ok).toBe(false);
    expect(testFinished?.data?.findings).toEqual(["npm run lint failed (exit 1): lint boom"]);
  });

  it("puts the receipt status from workspace.run in the ledger", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.workspace.runResult = {
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      timedOut: false,
      receiptStatus: "passed"
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await crew.run(h.runId);

    const testFinished = h.ledger
      .read()
      .find(
        (event) =>
          event.kind === "step.finished" && event.step === "test" && event.data?.ok === true
      );
    const commands = testFinished?.data?.commands;
    expect(Array.isArray(commands)).toBe(true);
    const first = Array.isArray(commands) ? (commands[0] as Record<string, unknown>) : {};
    expect(first.receiptStatus).toBe("passed");
  });

  it("waits and retries the same step on a Sonar outage without burning a try", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    let failures = 0;
    h.sonar.getIssueError = () => {
      failures += 1;
      if (failures <= 2) {
        return Object.assign(new Error("HTTP 503 from SonarQube"), { status: 503 });
      }
      return undefined;
    };
    const delays: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      delays.push(ms);
      await h.sleep(ms);
    };
    const crew = createCrew(h.deps, { ...crewOptions(h, 1), sleep });
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(result.needsYou).toEqual([]);
    expect(h.coder.calls).toHaveLength(1);
    expect(h.queue.get("javascript-s7773-src-lib-a-js")?.attempts).toBe(1);
    const events = h.ledger.read();
    const waits = events.filter((event) => event.kind === "service.waiting");
    expect(waits).toHaveLength(2);
    expect(waits.map((event) => event.data?.service)).toEqual(["sonar", "sonar"]);
    expect(waits.map((event) => event.data?.waitMs)).toEqual([30000, 60000]);
    expect(waits.every((event) => typeof event.data?.reason === "string" && event.data.reason !== "")).toBe(true);
    expect(events.filter((event) => event.kind === "step.finished" && event.step === "investigate")).toHaveLength(1);
    expect(delays.filter((ms) => ms >= 1000).reduce((total, ms) => total + ms, 0)).toBe(90000);
  });

  it("treats a 404 Sonar issue as gone, not a service problem", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.sonar.getIssueError = () => Object.assign(new Error("HTTP 404 for Sonar issue"), { status: 404 });
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.needsYou).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.coder.calls).toHaveLength(0);
    expect(h.ledger.read().some((event) => event.kind === "service.waiting")).toBe(false);
  });

  it("never logs tokens in a service.waiting event", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    let failed = false;
    h.sonar.getIssueError = () => {
      if (failed) return undefined;
      failed = true;
      return Object.assign(
        new Error("HTTP 503 Authorization: Bearer ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
        { status: 503 }
      );
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await crew.run(h.runId);

    const wait = h.ledger.read().find((event) => event.kind === "service.waiting");
    expect(wait).toBeDefined();
    const reason = String(wait?.data?.reason ?? "");
    expect(reason).not.toContain("ghp_");
    expect(reason).toContain("[redacted]");
  });

  it("waits and retries a step when a GitHub call throws a service error", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    let failures = 0;
    const originalFind = h.forge.findPullRequest.bind(h.forge);
    h.forge.findPullRequest = async (branch: string) => {
      failures += 1;
      if (failures === 1) {
        throw Object.assign(new Error("HTTP 429 rate limited"), { status: 429 });
      }
      return originalFind(branch);
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(result.needsYou).toEqual([]);
    expect(h.queue.get("javascript-s7773-src-lib-a-js")?.attempts).toBe(1);
    const waits = h.ledger.read().filter((event) => event.kind === "service.waiting");
    expect(waits).toHaveLength(1);
    expect(waits[0]?.data?.service).toBe("github");
    expect(waits[0]?.step).toBe("pr");
    expect(h.ledger.read().filter((event) => event.kind === "step.finished" && event.step === "pr")).toHaveLength(1);
  });

  it("waits and retries code when Tirion fails before doing any work", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.coder.resultFor = () => {
      if (h.coder.calls.length === 1) {
        return {
          ok: false,
          summary: "HTTP 401 Unauthorized",
          changedFiles: [],
          serviceProblem: true,
          service: "tirion",
          reason: "HTTP 401 Unauthorized"
        };
      }
      return undefined;
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(result.needsYou).toEqual([]);
    expect(h.coder.calls).toHaveLength(2);
    expect(h.queue.get("javascript-s7773-src-lib-a-js")?.attempts).toBe(1);
    const waits = h.ledger.read().filter((event) => event.kind === "service.waiting");
    expect(waits).toHaveLength(1);
    expect(waits[0]?.data?.service).toBe("tirion");
    expect(waits[0]?.data?.waitMs).toBe(30000);
    expect(h.ledger.read().filter((event) => event.kind === "step.finished" && event.step === "code")).toHaveLength(1);
  });

  it("logs one service.waiting and one service.recovered for a long outage", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    let refusals = 0;
    h.coder.resultFor = () => {
      if (refusals < 8) {
        refusals += 1;
        return {
          ok: false,
          summary: "provider request failed: HTTP 503",
          changedFiles: [],
          serviceProblem: true,
          service: "tirion",
          reason: "provider request failed: HTTP 503"
        };
      }
      return undefined;
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(result.needsYou).toEqual([]);
    expect(h.queue.get("javascript-s7773-src-lib-a-js")?.attempts).toBe(1);
    const events = h.ledger.read();
    const waits = events.filter((event) => event.kind === "service.waiting");
    expect(waits).toHaveLength(8);
    expect(waits.map((event) => event.data?.waitMs)).toEqual([
      30000, 60000, 120000, 240000, 480000, 600000, 600000, 600000
    ]);
    const recovered = events.filter((event) => event.kind === "service.recovered");
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.data).toMatchObject({
      service: "tirion",
      waits: 8,
      waitedMs: 30000 + 60000 + 120000 + 240000 + 480000 + 600000 * 3
    });
    const logLines = readFileSync(join(h.runDir, "night.log"), "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "");
    expect(logLines.filter((line) => line.includes("service.waiting"))).toHaveLength(1);
    expect(logLines.filter((line) => line.includes("service.recovered"))).toHaveLength(1);
  });

  it("caps repeated non-outage coder service waits and marks the item needs-you", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 0 });
    h.coder.resultFor = () => ({
      ok: false,
      summary: "Tirion exited with code 1 after 420 s without a result",
      changedFiles: [],
      serviceProblem: true,
      service: "tirion",
      reason: "Tirion exited with code 1 after 420 s without a result"
    });
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual([]);
    expect(result.needsYou).toEqual(["javascript-s7773-src-lib-a-js"]);
    const waits = h.ledger.read().filter((event) => event.kind === "service.waiting");
    expect(waits).toHaveLength(3);
    expect(h.coder.calls).toHaveLength(4);
    const item = h.queue.get("javascript-s7773-src-lib-a-js");
    expect(item?.status).toBe("needs-you");
    expect(item?.reason).toContain("Tirion exited with code 1");
  });

  it("records a capped coder service problem as a failed code step with usage once", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 0 });
    const usage = { inputTokens: 100, cachedInputTokens: 20, outputTokens: 10, costInr: 0.001675 };
    h.coder.resultFor = () => ({
      ok: false,
      summary: "Tirion exited with code 1 after 420 s without a result",
      changedFiles: [],
      serviceProblem: true,
      service: "tirion",
      reason: "Tirion exited with code 1 after 420 s without a result",
      usage
    });
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.needsYou).toEqual(["javascript-s7773-src-lib-a-js"]);
    const failed = h.ledger.read().filter((event) => event.kind === "step.finished" && event.step === "code");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ agent: "coder", itemId: "javascript-s7773-src-lib-a-js", attempt: 1 });
    expect(failed[0]?.data).toMatchObject({
      ok: false,
      findings: ["Tirion exited with code 1 after 420 s without a result"],
      error: "Tirion exited with code 1 after 420 s without a result",
      usage
    });
    const waits = h.ledger.read().filter((event) => event.kind === "service.waiting");
    expect(waits).toHaveLength(3);
    expect(waits.every((event) => event.data?.usage !== undefined)).toBe(true);
    const markdown = writeMorningReport(h.runDir);
    expect(markdown).toContain("## What went wrong");
    expect(markdown).toContain("Tirion exited with code 1 after 420 s without a result");
    expect(markdown).toContain("- Input tokens: 400");
    expect(markdown).toContain("- Cached input tokens: 80");
    expect(markdown).toContain("- Output tokens: 40");
    expect(markdown).toContain("- Cost: 0.01 INR");
  });

  it("keeps waiting on a clear coder outage beyond three waits", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    let calls = 0;
    h.coder.resultFor = () => {
      calls += 1;
      if (calls <= 5) {
        return {
          ok: false,
          summary: "provider request failed: HTTP 503",
          changedFiles: [],
          serviceProblem: true,
          service: "tirion",
          reason: "provider request failed: HTTP 503"
        };
      }
      return undefined;
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(result.needsYou).toEqual([]);
    const waits = h.ledger.read().filter((event) => event.kind === "service.waiting");
    expect(waits).toHaveLength(5);
    expect(h.queue.get("javascript-s7773-src-lib-a-js")?.attempts).toBe(1);
  });

  it("stops waiting on STOP and resumes the same step without burning a try", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    let failed = false;
    h.sonar.getIssueError = () => {
      if (failed) return undefined;
      failed = true;
      return Object.assign(new Error("HTTP 503 from SonarQube"), { status: 503 });
    };
    let stopWritten = false;
    const sleep = async (ms: number): Promise<void> => {
      await h.sleep(ms);
      if (!stopWritten) {
        stopWritten = true;
        mkdirSync(join(h.root, "state"), { recursive: true });
        writeFileSync(join(h.root, "state", "STOP"), "stop\n");
      }
    };
    const crew = createCrew(h.deps, { ...crewOptions(h, 1), sleep });
    const first = await crew.run(h.runId);

    expect(first.stopped).toBe(true);
    expect(first.merged).toEqual([]);
    expect(h.queue.get("javascript-s7773-src-lib-a-js")?.attempts).toBe(1);
    expect(h.ledger.read().some((event) => event.kind === "step.finished" && event.step === "investigate")).toBe(false);

    rmSync(join(h.root, "state", "STOP"), { force: true });
    const resumed = await crew.resume(h.runId);
    expect(resumed.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.coder.calls).toHaveLength(1);
    expect(h.ledger.read().filter((event) => event.kind === "step.finished" && event.step === "investigate")).toHaveLength(1);
  });

  it("stops waiting at the end of the night without burning a try", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    let firstAttemptStarted = false;
    h.sonar.getIssueError = () => {
      firstAttemptStarted = true;
      return Object.assign(new Error("HTTP 503 from SonarQube"), { status: 503 });
    };
    const nightEnd = new Date(h.now().getTime() + 3_600_000);
    const crew = createCrew(h.deps, {
      ...crewOptions(h, 1),
      nightEnd,
      sleep: async (ms) => {
        await h.sleep(firstAttemptStarted ? 3_600_001 : ms);
      }
    });
    const result = await crew.run(h.runId);

    expect(result.stopped).toBe(false);
    expect(result.merged).toEqual([]);
    expect(h.queue.get("javascript-s7773-src-lib-a-js")?.attempts).toBe(1);
    expect(h.ledger.read().some((event) => event.kind === "step.finished" && event.step === "investigate")).toBe(false);
  }, 6000);

  it("carries the pushed sha through pr to gate and waits for the PR head to match", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.forge.createHeadSha = "old-sha";
    h.forge.headShaForGet = (_pr, call) => (call === 1 ? "old-sha" : h.shared.headSha);
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.forge.getPullRequestCalls).toBeGreaterThanOrEqual(2);
    expect(h.forge.listCheckRunsCalls).toEqual(["sha-javascript-s7773-src-lib-a-js"]);
    expect(h.forge.mergeCalls).toEqual([
      { number: 1, sha: "sha-javascript-s7773-src-lib-a-js" }
    ]);
  });

  it("does not pick up a merged pull request from an earlier night", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    const itemId = "javascript-s7773-src-lib-a-js";
    h.forge.prs.push({
      number: 1,
      url: "https://github.com/rajj28/express/pull/1",
      branch: `night-shift/${itemId}`,
      baseBranch: "master",
      headSha: "old-sha",
      state: "closed",
      merged: true
    });
    const branchFor = (item: Item): string =>
      itemBranch(item.id, nightTag(h.config.paths.stateDir));
    h.workspace.prepare = async (item: Item): Promise<Workspace> => ({
      itemId: item.id,
      branch: branchFor(item),
      path: join(h.repo, ".worktrees", item.id),
      baseBranch: "master"
    });
    h.workspace.push = async (item: Item): Promise<PushResult> => {
      const sha = `sha-${item.id}`;
      h.shared.headSha = sha;
      return { branch: branchFor(item), sha, pushed: true };
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual([itemId]);
    expect(h.forge.prs).toHaveLength(2);
    const created = h.forge.prs[1];
    expect(created?.branch).toMatch(/^night-shift\/n\d{8}-\d{6}-[0-9a-f]{4}\//);
    expect(created?.branch).not.toBe(`night-shift/${itemId}`);
    expect(h.forge.createCalls).toHaveLength(1);
    expect(h.forge.mergeCalls).toEqual([{ number: 2, sha: `sha-${itemId}` }]);
  });

  it("gives up as a service problem when the PR head never reaches the pushed sha", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.forge.createHeadSha = "old-sha";
    h.forge.headShaForGet = (_pr, call) => (call <= 6 ? "old-sha" : h.shared.headSha);
    const crew = createCrew(h.deps, {
      ...crewOptions(h, 1),
      gatePollMs: 60_000,
      prHeadTimeoutMs: 300_000
    });
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(result.needsYou).toEqual([]);
    expect(h.queue.get("javascript-s7773-src-lib-a-js")?.attempts).toBe(1);
    const waits = h.ledger.read().filter((event) => event.kind === "service.waiting");
    expect(waits).toHaveLength(1);
    expect(waits[0]?.data?.service).toBe("github");
    expect(waits[0]?.data?.waitMs).toBe(30000);
    expect(h.forge.mergeCalls).toEqual([
      { number: 1, sha: "sha-javascript-s7773-src-lib-a-js" }
    ]);
  });

  it("logs a lessons store failure and carries on", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 1 });
    let guardCalls = 0;
    h.workspace.diffText = (item) => {
      guardCalls += 1;
      return guardCalls === 1 ? badDiff() : validDiff(item.file);
    };
    const failing: LessonsPort = {
      async saveFailure() {
        throw new Error("lessons down");
      },
      async saveSuccess() {
        throw new Error("lessons down");
      },
      async recall() {
        throw new Error("lessons down");
      },
      async list() {
        throw new Error("lessons down");
      }
    };
    h.deps.lessons = failing;
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    const errors = h.ledger
      .read()
      .filter((event) => event.kind === "handoff" && typeof event.data?.lessonsError === "string");
    expect(errors.length).toBeGreaterThanOrEqual(3);
  });

  it("scans the pull request in crew mode and merges only after the check is green", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.sonar.scan = "crew";
    h.forge.checkRunsFor = (sha) =>
      h.scan.prCalls.length > 0
        ? [
            {
              id: 1,
              name: "SonarQube Cloud",
              status: "completed",
              conclusion: "success",
              headSha: sha,
              appSlug: "sonarqubecloud"
            }
          ]
        : [];
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.scan.prCalls).toEqual([
      {
        sha: "sha-javascript-s7773-src-lib-a-js",
        prNumber: 1,
        branch: "night-shift/javascript-s7773-src-lib-a-js",
        base: "master"
      }
    ]);
    expect(h.forge.mergeCalls).toEqual([
      { number: 1, sha: "sha-javascript-s7773-src-lib-a-js" }
    ]);
    const events = h.ledger.read();
    const prStarted = events.filter(
      (event) => event.kind === "scan.started" && event.data?.scanKind === "pull-request"
    );
    expect(prStarted).toHaveLength(1);
    expect(prStarted[0]?.data).toMatchObject({
      sha: "sha-javascript-s7773-src-lib-a-js",
      scanKind: "pull-request",
      prNumber: 1,
      branch: "night-shift/javascript-s7773-src-lib-a-js",
      base: "master"
    });
    const prFinished = events.filter(
      (event) => event.kind === "scan.finished" && event.data?.scanKind === "pull-request"
    );
    expect(prFinished).toHaveLength(1);
    expect(prFinished[0]?.data).toMatchObject({
      sha: "sha-javascript-s7773-src-lib-a-js",
      seconds: 1,
      result: "success",
      scanKind: "pull-request"
    });
    expect(h.scan.branchCalls).toEqual([
      { base: "master", sha: "base-sha" },
      { base: "master", sha: "base-sha" }
    ]);
    const branchFinished = events.filter(
      (event) => event.kind === "scan.finished" && event.data?.scanKind === "branch"
    );
    expect(branchFinished).toHaveLength(2);
    expect(branchFinished[1]?.data).toMatchObject({
      sha: "base-sha",
      seconds: 1,
      result: "success",
      scanKind: "branch",
      base: "master"
    });
  });

  it("does not scan again when a SonarQube check already exists for the sha", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.sonar.scan = "crew";
    h.forge.checkRunsFor = (sha) => [
      {
        id: 1,
        name: "SonarQube Cloud",
        status: "completed",
        conclusion: "success",
        headSha: sha,
        appSlug: "sonarqubecloud"
      }
    ];
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.scan.prCalls).toHaveLength(0);
    expect(h.forge.listCheckRunsCalls).toContain("sha-javascript-s7773-src-lib-a-js");
    expect(
      h.ledger
        .read()
        .some(
          (event) => event.kind === "scan.started" && event.data?.scanKind === "pull-request"
        )
    ).toBe(false);
  });

  it("does not scan again when an in-progress check already exists for the sha", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.sonar.scan = "crew";
    let calls = 0;
    h.forge.checkRunsFor = (sha) => {
      calls += 1;
      return [
        {
          id: 1,
          name: "SonarQube Cloud",
          status: calls === 1 ? "in_progress" : "completed",
          conclusion: calls === 1 ? null : "success",
          headSha: sha,
          appSlug: "sonarqubecloud"
        }
      ];
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.scan.prCalls).toHaveLength(0);
    expect(h.forge.listCheckRunsCalls.length).toBeGreaterThanOrEqual(2);
  });

  it("treats a scan that exits 0 without a check as a service problem and never merges", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.sonar.scan = "crew";
    h.forge.checkRunsFor = () => [];
    const crew = createCrew(h.deps, {
      ...crewOptions(h, 1),
      gateTimeoutMs: 100,
      gatePollMs: 10
    });
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual([]);
    expect(result.needsYou).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.queue.get("javascript-s7773-src-lib-a-js")?.status).toBe("needs-you");
    expect(h.queue.get("javascript-s7773-src-lib-a-js")?.reason).toBe("SonarQube never reported");
    expect(h.queue.get("javascript-s7773-src-lib-a-js")?.attempts).toBe(1);
    expect(h.coder.calls).toHaveLength(1);
    expect(h.scan.prCalls).toHaveLength(3);
    expect(h.forge.mergeCalls).toHaveLength(0);
    const events = h.ledger.read();
    expect(
      events.filter(
        (event) => event.kind === "service.waiting" && event.data?.missingCheck === true
      )
    ).toHaveLength(2);
    expect(
      events.filter(
        (event) => event.kind === "scan.started" && event.data?.scanKind === "pull-request"
      )
    ).toHaveLength(3);
    expect(
      events.filter(
        (event) => event.kind === "scan.finished" && event.data?.scanKind === "pull-request"
      )
    ).toHaveLength(3);
    expect(events.find((event) => event.kind === "item.needs-you")?.data?.reason).toBe(
      "SonarQube never reported"
    );
  });

  it("marks one item needs-you after three missing checks and carries on with the next item", async () => {
    const h = setupHarness({ issues: defaultIssues() });
    h.config.sonar.scan = "crew";
    h.forge.checkRunsFor = (sha) =>
      sha === "sha-javascript-s7773-src-lib-a-js"
        ? []
        : [
            {
              id: 1,
              name: "SonarQube Cloud",
              status: "completed",
              conclusion: "success",
              headSha: sha,
              appSlug: "sonarqubecloud"
            }
          ];
    const crew = createCrew(h.deps, {
      ...crewOptions(h, 2),
      gateTimeoutMs: 100,
      gatePollMs: 10
    });
    const result = await crew.run(h.runId);

    expect(result.needsYou).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(result.merged).toEqual(["javascript-s6861-src-lib-b-js"]);
    expect(h.scan.prCalls).toHaveLength(3);
    expect(h.coder.calls).toHaveLength(2);
    expect(h.queue.get("javascript-s7773-src-lib-a-js")?.reason).toBe("SonarQube never reported");
    expect(h.queue.get("javascript-s6861-src-lib-b-js")?.status).toBe("merged");
    expect(h.scan.branchCalls).toHaveLength(2);
  });

  it("keeps a completed non-success check as a bad fix in crew mode", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 0 });
    h.config.sonar.scan = "crew";
    h.forge.checkRunsFor = (sha) =>
      h.scan.prCalls.length > 0
        ? [
            {
              id: 1,
              name: "SonarQube Cloud",
              status: "completed",
              conclusion: "failure",
              headSha: sha,
              appSlug: "sonarqubecloud"
            }
          ]
        : [];
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual([]);
    expect(result.needsYou).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.scan.prCalls).toHaveLength(1);
    expect(h.coder.calls).toHaveLength(1);
    expect(h.forge.mergeCalls).toHaveLength(0);
    expect(h.ledger.read().some((event) => event.kind === "service.waiting")).toBe(false);
    expect(h.ledger.read().find((event) => event.kind === "item.needs-you")?.data?.reason).toContain(
      "SonarQube check concluded failure"
    );
  });

  it("treats a scan service problem as a service wait without using a try", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.sonar.scan = "crew";
    h.forge.checkRunsFor = (sha) =>
      h.scan.prCalls.length >= 2
        ? [
            {
              id: 1,
              name: "SonarQube Cloud",
              status: "completed",
              conclusion: "success",
              headSha: sha,
              appSlug: "sonarqubecloud"
            }
          ]
        : [];
    h.scan.prResultFor = (input) =>
      h.scan.prCalls.length === 1
        ? {
            ok: false,
            sha: input.sha,
            seconds: 1,
            result: "service-problem",
            serviceProblem: true,
            service: "sonarqube",
            reason: "HTTP 503 from SonarQube"
          }
        : { ok: true, sha: input.sha, seconds: 1, result: "success" };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.scan.prCalls).toHaveLength(2);
    expect(h.coder.calls).toHaveLength(1);
    expect(h.queue.get("javascript-s7773-src-lib-a-js")?.attempts).toBe(1);
    const waits = h.ledger.read().filter((event) => event.kind === "service.waiting");
    expect(waits).toHaveLength(1);
    expect(waits[0]?.data?.service).toBe("sonarqube");
    const finished = h.ledger
      .read()
      .filter(
        (event) => event.kind === "scan.finished" && event.data?.scanKind === "pull-request"
      );
    expect(finished.map((event) => event.data?.result)).toEqual(["service-problem", "success"]);
  });

  it("treats a scan failure that is not a service problem as a bad fix", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 0 });
    h.config.sonar.scan = "crew";
    h.forge.checkRunsFor = () => [];
    h.scan.prResult = {
      ok: false,
      sha: "",
      seconds: 1,
      result: "failed",
      reason: "Invalid value for sonar.projectKey"
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual([]);
    expect(result.needsYou).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.scan.prCalls).toHaveLength(1);
    expect(h.coder.calls).toHaveLength(1);
    expect(h.forge.mergeCalls).toHaveLength(0);
    expect(h.ledger.read().some((event) => event.kind === "service.waiting")).toBe(false);
  });

  it("scans the base branch after the last merge before refreshing SonarQube", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.sonar.scan = "crew";
    h.forge.checkRunsFor = (sha) => [
      {
        id: 1,
        name: "SonarQube Cloud",
        status: "completed",
        conclusion: "success",
        headSha: sha,
        appSlug: "sonarqubecloud"
      }
    ];
    const order: string[] = [];
    h.scan.onBranchScan = () => order.push("branch-scan");
    h.sonar.onList = () => order.push("sonar-list");
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.scan.branchCalls).toEqual([
      { base: "master", sha: "base-sha" },
      { base: "master", sha: "base-sha" }
    ]);
    expect(order.filter((entry) => entry === "branch-scan")).toHaveLength(2);
    expect(order.lastIndexOf("branch-scan")).toBeLessThan(order.lastIndexOf("sonar-list"));
    const branchFinished = h.ledger
      .read()
      .filter((event) => event.kind === "scan.finished" && event.data?.scanKind === "branch");
    expect(branchFinished).toHaveLength(2);
    expect(branchFinished[1]?.data).toMatchObject({
      sha: "base-sha",
      seconds: 1,
      result: "success",
      scanKind: "branch",
      base: "master",
      settleMs: 5000
    });
  });

  it("scans the base branch at the start even when no item merged", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 0 });
    h.config.sonar.scan = "crew";
    h.forge.checkRunsFor = (sha) => [
      {
        id: 1,
        name: "SonarQube Cloud",
        status: "completed",
        conclusion: "failure",
        headSha: sha,
        appSlug: "sonarqubecloud"
      }
    ];
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await crew.run(h.runId);

    expect(h.scan.resolveCalls).toEqual(["master"]);
    expect(h.scan.branchCalls).toEqual([{ base: "master", sha: "base-sha" }]);
  });

  it("does not scan in automatic mode", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.scan.prCalls).toHaveLength(0);
    expect(h.scan.branchCalls).toHaveLength(0);
  });

  it("logs a base branch scan service problem without blocking the merge", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.sonar.scan = "crew";
    h.forge.checkRunsFor = (sha) => [
      {
        id: 1,
        name: "SonarQube Cloud",
        status: "completed",
        conclusion: "success",
        headSha: sha,
        appSlug: "sonarqubecloud"
      }
    ];
    h.scan.resolveError = Object.assign(new Error("HTTP 503 from SonarQube"), { status: 503 });
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.scan.branchCalls).toHaveLength(0);
    const branchFinished = h.ledger
      .read()
      .filter((event) => event.kind === "scan.finished" && event.data?.scanKind === "branch");
    expect(branchFinished).toHaveLength(2);
    expect(branchFinished.every((event) => event.data?.result === "service-problem")).toBe(true);
  });

  it("logs a base branch scan service problem from the scan port", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.sonar.scan = "crew";
    h.forge.checkRunsFor = (sha) => [
      {
        id: 1,
        name: "SonarQube Cloud",
        status: "completed",
        conclusion: "success",
        headSha: sha,
        appSlug: "sonarqubecloud"
      }
    ];
    h.scan.branchResult = {
      ok: false,
      sha: "",
      seconds: 1,
      result: "service-problem",
      serviceProblem: true,
      service: "sonarqube",
      reason: "HTTP 503 from SonarQube"
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.scan.branchCalls).toHaveLength(2);
    const branchFinished = h.ledger
      .read()
      .filter((event) => event.kind === "scan.finished" && event.data?.scanKind === "branch");
    expect(branchFinished).toHaveLength(2);
    expect(branchFinished.every((event) => event.data?.result === "service-problem")).toBe(true);
  });

  it("waits for two Sonar counts 5 seconds apart after a base scan and logs how long it took", async () => {
    const h = setupHarness({ issues: [] });
    h.config.sonar.scan = "crew";
    const sequence = [434, 434, 432, 432, 432, 432, 432, 432, 432, 432];
    let countCalls = 0;
    h.sonar.countIssues = async () => {
      const value = sequence[Math.min(countCalls, sequence.length - 1)] ?? 0;
      countCalls += 1;
      return value;
    };
    const sleeps: number[] = [];
    const crew = createCrew(h.deps, {
      ...crewOptions(h, 0),
      whenEmpty: "finish",
      sleep: async (ms) => {
        sleeps.push(ms);
        await h.sleep(ms);
      }
    });
    await crew.run(h.runId);

    const branchFinished = h.ledger
      .read()
      .filter((event) => event.kind === "scan.finished" && event.data?.scanKind === "branch");
    expect(branchFinished).toHaveLength(1);
    expect(branchFinished[0]?.data).toMatchObject({
      settleMs: 10000,
      settleSeconds: 10,
      settled: true,
      sonarIssues: 432,
      sonarIssuesAll: 432
    });
    expect(sleeps.filter((ms) => ms === 5000)).toHaveLength(2);
    const started = h.ledger.read().find((event) => event.kind === "crew.started");
    expect(started?.data).toMatchObject({ sonarBefore: 432, sonarBeforeAll: 432 });
  });

  it("does not settle on two failed Sonar reads and records settled false", async () => {
    const h = setupHarness({ issues: [] });
    h.config.sonar.scan = "crew";
    h.sonar.countIssues = async () => {
      throw new Error("sonar down");
    };
    const sleeps: number[] = [];
    const crew = createCrew(h.deps, {
      ...crewOptions(h, 0),
      whenEmpty: "finish",
      sleep: async (ms) => {
        sleeps.push(ms);
        await h.sleep(ms);
      }
    });
    await crew.run(h.runId);

    const branchFinished = h.ledger
      .read()
      .filter((event) => event.kind === "scan.finished" && event.data?.scanKind === "branch");
    expect(branchFinished).toHaveLength(1);
    expect(branchFinished[0]?.data).toMatchObject({ settled: false, settleMs: 60000 });
    expect(branchFinished[0]?.data?.sonarIssues).toBeUndefined();
    expect(sleeps.filter((ms) => ms === 5000)).toHaveLength(12);
    const log = readFileSync(join(h.runDir, "night.log"), "utf8");
    expect(log).toContain('"settled":false');
  });

  it("does not settle when only one of the two Sonar counts was read", async () => {
    const h = setupHarness({ issues: [] });
    h.config.sonar.scan = "crew";
    h.sonar.countIssues = async (options) => {
      if (options?.allRules === true) throw new Error("all rules down");
      return 5;
    };
    const crew = createCrew(h.deps, { ...crewOptions(h, 0), whenEmpty: "finish" });
    await crew.run(h.runId);

    const branchFinished = h.ledger
      .read()
      .filter((event) => event.kind === "scan.finished" && event.data?.scanKind === "branch");
    expect(branchFinished).toHaveLength(1);
    expect(branchFinished[0]?.data).toMatchObject({ settled: false, settleMs: 60000, sonarIssues: 5 });
    expect(branchFinished[0]?.data?.sonarIssuesAll).toBeUndefined();
  });

  it("scans the base branch before the before count and queue fill, and keeps the original before count on resume", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.sonar.scan = "crew";
    const order: string[] = [];
    h.scan.onBranchScan = () => order.push("branch-scan");
    h.sonar.onList = () => order.push("sonar-list");
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await crew.run(h.runId);

    expect(order[0]).toBe("branch-scan");
    const events = h.ledger.read();
    const branchIndex = events.findIndex(
      (event) => event.kind === "scan.finished" && event.data?.scanKind === "branch"
    );
    const startedIndex = events.findIndex((event) => event.kind === "crew.started");
    const handoffIndex = events.findIndex(
      (event) => event.kind === "handoff" && event.data?.added !== undefined
    );
    expect(branchIndex).toBeGreaterThanOrEqual(0);
    expect(branchIndex).toBeLessThan(startedIndex);
    expect(startedIndex).toBeLessThan(handoffIndex);

    const h2 = setupHarness({ issues: [] });
    h2.config.sonar.scan = "crew";
    h2.ledger.append({
      ts: h2.now().toISOString(),
      runId: h2.runId,
      agent: "dispatcher",
      kind: "crew.started",
      data: { sonarBefore: 10, sonarBeforeAll: 20, sonarSources: "src" }
    });
    h2.ledger.append({
      ts: h2.now().toISOString(),
      runId: h2.runId,
      agent: "dispatcher",
      kind: "scan.finished",
      data: { scanKind: "branch", result: "success", sha: "base-sha", seconds: 1, base: "master" }
    });
    const crew2 = createCrew(h2.deps, { ...crewOptions(h2, 0), whenEmpty: "finish" });
    await crew2.resume(h2.runId);

    const startedEvents = h2.ledger.read().filter((event) => event.kind === "crew.started");
    expect(startedEvents).toHaveLength(1);
    expect(startedEvents[0]?.data).toMatchObject({ sonarBefore: 10, sonarBeforeAll: 20 });
    expect(h2.scan.branchCalls).toHaveLength(0);
  });

  it("counts issues closed by merged fixes from merged item issue keys", async () => {
    const h = setupHarness({ issues: defaultIssues() });
    h.forge.onMerge = () => {
      if (h.forge.mergeCalls.length >= 2) {
        for (const issue of h.sonar.issues) issue.status = "CLOSED";
      }
    };
    const crew = createCrew(h.deps, crewOptions(h, 2));
    const result = await crew.run(h.runId);

    expect(result.merged).toHaveLength(2);
    const mergedEvents = h.ledger.read().filter((event) => event.kind === "item.merged");
    expect(mergedEvents[0]?.data?.issueKeys).toEqual(["k1"]);
    expect(mergedEvents[1]?.data?.issueKeys).toEqual(["k2"]);
    const stopped = h.ledger.read().find((event) => event.kind === "crew.stopped");
    expect(stopped?.data).toMatchObject({ sonarClosedByMergedFixes: 2 });
  });

  it("retries a failed issue lookup once when counting closed fixes", async () => {
    const h = setupHarness({ issues: defaultIssues() });
    let failNext = false;
    h.forge.onMerge = () => {
      if (h.forge.mergeCalls.length >= 2) {
        for (const issue of h.sonar.issues) issue.status = "CLOSED";
        failNext = true;
      }
    };
    h.sonar.getIssueError = (key) => {
      if (failNext && key === "k1") {
        failNext = false;
        return new Error("temporary lookup failure");
      }
      return undefined;
    };
    const crew = createCrew(h.deps, crewOptions(h, 2));
    await crew.run(h.runId);

    const stopped = h.ledger.read().find((event) => event.kind === "crew.stopped");
    expect(stopped?.data).toMatchObject({ sonarClosedByMergedFixes: 2 });
  });

  it("reports closed fixes as not recorded when an issue lookup still fails after one retry", async () => {
    const h = setupHarness({ issues: defaultIssues() });
    let failKey: string | null = null;
    let failedLookups = 0;
    h.forge.onMerge = () => {
      if (h.forge.mergeCalls.length >= 2) {
        for (const issue of h.sonar.issues) issue.status = "CLOSED";
        failKey = "k1";
      }
    };
    h.sonar.getIssueError = (key) => {
      if (key === failKey) {
        failedLookups += 1;
        return new Error("still down");
      }
      return undefined;
    };
    const crew = createCrew(h.deps, crewOptions(h, 2));
    await crew.run(h.runId);

    expect(failedLookups).toBe(2);
    const stopped = h.ledger.read().find((event) => event.kind === "crew.stopped");
    expect(stopped?.data?.sonarClosedByMergedFixes).toBeUndefined();
    const report = readFileSync(join(h.runDir, "MORNING.md"), "utf8");
    expect(report).toContain("- Issues closed by merged fixes: not recorded");
    expect(report).not.toContain("- Issues closed by merged fixes: 1");
  });

  it("runs && command chains one command at a time", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.commands.test = "npm run test:unit-only && npm run test:sqlite";
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    const commands = h.workspace.runCalls.map((call) => call.command);
    expect(commands).toContain("npm run test:unit-only");
    expect(commands).toContain("npm run test:sqlite");
    expect(commands).not.toContain("npm run test:unit-only && npm run test:sqlite");
  });

  it("stops a && command chain when the first command fails", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 0 });
    h.config.commands.test = "first && second";
    h.workspace.onRun = (_item, command) => {
      h.workspace.runResult =
        command === "npm run lint"
          ? { exitCode: 0, stdout: "ok", stderr: "", timedOut: false }
          : { exitCode: 1, stdout: "", stderr: "boom", timedOut: false };
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await crew.run(h.runId);

    const commands = h.workspace.runCalls.map((call) => call.command);
    expect(commands).toContain("first");
    expect(commands).not.toContain("second");
  });

  it("runs the proof check before normal tests and records the proof in the ledger and PR body", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.proof = {
      rules: ["javascript:S7773"],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    h.workspace.proofExists = () => true;
    h.workspace.proofRunResult = () => ({
      exitCode: 1,
      stdout: "AssertionError: expected 1 to equal 2\n1 failing",
      stderr: "",
      timedOut: false
    });
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";
    const proofFile = `test/proof/${itemId}.test.js`;

    expect(result.merged).toEqual([itemId]);
    const testFinished = h.ledger
      .read()
      .find((event) => event.kind === "step.finished" && event.step === "test" && event.itemId === itemId);
    expect(testFinished?.data?.proof).toEqual({
      file: proofFile,
      failedOnOld: true,
      passedOnNew: true,
      oldOutput: "AssertionError: expected 1 to equal 2\n1 failing"
    });
    expect(h.workspace.runProofCalls).toEqual([
      { itemId, command: `node --test ${proofFile}` },
      { itemId, command: `node --test ${proofFile}` }
    ]);
    expect(h.workspace.runCalls).toEqual([
      { itemId, command: `node --test ${proofFile}` },
      { itemId, command: "npm run lint" },
      { itemId, command: "npm test" }
    ]);
    expect(h.workspace.callOrder).toEqual([
      "prepareProof",
      "copyProofFile",
      `runProof:node --test ${proofFile}`,
      `run:node --test ${proofFile}`,
      `runProof:node --test ${proofFile}`,
      "cleanupProof",
      "run:npm run lint",
      "run:npm test"
    ]);
    const body = h.forge.createCalls[0]?.body ?? "";
    expect(body).toContain("## Proof");
    expect(body).toContain(`Test file: \`${proofFile}\``);
    expect(body).toContain("fails on the old code:");
    expect(body).toContain("AssertionError: expected 1 to equal 2");
    expect(body).toContain("passes on the fix.");
    const handoff = h.ledger
      .read()
      .find(
        (event) =>
          event.kind === "handoff" &&
          event.itemId === itemId &&
          event.to === "investigator"
      );
    expect(handoff?.data?.messages).toEqual([{ line: 1, message: "use Number" }]);
    const report = readFileSync(join(h.runDir, "MORNING.md"), "utf8");
    expect(report).toContain("## Real bugs fixed");
    expect(report).toContain(
      "- express: `src/lib/a.js` — use Number (javascript:S7773) — PR [#1](https://github.com/rajj28/express/pull/1), [gate](https://sonarcloud.io/project/issues?id=rajj28_express)."
    );
    expect(report).toContain(
      "  Proof: `test/proof/javascript-s7773-src-lib-a-js.test.js` fails on the old code and passes on the fix."
    );
  });

  it("uses proof.timeoutMs for the proof command instead of the item timeout", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.proof = {
      rules: ["javascript:S7773"],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    h.workspace.proofExists = () => true;
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await crew.run(h.runId);
    expect(h.workspace.proofTimeouts).toEqual([120000, 120000]);

    const h2 = setupHarness({ issues: [defaultIssues()[0]!] });
    h2.config.proof = {
      rules: ["javascript:S7773"],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test.",
      timeoutMs: 1234
    };
    h2.workspace.proofExists = () => true;
    const crew2 = createCrew(h2.deps, crewOptions(h2, 1));
    await crew2.run(h2.runId);
    expect(h2.workspace.proofTimeouts).toEqual([1234, 1234]);
  });

  it("carries on with a NO-PROOF reason when the test file is missing", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.proof = {
      rules: ["javascript:S7773"],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    h.workspace.proofExists = () => false;
    h.coder.result.summary = "fixed\nNO-PROOF: cannot observe from outside";
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";

    expect(result.merged).toEqual([itemId]);
    const testFinished = h.ledger
      .read()
      .find((event) => event.kind === "step.finished" && event.step === "test" && event.itemId === itemId);
    expect(testFinished?.data?.proof).toEqual({ noProof: "cannot observe from outside" });
    expect(h.workspace.runCalls.map((call) => call.command)).toEqual(["npm run lint", "npm test"]);
    const body = h.forge.createCalls[0]?.body ?? "";
    expect(body).toContain("NO-PROOF: cannot observe from outside");
    const report = readFileSync(join(h.runDir, "MORNING.md"), "utf8");
    expect(report).toContain("## Tidy-ups");
    expect(report).toContain(
      "  - PR [#1](https://github.com/rajj28/express/pull/1) — express: `src/lib/a.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_express)). SonarQube said: \"use Number\"."
    );
  });

  it("ends a required rule at once as a false alarm when the Coder says NO-PROOF and pushes nothing", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.proof = {
      rules: ["javascript:S7773"],
      required: ["javascript:S7773"],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    h.workspace.proofExists = () => false;
    h.coder.result.summary = "fixed\nNO-PROOF: the old code is already fast";
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";

    expect(result.merged).toEqual([]);
    expect(result.needsYou).toEqual([itemId]);
    expect(h.coder.calls).toHaveLength(1);
    expect(h.workspace.runCalls).toEqual([]);
    expect(h.workspace.pushCalls).toEqual([]);
    expect(h.forge.createCalls).toEqual([]);
    const needsYou = h.ledger.read().find((event) => event.kind === "item.needs-you");
    expect(needsYou?.data?.reason).toBe("SonarQube looks wrong here: the old code is already fast");
    expect(needsYou?.data?.falseAlarm).toBe(true);
    expect(h.queue.get(itemId)?.reason).toBe("SonarQube looks wrong here: the old code is already fast");
    expect(
      h.ledger.read().some((event) => event.kind === "lesson.saved")
    ).toBe(false);
  });

  it("lets a required rule with an unchanged file and NO-PROOF through to the false alarm ending", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.proof = {
      rules: ["javascript:S7773"],
      required: ["javascript:S7773"],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    h.workspace.diffText = () => "";
    h.workspace.proofExists = () => false;
    h.coder.result.summary = "NO-PROOF: the old code is already fast";
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";

    expect(result.needsYou).toEqual([itemId]);
    expect(h.workspace.runCalls).toEqual([]);
    expect(h.workspace.pushCalls).toEqual([]);
    const needsYou = h.ledger.read().find((event) => event.kind === "item.needs-you");
    expect(needsYou?.data?.falseAlarm).toBe(true);
  });

  it("carries a false alarm to the same ending after a crash without a second Coder call", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.proof = {
      rules: ["javascript:S7773"],
      required: ["javascript:S7773"],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    h.workspace.proofExists = () => false;
    h.coder.result.summary = "fixed\nNO-PROOF: the old code is already fast";
    const originalAppend = h.ledger.append.bind(h.ledger);
    let killed = false;
    h.ledger.append = (event) => {
      if (!killed && event.kind === "item.needs-you") {
        killed = true;
        throw new Error("killed before needs-you");
      }
      originalAppend(event);
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await expect(crew.run(h.runId)).rejects.toThrow(/killed before needs-you/);
    expect(h.coder.calls).toHaveLength(1);
    expect(h.ledger.read().some((event) => event.kind === "item.needs-you")).toBe(false);
    h.ledger.append = originalAppend;

    const resumed = await createCrew(h.deps, crewOptions(h, 1)).resume(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";
    expect(resumed.needsYou).toEqual([itemId]);
    expect(h.coder.calls).toHaveLength(1);
    expect(h.workspace.pushCalls).toEqual([]);
    const needsYou = h.ledger.read().find((event) => event.kind === "item.needs-you");
    expect(needsYou?.data?.reason).toBe("SonarQube looks wrong here: the old code is already fast");
    expect(needsYou?.data?.falseAlarm).toBe(true);
  });

  it("fails the try when the proof test passes on the old code and retries with the finding", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 1 });
    h.config.proof = {
      rules: ["javascript:S7773"],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    h.workspace.proofExists = () => true;
    h.workspace.proofRunResult = () => ({ exitCode: 0, stdout: "old passed", stderr: "", timedOut: false });
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";

    expect(result.needsYou).toEqual([itemId]);
    expect(h.coder.calls).toHaveLength(2);
    expect(h.coder.calls[1]?.findings.join(" ")).toContain("proof test passed on the old code");
    expect(h.workspace.runCalls).toEqual([]);
    expect(h.workspace.cleanupProofCalls).toEqual([itemId, itemId]);
    expect(
      h.ledger
        .read()
        .some(
          (event) =>
            event.kind === "lesson.saved" && event.data?.reason === "proof test passed on the old code"
        )
    ).toBe(true);
  });

  it("sends the coder back without running tests when a try repeats an earlier diff", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 2 });
    h.workspace.diffText = (item) => validDiff(item.file);
    h.workspace.onRun = (_item, command) => {
      h.workspace.runResult =
        command === "npm test"
          ? { exitCode: 1, stdout: "", stderr: "test boom", timedOut: false }
          : { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";
    const stuck =
      "this is the same change as try 1, which failed because: npm test failed (exit 1): test boom; take a different approach";

    expect(result.needsYou).toEqual([itemId]);
    expect(h.coder.calls).toHaveLength(3);
    expect(h.coder.calls[1]?.findings).toEqual(["npm test failed (exit 1): test boom"]);
    expect(h.coder.calls[2]?.findings).toEqual([stuck]);
    expect(h.workspace.runCalls.map((call) => call.command)).toEqual([
      "npm run lint",
      "npm test"
    ]);
    const needsYou = h.ledger.read().find((event) => event.kind === "item.needs-you");
    expect(needsYou?.data?.reason).toBe(`the crew was stuck on: ${stuck}`);
  });

  it("detects a repeated diff after a restart between tries", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 1 });
    h.workspace.diffText = (item) => validDiff(item.file);
    h.workspace.onRun = (_item, command) => {
      h.workspace.runResult =
        command === "npm test"
          ? { exitCode: 1, stdout: "", stderr: "test boom", timedOut: false }
          : { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    };
    const originalUpdate = h.queue.update.bind(h.queue);
    let killed = false;
    h.queue.update = (id, patch) => {
      if (!killed && patch.attempts === 2) {
        killed = true;
        throw new Error("killed before attempt bump");
      }
      return originalUpdate(id, patch);
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await expect(crew.run(h.runId)).rejects.toThrow(/killed before attempt bump/);
    const itemId = "javascript-s7773-src-lib-a-js";
    expect(h.coder.calls).toHaveLength(1);
    expect(h.queue.get(itemId)?.attempts).toBe(1);
    h.queue.update = originalUpdate;

    const resumed = await createCrew(h.deps, crewOptions(h, 1)).resume(h.runId);
    const stuck =
      "this is the same change as try 1, which failed because: npm test failed (exit 1): test boom; take a different approach";
    expect(resumed.needsYou).toEqual([itemId]);
    expect(h.coder.calls).toHaveLength(2);
    expect(h.coder.calls[1]?.findings).toEqual(["npm test failed (exit 1): test boom"]);
    expect(h.workspace.runCalls.map((call) => call.command)).toEqual([
      "npm run lint",
      "npm test"
    ]);
    const guardFinished = h.ledger
      .read()
      .find(
        (event) =>
          event.kind === "step.finished" &&
          event.step === "guard" &&
          event.itemId === itemId &&
          event.attempt === 2
      );
    expect(guardFinished?.data?.ok).toBe(false);
    expect(guardFinished?.data?.findings).toEqual([stuck]);
    const needsYou = h.ledger.read().find((event) => event.kind === "item.needs-you");
    expect(needsYou?.data?.reason).toBe(stuck);
  });

  it("says the crew was stuck when the final try fails for the same reason as the one before", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 1 });
    h.workspace.onRun = (_item, command) => {
      h.workspace.runResult =
        command === "npm test"
          ? { exitCode: 1, stdout: "", stderr: "same failure", timedOut: false }
          : { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";

    expect(result.needsYou).toEqual([itemId]);
    expect(h.coder.calls).toHaveLength(2);
    expect(h.queue.get(itemId)?.reason).toBe(
      "the crew was stuck on: npm test failed (exit 1): same failure"
    );
  });

  it("does not say the crew was stuck when the final try fails for a different reason", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 1 });
    let testRuns = 0;
    h.workspace.onRun = (_item, command) => {
      if (command === "npm test") {
        testRuns += 1;
        h.workspace.runResult = {
          exitCode: 1,
          stdout: "",
          stderr: testRuns === 1 ? "first failure" : "second failure",
          timedOut: false
        };
      } else {
        h.workspace.runResult = { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
      }
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";

    expect(result.needsYou).toEqual([itemId]);
    expect(h.queue.get(itemId)?.reason).toBe("npm test failed (exit 1): second failure");
  });

  it("tells the coder what a reported-bug proof test must show when it passes on the old code", async () => {
    const h = setupHarness({ issues: defaultIssues(), retries: 1 });
    h.config.proof = {
      rules: [REPORTED_BUG_RULE],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    h.config.reports = [
      {
        number: 3854,
        project: "mathjs",
        title: "mode gives the wrong answer for words like constructor",
        file: "src/lib/a.js",
        symptom:
          "math.mode(['constructor', 'constructor', 'x']) returns ['x'] instead of ['constructor']."
      }
    ];
    const proofReady = new Set<string>();
    h.workspace.proofExists = (item) => proofReady.has(item.id);
    h.coder.onFix = (request) => {
      proofReady.add(request.item.id);
    };
    h.workspace.proofRunResult = () => ({
      exitCode: 0,
      stdout: "old passed",
      stderr: "",
      timedOut: false
    });
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    const itemId = "reported-bug-3854";

    expect(result.needsYou).toEqual([itemId]);
    expect(h.coder.calls).toHaveLength(2);
    const finding = h.coder.calls[1]?.findings.join(" ") ?? "";
    expect(finding).toContain("proof test passed on the old code");
    expect(finding).toContain("assert the correct value on the exact input in the report");
    expect(finding).toContain("['x']");
    expect(finding).toContain("['constructor']");
  });

  it("takes proof items first from an old queue file, then keeps the stored order", async () => {
    const issues: SonarIssue[] = [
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
        rule: "javascript:S7773",
        file: "src/lib/b.js",
        line: 1,
        message: "use Number",
        status: "OPEN"
      },
      {
        key: "k3",
        rule: "javascript:S8786",
        file: "src/lib/c.js",
        line: 1,
        message: "use ??=",
        status: "OPEN"
      }
    ];
    const h = setupHarness({ issues });
    writeFileSync(join(h.repo, "src", "lib", "c.js"), "const value = 1;\n");
    h.config.rules.allow = ["javascript:S7773", "javascript:S8786"];
    h.config.proof = {
      rules: ["javascript:S8786"],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    h.workspace.proofExists = () => false;
    h.coder.result.summary = "fixed\nNO-PROOF: cannot observe from outside";
    const oldItems: Item[] = [
      {
        id: "javascript-s7773-src-lib-a-js",
        rule: "javascript:S7773",
        file: "src/lib/a.js",
        issueKeys: ["k1"],
        messages: [{ line: 1, message: "use Number" }],
        status: "queued",
        attempts: 0
      },
      {
        id: "javascript-s7773-src-lib-b-js",
        rule: "javascript:S7773",
        file: "src/lib/b.js",
        issueKeys: ["k2"],
        messages: [{ line: 1, message: "use Number" }],
        status: "queued",
        attempts: 0
      },
      {
        id: "javascript-s8786-src-lib-c-js",
        rule: "javascript:S8786",
        file: "src/lib/c.js",
        issueKeys: ["k3"],
        messages: [{ line: 1, message: "use ??=" }],
        status: "queued",
        attempts: 0
      }
    ];
    mkdirSync(join(h.root, "state"), { recursive: true });
    writeFileSync(join(h.root, "state", "queue.json"), JSON.stringify({ items: oldItems }));
    h.deps.queue = openQueue(join(h.root, "state"));

    const crew = createCrew(h.deps, crewOptions(h, 3));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual([
      "javascript-s8786-src-lib-c-js",
      "javascript-s7773-src-lib-a-js",
      "javascript-s7773-src-lib-b-js"
    ]);
  });

  it("resumes after a kill between the old-code check and the new-code check", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.proof = {
      rules: ["javascript:S7773"],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    h.workspace.proofExists = () => true;
    const itemId = "javascript-s7773-src-lib-a-js";
    const proofFile = `test/proof/${itemId}.test.js`;
    const proofCommand = `node --test ${proofFile}`;
    let killed = false;
    const originalRun = h.workspace.run.bind(h.workspace);
    h.workspace.run = async (item, command) => {
      if (!killed && command === proofCommand) {
        killed = true;
        mkdirSync(join(h.root, "state"), { recursive: true });
        writeFileSync(join(h.root, "state", "STOP"), "stop\n");
        throw Object.assign(new Error("HTTP 503 simulated kill"), { status: 503 });
      }
      return originalRun(item, command);
    };

    const crew = createCrew(h.deps, crewOptions(h, 1));
    const first = await crew.run(h.runId);
    expect(first.stopped).toBe(true);
    expect(first.merged).toEqual([]);
    expect(h.workspace.runProofCalls).toEqual([{ itemId, command: proofCommand }]);
    expect(
      h.ledger
        .read()
        .some((event) => event.kind === "step.finished" && event.step === "test" && event.itemId === itemId)
    ).toBe(false);

    rmSync(join(h.root, "state", "STOP"), { force: true });
    const resumed = await crew.resume(h.runId);
    expect(resumed.merged).toEqual([itemId]);
    expect(h.workspace.prepareProofCalls).toEqual([itemId, itemId]);
    expect(h.workspace.runProofCalls).toEqual([
      { itemId, command: proofCommand },
      { itemId, command: proofCommand },
      { itemId, command: proofCommand }
    ]);
    expect(h.workspace.runCalls).toEqual([
      { itemId, command: proofCommand },
      { itemId, command: "npm run lint" },
      { itemId, command: "npm test" }
    ]);
    expect(h.workspace.cleanupProofCalls).toEqual([itemId, itemId]);
    const testFinished = h.ledger
      .read()
      .find((event) => event.kind === "step.finished" && event.step === "test" && event.itemId === itemId);
    expect(testFinished?.data?.proof).toMatchObject({ failedOnOld: true, passedOnNew: true });
  });

  it("marks an item needs-you without a PR when commit is refused", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.workspace.commit = async () => {
      throw new RefusedError("refusing to commit: files changed after the guard: src/lib/a.js");
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";

    expect(result.merged).toEqual([]);
    expect(result.needsYou).toEqual([itemId]);
    expect(h.queue.get(itemId)?.status).toBe("needs-you");
    expect(h.queue.get(itemId)?.reason).toContain("files changed after the guard");
    expect(h.forge.createCalls).toEqual([]);
    expect(h.workspace.pushCalls).toEqual([]);
  });

  it("passes the investigator brief to the coder on attempt 1 and on a retry", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 1, investigator: true });
    let guardCalls = 0;
    h.workspace.diffText = (item) => {
      guardCalls += 1;
      return guardCalls === 1 ? badDiff() : validDiff(item.file);
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.investigator.calls).toHaveLength(1);
    expect(h.coder.calls).toHaveLength(2);
    expect(h.coder.calls[0]?.brief).toEqual(DEFAULT_BRIEF);
    expect(h.coder.calls[1]?.brief).toEqual(DEFAULT_BRIEF);
    const investigateFinished = h.ledger
      .read()
      .find((event) => event.kind === "step.finished" && event.step === "investigate");
    expect(investigateFinished?.data?.investigator).toMatchObject({
      mode: "agent",
      modelCalls: 2,
      toolCalls: 1,
      durationMs: 5
    });
  });

  it("falls back to plain investigation when the agent returns ok false", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], investigator: true });
    h.investigator.result = {
      ok: false,
      reason: "model unavailable\nsecond line",
      modelCalls: 1,
      toolCalls: 0,
      durationMs: 7,
      usage: { inputTokens: 50, cachedInputTokens: 5, outputTokens: 10, costInr: 0.005 }
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.coder.calls).toHaveLength(1);
    expect(h.coder.calls[0]?.brief).toBeUndefined();
    const finished = h.ledger
      .read()
      .find((event) => event.kind === "step.finished" && event.step === "investigate");
    expect(finished?.data?.ok).toBe(true);
    expect(finished?.data?.brief).toBeUndefined();
    expect(finished?.data?.investigator).toMatchObject({
      mode: "plain",
      modelCalls: 1,
      toolCalls: 0,
      durationMs: 7,
      reason: "model unavailable second line"
    });
    expect(finished?.data?.usage).toEqual({
      inputTokens: 50,
      cachedInputTokens: 5,
      outputTokens: 10,
      costInr: 0.005
    });
  });

  it("falls back to plain investigation when the agent throws and redacts the reason", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], investigator: true });
    const token = `ghp_${"a".repeat(36)}`;
    h.investigator.error = new Error(`boom ${token}\nnext line`);
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.coder.calls).toHaveLength(1);
    expect(h.coder.calls[0]?.brief).toBeUndefined();
    const finished = h.ledger
      .read()
      .find((event) => event.kind === "step.finished" && event.step === "investigate");
    const investigator = finished?.data?.investigator as Record<string, unknown>;
    expect(investigator.mode).toBe("plain");
    expect(String(investigator.reason)).toContain("boom");
    expect(String(investigator.reason)).toContain("[redacted]");
    expect(String(investigator.reason)).not.toContain(token);
    expect(String(investigator.reason)).not.toContain("\n");
  });

  it("falls back to plain investigation when workspace.prepare throws during investigate", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], investigator: true });
    const originalPrepare = h.workspace.prepare.bind(h.workspace);
    let prepareCalls = 0;
    h.workspace.prepare = async (item) => {
      prepareCalls += 1;
      if (prepareCalls === 1) throw new Error("worktree prepare failed");
      return originalPrepare(item);
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.investigator.calls).toHaveLength(0);
    expect(h.coder.calls).toHaveLength(1);
    expect(h.coder.calls[0]?.brief).toBeUndefined();
    const finished = h.ledger
      .read()
      .find((event) => event.kind === "step.finished" && event.step === "investigate");
    expect(finished?.data?.investigator).toMatchObject({
      mode: "plain",
      modelCalls: 0,
      toolCalls: 0,
      reason: "worktree prepare failed"
    });
  });

  it("reuses a finished investigate brief on resume without calling the investigator again", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], investigator: true });
    const item = issuesToItems(defaultIssues(), h.config)[0]!;
    h.queue.save({ ...item, status: "active", attempts: 1 });
    h.ledger.append({
      ts: "2026-01-01T00:00:00.000Z",
      runId: h.runId,
      agent: "dispatcher",
      kind: "crew.started"
    });
    h.ledger.append({
      ts: "2026-01-01T00:00:01.000Z",
      runId: h.runId,
      itemId: item.id,
      attempt: 1,
      agent: "investigator",
      kind: "step.finished",
      step: "investigate",
      data: {
        ok: true,
        issueKeys: item.issueKeys,
        lessons: [],
        brief: DEFAULT_BRIEF,
        investigator: { mode: "agent", modelCalls: 2, toolCalls: 1, durationMs: 5 }
      }
    });
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual([item.id]);
    expect(h.investigator.calls).toHaveLength(0);
    expect(h.coder.calls).toHaveLength(1);
    expect(h.coder.calls[0]?.brief).toEqual(DEFAULT_BRIEF);
    const investigateFinished = h.ledger
      .read()
      .filter((event) => event.kind === "step.finished" && event.step === "investigate");
    expect(investigateFinished).toHaveLength(1);
  });

  it("does not let a brief naming other files change what the guard allows", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 0, investigator: true });
    h.investigator.result = {
      ...h.investigator.result,
      brief: {
        wrong: "Change src/lib/b.js too",
        cause: "shared helper",
        rootCause: "shared helper",
        files: [{ path: "src/lib/b.js", reason: "shared helper" }],
        mustNotChange: ["package.json"],
        tests: ["test/other.test.js"],
        risk: "high",
        riskReason: "touches other files"
      }
    };
    h.workspace.diffText = () => badDiff();
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual([]);
    expect(result.needsYou).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.coder.calls).toHaveLength(1);
    expect(h.coder.calls[0]?.brief?.mustNotChange).toEqual(["package.json"]);
    const guardFinished = h.ledger
      .read()
      .find((event) => event.kind === "step.finished" && event.step === "guard");
    expect(guardFinished?.data?.ok).toBe(false);
    expect((guardFinished?.data?.findings as string[]).join(" ")).toContain("file outside item");
  });

  it("finishes the night normally while triage hangs", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.triage = { repo: "josdejong/mathjs", label: "bug", max: 60 };
    const triage = new FakeTriage();
    triage.hang = true;
    h.deps.triage = triage;

    const result = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(triage.batchCalls).toHaveLength(1);
    expect(existsSync(join(h.runDir, "MORNING.md"))).toBe(true);
  });

  it("never starts a fix for a ready triage report", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.triage = { repo: "josdejong/mathjs", label: "bug", max: 60 };
    const triage = new FakeTriage();
    h.deps.triage = triage;

    const result = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.queue.list().some((item) => item.id === "reported-bug-9999")).toBe(false);
    expect(h.coder.calls).toHaveLength(1);
    expect(h.ledger.read().some((event) => event.kind === "triage.finished")).toBe(true);
  });

  it("logs a note and carries on when triage reports cannot be read", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.triage = { repo: "josdejong/mathjs", label: "bug", max: 60 };
    const triage = new FakeTriage();
    triage.listError = new Error("HTTP 503");
    h.deps.triage = triage;

    const result = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(
      h.ledger
        .read()
        .some(
          (event) =>
            event.kind === "triage.note" && String(event.data?.reason).includes("could not read bug reports")
        )
    ).toBe(true);
  });

  it("counts triage usage in the morning report totals", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.triage = { repo: "josdejong/mathjs", label: "bug", max: 60 };
    h.deps.triage = new FakeTriage();

    await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);

    const markdown = writeMorningReport(h.runDir);
    expect(markdown).toContain("- Input tokens: 110");
    expect(markdown).toContain("- Cached input tokens: 11");
    expect(markdown).toContain("- Output tokens: 22");
    expect(markdown).toContain("- Cost: 0.02 INR");
  });

  it("counts the investigate usage in the morning report totals", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], investigator: true });
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await crew.run(h.runId);

    const markdown = writeMorningReport(h.runDir);
    expect(markdown).toContain("- Input tokens: 110");
    expect(markdown).toContain("- Cached input tokens: 11");
    expect(markdown).toContain("- Output tokens: 22");
    expect(markdown).toContain("- Cost: 0.02 INR");
  });

  it("logs crew.start-failed instead of crew.stopped when the start check fails and resumes the same run", async () => {
    const h = setupHarness({ issues: defaultIssues() });
    const originalAppend = h.ledger.append.bind(h.ledger);
    let killed = false;
    h.ledger.append = (event) => {
      if (!killed && event.kind === "crew.stopped") {
        killed = true;
        throw new Error("killed before stop");
      }
      originalAppend(event);
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await expect(crew.run(h.runId)).rejects.toThrow(/killed before stop/);
    expect(h.ledger.read().some((event) => event.kind === "crew.stopped")).toBe(false);
    expect(existsSync(join(h.runDir, "checkpoints.jsonl"))).toBe(true);
    h.ledger.append = originalAppend;

    h.forge.getRepo = async () => {
      throw new Error("network down");
    };
    const crew2 = createCrew(h.deps, crewOptions(h, 1));
    await expect(crew2.run(h.runId)).rejects.toThrow(/network down/);
    const afterFail = h.ledger.read();
    expect(afterFail.some((event) => event.kind === "crew.start-failed")).toBe(true);
    expect(afterFail.some((event) => event.kind === "crew.stopped")).toBe(false);

    h.forge.getRepo = async () => ({
      owner: "rajj28",
      name: "express",
      fork: true,
      parent: { owner: "expressjs", name: "express" },
      defaultBranch: "master"
    });
    const crew3 = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew3.run(h.runId);
    expect(result.runId).toBe(h.runId);
    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    expect(h.forge.mergeCalls).toHaveLength(1);
    expect(h.ledger.read().some((event) => event.kind === "crew.resumed")).toBe(true);
  });

  it("waits for the network at the start and then runs the night", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    let failures = 0;
    const originalGetRepo = h.forge.getRepo.bind(h.forge);
    h.forge.getRepo = async () => {
      failures += 1;
      if (failures <= 2) {
        throw Object.assign(new Error("fetch failed"), { code: "ECONNREFUSED" });
      }
      return originalGetRepo();
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);

    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    const events = h.ledger.read();
    expect(events.filter((event) => event.kind === "crew.started")).toHaveLength(1);
    expect(events.some((event) => event.kind === "crew.start-failed")).toBe(false);
    const waits = events.filter((event) => event.kind === "service.waiting");
    expect(waits).toHaveLength(2);
    expect(waits.map((event) => event.data?.waitMs)).toEqual([30000, 60000]);
    expect(waits.every((event) => event.itemId === undefined && event.agent === "dispatcher")).toBe(true);
    expect(waits.map((event) => event.data?.service)).toEqual(["github", "github"]);
    const recovered = events.filter((event) => event.kind === "service.recovered");
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.data).toMatchObject({ service: "github", waits: 2, waitedMs: 90000 });
  });

  it("fails the start when STOP appears during the network wait", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.forge.getRepo = async () => {
      throw Object.assign(new Error("fetch failed"), { code: "ECONNREFUSED" });
    };
    let stopWritten = false;
    const sleep = async (ms: number): Promise<void> => {
      await h.sleep(ms);
      if (!stopWritten) {
        stopWritten = true;
        mkdirSync(join(h.root, "state"), { recursive: true });
        writeFileSync(join(h.root, "state", "STOP"), "stop\n");
      }
    };
    const crew = createCrew(h.deps, { ...crewOptions(h, 1), sleep });
    await expect(crew.run(h.runId)).rejects.toThrow(/fetch failed/);
    const events = h.ledger.read();
    expect(events.some((event) => event.kind === "crew.start-failed")).toBe(true);
    expect(events.some((event) => event.kind === "crew.started")).toBe(false);
    expect(events.filter((event) => event.kind === "service.waiting")).toHaveLength(1);
  });

  it("logs crew.started with the before count when resuming after a kill during the opening scan", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.config.sonar.scan = "crew";
    const originalAppend = h.ledger.append.bind(h.ledger);
    let killed = false;
    h.ledger.append = (event) => {
      if (!killed && event.kind === "scan.finished") {
        killed = true;
        throw new Error("killed during scan");
      }
      originalAppend(event);
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await expect(crew.run(h.runId)).rejects.toThrow(/killed during scan/);
    const before = h.ledger.read();
    expect(before.some((event) => event.kind === "crew.started")).toBe(false);
    expect(before.some((event) => event.kind === "scan.started")).toBe(true);
    h.ledger.append = originalAppend;

    const crew2 = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew2.resume(h.runId);
    expect(result.merged).toEqual(["javascript-s7773-src-lib-a-js"]);
    const started = h.ledger.read().find((event) => event.kind === "crew.started");
    expect(started?.data).toMatchObject({ sonarBefore: 1, sonarBeforeAll: 1 });
    const report = readFileSync(join(h.runDir, "MORNING.md"), "utf8");
    expect(report).not.toContain("before not recorded");
  });

  it("reconciles a merged item in the queue before the item limit stops the loop", async () => {
    const h = setupHarness({ issues: defaultIssues() });
    const originalUpdate = h.queue.update.bind(h.queue);
    let killed = false;
    h.queue.update = (id, patch) => {
      if (!killed && patch.status === "merged") {
        killed = true;
        throw new Error("killed before queue update");
      }
      return originalUpdate(id, patch);
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await expect(crew.run(h.runId)).rejects.toThrow(/killed before queue update/);
    const itemId = "javascript-s7773-src-lib-a-js";
    expect(h.queue.get(itemId)?.status).toBe("active");
    expect(
      h.ledger.read().some((event) => event.kind === "item.merged" && event.itemId === itemId)
    ).toBe(true);
    h.queue.update = originalUpdate;

    const crew2 = createCrew(h.deps, crewOptions(h, 1));
    const resumed = await crew2.resume(h.runId);
    expect(resumed.merged).toEqual([itemId]);
    expect(h.queue.get(itemId)?.status).toBe("merged");
    expect(h.forge.mergeCalls).toHaveLength(1);

    const crew3 = createCrew(h.deps, crewOptions(h, 2));
    const next = await crew3.resume(h.runId);
    expect(next.merged).toEqual([itemId, "javascript-s6861-src-lib-b-js"]);
    expect(h.forge.mergeCalls).toHaveLength(2);
    expect(
      h.ledger
        .read()
        .filter((event) => event.kind === "item.merged" && event.itemId === itemId)
    ).toHaveLength(1);
  });

  it("keeps the retry findings and logs one handoff when killed between the handoff and the attempt bump", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 1 });
    h.workspace.diffText = () => badDiff();
    const originalUpdate = h.queue.update.bind(h.queue);
    let killed = false;
    h.queue.update = (id, patch) => {
      if (!killed && patch.attempts === 2) {
        killed = true;
        throw new Error("killed before attempt bump");
      }
      return originalUpdate(id, patch);
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await expect(crew.run(h.runId)).rejects.toThrow(/killed before attempt bump/);
    const itemId = "javascript-s7773-src-lib-a-js";
    expect(h.queue.get(itemId)?.attempts).toBe(1);
    const handoffsBefore = h.ledger
      .read()
      .filter(
        (event) =>
          event.kind === "handoff" &&
          event.itemId === itemId &&
          event.to === "coder" &&
          event.attempt === 2
      );
    expect(handoffsBefore).toHaveLength(1);
    h.queue.update = originalUpdate;

    const crew2 = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew2.resume(h.runId);
    expect(result.needsYou).toEqual([itemId]);
    expect(h.coder.calls).toHaveLength(2);
    expect(h.coder.calls[1]?.findings.join(" ")).toContain("file outside item");
    const handoffsAfter = h.ledger
      .read()
      .filter(
        (event) =>
          event.kind === "handoff" &&
          event.itemId === itemId &&
          event.to === "coder" &&
          event.attempt === 2
      );
    expect(handoffsAfter).toHaveLength(1);
  });

  it("does not repeat a failed test step after a crash before the next attempt is saved", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 1 });
    const itemId = "javascript-s7773-src-lib-a-js";
    const originalRun = h.workspace.run.bind(h.workspace);
    let testRuns = 0;
    h.workspace.run = async (item, command, timeoutMs, env) => {
      if (command === "npm test") {
        testRuns += 1;
        h.workspace.runResult =
          testRuns === 1
            ? { exitCode: 1, stdout: "", stderr: "test failed", timedOut: false }
            : { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
      } else {
        h.workspace.runResult = { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
      }
      return originalRun(item, command, timeoutMs, env);
    };
    const originalUpdate = h.queue.update.bind(h.queue);
    let killed = false;
    h.queue.update = (id, patch) => {
      if (!killed && patch.attempts === 2) {
        killed = true;
        throw new Error("killed before attempt bump");
      }
      return originalUpdate(id, patch);
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await expect(crew.run(h.runId)).rejects.toThrow(/killed before attempt bump/);
    expect(h.queue.get(itemId)?.attempts).toBe(1);
    const failedBefore = h.ledger
      .read()
      .filter((event) => event.kind === "step.finished" && event.itemId === itemId && event.step === "test");
    expect(failedBefore).toHaveLength(1);
    expect(failedBefore[0]?.data?.ok).toBe(false);
    expect(h.workspace.runCalls.filter((call) => call.command === "npm test")).toHaveLength(1);
    h.queue.update = originalUpdate;

    const crew2 = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew2.resume(h.runId);

    expect(result.merged).toEqual([itemId]);
    expect(h.coder.calls).toHaveLength(2);
    expect(h.coder.calls[1]?.findings.join(" ")).toContain("npm test failed (exit 1): test failed");
    const testFinished = h.ledger
      .read()
      .filter((event) => event.kind === "step.finished" && event.itemId === itemId && event.step === "test");
    expect(testFinished.filter((event) => event.attempt === 1)).toHaveLength(1);
    expect(testFinished.filter((event) => event.attempt === 2)).toHaveLength(1);
    expect(h.workspace.runCalls.filter((call) => call.command === "npm test")).toHaveLength(2);
  });

  it("does not repeat a failed gate step after a crash before the next attempt is saved", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 1 });
    const itemId = "javascript-s7773-src-lib-a-js";
    h.forge.checkConclusion = "failure";
    h.sonar.pullRequestFindingsResult = {
      issues: [
        {
          key: "k9",
          rule: "javascript:S1234",
          file: "src/lib/a.js",
          line: 7,
          message: "Fix this",
          status: "OPEN"
        }
      ],
      conditions: []
    };
    const originalUpdate = h.queue.update.bind(h.queue);
    let killed = false;
    h.queue.update = (id, patch) => {
      if (!killed && patch.attempts === 2) {
        killed = true;
        throw new Error("killed before attempt bump");
      }
      return originalUpdate(id, patch);
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await expect(crew.run(h.runId)).rejects.toThrow(/killed before attempt bump/);
    expect(h.queue.get(itemId)?.attempts).toBe(1);
    const failedBefore = h.ledger
      .read()
      .filter((event) => event.kind === "step.finished" && event.itemId === itemId && event.step === "gate");
    expect(failedBefore).toHaveLength(1);
    expect(failedBefore[0]?.data?.ok).toBe(false);
    const checkCallsBefore = h.forge.listCheckRunsCalls.length;
    h.queue.update = originalUpdate;
    h.forge.checkConclusion = "success";

    const crew2 = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew2.resume(h.runId);

    expect(result.merged).toEqual([itemId]);
    expect(h.coder.calls).toHaveLength(2);
    expect(h.coder.calls[1]?.findings).toContain("SonarQube check concluded failure");
    expect(h.coder.calls[1]?.findings).toContain("New issue javascript:S1234 at src/lib/a.js:7: Fix this");
    const gateFinished = h.ledger
      .read()
      .filter((event) => event.kind === "step.finished" && event.itemId === itemId && event.step === "gate");
    expect(gateFinished.filter((event) => event.attempt === 1)).toHaveLength(1);
    expect(gateFinished.filter((event) => event.attempt === 2)).toHaveLength(1);
    expect(h.forge.listCheckRunsCalls.length).toBe(checkCallsBefore + 1);
  });

  it("does not repeat a capped failed code step after a crash and counts its usage once", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 1 });
    const itemId = "javascript-s7773-src-lib-a-js";
    const usage = { inputTokens: 100, cachedInputTokens: 20, outputTokens: 10, costInr: 0.001675 };
    h.coder.resultFor = (request) => {
      if (request.attempt === 1) {
        return {
          ok: false,
          summary: "Tirion exited with code 1 after 420 s without a result",
          changedFiles: [],
          serviceProblem: true,
          service: "tirion",
          reason: "Tirion exited with code 1 after 420 s without a result",
          usage
        };
      }
      return { ok: true, summary: "fixed", changedFiles: [request.item.file] };
    };
    const originalUpdate = h.queue.update.bind(h.queue);
    let killed = false;
    h.queue.update = (id, patch) => {
      if (!killed && patch.attempts === 2) {
        killed = true;
        throw new Error("killed before attempt bump");
      }
      return originalUpdate(id, patch);
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await expect(crew.run(h.runId)).rejects.toThrow(/killed before attempt bump/);
    expect(h.queue.get(itemId)?.attempts).toBe(1);
    expect(h.coder.calls).toHaveLength(4);
    const failedBefore = h.ledger
      .read()
      .filter((event) => event.kind === "step.finished" && event.itemId === itemId && event.step === "code");
    expect(failedBefore).toHaveLength(1);
    expect(failedBefore[0]?.data).toMatchObject({ ok: false, usage });
    expect(h.ledger.read().filter((event) => event.kind === "service.waiting")).toHaveLength(3);
    h.queue.update = originalUpdate;

    const crew2 = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew2.resume(h.runId);

    expect(result.merged).toEqual([itemId]);
    expect(h.coder.calls).toHaveLength(5);
    const codeFinished = h.ledger
      .read()
      .filter((event) => event.kind === "step.finished" && event.itemId === itemId && event.step === "code");
    expect(codeFinished.filter((event) => event.attempt === 1)).toHaveLength(1);
    expect(codeFinished.filter((event) => event.attempt === 2)).toHaveLength(1);
    expect(h.ledger.read().filter((event) => event.kind === "service.waiting")).toHaveLength(3);
    const markdown = writeMorningReport(h.runDir);
    expect(markdown).toContain("- Input tokens: 400");
    expect(markdown).toContain("- Cached input tokens: 80");
    expect(markdown).toContain("- Output tokens: 40");
    expect(markdown).toContain("- Cost: 0.01 INR");
  });

  it("strips trailing slashes from the Sonar host in the gate link", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], retries: 0 });
    h.config.sonar.hostUrl = "https://sonarcloud.io///";
    await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);
    const gateEvent = h.ledger
      .read()
      .find((event) => event.kind === "step.finished" && event.step === "gate");
    expect(String(gateEvent?.data?.gateUrl)).toBe(
      "https://sonarcloud.io/project/issues?id=rajj28_express"
    );
  });

  it("queues reported bugs first in config order and does not add them again after a restart", async () => {
    const h = setupHarness({ issues: defaultIssues() });
    h.config.proof = {
      rules: [REPORTED_BUG_RULE],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    h.config.reports = [
      {
        number: 3829,
        project: "mathjs",
        title: "isPrime calls some large composite numbers prime",
        file: "src/lib/a.js",
        symptom: "math.isPrime returns true for a composite."
      },
      {
        number: 3854,
        project: "mathjs",
        title: "mode gives the wrong answer for words like constructor",
        file: "src/lib/b.js",
        symptom: "math.mode returns the wrong word."
      }
    ];
    const proofReady = new Set<string>();
    h.workspace.proofExists = (item) => proofReady.has(item.id);
    h.coder.onFix = (request) => {
      proofReady.add(request.item.id);
    };
    const expectedIds = [
      "reported-bug-3829",
      "reported-bug-3854",
      "javascript-s7773-src-lib-a-js",
      "javascript-s6861-src-lib-b-js"
    ];

    const first = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);
    expect(first.merged).toEqual(["reported-bug-3829"]);
    expect(h.queue.list().map((item) => item.id)).toEqual(expectedIds);

    h.sonar.listIssues = async () => {
      throw new Error("sonar down");
    };
    const resumed = await createCrew(h.deps, crewOptions(h, 2)).resume(h.runId);
    expect(resumed.merged).toEqual(["reported-bug-3829", "reported-bug-3854"]);
    expect(h.queue.list().map((item) => item.id)).toEqual(expectedIds);
    expect(
      h.ledger
        .read()
        .some(
          (event) =>
            event.kind === "handoff" &&
            event.to === "dispatcher" &&
            typeof event.data?.error === "string"
        )
    ).toBe(true);
  });

  it("adds reported bugs even when SonarQube cannot be read", async () => {
    const h = setupHarness({ issues: defaultIssues() });
    h.config.proof = {
      rules: [REPORTED_BUG_RULE],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    h.config.reports = [
      {
        number: 3829,
        project: "mathjs",
        title: "isPrime calls some large composite numbers prime",
        file: "src/lib/a.js",
        symptom: "math.isPrime returns true for a composite."
      }
    ];
    const proofReady = new Set<string>();
    h.workspace.proofExists = (item) => proofReady.has(item.id);
    h.coder.onFix = (request) => {
      proofReady.add(request.item.id);
    };
    h.sonar.listIssues = async () => {
      throw new Error("sonar down");
    };

    const result = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);
    expect(result.merged).toEqual(["reported-bug-3829"]);
    expect(h.queue.list()[0]?.id).toBe("reported-bug-3829");
  });

  it("merges a reported bug with a proof and writes no issue links", async () => {
    const h = setupHarness({ issues: defaultIssues() });
    h.config.proof = {
      rules: [REPORTED_BUG_RULE],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    h.config.reports = [
      {
        number: 3829,
        project: "mathjs",
        title: "isPrime calls some large composite numbers prime",
        file: "src/lib/a.js",
        symptom: "math.isPrime returns true for a composite."
      }
    ];
    const proofReady = new Set<string>();
    h.workspace.proofExists = (item) => proofReady.has(item.id);
    h.coder.onFix = (request) => {
      proofReady.add(request.item.id);
    };

    const result = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);
    const itemId = "reported-bug-3829";
    const title = "Fix reported bug 3829: isPrime calls some large composite numbers prime";

    expect(result.merged).toEqual([itemId]);
    expect(h.sonar.getIssueCalls).toEqual([]);
    expect(h.coder.calls).toHaveLength(1);
    expect(h.coder.calls[0]?.item.rule).toBe(REPORTED_BUG_RULE);
    expect(h.coder.calls[0]?.item.messages).toEqual([
      {
        line: 0,
        message:
          "isPrime calls some large composite numbers prime. math.isPrime returns true for a composite."
      }
    ]);
    expect(h.workspace.commitMessages).toEqual([{ itemId, message: title }]);
    const created = h.forge.createCalls[0];
    expect(created?.title).toBe(title);
    expect(created?.branch).not.toContain("#");
    expect(created?.body).toContain("Reported by a user of mathjs, report number 3829");
    expect(created?.body).toContain("## Proof");
    expect(created?.body).toContain("Test file: `test/proof/reported-bug-3829.test.js`");
    expect(created?.body).not.toContain("SonarQube findings");
    for (const text of [title, created?.branch ?? "", created?.body ?? ""]) {
      expect(text).not.toContain("#3829");
      expect(text).not.toContain("mathjs/mathjs#3829");
      expect(text).not.toMatch(/github\.com\/[^\s)]+\/issues\/3829/);
    }
    const merged = h.ledger.read().find((event) => event.kind === "item.merged");
    expect(merged?.data?.issueKeys).toEqual([]);
    expect(merged?.data?.reportLabel).toBe(
      "Reported bug 3829: isPrime calls some large composite numbers prime"
    );
    const report = readFileSync(join(h.runDir, "MORNING.md"), "utf8");
    expect(report).toContain("Reported bug 3829: isPrime calls some large composite numbers prime");
    expect(report).not.toContain("SonarQube said");
    expect(report).not.toContain("undefined");
  });

  it("refuses NO-PROOF for a reported bug", async () => {
    const h = setupHarness({ issues: defaultIssues(), retries: 0 });
    h.config.proof = {
      rules: [REPORTED_BUG_RULE],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    h.config.reports = [
      {
        number: 3829,
        project: "mathjs",
        title: "isPrime calls some large composite numbers prime",
        file: "src/lib/a.js",
        symptom: "math.isPrime returns true for a composite."
      }
    ];
    h.workspace.proofExists = () => false;
    h.coder.result.summary = "fixed\nNO-PROOF: cannot observe from outside";

    const result = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);
    const itemId = "reported-bug-3829";

    expect(result.merged).toEqual([]);
    expect(result.needsYou).toEqual([itemId]);
    expect(h.coder.calls).toHaveLength(1);
    expect(h.forge.createCalls).toEqual([]);
    const testFinished = h.ledger
      .read()
      .find((event) => event.kind === "step.finished" && event.step === "test");
    expect(testFinished?.data?.ok).toBe(false);
    expect(testFinished?.data?.findings).toEqual(["a reported bug needs a proof test"]);
    expect(h.queue.get(itemId)?.reason).toBe("a reported bug needs a proof test");
  });

  it("marks a reported bug already fixed on an earlier night as needs-you", async () => {
    const h = setupHarness({ issues: defaultIssues() });
    h.config.proof = {
      rules: [REPORTED_BUG_RULE],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    h.config.reports = [
      {
        number: 3829,
        project: "mathjs",
        title: "isPrime calls some large composite numbers prime",
        file: "src/lib/a.js",
        symptom: "math.isPrime returns true for a composite."
      }
    ];
    h.workspace.proofExists = () => true;

    const result = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);
    const itemId = "reported-bug-3829";

    expect(result.merged).toEqual([]);
    expect(result.needsYou).toEqual([itemId]);
    expect(h.coder.calls).toHaveLength(0);
    expect(h.sonar.getIssueCalls).toEqual([]);
    expect(h.forge.createCalls).toEqual([]);
    expect(h.queue.get(itemId)?.reason).toBe("already fixed on an earlier night");
  });

  it("carries on after a crash in the middle of a reported bug without repeating a finished step", async () => {
    const h = setupHarness({ issues: defaultIssues() });
    h.config.proof = {
      rules: [REPORTED_BUG_RULE],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    h.config.reports = [
      {
        number: 3829,
        project: "mathjs",
        title: "isPrime calls some large composite numbers prime",
        file: "src/lib/a.js",
        symptom: "math.isPrime returns true for a composite."
      }
    ];
    const proofReady = new Set<string>();
    h.workspace.proofExists = (item) => proofReady.has(item.id);
    h.coder.onFix = (request) => {
      proofReady.add(request.item.id);
      mkdirSync(join(h.root, "state"), { recursive: true });
      writeFileSync(join(h.root, "state", "STOP"), "stop\n");
    };

    const first = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);
    expect(first.stopped).toBe(true);
    expect(first.merged).toEqual([]);
    expect(h.coder.calls).toHaveLength(1);
    const finishedBefore = h.ledger
      .read()
      .filter((event) => event.kind === "step.finished")
      .map((event) => event.step);
    expect(finishedBefore).toContain("investigate");
    expect(finishedBefore).toContain("code");
    expect(finishedBefore).not.toContain("guard");

    rmSync(join(h.root, "state", "STOP"), { force: true });
    const resumed = await createCrew(h.deps, crewOptions(h, 1)).resume(h.runId);
    expect(resumed.merged).toEqual(["reported-bug-3829"]);
    expect(h.coder.calls).toHaveLength(1);
    const finished = h.ledger
      .read()
      .filter((event) => event.kind === "step.finished");
    const keys = finished.map((event) => `${event.itemId}:${event.attempt}:${event.step}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(h.queue.list().filter((item) => item.id === "reported-bug-3829")).toHaveLength(1);
  });
});

function setupReviewHarness(
  options: { retries?: number; reviewer?: boolean; investigator?: boolean } = {}
): Harness {
  const h = setupHarness({
    issues: [defaultIssues()[0]!],
    retries: options.retries ?? 2,
    investigator: options.investigator ?? true,
    reviewer: options.reviewer ?? true
  });
  h.config.proof = {
    rules: ["javascript:S7773"],
    file: "test/proof/{id}.test.js",
    command: "node --test {file}",
    hint: "Use node:test."
  };
  h.workspace.proofExists = () => true;
  const itemId = "javascript-s7773-src-lib-a-js";
  const proofFile = `test/proof/${itemId}.test.js`;
  const worktree = join(h.repo, ".worktrees", itemId);
  mkdirSync(join(worktree, "test", "proof"), { recursive: true });
  writeFileSync(join(worktree, proofFile), "assert.equal(1, 2);\n");
  return h;
}

describe("reviewer", () => {
  it("approves a real fix and records the verdict in the ledger, PR body and report", async () => {
    const h = setupReviewHarness();
    h.coder.result.summary = "CODER SUMMARY SHOULD NOT REACH REVIEWER";
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";
    const proofFile = `test/proof/${itemId}.test.js`;

    expect(result.merged).toEqual([itemId]);
    expect(h.reviewer.calls).toHaveLength(1);
    const request = h.reviewer.calls[0]!;
    expect(request.item.messages).toEqual([{ line: 1, message: "use Number" }]);
    expect(request.rootCause).toBe(DEFAULT_BRIEF.rootCause);
    expect(request.diff).toContain("+const value = 2;");
    expect(request.proofFile).toBe(proofFile);
    expect(request.proofTest).toContain("assert.equal(1, 2);");
    expect(JSON.stringify(request)).not.toContain("CODER SUMMARY SHOULD NOT REACH REVIEWER");

    const reviewFinished = h.ledger
      .read()
      .find(
        (event) =>
          event.kind === "step.finished" && event.step === "review" && event.itemId === itemId
      );
    expect(reviewFinished?.data).toMatchObject({
      ok: true,
      verdict: "approve",
      reason: "The fix is complete.",
      findings: [],
      reviewer: { mode: "agent", modelCalls: 2, toolCalls: 1, durationMs: 5 }
    });
    expect(reviewFinished?.data?.usage).toEqual({
      inputTokens: 100,
      cachedInputTokens: 10,
      outputTokens: 20,
      costInr: 0.01
    });

    const stepOrder = h.ledger
      .read()
      .filter((event) => event.kind === "step.finished" && event.itemId === itemId)
      .map((event) => event.step);
    expect(stepOrder).toEqual([
      "investigate",
      "code",
      "guard",
      "test",
      "review",
      "push",
      "pr",
      "gate",
      "merge"
    ]);

    const body = h.forge.createCalls[0]?.body ?? "";
    expect(body).toContain("Reviewer: approved");
    const report = readFileSync(join(h.runDir, "MORNING.md"), "utf8");
    expect(report).toContain("  Reviewer: approved");
    expect(report).toContain("- Sent back by the Reviewer: 0");
    expect(report).toContain("- Input tokens: 210");
    expect(report).toContain("- Cached input tokens: 21");
    expect(report).toContain("- Output tokens: 42");
    expect(report).toContain("- Cost: 0.03 INR");
  });

  it("sends a fix back once with the reviewer findings and approves the next try", async () => {
    const h = setupReviewHarness({ retries: 1 });
    let calls = 0;
    h.reviewer.resultFor = () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: true,
          verdict: "send-back",
          reason: "The fix misses a case.",
          findings: ["Input 0 still returns the wrong value at src/lib/a.js:1"],
          modelCalls: 1,
          toolCalls: 0,
          durationMs: 3
        };
      }
      return {
        ok: true,
        verdict: "approve",
        reason: "The fix is complete.",
        findings: [],
        modelCalls: 1,
        toolCalls: 0,
        durationMs: 3
      };
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";

    expect(result.merged).toEqual([itemId]);
    expect(h.coder.calls).toHaveLength(2);
    expect(h.coder.calls[1]?.findings).toEqual([
      "Input 0 still returns the wrong value at src/lib/a.js:1"
    ]);
    expect(h.reviewer.calls).toHaveLength(2);
    const reviews = h.ledger
      .read()
      .filter(
        (event) =>
          event.kind === "step.finished" && event.step === "review" && event.itemId === itemId
      );
    expect(reviews).toHaveLength(2);
    expect(reviews[0]?.data).toMatchObject({
      ok: false,
      verdict: "send-back",
      sentBack: true,
      findings: ["Input 0 still returns the wrong value at src/lib/a.js:1"]
    });
    expect(reviews[1]?.data).toMatchObject({ ok: true, verdict: "approve" });
    expect(
      h.ledger
        .read()
        .some(
          (event) =>
            event.kind === "lesson.saved" &&
            event.step === "review" &&
            String(event.data?.reason ?? "").includes("Input 0 still returns the wrong value")
        )
    ).toBe(true);
    const body = h.forge.createCalls[0]?.body ?? "";
    expect(body).toContain(
      "Reviewer sent it back once: Input 0 still returns the wrong value at src/lib/a.js:1"
    );
    const report = readFileSync(join(h.runDir, "MORNING.md"), "utf8");
    expect(report).toContain(
      "  Reviewer sent it back once: Input 0 still returns the wrong value at src/lib/a.js:1"
    );
    expect(report).toContain("- Sent back by the Reviewer: 1");
  });

  it("stops the job when the Reviewer objects to the fix twice", async () => {
    const h = setupReviewHarness({ retries: 2 });
    h.reviewer.result = {
      ok: true,
      verdict: "send-back",
      reason: "Still wrong.",
      findings: ["Second finding at src/lib/a.js:1"],
      modelCalls: 1,
      toolCalls: 0,
      durationMs: 3
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";

    expect(result.merged).toEqual([]);
    expect(result.needsYou).toEqual([itemId]);
    expect(h.coder.calls).toHaveLength(2);
    expect(h.reviewer.calls).toHaveLength(2);
    expect(h.workspace.pushCalls).toEqual([]);
    expect(h.forge.mergeCalls).toHaveLength(0);
    const reviews = h.ledger
      .read()
      .filter(
        (event) =>
          event.kind === "step.finished" && event.step === "review" && event.itemId === itemId
      );
    expect(reviews).toHaveLength(2);
    expect(reviews[0]?.data).toMatchObject({ ok: false, verdict: "send-back", sentBack: true });
    expect(reviews[1]?.data).toMatchObject({
      ok: false,
      verdict: "send-back",
      objectedTwice: true,
      sentBack: false,
      findings: ["Second finding at src/lib/a.js:1"]
    });
    expect(h.queue.get(itemId)?.status).toBe("needs-you");
  });

  it("keeps the second verdict, findings and reason in the ledger for the report", async () => {
    const h = setupReviewHarness({ retries: 2 });
    h.reviewer.result = {
      ok: true,
      verdict: "send-back",
      reason: "Still wrong.",
      findings: ["Second finding at src/lib/a.js:1"],
      modelCalls: 1,
      toolCalls: 0,
      durationMs: 3
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await crew.run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";
    const needsYou = h.ledger
      .read()
      .find((event) => event.kind === "item.needs-you" && event.itemId === itemId);
    expect(needsYou?.data).toMatchObject({
      reason: "the Reviewer objected twice: Still wrong.",
      verdict: "send-back",
      findings: ["Second finding at src/lib/a.js:1"]
    });
  });

  it("records review not available and continues when the reviewer fails", async () => {
    const h = setupReviewHarness();
    h.reviewer.result = {
      ok: false,
      reason: "HTTP 503 service unavailable",
      modelCalls: 1,
      toolCalls: 0,
      durationMs: 4,
      usage: { inputTokens: 50, cachedInputTokens: 5, outputTokens: 10, costInr: 0.005 }
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";

    expect(result.merged).toEqual([itemId]);
    const reviewFinished = h.ledger
      .read()
      .find(
        (event) =>
          event.kind === "step.finished" && event.step === "review" && event.itemId === itemId
      );
    expect(reviewFinished?.data).toMatchObject({
      ok: true,
      verdict: "unavailable",
      reason: "review not available: HTTP 503 service unavailable",
      review: "review not available: HTTP 503 service unavailable",
      reviewer: { mode: "unavailable", modelCalls: 1, toolCalls: 0, durationMs: 4 }
    });
    expect(reviewFinished?.data?.usage).toEqual({
      inputTokens: 50,
      cachedInputTokens: 5,
      outputTokens: 10,
      costInr: 0.005
    });
    const body = h.forge.createCalls[0]?.body ?? "";
    expect(body).toContain("Reviewer: review not available: HTTP 503 service unavailable");
    const report = readFileSync(join(h.runDir, "MORNING.md"), "utf8");
    expect(report).toContain("  Reviewer: review not available: HTTP 503 service unavailable");
    expect(report).not.toContain("Reviewer: approved");
    expect(report).toContain("- Sent back by the Reviewer: 0");
  });

  it("records review not available when the reviewer answer is unreadable", async () => {
    const h = setupReviewHarness();
    h.reviewer.result = {
      ok: false,
      reason: "bad output: not JSON",
      modelCalls: 1,
      toolCalls: 0,
      durationMs: 4
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";

    expect(result.merged).toEqual([itemId]);
    const reviewFinished = h.ledger
      .read()
      .find(
        (event) =>
          event.kind === "step.finished" && event.step === "review" && event.itemId === itemId
      );
    expect(reviewFinished?.data).toMatchObject({
      ok: true,
      verdict: "unavailable",
      reason: "review not available: bad output: not JSON"
    });
    const report = readFileSync(join(h.runDir, "MORNING.md"), "utf8");
    expect(report).toContain("  Reviewer: review not available: bad output: not JSON");
    expect(report).not.toContain("Reviewer: approved");
  });

  it("records review not available when no reviewer is configured", async () => {
    const h = setupReviewHarness({ reviewer: false });
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const result = await crew.run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";

    expect(result.merged).toEqual([itemId]);
    const reviewFinished = h.ledger
      .read()
      .find(
        (event) =>
          event.kind === "step.finished" && event.step === "review" && event.itemId === itemId
      );
    expect(reviewFinished?.data).toMatchObject({
      ok: true,
      verdict: "unavailable",
      reason: "review not available: reviewer is not configured"
    });
    const report = readFileSync(join(h.runDir, "MORNING.md"), "utf8");
    expect(report).toContain("  Reviewer: review not available: reviewer is not configured");
    expect(report).not.toContain("Reviewer: approved");
  });

  it("resumes after a crash before the review without skipping it", async () => {
    const h = setupReviewHarness();
    h.workspace.onRun = (_item, command) => {
      if (command === "npm run lint") {
        mkdirSync(join(h.root, "state"), { recursive: true });
        writeFileSync(join(h.root, "state", "STOP"), "stop\n");
      }
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    const first = await crew.run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";

    expect(first.stopped).toBe(true);
    expect(first.merged).toEqual([]);
    expect(h.reviewer.calls).toHaveLength(0);
    expect(
      h.ledger.read().some((event) => event.kind === "step.finished" && event.step === "review")
    ).toBe(false);

    rmSync(join(h.root, "state", "STOP"), { force: true });
    const resumed = await createCrew(h.deps, crewOptions(h, 1)).resume(h.runId);
    expect(resumed.merged).toEqual([itemId]);
    expect(h.reviewer.calls).toHaveLength(1);
    expect(
      h.ledger
        .read()
        .filter(
          (event) =>
            event.kind === "step.finished" && event.step === "review" && event.itemId === itemId
        )
    ).toHaveLength(1);
  });

  it("does not repeat a finished review after a crash", async () => {
    const h = setupReviewHarness({ retries: 1 });
    h.reviewer.resultFor = (request) =>
      request.item.attempts === 1
        ? {
            ok: true,
            verdict: "send-back",
            reason: "The fix misses a case.",
            findings: ["Input 0 still returns the wrong value at src/lib/a.js:1"],
            modelCalls: 1,
            toolCalls: 0,
            durationMs: 3
          }
        : {
            ok: true,
            verdict: "approve",
            reason: "The fix is complete.",
            findings: [],
            modelCalls: 1,
            toolCalls: 0,
            durationMs: 3
          };
    const originalUpdate = h.queue.update.bind(h.queue);
    let killed = false;
    h.queue.update = (id, patch) => {
      if (!killed && patch.attempts === 2) {
        killed = true;
        throw new Error("killed before attempt bump");
      }
      return originalUpdate(id, patch);
    };
    const crew = createCrew(h.deps, crewOptions(h, 1));
    await expect(crew.run(h.runId)).rejects.toThrow(/killed before attempt bump/);
    const itemId = "javascript-s7773-src-lib-a-js";
    expect(h.reviewer.calls).toHaveLength(1);
    expect(h.reviewer.calls[0]?.item.attempts).toBe(1);
    const reviewsBefore = h.ledger
      .read()
      .filter(
        (event) =>
          event.kind === "step.finished" && event.step === "review" && event.itemId === itemId
      );
    expect(reviewsBefore).toHaveLength(1);
    expect(reviewsBefore[0]?.data).toMatchObject({ ok: false, verdict: "send-back", sentBack: true });

    h.queue.update = originalUpdate;
    const resumed = await createCrew(h.deps, crewOptions(h, 1)).resume(h.runId);
    expect(resumed.merged).toEqual([itemId]);
    expect(h.reviewer.calls).toHaveLength(2);
    expect(h.reviewer.calls[1]?.item.attempts).toBe(2);
    const reviewsAfter = h.ledger
      .read()
      .filter(
        (event) =>
          event.kind === "step.finished" && event.step === "review" && event.itemId === itemId
      );
    expect(reviewsAfter.filter((event) => event.attempt === 1)).toHaveLength(1);
    expect(reviewsAfter.filter((event) => event.attempt === 2)).toHaveLength(1);
  });

  it("does not review tidy-ups", async () => {
    const noProof = setupReviewHarness();
    noProof.workspace.proofExists = () => false;
    noProof.coder.result.summary = "fixed\nNO-PROOF: cannot observe from outside";
    const result = await createCrew(noProof.deps, crewOptions(noProof, 1)).run(noProof.runId);
    const itemId = "javascript-s7773-src-lib-a-js";

    expect(result.merged).toEqual([itemId]);
    expect(noProof.reviewer.calls).toHaveLength(0);
    const reviewFinished = noProof.ledger
      .read()
      .find(
        (event) =>
          event.kind === "step.finished" && event.step === "review" && event.itemId === itemId
      );
    expect(reviewFinished?.data).toMatchObject({ ok: true, skipped: true });
    const noProofBody = noProof.forge.createCalls[0]?.body ?? "";
    expect(noProofBody).not.toContain("Reviewer: approved");
    expect(noProofBody).not.toContain("Reviewer sent it back");
    const noProofReport = readFileSync(join(noProof.runDir, "MORNING.md"), "utf8");
    expect(noProofReport).toContain("## Tidy-ups");
    expect(noProofReport).not.toContain("Reviewer: approved");
    expect(noProofReport).not.toContain("Reviewer sent it back");
    expect(noProofReport).not.toContain("Reviewer: review not available");
    expect(noProofReport).toContain("- Sent back by the Reviewer: 0");

    const nonProof = setupHarness({ issues: [defaultIssues()[0]!], reviewer: true });
    const nonProofResult = await createCrew(nonProof.deps, crewOptions(nonProof, 1)).run(
      nonProof.runId
    );
    expect(nonProofResult.merged).toEqual([itemId]);
    expect(nonProof.reviewer.calls).toHaveLength(0);
    expect(
      nonProof.ledger.read().some((event) => event.kind === "step.finished" && event.step === "review")
    ).toBe(false);
    const nonProofBody = nonProof.forge.createCalls[0]?.body ?? "";
    expect(nonProofBody).not.toContain("Reviewer: approved");
    expect(nonProofBody).not.toContain("Reviewer sent it back");
    const nonProofReport = readFileSync(join(nonProof.runDir, "MORNING.md"), "utf8");
    expect(nonProofReport).not.toContain("Reviewer: approved");
    expect(nonProofReport).not.toContain("Reviewer sent it back");
    expect(nonProofReport).not.toContain("Reviewer: review not available");
  });

  it("waits five minutes on a credit refusal in the Reviewer and retries the same try without a rejection", async () => {
    const h = setupReviewHarness();
    let calls = 0;
    h.reviewer.resultFor = () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: false,
          reason: "HTTP 402 Payment Required: Insufficient credits",
          creditProblem: true,
          modelCalls: 1,
          toolCalls: 0,
          durationMs: 5
        };
      }
      return undefined;
    };
    const result = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";
    expect(result.merged).toEqual([itemId]);
    expect(result.needsYou).toEqual([]);
    expect(h.queue.get(itemId)?.attempts).toBe(1);
    expect(h.reviewer.calls).toHaveLength(2);
    const waits = h.ledger.read().filter((event) => event.kind === "service.waiting");
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ attempt: 1, step: "review" });
    expect(waits[0]?.data).toMatchObject({ service: "credits", waitMs: 300000 });
    expect(
      h.ledger
        .read()
        .some(
          (event) =>
            event.kind === "step.finished" &&
            event.step === "review" &&
            event.data?.verdict === "send-back"
        )
    ).toBe(false);
    const recovered = h.ledger.read().filter((event) => event.kind === "service.recovered");
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.data).toMatchObject({ service: "credits", waits: 1, waitedMs: 300000 });
    const report = readFileSync(join(h.runDir, "MORNING.md"), "utf8");
    expect(report).toContain("- Sent back by the Reviewer: 0");
  });

  it("switches the Reviewer to the backup provider on a credit refusal and records plan usage", async () => {
    const h = setupReviewHarness();
    h.config.fallback = [
      { name: "claude-code", agents: { kind: "claude-code", model: "claude-haiku-5-5" } }
    ];
    const fallback = new FakeFallback();
    h.deps.fallback = fallback;
    let calls = 0;
    h.reviewer.resultFor = () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: false,
          reason: "HTTP 402 Payment Required: Insufficient credits",
          creditProblem: true,
          modelCalls: 1,
          toolCalls: 0,
          durationMs: 5
        };
      }
      return {
        ok: true,
        verdict: "approve",
        reason: "The fix is complete.",
        findings: [],
        modelCalls: 1,
        toolCalls: 0,
        durationMs: 5,
        usage: {
          inputTokens: 10,
          cachedInputTokens: 0,
          outputTokens: 5,
          provider: "claude-code",
          model: "claude-haiku-5-5",
          backup: "claude-code",
          planUsage: true
        }
      };
    };
    const result = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";
    expect(result.merged).toEqual([itemId]);
    expect(h.queue.get(itemId)?.attempts).toBe(1);
    expect(h.reviewer.calls).toHaveLength(2);
    expect(h.reviewer.calls[0]?.provider?.name).toBe("main");
    expect(h.reviewer.calls[1]?.provider).toMatchObject({
      name: "claude-code",
      kind: "claude-code",
      backup: true
    });
    const switches = h.ledger.read().filter((event) => event.kind === "model.switch");
    expect(switches).toHaveLength(1);
    expect(switches[0]?.data).toMatchObject({ role: "agents", from: "main", to: "claude-code" });
    expect(h.ledger.read().some((event) => event.kind === "service.waiting")).toBe(false);
    const reviewFinished = h.ledger
      .read()
      .find((event) => event.kind === "step.finished" && event.step === "review");
    expect(reviewFinished?.data?.usage).toMatchObject({
      provider: "claude-code",
      model: "claude-haiku-5-5",
      backup: "claude-code",
      planUsage: true
    });
    const report = readFileSync(join(h.runDir, "MORNING.md"), "utf8");
    expect(report).toContain("claude-code / claude-haiku-5-5 (backup claude-code)");
    expect(report).toContain("plan usage (unknown)");
  });

  it("repeats a stalled review on the backup for one call without switching the night", async () => {
    const h = setupReviewHarness();
    h.config.investigator = { baseUrl: "https://api.example.com", maxModelCalls: 6, timeoutMs: 60000 };
    h.config.fallback = [
      { name: "claude-code", agents: { kind: "claude-code", model: "claude-haiku-5-5" } }
    ];
    h.deps.fallback = new FakeFallback();
    const mainModel = functionModel({
      respond: () => {
        throw new Error("Model stream stalled: firstByteTimeoutMs");
      }
    });
    const backupModel = functionModel({
      respond: () => ({
        content: JSON.stringify({ verdict: "approve", reason: "The fix is complete.", findings: [] }),
        usage: { inputTokens: 10, cacheReadInputTokens: 0, outputTokens: 5, totalTokens: 15 }
      })
    });
    h.deps.reviewer = createOmegaReviewer(h.config, {
      providerFor: (selection) => (selection.name === "main" ? mainModel : backupModel)
    });

    const result = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";

    expect(result.merged).toEqual([itemId]);
    expect(mainModel.calls).toBe(2);
    expect(backupModel.calls).toBe(1);
    expect(h.ledger.read().some((event) => event.kind === "model.switch")).toBe(false);
    const retried = h.ledger.read().filter((event) => event.kind === "agent.retried");
    expect(retried.map((event) => event.data?.provider)).toEqual(["main", "claude-code"]);
    const reviewFinished = h.ledger
      .read()
      .find((event) => event.kind === "step.finished" && event.step === "review");
    expect(reviewFinished?.data).toMatchObject({
      ok: true,
      verdict: "approve",
      reviewer: { mode: "agent", modelCalls: 3 }
    });
    const report = readFileSync(join(h.runDir, "MORNING.md"), "utf8");
    expect(report).toContain("- Agent calls repeated: 2");
    expect(report).toContain("- Fixes merged without a review: 0");
  });

  it("stops the review wait at once when STOP appears", async () => {
    const h = setupReviewHarness();
    h.config.investigator = { baseUrl: "https://api.example.com", maxModelCalls: 6, timeoutMs: 60000 };
    const mainModel = functionModel({
      respond: () => {
        throw new Error("Model stream stalled: firstByteTimeoutMs");
      }
    });
    h.deps.reviewer = createOmegaReviewer(h.config, { provider: mainModel });
    let stopWritten = false;
    const sleep = async (ms: number): Promise<void> => {
      await h.sleep(ms);
      if (!stopWritten) {
        stopWritten = true;
        mkdirSync(join(h.root, "state"), { recursive: true });
        writeFileSync(join(h.root, "state", "STOP"), "stop\n");
      }
    };

    const result = await createCrew(h.deps, { ...crewOptions(h, 1), sleep }).run(h.runId);

    expect(result.stopped).toBe(true);
    expect(result.merged).toEqual([]);
    expect(mainModel.calls).toBe(1);
    expect(h.ledger.read().some((event) => event.kind === "agent.retried")).toBe(false);
    const reviewFinished = h.ledger
      .read()
      .find((event) => event.kind === "step.finished" && event.step === "review");
    expect(reviewFinished?.data).toMatchObject({ ok: true, verdict: "unavailable" });
  });

  it("records review not available after the retry fails and counts the unreviewed fix", async () => {
    const h = setupReviewHarness();
    h.config.investigator = { baseUrl: "https://api.example.com", maxModelCalls: 6, timeoutMs: 60000 };
    const mainModel = functionModel({
      respond: () => {
        throw new Error("Model stream stalled: firstByteTimeoutMs");
      }
    });
    h.deps.reviewer = createOmegaReviewer(h.config, { provider: mainModel });

    const result = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";

    expect(result.merged).toEqual([itemId]);
    expect(mainModel.calls).toBe(2);
    const reviewFinished = h.ledger
      .read()
      .find((event) => event.kind === "step.finished" && event.step === "review");
    expect(reviewFinished?.data).toMatchObject({
      ok: true,
      verdict: "unavailable",
      reviewer: { mode: "unavailable", modelCalls: 2 }
    });
    const retried = h.ledger.read().filter((event) => event.kind === "agent.retried");
    expect(retried).toHaveLength(1);
    expect(retried[0]?.data).toMatchObject({ agent: "reviewer", provider: "main" });
    const report = readFileSync(join(h.runDir, "MORNING.md"), "utf8");
    expect(report).toContain("- Agent calls repeated: 1");
    expect(report).toContain("- Fixes merged without a review: 1");
  });

  it("gives a backup Coder the same allowed files, brief and Reviewer feedback", async () => {
    const h = setupReviewHarness({ retries: 1 });
    h.config.fallback = [
      {
        name: "claude-code",
        coder: { configSet: "night-shift-coder-claude", model: "claude-haiku-5-5" },
        agents: { kind: "claude-code", model: "claude-haiku-5-5" }
      }
    ];
    h.deps.fallback = new FakeFallback();
    h.investigator.result.brief = {
      ...DEFAULT_BRIEF,
      files: [
        { path: "src/lib/a.js", reason: "the faulty file" },
        { path: "src/lib/b.js", reason: "shared helper" }
      ]
    };
    let reviews = 0;
    h.reviewer.resultFor = () => {
      reviews += 1;
      if (reviews === 1) {
        return {
          ok: true,
          verdict: "send-back",
          reason: "The fix misses a case.",
          findings: ["Input 0 still returns the wrong value at src/lib/a.js:1"],
          modelCalls: 1,
          toolCalls: 0,
          durationMs: 3
        };
      }
      return undefined;
    };
    let refused = false;
    h.coder.resultFor = (request) => {
      if (request.attempt === 2 && !refused) {
        refused = true;
        return {
          ok: false,
          summary: "provider request failed: HTTP 402 Payment Required: Insufficient credits",
          changedFiles: [],
          serviceProblem: true,
          service: "tirion",
          reason: "provider request failed: HTTP 402 Payment Required: Insufficient credits",
          creditProblem: true
        };
      }
      return undefined;
    };
    const result = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);
    const itemId = "javascript-s7773-src-lib-a-js";
    expect(result.merged).toEqual([itemId]);
    expect(h.coder.calls).toHaveLength(3);
    const main = h.coder.calls[0]!;
    const refusedMain = h.coder.calls[1]!;
    const backup = h.coder.calls[2]!;
    expect(backup.provider).toMatchObject({ name: "claude-code", backup: true });
    expect(backup.allowedFiles).toEqual(main.allowedFiles);
    expect(backup.allowedFiles).toEqual(refusedMain.allowedFiles);
    expect(backup.allowedFiles?.map((entry) => entry.path)).toEqual(["src/lib/a.js", "src/lib/b.js"]);
    expect(backup.brief).toEqual(main.brief);
    expect(backup.brief).toEqual(refusedMain.brief);
    expect(backup.findings).toEqual(refusedMain.findings);
    expect(backup.findings.join(" ")).toContain("Input 0 still returns the wrong value");
  });
});

describe("credit guard", () => {
  const itemId = "javascript-s7773-src-lib-a-js";

  function creditResult() {
    return {
      ok: false,
      summary: "provider request failed: HTTP 402 Payment Required: Insufficient credits",
      changedFiles: [],
      serviceProblem: true,
      service: "tirion",
      reason: "provider request failed: HTTP 402 Payment Required: Insufficient credits",
      creditProblem: true
    };
  }

  it("writes one credits.low event when the estimate reaches alertAt and not again after a restart", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.deps.credits = { balance: 0.02, readAt: "2026-01-01T00:00:00.000Z", alertAt: 0.015, currency: "INR" };
    const result = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);
    expect(result.merged).toEqual([itemId]);
    const alerts = h.ledger.read().filter((event) => event.kind === "credits.low");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.data).toMatchObject({ estimate: 0.01, missingCosts: 0, currency: "INR" });
    await createCrew(h.deps, crewOptions(h, 1)).resume(h.runId);
    expect(h.ledger.read().filter((event) => event.kind === "credits.low")).toHaveLength(1);
  });

  it("waits five minutes on a credit refusal in the Coder and retries the same try", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    let refusals = 0;
    h.coder.resultFor = () => {
      if (refusals < 2) {
        refusals += 1;
        return creditResult();
      }
      return undefined;
    };
    const result = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);
    expect(result.merged).toEqual([itemId]);
    expect(result.needsYou).toEqual([]);
    expect(h.queue.get(itemId)?.attempts).toBe(1);
    expect(h.coder.calls).toHaveLength(3);
    const waits = h.ledger.read().filter((event) => event.kind === "service.waiting");
    expect(waits).toHaveLength(2);
    expect(waits.every((event) => event.data?.service === "credits")).toBe(true);
    expect(waits.map((event) => event.data?.waitMs)).toEqual([300000, 300000]);
    const recovered = h.ledger.read().filter((event) => event.kind === "service.recovered");
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.data).toMatchObject({ service: "credits", waits: 2, waitedMs: 600000 });
  });

  it("waits five minutes on a credit refusal in the Investigator and retries the same try", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!], investigator: true });
    let refusals = 0;
    h.investigator.resultFor = () => {
      if (refusals < 1) {
        refusals += 1;
        return {
          ok: false,
          reason: "HTTP 402 Payment Required: Insufficient credits",
          creditProblem: true,
          modelCalls: 1,
          toolCalls: 0,
          durationMs: 5
        };
      }
      return undefined;
    };
    const result = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);
    expect(result.merged).toEqual([itemId]);
    expect(h.queue.get(itemId)?.attempts).toBe(1);
    expect(h.investigator.calls).toHaveLength(2);
    const waits = h.ledger.read().filter((event) => event.kind === "service.waiting");
    expect(waits).toHaveLength(1);
    expect(waits[0]?.data?.service).toBe("credits");
    expect(waits[0]?.data?.waitMs).toBe(300000);
    const recovered = h.ledger.read().filter((event) => event.kind === "service.recovered");
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.data).toMatchObject({ service: "credits", waits: 1, waitedMs: 300000 });
  });

  it("recovers mid-item on the same try number after a credit refusal", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    let testRuns = 0;
    h.workspace.onRun = (_item, command) => {
      if (command !== "npm test") {
        h.workspace.runResult = { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
        return;
      }
      testRuns += 1;
      h.workspace.runResult =
        testRuns === 1
          ? { exitCode: 1, stdout: "", stderr: "test failed", timedOut: false }
          : { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
    };
    let refused = false;
    h.coder.resultFor = (request) => {
      if (request.attempt === 2 && !refused) {
        refused = true;
        return creditResult();
      }
      return undefined;
    };
    const result = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);
    expect(result.merged).toEqual([itemId]);
    expect(h.queue.get(itemId)?.attempts).toBe(2);
    expect(h.coder.calls).toHaveLength(3);
    const waits = h.ledger.read().filter((event) => event.kind === "service.waiting");
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ attempt: 2, step: "code" });
    expect(waits[0]?.data?.service).toBe("credits");
  });

  it("resumes the same try after a restart while waiting for credits", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    let refusals = 0;
    h.coder.resultFor = () => {
      if (refusals < 1) {
        refusals += 1;
        return creditResult();
      }
      return undefined;
    };
    let chunks = 0;
    const sleep = async (ms: number): Promise<void> => {
      await h.sleep(ms);
      if (h.ledger.read().some((event) => event.kind === "service.waiting" && event.data?.service === "credits")) {
        chunks += 1;
        if (chunks >= 300) throw new Error("killed while waiting");
      }
    };
    await expect(createCrew(h.deps, { ...crewOptions(h, 1), sleep }).run(h.runId)).rejects.toThrow(/killed while waiting/);
    expect(h.queue.get(itemId)?.attempts).toBe(1);
    expect(h.ledger.read().filter((event) => event.kind === "service.waiting")).toHaveLength(1);
    const result = await createCrew(h.deps, crewOptions(h, 1)).resume(h.runId);
    expect(result.merged).toEqual([itemId]);
    expect(h.queue.get(itemId)?.attempts).toBe(1);
    expect(h.coder.calls).toHaveLength(2);
    const recovered = h.ledger.read().filter((event) => event.kind === "service.recovered");
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.data).toMatchObject({ service: "credits", waits: 1, waitedMs: 300000 });
  });

  it("stops cleanly at the end of the night while waiting for credits", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    h.coder.resultFor = () => creditResult();
    const nightEnd = new Date(h.now().getTime() + 120_000);
    const result = await createCrew(h.deps, { ...crewOptions(h, 1), nightEnd }).run(h.runId);
    expect(result.stopped).toBe(false);
    expect(result.merged).toEqual([]);
    expect(result.needsYou).toEqual([]);
    expect(h.queue.get(itemId)?.attempts).toBe(1);
    expect(h.queue.get(itemId)?.status).toBe("active");
    expect(h.ledger.read().some((event) => event.kind === "item.needs-you")).toBe(false);
    expect(h.ledger.read().some((event) => event.kind === "step.finished" && event.step === "code")).toBe(false);
    const waits = h.ledger.read().filter((event) => event.kind === "service.waiting");
    expect(waits).toHaveLength(1);
    expect(waits[0]?.data?.service).toBe("credits");
    const markdown = writeMorningReport(h.runDir);
    expect(markdown).toContain("- Time lost waiting for credits: 2 min");
  });

  it("keeps today's handling for 401 and 429", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    let failures = 0;
    h.coder.resultFor = () => {
      if (failures < 1) {
        failures += 1;
        return {
          ok: false,
          summary: "HTTP 401 Unauthorized",
          changedFiles: [],
          serviceProblem: true,
          service: "tirion",
          reason: "HTTP 401 Unauthorized"
        };
      }
      return undefined;
    };
    const result = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);
    expect(result.merged).toEqual([itemId]);
    const waits = h.ledger.read().filter((event) => event.kind === "service.waiting");
    expect(waits).toHaveLength(1);
    expect(waits[0]?.data?.service).toBe("tirion");
    expect(waits[0]?.data?.waitMs).toBe(30000);

    const h2 = setupHarness({ issues: [defaultIssues()[0]!] });
    let failures2 = 0;
    h2.coder.resultFor = () => {
      if (failures2 < 1) {
        failures2 += 1;
        return {
          ok: false,
          summary: "HTTP 429 Too Many Requests",
          changedFiles: [],
          serviceProblem: true,
          service: "tirion",
          reason: "HTTP 429 Too Many Requests"
        };
      }
      return undefined;
    };
    const result2 = await createCrew(h2.deps, crewOptions(h2, 1)).run(h2.runId);
    expect(result2.merged).toEqual([itemId]);
    const waits2 = h2.ledger.read().filter((event) => event.kind === "service.waiting");
    expect(waits2).toHaveLength(1);
    expect(waits2[0]?.data?.service).toBe("tirion");
    expect(waits2[0]?.data?.waitMs).toBe(30000);
  });
});

describe("backup models", () => {
  const itemId = "javascript-s7773-src-lib-a-js";

  function withBackups(h: Harness): void {
    h.config.fallback = [
      { name: "claude-code", coder: { configSet: "night-shift-coder-claude", model: "claude-haiku-5-5" } },
      { name: "nvidia", coder: { configSet: "night-shift-coder-nvidia", model: "nvidia/nemotron" } }
    ];
    h.deps.fallback = {
      available: async () => ({ available: true }),
      probeMain: async () => ({
        ok: false,
        reason: "main down",
        retryAt: new Date(h.now().getTime() + 30 * 60_000).toISOString()
      })
    };
  }

  function creditRefusal() {
    return {
      ok: false,
      summary: "HTTP 402 Payment Required: Insufficient credits",
      changedFiles: [],
      serviceProblem: true,
      service: "tirion",
      reason: "HTTP 402 Payment Required: Insufficient credits",
      creditProblem: true
    };
  }

  it("moves a backup coder to the next backup on HTTP 429", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    withBackups(h);
    let calls = 0;
    h.coder.resultFor = (request) => {
      calls += 1;
      if (calls === 1) return creditRefusal();
      if (request.provider?.name === "claude-code") {
        return {
          ok: false,
          summary: "HTTP 429 Too Many Requests",
          changedFiles: [],
          serviceProblem: true,
          service: "tirion",
          reason: "HTTP 429 Too Many Requests"
        };
      }
      return undefined;
    };
    const result = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);
    expect(result.merged).toEqual([itemId]);
    const switches = h.ledger.read().filter((event) => event.kind === "model.switch");
    expect(switches.map((event) => [event.data?.from, event.data?.to])).toEqual([
      ["main", "claude-code"],
      ["claude-code", "nvidia"]
    ]);
    expect(switches[1]?.data?.retryAt).toBe(
      new Date(h.now().getTime() + 30 * 60_000).toISOString()
    );
  });

  it("keeps main provider 429 handling when backups exist", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    withBackups(h);
    let failures = 0;
    h.coder.resultFor = () => {
      if (failures < 1) {
        failures += 1;
        return {
          ok: false,
          summary: "HTTP 429 Too Many Requests",
          changedFiles: [],
          serviceProblem: true,
          service: "tirion",
          reason: "HTTP 429 Too Many Requests"
        };
      }
      return undefined;
    };
    const result = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);
    expect(result.merged).toEqual([itemId]);
    expect(h.ledger.read().filter((event) => event.kind === "model.switch")).toHaveLength(0);
    const waits = h.ledger.read().filter((event) => event.kind === "service.waiting");
    expect(waits).toHaveLength(1);
    expect(waits[0]?.data?.service).toBe("tirion");
    expect(waits[0]?.data?.waitMs).toBe(30000);
  });

  it("does not treat a bare 429 in repo test text as a backup limit", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    withBackups(h);
    let calls = 0;
    const testText =
      "test/unit-tests/function/combinatorics/catalan.test.js: assert.deepStrictEqual(catalan(math.bignumber(7)), math.bignumber(429))";
    h.coder.resultFor = (request) => {
      calls += 1;
      if (calls === 1) return creditRefusal();
      if (request.provider?.name === "claude-code" && calls === 2) {
        return {
          ok: false,
          summary: testText,
          changedFiles: [],
          serviceProblem: true,
          service: "tirion",
          reason: testText
        };
      }
      return undefined;
    };
    const result = await createCrew(h.deps, crewOptions(h, 1)).run(h.runId);
    expect(result.merged).toEqual([itemId]);
    const switches = h.ledger.read().filter((event) => event.kind === "model.switch");
    expect(switches.map((event) => [event.data?.from, event.data?.to])).toEqual([
      ["main", "claude-code"]
    ]);
  });

  it("keeps the item's place and tries when every backup is at its limit", async () => {
    const h = setupHarness({ issues: [defaultIssues()[0]!] });
    withBackups(h);
    let calls = 0;
    h.coder.resultFor = (request) => {
      calls += 1;
      if (calls === 1) return creditRefusal();
      if (request.provider?.backup === true) {
        return {
          ok: false,
          summary: "HTTP 429 Too Many Requests",
          changedFiles: [],
          serviceProblem: true,
          service: "tirion",
          reason: "HTTP 429 Too Many Requests"
        };
      }
      return undefined;
    };
    const nightEnd = new Date(h.now().getTime() + 120_000);
    const result = await createCrew(h.deps, { ...crewOptions(h, 1), nightEnd }).run(h.runId);
    expect(result.merged).toEqual([]);
    expect(result.needsYou).toEqual([]);
    expect(h.queue.get(itemId)?.attempts).toBe(1);
    expect(h.queue.get(itemId)?.status).toBe("active");
    expect(h.ledger.read().some((event) => event.kind === "item.needs-you")).toBe(false);
    expect(h.ledger.read().some((event) => event.kind === "service.waiting")).toBe(true);
  });
});
