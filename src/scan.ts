import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { readSecret } from "./config.ts";
import type {
  Config,
  ScanBranchInput,
  ScanPort,
  ScanPullRequestInput,
  ScanResult
} from "./types.ts";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface ScanOptions {
  fetch?: FetchLike;
  token?: string;
  scannerBin?: string;
  sleep?: (ms: number) => Promise<void>;
  retries?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
  scanTimeoutMs?: number;
  taskTimeoutMs?: number;
  taskPollMs?: number;
  targetDir?: string;
}

interface ExecOptions {
  cwd: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
}

interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

interface GitOptions {
  env?: NodeJS.ProcessEnv;
  retries?: number;
}

interface RequestOptions {
  fetch: FetchLike;
  sleep: (ms: number) => Promise<void>;
  retries: number;
  baseDelayMs: number;
  timeoutMs: number;
}

interface HttpError extends Error {
  status: number;
}

interface TaskWaitResult {
  ok: boolean;
  serviceProblem?: boolean;
  reason?: string;
}

const GIT_TIMEOUT_MS = 120_000;
const NETWORK_RETRIES = 2;
const RETRY_BACKOFF_MS = 200;
const REMOTE = "origin";
const SCAN_DIR_NAME = ".scan";
const MAX_OUTPUT_CHARS = 4000;
const DEFAULT_TASK_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_TASK_POLL_MS = 5000;
const DEFAULT_SONAR_SOURCES = "src";
const DEFAULT_SONAR_EXCLUSIONS = "src/test/**";

const SERVICE_HTTP_STATUSES = new Set([401, 402, 403, 429]);
const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "ECONNABORTED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET"
]);
const NETWORK_MESSAGE_PATTERNS: readonly RegExp[] = [
  /fetch failed/i,
  /network/i,
  /socket hang up/i,
  /connection (?:refused|reset|closed|timed out)/i,
  /getaddrinfo/i,
  /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNABORTED|EHOSTUNREACH|ENETUNREACH/i,
  /timed? ?out/i,
  /aborted/i,
  /service unavailable/i,
  /bad gateway/i,
  /gateway timeout/i,
  /too many requests/i,
  /rate.?limit/i,
  /could not resolve host/i,
  /unable to access/i,
  /remote end hung up/i,
  /RPC failed/i,
  /TLS/i,
  /certificate/i,
  /\bHTTP\s+(?:401|402|403|429|5\d\d)\b/i,
  /\bstatus(?:\s+code)?\s*[:=]?\s*(?:401|402|403|429|5\d\d)\b/i
];
const TOKEN_PATTERNS: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\b(?:token|secret|password|passwd|api[_-]?key)\s*[:=]\s*\S+/gi,
  /\bhttps?:\/\/[^/\s:@]+:[^/\s@]+@/gi,
  /\b[A-Fa-f0-9]{32,}\b/g,
  /\b[A-Za-z0-9+/=_-]{40,}\b/g
];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const record = error as { status?: unknown; statusCode?: unknown; cause?: unknown };
  if (typeof record.status === "number") return record.status;
  if (typeof record.statusCode === "number") return record.statusCode;
  if (record.cause !== undefined) {
    const nested = statusOf(record.cause);
    if (nested !== undefined) return nested;
  }
  const message = error instanceof Error ? error.message : String(error);
  const match = /\bHTTP\s+(\d{3})\b/i.exec(message);
  return match === null ? undefined : Number(match[1]);
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const record = error as { code?: unknown; cause?: unknown };
  if (typeof record.code === "string") return record.code;
  if (record.cause !== undefined) return errorCodeOf(record.cause);
  return undefined;
}

function isServiceText(text: string): boolean {
  return NETWORK_MESSAGE_PATTERNS.some((pattern) => pattern.test(text));
}

function isServiceError(error: unknown): boolean {
  const status = statusOf(error);
  if (status !== undefined) {
    return SERVICE_HTTP_STATUSES.has(status) || status >= 500;
  }
  const code = errorCodeOf(error);
  if (code !== undefined && NETWORK_ERROR_CODES.has(code)) return true;
  return isServiceText(errorMessage(error));
}

