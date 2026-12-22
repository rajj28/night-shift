import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { appendLine } from "./store.ts";

export type NightEventKind =
  | "night.started"
  | "night.resumed"
  | "night.crew-started"
  | "night.crew-ended"
  | "night.waiting"
  | "night.watching"
  | "night.gave-up"
  | "night.stopped"
  | "night.finished";

export interface NightEvent {
  ts: string;
  shiftId: string;
  kind: NightEventKind;
  data?: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseNightEvent(line: string): NightEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { ts, shiftId, kind, data } = parsed;
  if (typeof ts !== "string" || typeof shiftId !== "string" || typeof kind !== "string") return null;
  if (data !== undefined && !isRecord(data)) return null;
  return { ts, shiftId, kind: kind as NightEventKind, ...(data !== undefined ? { data } : {}) };
}

/** Read night.jsonl, skipping damaged lines. */
export function readNightEvents(shiftDir: string): NightEvent[] {
  const path = join(shiftDir, "night.jsonl");
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "");
  const events: NightEvent[] = [];
  for (const line of lines) {
    const event = parseNightEvent(line);
    if (event !== null) events.push(event);
  }
  return events;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function formatDuration(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0;
  if (safe < 1000) return `${Math.round(safe)} ms`;
  const totalSeconds = Math.round(safe / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes > 0) return seconds > 0 ? `${minutes} min ${seconds} s` : `${minutes} min`;
  return `${seconds} s`;
}

/** Return the readable sentence for a night event. */
export function describeNightEvent(event: NightEvent): string {
  const data = event.data ?? {};
  switch (event.kind) {
    case "night.started":
      return data.by === "script"
        ? "The night was started automatically by scripts/night.cmd."
        : "The night was started by hand.";
    case "night.resumed": {
      let sentence: string;
      if (data.by === "script") {
        const afterExit = numberValue(data.afterExit);
        sentence =
          afterExit === undefined
            ? "The night was started again automatically by scripts/night.cmd and continues."
            : `The night was started again automatically by scripts/night.cmd (the session before ended with exit code ${afterExit}) and continues.`;
      } else {
        sentence = "The night was started again by hand and continues.";
      }
      const lastSeen = stringValue(data.lastSeen);
      if (lastSeen !== undefined) {
        sentence += ` The supervisor before it was killed; its last entry was at ${lastSeen}.`;
      }
      return sentence;
    }
    case "night.crew-started": {
      const pid = numberValue(data.pid) ?? 0;
      const restart = numberValue(data.restart) ?? 0;
      if (restart <= 0) return `The crew started (process ${pid}).`;
      return `The crew was restarted automatically (process ${pid}, restart ${restart + 1} of this night).`;
    }
    case "night.crew-ended": {
      const error = stringValue(data.error);
      if (error !== undefined) return error;
      if (data.known === false) {
        return "The crew process ended; the reason is not known because an earlier supervisor had started it.";
      }
      const ranMs = numberValue(data.ranMs) ?? 0;
      const signal = stringValue(data.signal);
      if (signal !== undefined) {
        return `The crew process was killed by ${signal} after ${formatDuration(ranMs)}.`;
      }
      const exitCode = numberValue(data.exitCode);
      if (exitCode !== undefined) {
        return `The crew process ended with exit code ${exitCode} after ${formatDuration(ranMs)}.`;
      }
      return `The crew process ended after ${formatDuration(ranMs)}.`;
    }
    case "night.waiting": {
      const waitMs = numberValue(data.waitMs) ?? 0;
      const quickFailures = numberValue(data.quickFailures) ?? 0;
      const limit = numberValue(data.limit) ?? 0;
      return `Restarting automatically in ${formatDuration(waitMs)} (quick failure ${quickFailures} of ${limit}).`;
    }
    case "night.watching": {
      const pid = numberValue(data.pid) ?? 0;
      if (data.own === true) {
        return `The crew is still running (process ${pid}). Watching it instead of starting a second one.`;
      }
      const stateDir = stringValue(data.stateDir) ?? "";
      return `Another night-shift (process ${pid}) is using ${stateDir}. Waiting until it ends.`;
    }
    case "night.gave-up": {
      const quickFailures = numberValue(data.quickFailures) ?? 0;
      const last = stringValue(data.last) ?? "";
      return `Gave up after ${quickFailures} quick failures in a row. Last one: ${last}. Run the same command again after fixing the cause; the night continues.`;
    }
    case "night.stopped": {
      const signal = stringValue(data.signal) ?? "";
      if (signal === "SIGINT") return "Stopped by hand (Ctrl+C).";
      if (signal === "SIGHUP") return "Stopped because the terminal was closed (SIGHUP).";
      if (signal === "SIGTERM") return "Stopped by SIGTERM.";
      return `Stopped by ${signal}.`;
    }
    case "night.finished": {
      const reason = stringValue(data.reason) ?? "";
      return `The night is finished: ${reason}.`;
    }
    default:
      return String(event.kind);
  }
}

/** Append one event to night.jsonl and one readable line to night.log. */
export function appendNightEvent(shiftDir: string, event: NightEvent): void {
  appendLine(join(shiftDir, "night.jsonl"), JSON.stringify(event));
  appendLine(join(shiftDir, "night.log"), `${event.ts} ${describeNightEvent(event)}`);
}
