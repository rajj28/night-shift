import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createScan, redactScanOutput, resolveScannerBin } from "../src/scan.ts";
import type { Config } from "../src/types.ts";

const dirs: string[] = [];
const envNames = [
  "GITHUB_TOKEN_FILE",
  "SONAR_TOKEN_FILE",
  "SCAN_TEST_LOG",
  "SCAN_TEST_EXIT",
  "SCAN_TEST_OUTPUT",
  "SCAN_TEST_STDERR",
  "SCAN_TEST_SLEEP",
  "SCAN_TEST_TASK_ID"
] as const;
const savedEnv = new Map<string, string | undefined>();

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-scan-"));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

interface Fixture {
  root: string;
  target: string;
  remote: string;
  baseSha: string;
  prSha: string;
  scannerBin: string;
  logFile: string;
  config: Config;
}

function scannerScript(): string {
  return `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const log = process.env.SCAN_TEST_LOG;
if (log) {
  appendFileSync(log, JSON.stringify({ args, cwd: process.cwd(), token: process.env.SONAR_TOKEN ?? null }) + "\\n");
}
if (process.env.SCAN_TEST_OUTPUT) process.stdout.write(process.env.SCAN_TEST_OUTPUT);
if (process.env.SCAN_TEST_STDERR) process.stderr.write(process.env.SCAN_TEST_STDERR);
if (process.env.SCAN_TEST_SLEEP) {
  await new Promise((resolve) => setTimeout(resolve, Number(process.env.SCAN_TEST_SLEEP)));
}
if (process.env.SCAN_TEST_TASK_ID) {
  mkdirSync(join(process.cwd(), ".scannerwork"), { recursive: true });
  writeFileSync(join(process.cwd(), ".scannerwork", "report-task.txt"), "ceTaskId=" + process.env.SCAN_TEST_TASK_ID + "\\n");
}
process.exit(Number(process.env.SCAN_TEST_EXIT ?? "0"));
`;
}

function setupFixture(): Fixture {
  const root = tempDir();
  const remote = join(root, "remote.git");
  const target = join(root, "target");
  mkdirSync(join(target, "src", "lib"), { recursive: true });
  writeFileSync(join(target, "src", "lib", "a.js"), "const value = 1;\n");
  git(target, ["init", "-q", "-b", "master"]);
  git(target, ["config", "user.name", "Test"]);
  git(target, ["config", "user.email", "test@example.com"]);
  git(target, ["add", "."]);
  git(target, ["commit", "-q", "-m", "initial"]);
  const baseSha = git(target, ["rev-parse", "HEAD"]).trim();
  git(target, ["checkout", "-q", "-b", "feature"]);
  writeFileSync(join(target, "src", "lib", "a.js"), "const value = 2;\n");
  git(target, ["add", "."]);
  git(target, ["commit", "-q", "-m", "feature"]);
  const prSha = git(target, ["rev-parse", "HEAD"]).trim();
  git(target, ["checkout", "-q", "master"]);
  git(root, ["clone", "--no-hardlinks", "--bare", "-q", target, remote]);
  git(target, ["remote", "add", "origin", remote]);
  const scannerBin = join(root, "scanner.mjs");
  writeFileSync(scannerBin, scannerScript());
  const logFile = join(root, "scanner.log");
  const config: Config = {
    target: { owner: "rajj28", repo: "express", branch: "master", upstream: "expressjs/express" },
    github: { apiUrl: "https://api.github.com" },
    sonar: {
      hostUrl: "https://sonarcloud.io",
      organization: "org",
      projectKey: "key",
      scan: "crew"
    },
    commands: { test: "npm test", lint: "npm run lint" },
    rules: { allow: ["javascript:S1481"], include: [], exclude: [] },
    limits: { retries: 2, maxChangedLines: 200, itemTimeoutMs: 5000, nightHours: 8 },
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
      targetDir: target
    }
  };
  return { root, target, remote, baseSha, prSha, scannerBin, logFile, config };
}

interface ScannerCall {
  args: string[];
  cwd: string;
  token: string | null;
}

function readScannerCalls(logFile: string): ScannerCall[] {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as ScannerCall);
}

