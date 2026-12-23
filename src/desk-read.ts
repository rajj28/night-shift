import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { eventData, extractRepeated, extractSonar, firstNumber, firstString, isRecord } from "./story.ts";
import { triageCountsFromEvents } from "./triage.ts";
import type { LedgerEvent } from "./types.ts";
import type {
  CreditAlertView,
  CreditOutageView,
  HeldView,
  JobView,
  ModelSwitchView,
  NightView,
  RepoView,
  RestartView,
  StepView
} from "./desk-types.ts";

export interface RawRun {
  runId: string;
  runDir: string;
  configPath: string | null;
  events: LedgerEvent[];
  unreadable: number;
}

export interface ShiftLine {
  ts: string;
  kind: string;
  target?: string;
  runId?: string;
  data?: Record<string, unknown>;
}

export interface RawNight {
  id: string;
  dir: string;
  kind: "shift" | "run";
  shiftEvents: ShiftLine[];
  runs: RawRun[];
  unreadable: number;
}

function lastPart(value: string): string {
  const index = value.lastIndexOf("/");
  return index >= 0 ? value.slice(index + 1) : value;
}

function readPointer(path: string, key: string): string | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(raw)) return null;
    const value = raw[key];
    if (typeof value !== "string" || value.trim() === "") return null;
    return value;
  } catch {
    return null;
  }
}

export function findNightDir(
  target: string | undefined,
  options: { cwd: string; runsDir: string }
): string | null {
  const cwd = options.cwd;
  const runsDir = resolve(cwd, options.runsDir);
  if (target === undefined || target.trim() === "") {
    const shiftId = readPointer(join(runsDir, "current-shift.json"), "shiftId");
    return shiftId === null ? null : join(runsDir, shiftId);
  }
  const name = basename(target);
  if (name === "shift.jsonl" || name === "ledger.jsonl") {
    return dirname(resolve(cwd, target));
  }
  const resolved = resolve(cwd, target);
  if (existsSync(join(resolved, "shift.jsonl")) || existsSync(join(resolved, "ledger.jsonl"))) {
    return resolved;
  }
  if (existsSync(join(resolved, "current-shift.json"))) {
    const shiftId = readPointer(join(resolved, "current-shift.json"), "shiftId");
    if (shiftId !== null) return join(resolved, shiftId);
  }
  if (existsSync(join(resolved, "current-run.json"))) {
    const runId = readPointer(join(resolved, "current-run.json"), "runId");
    if (runId !== null) return join(runsDir, runId);
  }
  if (target.includes("/") || target.includes("\\")) {
    return resolved;
  }
  return join(runsDir, target);
}

interface ParsedLines {
  lines: Record<string, unknown>[];
  unreadable: number;
}

function isLogLine(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if (typeof value.ts !== "string" || !Number.isFinite(Date.parse(value.ts))) return false;
  return typeof value.kind === "string";
}

function readJsonLines(path: string): ParsedLines {
  if (!existsSync(path)) return { lines: [], unreadable: 0 };
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return { lines: [], unreadable: 0 };
  }
  if (content === "") return { lines: [], unreadable: 0 };
  const endsWithNewline = content.endsWith("\n");
  const rawLines = content.split("\n");
  if (endsWithNewline) rawLines.pop();
  const lines: Record<string, unknown>[] = [];
  let unreadable = 0;
  for (let index = 0; index < rawLines.length; index += 1) {
    const rawLine = rawLines[index] ?? "";
    if (rawLine.trim() === "") continue;
    const isLast = index === rawLines.length - 1;
    const partial = isLast && !endsWithNewline;
    let parsed: unknown = null;
    let ok = false;
    try {
      parsed = JSON.parse(rawLine);
      ok = isLogLine(parsed);
    } catch {
      ok = false;
    }
    if (ok && isRecord(parsed)) {
      lines.push(parsed);
    } else if (!partial) {
      unreadable += 1;
    }
  }
  return { lines, unreadable };
}

function toShiftLine(raw: Record<string, unknown>): ShiftLine {
  const line: ShiftLine = { ts: raw.ts as string, kind: raw.kind as string };
  if (typeof raw.target === "string") line.target = raw.target;
  if (typeof raw.runId === "string") line.runId = raw.runId;
  if (isRecord(raw.data)) line.data = raw.data;
  return line;
}