function httpError(status: number, message: string): HttpError {
  return Object.assign(new Error(message), { status });
}

function isHttpError(error: unknown): error is HttpError {
  return error instanceof Error && typeof (error as { status?: unknown }).status === "number";
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function tail(text: string, max: number): string {
  return text.length <= max ? text : text.slice(text.length - max);
}

/** Redact tokens and token-like values from scanner output before storing it. */
export function redactScanOutput(text: string, token?: string): string {
  let value = text;
  if (token !== undefined && token !== "") {
    value = value.split(token).join("[redacted]");
  }
  for (const pattern of TOKEN_PATTERNS) {
    value = value.replace(pattern, "[redacted]");
  }
  if (value.length > MAX_OUTPUT_CHARS) value = value.slice(value.length - MAX_OUTPUT_CHARS);
  return value;
}

/** Resolve the installed @sonar/scan local bin. */
export function resolveScannerBin(): string {
  const require = createRequire(import.meta.url);
  const packagePath = require.resolve("@sonar/scan/package.json");
  return join(dirname(packagePath), "bin", "sonar-scanner.js");
}

function runFile(file: string, args: string[], options: ExecOptions): Promise<ExecResult> {
  return new Promise((resolveResult) => {
    execFile(
      file,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: 10 * 1024 * 1024,
        env: options.env ?? process.env
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolveResult({ exitCode: 0, stdout: String(stdout), stderr: String(stderr), timedOut: false });
          return;
        }
        const killed = (error as { killed?: boolean }).killed === true;
        const code = (error as { code?: unknown }).code;
        const exitCode = typeof code === "number" ? code : 1;
        resolveResult({
          exitCode,
          stdout: String(stdout),
          stderr: String(stderr) || error.message,
          timedOut: killed
        });
      }
    );
  });
}

async function git(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
  const retries = options.retries ?? 0;
  let lastMessage = "";
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const result = await runFile("git", args, {
      cwd,
      timeoutMs: GIT_TIMEOUT_MS,
      env: options.env
    });
    if (result.exitCode === 0) return result.stdout;
    lastMessage = result.stderr.trim() || `exit code ${result.exitCode}`;
    if (attempt < retries) await defaultSleep(RETRY_BACKOFF_MS * (attempt + 1));
  }
  throw new Error(`git ${args.join(" ")} failed: ${lastMessage}`);
}

