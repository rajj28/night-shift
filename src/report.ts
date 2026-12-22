import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { openLedger } from "./ledger.ts";
import { collectBugsProven, renderBugsProven } from "./proof.ts";
import type { LedgerEvent } from "./types.ts";

const NOT_RECORDED = "not recorded";

interface MergedItem {
  itemId: string;
  prNumber: number | null;
  prUrl: string | null;
  gateUrl: string | null;
}

interface NeedsYouItem {
  itemId: string;
  reason: string;
  repro: string;
  links?: string[];
}

interface Failure {
  itemId: string;
  attempt: number | null;
  step: string;
  detail: string;
}

interface RepeatedWork {
  itemId: string;
  attempt: number;
  step: string;
  count: number;
}

interface UsageTotals {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costInr: number | null;
}

interface SonarCounts {
  before: number | null;
  after: number | null;
  beforeAll: number | null;
  afterAll: number | null;
  closedByMergedFixes: number | null;
  sources: string | null;
}

interface ServiceWait {
  service: string;
  count: number;
  totalMs: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstString(data: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = data[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return null;
}

function firstNumber(data: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = data[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}

function eventData(event: { data?: unknown }): Record<string, unknown> {
  return isRecord(event.data) ? event.data : {};
}

function extractMerged(events: LedgerEvent[]): MergedItem[] {
  const merged = new Map<string, MergedItem>();
  for (const event of events) {
    if (event.kind !== "item.merged") continue;
    const data = eventData(event);
    const pr = isRecord(data.pr) ? data.pr : {};
    const gate = isRecord(data.gate) ? data.gate : {};
    const itemId = event.itemId ?? "unknown";
    merged.set(itemId, {
      itemId,
      prNumber: firstNumber(data, ["prNumber", "number"]) ?? firstNumber(pr, ["number"]),
      prUrl: firstString(data, ["prUrl", "pullRequestUrl"]) ?? firstString(pr, ["url"]),
      gateUrl: firstString(data, ["gateUrl", "gateLink", "checkUrl"]) ?? firstString(gate, ["url"])
    });
  }
  return [...merged.values()];
}

function extractNeedsYou(events: LedgerEvent[], runId: string): NeedsYouItem[] {
  const needsYou = new Map<string, NeedsYouItem>();
  for (const event of events) {
    if (event.kind !== "item.needs-you") continue;
    const data = eventData(event);
    const itemId = event.itemId ?? "unknown";
    const reason = firstString(data, ["reason", "message"]) ?? NOT_RECORDED;
    const rawRepro = firstString(data, ["repro", "reproCommand", "command"]);
    const repro = rawRepro === null ? `node src/cli.ts resume ${runId}` : rawRepro.replace(/\s+/g, " ").trim();
    needsYou.set(itemId, { itemId, reason, repro });
  }
  return [...needsYou.values()];
}

function extractFailures(events: LedgerEvent[]): Failure[] {
  const failures: Failure[] = [];
  for (const event of events) {
    const data = eventData(event);
    if (event.kind === "step.finished") {
      const error = firstString(data, ["error", "reason"]);
      const findings = Array.isArray(data.findings)
        ? data.findings.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
        : [];
      const failed = data.ok === false || error !== null || findings.length > 0;
      if (!failed) continue;
      const detail = error ?? (findings.length > 0 ? findings.join("; ") : "step failed");
      failures.push({
        itemId: event.itemId ?? "unknown",
        attempt: typeof event.attempt === "number" ? event.attempt : null,
        step: event.step ?? "unknown",
        detail: detail.replace(/\s+/g, " ").trim()
      });
    } else if (event.kind === "crew.stopped" || event.kind === "crew.start-failed") {
      const error = firstString(data, ["error"]);
      if (error !== null) {
        failures.push({
          itemId: event.itemId ?? "run",
          attempt: null,
          step: event.kind,
          detail: error.replace(/\s+/g, " ").trim()
        });
      }
    }
  }
  return failures;
}

function extractLessons(events: LedgerEvent[]): string[] {
  const seen = new Set<string>();
  const lessons: string[] = [];
  for (const event of events) {
    if (event.kind !== "lesson.saved") continue;
    const data = eventData(event);
    const content = firstString(data, ["content", "reason"]);
    if (content === null) continue;
    const key = firstString(data, ["lessonId"]) ?? content;
    if (seen.has(key)) continue;
    seen.add(key);
    lessons.push(content);
  }
  return lessons;
}

function extractRepeated(events: LedgerEvent[]): RepeatedWork[] | null {
  const counts = new Map<string, RepeatedWork>();
  let complete = 0;
  for (const event of events) {
    if (event.kind !== "step.finished") continue;
    if (event.itemId === undefined || typeof event.attempt !== "number" || event.step === undefined) continue;
    complete += 1;
    const key = `${event.itemId}\u0000${event.attempt}\u0000${event.step}`;
    const existing = counts.get(key);
    if (existing !== undefined) existing.count += 1;
    else counts.set(key, { itemId: event.itemId, attempt: event.attempt, step: event.step, count: 1 });
  }
  if (complete === 0) return null;
  return [...counts.values()]
    .filter((entry) => entry.count > 1)
    .sort((a, b) => a.itemId.localeCompare(b.itemId) || a.attempt - b.attempt || a.step.localeCompare(b.step));
}

function countCrashes(events: LedgerEvent[]): number | null {
  const hasCrew = events.some(
    (event) =>
      event.kind === "crew.started" ||
      event.kind === "crew.resumed" ||
      event.kind === "crew.start-failed" ||
      event.kind === "crew.stopped"
  );
  if (!hasCrew) return null;
  return events.filter((event) => event.kind === "crew.resumed").length;
}

function computeHours(events: LedgerEvent[]): number | null {
  const times: number[] = [];
  for (const event of events) {
    const ms = Date.parse(event.ts);
    if (Number.isFinite(ms)) times.push(ms);
  }
  if (times.length === 0) return null;
  const min = Math.min(...times);
  const max = Math.max(...times);
  return Math.max(0, max - min) / 3_600_000;
}

function extractUsage(event: LedgerEvent): UsageTotals | null {
  const data = eventData(event);
  const usage = data.usage;
  if (!isRecord(usage)) return null;
  const inputTokens = usage.inputTokens;
  const cachedInputTokens = usage.cachedInputTokens;
  const outputTokens = usage.outputTokens;
  if (
    typeof inputTokens !== "number" ||
    !Number.isFinite(inputTokens) ||
    typeof cachedInputTokens !== "number" ||
    !Number.isFinite(cachedInputTokens) ||
    typeof outputTokens !== "number" ||
    !Number.isFinite(outputTokens)
  ) {
    return null;
  }
  const costInr = typeof usage.costInr === "number" && Number.isFinite(usage.costInr) ? usage.costInr : null;
  return { inputTokens, cachedInputTokens, outputTokens, costInr };
}

function sumUsage(events: LedgerEvent[]): UsageTotals | null {
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let costInr = 0;
  let count = 0;
  let allCostsRecorded = true;
  for (const event of events) {
    const usage = extractUsage(event);
    if (usage === null) continue;
    count += 1;
    inputTokens += usage.inputTokens;
    cachedInputTokens += usage.cachedInputTokens;
    outputTokens += usage.outputTokens;
    if (usage.costInr === null) allCostsRecorded = false;
    else costInr += usage.costInr;
  }
  if (count === 0) return null;
  return { inputTokens, cachedInputTokens, outputTokens, costInr: allCostsRecorded ? costInr : null };
}

function extractServiceWaits(events: LedgerEvent[]): ServiceWait[] {
  const waits = new Map<string, ServiceWait>();
  for (const event of events) {
    if (event.kind !== "service.waiting") continue;
    const data = eventData(event);
    const service = firstString(data, ["service"]) ?? "unknown";
    const waitMs = firstNumber(data, ["waitMs", "delayMs"]) ?? 0;
    const existing = waits.get(service);
    if (existing === undefined) {
      waits.set(service, { service, count: 1, totalMs: Math.max(0, waitMs) });
    } else {
      existing.count += 1;
      existing.totalMs += Math.max(0, waitMs);
    }
  }
  return [...waits.values()].sort((a, b) => a.service.localeCompare(b.service));
}

function extractSonar(events: LedgerEvent[]): SonarCounts {
  let before: number | null = null;
  let after: number | null = null;
  let beforeAll: number | null = null;
  let afterAll: number | null = null;
  let closedByMergedFixes: number | null = null;
  let sources: string | null = null;
  for (const event of events) {
    const data = eventData(event);
    const directBefore = firstNumber(data, ["sonarBefore", "sonarIssuesBefore"]);
    if (directBefore !== null && before === null) before = directBefore;
    const directAfter = firstNumber(data, ["sonarAfter", "sonarIssuesAfter"]);
    if (directAfter !== null) after = directAfter;
    const directBeforeAll = firstNumber(data, ["sonarBeforeAll", "sonarAllBefore", "sonarIssuesBeforeAll"]);
    if (directBeforeAll !== null && beforeAll === null) beforeAll = directBeforeAll;
    const directAfterAll = firstNumber(data, ["sonarAfterAll", "sonarAllAfter", "sonarIssuesAfterAll"]);
    if (directAfterAll !== null) afterAll = directAfterAll;
    const directClosed = firstNumber(data, [
      "sonarClosedByMergedFixes",
      "closedByMergedFixes",
      "sonarClosedIssues"
    ]);
    if (directClosed !== null) closedByMergedFixes = directClosed;
    const directSources = firstString(data, ["sonarSources", "sources"]);
    if (directSources !== null && sources === null) sources = directSources;
    const sonar = data.sonar;
    if (isRecord(sonar)) {
      const nestedBefore = firstNumber(sonar, ["before"]);
      if (nestedBefore !== null && before === null) before = nestedBefore;
      const nestedAfter = firstNumber(sonar, ["after"]);
      if (nestedAfter !== null) after = nestedAfter;
      const nestedBeforeAll = firstNumber(sonar, ["beforeAll"]);
      if (nestedBeforeAll !== null && beforeAll === null) beforeAll = nestedBeforeAll;
      const nestedAfterAll = firstNumber(sonar, ["afterAll"]);
      if (nestedAfterAll !== null) afterAll = nestedAfterAll;
      const nestedClosed = firstNumber(sonar, ["closedByMergedFixes"]);
      if (nestedClosed !== null) closedByMergedFixes = nestedClosed;
      const nestedSources = firstString(sonar, ["sources"]);
      if (nestedSources !== null && sources === null) sources = nestedSources;
    }
    if (event.kind === "crew.started") {
      const startedCount = firstNumber(data, ["sonarIssues", "sonarCount"]);
      if (startedCount !== null && before === null) before = startedCount;
      const startedAll = firstNumber(data, ["sonarIssuesAll", "sonarAll"]);
      if (startedAll !== null && beforeAll === null) beforeAll = startedAll;
    }
    if (event.kind === "crew.stopped") {
      const stoppedCount = firstNumber(data, ["sonarIssues", "sonarCount"]);
      if (stoppedCount !== null) after = stoppedCount;
      const stoppedAll = firstNumber(data, ["sonarIssuesAll", "sonarAll"]);
      if (stoppedAll !== null) afterAll = stoppedAll;
    }
  }
  return { before, after, beforeAll, afterAll, closedByMergedFixes, sources };
}

function sonarMismatchSentence(sonar: SonarCounts): string | null {
  const before = sonar.before ?? sonar.beforeAll;
  const after = sonar.after ?? sonar.afterAll;
  const closed = sonar.closedByMergedFixes;
  if (before === null || after === null || closed === null) return null;
  const diff = before - after;
  if (diff === closed) return null;
  return `Before minus after (${diff}) differs from issues closed by merged fixes (${closed}).`;
}

function renderSonarSection(sonar: SonarCounts): string {
  const sources = sonar.sources ?? NOT_RECORDED;
  const lines = [
    `- Open issues in ${sources} (all rules): before ${formatCount(sonar.beforeAll)}, after ${formatCount(sonar.afterAll)}`,
    `- Open issues in ${sources} (allowed rules only): before ${formatCount(sonar.before)}, after ${formatCount(sonar.after)}`,
    `- Issues closed by merged fixes: ${formatCount(sonar.closedByMergedFixes)}`
  ];
  const mismatch = sonarMismatchSentence(sonar);
  if (mismatch !== null) lines.push("", mismatch);
  return lines.join("\n");
}

function formatCount(value: number | null): string {
  return value === null ? NOT_RECORDED : String(value);
}

function formatHours(hours: number | null): string {
  return hours === null ? NOT_RECORDED : `${hours.toFixed(2)} h`;
}

function formatCost(cost: number | null): string {
  return cost === null ? NOT_RECORDED : `${cost.toFixed(2)} INR`;
}

function formatTokens(value: number | null): string {
  return value === null ? NOT_RECORDED : String(value);
}

function formatPr(item: MergedItem): string {
  if (item.prUrl !== null) {
    const label = item.prNumber === null ? "PR" : `#${item.prNumber}`;
    return `[${label}](${item.prUrl})`;
  }
  if (item.prNumber !== null) return `#${item.prNumber} (link ${NOT_RECORDED})`;
  return NOT_RECORDED;
}

function renderMerged(items: MergedItem[]): string {
  if (items.length === 0) return "None recorded.";
  return items
    .map((item) => {
      const gate = item.gateUrl === null ? `gate: ${NOT_RECORDED}` : `gate: [link](${item.gateUrl})`;
      return `- \`${item.itemId}\` — PR ${formatPr(item)}; ${gate}`;
    })
    .join("\n");
}

function renderNeedsYou(items: NeedsYouItem[]): string {
  if (items.length === 0) return "None recorded.";
  return items
    .map((item) => `- \`${item.itemId}\` — reason: ${item.reason}\n  Repro: \`${item.repro}\``)
    .join("\n");
}

function renderFailures(failures: Failure[]): string {
  if (failures.length === 0) return "None recorded.";
  return failures
    .map((failure) => {
      const attempt = failure.attempt === null ? NOT_RECORDED : String(failure.attempt);
      return `- \`${failure.itemId}\` attempt ${attempt} step \`${failure.step}\`: ${failure.detail}`;
    })
    .join("\n");
}

function renderLessons(lessons: string[]): string {
  if (lessons.length === 0) return "None recorded.";
  return lessons.map((lesson) => `- ${lesson}`).join("\n");
}

function renderServiceWaits(waits: ServiceWait[]): string {
  if (waits.length === 0) return "None recorded.";
  return waits
    .map((wait) => {
      const label = wait.count === 1 ? "wait" : "waits";
      const minutes = (wait.totalMs / 60_000).toFixed(2);
      return `- ${wait.service}: ${wait.count} ${label}, ${minutes} min`;
    })
    .join("\n");
}

function renderRepeated(repeated: RepeatedWork[] | null): string {
  if (repeated === null) return NOT_RECORDED;
  if (repeated.length === 0) return "None recorded.";
  return repeated
    .map((entry) => `- \`${entry.itemId}\` attempt ${entry.attempt} step \`${entry.step}\`: ${entry.count} step.finished events`)
    .join("\n");
}

function resolveRunId(events: LedgerEvent[], runDir: string): string {
  for (const event of events) {
    if (typeof event.runId === "string" && event.runId.trim() !== "") return event.runId;
  }
  return basename(runDir);
}

function buildMorningReport(runDir: string, events: LedgerEvent[]): string {
  const runId = resolveRunId(events, runDir);
  const merged = extractMerged(events);
  const needsYou = extractNeedsYou(events, runId);
  const failures = extractFailures(events);
  const serviceWaits = extractServiceWaits(events);
  const lessons = extractLessons(events);
  const repeated = extractRepeated(events);
  const crashes = countCrashes(events);
  const hours = computeHours(events);
  const usage = sumUsage(events);
  const sonar = extractSonar(events);
  const hasEvents = events.length > 0;
  const mergedCount = hasEvents ? merged.length : null;
  const needsYouCount = hasEvents ? needsYou.length : null;

  const summaryBefore = sonar.before ?? sonar.beforeAll;
  const summaryAfter = sonar.after ?? sonar.afterAll;
  const summary = [
    `Run ${runId}: merged ${formatCount(mergedCount)}, needs you ${formatCount(needsYouCount)}, crashes survived ${formatCount(crashes)}.`,
    `Sonar issues: before ${formatCount(summaryBefore)}, after ${formatCount(summaryAfter)}.`,
    `Unattended ${formatHours(hours)}; tokens ${formatTokens(usage?.inputTokens ?? null)} in / ${formatTokens(usage?.cachedInputTokens ?? null)} cached / ${formatTokens(usage?.outputTokens ?? null)} out; cost ${formatCost(usage?.costInr ?? null)}.`
  ].join("\n");
  const proofSection = renderBugsProven(events);

  const parts = [`# Morning report — ${runId}`, "", summary, ""];
  if (proofSection !== "") parts.push(proofSection, "");
  parts.push(
    "## Merged",
    renderMerged(merged),
    "",
    "## Needs you",
    renderNeedsYou(needsYou),
    "",
    "## What went wrong",
    renderFailures(failures),
    "",
    "## Service waits",
    renderServiceWaits(serviceWaits),
    "",
    "## Lessons learned tonight",
    renderLessons(lessons),
    "",
    "## Sonar issues",
    renderSonarSection(sonar),
    "",
    "## Tokens and cost",
    `- Input tokens: ${formatTokens(usage?.inputTokens ?? null)}`,
    `- Cached input tokens: ${formatTokens(usage?.cachedInputTokens ?? null)}`,
    `- Output tokens: ${formatTokens(usage?.outputTokens ?? null)}`,
    `- Cost: ${formatCost(usage?.costInr ?? null)}`,
    "",
    "## Hours unattended",
    `- ${formatHours(hours)}`,
    "",
    "## Crashes survived",
    `- ${formatCount(crashes)}`,
    "",
    "## Work repeated",
    renderRepeated(repeated),
    ""
  );
  return parts.join("\n");
}

/** Write runs/<runId>/MORNING.md from the run ledger and return its markdown. */
export function writeMorningReport(runDir: string): string {
  const events = openLedger(runDir).read();
  const markdown = buildMorningReport(runDir, events);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "MORNING.md"), markdown, "utf8");
  return markdown;
}

interface ShiftEvent {
  ts: string;
  kind: string;
  shiftId?: string;
  target?: string;
  runId?: string;
  data?: unknown;
}

interface ShiftTargetInfo {
  repo: string;
  runId: string;
  runDir: string;
}

function readJsonLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "");
  const result: T[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    try {
      result.push(JSON.parse(line) as T);
    } catch (error) {
      if (index !== lines.length - 1) throw error;
    }
  }
  return result;
}