function toLedgerEvent(raw: Record<string, unknown>): LedgerEvent {
  return raw as unknown as LedgerEvent;
}

function readShiftRuns(dir: string, shiftEvents: ShiftLine[]): RawRun[] {
  const runs = new Map<string, RawRun>();
  const parent = dirname(dir);
  for (const line of shiftEvents) {
    if (line.kind !== "target.started") continue;
    const data = line.data ?? {};
    const runId = line.runId ?? (typeof data.runId === "string" ? data.runId : null);
    if (runId === null || runId === "") continue;
    const rawRunDir = typeof data.runDir === "string" && data.runDir !== "" ? data.runDir : null;
    const runDir = rawRunDir !== null && existsSync(rawRunDir) ? rawRunDir : join(parent, runId);
    const configPath = typeof data.configPath === "string" && data.configPath !== "" ? data.configPath : null;
    const parsed = readJsonLines(join(runDir, "ledger.jsonl"));
    runs.set(runId, {
      runId,
      runDir,
      configPath,
      events: parsed.lines.map(toLedgerEvent),
      unreadable: parsed.unreadable
    });
  }
  return [...runs.values()];
}

export function readNight(dir: string, options?: { configPath?: string }): RawNight | null {
  const shiftPath = join(dir, "shift.jsonl");
  const ledgerPath = join(dir, "ledger.jsonl");
  const hasShift = existsSync(shiftPath);
  const hasLedger = existsSync(ledgerPath);
  if (!hasShift && !hasLedger) return null;
  if (hasShift) {
    const parsedShift = readJsonLines(shiftPath);
    if (parsedShift.lines.length === 0) return null;
    const shiftEvents = parsedShift.lines.map(toShiftLine);
    const runs = readShiftRuns(dir, shiftEvents);
    const unreadable = parsedShift.unreadable + runs.reduce((sum, run) => sum + run.unreadable, 0);
    return { id: basename(dir), dir, kind: "shift", shiftEvents, runs, unreadable };
  }
  const parsedLedger = readJsonLines(ledgerPath);
  if (parsedLedger.lines.length === 0) return null;
  const runId = basename(dir);
  const run: RawRun = {
    runId,
    runDir: dir,
    configPath: options?.configPath ?? null,
    events: parsedLedger.lines.map(toLedgerEvent),
    unreadable: parsedLedger.unreadable
  };
  return {
    id: runId,
    dir,
    kind: "run",
    shiftEvents: [],
    runs: [run],
    unreadable: parsedLedger.unreadable
  };
}

function withinUntil(ts: string, until: string | undefined): boolean {
  if (until === undefined) return true;
  const untilMs = Date.parse(until);
  const tsMs = Date.parse(ts);
  if (Number.isFinite(untilMs) && Number.isFinite(tsMs)) return tsMs <= untilMs;
  return ts <= until;
}

function crewStartedRepo(events: LedgerEvent[]): string | null {
  for (const event of events) {
    if (event.kind !== "crew.started") continue;
    const data = eventData(event);
    if (typeof data.repo === "string" && data.repo !== "") return lastPart(data.repo);
  }
  return null;
}

function shiftRepoForRun(shiftEvents: ShiftLine[], runId: string): string | null {
  for (const line of shiftEvents) {
    if (line.runId !== runId) continue;
    if (typeof line.target === "string" && line.target !== "") return lastPart(line.target);
    const data = line.data ?? {};
    if (typeof data.repo === "string" && data.repo !== "") return lastPart(data.repo);
  }
  return null;
}

function readConfig(configPath: string | null, repoName: string): Record<string, unknown> | null {
  if (configPath === null) return null;
  try {
    const raw: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    if (!isRecord(raw)) return null;
    const target = raw.target;
    if (!isRecord(target) || typeof target.repo !== "string" || target.repo !== repoName) return null;
    return raw;
  } catch {
    return null;
  }
}

function configString(config: Record<string, unknown> | null, path: string[]): string | null {
  let current: unknown = config;
  for (const key of path) {
    if (!isRecord(current)) return null;
    current = current[key];
  }
  return typeof current === "string" ? current : null;
}

