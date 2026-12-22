import { readSecret } from "./config.ts";
import type {
  Config,
  PullRequestFindings,
  SonarCountOptions,
  SonarIssue,
  SonarPort
} from "./types.ts";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

interface SonarOptions {
  fetch?: FetchLike;
  token?: string;
  sleep?: (ms: number) => Promise<void>;
  retries?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
}

interface SonarRawIssue {
  key: string;
  rule: string;
  component?: string;
  line?: number;
  message: string;
  status: string;
  severity?: string;
  type?: string;
}

interface SonarSearchResponse {
  total?: number;
  issues?: SonarRawIssue[];
}

interface SonarRawCondition {
  status?: string;
  metricKey?: string;
  actualValue?: string;
  errorThreshold?: string;
  comparator?: string;
}

interface SonarProjectStatusResponse {
  projectStatus?: {
    conditions?: SonarRawCondition[];
  };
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

/** Create the SonarCloud port for the configured project. */
export function createSonar(config: Config, options: SonarOptions = {}): SonarPort {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const token = options.token ?? readSecret("SONAR_TOKEN_FILE");
  const requestOptions: RequestOptions = {
    fetch: fetchFn,
    sleep: options.sleep ?? defaultSleep,
    retries: options.retries ?? 3,
    baseDelayMs: options.baseDelayMs ?? 500,
    timeoutMs: options.timeoutMs ?? 15000
  };
  const findingsRequestOptions: RequestOptions = {
    ...requestOptions,
    retries: Math.min(requestOptions.retries, 1)
  };
  const baseUrl = config.sonar.hostUrl.replace(/\/+$/, "");
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json"
  };

  function apiUrl(path: string, params: Record<string, string>): string {
    const search = new URLSearchParams(params);
    return `${baseUrl}${path}?${search.toString()}`;
  }

  function buildUrl(params: Record<string, string>): string {
    return apiUrl("/api/issues/search", params);
  }

  function mapIssue(raw: SonarRawIssue): SonarIssue {
    const prefix = `${config.sonar.projectKey}:`;
    const component = raw.component ?? "";
    const file = component.startsWith(prefix) ? component.slice(prefix.length) : component;
    const issue: SonarIssue = {
      key: raw.key,
      rule: raw.rule,
      file,
      message: raw.message,
      status: raw.status
    };
    if (typeof raw.line === "number") issue.line = raw.line;
    if (raw.severity !== undefined) issue.severity = raw.severity;
    if (raw.type !== undefined) issue.type = raw.type;
    return issue;
  }

  function searchParams(options: SonarCountOptions, pageSize: string, page: number): Record<string, string> {
    const params: Record<string, string> = {
      organization: config.sonar.organization,
      componentKeys: config.sonar.projectKey,
      branch: config.target.branch,
      resolved: "false",
      ps: pageSize,
      p: String(page)
    };
    if (options.allRules !== true) params.rules = config.rules.allow.join(",");
    return params;
  }

  async function listIssues(options: SonarCountOptions = {}): Promise<SonarIssue[]> {
    if (options.allRules !== true && config.rules.allow.length === 0) return [];
    const issues: SonarIssue[] = [];
    let page = 1;
    let total = Number.POSITIVE_INFINITY;
    while (issues.length < total) {
      const url = buildUrl(searchParams(options, "500", page));
      const data = await requestJson<SonarSearchResponse>(url, { method: "GET", headers }, requestOptions);
      const pageIssues = data.issues ?? [];
      for (const raw of pageIssues) issues.push(mapIssue(raw));
      total = typeof data.total === "number" ? data.total : issues.length;
      if (pageIssues.length === 0 || issues.length >= total) break;
      page += 1;
    }
    return issues;
  }

  async function countIssues(options: SonarCountOptions = {}): Promise<number> {
    if (options.allRules !== true && config.rules.allow.length === 0) return 0;
    const url = buildUrl(searchParams(options, "1", 1));
    const data = await requestJson<SonarSearchResponse>(url, { method: "GET", headers }, requestOptions);
    if (typeof data.total === "number") return data.total;
    return data.issues?.length ?? 0;
  }

  async function getIssue(key: string): Promise<SonarIssue> {
    const url = buildUrl({
      organization: config.sonar.organization,
      componentKeys: config.sonar.projectKey,
      issues: key
    });
    const data = await requestJson<SonarSearchResponse>(url, { method: "GET", headers }, requestOptions);
    const raw = data.issues?.[0];
    if (raw === undefined) throw new Error(`Sonar issue not found: ${key}`);
    return mapIssue(raw);
  }

  async function pullRequestFindings(prNumber: number): Promise<PullRequestFindings> {
    const issuesUrl = apiUrl("/api/issues/search", {
      organization: config.sonar.organization,
      componentKeys: config.sonar.projectKey,
      pullRequest: String(prNumber),
      resolved: "false",
      ps: "20",
      p: "1"
    });
    const statusUrl = apiUrl("/api/qualitygates/project_status", {
      projectKey: config.sonar.projectKey,
      pullRequest: String(prNumber)
    });
    const [issuesResult, statusResult] = await Promise.allSettled([
      requestJson<SonarSearchResponse>(issuesUrl, { method: "GET", headers }, findingsRequestOptions),
      requestJson<SonarProjectStatusResponse>(
        statusUrl,
        { method: "GET", headers },
        findingsRequestOptions
      )
    ]);
    if (issuesResult.status === "rejected" && statusResult.status === "rejected") {
      throw issuesResult.reason instanceof Error
        ? issuesResult.reason
        : new Error(String(issuesResult.reason));
    }
    const findings: PullRequestFindings = { issues: [], conditions: [] };
    if (issuesResult.status === "fulfilled") {
      const data = issuesResult.value;
      findings.issues = (data.issues ?? []).map(mapIssue);
      if (typeof data.total === "number") findings.totalIssues = data.total;
    }
    if (statusResult.status === "fulfilled") {
      const conditions = statusResult.value.projectStatus?.conditions ?? [];
      findings.conditions = conditions
        .filter((condition) => condition.status === "ERROR")
        .map((condition) => {
          const mapped: PullRequestFindings["conditions"][number] = {
            metric: condition.metricKey ?? ""
          };
          if (condition.actualValue !== undefined) mapped.actual = condition.actualValue;
          if (condition.errorThreshold !== undefined) mapped.threshold = condition.errorThreshold;
          if (condition.comparator !== undefined) mapped.comparator = condition.comparator;
          return mapped;
        });
    }
    return findings;
  }

  return { listIssues, countIssues, getIssue, pullRequestFindings };
}
