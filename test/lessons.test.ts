import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MemoryRecord } from "@future-agi/omega-memory";
import {
  createLessons,
  isInfrastructureProblem,
  lessonKey,
  sanitizeLesson,
  type LessonStore
} from "../src/lessons.ts";
import type { Config, Item } from "../src/types.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-lessons-"));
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
    paths: {
      stateDir: join(root, "state"),
      runsDir: join(root, "runs"),
      worktreesDir: join(root, "worktrees"),
      targetDir: join(root, "target")
    }
  };
}

function makeItem(id: string, rule: string, file: string): Item {
  return {
    id,
    rule,
    file,
    issueKeys: ["key-1"],
    messages: [{ line: 1, message: "fix it" }],
    status: "queued",
    attempts: 0
  };
}

function storedRecord(
  id: string,
  content: string,
  metadata: Record<string, unknown>,
  updatedAt: string
): MemoryRecord {
  return {
    id,
    scope: "workspace",
    workspaceId: "night-shift",
    content,
    tags: ["lesson"],
    importance: 0.5,
    createdAt: updatedAt,
    updatedAt,
    metadata: metadata as MemoryRecord["metadata"]
  };
}

function recallStore(records: MemoryRecord[]): LessonStore {
  return {
    async get() {
      return undefined;
    },
    async applyConsolidationWrite() {
      throw new Error("not used");
    },
    async search() {
      return records.map((record) => ({ record, score: 1 }));
    },
    async list() {
      return records;
    }
  };
}

describe("isInfrastructureProblem", () => {
  it("flags network and service errors at any step", () => {
    expect(isInfrastructureProblem("guard", "connect ECONNRESET")).toBe(true);
    expect(isInfrastructureProblem("test", "fetch failed")).toBe(true);
    expect(isInfrastructureProblem("gate", "HTTP 503")).toBe(true);
    expect(isInfrastructureProblem("pr", "status 429")).toBe(true);
    expect(isInfrastructureProblem("push", "rate limit exceeded")).toBe(true);
    expect(isInfrastructureProblem("gate", "service unavailable")).toBe(true);
  });

  it("flags timeouts outside guard and test", () => {
    expect(isInfrastructureProblem("gate", "Timed out waiting for SonarQube check")).toBe(true);
    expect(isInfrastructureProblem("gate", "no SonarQube check run found for abc1234")).toBe(true);
    expect(isInfrastructureProblem("guard", "timed out")).toBe(false);
    expect(isInfrastructureProblem("test", "test timeout after 5000ms")).toBe(false);
  });

  it("flags Tirion session errors only at code", () => {
    expect(
      isInfrastructureProblem("code", '--session-id: session id "x" already names session')
    ).toBe(true);
    expect(
      isInfrastructureProblem("test", '--session-id: session id "x" already names session')
    ).toBe(false);
  });

  it("does not flag real findings", () => {
    expect(isInfrastructureProblem("guard", "changed lines 250 > 200")).toBe(false);
    expect(isInfrastructureProblem("test", "test failed: expected 1 to be 2")).toBe(false);
    expect(isInfrastructureProblem("test", "proof test passed on the old code")).toBe(false);
    expect(
      isInfrastructureProblem("gate", "SonarQube issues on the PR: javascript:S7773")
    ).toBe(false);
  });
});

describe("lessonKey", () => {
  it("ignores files, attempts, commits and redacted values", () => {
    expect(lessonKey("javascript:S7773", "changed lines 250 > 200 on abc1234")).toBe(
      lessonKey("javascript:S7773", "changed lines 250 > 200 on def5678")
    );
    expect(lessonKey("javascript:S7773", "failed on [redacted]")).toBe(
      lessonKey("javascript:S7773", "failed on abc1234")
    );
  });

  it("keeps ordinary words and numbers", () => {
    const key = lessonKey("javascript:S7773", "changed lines 250 > 200");
    expect(key).toContain("changed lines 250 > 200");
  });
});