function configHeld(config: Record<string, unknown> | null): HeldView[] {
  if (config === null) return [];
  const rules = config.rules;
  if (!isRecord(rules)) return [];
  const held = rules.held;
  if (!Array.isArray(held)) return [];
  const result: HeldView[] = [];
  for (const entry of held) {
    if (!isRecord(entry)) continue;
    if (typeof entry.rule !== "string" || typeof entry.file !== "string") continue;
    const reason = typeof entry.reason === "string" ? entry.reason : "";
    result.push({ rule: entry.rule, file: entry.file, reason });
  }
  return result;
}

function runStartedAt(events: LedgerEvent[], shiftEvents: ShiftLine[], runId: string): string | null {
  const crewStarted = events.find((event) => event.kind === "crew.started");
  if (crewStarted !== undefined) return crewStarted.ts;
  const first = events[0];
  if (first !== undefined) return first.ts;
  const targetStarted = shiftEvents.find((line) => line.kind === "target.started" && line.runId === runId);
  return targetStarted?.ts ?? null;
}

function lineMatchesRun(line: ShiftLine, run: RawRun, name: string): boolean {
  if (line.runId !== undefined) return line.runId === run.runId;
  if (line.target !== undefined) return lastPart(line.target) === name;
  const data = line.data;
  if (data !== undefined && typeof data.repo === "string") return lastPart(data.repo) === name;
  return false;
}

function repoError(shiftEvents: ShiftLine[], run: RawRun, name: string): string | null {
  let error: string | null = null;
  for (const line of shiftEvents) {
    if (!lineMatchesRun(line, run, name)) continue;
    const data = line.data ?? {};
    if (line.kind === "target.failed") {
      error = typeof data.error === "string" ? data.error : null;
    } else if (line.kind === "target.retry.finished") {
      error = typeof data.error === "string" && data.error !== "" ? data.error : null;
    } else if (line.kind === "target.finished") {
      error = null;
    }
  }
  return error;
}

function buildRepo(
  run: RawRun,
  name: string,
  config: Record<string, unknown> | null,
  shiftEvents: ShiftLine[]
): RepoView {
  const sonar = extractSonar(run.events);
  const modelProfile = configString(config, ["tirion", "modelProfile"]);
  const coderModel =
    modelProfile === null ? null : configString(config, ["tirion", "profiles", modelProfile, "model"]);
  return {
    runId: run.runId,
    name,
    owner: configString(config, ["target", "owner"]),
    startedAt: runStartedAt(run.events, shiftEvents, run.runId),
    error: repoError(shiftEvents, run, name),
    sonarBefore: sonar.beforeAll ?? sonar.before,
    sonarAfter: sonar.afterAll ?? sonar.after,
    closedByMerges: sonar.closedByMergedFixes,
    sonarHost: configString(config, ["sonar", "hostUrl"]),
    sonarProject: configString(config, ["sonar", "projectKey"]),
    coderModel,
    held: configHeld(config)
  };
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function parseUsage(value: unknown): StepView["usage"] {
  if (!isRecord(value)) return null;
  return {
    inputTokens: numberOrZero(value.inputTokens),
    cachedInputTokens: numberOrZero(value.cachedInputTokens),
    outputTokens: numberOrZero(value.outputTokens)
  };
}

function parseMessages(value: unknown): { line: number; message: string }[] {
  if (!Array.isArray(value)) return [];
  const result: { line: number; message: string }[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    if (typeof entry.message !== "string") continue;
    const line = typeof entry.line === "number" && Number.isFinite(entry.line) ? entry.line : 0;
    result.push({ line, message: entry.message });
  }
  return result;
}

function proofFromData(value: unknown): JobView["proof"] {
  if (!isRecord(value)) return null;
  if (value.failedOnOld === true && value.passedOnNew === true) return "proven";
  if ("noProof" in value) return "none";
  return null;
}

function stoppedAtBefore(events: LedgerEvent[], index: number): string {
  let cursor = index - 1;
  while (cursor >= 0) {
    const event = events[cursor];
    if (event === undefined) break;
    const hasItem = typeof event.itemId === "string" && event.itemId !== "";
    const newStartNoise = !hasItem && (event.kind.startsWith("scan.") || event.kind === "service.waiting");
    if (!newStartNoise) return event.ts;
    cursor -= 1;
  }
  return events[index]?.ts ?? "";
}

function resumeStops(events: LedgerEvent[]): Map<number, string> {
  const stops = new Map<number, string>();
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event !== undefined && event.kind === "crew.resumed") {
      stops.set(index, stoppedAtBefore(events, index));
    }
  }
  return stops;
}

