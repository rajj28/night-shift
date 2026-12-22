import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildView, findNightDir, readHeadline, readNight } from "../src/desk-read.ts";
import type { LedgerEvent } from "../src/types.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-desk-"));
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

function writeRaw(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function writeLines(path: string, lines: unknown[]): void {
  const content = lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n");
  writeRaw(path, `${content}\n`);
}

function writeLedger(runDir: string, events: unknown[]): void {
  writeLines(join(runDir, "ledger.jsonl"), events);
}

function writeShift(shiftDir: string, lines: unknown[]): void {
  writeLines(join(shiftDir, "shift.jsonl"), lines);
}

function handoff(itemId: string, rule: string, file: string, messages: { line: number; message: string }[] = []): LedgerEvent {
  return event({
    agent: "dispatcher",
    kind: "handoff",
    itemId,
    attempt: 1,
    to: "investigator",
    data: { rule, file, messages }
  });
}

function snapshot(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else result[full] = `${statSync(full).mtimeMs}:${readFileSync(full, "utf8")}`;
    }
  };
  walk(dir);
  return result;
}

describe("readNight and buildView for a run", () => {
  it("reads a finished run with two merged jobs and one needs-you job after 3 attempts", () => {
    const runDir = join(tempDir(), "run-1");
    writeLedger(runDir, [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express", sonarBefore: 10, sonarBeforeAll: 12 } }),
      handoff("item-1", "javascript:S2259", "src/a.js", [{ line: 10, message: "first message" }]),
      event({ ts: "2026-01-01T22:01:00.000Z", itemId: "item-1", attempt: 1, step: "investigate" }),
      event({ ts: "2026-01-01T22:02:00.000Z", itemId: "item-1", attempt: 1, step: "investigate", kind: "step.finished", data: { ok: true, issueKeys: ["AX1"] } }),
      event({ ts: "2026-01-01T22:03:00.000Z", itemId: "item-1", attempt: 1, step: "code" }),
      event({ ts: "2026-01-01T22:04:00.000Z", itemId: "item-1", attempt: 1, step: "code", kind: "step.finished", data: { ok: true, usage: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 30 } } }),
      event({ ts: "2026-01-01T22:05:00.000Z", itemId: "item-1", attempt: 1, step: "test" }),
      event({ ts: "2026-01-01T22:06:00.000Z", itemId: "item-1", attempt: 1, step: "test", kind: "step.finished", data: { ok: true, proof: { failedOnOld: true, passedOnNew: true } } }),
      event({ ts: "2026-01-01T22:07:00.000Z", itemId: "item-1", attempt: 1, step: "pr" }),
      event({ ts: "2026-01-01T22:08:00.000Z", itemId: "item-1", attempt: 1, step: "pr", kind: "step.finished", data: { ok: true, prNumber: 1, prUrl: "https://github.com/rajj28/express/pull/1" } }),
      event({ ts: "2026-01-01T22:09:00.000Z", itemId: "item-1", attempt: 1, kind: "item.merged", data: { prNumber: 1, prUrl: "https://github.com/rajj28/express/pull/1", issueKeys: ["AX1"], messages: [{ line: 10, message: "first message" }] } }),
      handoff("item-2", "javascript:S3923", "src/b.js", [{ line: 20, message: "second message" }]),
      event({ ts: "2026-01-01T22:10:00.000Z", itemId: "item-2", attempt: 1, step: "test" }),
      event({ ts: "2026-01-01T22:11:00.000Z", itemId: "item-2", attempt: 1, step: "test", kind: "step.finished", data: { ok: true, proof: { noProof: "not testable" } } }),
      event({ ts: "2026-01-01T22:12:00.000Z", itemId: "item-2", attempt: 1, kind: "item.merged", data: { prNumber: 2, prUrl: "https://github.com/rajj28/express/pull/2" } }),
      handoff("item-3", "javascript:S5850", "src/c.js", [{ line: 5, message: "third message" }]),
      event({ ts: "2026-01-01T22:13:00.000Z", itemId: "item-3", attempt: 1, step: "guard" }),
      event({ ts: "2026-01-01T22:14:00.000Z", itemId: "item-3", attempt: 1, step: "guard", kind: "step.finished", data: { ok: false } }),
      event({ ts: "2026-01-01T22:15:00.000Z", itemId: "item-3", attempt: 2, step: "guard" }),
      event({ ts: "2026-01-01T22:16:00.000Z", itemId: "item-3", attempt: 2, step: "guard", kind: "step.finished", data: { ok: false } }),
      event({ ts: "2026-01-01T22:17:00.000Z", itemId: "item-3", attempt: 3, step: "guard" }),
      event({ ts: "2026-01-01T22:18:00.000Z", itemId: "item-3", attempt: 3, step: "guard", kind: "step.finished", data: { ok: false } }),
      event({ ts: "2026-01-01T22:19:00.000Z", itemId: "item-3", attempt: 3, kind: "item.needs-you", data: { reason: "still failing", messages: [{ line: 5, message: "third message" }] } }),
      event({ ts: "2026-01-02T02:00:00.000Z", agent: "dispatcher", kind: "crew.stopped", data: { reason: "all done", sonarAfter: 8, sonarAfterAll: 9, closedByMergedFixes: 2 } })
    ]);

    const raw = readNight(runDir);
    expect(raw).not.toBeNull();
    if (raw === null) return;
    expect(raw.kind).toBe("run");
    expect(raw.id).toBe("run-1");
    expect(raw.unreadable).toBe(0);
    expect(raw.runs).toHaveLength(1);

    const view = buildView(raw);
    expect(view).not.toBeNull();
    if (view === null) return;
    expect(view.kind).toBe("run");
    expect(view.startedAt).toBe("2026-01-01T22:00:00.000Z");
    expect(view.plannedEnd).toBeNull();
    expect(view.plannedRepos).toEqual(["express"]);
    expect(view.finishedAt).toBe("2026-01-02T02:00:00.000Z");
    expect(view.finishReason).toBe("all done");
    expect(view.lastEventAt).toBe("2026-01-02T02:00:00.000Z");
    expect(view.repeatedSteps).toBe(0);
    expect(view.unreadableLines).toBe(0);
    expect(view.restarts).toEqual([]);

    expect(view.repos).toHaveLength(1);
    const repo = view.repos[0];
    expect(repo).toMatchObject({
      runId: "run-1",
      name: "express",
      owner: null,
      startedAt: "2026-01-01T22:00:00.000Z",
      error: null,
      sonarBefore: 12,
      sonarAfter: 9,
      closedByMerges: 2,
      sonarHost: null,
      sonarProject: null,
      coderModel: null,
      held: []
    });

    expect(view.jobs.map((job) => job.itemId)).toEqual(["item-1", "item-2", "item-3"]);
    const first = view.jobs[0];
    expect(first).toMatchObject({
      key: "run-1/item-1",
      runId: "run-1",
      itemId: "item-1",
      repo: "express",
      rule: "javascript:S2259",
      file: "src/a.js",
      line: 10,
      says: "first message",
      findings: 1,
      issueKey: "AX1",
      status: "merged",
      endedAt: "2026-01-01T22:09:00.000Z",
      attempts: 1,
      pr: { number: 1, url: "https://github.com/rajj28/express/pull/1" },
      proof: "proven",
      reason: null,
      failedStep: null
    });
    expect(first?.steps.map((step) => step.step)).toEqual(["investigate", "code", "test", "pr"]);
    expect(first?.steps[1]?.usage).toEqual({ inputTokens: 100, cachedInputTokens: 20, outputTokens: 30 });
    expect(first?.steps[0]?.ok).toBe(true);

    const second = view.jobs[1];
    expect(second).toMatchObject({
      itemId: "item-2",
      rule: "javascript:S3923",
      file: "src/b.js",
      line: 20,
      says: "second message",
      findings: 1,
      status: "merged",
      proof: "none",
      pr: { number: 2, url: "https://github.com/rajj28/express/pull/2" }
    });

    const third = view.jobs[2];
    expect(third).toMatchObject({
      itemId: "item-3",
      rule: "javascript:S5850",
      file: "src/c.js",
      line: 5,
      says: "third message",
      findings: 1,
      status: "needs-you",
      endedAt: "2026-01-01T22:19:00.000Z",
      attempts: 3,
      pr: null,
      proof: null,
      reason: "still failing",
      failedStep: "guard"
    });
    expect(third?.steps).toHaveLength(3);
    expect(third?.steps.map((step) => step.attempt)).toEqual([1, 2, 3]);
  });

  it("reads a run that is still going", () => {
    const runDir = join(tempDir(), "run-1");
    writeLedger(runDir, [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js", [{ line: 10, message: "first" }]),
      event({ ts: "2026-01-01T22:01:00.000Z", itemId: "item-1", attempt: 1, step: "code" })
    ]);
    const raw = readNight(runDir);
    expect(raw).not.toBeNull();
    if (raw === null) return;
    const view = buildView(raw);
    expect(view).not.toBeNull();
    if (view === null) return;
    expect(view.finishedAt).toBeNull();
    expect(view.finishReason).toBeNull();
    expect(view.lastEventAt).toBe("2026-01-01T22:01:00.000Z");
    expect(view.repeatedSteps).toBeNull();
    expect(view.jobs).toHaveLength(1);
    expect(view.jobs[0]?.status).toBe("working");
    expect(view.jobs[0]?.endedAt).toBeNull();
    expect(view.jobs[0]?.steps).toHaveLength(1);
    expect(view.jobs[0]?.steps[0]).toMatchObject({
      step: "code",
      agent: "gatekeeper",
      attempt: 1,
      startedAt: "2026-01-01T22:01:00.000Z",
      endedAt: null,
      ok: null,
      interrupted: false,
      usage: null
    });
  });

  it("ignores a torn last line and counts a broken line in the middle", () => {
    const runDir = join(tempDir(), "run-1");
    const started = event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } });
    const finished = event({ ts: "2026-01-01T22:01:00.000Z", itemId: "item-1", attempt: 1, step: "code", kind: "step.finished", data: { ok: true } });
    const content = `${JSON.stringify(started)}\nnot json at all\n${JSON.stringify(finished)}\n{"ts":"2026-01-01T22:02:00.000Z","kind":"step.st`;
    writeRaw(join(runDir, "ledger.jsonl"), content);

    const raw = readNight(runDir);
    expect(raw).not.toBeNull();
    if (raw === null) return;
    expect(raw.runs[0]?.events).toHaveLength(2);
    expect(raw.unreadable).toBe(1);
    const view = buildView(raw);
    expect(view).not.toBeNull();
    if (view === null) return;
    expect(view.unreadableLines).toBe(1);
    expect(view.repeatedSteps).toBeNull();
  });

  it("uses a torn last line when it parses and counts a broken final line that ends in a newline", () => {
    const runDir = join(tempDir(), "run-1");
    const started = event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } });
    const last = event({ ts: "2026-01-01T22:01:00.000Z", itemId: "item-1", attempt: 1, step: "code", kind: "step.finished", data: { ok: true } });
    writeRaw(join(runDir, "ledger.jsonl"), `${JSON.stringify(started)}\n${JSON.stringify(last)}`);
    const raw = readNight(runDir);
    expect(raw?.runs[0]?.events).toHaveLength(2);
    expect(raw?.unreadable).toBe(0);

    const otherDir = join(tempDir(), "run-2");
    writeRaw(join(otherDir, "ledger.jsonl"), `${JSON.stringify(started)}\nnot json\n`);
    const other = readNight(otherDir);
    expect(other?.runs[0]?.events).toHaveLength(1);
    expect(other?.unreadable).toBe(1);
  });

  it("keeps an unknown kind without disturbing the view", () => {
    const runDir = join(tempDir(), "run-1");
    writeLedger(runDir, [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      event({ ts: "2026-01-01T22:01:00.000Z", itemId: "item-1", attempt: 1, kind: "mystery.kind" as LedgerEvent["kind"], data: { anything: true } }),
      event({ ts: "2026-01-01T22:02:00.000Z", itemId: "item-1", attempt: 1, step: "code", kind: "step.finished", data: { ok: true } }),
      event({ ts: "2026-01-01T22:03:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ]);
    const raw = readNight(runDir);
    expect(raw?.runs[0]?.events).toHaveLength(4);
    const view = buildView(raw!);
    expect(view?.lastEventAt).toBe("2026-01-01T22:03:00.000Z");
    expect(view?.repeatedSteps).toBe(0);
    expect(view?.jobs).toHaveLength(1);
  });

  it("closes an open step as interrupted on a crash and resume", () => {
    const runDir = join(tempDir(), "run-1");
    writeLedger(runDir, [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({ ts: "2026-01-01T22:02:00.000Z", itemId: "item-1", attempt: 1, step: "code" }),
      event({ ts: "2026-01-01T22:03:00.000Z", agent: "dispatcher", kind: "scan.started" }),
      event({ ts: "2026-01-01T22:04:00.000Z", agent: "dispatcher", kind: "service.waiting", data: { service: "sonar" } }),
      event({ ts: "2026-01-01T22:05:00.000Z", agent: "dispatcher", kind: "crew.resumed" }),
      event({ ts: "2026-01-01T22:06:00.000Z", itemId: "item-1", attempt: 1, step: "code", kind: "step.finished", data: { ok: true } }),
      event({ ts: "2026-01-01T22:07:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ]);
    const raw = readNight(runDir);
    expect(raw).not.toBeNull();
    if (raw === null) return;
    const view = buildView(raw);
    expect(view).not.toBeNull();
    if (view === null) return;
    expect(view.restarts).toEqual([
      {
        key: "2026-01-01T22:05:00.000Z",
        stoppedAt: "2026-01-01T22:02:00.000Z",
        backAt: "2026-01-01T22:05:00.000Z",
        stepsAfter: 1
      }
    ]);
    expect(view.repeatedSteps).toBe(0);
    const steps = view.jobs[0]?.steps ?? [];
    expect(steps).toHaveLength(2);
    expect(steps[0]).toMatchObject({
      step: "code",
      startedAt: "2026-01-01T22:02:00.000Z",
      endedAt: "2026-01-01T22:02:00.000Z",
      ok: null,
      interrupted: true
    });
    expect(steps[1]).toMatchObject({
      step: "code",
      startedAt: "2026-01-01T22:06:00.000Z",
      endedAt: "2026-01-01T22:06:00.000Z",
      ok: true,
      interrupted: false
    });
  });

  it("does not count a resume after crew.stopped as a restart", () => {
    const runDir = join(tempDir(), "run-1");
    writeLedger(runDir, [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      event({ ts: "2026-01-01T22:01:00.000Z", agent: "dispatcher", kind: "crew.stopped" }),
      event({ ts: "2026-01-01T22:02:00.000Z", agent: "dispatcher", kind: "crew.resumed" }),
      event({ ts: "2026-01-01T22:03:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ]);
    const raw = readNight(runDir);
    expect(raw).not.toBeNull();
    if (raw === null) return;
    const view = buildView(raw);
    expect(view?.restarts).toEqual([]);
    expect(view?.finishedAt).toBe("2026-01-01T22:03:00.000Z");
  });

  it("counts a step that finished twice and a second merge of the same item", () => {
    const runDir = join(tempDir(), "run-1");
    writeLedger(runDir, [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({ ts: "2026-01-01T22:01:00.000Z", itemId: "item-1", attempt: 1, step: "code" }),
      event({ ts: "2026-01-01T22:02:00.000Z", itemId: "item-1", attempt: 1, step: "code", kind: "step.finished", data: { ok: true } }),
      event({ ts: "2026-01-01T22:03:00.000Z", itemId: "item-1", attempt: 1, step: "code", kind: "step.finished", data: { ok: true } }),
      event({ ts: "2026-01-01T22:04:00.000Z", itemId: "item-1", attempt: 1, kind: "item.merged", data: { prNumber: 1, prUrl: "https://example.com/1" } }),
      event({ ts: "2026-01-01T22:05:00.000Z", itemId: "item-1", attempt: 1, kind: "item.merged", data: { prNumber: 1, prUrl: "https://example.com/1" } }),
      event({ ts: "2026-01-01T22:06:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ]);
    const raw = readNight(runDir);
    expect(raw).not.toBeNull();
    if (raw === null) return;
    const view = buildView(raw);
    expect(view?.repeatedSteps).toBe(2);
    expect(view?.jobs[0]?.steps).toHaveLength(2);
  });

  it("falls back to lesson, guard files and the item id", () => {
    const runDir = join(tempDir(), "run-1");
    writeLedger(runDir, [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      event({ ts: "2026-01-01T22:01:00.000Z", itemId: "item-1", attempt: 1, step: "guard", kind: "step.finished", data: { ok: true, files: ["src/guard.js"] } }),
      event({ ts: "2026-01-01T22:02:00.000Z", itemId: "item-1", attempt: 1, kind: "lesson.saved", data: { rule: "javascript:S1", file: "src/lesson.js" } }),
      event({ ts: "2026-01-01T22:03:00.000Z", itemId: "item-1", attempt: 1, kind: "item.needs-you", data: { reason: "no", messages: [{ line: 0, message: "msg" }] } }),
      event({ ts: "2026-01-01T22:04:00.000Z", itemId: "item-2", attempt: 1, step: "guard", kind: "step.finished", data: { ok: true, files: ["src/g.js"] } }),
      event({ ts: "2026-01-01T22:05:00.000Z", itemId: "item-3", attempt: 1, kind: "item.needs-you", data: { reason: "x" } })
    ]);
    const raw = readNight(runDir);
    expect(raw).not.toBeNull();
    if (raw === null) return;
    const view = buildView(raw);
    expect(view?.jobs[0]).toMatchObject({ rule: "javascript:S1", file: "src/lesson.js", line: null, says: "msg", findings: 1 });
    expect(view?.jobs[1]).toMatchObject({ rule: "", file: "src/g.js" });
    expect(view?.jobs[2]).toMatchObject({ rule: "", file: "item-3", line: null, says: null, findings: 0 });
  });

  it("returns null when there is no log or no readable line", () => {
    const empty = tempDir();
    expect(readNight(empty)).toBeNull();
    const broken = tempDir();
    writeRaw(join(broken, "ledger.jsonl"), "not json\n");
    expect(readNight(broken)).toBeNull();
  });
});

describe("buildView for a shift", () => {
  it("reads two targets, one failed and then retried", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-1");
    const expressDir = join(root, "shift-1-express");
    const knexDir = join(root, "shift-1-knex");
    writeLedger(expressDir, [
      event({ ts: "2026-01-01T22:01:00.000Z", runId: "shift-1-express", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({ ts: "2026-01-01T22:02:00.000Z", runId: "shift-1-express", itemId: "item-1", attempt: 1, kind: "item.merged", data: { prNumber: 1, prUrl: "https://example.com/1" } }),
      event({ ts: "2026-01-01T22:03:00.000Z", runId: "shift-1-express", agent: "dispatcher", kind: "crew.stopped" })
    ]);
    writeLedger(knexDir, [
      event({ ts: "2026-01-01T22:31:00.000Z", runId: "shift-1-knex", agent: "dispatcher", kind: "crew.started", data: { repo: "knex" } }),
      handoff("item-2", "javascript:S930", "lib/a.js"),
      event({ ts: "2026-01-01T22:32:00.000Z", runId: "shift-1-knex", itemId: "item-2", attempt: 1, kind: "item.merged", data: { prNumber: 2, prUrl: "https://example.com/2" } }),
      event({ ts: "2026-01-01T22:33:00.000Z", runId: "shift-1-knex", agent: "dispatcher", kind: "crew.stopped" })
    ]);
    writeShift(shiftDir, [
      {
        ts: "2026-01-01T22:00:00.000Z",
        kind: "shift.started",
        shiftId: "shift-1",
        data: {
          nightEnd: "2026-01-02T06:00:00.000Z",
          targets: [
            { repo: "rajj28/express", runId: "shift-1-express", runDir: expressDir, configPath: null },
            { repo: "knex", runId: "shift-1-knex", runDir: join(root, "missing-dir"), configPath: null }
          ]
        }
      },
      { ts: "2026-01-01T22:01:00.000Z", kind: "target.started", shiftId: "shift-1", target: "express", runId: "shift-1-express", data: { repo: "express", runId: "shift-1-express", runDir: expressDir } },
      { ts: "2026-01-01T22:30:00.000Z", kind: "target.failed", shiftId: "shift-1", target: "express", runId: "shift-1-express", data: { error: "boom" } },
      { ts: "2026-01-01T22:31:00.000Z", kind: "target.started", shiftId: "shift-1", target: "knex", runId: "shift-1-knex", data: { repo: "knex", runId: "shift-1-knex", runDir: join(root, "missing-dir") } },
      { ts: "2026-01-01T23:00:00.000Z", kind: "target.finished", shiftId: "shift-1", target: "knex", runId: "shift-1-knex", data: {} },
      { ts: "2026-01-01T23:01:00.000Z", kind: "target.retry.started", shiftId: "shift-1", target: "express", runId: "shift-1-express", data: {} },
      { ts: "2026-01-01T23:30:00.000Z", kind: "target.retry.finished", shiftId: "shift-1", target: "express", runId: "shift-1-express", data: { status: "finished" } },
      { ts: "2026-01-01T23:31:00.000Z", kind: "shift.finished", shiftId: "shift-1", data: { reason: "all targets finished" } }
    ]);

    const raw = readNight(shiftDir);
    expect(raw).not.toBeNull();
    if (raw === null) return;
    expect(raw.kind).toBe("shift");
    expect(raw.id).toBe("shift-1");
    expect(raw.runs.map((run) => run.runId)).toEqual(["shift-1-express", "shift-1-knex"]);
    expect(raw.runs[1]?.runDir).toBe(join(root, "shift-1-knex"));

    const view = buildView(raw);
    expect(view).not.toBeNull();
    if (view === null) return;
    expect(view.kind).toBe("shift");
    expect(view.startedAt).toBe("2026-01-01T22:00:00.000Z");
    expect(view.plannedEnd).toBe("2026-01-02T06:00:00.000Z");
    expect(view.plannedRepos).toEqual(["express", "knex"]);
    expect(view.finishedAt).toBe("2026-01-01T23:31:00.000Z");
    expect(view.finishReason).toBe("all targets finished");
    expect(view.lastEventAt).toBe("2026-01-01T23:31:00.000Z");
    expect(view.repos.map((repo) => repo.name)).toEqual(["express", "knex"]);
    expect(view.repos[0]?.error).toBeNull();
    expect(view.repos[1]?.error).toBeNull();
    expect(view.jobs.map((job) => job.key)).toEqual(["shift-1-express/item-1", "shift-1-knex/item-2"]);
    expect(view.restarts).toEqual([]);
    expect(view.repeatedSteps).toBeNull();
  });

  it("keeps an error from a failed retry and clears it on a later target.finished", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-1");
    const runDir = join(root, "shift-1-express");
    writeLedger(runDir, [
      event({ ts: "2026-01-01T22:01:00.000Z", runId: "shift-1-express", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      event({ ts: "2026-01-01T22:02:00.000Z", runId: "shift-1-express", agent: "dispatcher", kind: "crew.stopped" })
    ]);
    writeShift(shiftDir, [
      { ts: "2026-01-01T22:00:00.000Z", kind: "shift.started", shiftId: "shift-1", data: { targets: [{ repo: "express", runId: "shift-1-express", runDir }] } },
      { ts: "2026-01-01T22:01:00.000Z", kind: "target.started", shiftId: "shift-1", target: "express", runId: "shift-1-express", data: { repo: "express", runId: "shift-1-express", runDir } },
      { ts: "2026-01-01T22:30:00.000Z", kind: "target.failed", shiftId: "shift-1", target: "express", runId: "shift-1-express", data: { error: "first" } },
      { ts: "2026-01-01T22:31:00.000Z", kind: "target.retry.finished", shiftId: "shift-1", target: "express", runId: "shift-1-express", data: { status: "failed", error: "second" } },
      { ts: "2026-01-01T22:32:00.000Z", kind: "target.finished", shiftId: "shift-1", target: "express", runId: "shift-1-express", data: {} },
      { ts: "2026-01-01T22:33:00.000Z", kind: "shift.finished", shiftId: "shift-1", data: { reason: "done" } }
    ]);
    const raw = readNight(shiftDir);
    expect(raw).not.toBeNull();
    if (raw === null) return;
    expect(buildView(raw)?.repos[0]?.error).toBeNull();

    const rawUntil = readNight(shiftDir);
    expect(rawUntil).not.toBeNull();
    if (rawUntil === null) return;
    expect(buildView(rawUntil, "2026-01-01T22:31:30.000Z")?.repos[0]?.error).toBe("second");
  });

  it("counts one restart when a shift restart and a run restart describe the same crash", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-1");
    const runDir = join(root, "shift-1-express");
    writeLedger(runDir, [
      event({ ts: "2026-01-01T22:01:00.000Z", runId: "shift-1-express", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({ ts: "2026-01-01T22:03:00.000Z", runId: "shift-1-express", itemId: "item-1", attempt: 1, step: "code" }),
      event({ ts: "2026-01-01T22:31:00.000Z", runId: "shift-1-express", agent: "dispatcher", kind: "crew.resumed" }),
      event({ ts: "2026-01-01T22:32:00.000Z", runId: "shift-1-express", itemId: "item-1", attempt: 1, step: "code", kind: "step.finished", data: { ok: true } }),
      event({ ts: "2026-01-01T23:00:00.000Z", runId: "shift-1-express", agent: "dispatcher", kind: "crew.stopped" })
    ]);
    writeShift(shiftDir, [
      { ts: "2026-01-01T22:00:00.000Z", kind: "shift.started", shiftId: "shift-1", data: { targets: [{ repo: "express", runId: "shift-1-express", runDir }] } },
      { ts: "2026-01-01T22:01:00.000Z", kind: "target.started", shiftId: "shift-1", target: "express", runId: "shift-1-express", data: { repo: "express", runId: "shift-1-express", runDir } },
      { ts: "2026-01-01T22:30:00.000Z", kind: "shift.resumed", shiftId: "shift-1" },
      { ts: "2026-01-01T23:00:00.000Z", kind: "target.finished", shiftId: "shift-1", target: "express", runId: "shift-1-express", data: {} },
      { ts: "2026-01-01T23:01:00.000Z", kind: "shift.finished", shiftId: "shift-1", data: { reason: "done" } }
    ]);
    const raw = readNight(shiftDir);
    expect(raw).not.toBeNull();
    if (raw === null) return;
    const view = buildView(raw);
    expect(view?.restarts).toEqual([
      {
        key: "2026-01-01T22:30:00.000Z",
        stoppedAt: "2026-01-01T22:03:00.000Z",
        backAt: "2026-01-01T22:30:00.000Z",
        stepsAfter: 1
      }
    ]);
    expect(view?.jobs[0]?.steps[0]).toMatchObject({ interrupted: true, endedAt: "2026-01-01T22:03:00.000Z" });
  });

  it("keeps a run restart that has no shift restart", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-1");
    const runDir = join(root, "shift-1-express");
    writeLedger(runDir, [
      event({ ts: "2026-01-01T22:01:00.000Z", runId: "shift-1-express", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      event({ ts: "2026-01-01T22:03:00.000Z", runId: "shift-1-express", itemId: "item-1", attempt: 1, step: "code" }),
      event({ ts: "2026-01-01T22:31:00.000Z", runId: "shift-1-express", agent: "dispatcher", kind: "crew.resumed" }),
      event({ ts: "2026-01-01T22:32:00.000Z", runId: "shift-1-express", itemId: "item-1", attempt: 1, step: "code", kind: "step.finished", data: { ok: true } }),
      event({ ts: "2026-01-01T23:00:00.000Z", runId: "shift-1-express", agent: "dispatcher", kind: "crew.stopped" })
    ]);
    writeShift(shiftDir, [
      { ts: "2026-01-01T22:00:00.000Z", kind: "shift.started", shiftId: "shift-1", data: { targets: [{ repo: "express", runId: "shift-1-express", runDir }] } },
      { ts: "2026-01-01T22:01:00.000Z", kind: "target.started", shiftId: "shift-1", target: "express", runId: "shift-1-express", data: { repo: "express", runId: "shift-1-express", runDir } },
      { ts: "2026-01-01T23:00:00.000Z", kind: "target.finished", shiftId: "shift-1", target: "express", runId: "shift-1-express", data: {} },
      { ts: "2026-01-01T23:01:00.000Z", kind: "shift.finished", shiftId: "shift-1", data: { reason: "done" } }
    ]);
    const raw = readNight(shiftDir);
    expect(raw).not.toBeNull();
    if (raw === null) return;
    const view = buildView(raw);
    expect(view?.restarts).toEqual([
      {
        key: "2026-01-01T22:31:00.000Z",
        stoppedAt: "2026-01-01T22:03:00.000Z",
        backAt: "2026-01-01T22:31:00.000Z",
        stepsAfter: 1
      }
    ]);
  });

  it("does not count a shift.resumed that directly follows shift.finished", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-1");
    writeShift(shiftDir, [
      { ts: "2026-01-01T22:00:00.000Z", kind: "shift.started", shiftId: "shift-1", data: { targets: [] } },
      { ts: "2026-01-01T22:10:00.000Z", kind: "shift.finished", shiftId: "shift-1", data: { reason: "done" } },
      { ts: "2026-01-01T22:20:00.000Z", kind: "shift.resumed", shiftId: "shift-1" },
      { ts: "2026-01-01T22:30:00.000Z", kind: "shift.finished", shiftId: "shift-1", data: { reason: "done again" } }
    ]);
    const raw = readNight(shiftDir);
    expect(raw).not.toBeNull();
    if (raw === null) return;
    expect(buildView(raw)?.restarts).toEqual([]);
  });

  it("uses only lines up to until", () => {
    const root = tempDir();
    const shiftDir = join(root, "shift-1");
    const runDir = join(root, "shift-1-express");
    writeLedger(runDir, [
      event({ ts: "2026-01-01T22:02:00.000Z", runId: "shift-1-express", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({ ts: "2026-01-01T22:10:00.000Z", runId: "shift-1-express", itemId: "item-1", attempt: 1, step: "code" }),
      event({ ts: "2026-01-01T22:20:00.000Z", runId: "shift-1-express", itemId: "item-1", attempt: 1, step: "code", kind: "step.finished", data: { ok: true } }),
      event({ ts: "2026-01-01T23:00:00.000Z", runId: "shift-1-express", agent: "dispatcher", kind: "crew.stopped" })
    ]);
    writeShift(shiftDir, [
      { ts: "2026-01-01T22:00:00.000Z", kind: "shift.started", shiftId: "shift-1", data: { targets: [{ repo: "express", runId: "shift-1-express", runDir }] } },
      { ts: "2026-01-01T22:01:00.000Z", kind: "target.started", shiftId: "shift-1", target: "express", runId: "shift-1-express", data: { repo: "express", runId: "shift-1-express", runDir } },
      { ts: "2026-01-01T23:01:00.000Z", kind: "shift.finished", shiftId: "shift-1", data: { reason: "done" } }
    ]);
    const raw = readNight(shiftDir);
    expect(raw).not.toBeNull();
    if (raw === null) return;
    const view = buildView(raw, "2026-01-01T22:05:00.000Z");
    expect(view).not.toBeNull();
    if (view === null) return;
    expect(view.finishedAt).toBeNull();
    expect(view.lastEventAt).toBe("2026-01-01T22:02:00.000Z");
    expect(view.jobs).toHaveLength(1);
    expect(view.jobs[0]?.steps).toHaveLength(0);
    expect(buildView(raw, "2026-01-01T21:00:00.000Z")).toBeNull();
  });
});

describe("config reading", () => {
  function configFile(dir: string, repo: string): string {
    const path = join(dir, "config.json");
    writeRaw(
      path,
      JSON.stringify({
        target: { owner: "rajj28", repo, branch: "master" },
        sonar: { hostUrl: "https://sonarcloud.io", projectKey: `rajj28_${repo}` },
        rules: {
          held: [
            { rule: "javascript:S8786", file: "lib/a.js", reason: "held for review" },
            { rule: "javascript:S930", file: "lib/b.js" }
          ]
        },
        tirion: {
          modelProfile: "sarvam",
          profiles: { sarvam: { provider: "sarvam", model: "deepseekv4.1-flash-1214" } }
        }
      })
    );
    return path;
  }

  it("reads the matching config and ignores a config for another repo", () => {
    const root = tempDir();
    const runDir = join(root, "run-1");
    writeLedger(runDir, [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      event({ ts: "2026-01-01T22:01:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ]);
    const matching = configFile(root, "express");
    const raw = readNight(runDir, { configPath: matching });
    expect(raw).not.toBeNull();
    if (raw === null) return;
    const view = buildView(raw);
    expect(view?.repos[0]).toMatchObject({
      owner: "rajj28",
      sonarHost: "https://sonarcloud.io",
      sonarProject: "rajj28_express",
      coderModel: "deepseekv4.1-flash-1214",
      held: [
        { rule: "javascript:S8786", file: "lib/a.js", reason: "held for review" },
        { rule: "javascript:S930", file: "lib/b.js", reason: "" }
      ]
    });

    const other = configFile(root, "moment");
    const otherRaw = readNight(runDir, { configPath: other });
    expect(otherRaw).not.toBeNull();
    if (otherRaw === null) return;
    const otherView = buildView(otherRaw);
    expect(otherView?.repos[0]).toMatchObject({
      owner: null,
      sonarHost: null,
      sonarProject: null,
      coderModel: null,
      held: []
    });
  });

  it("ignores a broken config file without throwing", () => {
    const root = tempDir();
    const runDir = join(root, "run-1");
    writeLedger(runDir, [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      event({ ts: "2026-01-01T22:01:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ]);
    const broken = join(root, "broken.json");
    writeRaw(broken, "{ not json");
    const raw = readNight(runDir, { configPath: broken });
    expect(raw).not.toBeNull();
    if (raw === null) return;
    expect(buildView(raw)?.repos[0]?.owner).toBeNull();
  });
});

describe("findNightDir", () => {
  it("handles every target form", () => {
    const root = tempDir();
    const cwd = root;
    const runsDir = join(root, "runs");
    mkdirSync(runsDir, { recursive: true });

    const shiftDir = join(runsDir, "shift-1");
    writeShift(shiftDir, [{ ts: "2026-01-01T22:00:00.000Z", kind: "shift.started", shiftId: "shift-1" }]);
    expect(findNightDir(join(shiftDir, "shift.jsonl"), { cwd, runsDir })).toBe(shiftDir);
    expect(findNightDir(join(shiftDir, "ledger.jsonl"), { cwd, runsDir })).toBe(shiftDir);
    expect(findNightDir(shiftDir, { cwd, runsDir })).toBe(shiftDir);

    const runDir = join(runsDir, "run-1");
    writeLedger(runDir, [event({ agent: "dispatcher", kind: "crew.started" })]);
    expect(findNightDir(runDir, { cwd, runsDir })).toBe(runDir);

    const stateDir = join(root, "state");
    writeRaw(join(stateDir, "current-shift.json"), JSON.stringify({ shiftId: "shift-1" }));
    expect(findNightDir(stateDir, { cwd, runsDir })).toBe(join(stateDir, "shift-1"));

    const crewState = join(root, "crew-state");
    writeRaw(join(crewState, "current-run.json"), JSON.stringify({ runId: "run-1" }));
    expect(findNightDir(crewState, { cwd, runsDir })).toBe(join(runsDir, "run-1"));

    expect(findNightDir("some/path", { cwd, runsDir })).toBe(resolve(cwd, "some/path"));
    expect(findNightDir("run-9", { cwd, runsDir })).toBe(join(runsDir, "run-9"));

    writeRaw(join(runsDir, "current-shift.json"), JSON.stringify({ shiftId: "shift-1" }));
    expect(findNightDir(undefined, { cwd, runsDir })).toBe(join(runsDir, "shift-1"));
    expect(findNightDir("", { cwd, runsDir })).toBe(join(runsDir, "shift-1"));

    const noPointer = join(root, "no-pointer");
    mkdirSync(noPointer, { recursive: true });
    expect(findNightDir(undefined, { cwd, runsDir: noPointer })).toBeNull();

    const brokenPointer = join(root, "broken-pointer");
    writeRaw(join(brokenPointer, "current-shift.json"), "{ broken");
    expect(findNightDir(undefined, { cwd, runsDir: brokenPointer })).toBeNull();
    expect(findNightDir(brokenPointer, { cwd, runsDir })).toBe(brokenPointer);
  });

  it("resolves runsDir against cwd", () => {
    const root = tempDir();
    const runsDir = join(root, "runs");
    writeRaw(join(runsDir, "current-shift.json"), JSON.stringify({ shiftId: "shift-7" }));
    expect(findNightDir(undefined, { cwd: root, runsDir: "runs" })).toBe(join(runsDir, "shift-7"));
    expect(findNightDir("run-3", { cwd: root, runsDir: "runs" })).toBe(join(runsDir, "run-3"));
  });
});

describe("readHeadline", () => {
  it("returns the first paragraph with links and backticks cleaned", () => {
    const dir = tempDir();
    writeRaw(
      join(dir, "MORNING.md"),
      "# Morning report — run-1\n\nThe crew fixed [two bugs](https://example.com/pr/1) in `src/a.js`\nand merged them.\n\n## Merged\n\n- one\n"
    );
    const finishedAt = new Date().toISOString();
    expect(readHeadline(dir, finishedAt)).toBe("The crew fixed two bugs in src/a.js and merged them.");
  });

  it("keeps an ordinary Markdown link label", () => {
    const dir = tempDir();
    writeRaw(join(dir, "MORNING.md"), "# Morning report — run-1\n\nSee [the fix](https://example.com/pr/2) now.\n");
    expect(readHeadline(dir, new Date().toISOString())).toBe("See the fix now.");
  });

  it("cleans a long run of open brackets in linear time", () => {
    const dir = tempDir();
    const hostile = "[".repeat(200_000);
    writeRaw(join(dir, "MORNING.md"), `# Morning report — run-1\n\n${hostile}\n`);
    const started = performance.now();
    const result = readHeadline(dir, new Date().toISOString());
    const elapsed = performance.now() - started;
    expect(result).toBe(hostile);
    expect(elapsed).toBeLessThan(1000);
  });

  it("cleans a long run of empty link starts in linear time", () => {
    const dir = tempDir();
    const hostile = "[](".repeat(66_666) + "[]";
    writeRaw(join(dir, "MORNING.md"), `# Morning report — run-1\n\n${hostile}\n`);
    const started = performance.now();
    const result = readHeadline(dir, new Date().toISOString());
    const elapsed = performance.now() - started;
    expect(result).toBe(hostile);
    expect(elapsed).toBeLessThan(1000);
  });

  it("returns null for an old file, a missing file and a file with no paragraph", () => {
    const dir = tempDir();
    const path = join(dir, "MORNING.md");
    writeRaw(path, "# Morning report — run-1\n\nA paragraph.\n");
    const finishedAt = new Date();
    const old = new Date(finishedAt.getTime() - 10_000);
    utimesSync(path, old, old);
    expect(readHeadline(dir, finishedAt.toISOString())).toBeNull();

    const missing = tempDir();
    expect(readHeadline(missing, finishedAt.toISOString())).toBeNull();

    const empty = tempDir();
    writeRaw(join(empty, "MORNING.md"), "# Morning report — run-1\n\n");
    expect(readHeadline(empty, finishedAt.toISOString())).toBeNull();
  });
});

describe("reading never writes", () => {
  it("leaves the folder unchanged", () => {
    const root = tempDir();
    const runDir = join(root, "run-1");
    writeLedger(runDir, [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({ ts: "2026-01-01T22:01:00.000Z", itemId: "item-1", attempt: 1, step: "code" }),
      event({ ts: "2026-01-01T22:02:00.000Z", itemId: "item-1", attempt: 1, step: "code", kind: "step.finished", data: { ok: true } }),
      event({ ts: "2026-01-01T22:03:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ]);
    const before = snapshot(root);
    const raw = readNight(runDir);
    buildView(raw!);
    readHeadline(runDir, "2026-01-01T22:03:00.000Z");
    findNightDir(runDir, { cwd: root, runsDir: join(root, "runs") });
    expect(snapshot(root)).toEqual(before);
  });
});
