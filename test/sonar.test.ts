import { describe, expect, it } from "vitest";
import { createSonar } from "../src/sonar.ts";
import type { Config } from "../src/types.ts";

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
}

type FetchHandler = (url: string, init?: RequestInit) => Response | Promise<Response>;

function fakeFetch(handlers: FetchHandler[]): {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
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

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
}

function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    target: { owner: "rajj28", repo: "express", branch: "master", upstream: "expressjs/express" },
    github: { apiUrl: "https://api.github.com" },
    sonar: { hostUrl: "https://sonarcloud.io", organization: "rajj28", projectKey: "rajj28_express", scan: "automatic" },
    commands: { test: "npm test", lint: "npm run lint" },
    rules: { allow: ["javascript:S1481", "javascript:S1854"], include: [], exclude: [] },
    limits: { retries: 2, maxChangedLines: 200, itemTimeoutMs: 1000, nightHours: 8 },
    tirion: {
      modelProfile: "sarvam",
      profiles: {
        sarvam: {
          provider: "sarvam",
          model: "deepseekv4.1-flash-1214",
          pricing: { currency: "INR", inputPerMillion: 14, cachedInputPerMillion: 0.25, outputPerMillion: 55 }
        }
      }
    },
    paths: { stateDir: "state", runsDir: "runs", worktreesDir: ".worktrees", targetDir: "../moment-fork" },
    ...overrides
  };
}