function buildSteps(events: LedgerEvent[], itemId: string): StepView[] {
  const steps: StepView[] = [];
  const stops = resumeStops(events);
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (event.kind === "crew.resumed") {
      const stoppedAt = stops.get(index) ?? event.ts;
      for (const step of steps) {
        if (step.endedAt === null) {
          step.endedAt = stoppedAt;
          step.ok = null;
          step.interrupted = true;
        }
      }
      continue;
    }
    if (event.itemId !== itemId) continue;
    if (event.kind === "step.started") {
      steps.push({
        step: typeof event.step === "string" ? event.step : "",
        agent: typeof event.agent === "string" ? event.agent : "",
        attempt: typeof event.attempt === "number" && Number.isFinite(event.attempt) ? event.attempt : 0,
        startedAt: event.ts,
        endedAt: null,
        ok: null,
        interrupted: false,
        usage: null
      });
    } else if (event.kind === "step.finished") {
      const stepName = typeof event.step === "string" ? event.step : "";
      const attempt = typeof event.attempt === "number" && Number.isFinite(event.attempt) ? event.attempt : 0;
      const data = eventData(event);
      const ok = typeof data.ok === "boolean" ? data.ok : null;
      const usage = parseUsage(data.usage);
      let openIndex = -1;
      for (let cursor = steps.length - 1; cursor >= 0; cursor -= 1) {
        const candidate = steps[cursor];
        if (
          candidate !== undefined &&
          candidate.endedAt === null &&
          candidate.attempt === attempt &&
          candidate.step === stepName
        ) {
          openIndex = cursor;
          break;
        }
      }
      if (openIndex >= 0) {
        const open = steps[openIndex];
        if (open !== undefined) {
          open.endedAt = event.ts;
          open.ok = ok;
          open.usage = usage;
        }
      } else {
        steps.push({
          step: stepName,
          agent: typeof event.agent === "string" ? event.agent : "",
          attempt,
          startedAt: event.ts,
          endedAt: event.ts,
          ok,
          interrupted: false,
          usage
        });
      }
    }
  }
  return steps;
}

function firstIssueKey(data: Record<string, unknown>): string | null {
  const keys = data.issueKeys;
  if (!Array.isArray(keys)) return null;
  for (const key of keys) {
    if (typeof key === "string" && key !== "") return key;
  }
  return null;
}

