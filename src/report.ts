import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { openLedger } from "./ledger.ts";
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

function eventData(event: LedgerEvent): Record<string, unknown> {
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
    } else if (event.kind === "crew.stopped") {
      const error = firstString(data, ["error", "reason"]);
      if (error !== null) {
        failures.push({
          itemId: event.itemId ?? "run",
          attempt: null,
          step: "crew.stopped",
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
    (event) => event.kind === "crew.started" || event.kind === "crew.resumed" || event.kind === "crew.stopped"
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
  for (const event of events) {
    const data = eventData(event);
    const directBefore = firstNumber(data, ["sonarBefore", "sonarIssuesBefore"]);
    if (directBefore !== null && before === null) before = directBefore;
    const directAfter = firstNumber(data, ["sonarAfter", "sonarIssuesAfter"]);
    if (directAfter !== null) after = directAfter;
    const sonar = data.sonar;
    if (isRecord(sonar)) {
      const nestedBefore = firstNumber(sonar, ["before"]);
      if (nestedBefore !== null && before === null) before = nestedBefore;
      const nestedAfter = firstNumber(sonar, ["after"]);
      if (nestedAfter !== null) after = nestedAfter;
    }
    if (event.kind === "crew.started") {
      const startedCount = firstNumber(data, ["sonarIssues", "sonarCount"]);
      if (startedCount !== null && before === null) before = startedCount;
    }
    if (event.kind === "crew.stopped") {
      const stoppedCount = firstNumber(data, ["sonarIssues", "sonarCount"]);
      if (stoppedCount !== null) after = stoppedCount;
    }
  }
  return { before, after };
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

  const summary = [
    `Run ${runId}: merged ${formatCount(mergedCount)}, needs you ${formatCount(needsYouCount)}, crashes survived ${formatCount(crashes)}.`,
    `Sonar issues: before ${formatCount(sonar.before)}, after ${formatCount(sonar.after)}.`,
    `Unattended ${formatHours(hours)}; tokens ${formatTokens(usage?.inputTokens ?? null)} in / ${formatTokens(usage?.cachedInputTokens ?? null)} cached / ${formatTokens(usage?.outputTokens ?? null)} out; cost ${formatCost(usage?.costInr ?? null)}.`
  ].join("\n");

  return [
    `# Morning report — ${runId}`,
    "",
    summary,
    "",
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
    `- Before: ${formatCount(sonar.before)}`,
    `- After: ${formatCount(sonar.after)}`,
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
  ].join("\n");
}

/** Write runs/<runId>/MORNING.md from the run ledger and return its markdown. */
export function writeMorningReport(runDir: string): string {
  const events = openLedger(runDir).read();
  const markdown = buildMorningReport(runDir, events);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "MORNING.md"), markdown, "utf8");
  return markdown;
}
