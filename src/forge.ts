import { readSecret } from "./config.ts";
import type {
  CheckRun,
  Config,
  CreatePullRequestInput,
  ForgePort,
  MergeResult,
  PullRequest,
  RepoInfo
} from "./types.ts";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

interface ForgeOptions {
  fetch?: FetchLike;
  token?: string;
  sleep?: (ms: number) => Promise<void>;
  retries?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
  checkTimeoutMs?: number;
  checkPollMs?: number;
}

interface GitHubRepoResponse {
  name: string;
  owner: { login: string };
  fork: boolean;
  parent: { name: string; owner: { login: string } } | null;
  default_branch: string;
}

interface GitHubPullResponse {
  number: number;
  html_url: string;
  state: string;
  merged?: boolean;
  merged_at?: string | null;
  head: { ref: string; sha: string };
  base: { ref: string };
}

interface GitHubCheckRunResponse {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  head_sha: string;
  app?: { slug?: string } | null;
}

interface GitHubCheckRunsResponse {
  total_count?: number;
  check_runs?: GitHubCheckRunResponse[];
}

interface GitHubMergeResponse {
  sha?: string;
  merged?: boolean;
  message?: string;
}

interface HttpError extends Error {
  status: number;
}

interface RequestOptions {
  fetch: FetchLike;
  sleep: (ms: number) => Promise<void>;
  retries: number;
  baseDelayMs: number;
  timeoutMs: number;
}

function httpError(status: number, message: string): HttpError {
  return Object.assign(new Error(message), { status });
}