function buildJob(run: RawRun, repoName: string, itemId: string): JobView {
  const events = run.events;
  let startedAt: string | null = null;
  let handoffRule: string | null = null;
  let handoffReportLabel: string | null = null;
  let terminalReportLabel: string | null = null;
  let handoffFile: string | null = null;
  let handoffMessages: { line: number; message: string }[] = [];
  let lessonRule: string | null = null;
  let lessonFile: string | null = null;
  let guardFile: string | null = null;
  let guardFiles: string[] = [];
  let mergedFiles: string[] = [];
  let terminalMessages: { line: number; message: string }[] = [];
  let issueKey: string | null = null;
  let status: JobView["status"] = "working";
  let endedAt: string | null = null;
  let reason: string | null = null;
  let attempts = 0;
  let prNumber: number | null = null;
  let prUrl: string | null = null;
  let proof: JobView["proof"] = null;
  let falseAlarm = false;
  let failedStep: string | null = null;

  for (const event of events) {
    if (event.itemId !== itemId) continue;
    if (startedAt === null) startedAt = event.ts;
    const data = eventData(event);
    if (typeof event.attempt === "number" && Number.isFinite(event.attempt)) {
      attempts = Math.max(attempts, event.attempt);
    }
    if (event.kind === "handoff" && event.to === "investigator") {
      const rule = firstString(data, ["rule"]);
      if (rule !== null) handoffRule = rule;
      const reportLabel = firstString(data, ["reportLabel"]);
      if (reportLabel !== null) handoffReportLabel = reportLabel;
      const file = firstString(data, ["file"]);
      if (file !== null) handoffFile = file;
      const messages = parseMessages(data.messages);
      if (messages.length > 0) handoffMessages = messages;
    } else if (event.kind === "lesson.saved") {
      const rule = firstString(data, ["rule"]);
      if (rule !== null) lessonRule = rule;
      const file = firstString(data, ["file"]);
      if (file !== null) lessonFile = file;
    } else if (event.kind === "step.finished") {
      if (event.step === "guard" && Array.isArray(data.files)) {
        const files = data.files.filter((entry): entry is string => typeof entry === "string" && entry !== "");
        if (files.length > 0) {
          guardFiles = files;
          guardFile = files[0] ?? null;
        }
      }
      if (event.step === "investigate" && issueKey === null) {
        const key = firstIssueKey(data);
        if (key !== null) issueKey = key;
      }
      if (event.step === "test") proof = proofFromData(data.proof);
      if (data.ok === false) failedStep = typeof event.step === "string" ? event.step : null;
      if (event.step === "pr" || event.step === "gate" || event.step === "merge") {
        const number = firstNumber(data, ["prNumber"]);
        if (number !== null) prNumber = number;
        const url = firstString(data, ["prUrl"]);
        if (url !== null) prUrl = url;
      }
    } else if (event.kind === "item.merged") {
      if (Array.isArray(data.files)) {
        const files = data.files.filter((entry): entry is string => typeof entry === "string" && entry !== "");
        if (files.length > 0) mergedFiles = files;
      }
      if (issueKey === null) {
        const key = firstIssueKey(data);
        if (key !== null) issueKey = key;
      }
      const number = firstNumber(data, ["prNumber"]);
      if (number !== null) prNumber = number;
      const url = firstString(data, ["prUrl"]);
      if (url !== null) prUrl = url;
      const messages = parseMessages(data.messages);
      if (messages.length > 0) terminalMessages = messages;
      const reportLabel = firstString(data, ["reportLabel"]);
      if (reportLabel !== null) terminalReportLabel = reportLabel;
      status = "merged";
      endedAt = event.ts;
      reason = typeof data.reason === "string" ? data.reason : null;
    } else if (event.kind === "item.needs-you") {
      const messages = parseMessages(data.messages);
      if (messages.length > 0) terminalMessages = messages;
      const reportLabel = firstString(data, ["reportLabel"]);
      if (reportLabel !== null) terminalReportLabel = reportLabel;
      if (data.falseAlarm === true) falseAlarm = true;
      status = "needs-you";
      endedAt = event.ts;
      reason = typeof data.reason === "string" ? data.reason : null;
    }
  }

  const messages = handoffMessages.length > 0 ? handoffMessages : terminalMessages;
  const firstMessage = messages[0];
  const rule = handoffRule ?? lessonRule ?? "";
  const file = handoffFile ?? lessonFile ?? guardFile ?? itemId;
  const files = mergedFiles.length > 0 ? mergedFiles : guardFiles.length > 0 ? guardFiles : [file];
  const pr = prNumber !== null && prUrl !== null ? { number: prNumber, url: prUrl } : null;
  return {
    key: `${run.runId}/${itemId}`,
    runId: run.runId,
    itemId,
    repo: repoName,
    rule,
    reportLabel: handoffReportLabel ?? terminalReportLabel,
    file,
    files,
    line: firstMessage !== undefined && firstMessage.line > 0 ? firstMessage.line : null,
    says: firstMessage !== undefined ? firstMessage.message : null,
    findings: messages.length,
    issueKey,
    status,
    startedAt: startedAt ?? runStartedAt(run.events, [], run.runId) ?? "",
    endedAt,
    attempts,
    pr,
    proof,
    falseAlarm,
    reason,
    failedStep: status === "merged" ? null : failedStep,
    steps: buildSteps(events, itemId)
  };
}

function buildJobs(run: RawRun, repoName: string): JobView[] {
  const itemIds: string[] = [];
  const seen = new Set<string>();
  for (const event of run.events) {
    if (typeof event.itemId !== "string" || event.itemId === "") continue;
    if (seen.has(event.itemId)) continue;
    seen.add(event.itemId);
    itemIds.push(event.itemId);
  }
  return itemIds.map((itemId) => buildJob(run, repoName, itemId));
}

