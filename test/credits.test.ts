import { describe, expect, it } from "vitest";
import {
  CREDIT_WAIT_MS,
  creditWaitMs,
  estimateCredits,
  formatRupees,
  hasCreditAlert,
  isCreditRefusalError,
  isCreditRefusalText,
  readCreditsConfig
} from "../src/credits.ts";
import type { CreditsConfig, LedgerEvent } from "../src/types.ts";

function event(overrides: Partial<LedgerEvent> = {}): LedgerEvent {
  return {
    ts: "2026-01-01T00:10:00.000Z",
    runId: "run-1",
    agent: "coder",
    kind: "step.finished",
    ...overrides
  };
}

const credits: CreditsConfig = {
  balance: 10,
  readAt: "2026-01-01T00:00:00.000Z",
  alertAt: 5,
  currency: "INR"
};

describe("credit refusal detection", () => {
  it("treats 402, insufficient credits and payment required as credit refusals", () => {
    expect(isCreditRefusalText("HTTP 402 Payment Required")).toBe(true);
    expect(isCreditRefusalText("vLLM 402 Payment Required: Insufficient credits")).toBe(true);
    expect(isCreditRefusalText("insufficient credits")).toBe(true);
    expect(isCreditRefusalText("payment required")).toBe(true);
    expect(isCreditRefusalError(Object.assign(new Error("HTTP 402"), { status: 402 }))).toBe(true);
  });

  it("keeps 401, 403 and 429 as ordinary service problems", () => {
    expect(isCreditRefusalText("HTTP 401 Unauthorized")).toBe(false);
    expect(isCreditRefusalText("HTTP 403 Forbidden")).toBe(false);
    expect(isCreditRefusalText("HTTP 429 Too Many Requests: insufficient credits")).toBe(false);
    expect(isCreditRefusalError(Object.assign(new Error("HTTP 401"), { status: 401 }))).toBe(false);
    expect(isCreditRefusalError(Object.assign(new Error("HTTP 429"), { status: 429 }))).toBe(false);
  });
});

describe("estimateCredits", () => {
  it("adds up costs from several ledgers since readAt and ignores older costs", () => {
    const first: LedgerEvent[] = [
      event({ ts: "2025-12-31T23:59:00.000Z", data: { usage: { costInr: 100 } } }),
      event({ ts: "2026-01-01T00:01:00.000Z", data: { usage: { costInr: 1.5 } } })
    ];
    const second: LedgerEvent[] = [
      event({ ts: "2026-01-01T00:02:00.000Z", data: { usage: { costInr: 2.25 } } }),
      event({ ts: "2026-01-01T00:03:00.000Z", data: { costInr: 0.25 } })
    ];
    const estimate = estimateCredits(credits, [first, second]);
    expect(estimate.spent).toBe(4);
    expect(estimate.estimate).toBe(6);
    expect(estimate.missingCosts).toBe(0);
  });

  it("counts model steps and usage without a recorded cost as missing", () => {
    const events: LedgerEvent[] = [
      event({ step: "code", data: { ok: true } }),
      event({ step: "investigate", data: { ok: true, investigator: { mode: "agent" } } }),
      event({ step: "investigate", data: { ok: true, investigator: { mode: "plain" } } }),
      event({ step: "guard", data: { ok: true } }),
      event({ kind: "service.waiting", data: { service: "credits", usage: { inputTokens: 1 } } })
    ];
    const estimate = estimateCredits(credits, [events]);
    expect(estimate.missingCosts).toBe(3);
  });

  it("detects an existing alert in any ledger", () => {
    const alert = event({ kind: "credits.low", data: { estimate: 4 } });
    expect(hasCreditAlert([[event()], [alert]])).toBe(true);
    expect(hasCreditAlert([[event()]])).toBe(false);
  });
});

describe("credit helpers", () => {
  it("reads a valid credits block and rejects invalid ones", () => {
    expect(readCreditsConfig(credits)).toEqual(credits);
    expect(readCreditsConfig({ ...credits, currency: "USD" })).toBeNull();
    expect(readCreditsConfig({ ...credits, readAt: "not a time" })).toBeNull();
    expect(readCreditsConfig({ ...credits, balance: -1 })).toBeNull();
  });

  it("formats rupees and caps the actual wait at the planned wait", () => {
    expect(formatRupees(12.5)).toBe("₹12.50");
    expect(formatRupees(-2)).toBe("-₹2.00");
    const events: LedgerEvent[] = [
      event({ ts: "2026-01-01T00:00:00.000Z", kind: "service.waiting", data: { service: "credits", waitMs: CREDIT_WAIT_MS } }),
      event({ ts: "2026-01-01T00:02:00.000Z", kind: "crew.stopped" })
    ];
    expect(creditWaitMs(events)).toBe(120_000);
  });
});
