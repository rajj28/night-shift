import type { CreditsConfig, LedgerEvent } from "./types.ts";

/** How long the crew waits before asking the provider again after a credit refusal. */
export const CREDIT_WAIT_MS = 5 * 60 * 1000;

export interface CreditEstimate {
  balance: number;
  spent: number;
  estimate: number;
  missingCosts: number;
  currency: "INR";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasStatus(text: string, code: string): boolean {
  const http = new RegExp(`\\bHTTP\\s+${code}\\b`, "i");
  const status = new RegExp(`\\bstatus(?:\\s+code)?\\s*[:=]?\\s*${code}\\b`, "i");
  const codeField = new RegExp(`\\bcode\\s*[:=]\\s*${code}\\b`, "i");
  if (http.test(text) || status.test(text) || codeField.test(text)) return true;
  if (code === "402") return /\b402\s+payment required\b/i.test(text);
  if (code === "401") return /\b401\s+unauthorized\b/i.test(text);
  if (code === "403") return /\b403\s+forbidden\b/i.test(text);
  if (code === "429") return /\b429\s+too many requests\b/i.test(text);
  return false;
}

/** True when the text is a provider refusal for lack of credits, not a bad key or a rate limit. */
export function isCreditRefusalText(text: string): boolean {
  if (hasStatus(text, "401") || hasStatus(text, "403") || hasStatus(text, "429")) return false;
  if (hasStatus(text, "402")) return true;
  return (
    /insufficient credits?/i.test(text) ||
    /payment required/i.test(text) ||
    /insufficient_quota/i.test(text)
  );
}

function statusOfError(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const record = error as { status?: unknown; statusCode?: unknown; cause?: unknown };
  if (typeof record.status === "number") return record.status;
  if (typeof record.statusCode === "number") return record.statusCode;
  if (record.cause !== undefined) {
    const nested = statusOfError(record.cause);
    if (nested !== undefined) return nested;
  }
  const message = error instanceof Error ? error.message : String(error);
  const match = /\bHTTP\s+(\d{3})\b/i.exec(message);
  return match === null ? undefined : Number(match[1]);
}

/** True when an error is a provider refusal for lack of credits. */
export function isCreditRefusalError(error: unknown): boolean {
  const status = statusOfError(error);
  if (status === 401 || status === 403 || status === 429) return false;
  if (status === 402) return true;
  const message = error instanceof Error ? error.message : String(error);
  return isCreditRefusalText(message);
}

/** Read a recorded costInr from a ledger event, if it has one. */
export function extractCostInr(event: LedgerEvent): number | null {
  const data = isRecord(event.data) ? event.data : {};
  if (isRecord(data.usage)) {
    const cost = data.usage.costInr;
    if (typeof cost === "number" && Number.isFinite(cost)) return cost;
  }
  const direct = data.costInr;
  if (typeof direct === "number" && Number.isFinite(direct)) return direct;
  return null;
}

function isModelStepWithoutCost(event: LedgerEvent): boolean {
  if (event.kind !== "step.finished") return false;
  const data = isRecord(event.data) ? event.data : {};
  if (event.step === "code") return true;
  if (event.step === "investigate") {
    const investigator = data.investigator;
    return isRecord(investigator) && investigator.mode === "agent";
  }
  if (event.step === "review") {
    const reviewer = data.reviewer;
    return isRecord(reviewer) && reviewer.mode === "agent";
  }
  return false;
}

function hasUsageWithoutCost(event: LedgerEvent): boolean {
  const data = isRecord(event.data) ? event.data : {};
  return isRecord(data.usage) && extractCostInr(event) === null;
}

function isBackupUsage(event: LedgerEvent): boolean {
  const data = isRecord(event.data) ? event.data : {};
  if (!isRecord(data.usage)) return false;
  return typeof data.usage.backup === "string" && data.usage.backup !== "";
}

/** Estimate the credits left from the balance at readAt minus every recorded costInr since then. */
export function estimateCredits(credits: CreditsConfig, ledgers: LedgerEvent[][]): CreditEstimate {
  const readAtMs = Date.parse(credits.readAt);
  let spent = 0;
  let missingCosts = 0;
  for (const events of ledgers) {
    for (const event of events) {
      const ts = Date.parse(event.ts);
      if (!Number.isFinite(ts) || ts < readAtMs) continue;
      if (isBackupUsage(event)) continue;
      const cost = extractCostInr(event);
      if (cost !== null) {
        spent += cost;
        continue;
      }
      if (isModelStepWithoutCost(event) || hasUsageWithoutCost(event)) missingCosts += 1;
    }
  }
  return {
    balance: credits.balance,
    spent,
    estimate: credits.balance - spent,
    missingCosts,
    currency: credits.currency
  };
}

/** True when any ledger of the shift already has the low-credit alert. */
export function hasCreditAlert(ledgers: LedgerEvent[][]): boolean {
  return ledgers.some((events) => events.some((event) => event.kind === "credits.low"));
}

/** Read a credits block from a ledger event or config object. */
export function readCreditsConfig(value: unknown): CreditsConfig | null {
  if (!isRecord(value)) return null;
  const balance = value.balance;
  const readAt = value.readAt;
  const alertAt = value.alertAt;
  const currency = value.currency;
  if (typeof balance !== "number" || !Number.isFinite(balance) || balance < 0) return null;
  if (typeof readAt !== "string" || !Number.isFinite(Date.parse(readAt))) return null;
  if (typeof alertAt !== "number" || !Number.isFinite(alertAt) || alertAt < 0) return null;
  if (currency !== "INR") return null;
  return { balance, readAt, alertAt, currency: "INR" };
}

/** Find the credits block recorded in a crew.started or shift.started event. */
export function creditsFromEvents(events: LedgerEvent[]): CreditsConfig | null {
  for (const event of events) {
    if (event.kind !== "crew.started") continue;
    const data = isRecord(event.data) ? event.data : {};
    const credits = readCreditsConfig(data.credits);
    if (credits !== null) return credits;
  }
  return null;
}

/** Time actually lost waiting for credits, capped at each planned wait. */
export function creditWaitMs(events: LedgerEvent[]): number {
  const ordered = [...events].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  let total = 0;
  for (let index = 0; index < ordered.length; index += 1) {
    const event = ordered[index];
    if (event === undefined || event.kind !== "service.waiting") continue;
    const data = isRecord(event.data) ? event.data : {};
    if (data.service !== "credits") continue;
    const planned =
      typeof data.waitMs === "number" && Number.isFinite(data.waitMs) ? Math.max(0, data.waitMs) : 0;
    const start = Date.parse(event.ts);
    let actual = planned;
    for (let next = index + 1; next < ordered.length; next += 1) {
      const nextEvent = ordered[next];
      if (nextEvent === undefined) continue;
      const nextTs = Date.parse(nextEvent.ts);
      if (!Number.isFinite(nextTs) || !Number.isFinite(start)) continue;
      actual = Math.min(planned, Math.max(0, nextTs - start));
      break;
    }
    total += actual;
  }
  return total;
}

/** Format an amount in rupees for a Slack message. */
export function formatRupees(amount: number): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  const text = Math.abs(safe).toFixed(2);
  return safe < 0 ? `-₹${text}` : `₹${text}`;
}