function nightStartedAt(kind: "shift" | "run", shiftEvents: ShiftLine[], runs: RawRun[]): string {
  if (kind === "shift") {
    const started = shiftEvents.find((line) => line.kind === "shift.started");
    if (started !== undefined) return started.ts;
    const firstShift = shiftEvents[0];
    if (firstShift !== undefined) return firstShift.ts;
    for (const run of runs) {
      const first = run.events[0];
      if (first !== undefined) return first.ts;
    }
    return "";
  }
  const run = runs[0];
  if (run === undefined) return "";
  const crewStarted = run.events.find((event) => event.kind === "crew.started");
  if (crewStarted !== undefined) return crewStarted.ts;
  return run.events[0]?.ts ?? "";
}

function shiftPlannedEnd(shiftEvents: ShiftLine[]): string | null {
  const started = shiftEvents.find((line) => line.kind === "shift.started");
  if (started === undefined) return null;
  const data = started.data ?? {};
  return typeof data.nightEnd === "string" ? data.nightEnd : null;
}

function shiftPlannedRepos(shiftEvents: ShiftLine[]): string[] {
  const started = shiftEvents.find((line) => line.kind === "shift.started");
  if (started === undefined) return [];
  const data = started.data ?? {};
  const targets = data.targets;
  if (!Array.isArray(targets)) return [];
  const repos: string[] = [];
  for (const entry of targets) {
    let value: string | null = null;
    if (typeof entry === "string") value = entry;
    else if (isRecord(entry) && typeof entry.repo === "string") value = entry.repo;
    if (value === null) continue;
    const name = lastPart(value);
    if (name !== "") repos.push(name);
  }
  return repos;
}

function shiftFinished(shiftEvents: ShiftLine[]): { finishedAt: string | null; finishReason: string | null } {
  let last: ShiftLine | null = null;
  for (const line of shiftEvents) {
    if (line.kind === "shift.started" || line.kind === "shift.resumed" || line.kind === "shift.finished") {
      last = line;
    }
  }
  if (last === null || last.kind !== "shift.finished") return { finishedAt: null, finishReason: null };
  const data = last.data ?? {};
  return { finishedAt: last.ts, finishReason: typeof data.reason === "string" ? data.reason : null };
}

function runFinished(events: LedgerEvent[]): { finishedAt: string | null; finishReason: string | null } {
  let last: LedgerEvent | null = null;
  for (const event of events) {
    if (event.kind === "crew.started" || event.kind === "crew.resumed" || event.kind === "crew.stopped") {
      last = event;
    }
  }
  if (last === null || last.kind !== "crew.stopped") return { finishedAt: null, finishReason: null };
  const data = eventData(last);
  return { finishedAt: last.ts, finishReason: typeof data.reason === "string" ? data.reason : null };
}

function newestTs(shiftEvents: ShiftLine[], runs: RawRun[]): string {
  let newest: string | null = null;
  let newestMs = -Infinity;
  const consider = (ts: string): void => {
    const ms = Date.parse(ts);
    if (ms > newestMs) {
      newestMs = ms;
      newest = ts;
    }
  };
  for (const line of shiftEvents) consider(line.ts);
  for (const run of runs) for (const event of run.events) consider(event.ts);
  return newest ?? "";
}

function runRestarts(events: LedgerEvent[]): { stoppedAt: string; backAt: string }[] {
  const restarts: { stoppedAt: string; backAt: string }[] = [];
  let previousCrewKind: string | null = null;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (event.kind !== "crew.started" && event.kind !== "crew.resumed" && event.kind !== "crew.stopped") {
      continue;
    }
    if (event.kind === "crew.resumed" && previousCrewKind !== "crew.stopped") {
      restarts.push({ stoppedAt: stoppedAtBefore(events, index), backAt: event.ts });
    }
    previousCrewKind = event.kind;
  }
  return restarts;
}

function newestTsBefore(shiftEvents: ShiftLine[], runs: RawRun[], ts: string): string | null {
  const limit = Date.parse(ts);
  let newest: string | null = null;
  let newestMs = -Infinity;
  const consider = (candidate: string): void => {
    const ms = Date.parse(candidate);
    if (ms < limit && ms > newestMs) {
      newestMs = ms;
      newest = candidate;
    }
  };
  for (const line of shiftEvents) consider(line.ts);
  for (const run of runs) for (const event of run.events) consider(event.ts);
  return newest;
}