function readShiftEvents(shiftDir: string): ShiftEvent[] {
  return readJsonLines<ShiftEvent>(join(shiftDir, "shift.jsonl"));
}

function readTargetLedger(runDir: string): LedgerEvent[] {
  return readJsonLines<LedgerEvent>(join(runDir, "ledger.jsonl"));
}

function resolveShiftId(events: ShiftEvent[], shiftDir: string): string {
  for (const event of events) {
    if (typeof event.shiftId === "string" && event.shiftId.trim() !== "") return event.shiftId;
  }
  return basename(shiftDir);
}

function shiftTargets(events: ShiftEvent[]): ShiftTargetInfo[] {
  const started = events.find((event) => event.kind === "shift.started");
  const data = started === undefined ? {} : eventData(started);
  const rawTargets = Array.isArray(data.targets) ? data.targets : [];
  const targets: ShiftTargetInfo[] = [];
  const seen = new Set<string>();
  for (const raw of rawTargets) {
    if (!isRecord(raw)) continue;
    const repo = typeof raw.repo === "string" ? raw.repo : "";
    const runId = typeof raw.runId === "string" ? raw.runId : "";
    const runDir = typeof raw.runDir === "string" ? raw.runDir : "";
    if (repo === "" || runId === "" || runDir === "" || seen.has(repo)) continue;
    seen.add(repo);
    targets.push({ repo, runId, runDir });
  }
  if (targets.length > 0) return targets;
  for (const event of events) {
    if (event.kind !== "target.started") continue;
    const targetData = eventData(event);
    const repo = event.target ?? (typeof targetData.repo === "string" ? targetData.repo : "");
    const runId = event.runId ?? (typeof targetData.runId === "string" ? targetData.runId : "");
    const runDir = typeof targetData.runDir === "string" ? targetData.runDir : "";
    if (repo === "" || runId === "" || runDir === "" || seen.has(repo)) continue;
    seen.add(repo);
    targets.push({ repo, runId, runDir });
  }
  return targets;
}