async function refExists(cwd: string, ref: string): Promise<boolean> {
  const result = await runFile("git", ["rev-parse", "--verify", "--quiet", ref], {
    cwd,
    timeoutMs: GIT_TIMEOUT_MS
  });
  return result.exitCode === 0;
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

function isOrdinaryClone(path: string): boolean {
  const gitPath = join(path, ".git");
  if (!existsSync(gitPath)) return false;
  try {
    return statSync(gitPath).isDirectory();
  } catch {
    return false;
  }
}

async function isInsideWorkTree(path: string): Promise<boolean> {
  const result = await runFile("git", ["-C", path, "rev-parse", "--is-inside-work-tree"], {
    cwd: path,
    timeoutMs: GIT_TIMEOUT_MS
  });
  return result.exitCode === 0 && result.stdout.trim() === "true";
}

async function originUrlOf(targetDir: string): Promise<string> {
  const result = await runFile("git", ["-C", targetDir, "remote", "get-url", REMOTE], {
    cwd: targetDir,
    timeoutMs: GIT_TIMEOUT_MS
  });
  if (result.exitCode === 0 && result.stdout.trim() !== "") return result.stdout.trim();
  return targetDir;
}

async function ensureExcluded(targetDir: string, scanDir: string, worktreesDir: string): Promise<void> {
  const gitDir = (await git(targetDir, ["rev-parse", "--absolute-git-dir"])).trim();
  const infoDir = join(gitDir, "info");
  mkdirSync(infoDir, { recursive: true });
  const excludePath = join(infoDir, "exclude");
  const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
  const worktreesPath = resolve(targetDir, worktreesDir);
  let rel = relative(targetDir, worktreesPath).replace(/\\/g, "/");
  if (rel === "" || rel.startsWith("..") || rel.startsWith("/")) {
    rel = relative(targetDir, scanDir).replace(/\\/g, "/");
  }
  if (rel === "" || rel.startsWith("..") || rel.startsWith("/")) return;
  const pattern = rel.endsWith("/") ? rel : `${rel}/`;
  const lines = existing.split("\n").map((line) => line.trim());
  if (lines.includes(pattern) || lines.includes(pattern.slice(0, -1))) return;
  const prefix = existing === "" || existing.endsWith("\n") ? existing : `${existing}\n`;
  writeFileSync(excludePath, `${prefix}${pattern}\n`, "utf8");
}

async function ensureClone(targetDir: string, scanDir: string, worktreesDir: string): Promise<void> {
  if (isOrdinaryClone(scanDir) && (await isInsideWorkTree(scanDir))) {
    await ensureExcluded(targetDir, scanDir, worktreesDir);
    return;
  }
  if (existsSync(scanDir)) rmSync(scanDir, { recursive: true, force: true });
  mkdirSync(dirname(scanDir), { recursive: true });
  const url = await originUrlOf(targetDir);
  await git(dirname(scanDir), ["clone", "--quiet", url, scanDir], {
    env: authEnv(),
    retries: NETWORK_RETRIES
  });
  await ensureExcluded(targetDir, scanDir, worktreesDir);
}

async function fetchOrigin(scanDir: string): Promise<void> {
  await git(scanDir, ["fetch", REMOTE], { env: authEnv(), retries: NETWORK_RETRIES });
}

async function ensureOriginBase(scanDir: string, base: string): Promise<void> {
  const ref = `refs/remotes/${REMOTE}/${base}`;
  if (await refExists(scanDir, ref)) return;
  await git(scanDir, ["fetch", REMOTE, `${base}:${ref}`], {
    env: authEnv(),
    retries: NETWORK_RETRIES
  });
}

async function checkoutSha(scanDir: string, sha: string): Promise<void> {
  if (!(await refExists(scanDir, `${sha}^{commit}`))) {
    await git(scanDir, ["fetch", REMOTE, sha], { env: authEnv(), retries: NETWORK_RETRIES });
  }
  await git(scanDir, ["checkout", "--force", "--detach", sha]);
  rmSync(join(scanDir, ".scannerwork"), { recursive: true, force: true });
}

function readTaskId(scanDir: string): string | null {
  const path = join(scanDir, ".scannerwork", "report-task.txt");
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8");
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("ceTaskId=")) {
      const value = trimmed.slice("ceTaskId=".length).trim();
      return value === "" ? null : value;
    }
  }
  return null;
}

function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get("retry-after");
  if (header === null) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return undefined;
}

