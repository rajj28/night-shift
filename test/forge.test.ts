import { describe, expect, it } from "vitest";
import { createForge } from "../src/forge.ts";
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
    rules: { allow: ["javascript:S1481"], include: [], exclude: [] },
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

function pullResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 9,
    html_url: "https://github.com/rajj28/express/pull/9",
    state: "open",
    merged: false,
    head: { ref: "night-shift/item", sha: "abc" },
    base: { ref: "master" },
    ...overrides
  };
}

describe("createForge", () => {
  it("returns repo metadata for an owned fork", async () => {
    const { fetch, calls } = fakeFetch([
      () =>
        jsonResponse({
          name: "express",
          owner: { login: "rajj28" },
          fork: true,
          parent: { name: "express", owner: { login: "expressjs" } },
          default_branch: "master"
        })
    ]);
    const forge = createForge(testConfig(), { fetch, token: "gh-token" });
    const repo = await forge.getRepo();
    expect(repo).toEqual({
      owner: "rajj28",
      name: "express",
      fork: true,
      parent: { owner: "expressjs", name: "express" },
      defaultBranch: "master"
    });
    expect(calls[0]!.url).toBe("https://api.github.com/repos/rajj28/express");
    expect(calls[0]!.init?.headers).toMatchObject({
      Authorization: "Bearer gh-token",
      Accept: "application/vnd.github+json"
    });
  });

  it("rejects a target that is not a fork", async () => {
    const { fetch } = fakeFetch([
      () =>
        jsonResponse({
          name: "express",
          owner: { login: "rajj28" },
          fork: false,
          parent: null,
          default_branch: "master"
        })
    ]);
    const forge = createForge(testConfig(), { fetch, token: "t" });
    await expect(forge.getRepo()).rejects.toThrow(/not a fork/);
  });

  it("rejects a fork owned by someone else", async () => {
    const { fetch } = fakeFetch([
      () =>
        jsonResponse({
          name: "express",
          owner: { login: "other" },
          fork: true,
          parent: { name: "express", owner: { login: "expressjs" } },
          default_branch: "master"
        })
    ]);
    const forge = createForge(testConfig(), { fetch, token: "t" });
    await expect(forge.getRepo()).rejects.toThrow(/not owned by rajj28/);
  });

  it("finds an existing pull request by branch and prefers an open one", async () => {
    const { fetch, calls } = fakeFetch([
      () =>
        jsonResponse([
          pullResponse({ number: 1, state: "closed", merged: true, head: { ref: "night-shift/item", sha: "old" } }),
          pullResponse({ number: 2, head: { ref: "night-shift/item", sha: "new" } }),
          pullResponse({ number: 3, head: { ref: "other", sha: "x" } })
        ])
    ]);
    const forge = createForge(testConfig(), { fetch, token: "t" });
    const pr = await forge.findPullRequest("night-shift/item");
    expect(pr).toEqual({
      number: 2,
      url: "https://github.com/rajj28/express/pull/9",
      branch: "night-shift/item",
      baseBranch: "master",
      headSha: "new",
      state: "open",
      merged: false
    });
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/repos/rajj28/express/pulls");
    expect(url.searchParams.get("state")).toBe("all");
    expect(url.searchParams.get("head")).toBe("rajj28:night-shift/item");
  });

  it("returns null when no pull request matches the branch", async () => {
    const { fetch } = fakeFetch([() => jsonResponse([])]);
    const forge = createForge(testConfig(), { fetch, token: "t" });
    await expect(forge.findPullRequest("night-shift/missing")).resolves.toBeNull();
  });

  it("returns an existing pull request instead of creating a duplicate", async () => {
    const { fetch, calls } = fakeFetch([
      () => jsonResponse([pullResponse({ number: 5, head: { ref: "night-shift/item", sha: "abc" } })])
    ]);
    const forge = createForge(testConfig(), { fetch, token: "t" });
    const pr = await forge.createPullRequest({
      branch: "night-shift/item",
      base: "master",
      title: "Fix",
      body: "Body"
    });
    expect(pr.number).toBe(5);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init?.method).toBe("GET");
  });

  it("creates a pull request when none exists", async () => {
    const { fetch, calls } = fakeFetch([
      () => jsonResponse([]),
      () => jsonResponse(pullResponse({ number: 6 }), 201)
    ]);
    const forge = createForge(testConfig(), { fetch, token: "t" });
    const pr = await forge.createPullRequest({
      branch: "night-shift/item",
      base: "master",
      title: "Fix",
      body: "Body"
    });
    expect(pr.number).toBe(6);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[1]!.init?.body))).toEqual({
      title: "Fix",
      body: "Body",
      head: "night-shift/item",
      base: "master"
    });
  });

  it("re-finds the pull request when creation races with an existing one", async () => {
    const { fetch, calls } = fakeFetch([
      () => jsonResponse([]),
      () => new Response("Validation Failed", { status: 422 }),
      () => jsonResponse([pullResponse({ number: 7 })])
    ]);
    const forge = createForge(testConfig(), { fetch, token: "t" });
    const pr = await forge.createPullRequest({
      branch: "night-shift/item",
      base: "master",
      title: "Fix",
      body: "Body"
    });
    expect(pr.number).toBe(7);
    expect(calls).toHaveLength(3);
  });

  it("fetches a pull request by number", async () => {
    const { fetch, calls } = fakeFetch([
      () => jsonResponse(pullResponse({ number: 8, state: "closed", merged: true }))
    ]);
    const forge = createForge(testConfig(), { fetch, token: "t" });
    const pr = await forge.getPullRequest(8);
    expect(pr).toEqual({
      number: 8,
      url: "https://github.com/rajj28/express/pull/9",
      branch: "night-shift/item",
      baseBranch: "master",
      headSha: "abc",
      state: "closed",
      merged: true
    });
    expect(calls[0]!.url).toBe("https://api.github.com/repos/rajj28/express/pulls/8");
  });

  it("lists check runs for a sha, paged", async () => {
    const { fetch, calls } = fakeFetch([
      () =>
        jsonResponse({
          total_count: 2,
          check_runs: [
            {
              id: 1,
              name: "SonarQube",
              status: "completed",
              conclusion: "success",
              head_sha: "abc",
              app: { slug: "sonarqubecloud" }
            }
          ]
        }),
      () =>
        jsonResponse({
          total_count: 2,
          check_runs: [
            {
              id: 2,
              name: "tests",
              status: "in_progress",
              conclusion: null,
              head_sha: "abc",
              app: { slug: "github-actions" }
            }
          ]
        })
    ]);
    const forge = createForge(testConfig(), { fetch, token: "t" });
    const runs = await forge.listCheckRuns("abc");
    expect(runs).toEqual([
      {
        id: 1,
        name: "SonarQube",
        status: "completed",
        conclusion: "success",
        headSha: "abc",
        appSlug: "sonarqubecloud"
      },
      {
        id: 2,
        name: "tests",
        status: "in_progress",
        conclusion: null,
        headSha: "abc",
        appSlug: "github-actions"
      }
    ]);
    expect(calls).toHaveLength(2);
    expect(new URL(calls[0]!.url).searchParams.get("page")).toBe("1");
    expect(new URL(calls[1]!.url).searchParams.get("page")).toBe("2");
  });

  it("waits for the SonarQube check run on the exact sha and merges with that sha", async () => {
    const delays: number[] = [];
    const { fetch, calls } = fakeFetch([
      () => jsonResponse(pullResponse()),
      () =>
        jsonResponse({
          total_count: 1,
          check_runs: [
            {
              id: 1,
              name: "SonarQube Cloud",
              status: "in_progress",
              conclusion: null,
              head_sha: "abc",
              app: { slug: "sonarqubecloud" }
            }
          ]
        }),
      () =>
        jsonResponse({
          total_count: 1,
          check_runs: [
            {
              id: 1,
              name: "SonarQube Cloud",
              status: "completed",
              conclusion: "success",
              head_sha: "abc",
              app: { slug: "sonarqubecloud" }
            }
          ]
        }),
      () => jsonResponse({ sha: "merge-sha", merged: true, message: "Pull Request successfully merged" })
    ]);
    const forge = createForge(testConfig(), {
      fetch,
      token: "t",
      checkTimeoutMs: 100,
      checkPollMs: 10,
      sleep: async (ms) => {
        delays.push(ms);
      }
    });
    const result = await forge.mergePullRequest(9, "abc");
    expect(result).toEqual({ merged: true, sha: "merge-sha", message: "Pull Request successfully merged" });
    expect(delays).toEqual([10]);
    expect(calls).toHaveLength(4);
    expect(calls[3]!.init?.method).toBe("PUT");
    expect(calls[3]!.url).toBe("https://api.github.com/repos/rajj28/express/pulls/9/merge");
    expect(JSON.parse(String(calls[3]!.init?.body))).toEqual({ sha: "abc" });
  });

  it("refuses to merge when the pull request head sha does not match", async () => {
    const { fetch, calls } = fakeFetch([
      () => jsonResponse(pullResponse({ head: { ref: "night-shift/item", sha: "other" } }))
    ]);
    const forge = createForge(testConfig(), { fetch, token: "t" });
    const result = await forge.mergePullRequest(9, "abc");
    expect(result.merged).toBe(false);
    expect(result.message).toMatch(/does not match/);
    expect(calls).toHaveLength(1);
  });

  it("refuses to merge when the SonarQube check run did not succeed", async () => {
    const { fetch, calls } = fakeFetch([
      () => jsonResponse(pullResponse()),
      () =>
        jsonResponse({
          total_count: 1,
          check_runs: [
            {
              id: 1,
              name: "SonarQube",
              status: "completed",
              conclusion: "failure",
              head_sha: "abc",
              app: { slug: "sonarqubecloud" }
            }
          ]
        })
    ]);
    const forge = createForge(testConfig(), { fetch, token: "t" });
    const result = await forge.mergePullRequest(9, "abc");
    expect(result.merged).toBe(false);
    expect(result.message).toMatch(/failure/);
    expect(calls).toHaveLength(2);
  });

  it("times out when the SonarQube check run never completes", async () => {
    const delays: number[] = [];
    const { fetch, calls } = fakeFetch([
      () => jsonResponse(pullResponse()),
      () =>
        jsonResponse({
          total_count: 1,
          check_runs: [
            {
              id: 1,
              name: "SonarQube",
              status: "in_progress",
              conclusion: null,
              head_sha: "abc",
              app: { slug: "sonarqubecloud" }
            }
          ]
        }),
      () =>
        jsonResponse({
          total_count: 1,
          check_runs: [
            {
              id: 1,
              name: "SonarQube",
              status: "in_progress",
              conclusion: null,
              head_sha: "abc",
              app: { slug: "sonarqubecloud" }
            }
          ]
        })
    ]);
    const forge = createForge(testConfig(), {
      fetch,
      token: "t",
      checkTimeoutMs: 20,
      checkPollMs: 10,
      sleep: async (ms) => {
        delays.push(ms);
      }
    });
    const result = await forge.mergePullRequest(9, "abc");
    expect(result.merged).toBe(false);
    expect(result.message).toMatch(/Timed out/);
    expect(delays).toEqual([10]);
    expect(calls).toHaveLength(3);
  });

  it("ignores SonarQube check runs for a different sha", async () => {
    const { fetch, calls } = fakeFetch([
      () => jsonResponse(pullResponse()),
      () =>
        jsonResponse({
          total_count: 1,
          check_runs: [
            {
              id: 1,
              name: "SonarQube",
              status: "completed",
              conclusion: "success",
              head_sha: "other",
              app: { slug: "sonarqubecloud" }
            }
          ]
        })
    ]);
    const forge = createForge(testConfig(), { fetch, token: "t", checkTimeoutMs: 0, checkPollMs: 10 });
    const result = await forge.mergePullRequest(9, "abc");
    expect(result.merged).toBe(false);
    expect(result.message).toMatch(/Timed out/);
    expect(calls).toHaveLength(2);
  });

  it("treats an already merged pull request as success", async () => {
    const { fetch, calls } = fakeFetch([
      () => jsonResponse(pullResponse({ state: "closed", merged: true }))
    ]);
    const forge = createForge(testConfig(), { fetch, token: "t" });
    const result = await forge.mergePullRequest(9, "abc");
    expect(result).toEqual({ merged: true, sha: "abc", message: "Pull request already merged" });
    expect(calls).toHaveLength(1);
  });

  it("refuses to merge a closed pull request", async () => {
    const { fetch, calls } = fakeFetch([
      () => jsonResponse(pullResponse({ state: "closed", merged: false }))
    ]);
    const forge = createForge(testConfig(), { fetch, token: "t" });
    const result = await forge.mergePullRequest(9, "abc");
    expect(result.merged).toBe(false);
    expect(result.message).toMatch(/closed/);
    expect(calls).toHaveLength(1);
  });

  it("treats a merge conflict response as success when the pull request is already merged", async () => {
    const { fetch, calls } = fakeFetch([
      () => jsonResponse(pullResponse()),
      () =>
        jsonResponse({
          total_count: 1,
          check_runs: [
            {
              id: 1,
              name: "SonarQube",
              status: "completed",
              conclusion: "success",
              head_sha: "abc",
              app: { slug: "sonarqubecloud" }
            }
          ]
        }),
      () => new Response("Head branch was modified", { status: 409 }),
      () => jsonResponse(pullResponse({ state: "closed", merged: true }))
    ]);
    const forge = createForge(testConfig(), { fetch, token: "t" });
    const result = await forge.mergePullRequest(9, "abc");
    expect(result.merged).toBe(true);
    expect(calls).toHaveLength(4);
  });

  it("retries 429 and 5xx responses with backoff", async () => {
    const delays: number[] = [];
    const { fetch, calls } = fakeFetch([
      () => new Response("rate limited", { status: 429, headers: { "retry-after": "2" } }),
      () => new Response("bad gateway", { status: 502 }),
      () =>
        jsonResponse({
          name: "express",
          owner: { login: "rajj28" },
          fork: true,
          parent: { name: "express", owner: { login: "expressjs" } },
          default_branch: "master"
        })
    ]);
    const forge = createForge(testConfig(), {
      fetch,
      token: "t",
      retries: 2,
      baseDelayMs: 100,
      sleep: async (ms) => {
        delays.push(ms);
      }
    });
    const repo = await forge.getRepo();
    expect(repo.owner).toBe("rajj28");
    expect(calls).toHaveLength(3);
    expect(delays).toEqual([2000, 200]);
  });

  it("refuses to merge when one of several SonarQube checks failed", async () => {
    const { fetch, calls } = fakeFetch([
      () => jsonResponse(pullResponse()),
      () =>
        jsonResponse({
          total_count: 2,
          check_runs: [
            {
              id: 1,
              name: "SonarQube Cloud",
              status: "completed",
              conclusion: "success",
              head_sha: "abc",
              app: { slug: "sonarqubecloud" }
            },
            {
              id: 2,
              name: "SonarQube Cloud",
              status: "completed",
              conclusion: "failure",
              head_sha: "abc",
              app: { slug: "sonarqubecloud" }
            }
          ]
        })
    ]);
    const forge = createForge(testConfig(), { fetch, token: "t" });
    const result = await forge.mergePullRequest(9, "abc");
    expect(result.merged).toBe(false);
    expect(result.message).toMatch(/failure/);
    expect(calls).toHaveLength(2);
  });

  it("waits until every SonarQube check on the sha has completed", async () => {
    const delays: number[] = [];
    const { fetch, calls } = fakeFetch([
      () => jsonResponse(pullResponse()),
      () =>
        jsonResponse({
          total_count: 2,
          check_runs: [
            {
              id: 1,
              name: "SonarQube Cloud",
              status: "completed",
              conclusion: "success",
              head_sha: "abc",
              app: { slug: "sonarqubecloud" }
            },
            {
              id: 2,
              name: "SonarQube Cloud",
              status: "in_progress",
              conclusion: null,
              head_sha: "abc",
              app: { slug: "sonarqubecloud" }
            }
          ]
        }),
      () =>
        jsonResponse({
          total_count: 2,
          check_runs: [
            {
              id: 1,
              name: "SonarQube Cloud",
              status: "completed",
              conclusion: "success",
              head_sha: "abc",
              app: { slug: "sonarqubecloud" }
            },
            {
              id: 2,
              name: "SonarQube Cloud",
              status: "completed",
              conclusion: "success",
              head_sha: "abc",
              app: { slug: "sonarqubecloud" }
            }
          ]
        }),
      () => jsonResponse({ sha: "merge-sha", merged: true })
    ]);
    const forge = createForge(testConfig(), {
      fetch,
      token: "t",
      checkTimeoutMs: 100,
      checkPollMs: 10,
      sleep: async (ms) => {
        delays.push(ms);
      }
    });
    const result = await forge.mergePullRequest(9, "abc");
    expect(result.merged).toBe(true);
    expect(delays).toEqual([10]);
    expect(calls).toHaveLength(4);
  });

  it("ignores a check with a SonarQube name from another app", async () => {
    const { fetch, calls } = fakeFetch([
      () => jsonResponse(pullResponse()),
      () =>
        jsonResponse({
          total_count: 1,
          check_runs: [
            {
              id: 1,
              name: "SonarQube Cloud",
              status: "completed",
              conclusion: "success",
              head_sha: "abc",
              app: { slug: "other-app" }
            }
          ]
        })
    ]);
    const forge = createForge(testConfig(), { fetch, token: "t", checkTimeoutMs: 0, checkPollMs: 10 });
    const result = await forge.mergePullRequest(9, "abc");
    expect(result.merged).toBe(false);
    expect(result.message).toMatch(/Timed out/);
    expect(calls).toHaveLength(2);
  });

  it("ignores a check from the old sonarcloud app", async () => {
    const { fetch, calls } = fakeFetch([
      () => jsonResponse(pullResponse()),
      () =>
        jsonResponse({
          total_count: 1,
          check_runs: [
            {
              id: 1,
              name: "SonarCloud Code Analysis",
              status: "completed",
              conclusion: "success",
              head_sha: "abc",
              app: { slug: "sonarcloud" }
            }
          ]
        })
    ]);
    const forge = createForge(testConfig(), { fetch, token: "t", checkTimeoutMs: 0, checkPollMs: 10 });
    const result = await forge.mergePullRequest(9, "abc");
    expect(result.merged).toBe(false);
    expect(result.message).toMatch(/Timed out/);
    expect(calls).toHaveLength(2);
  });
});