function propertiesOf(call: ScannerCall): Record<string, string> {
  const props: Record<string, string> = {};
  for (const arg of call.args) {
    if (arg === "-D") continue;
    const index = arg.indexOf("=");
    if (index > 0) props[arg.slice(0, index)] = arg.slice(index + 1);
  }
  return props;
}

type FetchHandler = (url: string, init?: RequestInit) => Response | Promise<Response>;

function fakeFetch(handlers: FetchHandler[]): {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  calls: { url: string; init?: RequestInit }[];
} {
  const calls: { url: string; init?: RequestInit }[] = [];
  let index = 0;
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    const handler = handlers[index];
    index += 1;
    if (handler === undefined) throw new Error(`Unexpected fetch call: ${url}`);
    return handler(url, init);
  };
  return { fetch: fetchFn, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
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

describe("scan helpers", () => {
  it("resolves the installed @sonar/scan local bin", () => {
    const bin = resolveScannerBin();
    expect(bin.endsWith(join("bin", "sonar-scanner.js"))).toBe(true);
    expect(existsSync(bin)).toBe(true);
  });

  it("redacts tokens and token-like values from scanner output", () => {
    const token = "squ_abcdefghijklmnopqrstuvwxyz0123456789";
    const text = `token=${token} Authorization: Bearer ${token} ghp_${"a".repeat(36)}`;
    const redacted = redactScanOutput(text, token);
    expect(redacted).not.toContain(token);
    expect(redacted).not.toContain("ghp_");
    expect(redacted).toContain("[redacted]");
  });
});

describe("createScan", () => {
  it("scans a pull request at the exact sha from an ordinary clone and keeps the token out of args", async () => {
    const f = setupFixture();
    process.env.SCAN_TEST_LOG = f.logFile;
    const scan = createScan(f.config, {
      token: "squ_secret_token",
      scannerBin: f.scannerBin,
      sleep: async () => {}
    });

    const result = await scan.scanPullRequest({
      sha: f.prSha,
      prNumber: 7,
      branch: "night-shift/item",
      base: "master"
    });

    expect(result.ok).toBe(true);
    expect(result.sha).toBe(f.prSha);
    expect(result.result).toBe("success");
    const calls = readScannerCalls(f.logFile);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.cwd).toBe(join(f.target, ".worktrees", ".scan"));
    expect(call.token).toBe("squ_secret_token");
    expect(call.args.join(" ")).not.toContain("squ_secret_token");
    expect(propertiesOf(call)).toMatchObject({
      "sonar.host.url": "https://sonarcloud.io",
      "sonar.organization": "org",
      "sonar.projectKey": "key",
      "sonar.pullrequest.key": "7",
      "sonar.pullrequest.branch": "night-shift/item",
      "sonar.pullrequest.base": "master",
      "sonar.scm.revision": f.prSha,
      "sonar.sources": "src",
      "sonar.exclusions": "src/test/**"
    });

    const scanDir = join(f.target, ".worktrees", ".scan");
    expect(existsSync(join(scanDir, ".git"))).toBe(true);
    expect(git(scanDir, ["rev-parse", "HEAD"]).trim()).toBe(f.prSha);
    expect(git(scanDir, ["rev-parse", "--verify", "refs/remotes/origin/master"]).trim()).toBe(
      f.baseSha
    );
    expect(git(f.target, ["status", "--porcelain"]).trim()).toBe("");
    expect(readFileSync(join(f.target, ".git", "info", "exclude"), "utf8")).toContain(
      ".worktrees/"
    );
  });

  it("uses sonar.sources and sonar.exclusions from the config", async () => {
    const f = setupFixture();
    f.config.sonar.sources = "lib";
    f.config.sonar.exclusions = "test/**";
    process.env.SCAN_TEST_LOG = f.logFile;
    const scan = createScan(f.config, {
      token: "squ_secret_token",
      scannerBin: f.scannerBin,
      sleep: async () => {}
    });

    const result = await scan.scanPullRequest({
      sha: f.prSha,
      prNumber: 7,
      branch: "b",
      base: "master"
    });

    expect(result.ok).toBe(true);
    const props = propertiesOf(readScannerCalls(f.logFile)[0]!);
    expect(props["sonar.sources"]).toBe("lib");
    expect(props["sonar.exclusions"]).toBe("test/**");
  });

  it("passes sonar.javascript.lcov.reportPaths only when the coverage report exists", async () => {
    const f = setupFixture();
    process.env.SCAN_TEST_LOG = f.logFile;
    const scan = createScan(f.config, {
      token: "squ_secret_token",
      scannerBin: f.scannerBin,
      sleep: async () => {}
    });
    const report = join(f.root, "lcov.info");
    writeFileSync(report, "SF:src/lib/a.js\nend_of_record\n");
    await scan.scanPullRequest({ sha: f.prSha, prNumber: 7, branch: "b", base: "master", coverageReport: report });
    await scan.scanPullRequest({ sha: f.prSha, prNumber: 7, branch: "b", base: "master", coverageReport: join(f.root, "missing.info") });
    const calls = readScannerCalls(f.logFile);
    expect(propertiesOf(calls[0]!)["sonar.javascript.lcov.reportPaths"]).toBe(report);
    expect(propertiesOf(calls[1]!)["sonar.javascript.lcov.reportPaths"]).toBeUndefined();
  });

  it("redacts scanner output before returning it", async () => {
    const f = setupFixture();
    process.env.SCAN_TEST_LOG = f.logFile;
    process.env.SCAN_TEST_OUTPUT = "token is squ_secret_token\n";
    process.env.SCAN_TEST_STDERR = "Authorization: Bearer squ_secret_token\n";
    const scan = createScan(f.config, {
      token: "squ_secret_token",
      scannerBin: f.scannerBin,
      sleep: async () => {}
    });

    const result = await scan.scanPullRequest({
      sha: f.prSha,
      prNumber: 7,
      branch: "b",
      base: "master"
    });

    expect(result.ok).toBe(true);
    expect(result.output).not.toContain("squ_secret_token");
    expect(result.output).toContain("[redacted]");
  });

  it("redacts the token from a failed scan reason", async () => {
    const f = setupFixture();
    process.env.SCAN_TEST_LOG = f.logFile;
    process.env.SCAN_TEST_EXIT = "1";
    process.env.SCAN_TEST_STDERR = "Invalid token squ_secret_token\n";
    const scan = createScan(f.config, {
      token: "squ_secret_token",
      scannerBin: f.scannerBin,
      sleep: async () => {}
    });

    const result = await scan.scanPullRequest({
      sha: f.prSha,
      prNumber: 7,
      branch: "b",
      base: "master"
    });

    expect(result.ok).toBe(false);
    expect(result.reason).not.toContain("squ_secret_token");
    expect(result.reason).toContain("[redacted]");
  });

  it("treats a scanner network failure as a service problem", async () => {
    const f = setupFixture();
    process.env.SCAN_TEST_LOG = f.logFile;
    process.env.SCAN_TEST_EXIT = "1";
    process.env.SCAN_TEST_STDERR = "Could not resolve host: sonarcloud.io\n";
    const scan = createScan(f.config, {
      token: "squ_test_token_1234567890",
      scannerBin: f.scannerBin,
      sleep: async () => {}
    });

    const result = await scan.scanPullRequest({
      sha: f.prSha,
      prNumber: 7,
      branch: "b",
      base: "master"
    });

    expect(result.ok).toBe(false);
    expect(result.serviceProblem).toBe(true);
    expect(result.service).toBe("sonarqube");
    expect(result.result).toBe("service-problem");
  });

  it("treats a scanner configuration failure as a failed scan, not a service problem", async () => {
    const f = setupFixture();
    process.env.SCAN_TEST_LOG = f.logFile;
    process.env.SCAN_TEST_EXIT = "1";
    process.env.SCAN_TEST_STDERR = "Invalid value for sonar.projectKey\n";
    const scan = createScan(f.config, {
      token: "squ_test_token_1234567890",
      scannerBin: f.scannerBin,
      sleep: async () => {}
    });

    const result = await scan.scanPullRequest({
      sha: f.prSha,
      prNumber: 7,
      branch: "b",
      base: "master"
    });

    expect(result.ok).toBe(false);
    expect(result.serviceProblem).toBeUndefined();
    expect(result.result).toBe("failed");
  });

  it("treats a scanner timeout as a service problem", async () => {
    const f = setupFixture();
    process.env.SCAN_TEST_LOG = f.logFile;
    process.env.SCAN_TEST_SLEEP = "5000";
    const scan = createScan(f.config, {
      token: "squ_test_token_1234567890",
      scannerBin: f.scannerBin,
      scanTimeoutMs: 50,
      sleep: async () => {}
    });

    const result = await scan.scanPullRequest({
      sha: f.prSha,
      prNumber: 7,
      branch: "b",
      base: "master"
    });

    expect(result.ok).toBe(false);
    expect(result.serviceProblem).toBe(true);
    expect(result.service).toBe("sonarqube");
    expect(result.reason).toContain("timed out");
  });

  it("fails without a token", async () => {
    const f = setupFixture();
    const scan = createScan(f.config, { scannerBin: f.scannerBin, sleep: async () => {} });

    const result = await scan.scanPullRequest({
      sha: f.prSha,
      prNumber: 7,
      branch: "b",
      base: "master"
    });

    expect(result.ok).toBe(false);
    expect(result.result).toBe("failed");
    expect(result.reason).toContain("Missing SonarQube token");
  });

  it("scans the base branch and waits for its background task", async () => {
    const f = setupFixture();
    process.env.SCAN_TEST_LOG = f.logFile;
    process.env.SCAN_TEST_TASK_ID = "task-1";
    const { fetch, calls } = fakeFetch([
      () => jsonResponse({ task: { status: "PENDING" } }),
      () => jsonResponse({ task: { status: "SUCCESS" } })
    ]);
    const scan = createScan(f.config, {
      token: "squ_secret_token",
      scannerBin: f.scannerBin,
      fetch,
      sleep: async () => {},
      taskPollMs: 1
    });

    const result = await scan.scanBranch({ base: "master", sha: f.baseSha });

    expect(result.ok).toBe(true);
    expect(result.sha).toBe(f.baseSha);
    expect(result.result).toBe("success");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe("https://sonarcloud.io/api/ce/task?id=task-1");
    expect(calls[0]!.init?.headers).toMatchObject({
      Authorization: "Bearer squ_secret_token"
    });
    const call = readScannerCalls(f.logFile)[0]!;
    const props = propertiesOf(call);
    expect(props["sonar.branch.name"]).toBe("master");
    expect(props["sonar.scm.revision"]).toBe(f.baseSha);
    expect(props["sonar.pullrequest.key"]).toBeUndefined();
    expect(git(join(f.target, ".worktrees", ".scan"), ["rev-parse", "HEAD"]).trim()).toBe(
      f.baseSha
    );
  });

  it("reports a failed base branch task as a failed scan", async () => {
    const f = setupFixture();
    process.env.SCAN_TEST_LOG = f.logFile;
    process.env.SCAN_TEST_TASK_ID = "task-2";
    const { fetch } = fakeFetch([
      () => jsonResponse({ task: { status: "FAILURE", errorMessage: "quality gate failed" } })
    ]);
    const scan = createScan(f.config, {
      token: "squ_test_token_1234567890",
      scannerBin: f.scannerBin,
      fetch,
      sleep: async () => {},
      taskPollMs: 1
    });

    const result = await scan.scanBranch({ base: "master", sha: f.baseSha });

    expect(result.ok).toBe(false);
    expect(result.result).toBe("failed");
    expect(result.reason).toContain("quality gate failed");
  });

  it("treats a task polling network error as a service problem", async () => {
    const f = setupFixture();
    process.env.SCAN_TEST_LOG = f.logFile;
    process.env.SCAN_TEST_TASK_ID = "task-3";
    const { fetch } = fakeFetch([
      () => {
        throw new Error("fetch failed: ECONNRESET");
      }
    ]);
    const scan = createScan(f.config, {
      token: "squ_test_token_1234567890",
      scannerBin: f.scannerBin,
      fetch,
      sleep: async () => {},
      retries: 0,
      taskPollMs: 1
    });

    const result = await scan.scanBranch({ base: "master", sha: f.baseSha });

    expect(result.ok).toBe(false);
    expect(result.serviceProblem).toBe(true);
    expect(result.service).toBe("sonarqube");
  });

  it("fails when the scanner does not write report-task.txt", async () => {
    const f = setupFixture();
    process.env.SCAN_TEST_LOG = f.logFile;
    const scan = createScan(f.config, {
      token: "squ_test_token_1234567890",
      scannerBin: f.scannerBin,
      sleep: async () => {}
    });

    const result = await scan.scanBranch({ base: "master", sha: f.baseSha });

    expect(result.ok).toBe(false);
    expect(result.result).toBe("failed");
    expect(result.reason).toContain("report-task.txt");
  });

  it("treats a task timeout as a service problem", async () => {
    const f = setupFixture();
    process.env.SCAN_TEST_LOG = f.logFile;
    process.env.SCAN_TEST_TASK_ID = "task-4";
    const { fetch } = fakeFetch([() => jsonResponse({ task: { status: "PENDING" } })]);
    const scan = createScan(f.config, {
      token: "squ_test_token_1234567890",
      scannerBin: f.scannerBin,
      fetch,
      sleep: async () => {},
      taskTimeoutMs: 0,
      taskPollMs: 1
    });

    const result = await scan.scanBranch({ base: "master", sha: f.baseSha });

    expect(result.ok).toBe(false);
    expect(result.serviceProblem).toBe(true);
    expect(result.service).toBe("sonarqube");
    expect(result.reason).toContain("Timed out");
  });

  it("resolves the base branch sha from origin", async () => {
    const f = setupFixture();
    const scan = createScan(f.config, {
      token: "squ_test_token_1234567890",
      scannerBin: f.scannerBin,
      sleep: async () => {}
    });

    const sha = await scan.resolveBaseSha("master");

    expect(sha).toBe(f.baseSha);
  });

  it("reuses the scan clone and checks out each requested sha detached", async () => {
    const f = setupFixture();
    process.env.SCAN_TEST_LOG = f.logFile;
    process.env.SCAN_TEST_TASK_ID = "task-5";
    const { fetch } = fakeFetch([() => jsonResponse({ task: { status: "SUCCESS" } })]);
    const scan = createScan(f.config, {
      token: "squ_test_token_1234567890",
      scannerBin: f.scannerBin,
      fetch,
      sleep: async () => {},
      taskPollMs: 1
    });

    await scan.scanBranch({ base: "master", sha: f.baseSha });
    await scan.scanPullRequest({
      sha: f.prSha,
      prNumber: 7,
      branch: "b",
      base: "master"
    });

    const calls = readScannerCalls(f.logFile);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.cwd).toBe(calls[1]!.cwd);
    const scanDir = join(f.target, ".worktrees", ".scan");
    expect(git(scanDir, ["rev-parse", "HEAD"]).trim()).toBe(f.prSha);
    expect(git(scanDir, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe("HEAD");
  });

  it("clears a stale index.lock in the scan clone before reusing it", async () => {
    const f = setupFixture();
    process.env.SCAN_TEST_LOG = f.logFile;
    const scan = createScan(f.config, {
      token: "squ_test_token_1234567890",
      scannerBin: f.scannerBin,
      sleep: async () => {}
    });
    const input = { sha: f.prSha, prNumber: 7, branch: "b", base: "master" };
    expect((await scan.scanPullRequest(input)).ok).toBe(true);

    const scanDir = join(f.target, ".worktrees", ".scan");
    const gitDir = git(scanDir, ["rev-parse", "--absolute-git-dir"]).trim();
    const indexLock = join(gitDir, "index.lock");
    writeFileSync(indexLock, "");

    const result = await scan.scanPullRequest(input);
    expect(result.ok).toBe(true);
    expect(existsSync(indexLock)).toBe(false);
  });

  it("deletes leftover temporary clones and renames a complete clone into place", async () => {
    const f = setupFixture();
    process.env.SCAN_TEST_LOG = f.logFile;
    const worktreesDir = join(f.target, ".worktrees");
    const leftover = join(worktreesDir, ".scan.tmp-old");
    mkdirSync(leftover, { recursive: true });
    writeFileSync(join(leftover, "junk"), "junk\n");
    const scan = createScan(f.config, {
      token: "squ_test_token_1234567890",
      scannerBin: f.scannerBin,
      sleep: async () => {}
    });

    const result = await scan.scanPullRequest({
      sha: f.prSha,
      prNumber: 7,
      branch: "b",
      base: "master"
    });

    expect(result.ok).toBe(true);
    expect(existsSync(leftover)).toBe(false);
    expect(existsSync(join(worktreesDir, ".scan", ".git"))).toBe(true);
    expect(readdirSync(worktreesDir).filter((entry) => entry.startsWith(".scan.tmp-"))).toEqual([]);
  });
});
