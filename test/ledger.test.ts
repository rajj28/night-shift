import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

  it("repairs a torn ledger line on append and reads all complete events plus the new one, twice in a row", () => {
    const runDir = tempDir();
    const ledger = openLedger(runDir);
    ledger.append(event({ itemId: "item-1", step: "code" }));
    appendFileSync(join(runDir, "ledger.jsonl"), '{"ts":"2026-01-01T00:00:01.000Z","runId":"run-1"');

    const reopened = openLedger(runDir);
    expect(reopened.read()).toHaveLength(1);
    reopened.append(event({ itemId: "item-2", step: "test" }));

    const after = openLedger(runDir);
    expect(after.read()).toHaveLength(2);
    expect(after.read()[1]).toMatchObject({ itemId: "item-2", step: "test" });
    after.append(event({ itemId: "item-3", step: "guard" }));

    const again = openLedger(runDir);
    expect(again.read()).toHaveLength(3);
    expect(again.read()[2]).toMatchObject({ itemId: "item-3", step: "guard" });
  });

  it("repairs a complete final line that lost its newline", () => {
    const runDir = tempDir();
    const ledgerPath = join(runDir, "ledger.jsonl");
    const first = event({ itemId: "item-1", step: "code" });
    const second = event({ itemId: "item-2", step: "test" });
    writeFileSync(ledgerPath, `${JSON.stringify(first)}\n${JSON.stringify(second)}`);

    const ledger = openLedger(runDir);
    expect(ledger.read()).toHaveLength(2);
    ledger.append(event({ itemId: "item-3", step: "guard" }));

    const reopened = openLedger(runDir);
    expect(reopened.read()).toHaveLength(3);
    expect(reopened.read()[2]).toMatchObject({ itemId: "item-3", step: "guard" });
  });

  it("repairs NUL bytes and cut UTF-8 in a torn ledger line", () => {
    const runDir = tempDir();
    const ledgerPath = join(runDir, "ledger.jsonl");
    const first = event({ itemId: "item-1", step: "code" });
    writeFileSync(
      ledgerPath,
      Buffer.concat([
        Buffer.from(`${JSON.stringify(first)}\n{"ts":"2026-01-01T00:00:01.000Z","runId":"run-1","x":"`),
        Buffer.from([0, 0, 0xc3])
      ])
    );

    const ledger = openLedger(runDir);
    expect(ledger.read()).toHaveLength(1);
    ledger.append(event({ itemId: "item-2", step: "test" }));

    const reopened = openLedger(runDir);
    expect(reopened.read()).toHaveLength(2);
    expect(reopened.read()[1]).toMatchObject({ itemId: "item-2", step: "test" });
  });

  it("repairs a ledger file that contains only half a line", () => {
    const runDir = tempDir();
    const ledgerPath = join(runDir, "ledger.jsonl");
    writeFileSync(ledgerPath, '{"ts":"2026-01-01T00:00:00.000Z","runId":"run-1"');

    const ledger = openLedger(runDir);
    expect(ledger.read()).toHaveLength(0);
    ledger.append(event({ itemId: "item-1", step: "code" }));

    const reopened = openLedger(runDir);
    expect(reopened.read()).toHaveLength(1);
    expect(reopened.read()[0]).toMatchObject({ itemId: "item-1", step: "code" });
  });

  it("never changes the ledger file when reading", () => {
    const runDir = tempDir();
    const ledger = openLedger(runDir);
    ledger.append(event({ itemId: "item-1", step: "code" }));
    const ledgerPath = join(runDir, "ledger.jsonl");
    appendFileSync(ledgerPath, '{"ts":"2026-01-01T00:00:01.000Z","runId":"run-1"');
    const before = readFileSync(ledgerPath);

    expect(openLedger(runDir).read()).toHaveLength(1);
    expect(readFileSync(ledgerPath)).toEqual(before);
  });
});