async function fetchWithTimeout(
  fetchFn: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function requestJson<T>(url: string, init: RequestInit, options: RequestOptions): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= options.retries; attempt += 1) {
    try {
      const response = await fetchWithTimeout(options.fetch, url, init, options.timeoutMs);
      if (response.status === 429 || response.status >= 500) {
        const body = await response.text().catch(() => "");
        if (attempt < options.retries) {
          const delay = retryAfterMs(response) ?? options.baseDelayMs * 2 ** attempt;
          await options.sleep(delay);
          continue;
        }
        throw httpError(response.status, `HTTP ${response.status} for ${url}: ${body}`);
      }
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw httpError(response.status, `HTTP ${response.status} for ${url}: ${body}`);
      }
      return (await response.json()) as T;
    } catch (error) {
      if (isHttpError(error)) throw error;
      lastError = error;
      if (attempt < options.retries) {
        await options.sleep(options.baseDelayMs * 2 ** attempt);
        continue;
      }
      throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function elapsedSeconds(started: number): number {
  return Math.round(((Date.now() - started) / 1000) * 1000) / 1000;
}

/** Create the SonarQube scan port that runs the installed @sonar/scan local bin. */
export function createScan(config: Config, options: ScanOptions = {}): ScanPort {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const sleep = options.sleep ?? defaultSleep;
  const retries = options.retries ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const scanTimeoutMs = options.scanTimeoutMs ?? config.limits.itemTimeoutMs;
  const taskTimeoutMs = options.taskTimeoutMs ?? DEFAULT_TASK_TIMEOUT_MS;
  const taskPollMs = Math.max(1, options.taskPollMs ?? DEFAULT_TASK_POLL_MS);
  const targetDir = resolve(process.cwd(), options.targetDir ?? config.paths.targetDir);
  const scanDir = resolve(targetDir, config.paths.worktreesDir, SCAN_DIR_NAME);
  const baseUrl = config.sonar.hostUrl.replace(/\/+$/, "");
  const requestOptions: RequestOptions = {
    fetch: fetchFn,
    sleep,
    retries,
    baseDelayMs,
    timeoutMs
  };

  function readToken(): string | null {
    try {
      return options.token ?? readSecret("SONAR_TOKEN_FILE");
    } catch {
      return null;
    }
  }

  function scannerBin(): string {
    return options.scannerBin ?? resolveScannerBin();
  }

  async function runScanner(
    properties: Record<string, string>,
    token: string
  ): Promise<ExecResult & { output: string }> {
    const pairs: string[] = [];
    for (const [key, value] of Object.entries(properties)) {
      if (/token|login/i.test(key)) continue;
      pairs.push(`${key}=${value}`);
    }
    const args = pairs.length === 0 ? [] : ["-D", ...pairs];
    const env: NodeJS.ProcessEnv = { ...process.env, SONAR_TOKEN: token };
    const result = await runFile(process.execPath, [scannerBin(), ...args], {
      cwd: scanDir,
      timeoutMs: scanTimeoutMs,
      env
    });
    return { ...result, output: `${result.stdout}${result.stderr}` };
  }

  function serviceFailure(
    sha: string,
    seconds: number,
    reason: string,
    token: string,
    output?: string
  ): ScanResult {
    const result: ScanResult = {
      ok: false,
      sha,
      seconds,
      result: "service-problem",
      serviceProblem: true,
      service: "sonarqube",
      reason: redactScanOutput(reason, token)
    };
    if (output !== undefined) result.output = output;
    return result;
  }

  function failedResult(
    sha: string,
    seconds: number,
    reason: string,
    token: string,
    output?: string
  ): ScanResult {
    const result: ScanResult = {
      ok: false,
      sha,
      seconds,
      result: "failed",
      reason: redactScanOutput(reason, token)
    };
    if (output !== undefined) result.output = output;
    return result;
  }

  async function waitForTask(taskId: string, token: string): Promise<TaskWaitResult> {
    const url = `${baseUrl}/api/ce/task?id=${encodeURIComponent(taskId)}`;
    const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    const started = Date.now();
    while (true) {
      try {
        const data = await requestJson<{ task?: { status?: string; errorMessage?: string } }>(
          url,
          { method: "GET", headers },
          requestOptions
        );
        const status = data.task?.status ?? "";
        if (status === "SUCCESS") return { ok: true };
        if (status === "FAILURE" || status === "CANCELED") {
          return {
            ok: false,
            reason: redactScanOutput(data.task?.errorMessage ?? `SonarQube task ${status}`, token)
          };
        }
      } catch (error) {
        return {
          ok: false,
          serviceProblem: true,
          reason: redactScanOutput(errorMessage(error), token)
        };
      }
      if (Date.now() - started >= taskTimeoutMs) {
        return {
          ok: false,
          serviceProblem: true,
          reason: `Timed out waiting for SonarQube task ${taskId}`
        };
      }
      await sleep(taskPollMs);
    }
  }

  async function resolveBaseSha(base: string): Promise<string> {
    await ensureClone(targetDir, scanDir, config.paths.worktreesDir);
    await fetchOrigin(scanDir);
    await ensureOriginBase(scanDir, base);
    return (await git(scanDir, ["rev-parse", `refs/remotes/${REMOTE}/${base}`])).trim();
  }

  async function scanPullRequest(input: ScanPullRequestInput): Promise<ScanResult> {
    const started = Date.now();
    const token = readToken();
    if (token === null) {
      return failedResult(input.sha, 0, "Missing SonarQube token", "");
    }
    try {
      await ensureClone(targetDir, scanDir, config.paths.worktreesDir);
      await fetchOrigin(scanDir);
      await ensureOriginBase(scanDir, input.base);
      await checkoutSha(scanDir, input.sha);
      const properties: Record<string, string> = {
        "sonar.host.url": config.sonar.hostUrl,
        "sonar.organization": config.sonar.organization,
        "sonar.projectKey": config.sonar.projectKey,
        "sonar.pullrequest.key": String(input.prNumber),
        "sonar.pullrequest.branch": input.branch,
        "sonar.pullrequest.base": input.base,
        "sonar.scm.revision": input.sha,
        "sonar.sources": config.sonar.sources ?? DEFAULT_SONAR_SOURCES,
        "sonar.exclusions": config.sonar.exclusions ?? DEFAULT_SONAR_EXCLUSIONS
      };
      const exec = await runScanner(properties, token);
      const seconds = elapsedSeconds(started);
      const output = redactScanOutput(exec.output, token);
      if (exec.timedOut) {
        return serviceFailure(input.sha, seconds, "SonarQube scan timed out", token, output);
      }
      if (exec.exitCode !== 0) {
        if (isServiceText(exec.output)) {
          return serviceFailure(
            input.sha,
            seconds,
            `SonarQube scan failed: ${tail(exec.output, 500)}`,
            token,
            output
          );
        }
        return failedResult(input.sha, seconds, tail(exec.output, 500), token, output);
      }
      return { ok: true, sha: input.sha, seconds, result: "success", output };
    } catch (error) {
      const seconds = elapsedSeconds(started);
      const message = errorMessage(error);
      if (isServiceError(error) || isServiceText(message)) {
        return serviceFailure(input.sha, seconds, message, token);
      }
      return failedResult(input.sha, seconds, message, token);
    }
  }

  async function scanBranch(input: ScanBranchInput): Promise<ScanResult> {
    const started = Date.now();
    const token = readToken();
    if (token === null) {
      return failedResult(input.sha, 0, "Missing SonarQube token", "");
    }
    try {
      await ensureClone(targetDir, scanDir, config.paths.worktreesDir);
      await fetchOrigin(scanDir);
      await ensureOriginBase(scanDir, input.base);
      await checkoutSha(scanDir, input.sha);
      const properties: Record<string, string> = {
        "sonar.host.url": config.sonar.hostUrl,
        "sonar.organization": config.sonar.organization,
        "sonar.projectKey": config.sonar.projectKey,
        "sonar.branch.name": input.base,
        "sonar.scm.revision": input.sha,
        "sonar.sources": config.sonar.sources ?? DEFAULT_SONAR_SOURCES,
        "sonar.exclusions": config.sonar.exclusions ?? DEFAULT_SONAR_EXCLUSIONS
      };
      const exec = await runScanner(properties, token);
      const output = redactScanOutput(exec.output, token);
      if (exec.timedOut) {
        return serviceFailure(input.sha, elapsedSeconds(started), "SonarQube scan timed out", token, output);
      }
      if (exec.exitCode !== 0) {
        if (isServiceText(exec.output)) {
          return serviceFailure(
            input.sha,
            elapsedSeconds(started),
            `SonarQube scan failed: ${tail(exec.output, 500)}`,
            token,
            output
          );
        }
        return failedResult(input.sha, elapsedSeconds(started), tail(exec.output, 500), token, output);
      }
      const taskId = readTaskId(scanDir);
      if (taskId === null) {
        return failedResult(
          input.sha,
          elapsedSeconds(started),
          "SonarQube did not write .scannerwork/report-task.txt",
          token,
          output
        );
      }
      const task = await waitForTask(taskId, token);
      const seconds = elapsedSeconds(started);
      if (task.serviceProblem === true) {
        return serviceFailure(input.sha, seconds, task.reason ?? "SonarQube task failed", token, output);
      }
      if (!task.ok) {
        return failedResult(input.sha, seconds, task.reason ?? "SonarQube task failed", token, output);
      }
      return { ok: true, sha: input.sha, seconds, result: "success", output };
    } catch (error) {
      const seconds = elapsedSeconds(started);
      const message = errorMessage(error);
      if (isServiceError(error) || isServiceText(message)) {
        return serviceFailure(input.sha, seconds, message, token);
      }
      return failedResult(input.sha, seconds, message, token);
    }
  }

  return { resolveBaseSha, scanPullRequest, scanBranch };
}
