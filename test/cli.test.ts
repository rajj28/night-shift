import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { check, main, report, resume, run, status, stop, type CliPorts } from "../src/cli.ts";
import { openLedger } from "../src/ledger.ts";
import { openQueue } from "../src/queue.ts";
import { processIdentity } from "../src/process-id.ts";
import { writeJsonAtomic } from "../src/store.ts";
import type {
  CheckRun,
  CoderPort,
  CoderRequest,
  CommandResult,
  CommitResult,
  Config,
  CreatePullRequestInput,
  ForgePort,
  InvestigationBrief,
  InvestigatorPort,
  InvestigatorRequest,
  InvestigatorResult,
  Item,
  MergeResult,
  PullRequest,
  PushResult,
  RepoInfo,
  SonarIssue,
  SonarPort,
  Workspace,
  WorkspacePort
} from "../src/types.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-cli-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

const ISSUES: SonarIssue[] = [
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

interface CliHarness {
  root: string;
  configPath: string;
  ports: CliPorts;
  forge: FakeForge;
  coder: FakeCoder;
}

class FakeSonar implements SonarPort {
  async listIssues(): Promise<SonarIssue[]> {
    return ISSUES.map((issue) => ({ ...issue }));
  }

  async getIssue(key: string): Promise<SonarIssue> {
    const issue = ISSUES.find((entry) => entry.key === key);
    if (issue === undefined) throw new Error(`Sonar issue not found: ${key}`);
    return { ...issue };
  }
}

class FakeForge implements ForgePort {
  prs: PullRequest[] = [];
  mergeCalls: { number: number; sha: string }[] = [];
  headSha = "";
  failGetRepoOnce?: Error;

  async getRepo(): Promise<RepoInfo> {
    if (this.failGetRepoOnce !== undefined) {
      const error = this.failGetRepoOnce;
      this.failGetRepoOnce = undefined;
      throw error;
    }
    return {
      owner: "rajj28",
      name: "express",
      fork: true,
      parent: { owner: "expressjs", name: "express" },
      defaultBranch: "master"
    };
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
      url: `https://github.com/rajj28/express/pull/${number}`,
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
    return { merged: true, sha };
  }
}

class FakeWorkspace implements WorkspacePort {
  forge: FakeForge;

  constructor(forge: FakeForge) {
    this.forge = forge;
  }

  async prepare(item: Item): Promise<Workspace> {
    return {
      itemId: item.id,
      branch: `night-shift/${item.id}`,
      path: `/tmp/${item.id}`,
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
  calls = 0;
  requests: CoderRequest[] = [];

  async fix(request: CoderRequest) {
    this.calls += 1;
    this.requests.push(request);
    return {
      ok: true,
      summary: "fixed",
      changedFiles: [request.item.file],
      usage: { inputTokens: 10, cachedInputTokens: 1, outputTokens: 2, costInr: 0.01 }
    };
  }
}

const CLI_BRIEF: InvestigationBrief = {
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
    brief: { ...CLI_BRIEF },
    modelCalls: 2,
    toolCalls: 1,
    durationMs: 5
  };

  async investigate(request: InvestigatorRequest): Promise<InvestigatorResult> {
    this.calls.push(request);
    return { ...this.result };
  }
}

function setupCliHarness(options: { investigator?: boolean } = {}): CliHarness {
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
  const config: Config = {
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
    ...(options.investigator === true
      ? { investigator: { baseUrl: "https://api.sarvam.ai/v2", maxModelCalls: 6, timeoutMs: 60000 } }
      : {}),
    paths: {
      stateDir: join(root, "state"),
      runsDir: join(root, "runs"),
      worktreesDir: ".worktrees",
      targetDir: repo
    }
  };
  const configPath = join(root, "config.json");
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  const forge = new FakeForge();
  const coder = new FakeCoder();
  const ports: CliPorts = {
    sonar: new FakeSonar(),
    forge,
    workspace: new FakeWorkspace(forge),
    coder
  };
  return { root, configPath, ports, forge, coder };
}

const FAST_CREW = {
  sleep: async (): Promise<void> => undefined,
  sonarPollMs: 10,
  gateTimeoutMs: 1000,
  gatePollMs: 10
};

describe("cli", () => {
  it("runs a night, reports status and writes the morning report", async () => {
    const h = setupCliHarness();
    const result = await run({
      configPath: h.configPath,
      ports: h.ports,
      maxItems: 1,
      crewOptions: FAST_CREW
    });
    expect(result.merged).toHaveLength(1);
    expect(result.stopped).toBe(true);
    expect(h.coder.calls).toBe(1);
    expect(existsSync(join(h.root, "state", "current-run.json"))).toBe(true);
    const current = JSON.parse(
      readFileSync(join(h.root, "state", "current-run.json"), "utf8")
    ) as { runId: string };
    expect(current.runId).toBe(result.runId);
    expect(existsSync(join(h.root, "runs", result.runId, "ledger.jsonl"))).toBe(true);

    const currentStatus = await status({ configPath: h.configPath });
    expect(currentStatus.runId).toBe(result.runId);
    expect(currentStatus.merged).toEqual(result.merged);
    expect(currentStatus.stopped).toBe(true);
    expect(currentStatus.queued).toBe(1);

    const markdown = report({ configPath: h.configPath });
    expect(markdown).toContain(`# Morning report — ${result.runId}`);
    expect(markdown).toContain("`src/lib/a.js`");
    expect(markdown).toContain("PR [#1]");
    expect(existsSync(join(h.root, "runs", result.runId, "MORNING.md"))).toBe(true);
  });

  it("never prints a resume command for a needs-you item in the report", async () => {
    const h = setupCliHarness();
    const result = await run({
      configPath: h.configPath,
      ports: h.ports,
      maxItems: 1,
      crewOptions: FAST_CREW
    });
    const ledger = openLedger(join(h.root, "runs", result.runId));
    ledger.append({
      ts: new Date().toISOString(),
      runId: result.runId,
      itemId: "item-2",
      agent: "dispatcher",
      kind: "item.needs-you",
      data: { reason: "retries ran out", repro: "node src/cli.ts resume run-1" }
    });
    const markdown = report({ configPath: h.configPath });
    expect(markdown).toContain("`item-2` — retries ran out.");
    expect(markdown).not.toContain("resume run");
    expect(markdown).not.toContain("cli.ts resume");
  });

  it("resumes the current run and processes the remaining item", async () => {
    const h = setupCliHarness();
    const first = await run({
      configPath: h.configPath,
      ports: h.ports,
      maxItems: 1,
      crewOptions: FAST_CREW
    });
    expect(first.merged).toHaveLength(1);
    const second = await resume({
      configPath: h.configPath,
      ports: h.ports,
      maxItems: 2,
      crewOptions: FAST_CREW
    });
    expect(second.runId).toBe(first.runId);
    expect(second.merged).toHaveLength(2);
    const events = openLedger(join(h.root, "runs", first.runId)).read();
    expect(events.some((event) => event.kind === "crew.resumed")).toBe(true);
    const queue = openQueue(join(h.root, "state"));
    expect(queue.list().every((item) => item.status === "merged")).toBe(true);
  });

  it("keeps the run limit across resume and lets an explicit limit win", async () => {
    const h = setupCliHarness();
    const first = await run({
      configPath: h.configPath,
      ports: h.ports,
      maxItems: 1,
      crewOptions: FAST_CREW
    });
    expect(first.merged).toHaveLength(1);
    const optionsPath = join(h.root, "runs", first.runId, "run-options.json");
    expect(JSON.parse(readFileSync(optionsPath, "utf8"))).toEqual({ maxItems: 1 });

    const second = await resume({
      configPath: h.configPath,
      ports: h.ports,
      crewOptions: FAST_CREW
    });
    expect(second.runId).toBe(first.runId);
    expect(second.merged).toHaveLength(1);
    expect(h.coder.calls).toBe(1);

    const third = await resume({
      configPath: h.configPath,
      ports: h.ports,
      maxItems: 2,
      crewOptions: FAST_CREW
    });
    expect(third.runId).toBe(first.runId);
    expect(third.merged).toHaveLength(2);
    expect(h.coder.calls).toBe(2);
    expect(JSON.parse(readFileSync(optionsPath, "utf8"))).toEqual({ maxItems: 2 });
  });

  it("treats an invalid run-options file as no stored limit", async () => {
    const h = setupCliHarness();
    const first = await run({
      configPath: h.configPath,
      ports: h.ports,
      maxItems: 1,
      crewOptions: FAST_CREW
    });
    writeFileSync(join(h.root, "runs", first.runId, "run-options.json"), "{ not json");
    const second = await resume({
      configPath: h.configPath,
      ports: h.ports,
      crewOptions: { ...FAST_CREW, maxItems: 2 }
    });
    expect(second.merged).toHaveLength(2);
  });

  it("main passes --max-items to resume", async () => {
    const h = setupCliHarness();
    const config = JSON.parse(readFileSync(h.configPath, "utf8")) as Config;
    config.paths.targetDir = join(h.root, "missing-repo");
    const configPath = join(h.root, "config-missing.json");
    writeFileSync(configPath, JSON.stringify(config, null, 2));
    mkdirSync(join(h.root, "state"), { recursive: true });
    writeFileSync(
      join(h.root, "state", "current-run.json"),
      JSON.stringify({ runId: "night-main", startedAt: new Date().toISOString() })
    );
    const code = await main(["resume", "--config", configPath, "--max-items", "2"]);
    expect(code).toBe(1);
    const stored = JSON.parse(
      readFileSync(join(h.root, "runs", "night-main", "run-options.json"), "utf8")
    );
    expect(stored).toEqual({ maxItems: 2 });
  });

  it("starts a new run when the current run already stopped", async () => {
    const h = setupCliHarness();
    const first = await run({
      configPath: h.configPath,
      ports: h.ports,
      maxItems: 1,
      crewOptions: FAST_CREW
    });
    const second = await run({
      configPath: h.configPath,
      ports: h.ports,
      maxItems: 1,
      crewOptions: FAST_CREW
    });
    expect(second.runId).not.toBe(first.runId);
    expect(second.merged).toHaveLength(1);
    const queue = openQueue(join(h.root, "state"));
    expect(queue.list().every((item) => item.status === "merged")).toBe(true);
  });

  it("writes the STOP file and reports it in status", async () => {
    const h = setupCliHarness();
    const path = stop({ configPath: h.configPath });
    expect(path).toBe(join(h.root, "state", "STOP"));
    expect(existsSync(path)).toBe(true);
    const currentStatus = await status({ configPath: h.configPath });
    expect(currentStatus.stopFile).toBe(true);
  });

  it("reaps an orphan recorded in the state dir before the workspace port's first call", async () => {
    const h = setupCliHarness();
    const stateDir = join(h.root, "state");
    const orphan = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore"
    });
    const pid = orphan.pid!;
    try {
      const identity = processIdentity(pid);
      expect(identity).not.toBeNull();
      const recordPath = join(stateDir, "children", `${pid}.json`);
      writeJsonAtomic(recordPath, {
        pid,
        startTime: identity!.startTime,
        bootId: identity!.bootId,
        program: "node"
      });
      let orphanGoneAtPrepare = false;
      const base = h.ports.workspace!;
      const workspace: WorkspacePort = {
        prepare: async (item) => {
          orphanGoneAtPrepare = processIdentity(pid) === null;
          return base.prepare(item);
        },
        diff: (item) => base.diff(item),
        run: (item, command, timeoutMs) => base.run(item, command, timeoutMs),
        commit: (item, message) => base.commit(item, message),
        push: (item) => base.push(item),
        cleanup: (item) => base.cleanup(item),
        prepareProof: (item) => base.prepareProof(item),
        copyProofFile: (item, relativePath) => base.copyProofFile(item, relativePath),
        runProof: (item, command, timeoutMs) => base.runProof(item, command, timeoutMs),
        cleanupProof: (item) => base.cleanupProof(item),
        proofFileExists: (item, relativePath) => base.proofFileExists(item, relativePath)
      };
      const result = await run({
        configPath: h.configPath,
        ports: { ...h.ports, workspace },
        maxItems: 1,
        crewOptions: FAST_CREW
      });
      expect(result.merged).toHaveLength(1);
      expect(orphanGoneAtPrepare).toBe(true);
      expect(processIdentity(pid)).toBeNull();
      expect(existsSync(recordPath)).toBe(false);
    } finally {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // The group may already be gone.
      }
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // The process may already be gone.
      }
    }
  });

  it("throws when resuming with no current run", async () => {
    const h = setupCliHarness();
    await expect(resume({ configPath: h.configPath, ports: h.ports })).rejects.toThrow(
      /No run to resume/
    );
  });

  it("uses the investigator port and passes its brief to the coder", async () => {
    const h = setupCliHarness({ investigator: true });
    const investigator = new FakeInvestigator();
    h.ports.investigator = investigator;
    const result = await run({
      configPath: h.configPath,
      ports: h.ports,
      maxItems: 1,
      crewOptions: FAST_CREW
    });
    expect(result.merged).toHaveLength(1);
    expect(investigator.calls).toHaveLength(1);
    expect(h.coder.requests[0]?.brief).toEqual(CLI_BRIEF);
    const events = openLedger(join(h.root, "runs", result.runId)).read();
    const investigate = events.find(
      (event) => event.kind === "step.finished" && event.step === "investigate"
    );
    expect(investigate?.data?.investigator).toMatchObject({ mode: "agent" });
  });

  it("does not create the real investigator when a coder port is given", async () => {
    const h = setupCliHarness({ investigator: true });
    const result = await run({
      configPath: h.configPath,
      ports: h.ports,
      maxItems: 1,
      crewOptions: FAST_CREW
    });
    expect(result.merged).toHaveLength(1);
    const events = openLedger(join(h.root, "runs", result.runId)).read();
    const investigate = events.find(
      (event) => event.kind === "step.finished" && event.step === "investigate"
    );
    expect(investigate?.data?.investigator).toBeUndefined();
  });

  it("retries a single network error at start and finishes the run", async () => {
    const h = setupCliHarness();
    h.forge.failGetRepoOnce = new Error("network down");
    const result = await run({
      configPath: h.configPath,
      ports: h.ports,
      maxItems: 1,
      crewOptions: FAST_CREW
    });
    expect(result.merged).toHaveLength(1);
    const current = JSON.parse(
      readFileSync(join(h.root, "state", "current-run.json"), "utf8")
    ) as { runId: string };
    expect(result.runId).toBe(current.runId);
    const events = openLedger(join(h.root, "runs", current.runId)).read();
    expect(events.some((event) => event.kind === "service.waiting")).toBe(true);
    expect(events.some((event) => event.kind === "service.recovered")).toBe(true);
    expect(events.some((event) => event.kind === "crew.start-failed")).toBe(false);
    expect(events.some((event) => event.kind === "crew.stopped")).toBe(true);
  });

  it("check --tests runs the baseline on the base commit and reports each command", async () => {
    const root = tempDir();
    const remote = join(root, "github.com", "rajj28", "express.git");
    mkdirSync(remote, { recursive: true });
    git(root, ["init", "-q", "--bare", "-b", "master", remote]);
    const repo = join(root, "express-fork");
    mkdirSync(join(repo, "src", "lib"), { recursive: true });
    writeFileSync(join(repo, "src", "lib", "a.js"), "const value = 1;\n");
    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({ name: "express", engines: { node: ">=22.18" } })
    );
    writeFileSync(join(repo, ".gitignore"), "node_modules\n.worktrees\n");
    mkdirSync(join(repo, "node_modules"), { recursive: true });
    git(repo, ["init", "-q", "-b", "master"]);
    git(repo, ["config", "user.name", "Test"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "initial"]);
    git(repo, ["remote", "add", "origin", remote]);
    git(remote, ["fetch", repo, "refs/heads/master:refs/heads/master"]);
    git(repo, ["fetch", "origin"]);
    const config = {
      target: { owner: "rajj28", repo: "express", branch: "master" },
      github: { apiUrl: "https://api.github.com" },
      sonar: {
        hostUrl: "https://sonarcloud.io",
        organization: "rajj28",
        projectKey: "rajj28_express",
        scan: "automatic"
      },
      commands: {
        test: "node -e \"process.exit(0)\"",
        lint: "node -e \"process.exit(0)\""
      },
      rules: { allow: ["javascript:S7773"], include: ["src/lib/"], exclude: [] },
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
        worktreesDir: join(root, "worktrees"),
        targetDir: repo
      }
    };
    const configPath = join(root, "config.json");
    writeFileSync(configPath, JSON.stringify(config, null, 2));
    const shiftConfigPath = join(root, "shift.json");
    writeFileSync(shiftConfigPath, JSON.stringify({ nightHours: 8, targets: [configPath] }, null, 2));
    const tirionPath = join(root, "tirion.sh");
    writeFileSync(tirionPath, "#!/bin/sh\necho tirion 1.0\n");
    chmodSync(tirionPath, 0o755);
    const fetch = async (url: string): Promise<Response> => {
      if (url.includes("/repos/")) {
        return new Response(JSON.stringify({ permissions: { push: true } }), { status: 200 });
      }
      if (url.includes("/api/authentication/validate")) {
        return new Response(JSON.stringify({ valid: true }), { status: 200 });
      }
      if (url.includes("/api/components/show")) {
        const component = new URL(url).searchParams.get("component") ?? "";
        return new Response(JSON.stringify({ component: { key: component } }), { status: 200 });
      }
      throw new Error(`Unexpected URL ${url}`);
    };
    const options = {
      shiftConfigPath,
      fetch,
      githubToken: "ghp_test_token_1234567890",
      sonarToken: "squ_test_token_1234567890",
      nodeVersion: "22.18.0",
      tirionBin: tirionPath
    };
    const baselinePath = join(root, "worktrees", "baseline-check");

    const withoutTests = await check(options);
    expect(withoutTests.ok).toBe(true);
    expect(withoutTests.results.some((result) => result.check.startsWith("baseline"))).toBe(false);
    expect(existsSync(baselinePath)).toBe(false);
    expect(existsSync(join(root, "state", "night-tag"))).toBe(false);
    expect(existsSync(join(root, "state", "queue.json"))).toBe(false);

    const withTests = await check({ ...options, tests: true });
    expect(withTests.ok).toBe(true);
    const baseline = withTests.results.filter((result) => result.check.startsWith("baseline"));
    expect(baseline.map((result) => result.check)).toEqual(["baseline-test", "baseline-lint"]);
    expect(baseline.every((result) => result.ok)).toBe(true);
    expect(baseline.every((result) => /^\d+ms$/.test(result.detail))).toBe(true);
    expect(existsSync(baselinePath)).toBe(false);
    expect(existsSync(join(root, "state", "night-tag"))).toBe(false);
    expect(existsSync(join(root, "state", "queue.json"))).toBe(false);

    config.commands.test = "node -e \"console.error('baseline boom'); process.exit(1)\"";
    writeFileSync(configPath, JSON.stringify(config, null, 2));
    const failing = await check({ ...options, tests: true });
    expect(failing.ok).toBe(false);
    const failedTest = failing.results.find((result) => result.check === "baseline-test");
    expect(failedTest?.ok).toBe(false);
    expect(failedTest?.detail).toContain("baseline boom");
    expect(failedTest?.detail).toMatch(/\d+ms/);
    expect(existsSync(baselinePath)).toBe(false);
  });

  it("keeps the same run id after a failed start check", async () => {
    const h = setupCliHarness();
    h.forge.failGetRepoOnce = Object.assign(new Error("bad request"), { status: 400 });
    await expect(
      run({ configPath: h.configPath, ports: h.ports, maxItems: 1, crewOptions: FAST_CREW })
    ).rejects.toThrow(/bad request/);
    const current = JSON.parse(
      readFileSync(join(h.root, "state", "current-run.json"), "utf8")
    ) as { runId: string };
    const events = openLedger(join(h.root, "runs", current.runId)).read();
    expect(events.some((event) => event.kind === "crew.start-failed")).toBe(true);
    expect(events.some((event) => event.kind === "crew.stopped")).toBe(false);
    const currentStatus = await status({ configPath: h.configPath });
    expect(currentStatus.runId).toBe(current.runId);
    expect(currentStatus.stopped).toBe(false);

    const second = await run({
      configPath: h.configPath,
      ports: h.ports,
      maxItems: 1,
      crewOptions: FAST_CREW
    });
    expect(second.runId).toBe(current.runId);
    expect(second.merged).toHaveLength(1);
    const after = openLedger(join(h.root, "runs", current.runId)).read();
    expect(after.some((event) => event.kind === "crew.started")).toBe(true);
    expect(after.some((event) => event.kind === "crew.stopped")).toBe(true);
  });
});
