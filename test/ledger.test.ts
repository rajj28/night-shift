import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openLedger } from "../src/ledger.ts";
import type { LedgerEvent } from "../src/types.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-ledger-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function event(overrides: Partial<LedgerEvent> = {}): LedgerEvent {
  return {
    ts: "2026-01-01T00:00:00.000Z",
    runId: "run-1",
    agent: "gatekeeper",
    kind: "step.started",
    ...overrides
  };
}

describe("openLedger", () => {
  it("writes JSONL events and one readable line per event", () => {
    const runDir = tempDir();
    const ledger = openLedger(runDir);
    ledger.append(event({ itemId: "item-1", attempt: 1, step: "code" }));
    ledger.append(event({ kind: "handoff", itemId: "item-1", to: "gatekeeper", data: { ok: true } }));

    const lines = readFileSync(join(runDir, "ledger.jsonl"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ itemId: "item-1", step: "code" });

    const log = readFileSync(join(runDir, "night.log"), "utf8").trim().split("\n");
    expect(log).toHaveLength(2);
    expect(log[0]).toContain("gatekeeper step.started item=item-1 attempt=1 step=code");
    expect(log[1]).toContain("handoff item=item-1 to=gatekeeper");
  });

  it("reads events back in order and persists across reopen", () => {
    const runDir = tempDir();
    const first = openLedger(runDir);
    first.append(event({ itemId: "item-1", step: "investigate" }));
    first.append(event({ kind: "step.finished", itemId: "item-1", attempt: 1, step: "investigate" }));

    const reopened = openLedger(runDir);
    expect(reopened.read()).toHaveLength(2);
    expect(reopened.read()[1]).toMatchObject({ kind: "step.finished", step: "investigate" });
  });

  it("matches step.finished by item, attempt and step", () => {
    const runDir = tempDir();
    const ledger = openLedger(runDir);
    ledger.append(event({ kind: "step.finished", itemId: "item-1", attempt: 1, step: "guard" }));
    ledger.append(event({ kind: "step.started", itemId: "item-1", attempt: 2, step: "code" }));

    expect(ledger.hasFinished("item-1", 1, "guard")).toBe(true);
    expect(ledger.hasFinished("item-1", 2, "guard")).toBe(false);
    expect(ledger.hasFinished("item-1", 1, "code")).toBe(false);
    expect(ledger.hasFinished("item-2", 1, "guard")).toBe(false);
  });

  it("ignores a partial final line left by a crash", () => {
    const runDir = tempDir();
    const ledger = openLedger(runDir);
    ledger.append(event({ itemId: "item-1", step: "code" }));
    appendFileSync(join(runDir, "ledger.jsonl"), '{"ts":"2026-01-01T00:00:01.000Z","runId":"run-1"');

    const reopened = openLedger(runDir);
    expect(reopened.read()).toHaveLength(1);
  });
});
