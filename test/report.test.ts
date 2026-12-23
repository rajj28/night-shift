import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeMorningReport, writeShiftReport } from "../src/report.ts";
import type { LedgerEvent } from "../src/types.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-report-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function event(overrides: Partial<LedgerEvent> = {}): LedgerEvent {
  return {
    ts: "2026-01-01T22:00:00.000Z",
    runId: "run-1",
    agent: "gatekeeper",
    kind: "step.started",
    ...overrides
  };
}

function writeLedger(dir: string, events: LedgerEvent[]): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ledger.jsonl"), `${events.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
}

function writeNightEvents(dir: string, events: Record<string, unknown>[]): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "night.jsonl"), `${events.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
}

function writeMinimalShift(shiftDir: string): void {
  mkdirSync(shiftDir, { recursive: true });
  writeFileSync(
    join(shiftDir, "shift.jsonl"),
    `${JSON.stringify({
      ts: "2026-12-22T03:00:00.000Z",
      kind: "shift.started",
      shiftId: "shift-night",
      data: { targets: [] }
    })}\n`
  );
}

function summaryLines(markdown: string): string[] {
  return markdown.split("\n").slice(2, 5);
}

describe("writeMorningReport", () => {
  it("writes a three-line summary and every section from a sample ledger", () => {
    const dir = join(tempDir(), "run-1");
    writeLedger(dir, [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { sonarBefore: 12 } }),
      event({ ts: "2026-01-01T22:01:00.000Z", itemId: "item-1", attempt: 1, step: "investigate" }),
      event({ ts: "2026-01-01T22:02:00.000Z", itemId: "item-1", attempt: 1, step: "investigate", kind: "step.finished", data: { ok: true } }),
      event({ ts: "2026-01-01T22:03:00.000Z", itemId: "item-1", attempt: 1, step: "guard", kind: "step.finished", data: { ok: false, findings: ["changed lines 250 > 200"] } }),
      event({ ts: "2026-01-01T22:04:00.000Z", itemId: "item-1", attempt: 1, step: "guard", kind: "step.finished", data: { ok: true } }),
      event({
        ts: "2026-01-01T22:05:00.000Z",
        itemId: "item-1",
        attempt: 1,
        step: "code",
        kind: "step.finished",
        data: { ok: true, usage: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 300, costInr: 1.5 } }
      }),
      event({
        ts: "2026-01-01T22:06:30.000Z",
        itemId: "item-1",
        attempt: 1,
        step: "guard",
        agent: "gatekeeper",
        kind: "lesson.saved",
        data: {
          lessonId: "lesson-item-1-try-1-guard",
          content: "rule=javascript:S7773 file=src/lib/a.js step=guard: changed lines 250 > 200"
        }
      }),
      event({
        ts: "2026-01-01T22:06:00.000Z",
        itemId: "item-1",
        kind: "item.merged",
        data: {
          prNumber: 42,
          prUrl: "https://github.com/rajj28/express/pull/42",
          gateUrl: "https://sonarcloud.io/project/issues?id=rajj28_express"
        }
      }),
      event({
        ts: "2026-01-01T22:07:00.000Z",
        itemId: "item-2",
        kind: "item.needs-you",
        data: { reason: "guard failed after 2 retries", repro: "node src/cli.ts resume run-1" }
      }),
      event({
        ts: "2026-01-01T22:08:00.000Z",
        itemId: "item-2",
        attempt: 1,
        step: "code",
        kind: "step.finished",
        data: { ok: true, usage: { inputTokens: 500, cachedInputTokens: 100, outputTokens: 200, costInr: 0.5 } }
      }),
      event({ ts: "2026-01-01T23:00:00.000Z", agent: "dispatcher", kind: "crew.resumed" }),
      event({ ts: "2026-01-02T02:30:00.000Z", agent: "dispatcher", kind: "crew.stopped", data: { sonarAfter: 9 } })
    ]);

    const markdown = writeMorningReport(dir);

    expect(markdown).toContain(
      "The crew picked up 2 jobs: 1 merged, 1 handed to you. It fixed no real bugs and made 1 tidy-up. 1 job waits for you: guard failed after 2 retries. The crew went down once and clocked back in once."
    );
    expect(markdown).toContain(
      "- PR [#42](https://github.com/rajj28/express/pull/42) — express: `item-1` ([gate](https://sonarcloud.io/project/issues?id=rajj28_express))."
    );
    expect(markdown).toContain("- `item-2` — guard failed after 2 retries.");
    expect(markdown).toContain(
      "  - Rule not recorded, left for a human. The crew will not pick it up again in this run."
    );
    expect(markdown).toContain("- `item-1` — merged in the end (#42) on attempt 1");
    expect(markdown).toContain("  - attempt 1, diff check: changed lines 250 > 200.");
    expect(markdown).toContain("- The crew went down once and resumed from its saved state.");
    expect(markdown).toContain(
      "## Lessons learned\n\n- `item-1` (diff check): rule=javascript:S7773 file=src/lib/a.js step=guard: changed lines 250 > 200"
    );
    expect(markdown).toContain("  - `item-1` attempt 1 step `guard`: 2 step.finished events");
    expect(markdown).toContain("- Merged: 1");
    expect(markdown).toContain("- Needs you: 1");
    expect(markdown).toContain("- Input tokens: 1500");
    expect(markdown).toContain("- Cached input tokens: 300");
    expect(markdown).toContain("- Output tokens: 500");
    expect(markdown).toContain("- Cost: 2.00 INR");
    expect(markdown).toContain("- Time the crew was running: 3.63 h");
    expect(markdown).toContain("- Total time from first to last event: 4.50 h");
    expect(markdown).toContain("- Crashes survived: 1");
    expect(readFileSync(join(dir, "MORNING.md"), "utf8")).toBe(markdown);
  });

  it("shows not recorded for every missing number instead of zero", () => {
    const dir = join(tempDir(), "run-empty");

    const markdown = writeMorningReport(dir);

    expect(markdown).toContain("The ledger is empty, so there is no story to tell.");
    expect(markdown).toContain("- Merged: not recorded");
    expect(markdown).toContain("- Needs you: not recorded");
    expect(markdown).toContain("- Open issues (all rules): before not recorded, after not recorded");
    expect(markdown).toContain("- Open issues (allowed rules only): before not recorded, after not recorded");
    expect(markdown).toContain("- Issues closed by merged fixes: not recorded");
    expect(markdown).toContain("- Input tokens: not recorded");
    expect(markdown).toContain("- Cached input tokens: not recorded");
    expect(markdown).toContain("- Output tokens: not recorded");
    expect(markdown).toContain("- Cost: not recorded");
    expect(markdown).toContain("- Time the crew was running: not recorded");
    expect(markdown).toContain("- Total time from first to last event: not recorded");
    expect(markdown).toContain("- Crashes survived: not recorded");
    expect(markdown).not.toContain("None recorded.");
    expect(markdown).not.toMatch(/merged 0|needs you 0|crashes survived 0|before 0|after 0|Input tokens: 0|Cost: 0\.00|- 0\.00 h/);
  });

  it("records real zeros when the ledger has events but no merges, crashes or repeats", () => {
    const dir = join(tempDir(), "run-1");
    writeLedger(dir, [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started" }),
      event({ ts: "2026-01-01T22:30:00.000Z", itemId: "item-1", attempt: 1, step: "investigate", kind: "step.finished", data: { ok: true } }),
      event({ ts: "2026-01-01T23:00:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ]);

    const markdown = writeMorningReport(dir);

    expect(markdown).toContain("Nothing was merged, so this is a report, not a victory lap.");
    expect(markdown).toContain("The crew picked up 1 job and left it unfinished.");
    expect(markdown).toContain("- Merged: 0");
    expect(markdown).toContain("- Needs you: 0");
    expect(markdown).toContain("- Crashes survived: 0");
    expect(markdown).toContain("- Time the crew was running: 1.00 h");
    expect(markdown).toContain("- Total time from first to last event: 1.00 h");
    expect(markdown).not.toContain("None recorded.");
    expect(markdown).not.toContain("Work repeated");
  });

  it("counts repeated agent calls and fixes merged without a review", () => {
    const dir = join(tempDir(), "run-1");
    writeLedger(dir, [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started" }),
      event({
        ts: "2026-01-01T22:01:00.000Z",
        itemId: "item-1",
        attempt: 1,
        step: "test",
        kind: "step.finished",
        data: {
          ok: true,
          proof: {
            file: "test/proof/item-1.test.js",
            failedOnOld: true,
            passedOnNew: true,
            oldOutput: "old failed"
          }
        }
      }),
      event({
        ts: "2026-01-01T22:02:00.000Z",
        itemId: "item-1",
        attempt: 1,
        step: "review",
        agent: "reviewer",
        kind: "step.finished",
        data: { ok: true, verdict: "unavailable", reason: "review not available: stalled" }
      }),
      event({
        ts: "2026-01-01T22:03:00.000Z",
        itemId: "item-1",
        agent: "reviewer",
        kind: "agent.retried",
        data: { agent: "reviewer", provider: "main", reason: "stalled" }
      }),
      event({
        ts: "2026-01-01T22:04:00.000Z",
        itemId: "item-1",
        agent: "reviewer",
        kind: "agent.retried",
        data: { agent: "reviewer", provider: "claude-code", reason: "stalled" }
      }),
      event({
        ts: "2026-01-01T22:05:00.000Z",
        itemId: "item-1",
        kind: "item.merged",
        data: { prNumber: 42, prUrl: "https://github.com/rajj28/express/pull/42" }
      }),
      event({ ts: "2026-01-01T23:00:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ]);

    const markdown = writeMorningReport(dir);

    expect(markdown).toContain("- Agent calls repeated: 2");
    expect(markdown).toContain("- Fixes merged without a review: 1");
  });

  it("says zero repeated calls and zero unreviewed fixes when all were reviewed", () => {
    const dir = join(tempDir(), "run-1");
    writeLedger(dir, [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started" }),
      event({
        ts: "2026-01-01T22:01:00.000Z",
        itemId: "item-1",
        attempt: 1,
        step: "test",
        kind: "step.finished",
        data: {
          ok: true,
          proof: {
            file: "test/proof/item-1.test.js",
            failedOnOld: true,
            passedOnNew: true,
            oldOutput: "old failed"
          }
        }
      }),
      event({
        ts: "2026-01-01T22:02:00.000Z",
        itemId: "item-1",
        attempt: 1,
        step: "review",
        agent: "reviewer",
        kind: "step.finished",
        data: { ok: true, verdict: "approve", reason: "The fix is complete.", findings: [] }
      }),
      event({
        ts: "2026-01-01T22:03:00.000Z",
        itemId: "item-1",
        kind: "item.merged",
        data: { prNumber: 42, prUrl: "https://github.com/rajj28/express/pull/42" }
      }),
      event({ ts: "2026-01-01T23:00:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ]);

    const markdown = writeMorningReport(dir);

    expect(markdown).toContain("- Agent calls repeated: 0");
    expect(markdown).toContain("- Fixes merged without a review: 0");
  });

  it("shows repeated agent calls and unreviewed fixes in the shift report", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-1");
    const momentDir = join(root, "shift-1-moment");
    mkdirSync(shiftDir, { recursive: true });
    writeFileSync(
      join(shiftDir, "shift.jsonl"),
      `${JSON.stringify({
        ts: "2026-01-01T22:00:00.000Z",
        kind: "shift.started",
        shiftId: "shift-1",
        data: { targets: [{ repo: "moment", runId: "shift-1-moment", runDir: momentDir }] }
      })}\n`
    );
    writeLedger(momentDir, [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started" }),
      event({
        ts: "2026-01-01T22:01:00.000Z",
        itemId: "item-1",
        attempt: 1,
        step: "test",
        kind: "step.finished",
        data: {
          ok: true,
          proof: {
            file: "test/proof/item-1.test.js",
            failedOnOld: true,
            passedOnNew: true,
            oldOutput: "old failed"
          }
        }
      }),
      event({
        ts: "2026-01-01T22:02:00.000Z",
        itemId: "item-1",
        attempt: 1,
        step: "review",
        agent: "reviewer",
        kind: "step.finished",
        data: { ok: true, verdict: "unavailable", reason: "review not available: stalled" }
      }),
      event({
        ts: "2026-01-01T22:03:00.000Z",
        itemId: "item-1",
        agent: "reviewer",
        kind: "agent.retried",
        data: { agent: "reviewer", provider: "main", reason: "stalled" }
      }),
      event({
        ts: "2026-01-01T22:04:00.000Z",
        itemId: "item-1",
        kind: "item.merged",
        data: { prNumber: 42, prUrl: "https://github.com/rajj28/moment/pull/42" }
      }),
      event({ ts: "2026-01-01T23:00:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ]);

    const markdown = writeShiftReport(shiftDir);

    expect(markdown).toContain("- Agent calls repeated: 1");
    expect(markdown).toContain("- Fixes merged without a review: 1");
  });

  it("marks missing PR and gate links and ignores repro commands", () => {
    const dir = join(tempDir(), "run-1");
    writeLedger(dir, [
      event({ itemId: "item-1", kind: "item.merged" }),
      event({ itemId: "item-2", kind: "item.merged", data: { prNumber: 7 } }),
      event({ itemId: "item-3", kind: "item.needs-you" }),
      event({ itemId: "item-4", kind: "item.needs-you", data: { reason: "test failed", repro: "npm test\n-- --run" } })
    ]);

    const markdown = writeMorningReport(dir);

    expect(markdown).toContain("- PR not recorded — not recorded: `item-1` (gate: not recorded).");
    expect(markdown).toContain("- PR #7 (link not recorded) — not recorded: `item-2` (gate: not recorded).");
    expect(markdown).toContain("- `item-3` — not recorded.");
    expect(markdown).toContain("- `item-4` — test failed.");
    expect(markdown).toContain(
      "  - Rule not recorded, left for a human. The crew will not pick it up again in this run."
    );
    expect(markdown).not.toContain("Repro");
    expect(markdown).not.toContain("resume run");
    expect(markdown).not.toContain("cli.ts resume");
  });

  it("counts repeated work only for the same item, attempt and step", () => {
    const dir = join(tempDir(), "run-1");
    writeLedger(dir, [
      event({ itemId: "item-1", attempt: 1, step: "guard", kind: "step.finished" }),
      event({ itemId: "item-1", attempt: 1, step: "guard", kind: "step.finished" }),
      event({ itemId: "item-1", attempt: 2, step: "guard", kind: "step.finished" }),
      event({ itemId: "item-2", attempt: 1, step: "guard", kind: "step.finished" }),
      event({ itemId: "item-1", attempt: 1, step: "test", kind: "step.finished" })
    ]);

    const markdown = writeMorningReport(dir);
    const numbers = markdown.split("## The numbers\n")[1] ?? "";

    expect(numbers).toContain("- `item-1` attempt 1 step `guard`: 2 step.finished events");
    expect(numbers).not.toContain("attempt 2");
    expect(numbers).not.toContain("item-2");
    expect(numbers).not.toContain("step `test`");
  });

  it("lists failed steps and crew errors under what went wrong", () => {
    const dir = join(tempDir(), "run-1");
    writeLedger(dir, [
      event({ itemId: "item-1", attempt: 1, step: "test", kind: "step.finished", data: { ok: false, error: "npm test exited 1" } }),
      event({
        itemId: "item-2",
        attempt: 2,
        step: "gate",
        kind: "step.finished",
        data: { ok: false, findings: ["check timed out", "missing check run"] }
      }),
      event({ agent: "dispatcher", kind: "crew.stopped", data: { error: "STOP file found" } })
    ]);

    const markdown = writeMorningReport(dir);

    expect(markdown).toContain("- `item-1` — no ending in the ledger");
    expect(markdown).toContain("  - attempt 1, tests: npm test exited 1.");
    expect(markdown).toContain("- `item-2` — no ending in the ledger");
    expect(markdown).toContain("  - attempt 2, SonarQube gate: check timed out; missing check run.");
    expect(markdown).toContain("- Shift error: STOP file found — the shift stopped here.");
  });

  it("lists a failed start check under what went wrong", () => {
    const dir = join(tempDir(), "run-1");
    writeLedger(dir, [
      event({
        ts: "2026-01-01T22:00:00.000Z",
        agent: "dispatcher",
        kind: "crew.start-failed",
        data: { error: "network down" }
      })
    ]);

    const markdown = writeMorningReport(dir);

    expect(markdown).toContain("- The crew could not start: network down.");
    expect(markdown).toContain("- Crashes survived: 0");
  });

  it("lists service waits by service with count and total minutes", () => {
    const dir = join(tempDir(), "run-1");
    writeLedger(dir, [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started" }),
      event({
        ts: "2026-01-01T22:01:00.000Z",
        itemId: "item-1",
        attempt: 1,
        step: "investigate",
        agent: "investigator",
        kind: "service.waiting",
        data: { service: "sonar", reason: "HTTP 503", waitMs: 30000 }
      }),
      event({
        ts: "2026-01-01T22:02:00.000Z",
        itemId: "item-1",
        attempt: 1,
        step: "investigate",
        agent: "investigator",
        kind: "service.waiting",
        data: { service: "sonar", reason: "HTTP 503", waitMs: 60000 }
      }),
      event({
        ts: "2026-01-01T22:03:00.000Z",
        itemId: "item-1",
        attempt: 1,
        step: "gate",
        agent: "gatekeeper",
        kind: "service.waiting",
        data: { service: "github", reason: "HTTP 429", waitMs: 120000 }
      }),
      event({ ts: "2026-01-01T22:04:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ]);

    const markdown = writeMorningReport(dir);

    expect(markdown).toContain(
      "## What went wrong\n\n- Waited for github: 1 wait, 2.00 min\n- Waited for sonar: 2 waits, 1.50 min"
    );
  });

  it("writes a combined shift report and a readable timeline", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-1");
    const momentDir = join(root, "shift-1-moment");
    const knexDir = join(root, "shift-1-knex");
    mkdirSync(shiftDir, { recursive: true });
    writeFileSync(
      join(shiftDir, "shift.jsonl"),
      [
        {
          ts: "2026-01-01T22:00:00.000Z",
          kind: "shift.started",
          shiftId: "shift-1",
          data: {
            nightEnd: "2026-01-02T06:00:00.000Z",
            targets: [
              { repo: "moment", runId: "shift-1-moment", runDir: momentDir },
              { repo: "knex", runId: "shift-1-knex", runDir: knexDir }
            ]
          }
        },
        {
          ts: "2026-01-01T22:00:01.000Z",
          kind: "target.started",
          shiftId: "shift-1",
          target: "moment",
          runId: "shift-1-moment"
        },
        {
          ts: "2026-01-01T23:00:00.000Z",
          kind: "target.finished",
          shiftId: "shift-1",
          target: "moment",
          runId: "shift-1-moment",
          data: { merged: 1, needsYou: 1 }
        },
        {
          ts: "2026-01-01T23:00:01.000Z",
          kind: "target.failed",
          shiftId: "shift-1",
          target: "knex",
          runId: "shift-1-knex",
          data: { error: "clone missing" }
        },
        {
          ts: "2026-01-02T06:00:00.000Z",
          kind: "shift.finished",
          shiftId: "shift-1",
          data: { reason: "night ended" }
        }
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n"
    );
    writeLedger(momentDir, [
      event({
        ts: "2026-01-01T22:00:00.000Z",
        agent: "dispatcher",
        kind: "crew.started",
        data: { sonarBefore: 10, sonarBeforeAll: 15, sonarSources: "src" }
      }),
      event({ ts: "2026-01-01T22:01:00.000Z", itemId: "item-1", attempt: 1, step: "investigate", kind: "step.started" }),
      event({ ts: "2026-01-01T22:02:00.000Z", itemId: "item-1", attempt: 1, step: "investigate", kind: "step.finished", data: { ok: true } }),
      event({ ts: "2026-01-01T22:03:00.000Z", itemId: "item-1", attempt: 1, step: "test", kind: "step.finished", data: { ok: false, error: "npm test exited 1" } }),
      event({ ts: "2026-01-01T22:04:00.000Z", itemId: "item-1", attempt: 1, step: "code", kind: "step.finished", data: { ok: true, usage: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 300, costInr: 1.5 } } }),
      event({ ts: "2026-01-01T22:05:00.000Z", itemId: "item-1", attempt: 1, step: "code", kind: "step.finished", data: { ok: true, usage: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 300, costInr: 1.5 } } }),
      event({ ts: "2026-01-01T22:06:00.000Z", itemId: "item-1", kind: "item.merged", data: { prNumber: 42, prUrl: "https://github.com/rajj28/moment/pull/42", gateUrl: "https://sonarcloud.io/project/issues?id=rajj28_moment" } }),
      event({ ts: "2026-01-01T22:07:00.000Z", itemId: "item-2", kind: "item.needs-you", data: { reason: "test failed", repro: "node src/cli.ts resume shift-1-moment" } }),
      event({ ts: "2026-01-01T22:08:00.000Z", itemId: "item-2", attempt: 1, step: "gate", agent: "gatekeeper", kind: "service.waiting", data: { service: "sonarqube", reason: "HTTP 503", waitMs: 30000 } }),
      event({ ts: "2026-01-01T22:09:00.000Z", itemId: "item-2", attempt: 1, step: "gate", agent: "gatekeeper", kind: "scan.started", data: { scanKind: "pull-request" } }),
      event({ ts: "2026-01-01T22:10:00.000Z", itemId: "item-2", attempt: 1, step: "gate", agent: "gatekeeper", kind: "scan.finished", data: { scanKind: "pull-request", result: "success" } }),
      event({ ts: "2026-01-01T22:11:00.000Z", agent: "dispatcher", kind: "handoff", to: "night-editor", data: { merged: 1, needsYou: 1 } }),
      event({ ts: "2026-01-01T22:12:00.000Z", agent: "dispatcher", kind: "crew.resumed" }),
      event({
        ts: "2026-01-01T23:00:00.000Z",
        agent: "dispatcher",
        kind: "crew.stopped",
        data: { sonarAfter: 7, sonarAfterAll: 11, sonarClosedByMergedFixes: 3 }
      })
    ]);
    writeLedger(knexDir, [
      event({
        ts: "2026-01-01T23:00:01.000Z",
        agent: "dispatcher",
        kind: "crew.started",
        data: { sonarBefore: 5, sonarBeforeAll: 5, sonarSources: "lib" }
      }),
      event({
        ts: "2026-01-01T23:00:02.000Z",
        agent: "dispatcher",
        kind: "crew.stopped",
        data: { sonarAfter: 5, sonarAfterAll: 5, sonarClosedByMergedFixes: 0 }
      })
    ]);

    const markdown = writeShiftReport(shiftDir);
    const lines = markdown.split("\n");
    expect(lines[0]).toBe("# Morning report — shift-1");
    expect(lines[2]).toContain("The crew worked through 2 repos (moment, knex) and picked up 2 jobs: 1 merged, 1 handed to you.");
    expect(lines[2]).toContain("knex stopped with an error.");
    expect(markdown).toContain("## Tidy-ups");
    expect(markdown).toContain("PR [#42](https://github.com/rajj28/moment/pull/42) — moment: `item-1`");
    expect(markdown).toContain("## Needs you");
    expect(markdown).toContain("- moment: `item-2` — test failed.");
    expect(markdown).toContain(
      "### moment\n- Open issues in src (all rules): before 15, after 11\n- Open issues in src (allowed rules only): before 10, after 7\n- Issues closed by merged fixes: 3"
    );
    expect(markdown).toContain(
      "### knex\n- Open issues in lib (all rules): before 5, after 5\n- Open issues in lib (allowed rules only): before 5, after 5\n- Issues closed by merged fixes: 0"
    );
    expect(markdown).toContain("- Total time from first to last event: 1.00 h");
    expect(markdown).toContain("- Crashes survived: 1");
    expect(markdown).toContain("`moment/item-1` attempt 1 step `code`: 2 step.finished events");
    expect(markdown).toContain("- Input tokens: 2000");
    expect(markdown).toContain("- Cost: 3.00 INR");
    expect(markdown).toContain("- **knex** stopped with an error: clone missing.");

    const log = readFileSync(join(shiftDir, "LOG.md"), "utf8");
    expect(log).toContain("| Local time | Repo | Agent | What happened | Link |");
    expect(log).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{2}:\d{2}/);
    expect(log).toContain("| moment | dispatcher | crew started | - |");
    expect(log).toContain("| moment | gatekeeper | waiting on sonarqube for 30000 ms: HTTP 503 | - |");
    expect(log).toContain("| moment | gatekeeper | started pull-request scan | - |");
    expect(log).toContain("| moment | gatekeeper | failed test for item-1 attempt 1: npm test exited 1 | - |");
    expect(log).toContain("| moment | dispatcher | crew resumed after a restart | - |");
    expect(log).toContain("| moment | dispatcher | handed work from dispatcher to night-editor: merged 1, needsYou 1 | - |");
    expect(log).toContain("| moment | gatekeeper | merged item-1 | https://github.com/rajj28/moment/pull/42 |");
    expect(log).toContain("| knex | dispatcher | target knex failed: clone missing | - |");
  });

  it("places the combined Bugs proven section right after the shift summary covering all repos", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-bugs");
    const momentDir = join(root, "shift-bugs-moment");
    const knexDir = join(root, "shift-bugs-knex");
    mkdirSync(shiftDir, { recursive: true });
    writeFileSync(
      join(shiftDir, "shift.jsonl"),
      `${JSON.stringify({
        ts: "2026-01-01T22:00:00.000Z",
        kind: "shift.started",
        shiftId: "shift-bugs",
        data: {
          targets: [
            { repo: "moment", runId: "shift-bugs-moment", runDir: momentDir },
            { repo: "knex", runId: "shift-bugs-knex", runDir: knexDir }
          ]
        }
      })}\n`
    );
    writeLedger(momentDir, [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "moment" } }),
      event({
        agent: "dispatcher",
        kind: "handoff",
        itemId: "item-1",
        attempt: 1,
        to: "investigator",
        data: {
          rule: "javascript:S2259",
          file: "src/lib/a.js",
          messages: [{ line: 1, message: "use Number" }]
        }
      }),
      event({
        itemId: "item-1",
        attempt: 1,
        step: "test",
        kind: "step.finished",
        data: {
          ok: true,
          proof: {
            file: "test/proof/item-1.test.js",
            failedOnOld: true,
            passedOnNew: true,
            oldOutput: "old failed"
          }
        }
      }),
      event({
        itemId: "item-1",
        attempt: 1,
        step: "pr",
        kind: "step.finished",
        data: { prNumber: 42, prUrl: "https://github.com/rajj28/moment/pull/42" }
      }),
      event({ itemId: "item-1", kind: "item.merged" })
    ]);
    writeLedger(knexDir, [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "knex" } }),
      event({
        agent: "dispatcher",
        kind: "handoff",
        itemId: "item-2",
        attempt: 1,
        to: "investigator",
        data: {
          rule: "javascript:S930",
          file: "lib/b.js",
          messages: [{ line: 2, message: "remove extra argument" }]
        }
      }),
      event({
        itemId: "item-2",
        attempt: 1,
        step: "test",
        kind: "step.finished",
        data: {
          ok: true,
          proof: {
            file: "test/proof/item-2.test.js",
            failedOnOld: true,
            passedOnNew: true,
            oldOutput: "old failed"
          }
        }
      })
    ]);

    const markdown = writeShiftReport(shiftDir);
    expect(markdown).toContain("- Merged: 1");
    expect(markdown).toContain("- Real bugs fixed: 1");
    expect(markdown).toContain("- Reported by users: 0");
    expect(markdown).toContain("- Tidy-ups: 0");
    expect(markdown).toContain("- SonarQube looks wrong: 0");
    expect(markdown).toContain("- Needs you: 0");
    expect(markdown).toContain("- What went wrong: nothing recorded");
    expect(markdown.indexOf("## Real bugs fixed")).toBeLessThan(markdown.indexOf("## The numbers"));
    expect(markdown).toContain(
      "- moment: `src/lib/a.js` — use Number (javascript:S2259) — PR [#42](https://github.com/rajj28/moment/pull/42), gate: not recorded."
    );
    expect(markdown).toContain(
      "  Proof: `test/proof/item-1.test.js` fails on the old code and passes on the fix."
    );
    expect(markdown).not.toContain("— proven but not merged");
  });

  it("says in the shift log when Sonar counts did not settle", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-settle");
    const momentDir = join(root, "shift-settle-moment");
    mkdirSync(shiftDir, { recursive: true });
    writeFileSync(
      join(shiftDir, "shift.jsonl"),
      `${JSON.stringify({
        ts: "2026-01-01T22:00:00.000Z",
        kind: "shift.started",
        shiftId: "shift-settle",
        data: { targets: [{ repo: "moment", runId: "shift-settle-moment", runDir: momentDir }] }
      })}\n`
    );
    writeLedger(momentDir, [
      event({
        ts: "2026-01-01T22:00:00.000Z",
        agent: "dispatcher",
        kind: "scan.finished",
        data: { scanKind: "branch", result: "success", settleMs: 60000, settled: false }
      })
    ]);
    writeShiftReport(shiftDir);
    const log = readFileSync(join(shiftDir, "LOG.md"), "utf8");
    expect(log).toContain("counts not settled after 60.00 s");
  });

  it("shows not recorded in a shift report when ledgers are missing", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-empty");
    mkdirSync(shiftDir, { recursive: true });
    writeFileSync(
      join(shiftDir, "shift.jsonl"),
      `${JSON.stringify({
        ts: "2026-01-01T22:00:00.000Z",
        kind: "shift.started",
        shiftId: "shift-empty",
        data: { targets: [{ repo: "moment", runId: "shift-empty-moment", runDir: join(root, "missing") }] }
      })}\n`
    );

    const markdown = writeShiftReport(shiftDir);
    expect(markdown).toContain("No work is recorded.");
    expect(markdown).toContain("- Merged: not recorded");
    expect(markdown).toContain("- Real bugs fixed: not recorded");
    expect(markdown).toContain("- Reported by users: not recorded");
    expect(markdown).toContain("- Tidy-ups: not recorded");
    expect(markdown).toContain("- SonarQube looks wrong: not recorded");
    expect(markdown).toContain("- Needs you: not recorded");
    expect(markdown).toContain(
      "### moment\n- Open issues (all rules): before not recorded, after not recorded\n- Open issues (allowed rules only): before not recorded, after not recorded\n- Issues closed by merged fixes: not recorded"
    );
    expect(markdown).toContain("- Time the crew was running: not recorded");
    expect(markdown).toContain("- Total time from first to last event: not recorded");
    expect(markdown).toContain("- Crashes survived: not recorded");
    expect(markdown).not.toContain("Work repeated");
    expect(markdown).toContain("- Input tokens: not recorded");
    expect(markdown).toContain("- Cost: not recorded");
    expect(markdown).not.toContain("Nothing is waiting for you");
    expect(markdown).not.toContain("None recorded.");
  });

  it("names failed targets in the story when no ledger has events", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-no-events");
    mkdirSync(shiftDir, { recursive: true });
    writeFileSync(
      join(shiftDir, "shift.jsonl"),
      [
        {
          ts: "2026-01-01T22:00:00.000Z",
          kind: "shift.started",
          shiftId: "shift-no-events",
          data: {
            targets: [
              { repo: "knex", runId: "shift-no-events-knex", runDir: join(root, "missing-knex") },
              { repo: "express", runId: "shift-no-events-express", runDir: join(root, "missing-express") }
            ]
          }
        },
        {
          ts: "2026-01-01T22:10:00.000Z",
          kind: "target.failed",
          shiftId: "shift-no-events",
          target: "knex",
          runId: "shift-no-events-knex",
          data: { error: "clone missing" }
        },
        {
          ts: "2026-01-01T22:20:00.000Z",
          kind: "target.failed",
          shiftId: "shift-no-events",
          target: "express",
          runId: "shift-no-events-express",
          data: { error: "clone missing" }
        }
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n"
    );

    const markdown = writeShiftReport(shiftDir);
    expect(markdown).toContain("Nothing was merged and no work is recorded. knex and express stopped with errors.");
    expect(markdown).toContain("- **knex** stopped with an error: clone missing.");
    expect(markdown).toContain("- **express** stopped with an error: clone missing.");
  });

  it("omits the missing Sonar source folder in combined numbers", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-no-sources");
    const momentDir = join(root, "shift-no-sources-moment");
    mkdirSync(shiftDir, { recursive: true });
    writeFileSync(
      join(shiftDir, "shift.jsonl"),
      `${JSON.stringify({
        ts: "2026-01-01T22:00:00.000Z",
        kind: "shift.started",
        shiftId: "shift-no-sources",
        data: { targets: [{ repo: "moment", runId: "shift-no-sources-moment", runDir: momentDir }] }
      })}\n`
    );
    writeLedger(momentDir, [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { sonarBefore: 5, sonarBeforeAll: 8 } }),
      event({ ts: "2026-01-01T23:00:00.000Z", agent: "dispatcher", kind: "crew.stopped", data: { sonarAfter: 4, sonarAfterAll: 7 } })
    ]);

    const markdown = writeShiftReport(shiftDir);
    expect(markdown).toContain("### moment\n- Open issues (all rules): before 8, after 7");
    expect(markdown).toContain("- Open issues (allowed rules only): before 5, after 4");
    expect(markdown).not.toContain("Open issues in not recorded");
  });

  it("sums tokens but reports cost as not recorded when any usage lacks a cost", () => {
    const dir = join(tempDir(), "run-1");
    writeLedger(dir, [
      event({
        itemId: "item-1",
        attempt: 1,
        step: "code",
        kind: "step.finished",
        data: { ok: true, usage: { inputTokens: 100, cachedInputTokens: 10, outputTokens: 20, costInr: 1 } }
      }),
      event({
        itemId: "item-2",
        attempt: 1,
        step: "code",
        kind: "step.finished",
        data: { ok: true, usage: { inputTokens: 200, cachedInputTokens: 20, outputTokens: 30 } }
      })
    ]);

    const markdown = writeMorningReport(dir);

    expect(markdown).toContain("- Input tokens: 300");
    expect(markdown).toContain("- Cached input tokens: 30");
    expect(markdown).toContain("- Output tokens: 50");
    expect(markdown).toContain("- Cost: not recorded");
  });

  it("labels all-rules and allowed-rules counts and explains a mismatch with closed fixes", () => {
    const dir = join(tempDir(), "run-1");
    writeLedger(dir, [
      event({
        ts: "2026-01-01T22:00:00.000Z",
        agent: "dispatcher",
        kind: "crew.started",
        data: { sonarBefore: 12, sonarBeforeAll: 20, sonarSources: "src" }
      }),
      event({
        ts: "2026-01-01T23:00:00.000Z",
        agent: "dispatcher",
        kind: "crew.stopped",
        data: { sonarAfter: 9, sonarAfterAll: 15, sonarClosedByMergedFixes: 2 }
      })
    ]);

    const markdown = writeMorningReport(dir);

    expect(markdown).toContain("- Open issues in src (all rules): before 20, after 15");
    expect(markdown).toContain("- Open issues in src (allowed rules only): before 12, after 9");
    expect(markdown).toContain("- Issues closed by merged fixes: 2");
    expect(markdown).toContain("Before minus after (3) differs from issues closed by merged fixes (2).");
  });

  it("does not add a mismatch sentence when before minus after equals closed fixes", () => {
    const dir = join(tempDir(), "run-1");
    writeLedger(dir, [
      event({
        ts: "2026-01-01T22:00:00.000Z",
        agent: "dispatcher",
        kind: "crew.started",
        data: { sonarBefore: 12, sonarBeforeAll: 20, sonarSources: "src" }
      }),
      event({
        ts: "2026-01-01T23:00:00.000Z",
        agent: "dispatcher",
        kind: "crew.stopped",
        data: { sonarAfter: 9, sonarAfterAll: 15, sonarClosedByMergedFixes: 3 }
      })
    ]);

    const markdown = writeMorningReport(dir);

    expect(markdown).toContain("- Issues closed by merged fixes: 3");
    expect(markdown).not.toContain("differs from issues closed by merged fixes");
  });

  it("reports that a failed target was tried again and how that ended", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-retry");
    const momentDir = join(root, "shift-retry-moment");
    mkdirSync(shiftDir, { recursive: true });
    writeFileSync(
      join(shiftDir, "shift.jsonl"),
      [
        {
          ts: "2026-01-01T22:00:00.000Z",
          kind: "shift.started",
          shiftId: "shift-retry",
          data: { targets: [{ repo: "moment", runId: "shift-retry-moment", runDir: momentDir }] }
        },
        {
          ts: "2026-01-01T22:10:00.000Z",
          kind: "target.failed",
          shiftId: "shift-retry",
          target: "moment",
          runId: "shift-retry-moment",
          data: { error: "clone missing" }
        },
        {
          ts: "2026-01-01T22:20:00.000Z",
          kind: "target.retry.started",
          shiftId: "shift-retry",
          target: "moment",
          runId: "shift-retry-moment"
        },
        {
          ts: "2026-01-01T22:30:00.000Z",
          kind: "target.retry.finished",
          shiftId: "shift-retry",
          target: "moment",
          runId: "shift-retry-moment",
          data: { status: "finished", merged: 2, needsYou: 0 }
        }
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n"
    );
    writeLedger(momentDir, [
      event({ ts: "2026-01-01T22:20:00.000Z", agent: "dispatcher", kind: "crew.resumed" }),
      event({ ts: "2026-01-01T22:30:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ]);

    const markdown = writeShiftReport(shiftDir);
    expect(markdown).toContain("- **moment** stopped with an error: clone missing. The crew tried again: merged 2, needs you 0.");
    const log = readFileSync(join(shiftDir, "LOG.md"), "utf8");
    expect(log).toContain("started retry for target moment");
    expect(log).toContain("finished retry for target moment (merged 2, needs you 0)");
  });

  it("reports a retry with no target.failed event without calling it an error", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-retry-only");
    const knexDir = join(root, "shift-retry-only-knex");
    const expressDir = join(root, "shift-retry-only-express");
    mkdirSync(shiftDir, { recursive: true });
    writeFileSync(
      join(shiftDir, "shift.jsonl"),
      [
        {
          ts: "2026-01-01T22:00:00.000Z",
          kind: "shift.started",
          shiftId: "shift-retry-only",
          data: {
            targets: [
              { repo: "knex", runId: "shift-retry-only-knex", runDir: knexDir },
              { repo: "express", runId: "shift-retry-only-express", runDir: expressDir }
            ]
          }
        },
        {
          ts: "2026-01-01T22:10:00.000Z",
          kind: "target.retry.started",
          shiftId: "shift-retry-only",
          target: "knex",
          runId: "shift-retry-only-knex"
        },
        {
          ts: "2026-01-01T22:20:00.000Z",
          kind: "target.retry.finished",
          shiftId: "shift-retry-only",
          target: "knex",
          runId: "shift-retry-only-knex",
          data: { status: "finished", merged: 2, needsYou: 0 }
        },
        {
          ts: "2026-01-01T22:30:00.000Z",
          kind: "target.retry.started",
          shiftId: "shift-retry-only",
          target: "express",
          runId: "shift-retry-only-express"
        },
        {
          ts: "2026-01-01T22:40:00.000Z",
          kind: "target.retry.finished",
          shiftId: "shift-retry-only",
          target: "express",
          runId: "shift-retry-only-express",
          data: { status: "failed" }
        }
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n"
    );
    writeLedger(knexDir, [
      event({ ts: "2026-01-01T22:10:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "knex" } }),
      event({ ts: "2026-01-01T22:20:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ]);
    writeLedger(expressDir, [
      event({ ts: "2026-01-01T22:30:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      event({ ts: "2026-01-01T22:40:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ]);

    const markdown = writeShiftReport(shiftDir);
    expect(markdown).toContain("- **knex** was tried again. It merged 2, needs you 0.");
    expect(markdown).toContain("- **express** was tried again. It failed again.");
    expect(markdown).not.toContain("could not be worked on");
    expect(markdown).not.toContain("(not recorded)");
  });

  it("places the Bugs proven section right after the summary and lists proven and unproven items", () => {
    const dir = join(tempDir(), "run-1");
    writeLedger(dir, [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "moment" } }),
      event({
        agent: "dispatcher",
        kind: "handoff",
        itemId: "item-1",
        attempt: 1,
        to: "investigator",
        data: {
          rule: "javascript:S2259",
          file: "src/lib/a.js",
          messages: [{ line: 1, message: "use Number" }]
        }
      }),
      event({
        itemId: "item-1",
        attempt: 1,
        step: "test",
        kind: "step.finished",
        data: {
          ok: true,
          proof: {
            file: "test/proof/item-1.test.js",
            failedOnOld: true,
            passedOnNew: true,
            oldOutput: "old failed"
          }
        }
      }),
      event({
        itemId: "item-1",
        attempt: 1,
        step: "pr",
        kind: "step.finished",
        data: { prNumber: 42, prUrl: "https://github.com/rajj28/moment/pull/42" }
      }),
      event({ itemId: "item-1", kind: "item.merged" }),
      event({
        agent: "dispatcher",
        kind: "handoff",
        itemId: "item-2",
        attempt: 1,
        to: "investigator",
        data: { rule: "javascript:S3923", file: "src/lib/b.js" }
      }),
      event({
        itemId: "item-2",
        attempt: 1,
        step: "test",
        kind: "step.finished",
        data: { ok: true, proof: { noProof: "cannot observe from outside" } }
      })
    ]);

    const markdown = writeMorningReport(dir);
    const lines = markdown.split("\n");
    expect(lines[2]).toBe(
      "The crew worked on moment and picked up 2 jobs: 1 merged, 1 unfinished. It fixed 1 real bug. 1 job is unfinished; the ledger does not show the shift ending, so this may not be the whole story."
    );
    expect(markdown.indexOf("## Real bugs fixed")).toBeLessThan(markdown.indexOf("## The numbers"));
    expect(markdown).toContain("## Real bugs fixed");
    expect(markdown).toContain(
      "- moment: `src/lib/a.js` — use Number (javascript:S2259) — PR [#42](https://github.com/rajj28/moment/pull/42), gate: not recorded."
    );
    expect(markdown).toContain(
      "  Proof: `test/proof/item-1.test.js` fails on the old code and passes on the fix."
    );
    expect(markdown).not.toContain("no proof: cannot observe from outside");
  });

  it("prints needs-you items with a PR and gate, or with the SonarQube finding when there is none", () => {
    const dir = join(tempDir(), "run-1");
    writeLedger(dir, [
      event({ agent: "dispatcher", kind: "crew.started" }),
      event({
        agent: "dispatcher",
        kind: "handoff",
        itemId: "item-1",
        attempt: 1,
        to: "investigator",
        data: { rule: "javascript:S8786", file: "src/locale/ja.js", messages: [{ line: 1, message: "slow regex" }] }
      }),
      event({
        itemId: "item-1",
        attempt: 1,
        step: "pr",
        kind: "step.finished",
        data: {
          prNumber: 1,
          prUrl: "https://github.com/rajj28/express/pull/1",
          gateUrl: "https://sonarcloud.io/project/issues?id=rajj28_express"
        }
      }),
      event({ itemId: "item-1", kind: "item.needs-you", data: { reason: "retries ran out", repro: "node src/cli.ts resume run-1" } }),
      event({
        agent: "dispatcher",
        kind: "handoff",
        itemId: "item-2",
        attempt: 1,
        to: "investigator",
        data: { rule: "javascript:S2259", file: "src/a.js", messages: [{ line: 2, message: "use Number" }] }
      }),
      event({ itemId: "item-2", kind: "item.needs-you", data: { reason: "gave up", repro: "node src/cli.ts resume run-1" } }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ]);

    const markdown = writeMorningReport(dir);

    expect(markdown).toContain(
      "- `src/locale/ja.js` — retries ran out. PR [#1](https://github.com/rajj28/express/pull/1), [gate](https://sonarcloud.io/project/issues?id=rajj28_express)."
    );
    expect(markdown).toContain(
      "  - Rule javascript:S8786, left for a human. The crew will not pick it up again in this run."
    );
    expect(markdown).toContain("- `src/a.js` — gave up. SonarQube said: \"use Number\".");
    expect(markdown).toContain(
      "  - Rule javascript:S2259, left for a human. The crew will not pick it up again in this run."
    );
    expect(markdown).not.toContain("resume run");
    expect(markdown).not.toContain("cli.ts resume");
  });

  it("omits the Bugs proven section when there are no proof results", () => {
    const dir = join(tempDir(), "run-1");
    writeLedger(dir, [
      event({ agent: "dispatcher", kind: "crew.started" }),
      event({ itemId: "item-1", attempt: 1, step: "test", kind: "step.finished", data: { ok: true } })
    ]);
    expect(writeMorningReport(dir)).not.toContain("## Bugs proven");
  });

  it("writes the Bug reports sorted section with counts, sorted rows, escaped titles and picked reports", () => {
    const dir = join(tempDir(), "run-1");
    const hostileTitle = "# Heading <script>alert(1)</script> [link](https://example.com) | pipe";
    const reports = [
      { number: 10, title: "not a bug" },
      { number: 11, title: "ready other" },
      { number: 12, title: "ready wrong" },
      { number: 13, title: hostileTitle }
    ];
    writeLedger(dir, [
      event({ agent: "dispatcher", kind: "crew.started" }),
      event({
        agent: "triage",
        kind: "triage.started",
        data: { repo: "josdejong/mathjs", label: "bug", max: 60, total: 4, reports, picked: [12] }
      }),
      event({
        agent: "triage",
        kind: "triage.batch",
        data: {
          repo: "josdejong/mathjs",
          numbers: [10, 11, 12, 13],
          reports,
          answers: [
            { number: 10, kind: "not-a-bug", severity: "other", why: "Expected." },
            { number: 11, kind: "ready", file: "src/a.js", severity: "other", why: "Ready other." },
            { number: 12, kind: "ready", file: "src/b.js", severity: "wrong result", why: "Ready wrong." },
            { number: 13, kind: "needs-info", severity: "other", why: "No steps." }
          ],
          modelCalls: 1,
          toolCalls: 0,
          durationMs: 1,
          usage: { inputTokens: 100, cachedInputTokens: 10, outputTokens: 20, costInr: 0.01 }
        }
      }),
      event({
        agent: "triage",
        kind: "triage.finished",
        data: { repo: "josdejong/mathjs", total: 4, stopped: false }
      }),
      event({ itemId: "reported-bug-12", agent: "gatekeeper", kind: "item.merged", data: {} }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ]);

    const markdown = writeMorningReport(dir);
    expect(markdown).toContain("## Bug reports sorted");
    expect(markdown).toContain("ready: 2, duplicate: 0, needs-info: 1, not-a-bug: 1, not sorted: 0");
    expect(markdown).toContain("| Number | Title | Kind | Likely file | Why |");
    const rows = markdown.split("\n").filter((line) => /^\| \d+ \|/.test(line));
    expect(rows.map((line) => line.split("|")[1]?.trim())).toEqual(["12", "11", "13", "10"]);
    expect(markdown).toContain("picked by a person");
    expect(markdown).toContain("result: merged");
    expect(markdown).not.toContain("<script>");
    expect(markdown).not.toContain("[link](");
    expect(markdown).toContain("&lt;script&gt;");
    expect(markdown).toContain("\\[link\\]");
    expect(markdown).toContain("\\|");
    expect(markdown).not.toContain("#12");
    expect(markdown).not.toContain("github.com/josdejong/mathjs/issues");
    expect(markdown).toContain("- Input tokens: 100");
  });

  it("includes the Bug reports sorted section in a shift report", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-1");
    const runDir = join(root, "run-1");
    mkdirSync(shiftDir, { recursive: true });
    writeFileSync(
      join(shiftDir, "shift.jsonl"),
      `${JSON.stringify({
        ts: "2026-12-22T03:00:00.000Z",
        kind: "shift.started",
        shiftId: "shift-1",
        data: { targets: [{ repo: "mathjs", runId: "run-1", runDir }] }
      })}\n`
    );
    writeLedger(runDir, [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "mathjs" } }),
      event({
        agent: "triage",
        kind: "triage.started",
        data: { repo: "josdejong/mathjs", reports: [{ number: 1, title: "one" }], picked: [] }
      }),
      event({
        agent: "triage",
        kind: "triage.batch",
        data: {
          repo: "josdejong/mathjs",
          numbers: [1],
          reports: [{ number: 1, title: "one" }],
          answers: [{ number: 1, kind: "ready", file: "src/a.js", severity: "wrong result", why: "Wrong." }],
          modelCalls: 1,
          toolCalls: 0,
          durationMs: 1
        }
      }),
      event({
        agent: "triage",
        kind: "triage.finished",
        data: { repo: "josdejong/mathjs", total: 1, stopped: false }
      }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ]);

    const markdown = writeShiftReport(shiftDir);
    expect(markdown).toContain("## Bug reports sorted");
    expect(markdown).toContain("| 1 | one | ready | src/a.js | Wrong. |");
  });

  it("reports a SIGKILLed crew process and its automatic restart", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-kill");
    writeMinimalShift(shiftDir);
    writeNightEvents(shiftDir, [
      { ts: "2026-12-22T03:00:00.000Z", shiftId: "shift-kill", kind: "night.started", data: { pid: 1, by: "hand" } },
      { ts: "2026-12-22T03:00:01.000Z", shiftId: "shift-kill", kind: "night.crew-started", data: { pid: 2, restart: 0 } },
      {
        ts: "2026-12-22T03:12:45.000Z",
        shiftId: "shift-kill",
        kind: "night.crew-ended",
        data: { pid: 2, exitCode: null, signal: "SIGKILL", ranMs: 725000, known: true }
      },
      {
        ts: "2026-12-22T03:12:45.100Z",
        shiftId: "shift-kill",
        kind: "night.waiting",
        data: { waitMs: 5000, quickFailures: 1, limit: 3 }
      },
      { ts: "2026-12-22T03:12:50.000Z", shiftId: "shift-kill", kind: "night.crew-started", data: { pid: 3, restart: 1 } },
      {
        ts: "2026-12-22T03:20:00.000Z",
        shiftId: "shift-kill",
        kind: "night.crew-ended",
        data: { pid: 3, exitCode: 0, signal: null, ranMs: 430000, known: true }
      },
      { ts: "2026-12-22T03:20:00.100Z", shiftId: "shift-kill", kind: "night.finished", data: { reason: "finished" } }
    ]);

    const markdown = writeShiftReport(shiftDir);
    expect(markdown).toContain(
      ": the crew process was killed by SIGKILL after 12 min 5 s. It was restarted automatically 5 s later."
    );
    expect(markdown).not.toContain("exit code 0");
    expect(markdown).toContain("- What went wrong: 1 restart");
    expect(markdown).toContain("- Automatic restarts: 1");
    expect(markdown).not.toContain("Started again by hand");
    const log = readFileSync(join(shiftDir, "LOG.md"), "utf8");
    expect(log).toContain("| shift | supervisor | The crew process was killed by SIGKILL after 12 min 5 s. | - |");
    expect(log).toContain("| shift | supervisor | The night was started by hand. | - |");
  });

  it("reports a killed supervisor that was started again by hand", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-supervisor");
    writeMinimalShift(shiftDir);
    writeNightEvents(shiftDir, [
      { ts: "2026-12-22T03:00:00.000Z", shiftId: "shift-supervisor", kind: "night.started", data: { pid: 1, by: "hand" } },
      { ts: "2026-12-22T03:00:00.000Z", shiftId: "shift-supervisor", kind: "night.crew-started", data: { pid: 2, restart: 0 } },
      {
        ts: "2026-12-22T03:02:10.000Z",
        shiftId: "shift-supervisor",
        kind: "night.resumed",
        data: { pid: 3, by: "hand", lastSeen: "2026-12-22T03:00:00.000Z" }
      },
      { ts: "2026-12-22T03:02:11.000Z", shiftId: "shift-supervisor", kind: "night.crew-started", data: { pid: 4, restart: 1 } },
      {
        ts: "2026-12-22T03:10:00.000Z",
        shiftId: "shift-supervisor",
        kind: "night.crew-ended",
        data: { pid: 4, exitCode: 0, signal: null, ranMs: 469000, known: true }
      },
      { ts: "2026-12-22T03:10:00.100Z", shiftId: "shift-supervisor", kind: "night.finished", data: { reason: "finished" } }
    ]);

    const markdown = writeShiftReport(shiftDir);
    expect(markdown).toContain(
      ": the supervisor was killed. The night was started again by hand 2 min 10 s later."
    );
    expect(markdown).toContain("- Automatic restarts: 1");
    expect(markdown).toContain("- Started again by hand: 1");
    expect(markdown).toContain("- What went wrong: 2 restarts");
  });

  it("measures a killed supervisor restart from the newest target ledger event", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-supervisor-newer");
    const targetDir = join(root, "shift-supervisor-newer-moment");
    mkdirSync(shiftDir, { recursive: true });
    writeFileSync(
      join(shiftDir, "shift.jsonl"),
      `${JSON.stringify({
        ts: "2026-12-22T03:00:00.000Z",
        kind: "shift.started",
        shiftId: "shift-supervisor-newer",
        data: { targets: [{ repo: "moment", runId: "run-1", runDir: targetDir }] }
      })}\n`
    );
    writeLedger(targetDir, [
      event({
        ts: "2026-12-22T03:02:49.000Z",
        itemId: "item-1",
        attempt: 1,
        step: "code",
        kind: "step.finished",
        data: { ok: true }
      })
    ]);
    writeNightEvents(shiftDir, [
      { ts: "2026-12-22T03:00:00.000Z", shiftId: "shift-supervisor-newer", kind: "night.started", data: { pid: 1, by: "hand" } },
      { ts: "2026-12-22T03:00:00.000Z", shiftId: "shift-supervisor-newer", kind: "night.crew-started", data: { pid: 2, restart: 0 } },
      {
        ts: "2026-12-22T03:03:10.000Z",
        shiftId: "shift-supervisor-newer",
        kind: "night.resumed",
        data: { pid: 3, by: "hand", lastSeen: "2026-12-22T03:00:00.000Z" }
      },
      { ts: "2026-12-22T03:03:11.000Z", shiftId: "shift-supervisor-newer", kind: "night.crew-started", data: { pid: 4, restart: 1 } },
      {
        ts: "2026-12-22T03:10:00.000Z",
        shiftId: "shift-supervisor-newer",
        kind: "night.crew-ended",
        data: { pid: 4, exitCode: 0, signal: null, ranMs: 409000, known: true }
      },
      { ts: "2026-12-22T03:10:00.100Z", shiftId: "shift-supervisor-newer", kind: "night.finished", data: { reason: "finished" } }
    ]);

    const markdown = writeShiftReport(shiftDir);
    expect(markdown).toContain(
      ": the supervisor was killed. The night was started again by hand 21 s later."
    );
  });

  it("reports a night started again automatically by the script", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-script");
    writeMinimalShift(shiftDir);
    writeNightEvents(shiftDir, [
      { ts: "2026-12-22T03:00:00.000Z", shiftId: "shift-script", kind: "night.started", data: { pid: 1, by: "hand" } },
      { ts: "2026-12-22T03:00:01.000Z", shiftId: "shift-script", kind: "night.crew-started", data: { pid: 2, restart: 0 } },
      {
        ts: "2026-12-22T03:12:45.000Z",
        shiftId: "shift-script",
        kind: "night.crew-ended",
        data: { pid: 2, exitCode: null, signal: "SIGKILL", ranMs: 725000, known: true }
      },
      {
        ts: "2026-12-22T03:13:00.000Z",
        shiftId: "shift-script",
        kind: "night.resumed",
        data: { pid: 3, by: "script", afterExit: 1, lastSeen: "2026-12-22T03:12:45.000Z" }
      },
      { ts: "2026-12-22T03:13:01.000Z", shiftId: "shift-script", kind: "night.crew-started", data: { pid: 4, restart: 1 } },
      {
        ts: "2026-12-22T03:20:00.000Z",
        shiftId: "shift-script",
        kind: "night.crew-ended",
        data: { pid: 4, exitCode: 0, signal: null, ranMs: 419000, known: true }
      },
      { ts: "2026-12-22T03:20:00.100Z", shiftId: "shift-script", kind: "night.finished", data: { reason: "finished" } }
    ]);

    const markdown = writeShiftReport(shiftDir);
    expect(markdown).toContain(
      ": the crew process was killed by SIGKILL after 12 min 5 s. The night was started again automatically by scripts/night.cmd 15 s later."
    );
    expect(markdown).not.toContain("the supervisor was killed");
    expect(markdown).toContain("- Automatic restarts: 2");
    expect(markdown).not.toContain("Started again by hand");
  });

  it("reports a night that gave up after quick failures", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-gave-up");
    writeMinimalShift(shiftDir);
    writeNightEvents(shiftDir, [
      { ts: "2026-12-22T03:00:00.000Z", shiftId: "shift-gave-up", kind: "night.started", data: { pid: 1, by: "hand" } },
      { ts: "2026-12-22T03:00:01.000Z", shiftId: "shift-gave-up", kind: "night.crew-started", data: { pid: 2, restart: 0 } },
      {
        ts: "2026-12-22T03:00:02.000Z",
        shiftId: "shift-gave-up",
        kind: "night.crew-ended",
        data: { pid: 2, exitCode: 1, signal: null, ranMs: 1000, known: true }
      },
      { ts: "2026-12-22T03:00:02.100Z", shiftId: "shift-gave-up", kind: "night.waiting", data: { waitMs: 50, quickFailures: 1, limit: 3 } },
      { ts: "2026-12-22T03:00:03.000Z", shiftId: "shift-gave-up", kind: "night.crew-started", data: { pid: 3, restart: 1 } },
      {
        ts: "2026-12-22T03:00:04.000Z",
        shiftId: "shift-gave-up",
        kind: "night.crew-ended",
        data: { pid: 3, exitCode: 1, signal: null, ranMs: 1000, known: true }
      },
      { ts: "2026-12-22T03:00:04.100Z", shiftId: "shift-gave-up", kind: "night.waiting", data: { waitMs: 100, quickFailures: 2, limit: 3 } },
      { ts: "2026-12-22T03:00:05.000Z", shiftId: "shift-gave-up", kind: "night.crew-started", data: { pid: 4, restart: 2 } },
      {
        ts: "2026-12-22T03:00:06.000Z",
        shiftId: "shift-gave-up",
        kind: "night.crew-ended",
        data: { pid: 4, exitCode: 1, signal: null, ranMs: 1000, known: true }
      },
      {
        ts: "2026-12-22T03:00:06.100Z",
        shiftId: "shift-gave-up",
        kind: "night.gave-up",
        data: { quickFailures: 3, last: "exit code 1" }
      }
    ]);

    const markdown = writeShiftReport(shiftDir);
    expect(markdown).toContain(
      ": the crew process ended with exit code 1 after 1 s. It was restarted automatically 1 s later."
    );
    expect(markdown).toContain(": the crew process ended with exit code 1 after 1 s. It was not started again.");
    expect(markdown).toContain(": gave up after 3 quick failures in a row. Last one: exit code 1.");
    expect(markdown).toContain("- Automatic restarts: 2");
  });

  it("leaves both reports unchanged when there is no night.jsonl", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-plain");
    writeMinimalShift(shiftDir);
    const markdown = writeShiftReport(shiftDir);
    const log = readFileSync(join(shiftDir, "LOG.md"), "utf8");
    expect(markdown).toContain("- What went wrong: nothing recorded");
    expect(markdown).not.toContain("Automatic restarts");
    expect(markdown).not.toContain("Started again by hand");
    expect(markdown).not.toContain("supervisor");
    expect(log).not.toContain("| shift | supervisor |");

    const emptyDir = join(root, "shift-empty-night");
    writeMinimalShift(emptyDir);
    writeNightEvents(emptyDir, []);
    const emptyMarkdown = writeShiftReport(emptyDir);
    const emptyLog = readFileSync(join(emptyDir, "LOG.md"), "utf8");
    expect(emptyMarkdown).toBe(markdown);
    expect(emptyLog).toBe(log);
  });
});