function isHttpError(error: unknown): error is HttpError {
  return error instanceof Error && typeof (error as { status?: unknown }).status === "number";
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function mapPullRequest(raw: GitHubPullResponse): PullRequest {
  return {
    number: raw.number,
    url: raw.html_url,
    branch: raw.head.ref,
    baseBranch: raw.base.ref,
    headSha: raw.head.sha,
    state: raw.state === "open" ? "open" : "closed",
    merged: raw.merged === true || raw.merged_at != null
  };
}

function mapCheckStatus(status: string): CheckRun["status"] {
  if (status === "queued" || status === "in_progress" || status === "completed") return status;
  return "queued";
}

const SONAR_APP_SLUGS = new Set(["sonarqubecloud", "sonarcloud"]);

function isSonarCheck(run: CheckRun): boolean {
  const lower = run.name.toLowerCase();
  const nameMatches = lower.includes("sonarqube") || lower.includes("sonarcloud");
  const appSlug = run.appSlug?.toLowerCase();
  return nameMatches && appSlug !== undefined && SONAR_APP_SLUGS.has(appSlug);
}

/** Create the GitHub REST port for the configured fork. */
export function createForge(config: Config, options: ForgeOptions = {}): ForgePort {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const token = options.token ?? readSecret("GITHUB_TOKEN_FILE");
  const requestOptions: RequestOptions = {
    fetch: fetchFn,
    sleep: options.sleep ?? defaultSleep,
    retries: options.retries ?? 3,
    baseDelayMs: options.baseDelayMs ?? 500,
    timeoutMs: options.timeoutMs ?? 15000
  };
  const baseUrl = config.github.apiUrl.replace(/\/+$/, "");
  const owner = config.target.owner;
  const repo = config.target.repo;
  const repoPath = `${baseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json"
  };
  const checkTimeoutMs = options.checkTimeoutMs ?? 10 * 60 * 1000;
  const checkPollMs = Math.max(1, options.checkPollMs ?? 10_000);

  async function getRepo(): Promise<RepoInfo> {
    const raw = await requestJson<GitHubRepoResponse>(repoPath, { method: "GET", headers }, requestOptions);
    const info: RepoInfo = {
      owner: raw.owner.login,
      name: raw.name,
      fork: raw.fork,
      parent: raw.parent ? { owner: raw.parent.owner.login, name: raw.parent.name } : null,
      defaultBranch: raw.default_branch
    };
    if (!info.fork) throw new Error(`Target ${owner}/${repo} is not a fork`);
    if (info.owner.toLowerCase() !== owner.toLowerCase()) {
      throw new Error(`Target ${owner}/${repo} is not owned by ${owner}`);
    }
    return info;
  }

  async function findPullRequest(branch: string): Promise<PullRequest | null> {
    const params = new URLSearchParams({
      state: "all",
      head: `${owner}:${branch}`,
      per_page: "100"
    });
    const url = `${repoPath}/pulls?${params.toString()}`;
    const raw = await requestJson<GitHubPullResponse[]>(url, { method: "GET", headers }, requestOptions);
    const matches = raw.filter((pr) => pr.head.ref === branch);
    const chosen = matches.find((pr) => pr.state === "open") ?? matches[0];
    return chosen === undefined ? null : mapPullRequest(chosen);
  }

  async function createPullRequest(input: CreatePullRequestInput): Promise<PullRequest> {
    const existing = await findPullRequest(input.branch);
    if (existing !== null) return existing;
    const body = JSON.stringify({
      title: input.title,
      body: input.body,
      head: input.branch,
      base: input.base
    });
    try {
      const raw = await requestJson<GitHubPullResponse>(
        `${repoPath}/pulls`,
        { method: "POST", headers, body },
        requestOptions
      );
      return mapPullRequest(raw);
    } catch (error) {
      if (isHttpError(error) && error.status === 422) {
        const raced = await findPullRequest(input.branch);
        if (raced !== null) return raced;
      }
      throw error;
    }
  }

  async function getPullRequest(number: number): Promise<PullRequest> {
    const raw = await requestJson<GitHubPullResponse>(
      `${repoPath}/pulls/${number}`,
      { method: "GET", headers },
      requestOptions
    );
    return mapPullRequest(raw);
  }

  async function listCheckRuns(sha: string): Promise<CheckRun[]> {
    const runs: CheckRun[] = [];
    let page = 1;
    let total = Number.POSITIVE_INFINITY;
    while (runs.length < total) {
      const params = new URLSearchParams({ per_page: "100", page: String(page) });
      const url = `${repoPath}/commits/${encodeURIComponent(sha)}/check-runs?${params.toString()}`;
      const data = await requestJson<GitHubCheckRunsResponse>(url, { method: "GET", headers }, requestOptions);
      const pageRuns = data.check_runs ?? [];
      for (const raw of pageRuns) {
        const run: CheckRun = {
          id: raw.id,
          name: raw.name,
          status: mapCheckStatus(raw.status),
          conclusion: raw.conclusion,
          headSha: raw.head_sha
        };
        if (typeof raw.app?.slug === "string") run.appSlug = raw.app.slug;
        runs.push(run);
      }
      total = typeof data.total_count === "number" ? data.total_count : runs.length;
      if (pageRuns.length === 0 || runs.length >= total) break;
      page += 1;
    }
    return runs;
  }

  async function waitForSonarCheck(sha: string): Promise<{ ok: boolean; message?: string }> {
    const attempts = Math.max(1, Math.ceil(checkTimeoutMs / checkPollMs));
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const runs = await listCheckRuns(sha);
      const sonarRuns = runs.filter((run) => run.headSha === sha && isSonarCheck(run));
      if (sonarRuns.length > 0) {
        const failed = sonarRuns.find((run) => run.status === "completed" && run.conclusion !== "success");
        if (failed !== undefined) {
          return { ok: false, message: `SonarQube check concluded ${failed.conclusion ?? "unknown"}` };
        }
        if (sonarRuns.every((run) => run.status === "completed")) return { ok: true };
      }
      if (attempt < attempts - 1) await requestOptions.sleep(checkPollMs);
    }
    return { ok: false, message: `Timed out waiting for SonarQube check run on ${sha}` };
  }

  async function mergePullRequest(number: number, sha: string): Promise<MergeResult> {
    const pr = await getPullRequest(number);
    if (pr.merged) return { merged: true, sha: pr.headSha, message: "Pull request already merged" };
    if (pr.state === "closed") return { merged: false, message: "Pull request is closed" };
    if (pr.headSha !== sha) {
      return { merged: false, message: `Pull request head ${pr.headSha} does not match ${sha}` };
    }
    const check = await waitForSonarCheck(sha);
    if (!check.ok) return { merged: false, message: check.message };
    try {
      const raw = await requestJson<GitHubMergeResponse>(
        `${repoPath}/pulls/${number}/merge`,
        { method: "PUT", headers, body: JSON.stringify({ sha }) },
        requestOptions
      );
      return {
        merged: raw.merged !== false,
        sha: raw.sha ?? sha,
        message: raw.message
      };
    } catch (error) {
      if (isHttpError(error) && (error.status === 405 || error.status === 409)) {
        const latest = await getPullRequest(number);
        if (latest.merged) return { merged: true, sha: latest.headSha, message: "Pull request already merged" };
        return { merged: false, message: error.message };
      }
      throw error;
    }
  }

  return { getRepo, findPullRequest, createPullRequest, getPullRequest, listCheckRuns, mergePullRequest };
}