function linksForItem(events: LedgerEvent[], itemId: string): string[] {
  const links: string[] = [];
  const seen = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value === "string" && /^https?:\/\//i.test(value) && !seen.has(value)) {
      seen.add(value);
      links.push(value);
    }
  };
  for (const event of events) {
    if (event.itemId !== itemId) continue;
    const data = eventData(event);
    add(data.prUrl);
    add(data.pullRequestUrl);
    add(data.gateUrl);
    add(data.checkUrl);
    add(data.url);
    const pr = isRecord(data.pr) ? data.pr : {};
    add(pr.url);
    const gate = isRecord(data.gate) ? data.gate : {};
    add(gate.url);
  }
  return links;
}

function linkFromData(data: Record<string, unknown>): string {
  for (const key of ["prUrl", "pullRequestUrl", "gateUrl", "checkUrl", "url", "html_url"]) {
    const value = data[key];
    if (typeof value === "string" && /^https?:\/\//i.test(value)) return value;
  }
  for (const key of ["pr", "gate"]) {
    const nested = data[key];
    if (isRecord(nested)) {
      const link = linkFromData(nested);
      if (link !== "") return link;
    }
  }
  return "";
}

interface TargetRetryInfo {
  started: boolean;
  finished: boolean;
  status: string | null;
  merged: number | null;
  needsYou: number | null;
  error: string | null;
}

function extractTargetRetry(shiftEvents: ShiftEvent[], repo: string): TargetRetryInfo | null {
  let started = false;
  let finishedEvent: ShiftEvent | null = null;
  for (const event of shiftEvents) {
    if (event.target !== repo) continue;
    if (event.kind === "target.retry.started") started = true;
    if (event.kind === "target.retry.finished") finishedEvent = event;
  }
  if (!started && finishedEvent === null) return null;
  if (finishedEvent === null) {
    return { started, finished: false, status: null, merged: null, needsYou: null, error: null };
  }
  const data = eventData(finishedEvent);
  const status = firstString(data, ["status"]) ?? (data.ok === false ? "failed" : "finished");
  return {
    started,
    finished: true,
    status,
    merged: firstNumber(data, ["merged"]),
    needsYou: firstNumber(data, ["needsYou"]),
    error: firstString(data, ["error", "reason"])
  };
}

function renderTargetRetry(retry: TargetRetryInfo | null): string | null {
  if (retry === null) return null;
  if (!retry.finished) return "- Tried again: started, outcome not recorded";
  if (retry.status === "failed") {
    return `- Tried again: failed${retry.error === null ? "" : ` (${retry.error})`}`;
  }
  const parts: string[] = [];
  if (retry.merged !== null) parts.push(`merged ${retry.merged}`);
  if (retry.needsYou !== null) parts.push(`needs you ${retry.needsYou}`);
  return `- Tried again: finished${parts.length === 0 ? "" : ` (${parts.join(", ")})`}`;
}

function buildShiftMorningReport(shiftDir: string, shiftEvents: ShiftEvent[]): string {
  const shiftId = resolveShiftId(shiftEvents, shiftDir);
  const targets = shiftTargets(shiftEvents);
  const merged: MergedItem[] = [];
  const needsYou: NeedsYouItem[] = [];
  const failures: Failure[] = [];
  const repeated: RepeatedWork[] = [];
  const sonarSections: string[] = [];
  const bugsLines: string[] = [];
  let provenCount = 0;
  let hasProofResults = false;
  const allTimes: number[] = [];
  let totalEvents = 0;
  let crashesSum = 0;
  let crashesMissing = false;
  let usageInput = 0;
  let usageCached = 0;
  let usageOutput = 0;
  let usageCost = 0;
  let usageCount = 0;
  let usageCostMissing = false;
  for (const target of targets) {
    const events = readTargetLedger(target.runDir);
    totalEvents += events.length;
    for (const event of events) {
      const ms = Date.parse(event.ts);
      if (Number.isFinite(ms)) allTimes.push(ms);
    }
    for (const item of extractMerged(events)) {
      merged.push({ ...item, itemId: `${target.repo}/${item.itemId}` });
    }
    for (const item of extractNeedsYou(events, target.runId)) {
      needsYou.push({
        ...item,
        itemId: `${target.repo}/${item.itemId}`,
        links: linksForItem(events, item.itemId)
      });
    }
    for (const failure of extractFailures(events)) {
      const itemId = failure.itemId === "run" ? target.repo : `${target.repo}/${failure.itemId}`;
      failures.push({ ...failure, itemId });
    }
    const targetRepeated = extractRepeated(events);
    if (targetRepeated !== null) {
      for (const entry of targetRepeated) {
        repeated.push({ ...entry, itemId: `${target.repo}/${entry.itemId}` });
      }
    }
    const crashes = countCrashes(events);
    if (crashes === null) crashesMissing = true;
    else crashesSum += crashes;
    const usage = sumUsage(events);
    if (usage !== null) {
      usageCount += 1;
      usageInput += usage.inputTokens;
      usageCached += usage.cachedInputTokens;
      usageOutput += usage.outputTokens;
      if (usage.costInr === null) usageCostMissing = true;
      else usageCost += usage.costInr;
    }
    const sonar = extractSonar(events);
    const bugs = collectBugsProven(events, target.repo);
    if (bugs.hasResults) hasProofResults = true;
    bugsLines.push(...bugs.lines);
    provenCount += bugs.provenCount;
    const sectionLines = [`## ${target.repo}`, renderSonarSection(sonar)];
    const retryLine = renderTargetRetry(extractTargetRetry(shiftEvents, target.repo));
    if (retryLine !== null) sectionLines.push(retryLine);
    sonarSections.push(sectionLines.join("\n"));
  }
  for (const event of shiftEvents) {
    if (event.kind !== "target.failed") continue;
    const data = eventData(event);
    const error = firstString(data, ["error", "reason"]) ?? NOT_RECORDED;
    failures.push({
      itemId: event.target ?? "target",
      attempt: null,
      step: "target.failed",
      detail: error
    });
  }
  const hasEvents = totalEvents > 0;
  const mergedCount = hasEvents ? merged.length : null;
  const needsYouCount = hasEvents ? needsYou.length : null;
  const crashes = targets.length === 0 ? null : crashesMissing ? null : crashesSum;
  const hours =
    allTimes.length === 0
      ? null
      : Math.max(0, Math.max(...allTimes) - Math.min(...allTimes)) / 3_600_000;
  const usage =
    usageCount === 0
      ? null
      : {
          inputTokens: usageInput,
          cachedInputTokens: usageCached,
          outputTokens: usageOutput,
          costInr: usageCostMissing ? null : usageCost
        };
  const repeatedResult = totalEvents === 0 ? null : repeated;
  const whatWentWrong =
    failures.length === 0
      ? "nothing recorded"
      : `${failures.length} failure${failures.length === 1 ? "" : "s"}`;
  const provenSummary = hasEvents ? provenCount : null;
  const summary = [
    `Merged: ${formatCount(mergedCount)}.`,
    `Needs you: ${formatCount(needsYouCount)}.`,
    `What went wrong: ${whatWentWrong}.`,
    `Bugs proven: ${formatCount(provenSummary)}.`
  ].join("\n");
  const needsYouText =
    needsYou.length === 0
      ? "None recorded."
      : needsYou
          .map((item) => {
            const links =
              item.links === undefined || item.links.length === 0
                ? `link: ${NOT_RECORDED}`
                : `links: ${item.links.map((url) => `[link](${url})`).join(", ")}`;
            return `- \`${item.itemId}\` — reason: ${item.reason}; ${links}\n  Repro: \`${item.repro}\``;
          })
          .join("\n");
  const repeatedText =
    repeatedResult === null
      ? NOT_RECORDED
      : repeatedResult.length === 0
        ? "None recorded."
        : repeatedResult
            .map(
              (entry) =>
                `- \`${entry.itemId}\` attempt ${entry.attempt} step \`${entry.step}\`: ${entry.count} step.finished events`
            )
            .join("\n");
  const proofSection = hasProofResults ? ["## Bugs proven", "", ...bugsLines].join("\n") : "";
  const parts = [`# Morning report — ${shiftId}`, "", summary, ""];
  if (proofSection !== "") parts.push(proofSection, "");
  parts.push(
    "## Needs you",
    needsYouText,
    "",
    "## What went wrong",
    renderFailures(failures),
    "",
    "## Repos",
    sonarSections.length === 0 ? "None recorded." : sonarSections.join("\n\n"),
    "",
    "## Hours unattended",
    `- ${formatHours(hours)}`,
    "",
    "## Crashes survived",
    `- ${formatCount(crashes)}`,
    "",
    "## Work repeated",
    repeatedText,
    "",
    "## Tokens and cost",
    `- Input tokens: ${formatTokens(usage?.inputTokens ?? null)}`,
    `- Cached input tokens: ${formatTokens(usage?.cachedInputTokens ?? null)}`,
    `- Output tokens: ${formatTokens(usage?.outputTokens ?? null)}`,
    `- Cost: ${formatCost(usage?.costInr ?? null)}`,
    ""
  );
  return parts.join("\n");
}

function formatLocalTime(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absolute = Math.abs(offsetMinutes);
  const offset = `${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${offset}`;
}

function describeLedgerEvent(event: LedgerEvent): string {
  const data = eventData(event);
  const item = event.itemId ?? "";
  const attempt = typeof event.attempt === "number" ? ` attempt ${event.attempt}` : "";
  switch (event.kind) {
    case "crew.started":
      return "crew started";
    case "crew.resumed":
      return "crew resumed after a restart";
    case "crew.start-failed": {
      const reason = firstString(data, ["reason", "error"]);
      return reason === null ? "crew failed to start" : `crew failed to start: ${reason}`;
    }
    case "crew.stopped": {
      const reason = firstString(data, ["reason", "error"]);
      return reason === null ? "crew stopped" : `crew stopped: ${reason}`;
    }
    case "step.started":
      return `started ${event.step ?? "step"} for ${item}${attempt}`;
    case "step.finished": {
      const findings = Array.isArray(data.findings)
        ? data.findings.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
        : [];
      const error = firstString(data, ["error", "reason"]);
      const failed = data.ok === false || error !== null || findings.length > 0;
      if (!failed) return `finished ${event.step ?? "step"} for ${item}${attempt}`;
      const detail = error ?? (findings.length > 0 ? findings.join("; ") : "failed");
      return `failed ${event.step ?? "step"} for ${item}${attempt}: ${detail}`;
    }
    case "handoff": {
      const status = firstString(data, ["status"]);
      const reason = firstString(data, ["reason"]);
      const findings = Array.isArray(data.findings)
        ? data.findings.filter((entry): entry is string => typeof entry === "string").join("; ")
        : "";
      let detail = status ?? reason ?? findings;
      if (detail === "" && Object.keys(data).length > 0) {
        detail = Object.entries(data)
          .map(([key, value]) => `${key} ${typeof value === "string" ? value : JSON.stringify(value)}`)
          .join(", ");
      }
      return `handed ${item === "" ? "work" : item} from ${event.agent} to ${event.to ?? "next"}${detail === "" ? "" : `: ${detail}`}`;
    }
    case "item.merged":
      return `merged ${item}`;
    case "item.needs-you": {
      const reason = firstString(data, ["reason"]) ?? NOT_RECORDED;
      return `needs you: ${item} — ${reason}`;
    }
    case "lesson.saved":
      return `saved a lesson for ${item === "" ? "the crew" : item}`;
    case "service.waiting": {
      const service = firstString(data, ["service"]) ?? "service";
      const waitMs = firstNumber(data, ["waitMs", "delayMs"]);
      const reason = firstString(data, ["reason"]);
      return `waiting on ${service}${waitMs === null ? "" : ` for ${waitMs} ms`}${reason === null ? "" : `: ${reason}`}`;
    }
    case "scan.started": {
      const kind = firstString(data, ["scanKind"]) ?? "SonarQube";
      return `started ${kind} scan`;
    }
    case "scan.finished": {
      const kind = firstString(data, ["scanKind"]) ?? "SonarQube";
      const result = firstString(data, ["result"]) ?? (data.ok === true ? "success" : "finished");
      const reason = firstString(data, ["reason"]);
      const settleMs = firstNumber(data, ["settleMs"]);
      const settled = data.settled;
      let settle = "";
      if (settleMs !== null) {
        const seconds = (settleMs / 1000).toFixed(2);
        settle =
          settled === false
            ? `, counts not settled after ${seconds} s`
            : `, settled in ${seconds} s`;
      } else if (settled === false) {
        settle = ", counts not settled";
      }
      return `finished ${kind} scan: ${result}${settle}${reason === null ? "" : ` (${reason})`}`;
    }
    default:
      return event.kind;
  }
}

function describeShiftEvent(event: ShiftEvent): string {
  const data = eventData(event);
  switch (event.kind) {
    case "shift.started":
      return "shift started";
    case "shift.resumed":
      return "shift resumed after a restart";
    case "shift.finished": {
      const reason = firstString(data, ["reason"]);
      return reason === null ? "shift finished" : `shift finished: ${reason}`;
    }
    case "target.started":
      return `started target ${event.target ?? ""}`.trim();
    case "target.finished": {
      const mergedCount = firstNumber(data, ["merged"]);
      const needsYouCount = firstNumber(data, ["needsYou"]);
      const parts: string[] = [];
      if (mergedCount !== null) parts.push(`merged ${mergedCount}`);
      if (needsYouCount !== null) parts.push(`needs you ${needsYouCount}`);
      return `finished target ${event.target ?? ""}${parts.length === 0 ? "" : ` (${parts.join(", ")})`}`.trim();
    }
    case "target.failed": {
      const error = firstString(data, ["error", "reason"]) ?? NOT_RECORDED;
      return `target ${event.target ?? ""} failed: ${error}`.trim();
    }
    case "target.retry.started":
      return `started retry for target ${event.target ?? ""}`.trim();
    case "target.retry.finished": {
      const status = firstString(data, ["status"]) ?? (data.ok === false ? "failed" : "finished");
      if (status === "failed") {
        const error = firstString(data, ["error", "reason"]) ?? NOT_RECORDED;
        return `retry for target ${event.target ?? ""} failed: ${error}`.trim();
      }
      const mergedCount = firstNumber(data, ["merged"]);
      const needsYouCount = firstNumber(data, ["needsYou"]);
      const parts: string[] = [];
      if (mergedCount !== null) parts.push(`merged ${mergedCount}`);
      if (needsYouCount !== null) parts.push(`needs you ${needsYouCount}`);
      return `finished retry for target ${event.target ?? ""}${parts.length === 0 ? "" : ` (${parts.join(", ")})`}`.trim();
    }
    default:
      return event.kind;
  }
}

function buildShiftLog(shiftDir: string, shiftEvents: ShiftEvent[]): string {
  const targets = shiftTargets(shiftEvents);
  interface LogLine {
    ts: number;
    seq: number;
    text: string;
  }
  const lines: LogLine[] = [];
  let seq = 0;
  const addLine = (ts: string, repo: string, agent: string, what: string, link: string): void => {
    const ms = Date.parse(ts);
    const time = Number.isFinite(ms) ? formatLocalTime(new Date(ms)) : ts;
    lines.push({
      ts: Number.isFinite(ms) ? ms : 0,
      seq,
      text: `| ${time} | ${repo} | ${agent} | ${what} | ${link === "" ? "-" : link} |`
    });
    seq += 1;
  };
  for (const event of shiftEvents) {
    addLine(
      event.ts,
      event.target ?? "shift",
      "dispatcher",
      describeShiftEvent(event),
      linkFromData(eventData(event))
    );
  }
  for (const target of targets) {
    for (const event of readTargetLedger(target.runDir)) {
      addLine(
        event.ts,
        target.repo,
        event.agent,
        describeLedgerEvent(event),
        linkFromData(eventData(event))
      );
    }
  }
  lines.sort((a, b) => a.ts - b.ts || a.seq - b.seq);
  return [
    `# Night log — ${resolveShiftId(shiftEvents, shiftDir)}`,
    "",
    "| Local time | Repo | Agent | What happened | Link |",
    "|---|---|---|---|---|",
    ...lines.map((line) => line.text),
    ""
  ].join("\n");
}

/** Write runs/<shiftId>/MORNING.md and LOG.md from the shift log and target ledgers. */
export function writeShiftReport(shiftDir: string): string {
  const shiftEvents = readShiftEvents(shiftDir);
  const morning = buildShiftMorningReport(shiftDir, shiftEvents);
  const log = buildShiftLog(shiftDir, shiftEvents);
  mkdirSync(shiftDir, { recursive: true });
  writeFileSync(join(shiftDir, "MORNING.md"), morning, "utf8");
  writeFileSync(join(shiftDir, "LOG.md"), log, "utf8");
  return morning;
}