function isBetween(ts: string, start: string, end: string): boolean {
  const value = Date.parse(ts);
  return value >= Date.parse(start) && value <= Date.parse(end);
}

function shiftRestarts(shiftEvents: ShiftLine[], runs: RawRun[]): { stoppedAt: string; backAt: string }[] {
  const restarts: { stoppedAt: string; backAt: string }[] = [];
  const shiftResumes: string[] = [];
  for (let index = 0; index < shiftEvents.length; index += 1) {
    const line = shiftEvents[index];
    if (line === undefined || line.kind !== "shift.resumed") continue;
    shiftResumes.push(line.ts);
    const previous = index > 0 ? shiftEvents[index - 1] : undefined;
    if (previous !== undefined && previous.kind === "shift.finished") continue;
    const stoppedAt = newestTsBefore(shiftEvents, runs, line.ts) ?? line.ts;
    restarts.push({ stoppedAt, backAt: line.ts });
  }
  for (const run of runs) {
    for (const restart of runRestarts(run.events)) {
      const belongs = shiftResumes.some((ts) => isBetween(ts, restart.stoppedAt, restart.backAt));
      if (!belongs) restarts.push(restart);
    }
  }
  restarts.sort((a, b) => Date.parse(a.backAt) - Date.parse(b.backAt));
  return restarts;
}

function buildRestarts(raw: RawNight, shiftEvents: ShiftLine[], runs: RawRun[]): RestartView[] {
  const allRunEvents = runs.flatMap((run) => run.events);
  let restarts: { stoppedAt: string; backAt: string }[];
  if (raw.kind === "shift") {
    restarts = shiftRestarts(shiftEvents, runs);
  } else {
    restarts = runs[0] === undefined ? [] : runRestarts(runs[0].events);
    restarts.sort((a, b) => Date.parse(a.backAt) - Date.parse(b.backAt));
  }
  return restarts.map((restart) => {
    const backMs = Date.parse(restart.backAt);
    const stepsAfter = allRunEvents.filter(
      (event) => event.kind === "step.finished" && Date.parse(event.ts) > backMs
    ).length;
    return {
      key: restart.backAt,
      stoppedAt: restart.stoppedAt,
      backAt: restart.backAt,
      stepsAfter
    };
  });
}

function repeatedSteps(raw: RawNight, runs: RawRun[]): number | null {
  if (raw.unreadable > 0) return null;
  let total = 0;
  let anySteps = false;
  for (const run of runs) {
    const repeated = extractRepeated(run.events);
    if (repeated !== null) {
      anySteps = true;
      for (const entry of repeated) total += entry.count - 1;
    }
    const mergedCounts = new Map<string, number>();
    for (const event of run.events) {
      if (event.kind !== "item.merged") continue;
      if (typeof event.itemId !== "string" || event.itemId === "") continue;
      mergedCounts.set(event.itemId, (mergedCounts.get(event.itemId) ?? 0) + 1);
    }
    for (const count of mergedCounts.values()) {
      if (count > 1) total += count - 1;
    }
  }
  return anySteps ? total : null;
}

function extractSwitches(runs: RawRun[]): ModelSwitchView[] {
  const switches: ModelSwitchView[] = [];
  for (const run of runs) {
    for (const event of run.events) {
      if (event.kind !== "model.switch") continue;
      const data = eventData(event);
      switches.push({
        ts: event.ts,
        role: firstString(data, ["role"]) ?? "model",
        from: firstString(data, ["from"]) ?? "main",
        to: firstString(data, ["to"]) ?? "main",
        reason: firstString(data, ["reason"]) ?? ""
      });
    }
  }
  switches.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  return switches;
}

