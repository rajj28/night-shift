import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLessons, sanitizeLesson, type LessonStore } from "../src/lessons.ts";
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
});