describe("createSonar", () => {
  it("lists open issues on the configured branch filtered by the allowlist, paged", async () => {
    const { fetch, calls } = fakeFetch([
      () =>
        jsonResponse({
          total: 2,
          issues: [
            {
              key: "issue-1",
              rule: "javascript:S1481",
              component: "rajj28_express:lib/a.js",
              line: 12,
              message: "Remove unused var",
              status: "OPEN",
              severity: "MAJOR",
              type: "CODE_SMELL"
            }
          ]
        }),
      () =>
        jsonResponse({
          total: 2,
          issues: [
            {
              key: "issue-2",
              rule: "javascript:S1854",
              component: "lib/b.js",
              message: "Useless assignment",
              status: "OPEN"
            }
          ]
        })
    ]);
    const sonar = createSonar(testConfig(), { fetch, token: "sonar-token", sleep: async () => {} });
    const issues = await sonar.listIssues();
    expect(issues).toEqual([
      {
        key: "issue-1",
        rule: "javascript:S1481",
        file: "lib/a.js",
        line: 12,
        message: "Remove unused var",
        status: "OPEN",
        severity: "MAJOR",
        type: "CODE_SMELL"
      },
      {
        key: "issue-2",
        rule: "javascript:S1854",
        file: "lib/b.js",
        message: "Useless assignment",
        status: "OPEN"
      }
    ]);
    expect(calls).toHaveLength(2);
    const first = new URL(calls[0]!.url);
    expect(first.origin + first.pathname).toBe("https://sonarcloud.io/api/issues/search");
    expect(first.searchParams.get("organization")).toBe("rajj28");
    expect(first.searchParams.get("componentKeys")).toBe("rajj28_express");
    expect(first.searchParams.get("branch")).toBe("master");
    expect(first.searchParams.get("resolved")).toBe("false");
    expect(first.searchParams.get("rules")).toBe("javascript:S1481,javascript:S1854");
    expect(first.searchParams.get("ps")).toBe("500");
    expect(first.searchParams.get("p")).toBe("1");
    const second = new URL(calls[1]!.url);
    expect(second.searchParams.get("p")).toBe("2");
    expect(calls[0]!.init?.headers).toMatchObject({ Authorization: "Bearer sonar-token" });
  });

  it("returns no issues without calling Sonar when the allowlist is empty", async () => {
    const { fetch, calls } = fakeFetch([]);
    const sonar = createSonar(testConfig({ rules: { allow: [], include: [], exclude: [] } }), { fetch, token: "t" });
    await expect(sonar.listIssues()).resolves.toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("fetches one issue by key", async () => {
    const { fetch, calls } = fakeFetch([
      () =>
        jsonResponse({
          total: 1,
          issues: [
            {
              key: "issue-9",
              rule: "javascript:S1481",
              component: "rajj28_express:lib/c.js",
              line: 3,
              message: "m",
              status: "OPEN"
            }
          ]
        })
    ]);
    const sonar = createSonar(testConfig(), { fetch, token: "t" });
    const issue = await sonar.getIssue("issue-9");
    expect(issue).toEqual({
      key: "issue-9",
      rule: "javascript:S1481",
      file: "lib/c.js",
      line: 3,
      message: "m",
      status: "OPEN"
    });
    const url = new URL(calls[0]!.url);
    expect(url.searchParams.get("issues")).toBe("issue-9");
    expect(url.searchParams.get("organization")).toBe("rajj28");
  });

  it("throws when an issue key is not found", async () => {
    const { fetch } = fakeFetch([() => jsonResponse({ total: 0, issues: [] })]);
    const sonar = createSonar(testConfig(), { fetch, token: "t" });
    await expect(sonar.getIssue("missing")).rejects.toThrow(/not found/);
  });

  it("retries 429 and 5xx responses with backoff", async () => {
    const delays: number[] = [];
    const { fetch, calls } = fakeFetch([
      () => new Response("rate limited", { status: 429, headers: { "retry-after": "1" } }),
      () => new Response("server error", { status: 503 }),
      () => jsonResponse({ total: 0, issues: [] })
    ]);
    const sonar = createSonar(testConfig(), {
      fetch,
      token: "t",
      retries: 2,
      baseDelayMs: 100,
      sleep: async (ms) => {
        delays.push(ms);
      }
    });
    await expect(sonar.listIssues()).resolves.toEqual([]);
    expect(calls).toHaveLength(3);
    expect(delays).toEqual([1000, 200]);
  });

  it("does not retry non-retryable 4xx responses", async () => {
    const delays: number[] = [];
    const { fetch, calls } = fakeFetch([() => new Response("bad request", { status: 400 })]);
    const sonar = createSonar(testConfig(), {
      fetch,
      token: "t",
      retries: 3,
      baseDelayMs: 100,
      sleep: async (ms) => {
        delays.push(ms);
      }
    });
    await expect(sonar.listIssues()).rejects.toThrow(/HTTP 400/);
    expect(calls).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it("retries network failures", async () => {
    const delays: number[] = [];
    const { fetch, calls } = fakeFetch([
      () => {
        throw new Error("socket hang up");
      },
      () => jsonResponse({ total: 0, issues: [] })
    ]);
    const sonar = createSonar(testConfig(), {
      fetch,
      token: "t",
      retries: 1,
      baseDelayMs: 50,
      sleep: async (ms) => {
        delays.push(ms);
      }
    });
    await expect(sonar.listIssues()).resolves.toEqual([]);
    expect(calls).toHaveLength(2);
    expect(delays).toEqual([50]);
  });

  it("counts open issues for all rules and for the allowlist", async () => {
    const { fetch, calls } = fakeFetch([
      () => jsonResponse({ total: 42, issues: [] }),
      () => jsonResponse({ total: 7, issues: [] })
    ]);
    const sonar = createSonar(testConfig(), { fetch, token: "t" });

    await expect(sonar.countIssues?.({ allRules: true })).resolves.toBe(42);
    await expect(sonar.countIssues?.({ allRules: false })).resolves.toBe(7);

    const allUrl = new URL(calls[0]!.url);
    expect(allUrl.searchParams.get("rules")).toBeNull();
    expect(allUrl.searchParams.get("ps")).toBe("1");
    const allowedUrl = new URL(calls[1]!.url);
    expect(allowedUrl.searchParams.get("rules")).toBe("javascript:S1481,javascript:S1854");
  });

  it("lists all rules when allRules is true", async () => {
    const { fetch, calls } = fakeFetch([
      () =>
        jsonResponse({
          total: 1,
          issues: [
            {
              key: "issue-1",
              rule: "javascript:S1",
              component: "rajj28_express:lib/a.js",
              message: "m",
              status: "OPEN"
            }
          ]
        })
    ]);
    const sonar = createSonar(testConfig(), { fetch, token: "t" });

    const issues = await sonar.listIssues({ allRules: true });

    expect(issues).toHaveLength(1);
    expect(new URL(calls[0]!.url).searchParams.get("rules")).toBeNull();
  });

  it("fetches pull request findings with the right URLs and keeps only ERROR conditions", async () => {
    const { fetch, calls } = fakeFetch([
      () =>
        jsonResponse({
          total: 25,
          issues: [
            {
              key: "pr-issue-1",
              rule: "javascript:S1481",
              component: "rajj28_express:lib/a.js",
              line: 12,
              message: "Remove unused var",
              status: "OPEN",
              severity: "MAJOR",
              type: "CODE_SMELL"
            }
          ]
        }),
      () =>
        jsonResponse({
          projectStatus: {
            conditions: [
              {
                status: "ERROR",
                metricKey: "new_coverage",
                actualValue: "72.5",
                errorThreshold: "80",
                comparator: "LT"
              },
              {
                status: "OK",
                metricKey: "new_bugs",
                actualValue: "0",
                errorThreshold: "0",
                comparator: "GT"
              },
              {
                status: "ERROR",
                metricKey: "duplicated_lines_density",
                actualValue: "5.1",
                errorThreshold: "3",
                comparator: "GT"
              }
            ]
          }
        })
    ]);
    const sonar = createSonar(testConfig(), { fetch, token: "sonar-token", sleep: async () => {} });

    const findings = await sonar.pullRequestFindings?.(42);

    expect(findings).toEqual({
      issues: [
        {
          key: "pr-issue-1",
          rule: "javascript:S1481",
          file: "lib/a.js",
          line: 12,
          message: "Remove unused var",
          status: "OPEN",
          severity: "MAJOR",
          type: "CODE_SMELL"
        }
      ],
      totalIssues: 25,
      conditions: [
        {
          metric: "new_coverage",
          actual: "72.5",
          threshold: "80",
          comparator: "LT"
        },
        {
          metric: "duplicated_lines_density",
          actual: "5.1",
          threshold: "3",
          comparator: "GT"
        }
      ]
    });
    expect(calls).toHaveLength(2);
    const issuesUrl = new URL(calls[0]!.url);
    expect(issuesUrl.origin + issuesUrl.pathname).toBe("https://sonarcloud.io/api/issues/search");
    expect(issuesUrl.searchParams.get("organization")).toBe("rajj28");
    expect(issuesUrl.searchParams.get("componentKeys")).toBe("rajj28_express");
    expect(issuesUrl.searchParams.get("pullRequest")).toBe("42");
    expect(issuesUrl.searchParams.get("resolved")).toBe("false");
    expect(issuesUrl.searchParams.get("ps")).toBe("20");
    expect(issuesUrl.searchParams.get("p")).toBe("1");
    expect(issuesUrl.searchParams.get("rules")).toBeNull();
    expect(issuesUrl.searchParams.get("branch")).toBeNull();
    const statusUrl = new URL(calls[1]!.url);
    expect(statusUrl.origin + statusUrl.pathname).toBe(
      "https://sonarcloud.io/api/qualitygates/project_status"
    );
    expect(statusUrl.searchParams.get("projectKey")).toBe("rajj28_express");
    expect(statusUrl.searchParams.get("pullRequest")).toBe("42");
    expect(calls[0]!.init?.headers).toMatchObject({ Authorization: "Bearer sonar-token" });
    expect(calls[1]!.init?.headers).toMatchObject({ Authorization: "Bearer sonar-token" });
  });

  it("returns quality gate conditions when the issues call fails", async () => {
    const { fetch, calls } = fakeFetch([
      () => new Response("bad request", { status: 400 }),
      () =>
        jsonResponse({
          projectStatus: {
            conditions: [
              {
                status: "ERROR",
                metricKey: "new_coverage",
                actualValue: "72.5",
                errorThreshold: "80",
                comparator: "LT"
              }
            ]
          }
        })
    ]);
    const sonar = createSonar(testConfig(), { fetch, token: "t", sleep: async () => {} });

    const findings = await sonar.pullRequestFindings?.(7);

    expect(findings?.issues).toEqual([]);
    expect(findings?.conditions).toEqual([
      { metric: "new_coverage", actual: "72.5", threshold: "80", comparator: "LT" }
    ]);
    expect(calls).toHaveLength(2);
  });

  it("returns issues when the quality gate call fails", async () => {
    const { fetch, calls } = fakeFetch([
      () =>
        jsonResponse({
          total: 1,
          issues: [
            {
              key: "pr-issue-1",
              rule: "javascript:S1481",
              component: "rajj28_express:lib/a.js",
              message: "m",
              status: "OPEN"
            }
          ]
        }),
      () => new Response("bad request", { status: 400 })
    ]);
    const sonar = createSonar(testConfig(), { fetch, token: "t", sleep: async () => {} });

    const findings = await sonar.pullRequestFindings?.(7);

    expect(findings?.issues).toHaveLength(1);
    expect(findings?.totalIssues).toBe(1);
    expect(findings?.conditions).toEqual([]);
    expect(calls).toHaveLength(2);
  });

  it("throws when both pull request findings calls fail", async () => {
    const { fetch, calls } = fakeFetch([
      () => new Response("bad request", { status: 400 }),
      () => new Response("bad request", { status: 400 })
    ]);
    const sonar = createSonar(testConfig(), { fetch, token: "t", sleep: async () => {} });

    await expect(sonar.pullRequestFindings?.(7)).rejects.toThrow(/HTTP 400/);
    expect(calls).toHaveLength(2);
  });

  it("retries pull request findings calls at most once", async () => {
    const delays: number[] = [];
    const { fetch, calls } = fakeFetch([
      () => new Response("server error", { status: 503 }),
      () => jsonResponse({ projectStatus: { conditions: [] } }),
      () =>
        jsonResponse({
          total: 1,
          issues: [
            {
              key: "pr-issue-1",
              rule: "javascript:S1481",
              component: "rajj28_express:lib/a.js",
              message: "m",
              status: "OPEN"
            }
          ]
        })
    ]);
    const sonar = createSonar(testConfig(), {
      fetch,
      token: "t",
      retries: 3,
      baseDelayMs: 10,
      sleep: async (ms) => {
        delays.push(ms);
      }
    });

    const findings = await sonar.pullRequestFindings?.(7);

    expect(findings?.issues).toHaveLength(1);
    expect(calls).toHaveLength(3);
    expect(delays).toEqual([10]);
  });
});
