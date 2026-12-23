import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  compareStrings,
  heldFindings,
  issuesToItems,
  openQueue,
  REPORTED_BUG_RULE,
  reportsToItems
} from "../src/queue.ts";
import type { Config, Item, SonarIssue } from "../src/types.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-queue-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function item(id: string, overrides: Partial<Item> = {}): Item {
  return {
    id,
    rule: "javascript:S1481",
    file: `lib/${id}.js`,
    issueKeys: [`key-${id}`],
    messages: [{ line: 1, message: "unused variable" }],
    status: "queued",
    attempts: 0,
    ...overrides
  };
}

describe("openQueue", () => {
  it("starts empty and persists saved items across reopen", () => {
    const dir = tempDir();
    const queue = openQueue(dir);
    expect(queue.list()).toEqual([]);
    expect(queue.get("a")).toBeNull();
    expect(queue.claimNext()).toBeNull();

    queue.save(item("a"));
    const reopened = openQueue(dir);
    expect(reopened.list()).toEqual([item("a")]);
    expect(reopened.get("a")).toEqual(item("a"));
  });

  it("replaces an item with the same id without duplicates", () => {
    const dir = tempDir();
    const queue = openQueue(dir);
    queue.save(item("a"));
    queue.save(item("a", { status: "merged", attempts: 1 }));

    expect(queue.list()).toHaveLength(1);
    expect(queue.get("a")).toMatchObject({ status: "merged", attempts: 1 });
    expect(openQueue(dir).list()).toHaveLength(1);
  });

  it("adds new items and skips duplicate ids", () => {
    const dir = tempDir();
    const queue = openQueue(dir);
    queue.save(item("a"));
    queue.add([item("a", { status: "merged" }), item("b")]);

    expect(queue.list().map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(queue.get("a")?.status).toBe("queued");
    expect(openQueue(dir).list().map((entry) => entry.id)).toEqual(["a", "b"]);
  });

  it("replaces the whole queue and removes duplicate ids", () => {
    const dir = tempDir();
    const queue = openQueue(dir);
    queue.save(item("old"));
    queue.replaceAll([item("b"), item("b", { attempts: 2 }), item("c")]);

    const reopened = openQueue(dir);
    expect(reopened.list().map((entry) => entry.id)).toEqual(["b", "c"]);
    expect(reopened.get("b")?.attempts).toBe(2);
    expect(reopened.get("old")).toBeNull();
  });

  it("claims queued items in order and persists the active status", () => {
    const dir = tempDir();
    const queue = openQueue(dir);
    queue.add([item("a"), item("b")]);

    expect(queue.claimNext()?.id).toBe("a");
    expect(openQueue(dir).get("a")?.status).toBe("active");
    queue.update("a", { status: "merged" });
    expect(queue.claimNext()?.id).toBe("b");
    queue.update("b", { status: "merged" });
    expect(queue.claimNext()).toBeNull();
  });

  it("returns an interrupted active item first after a restart", () => {
    const dir = tempDir();
    const queue = openQueue(dir);
    queue.add([item("a"), item("b")]);
    expect(queue.claimNext()?.id).toBe("a");

    const reopened = openQueue(dir);
    expect(reopened.claimNext()?.id).toBe("a");
    expect(reopened.get("b")?.status).toBe("queued");

    reopened.update("a", { status: "merged" });
    expect(reopened.claimNext()?.id).toBe("b");
  });

  it("takes proof items first from an old queue file, then keeps the stored order", () => {
    const dir = tempDir();
    const oldItems = [
      item("old-a", { rule: "javascript:S7773" }),
      item("old-b", { rule: "javascript:S7773" }),
      item("bug", { rule: "javascript:S8786" })
    ];
    writeFileSync(join(dir, "queue.json"), JSON.stringify({ items: oldItems }));

    const queue = openQueue(dir);
    expect(queue.claimNext(["javascript:S8786"])?.id).toBe("bug");
    expect(openQueue(dir).get("bug")?.status).toBe("active");

    queue.update("bug", { status: "merged" });
    expect(queue.claimNext(["javascript:S8786"])?.id).toBe("old-a");
    queue.update("old-a", { status: "merged" });
    expect(queue.claimNext(["javascript:S8786"])?.id).toBe("old-b");
  });

  it("resumes an active item before taking a proof item", () => {
    const dir = tempDir();
    const queue = openQueue(dir);
    queue.add([
      item("active", { rule: "javascript:S7773", status: "active" }),
      item("bug", { rule: "javascript:S8786" })
    ]);

    expect(queue.claimNext(["javascript:S8786"])?.id).toBe("active");
    expect(queue.get("bug")?.status).toBe("queued");
  });

  it("takes a reported bug before other proof rules even when it is later in the queue", () => {
    const dir = tempDir();
    const queue = openQueue(dir);
    queue.add([
      item("proof", { rule: "javascript:S8786" }),
      item("reported-bug-3829", { rule: REPORTED_BUG_RULE, issueKeys: [] })
    ]);

    expect(queue.claimNext(["javascript:S8786", REPORTED_BUG_RULE])?.id).toBe(
      "reported-bug-3829"
    );
  });

  it("updates an item and persists the patch", () => {
    const dir = tempDir();
    const queue = openQueue(dir);
    queue.add([item("a")]);

    const updated = queue.update("a", { status: "needs-you", reason: "guard failed", attempts: 1 });
    expect(updated).toMatchObject({ id: "a", status: "needs-you", reason: "guard failed", attempts: 1 });
    expect(openQueue(dir).get("a")).toMatchObject({ status: "needs-you", reason: "guard failed" });
    expect(queue.update("missing", { status: "merged" })).toBeNull();
  });

  it("returns copies so callers cannot mutate stored state", () => {
    const dir = tempDir();
    const queue = openQueue(dir);
    queue.save(item("a"));

    const fetched = queue.get("a");
    if (fetched !== null) fetched.status = "merged";
    const listed = queue.list();
    listed[0]?.issueKeys.push("extra");

    expect(queue.get("a")?.status).toBe("queued");
    expect(queue.get("a")?.issueKeys).toEqual(["key-a"]);
  });
});

function config(overrides: Partial<Config> = {}): Config {
  return {
    target: { owner: "rajj28", repo: "moment", branch: "develop", upstream: "moment/moment" },
    github: { apiUrl: "https://api.github.com" },
    sonar: { hostUrl: "https://sonarcloud.io", organization: "rajj28", projectKey: "rajj28_moment", scan: "automatic" },
    commands: { test: "npm test", lint: "npm run lint" },
    rules: {
      allow: ["javascript:S7773", "javascript:S6861", "javascript:S7767"],
      include: ["src/lib/", "src/locale/"],
      exclude: ["src/test/"]
    },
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

function issue(key: string, rule: string, file: string, line?: number, message = "msg"): SonarIssue {
  const value: SonarIssue = { key, rule, file, message, status: "OPEN" };
  if (line !== undefined) value.line = line;
  return value;
}

describe("issuesToItems", () => {
  it("converts issues to items in rules.allow order, filtered by include and exclude", () => {
    const issues = [
      issue("k1", "javascript:S7767", "src/lib/a.js", 3, "use Math.trunc"),
      issue("k2", "javascript:S6861", "src/lib/b.js", 1, "use const"),
      issue("k3", "javascript:S7773", "src/locale/fr.js", 5, "use Number"),
      issue("k4", "javascript:S7773", "src/lib/a.js", 9, "use Number"),
      issue("k5", "javascript:S7773", "src/test/x.js", 1, "excluded"),
      issue("k6", "javascript:S7773", "other/foo.js", 1, "outside include"),
      issue("k7", "javascript:S1481", "src/lib/a.js", 1, "not allowed"),
      issue("k8", "javascript:S7767", "src/lib/a.js", 12, "use Math.trunc")
    ];
    const items = issuesToItems(issues, config());
    expect(items.map((entry) => entry.id)).toEqual([
      "javascript-s7773-src-lib-a-js",
      "javascript-s7773-src-locale-fr-js",
      "javascript-s6861-src-lib-b-js",
      "javascript-s7767-src-lib-a-js"
    ]);
    expect(items[0]).toEqual({
      id: "javascript-s7773-src-lib-a-js",
      rule: "javascript:S7773",
      file: "src/lib/a.js",
      issueKeys: ["k4"],
      messages: [{ line: 9, message: "use Number" }],
      status: "queued",
      attempts: 0
    });
    expect(items[3]?.issueKeys).toEqual(["k1", "k8"]);
    expect(items[3]?.messages).toEqual([
      { line: 3, message: "use Math.trunc" },
      { line: 12, message: "use Math.trunc" }
    ]);
  });

  it("excludes files inside an include prefix when they match an exclude prefix", () => {
    const cfg = config({
      rules: { allow: ["javascript:S7773"], include: ["src/"], exclude: ["src/test/"] }
    });
    const items = issuesToItems(
      [
        issue("k1", "javascript:S7773", "src/lib/a.js"),
        issue("k2", "javascript:S7773", "src/test/a.js")
      ],
      cfg
    );
    expect(items.map((entry) => entry.file)).toEqual(["src/lib/a.js"]);
  });

  it("skips held findings by exact rule and file, keeping other rules and files", () => {
    const cfg = config({
      rules: {
        allow: ["javascript:S7773", "javascript:S8786"],
        include: ["src/"],
        exclude: [],
        held: [{ rule: "javascript:S8786", file: "src/lib/a.js", reason: "held for human review" }]
      }
    });
    const items = issuesToItems(
      [
        issue("k1", "javascript:S8786", "src/lib/a.js"),
        issue("k2", "javascript:S8786", "./src/lib/a.js", 4),
        issue("k3", "javascript:S8786", "src/lib/a.jsx"),
        issue("k4", "javascript:S7773", "src/lib/a.js")
      ],
      cfg
    );
    expect(items.map((entry) => entry.id)).toEqual([
      "javascript-s7773-src-lib-a-js",
      "javascript-s8786-src-lib-a-jsx"
    ]);
  });

  it("reports held findings that match at least one issue with counts", () => {
    const cfg = config({
      rules: {
        allow: ["javascript:S7773", "javascript:S8786"],
        include: ["src/"],
        exclude: [],
        held: [
          { rule: "javascript:S8786", file: "src/lib/a.js", reason: "held for human review" },
          { rule: "javascript:S8786", file: "src/lib/missing.js", reason: "held for human review" }
        ]
      }
    });
    const issues = [
      issue("k1", "javascript:S8786", "src/lib/a.js"),
      issue("k2", "javascript:S8786", "./src/lib/a.js"),
      issue("k3", "javascript:S7773", "src/lib/a.js")
    ];
    expect(heldFindings(issues, cfg)).toEqual([
      { rule: "javascript:S8786", file: "src/lib/a.js", reason: "held for human review", count: 2 }
    ]);
  });

  it("puts items whose rule is in proof.rules first and keeps today's order for the rest", () => {
    const cfg = config({
      proof: {
        rules: ["javascript:S7767"],
        file: "test/proof/{id}.test.js",
        command: "node --test {file}",
        hint: "Use node:test."
      }
    });
    const items = issuesToItems(
      [
        issue("k1", "javascript:S7773", "src/lib/a.js"),
        issue("k2", "javascript:S6861", "src/lib/b.js"),
        issue("k3", "javascript:S7767", "src/lib/c.js"),
        issue("k4", "javascript:S7767", "src/lib/a.js"),
        issue("k5", "javascript:S7773", "src/lib/b.js")
      ],
      cfg
    );
    expect(items.map((entry) => entry.id)).toEqual([
      "javascript-s7767-src-lib-a-js",
      "javascript-s7767-src-lib-c-js",
      "javascript-s7773-src-lib-a-js",
      "javascript-s7773-src-lib-b-js",
      "javascript-s6861-src-lib-b-js"
    ]);
  });

  it("slugifies normal, edge and 50,000-character hostile names deterministically", () => {
    const normal = issuesToItems([issue("k1", "javascript:S7773", "src/lib/a.js")], config());
    expect(normal[0]?.id).toBe("javascript-s7773-src-lib-a-js");
    const edge = issuesToItems([issue("k2", "javascript:S7773", "src/lib/---a.js---")], config());
    expect(edge[0]?.id).toBe("javascript-s7773-src-lib-a-js");
    const hostileFile = `src/lib/${"-".repeat(50_000)}a${"-".repeat(50_000)}`;
    const started = performance.now();
    const hostile = issuesToItems([issue("k3", "javascript:S7773", hostileFile)], config());
    expect(hostile[0]?.id).toBe("javascript-s7773-src-lib-a");
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("sorts files by code units, not locale", () => {
    const items = issuesToItems(
      [
        issue("k1", "javascript:S7773", "src/lib/B.js"),
        issue("k2", "javascript:S7773", "src/lib/a.js"),
        issue("k3", "javascript:S7773", "src/lib/A.js")
      ],
      config()
    );
    expect(items.map((entry) => entry.file)).toEqual(["src/lib/A.js", "src/lib/B.js", "src/lib/a.js"]);
  });
});

describe("reportsToItems", () => {
  it("converts reports to items in config order with no issue keys", () => {
    const cfg = config({
      reports: [
        {
          number: 3829,
          project: "mathjs",
          title: "isPrime calls some large composite numbers prime",
          file: "./src/function/utils/isPrime.js",
          symptom: "math.isPrime returns true for a composite."
        },
        {
          number: 3854,
          project: "mathjs",
          title: "mode gives the wrong answer for words like constructor",
          file: "src/function/statistics/mode.js",
          symptom: "math.mode returns the wrong word."
        }
      ]
    });

    expect(reportsToItems(cfg)).toEqual([
      {
        id: "reported-bug-3829",
        rule: REPORTED_BUG_RULE,
        file: "src/function/utils/isPrime.js",
        issueKeys: [],
        messages: [
          {
            line: 0,
            message:
              "isPrime calls some large composite numbers prime. math.isPrime returns true for a composite."
          }
        ],
        status: "queued",
        attempts: 0
      },
      {
        id: "reported-bug-3854",
        rule: REPORTED_BUG_RULE,
        file: "src/function/statistics/mode.js",
        issueKeys: [],
        messages: [
          {
            line: 0,
            message:
              "mode gives the wrong answer for words like constructor. math.mode returns the wrong word."
          }
        ],
        status: "queued",
        attempts: 0
      }
    ]);
  });

  it("returns no items when reports are not configured", () => {
    expect(reportsToItems(config())).toEqual([]);
  });
});

describe("compareStrings", () => {
  it("orders by code units and handles equal and hostile strings", () => {
    expect(["b", "A", "a"].sort(compareStrings)).toEqual(["A", "a", "b"]);
    expect(compareStrings("a", "a")).toBe(0);
    expect(compareStrings("", "a")).toBe(-1);
    const hostile = "a".repeat(50_000);
    const started = performance.now();
    expect(compareStrings(hostile, `${hostile}b`)).toBe(-1);
    expect(performance.now() - started).toBeLessThan(200);
  });
});