describe("createLessons", () => {
  it("saves a failed try, recalls it for the same rule, and uses a stable id", async () => {
    const root = tempDir();
    const config = makeConfig(root);
    const lessons = createLessons(config);
    const item = makeItem("javascript-s7773-src-lib-a-js", "javascript:S7773", "src/lib/a.js");

    const saved = await lessons.saveFailure({
      item,
      attempt: 1,
      step: "guard",
      reason: "changed lines 250 > 200"
    });

    expect(saved).not.toBeNull();
    expect(saved?.id).toBe("lesson-javascript-s7773-src-lib-a-js-try-1-guard");
    expect(saved?.content).toContain("rule=javascript:S7773");
    expect(saved?.content).toContain("file=src/lib/a.js");
    expect(saved?.content).toContain("step=guard");
    expect(saved?.content).toContain("changed lines 250 > 200");
    expect(existsSync(join(root, "state", "lessons.json"))).toBe(true);

    const recalled = await lessons.recall("javascript:S7773");
    expect(recalled).toHaveLength(1);
    expect(recalled[0]).toContain("changed lines 250 > 200");

    const listed = await lessons.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe("lesson-javascript-s7773-src-lib-a-js-try-1-guard");

    const reopened = createLessons(config);
    const duplicate = await reopened.saveFailure({
      item,
      attempt: 1,
      step: "guard",
      reason: "changed lines 250 > 200"
    });
    expect(duplicate?.id).toBe("lesson-javascript-s7773-src-lib-a-js-try-1-guard");
    expect(await reopened.list()).toHaveLength(1);
  });

  it("strips token-like values and caps each lesson at 300 characters", async () => {
    const root = tempDir();
    const config = makeConfig(root);
    const lessons = createLessons(config);
    const item = makeItem("item-1", "javascript:S7773", "src/lib/a.js");
    const longReason = `ghp_${"a".repeat(36)} sk-${"b".repeat(24)} Bearer abc.def.ghi token=supersecret ${"x".repeat(400)}`;

    const saved = await lessons.saveFailure({
      item,
      attempt: 1,
      step: "test",
      reason: longReason
    });

    expect(saved).not.toBeNull();
    expect(saved?.content.length).toBeLessThanOrEqual(300);
    expect(saved?.reason.length).toBeLessThanOrEqual(300);
    expect(saved?.content).not.toContain("ghp_");
    expect(saved?.content).not.toContain("sk-");
    expect(saved?.content).not.toContain("supersecret");
    expect(saved?.content).toContain("[redacted]");
    expect(sanitizeLesson("word ".repeat(100))).toHaveLength(300);
  });

  it("recalls at most three lessons for the same rule and ignores other rules", async () => {
    const root = tempDir();
    const config = makeConfig(root);
    const lessons = createLessons(config);
    for (const suffix of ["a", "b", "c", "d"]) {
      await lessons.saveFailure({
        item: makeItem(`item-${suffix}`, "javascript:S7773", `src/lib/${suffix}.js`),
        attempt: 1,
        step: "guard",
        reason: `failure ${suffix}`
      });
    }
    await lessons.saveFailure({
      item: makeItem("item-other", "javascript:S6861", "src/lib/other.js"),
      attempt: 1,
      step: "test",
      reason: "other rule"
    });

    const recalled = await lessons.recall("javascript:S7773");
    expect(recalled).toHaveLength(3);
    expect(recalled.every((lesson) => lesson.includes("javascript:S7773"))).toBe(true);
    expect(recalled.some((lesson) => lesson.includes("javascript:S6861"))).toBe(false);
  });

  it("saves what worked after a retry", async () => {
    const root = tempDir();
    const config = makeConfig(root);
    const lessons = createLessons(config);
    const item = makeItem("item-1", "javascript:S7773", "src/lib/a.js");

    const saved = await lessons.saveSuccess({
      item,
      attempt: 2,
      summary: "fixed with Math.trunc"
    });

    expect(saved).not.toBeNull();
    expect(saved?.id).toBe("lesson-item-1-try-2-merge");
    expect(saved?.kind).toBe("success");
    expect(saved?.content).toContain("merged on attempt 2");
    expect(saved?.content).toContain("fixed with Math.trunc");

    const recalled = await lessons.recall("javascript:S7773");
    expect(recalled).toHaveLength(1);
    expect(recalled[0]).toContain("fixed with Math.trunc");

    const duplicate = await lessons.saveSuccess({
      item,
      attempt: 2,
      summary: "fixed with Math.trunc"
    });
    expect(duplicate?.id).toBe("lesson-item-1-try-2-merge");
    expect(await lessons.list()).toHaveLength(1);
  });

  it("logs a store failure and carries on", async () => {
    const root = tempDir();
    const config = makeConfig(root);
    const errors: string[] = [];
    const failingStore: LessonStore = {
      async get() {
        throw new Error("store down");
      },
      async applyConsolidationWrite() {
        throw new Error("store down");
      },
      async search() {
        throw new Error("store down");
      },
      async list() {
        throw new Error("store down");
      }
    };
    const lessons = createLessons(config, {
      store: failingStore,
      onError: (message) => errors.push(message)
    });
    const item = makeItem("item-1", "javascript:S7773", "src/lib/a.js");

    expect(await lessons.saveFailure({ item, attempt: 1, step: "guard", reason: "bad" })).toBeNull();
    expect(await lessons.saveSuccess({ item, attempt: 2, summary: "ok" })).toBeNull();
    expect(await lessons.recall("javascript:S7773")).toEqual([]);
    expect(await lessons.list()).toEqual([]);
    expect(errors.length).toBeGreaterThanOrEqual(4);
    expect(errors.every((message) => message.includes("lessons:"))).toBe(true);
  });

  it("recalls only real lessons when old infrastructure failures are stored", async () => {
    const root = tempDir();
    const config = makeConfig(root);
    const rule = "javascript:S7773";
    const timeoutReason =
      "Timed out waiting for SonarQube check on abc1234: no SonarQube check run found for abc1234";
    const records = [
      storedRecord(
        "lesson-a",
        `rule=${rule} file=src/lib/a.js step=gate: ${timeoutReason}`,
        {
          lessonId: "lesson-a",
          rule,
          file: "src/lib/a.js",
          step: "gate",
          reason: timeoutReason,
          itemId: "a",
          attempt: 1,
          kind: "failure"
        },
        "2026-01-03T00:00:00.000Z"
      ),
      storedRecord(
        "lesson-b",
        `rule=${rule} file=src/lib/b.js step=gate: ${timeoutReason}`,
        {
          lessonId: "lesson-b",
          rule,
          file: "src/lib/b.js",
          step: "gate",
          reason: timeoutReason,
          itemId: "b",
          attempt: 2,
          kind: "failure"
        },
        "2026-01-02T00:00:00.000Z"
      ),
      storedRecord(
        "lesson-real",
        `rule=${rule} file=src/lib/c.js step=guard: changed lines 250 > 200`,
        {
          lessonId: "lesson-real",
          rule,
          file: "src/lib/c.js",
          step: "guard",
          reason: "changed lines 250 > 200",
          itemId: "c",
          attempt: 1,
          kind: "failure"
        },
        "2026-01-01T00:00:00.000Z"
      )
    ];
    const lessons = createLessons(config, { store: recallStore(records) });
    const recalled = await lessons.recall(rule);
    expect(recalled).toHaveLength(1);
    expect(recalled[0]).toContain("changed lines 250 > 200");
  });

  it("collapses duplicate lessons across files and attempts to the newest", async () => {
    const root = tempDir();
    const config = makeConfig(root);
    const rule = "javascript:S7773";
    const reason = "changed lines 250 > 200";
    const records = [
      storedRecord(
        "lesson-old",
        `rule=${rule} file=src/lib/old.js step=guard: ${reason}`,
        {
          lessonId: "lesson-old",
          rule,
          file: "src/lib/old.js",
          step: "guard",
          reason,
          itemId: "old",
          attempt: 1,
          kind: "failure"
        },
        "2026-01-01T00:00:00.000Z"
      ),
      storedRecord(
        "lesson-new",
        `rule=${rule} file=src/lib/new.js step=guard: ${reason}`,
        {
          lessonId: "lesson-new",
          rule,
          file: "src/lib/new.js",
          step: "guard",
          reason,
          itemId: "new",
          attempt: 2,
          kind: "failure"
        },
        "2026-01-02T00:00:00.000Z"
      )
    ];
    const lessons = createLessons(config, { store: recallStore(records) });
    const recalled = await lessons.recall(rule);
    expect(recalled).toHaveLength(1);
    expect(recalled[0]).toContain("src/lib/new.js");
  });

  it("keeps a test-step timeout as a lesson", async () => {
    const root = tempDir();
    const config = makeConfig(root);
    const lessons = createLessons(config);
    const item = makeItem("item-1", "javascript:S7773", "src/lib/a.js");
    const saved = await lessons.saveFailure({
      item,
      attempt: 1,
      step: "test",
      reason: "test timed out after 5000ms"
    });
    expect(saved).not.toBeNull();
    const recalled = await lessons.recall("javascript:S7773");
    expect(recalled).toHaveLength(1);
    expect(recalled[0]).toContain("test timed out");
  });

  it("drops a gate timeout without storing it or reporting an error", async () => {
    const root = tempDir();
    const config = makeConfig(root);
    const errors: string[] = [];
    const lessons = createLessons(config, { onError: (message) => errors.push(message) });
    const item = makeItem("item-1", "javascript:S7773", "src/lib/a.js");
    const saved = await lessons.saveFailure({
      item,
      attempt: 1,
      step: "gate",
      reason:
        "Timed out waiting for SonarQube check on abc1234: no SonarQube check run found for abc1234"
    });
    expect(saved).toBeNull();
    expect(errors).toEqual([]);
    expect(await lessons.list()).toEqual([]);
  });

  it("keeps a success lesson that mentions timeout", async () => {
    const root = tempDir();
    const config = makeConfig(root);
    const lessons = createLessons(config);
    const item = makeItem("item-1", "javascript:S7773", "src/lib/a.js");
    const saved = await lessons.saveSuccess({
      item,
      attempt: 2,
      summary: "fixed timeout handling"
    });
    expect(saved).not.toBeNull();
    const recalled = await lessons.recall("javascript:S7773");
    expect(recalled).toHaveLength(1);
    expect(recalled[0]).toContain("fixed timeout handling");
  });

  it("drops the Tirion session id error", async () => {
    const root = tempDir();
    const config = makeConfig(root);
    const lessons = createLessons(config);
    const item = makeItem("item-1", "javascript:S7773", "src/lib/a.js");
    const reason = '--session-id: session id "item-1-try-1" already names session';
    const saved = await lessons.saveFailure({
      item,
      attempt: 1,
      step: "code",
      reason
    });
    expect(saved).toBeNull();
    expect(await lessons.list()).toEqual([]);

    const rule = "javascript:S7773";
    const old = storedRecord(
      "lesson-session",
      `rule=${rule} file=src/lib/a.js step=code: ${reason}`,
      {
        lessonId: "lesson-session",
        rule,
        file: "src/lib/a.js",
        step: "code",
        reason,
        itemId: "item-1",
        attempt: 1,
        kind: "failure"
      },
      "2026-01-01T00:00:00.000Z"
    );
    const reopened = createLessons(config, { store: recallStore([old]) });
    expect(await reopened.recall(rule)).toEqual([]);
  });

  it("flags status codes and handles a 50,000-character hostile reason quickly", () => {
    expect(isInfrastructureProblem("gate", "status 429")).toBe(true);
    expect(isInfrastructureProblem("gate", "status code 503")).toBe(true);
    expect(isInfrastructureProblem("gate", "status 500")).toBe(false);
    const hostile = `status${" ".repeat(50_000)}x`;
    const started = performance.now();
    expect(isInfrastructureProblem("gate", hostile)).toBe(false);
    expect(performance.now() - started).toBeLessThan(200);
  });
});
