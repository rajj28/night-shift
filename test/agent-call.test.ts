import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { functionModel } from "@future-agi/omega-core/testing";
import {
  buildAgentProvider,
  parseJsonAnswer,
  parseJsonObject,
  resolveAgentConfig,
  runAgentCall
} from "../src/agent-call.ts";
import type { AgentProviderSelection, Config } from "../src/types.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-agent-call-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeConfig(root: string): Config {
  return {
    target: { owner: "rajj28", repo: "express", branch: "master" },
    github: { apiUrl: "https://api.github.com" },
    sonar: { hostUrl: "https://sonarcloud.io", organization: "org", projectKey: "key", scan: "automatic" },
    commands: { test: "npm test", lint: "npm run lint" },
    rules: { allow: [], include: [], exclude: [] },
    limits: { retries: 2, maxChangedLines: 200, itemTimeoutMs: 5000, nightHours: 8 },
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
    investigator: { baseUrl: "https://api.example.com", maxModelCalls: 6, timeoutMs: 60000 },
    paths: {
      stateDir: join(root, "state"),
      runsDir: join(root, "runs"),
      worktreesDir: join(root, "worktrees"),
      targetDir: join(root, "target")
    }
  };
}

const MAIN: AgentProviderSelection = {
  name: "main",
  kind: "main",
  provider: "sarvam",
  model: "deepseekv4.1-flash-1214"
};

function callRequest(root: string, overrides: Record<string, unknown> = {}) {
  const config = makeConfig(root);
  return {
    config,
    setup: {
      selection: MAIN,
      includeProvider: false,
      context: {},
      maxToolCalls: 10,
      maxModelCalls: 6,
      timeoutMs: 60000
    },
    options: {},
    spec: {
      agent: "reviewer",
      agentId: "reviewer",
      agentName: "Reviewer",
      crewAgent: "reviewer" as const,
      instructions: "Answer with JSON.",
      input: () => "hello",
      root,
      limits: { maxToolCalls: 10, maxModelCalls: 6, timeoutMs: 60000 },
      tools: ["read_file", "search_text", "list_related_tests"]
    },
    ...overrides
  };
}

describe("resolveAgentConfig", () => {
  it("returns the config pieces or the missing piece", () => {
    const root = tempDir();
    const config = makeConfig(root);
    const ok = resolveAgentConfig(config, "reviewer");
    expect(ok.ok).toBe(true);
    if (!ok.ok) throw new Error("expected config");
    expect(ok.invConfig.maxModelCalls).toBe(6);

    const noInvestigator = makeConfig(root);
    delete noInvestigator.investigator;
    expect(resolveAgentConfig(noInvestigator, "reviewer")).toEqual({
      ok: false,
      reason: "reviewer is not configured"
    });

    const noProfile = makeConfig(root);
    noProfile.tirion.modelProfile = "missing";
    expect(resolveAgentConfig(noProfile, "triage")).toEqual({
      ok: false,
      reason: "model profile is not configured"
    });
  });
});

describe("buildAgentProvider", () => {
  it("throws when the agent is not configured", () => {
    const root = tempDir();
    const config = makeConfig(root);
    delete config.investigator;
    expect(() => buildAgentProvider(config, MAIN, {}, 1000, "reviewer")).toThrow(
      "reviewer is not configured"
    );
  });

  it("throws when a chat backup key variable is missing or unset", () => {
    const root = tempDir();
    const config = makeConfig(root);
    const noKeyEnv: AgentProviderSelection = {
      name: "nvidia",
      kind: "chat",
      provider: "nvidia",
      model: "model"
    };
    expect(() => buildAgentProvider(config, noKeyEnv, {}, 1000, "triage")).toThrow(
      "backup key variable is not configured"
    );

    const envName = "NIGHT_SHIFT_AGENT_CALL_MISSING_KEY";
    const saved = process.env[envName];
    delete process.env[envName];
    try {
      const withKeyEnv: AgentProviderSelection = { ...noKeyEnv, keyEnv: envName };
      expect(() => buildAgentProvider(config, withKeyEnv, {}, 1000, "triage")).toThrow(
        `${envName} is not set`
      );
    } finally {
      if (saved === undefined) delete process.env[envName];
      else process.env[envName] = saved;
    }
  });

  it("builds claude-code, chat and main providers", () => {
    const root = tempDir();
    const config = makeConfig(root);
    const claude = buildAgentProvider(
      config,
      { name: "claude-code", kind: "claude-code", provider: "claude-code", model: "claude-haiku-5-5" },
      {},
      1000,
      "reviewer"
    );
    expect(claude.provider.id).toBe("claude-code");

    const envName = "NIGHT_SHIFT_AGENT_CALL_KEY";
    const saved = process.env[envName];
    process.env[envName] = "test-key";
    try {
      const chat = buildAgentProvider(
        config,
        { name: "nvidia", kind: "chat", provider: "nvidia", model: "model", keyEnv: envName },
        {},
        1000,
        "reviewer"
      );
      expect(chat.key).toBe("test-key");
      expect(chat.provider.id).toBe("nvidia");
    } finally {
      if (saved === undefined) delete process.env[envName];
      else process.env[envName] = saved;
    }

    const main = buildAgentProvider(config, MAIN, { apiKey: "main-key" }, 1000, "reviewer");
    expect(main.key).toBe("main-key");
    expect(main.provider.id).toBe("sarvam");
  });

  it("uses providerFor and provider when given", () => {
    const root = tempDir();
    const config = makeConfig(root);
    const model = functionModel({ respond: () => "ok" });
    const fromFor = buildAgentProvider(
      config,
      MAIN,
      { providerFor: () => model, apiKey: "key" },
      1000,
      "reviewer"
    );
    expect(fromFor.provider).toBe(model);
    expect(fromFor.key).toBe("key");

    const fromProvider = buildAgentProvider(
      config,
      MAIN,
      { providerFor: () => undefined, provider: model },
      1000,
      "reviewer"
    );
    expect(fromProvider.provider).toBe(model);
  });
});

