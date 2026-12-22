import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { appendLine } from "./store.ts";
import type { Ledger, LedgerEvent, StepName } from "./types.ts";

function parseEvents(path: string): LedgerEvent[] {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split("\n").filter((line) => line.trim() !== "");
  const events: LedgerEvent[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    try {
      events.push(JSON.parse(line) as LedgerEvent);
    } catch (error) {
      const isLastLine = index === lines.length - 1;
      if (!isLastLine) throw error;
      // A crash during an append can leave a partial final line; ignore it.
    }
  }
  return events;
}

function outageOpen(events: LedgerEvent[]): boolean {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const kind = events[index]?.kind;
    if (kind === "service.recovered") return false;
    if (kind === "service.waiting") return true;
  }
  return false;
}

function formatLogLine(event: LedgerEvent): string {
  const parts = [event.ts, event.agent, event.kind];
  if (event.itemId !== undefined) parts.push(`item=${event.itemId}`);
  if (event.attempt !== undefined) parts.push(`attempt=${event.attempt}`);
  if (event.step !== undefined) parts.push(`step=${event.step}`);
  if (event.to !== undefined) parts.push(`to=${event.to}`);
  if (event.data !== undefined) parts.push(JSON.stringify(event.data));
  return parts.join(" ");
}

/** Open the ledger for a run directory, creating it when needed. */
export function openLedger(runDir: string): Ledger {
  mkdirSync(runDir, { recursive: true });
  const ledgerPath = join(runDir, "ledger.jsonl");
  const logPath = join(runDir, "night.log");
  const events = parseEvents(ledgerPath);

  return {
    append(event: LedgerEvent): void {
      const writeLog = event.kind !== "service.waiting" || !outageOpen(events);
      appendLine(ledgerPath, JSON.stringify(event));
      if (writeLog) appendLine(logPath, formatLogLine(event));
      events.push(event);
    },
    read(): LedgerEvent[] {
      return [...events];
    },
    hasFinished(itemId: string, attempt: number, step: StepName): boolean {
      return events.some(
        (event) =>
          event.kind === "step.finished" &&
          event.itemId === itemId &&
          event.attempt === attempt &&
          event.step === step
      );
    }
  };
}