function extractCredits(runs: RawRun[]): NightView["credits"] {
  const events = runs
    .flatMap((run) => run.events)
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const alerts: CreditAlertView[] = [];
  const outages: CreditOutageView[] = [];
  let open: CreditOutageView | null = null;
  for (const event of events) {
    const data = eventData(event);
    if (event.kind === "credits.low") {
      const estimate = firstNumber(data, ["estimate"]);
      if (estimate !== null) {
        const missing = firstNumber(data, ["missingCosts"]);
        alerts.push({
          ts: event.ts,
          estimate,
          missingCosts: missing !== null ? missing > 0 : data.missingCosts === true,
          currency: firstString(data, ["currency"]) ?? "INR"
        });
      }
      continue;
    }
    if (event.kind === "service.waiting" && firstString(data, ["service"]) === "credits") {
      const waitMs = firstNumber(data, ["waitMs", "delayMs"]) ?? 0;
      if (open === null) {
        open = { startedAt: event.ts, recoveredAt: null, waitedMs: Math.max(0, waitMs), waits: 1 };
        outages.push(open);
      } else {
        open.waitedMs += Math.max(0, waitMs);
        open.waits += 1;
      }
      continue;
    }
    if (event.kind === "service.recovered" && firstString(data, ["service"]) === "credits") {
      if (open !== null) {
        open.recoveredAt = event.ts;
        const waitedMs = firstNumber(data, ["waitedMs"]);
        if (waitedMs !== null) open.waitedMs = Math.max(0, waitedMs);
        const waits = firstNumber(data, ["waits"]);
        if (waits !== null) open.waits = waits;
        open = null;
      }
    }
  }
  return { alerts, outages };
}

export function buildView(raw: RawNight, until?: string): NightView | null {
  const shiftEvents = raw.shiftEvents.filter((line) => withinUntil(line.ts, until));
  const runs: RawRun[] = raw.runs.map((run) => ({
    ...run,
    events: run.events.filter((event) => withinUntil(event.ts, until))
  }));
  const totalLines = shiftEvents.length + runs.reduce((sum, run) => sum + run.events.length, 0);
  if (totalLines === 0) return null;

  const contexts = runs.map((run) => {
    const name = crewStartedRepo(run.events) ?? shiftRepoForRun(shiftEvents, run.runId) ?? run.runId;
    const config = readConfig(run.configPath, name);
    return { run, name, config };
  });
  const repos = contexts.map(({ run, name, config }) => buildRepo(run, name, config, shiftEvents));
  const jobs = contexts.flatMap(({ run, name }) => buildJobs(run, name));
  const finished = raw.kind === "shift" ? shiftFinished(shiftEvents) : runFinished(runs[0]?.events ?? []);
  const plannedRepos =
    raw.kind === "shift" ? shiftPlannedRepos(shiftEvents) : contexts.map((context) => context.name);

  return {
    id: raw.id,
    dir: raw.dir,
    kind: raw.kind,
    startedAt: nightStartedAt(raw.kind, shiftEvents, runs),
    plannedEnd: raw.kind === "shift" ? shiftPlannedEnd(shiftEvents) : null,
    plannedRepos,
    finishedAt: finished.finishedAt,
    finishReason: finished.finishReason,
    lastEventAt: newestTs(shiftEvents, runs),
    repos,
    jobs,
    restarts: buildRestarts(raw, shiftEvents, runs),
    credits: extractCredits(runs),
    switches: extractSwitches(runs),
    triage: triageCountsFromEvents(runs.flatMap((run) => run.events)),
    repeatedSteps: repeatedSteps(raw, runs),
    unreadableLines: raw.unreadable
  };
}

export function readHeadline(dir: string, finishedAt: string): string | null {
  const path = join(dir, "MORNING.md");
  let mtimeMs: number;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    return null;
  }
  const finishedMs = Date.parse(finishedAt);
  if (Number.isFinite(finishedMs) && mtimeMs < finishedMs - 5000) return null;
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  let titleIndex = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (/^#\s+/.test(lines[index] ?? "")) {
      titleIndex = index;
      break;
    }
  }
  if (titleIndex === -1) return null;
  let index = titleIndex + 1;
  while (index < lines.length && (lines[index] ?? "").trim() === "") index += 1;
  if (index >= lines.length) return null;
  const paragraphLines: string[] = [];
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line.trim() === "") break;
    paragraphLines.push(line.trim());
    index += 1;
  }
  if (paragraphLines.length === 0) return null;
  let text = paragraphLines.join(" ");
  text = text.replace(/\[([^[\]]*)\]\([^()]*\)/g, "$1");
  text = text.replace(/`/g, "");
  text = text.replace(/\s+/g, " ").trim();
  return text === "" ? null : text;
}
