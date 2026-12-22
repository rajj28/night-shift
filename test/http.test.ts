import { describe, expect, it } from "vitest";
import {
  matchesStatusCodes,
  matchesStatusPattern,
  requestJson,
  stripTrailingSlashes,
  type RequestOptions
} from "../src/http.ts";

function options(overrides: Partial<RequestOptions> = {}): RequestOptions {
  return {
    fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    sleep: async () => {},
    retries: 0,
    baseDelayMs: 1,
    timeoutMs: 1000,
    ...overrides
  };
}

describe("stripTrailingSlashes", () => {
  it("removes trailing slashes and leaves other text alone", () => {
    expect(stripTrailingSlashes("https://example.test/api/")).toBe("https://example.test/api");
    expect(stripTrailingSlashes("https://example.test/api///")).toBe("https://example.test/api");
    expect(stripTrailingSlashes("https://example.test/api")).toBe("https://example.test/api");
    expect(stripTrailingSlashes("///")).toBe("");
    expect(stripTrailingSlashes("")).toBe("");
  });

  it("handles a 50,000-character hostile input quickly", () => {
    const hostile = `${"a".repeat(50_000)}${"/".repeat(50_000)}`;
    const started = performance.now();
    expect(stripTrailingSlashes(hostile)).toBe("a".repeat(50_000));
    expect(performance.now() - started).toBeLessThan(200);
  });
});

describe("matchesStatusPattern", () => {
  it("matches the same status texts as before", () => {
    expect(matchesStatusPattern("HTTP status 401")).toBe(true);
    expect(matchesStatusPattern("status: 500")).toBe(true);
    expect(matchesStatusPattern("status code 429")).toBe(true);
    expect(matchesStatusPattern("status=403")).toBe(true);
    expect(matchesStatusPattern("STATUS CODE 599")).toBe(true);
    expect(matchesStatusPattern("status\ncode\n401")).toBe(true);
    expect(matchesStatusPattern("status401")).toBe(true);
    expect(matchesStatusPattern("status 401-")).toBe(true);
  });

  it("rejects near misses and word-boundary violations", () => {
    expect(matchesStatusPattern("status")).toBe(false);
    expect(matchesStatusPattern("status 4012")).toBe(false);
    expect(matchesStatusPattern("status 401a")).toBe(false);
    expect(matchesStatusPattern("xstatus 401")).toBe(false);
    expect(matchesStatusPattern("status code401")).toBe(true);
    expect(matchesStatusPattern("status 600")).toBe(false);
    expect(matchesStatusPattern("status 5xx")).toBe(false);
    expect(matchesStatusPattern("status 401\nx")).toBe(true);
  });

  it("handles a 50,000-character hostile input quickly", () => {
    const hostile = `status${" ".repeat(50_000)}x`;
    const started = performance.now();
    expect(matchesStatusPattern(hostile)).toBe(false);
    expect(performance.now() - started).toBeLessThan(200);
  });
});

describe("requestJson", () => {
  it("retries 429 using Retry-After and returns the parsed body", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const fetch = async (): Promise<Response> => {
      calls += 1;
      if (calls === 1) return new Response("slow down", { status: 429, headers: { "retry-after": "2" } });
      return new Response(JSON.stringify({ value: 7 }), { status: 200 });
    };
    const result = await requestJson<{ value: number }>(
      "https://example.test/api",
      { method: "GET" },
      options({ fetch, retries: 1, sleep: async (ms) => { sleeps.push(ms); } })
    );
    expect(result).toEqual({ value: 7 });
    expect(sleeps).toEqual([2000]);
  });

  it("throws an HttpError with the status and never includes the token", async () => {
    const token = "secret-token-value";
    const fetch = async (): Promise<Response> => new Response("bad request", { status: 400 });
    await expect(
      requestJson(
        "https://example.test/api",
        { method: "GET", headers: { Authorization: `Bearer ${token}` } },
        options({ fetch })
      )
    ).rejects.toMatchObject({ status: 400 });
    try {
      await requestJson(
        "https://example.test/api",
        { method: "GET", headers: { Authorization: `Bearer ${token}` } },
        options({ fetch })
      );
    } catch (error) {
      expect(String(error)).not.toContain(token);
    }
  });

  it("aborts a request that exceeds the timeout", async () => {
    const fetch = (_url: string, init?: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    await expect(
      requestJson("https://example.test/api", { method: "GET" }, options({ fetch, timeoutMs: 10 }))
    ).rejects.toThrow(/aborted/);
  });
});

describe("matchesStatusCodes", () => {
  it("matches only the given codes and handles hostile input quickly", () => {
    expect(matchesStatusCodes("status 429", ["429", "502"])).toBe(true);
    expect(matchesStatusCodes("status code 503", ["429", "502", "503", "504"])).toBe(true);
    expect(matchesStatusCodes("status 500", ["429", "502", "503", "504"])).toBe(false);
    expect(matchesStatusCodes("xstatus 429", ["429"])).toBe(false);
    const hostile = `status${" ".repeat(50_000)}x`;
    const started = performance.now();
    expect(matchesStatusCodes(hostile, ["429"])).toBe(false);
    expect(performance.now() - started).toBeLessThan(200);
  });
});