describe("JSON answer parsing", () => {
  it("reads an object from plain, fenced and prose answers", () => {
    expect(parseJsonObject('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseJsonObject("```json\n{\"a\":1}\n```")).toEqual({ ok: true, value: { a: 1 } });
    expect(parseJsonObject('Here: {"a":1} done')).toEqual({ ok: true, value: { a: 1 } });
  });

  it("rejects answers that are not JSON or not an object", () => {
    expect(parseJsonObject("")).toEqual({ ok: false, reason: "bad output: not JSON" });
    expect(parseJsonObject("not json")).toEqual({ ok: false, reason: "bad output: not JSON" });
    expect(parseJsonObject("[1,2]")).toEqual({ ok: false, reason: "bad output: not an object" });
    expect(parseJsonObject("{broken")).toEqual({ ok: false, reason: "bad output: not JSON" });
    expect(parseJsonObject("{a} {b}")).toEqual({ ok: false, reason: "bad output: not JSON" });
  });

  it("reads a loose JSON value or reports that it is not JSON", () => {
    expect(parseJsonAnswer("")).toEqual({ ok: false, reason: "bad output: not JSON" });
    expect(parseJsonAnswer("not json")).toEqual({ ok: false, reason: "bad output: not JSON" });
    expect(parseJsonAnswer("[1,2]")).toEqual({ ok: true, value: [1, 2] });
    expect(parseJsonAnswer('Here: {"a":1} done')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseJsonAnswer("Here: [1,2] done")).toEqual({ ok: true, value: [1, 2] });
  });
});

describe("runAgentCall", () => {
  it("returns the answer with counted calls and usage", async () => {
    const root = tempDir();
    const model = functionModel({
      respond: () => ({
        content: "answer",
        usage: { inputTokens: 10, cacheReadInputTokens: 0, outputTokens: 5, totalTokens: 15 }
      })
    });
    const outcome = await runAgentCall(callRequest(root, { options: { provider: model } }));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error("expected success");
    expect(outcome.content).toBe("answer");
    expect(outcome.calls).toBe(1);
    expect(outcome.toolCalls).toBe(0);
    expect(outcome.usage).toEqual({ inputTokens: 10, cachedInputTokens: 0, outputTokens: 5 });
  });

  it("returns the failure when the backup key is missing", async () => {
    const root = tempDir();
    const selection: AgentProviderSelection = {
      name: "nvidia",
      kind: "chat",
      provider: "nvidia",
      model: "model"
    };
    const request = callRequest(root);
    request.setup.selection = selection;
    const outcome = await runAgentCall(request);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("expected failure");
    expect(String((outcome.error as Error).message)).toBe("backup key variable is not configured");
    expect(outcome.calls).toBe(0);
  });

  it("returns the time limit error without calling the model", async () => {
    const root = tempDir();
    const model = functionModel({ respond: () => "answer" });
    const request = callRequest(root, { options: { provider: model } });
    request.spec.limits.timeoutMs = 0;
    const outcome = await runAgentCall(request);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("expected failure");
    expect(String((outcome.error as Error).message)).toBe("agent time limit reached");
    expect(model.calls).toBe(0);
  });

  it("stops before a call when the signal is already aborted", async () => {
    const root = tempDir();
    const model = functionModel({ respond: () => "answer" });
    const controller = new AbortController();
    controller.abort();
    const request = callRequest(root, { options: { provider: model } });
    request.setup.context = { signal: controller.signal };
    const outcome = await runAgentCall(request);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("expected failure");
    expect(String((outcome.error as Error).message)).toBe("reviewer aborted");
    expect(model.calls).toBe(0);
  });

  it("stops during a call when the signal aborts", async () => {
    const root = tempDir();
    const model = functionModel({ respond: () => new Promise(() => undefined) });
    const controller = new AbortController();
    const started = performance.now();
    const request = callRequest(root, { options: { provider: model } });
    request.setup.context = { signal: controller.signal };
    const pending = runAgentCall(request);
    setTimeout(() => controller.abort(), 10);
    const outcome = await pending;
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("expected failure");
    expect(String((outcome.error as Error).message)).toBe("reviewer aborted");
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
