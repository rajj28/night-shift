import { basename } from "node:path";
import { creditWaitMs, creditsFromEvents, estimateCredits } from "./credits.ts";
import { latestProofForItem, repoFromEvents, type ProofRecord } from "./proof.ts";
import { isInfrastructureProblem, lessonKey } from "./lessons.ts";
import { formatDuration } from "./night-log.ts";
import { renderTriageSection } from "./triage.ts";
import type { CreditsConfig, LedgerEvent } from "./types.ts";

export const NOT_RECORDED = "not recorded";

export interface MergedItem {
  itemId: string;
  prNumber: number | null;
  prUrl: string | null;
  gateUrl: string | null;
}

export interface NeedsYouItem {
  itemId: string;
  reason: string;
  links?: string[];
}

export interface Failure {
  itemId: string;
  attempt: number | null;
  step: string;
  detail: string;
}

export interface FailureRecord extends Failure {
  index: number;
}

export interface RepeatedWork {
  itemId: string;
  attempt: number;
  step: string;
  count: number;
}

export interface UsageTotals {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costInr: number | null;
  provider?: string;
  model?: string;
  backup?: string;
  planUsage?: boolean;
}

export interface SonarCounts {
  before: number | null;
  after: number | null;
  beforeAll: number | null;
  afterAll: number | null;
  closedByMergedFixes: number | null;
  sources: string | null;
}

export interface ServiceWait {
  service: string;
  count: number;
  totalMs: number;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function firstString(data: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = data[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return null;
}

export function firstNumber(data: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = data[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}

export function eventData(event: { data?: unknown }): Record<string, unknown> {
  return isRecord(event.data) ? event.data : {};
}

export function extractMerged(events: LedgerEvent[]): MergedItem[] {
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

function reviewEventsFor(events: LedgerEvent[], itemId: string): Record<string, unknown>[] {
  const reviews: Record<string, unknown>[] = [];
  for (const event of events) {
    if (event.kind !== "step.finished" || event.step !== "review" || event.itemId !== itemId) continue;
    const data = eventData(event);
    if (data.skipped === true) continue;
    const verdict = data.verdict;
    if (verdict !== "approve" && verdict !== "send-back" && verdict !== "unavailable") continue;
    reviews.push(data);
  }
  return reviews;
}

/** One line for the reviewer's verdict on an item, or null when it was not reviewed. */
export function reviewSummaryFor(events: LedgerEvent[], itemId: string): string | null {
  const reviews = reviewEventsFor(events, itemId);
  if (reviews.length === 0) return null;
  const sendBack =
    reviews.find((data) => data.verdict === "send-back" && data.recordedOnly !== true) ??
    reviews.find((data) => data.verdict === "send-back");
  if (sendBack !== undefined) {
    const findings = Array.isArray(sendBack.findings)
      ? sendBack.findings.filter(
          (entry): entry is string => typeof entry === "string" && entry.trim() !== ""
        )
      : [];
    const finding = findings[0] ?? firstString(sendBack, ["reason"]) ?? NOT_RECORDED;
    return `Reviewer sent it back once: ${finding}`;
  }
  if (reviews.some((data) => data.verdict === "approve")) return "Reviewer: approved";
  const unavailable = [...reviews].reverse().find((data) => data.verdict === "unavailable");
  if (unavailable !== undefined) {
    const reason = firstString(unavailable, ["reason", "review"]) ?? NOT_RECORDED;
    const text = reason.startsWith("review not available:")
      ? reason
      : `review not available: ${reason}`;
    return `Reviewer: ${text}`;
  }
  return null;
}

/** Count items the Reviewer actually sent back, ignoring recorded-only second send-backs. */
export function countReviewerSendBacks(events: LedgerEvent[]): number {
  const ids = new Set<string>();
  for (const event of events) {
    if (event.kind !== "step.finished" || event.step !== "review" || event.itemId === undefined) {
      continue;
    }
    const data = eventData(event);
    if (data.verdict !== "send-back") continue;
    if (data.recordedOnly === true || data.sentBack === false) continue;
    ids.add(event.itemId);
  }
  return ids.size;
}

/** Count agent calls that had to be repeated. */
export function countAgentRetries(events: LedgerEvent[]): number {
  return events.filter((event) => event.kind === "agent.retried").length;
}

export function extractNeedsYou(events: LedgerEvent[]): NeedsYouItem[] {
  const needsYou = new Map<string, NeedsYouItem>();
  for (const event of events) {
    if (event.kind !== "item.needs-you") continue;
    const data = eventData(event);
    if (data.falseAlarm === true) continue;
    const itemId = event.itemId ?? "unknown";
    const reason = firstString(data, ["reason", "message"]) ?? NOT_RECORDED;
    needsYou.set(itemId, { itemId, reason });
  }
  return [...needsYou.values()];
}

export interface FalseAlarmItem {
  itemId: string;
  repo: string;
  file: string;
  rule: string;
  line: number | null;
  message: string | null;
  reason: string;
}

function messageEntriesFromData(
  data: Record<string, unknown>
): { line: number | null; message: string }[] {
  const result: { line: number | null; message: string }[] = [];
  if (Array.isArray(data.messages)) {
    for (const entry of data.messages) {
      if (isRecord(entry) && typeof entry.message === "string" && entry.message.trim() !== "") {
        const line =
          typeof entry.line === "number" && Number.isFinite(entry.line) && entry.line > 0
            ? entry.line
            : null;
        result.push({ line, message: entry.message.trim() });
      } else if (typeof entry === "string" && entry.trim() !== "") {
        result.push({ line: null, message: entry.trim() });
      }
    }
  }
  const single = firstString(data, ["message"]);
  if (single !== null) result.push({ line: null, message: single });
  return result;
}

export function extractFalseAlarms(events: LedgerEvent[], repoOverride?: string): FalseAlarmItem[] {
  const alarms = new Map<string, FalseAlarmItem>();
  for (const event of events) {
    if (event.kind !== "item.needs-you") continue;
    const data = eventData(event);
    if (data.falseAlarm !== true) continue;
    const itemId = event.itemId ?? "unknown";
    const handoff = handoffDataFor(events, itemId);
    const handoffEntries = messageEntriesFromData(handoff);
    const terminalEntries = messageEntriesFromData(data);
    const entries = handoffEntries.length > 0 ? handoffEntries : terminalEntries;
    const first = entries[0];
    alarms.set(itemId, {
      itemId,
      repo: repoOverride ?? repoFromEvents(events),
      file: firstString(handoff, ["file"]) ?? itemId,
      rule: firstString(handoff, ["rule"]) ?? NOT_RECORDED,
      line: first?.line ?? null,
      message: entries.length > 0 ? entries.map((entry) => entry.message).join("; ") : null,
      reason: firstString(data, ["reason", "message"]) ?? NOT_RECORDED
    });
  }
  return [...alarms.values()];
}

export function extractFailureRecords(events: LedgerEvent[]): FailureRecord[] {
  const failures: FailureRecord[] = [];
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event === undefined) continue;
    const data = eventData(event);
    if (event.kind === "step.finished") {
      if (data.falseAlarm === true) continue;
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
        detail: detail.replace(/\s+/g, " ").trim(),
        index
      });
    } else if (event.kind === "crew.stopped" || event.kind === "crew.start-failed") {
      const error = firstString(data, ["error"]);
      if (error !== null) {
        failures.push({
          itemId: event.itemId ?? "run",
          attempt: null,
          step: event.kind,
          detail: error.replace(/\s+/g, " ").trim(),
          index
        });
      }
    }
  }
  return failures;
}

export function extractFailures(events: LedgerEvent[]): Failure[] {
  return extractFailureRecords(events).map((record) => ({
    itemId: record.itemId,
    attempt: record.attempt,
    step: record.step,
    detail: record.detail
  }));
}

export function extractRepeated(events: LedgerEvent[]): RepeatedWork[] | null {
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

function crewEventCounts(events: LedgerEvent[]): { crashes: number; cleanResumes: number } | null {
  let hasCrew = false;
  let lastKind: string | null = null;
  let crashes = 0;
  let cleanResumes = 0;
  for (const event of events) {
    if (
      event.kind !== "crew.started" &&
      event.kind !== "crew.resumed" &&
      event.kind !== "crew.stopped" &&
      event.kind !== "crew.start-failed"
    ) {
      continue;
    }
    hasCrew = true;
    if (event.kind === "crew.resumed") {
      if (lastKind === "crew.stopped" || lastKind === "crew.start-failed") cleanResumes += 1;
      else crashes += 1;
    } else if (event.kind === "crew.start-failed") {
      if (lastKind === "crew.started" || lastKind === "crew.resumed") crashes += 1;
    }
    lastKind = event.kind;
  }
  if (!hasCrew) return null;
  return { crashes, cleanResumes };
}

export function countCrashes(events: LedgerEvent[]): number | null {
  return crewEventCounts(events)?.crashes ?? null;
}

export function countCleanResumes(events: LedgerEvent[]): number {
  return crewEventCounts(events)?.cleanResumes ?? 0;
}

export function computeHours(events: LedgerEvent[]): number | null {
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

function isBaseScan(event: LedgerEvent): boolean {
  if (event.kind !== "scan.started" && event.kind !== "scan.finished") return false;
  return event.itemId === undefined || event.itemId === "";
}

export function computeRunningHours(events: LedgerEvent[]): number | null {
  const timed: { event: LedgerEvent; ms: number }[] = [];
  for (const event of events) {
    const ms = Date.parse(event.ts);
    if (Number.isFinite(ms)) timed.push({ event, ms });
  }
  if (timed.length === 0) return null;
  let seenStarted = false;
  let excluded = 0;
  for (let index = 0; index < timed.length; index += 1) {
    const current = timed[index]!;
    const isResume = current.event.kind === "crew.resumed";
    const isStartFailed = current.event.kind === "crew.start-failed";
    const isSecondStart = current.event.kind === "crew.started" && seenStarted;
    if (current.event.kind === "crew.started") seenStarted = true;
    if (!isResume && !isStartFailed && !isSecondStart) continue;
    const candidates: number[] = [];
    const previous = timed[index - 1];
    if (previous !== undefined) candidates.push(Math.max(0, current.ms - previous.ms));
    for (let scanIndex = index - 1; scanIndex >= 0; scanIndex -= 1) {
      const scan = timed[scanIndex]!;
      if (!isBaseScan(scan.event)) break;
      if (scan.event.kind !== "scan.started") continue;
      const beforeScan = timed[scanIndex - 1];
      if (beforeScan !== undefined) candidates.push(Math.max(0, scan.ms - beforeScan.ms));
    }
    if (candidates.length > 0) excluded += Math.max(...candidates);
  }
  const times = timed.map((entry) => entry.ms);
  const total = Math.max(...times) - Math.min(...times);
  return Math.max(0, total - excluded) / 3_600_000;
}

export function extractUsage(event: LedgerEvent): UsageTotals | null {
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
  const result: UsageTotals = { inputTokens, cachedInputTokens, outputTokens, costInr };
  if (typeof usage.provider === "string" && usage.provider !== "") result.provider = usage.provider;
  if (typeof usage.model === "string" && usage.model !== "") result.model = usage.model;
  if (typeof usage.backup === "string" && usage.backup !== "") result.backup = usage.backup;
  if (usage.planUsage === true) result.planUsage = true;
  return result;
}

export function sumUsage(events: LedgerEvent[]): UsageTotals | null {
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

export function extractServiceWaits(events: LedgerEvent[]): ServiceWait[] {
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
  const credits = waits.get("credits");
  if (credits !== undefined) credits.totalMs = creditWaitMs(events);
  return [...waits.values()].sort((a, b) => a.service.localeCompare(b.service));
}

export function extractSonar(events: LedgerEvent[]): SonarCounts {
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

export function sonarMismatchSentence(sonar: SonarCounts): string | null {
  const before = sonar.before ?? sonar.beforeAll;
  const after = sonar.after ?? sonar.afterAll;
  const closed = sonar.closedByMergedFixes;
  if (before === null || after === null || closed === null) return null;
  const diff = before - after;
  if (diff === closed) return null;
  return `Before minus after (${diff}) differs from issues closed by merged fixes (${closed}).`;
}

export function sonarLines(sonar: SonarCounts, options: { omitMissingSources?: boolean } = {}): string[] {
  const sources = sonar.sources;
  const label =
    sources !== null
      ? ` in ${sources}`
      : options.omitMissingSources === true
        ? ""
        : ` in ${NOT_RECORDED}`;
  return [
    `- Open issues${label} (all rules): before ${formatCount(sonar.beforeAll)}, after ${formatCount(sonar.afterAll)}`,
    `- Open issues${label} (allowed rules only): before ${formatCount(sonar.before)}, after ${formatCount(sonar.after)}`,
    `- Issues closed by merged fixes: ${formatCount(sonar.closedByMergedFixes)}`
  ];
}

export function renderSonarSection(sonar: SonarCounts, options: { omitMissingSources?: boolean } = {}): string {
  const lines = sonarLines(sonar, options);
  const mismatch = sonarMismatchSentence(sonar);
  if (mismatch !== null) lines.push("", mismatch);
  return lines.join("\n");
}

export function formatCount(value: number | null): string {
  return value === null ? NOT_RECORDED : String(value);
}

export function formatHours(hours: number | null): string {
  return hours === null ? NOT_RECORDED : `${hours.toFixed(2)} h`;
}

export function formatCost(cost: number | null): string {
  return cost === null ? NOT_RECORDED : `${cost.toFixed(2)} INR`;
}

export function formatTokens(value: number | null): string {
  return value === null ? NOT_RECORDED : String(value);
}

export interface ModelUsageSummary {
  provider: string;
  model: string;
  backup: string | null;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costInr: number | null;
  planUsage: boolean;
}

/** Sum usage per provider and model, keeping backup costs apart from the main provider. */
export function extractModelUsage(events: LedgerEvent[]): ModelUsageSummary[] {
  const groups = new Map<string, ModelUsageSummary>();
  for (const event of events) {
    const usage = extractUsage(event);
    if (usage === null) continue;
    const provider = usage.provider ?? "main";
    const model = usage.model ?? "main";
    const backup = usage.backup ?? null;
    const planUsage = usage.planUsage === true;
    const key = `${provider}\u0000${model}\u0000${backup ?? ""}\u0000${planUsage ? "plan" : "cost"}`;
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        provider,
        model,
        backup,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        costInr: 0,
        planUsage
      };
      groups.set(key, group);
    }
    group.inputTokens += usage.inputTokens;
    group.cachedInputTokens += usage.cachedInputTokens;
    group.outputTokens += usage.outputTokens;
    if (planUsage || usage.costInr === null) group.costInr = null;
    else if (group.costInr !== null) group.costInr += usage.costInr;
  }
  return [...groups.values()];
}

function formatModelTime(ts: string): string {
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return ts;
  const date = new Date(ms);
  const pad = (value: number): string => String(value).padStart(2, "0");
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absolute = Math.abs(offsetMinutes);
  const offset = `${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${offset}`;
}

function modelRoleLabel(role: string): string {
  if (role === "coder") return "Coder";
  if (role === "agents") return "Omega agents";
  return role;
}

function modelCostText(group: ModelUsageSummary): string {
  if (group.planUsage) return "plan usage (unknown)";
  if (group.costInr === null) return NOT_RECORDED;
  return `${group.costInr.toFixed(2)} INR`;
}

/** Render the Models section: switches and usage per provider and model. */
export function renderModelSection(events: LedgerEvent[]): string {
  const switches = events.filter((event) => event.kind === "model.switch");
  const usage = extractModelUsage(events);
  const hasModelUsage = usage.some(
    (group) =>
      group.provider !== "main" ||
      group.model !== "main" ||
      group.backup !== null ||
      group.planUsage
  );
  if (switches.length === 0 && !hasModelUsage) return "";
  const lines: string[] = ["## Models", ""];
  for (const event of switches) {
    const data = eventData(event);
    const role = firstString(data, ["role"]) ?? "model";
    const from = firstString(data, ["from"]) ?? "main";
    const to = firstString(data, ["to"]) ?? "main";
    const reason = firstString(data, ["reason"]);
    const time = formatModelTime(event.ts);
    const action =
      to === "main"
        ? `${modelRoleLabel(role)} went back to main`
        : `${modelRoleLabel(role)} switched from ${from} to ${to}`;
    lines.push(`- ${time}: ${action}${reason === null ? "" : ` (${reason})`}.`);
  }
  if (usage.length > 0) {
    if (switches.length > 0) lines.push("");
    lines.push("Usage by provider and model:");
    for (const group of usage) {
      const backupPart = group.backup === null ? "" : ` (backup ${group.backup})`;
      lines.push(
        `- ${group.provider} / ${group.model}${backupPart}: ${group.inputTokens} input, ${group.cachedInputTokens} cached, ${group.outputTokens} output, cost ${modelCostText(group)}`
      );
    }
  }
  return lines.join("\n");
}

export function formatPr(item: MergedItem): string {
  if (item.prUrl !== null) {
    const label = item.prNumber === null ? "PR" : `#${item.prNumber}`;
    return `[${label}](${item.prUrl})`;
  }
  if (item.prNumber !== null) return `#${item.prNumber} (link ${NOT_RECORDED})`;
  return NOT_RECORDED;
}

export function resolveRunId(events: LedgerEvent[], runDir: string): string {
  for (const event of events) {
    if (typeof event.runId === "string" && event.runId.trim() !== "") return event.runId;
  }
  return basename(runDir);
}

export const RULE_MEANINGS: Record<string, string> = {
  S2259: "a value that SonarQube flagged as possibly null or undefined is now checked before use",
  S2871: "a sort now says how to compare, instead of sorting everything as text",
  S3403: "a strict comparison that SonarQube flagged as always having the same result was rewritten",
  S3923: "an if/else that SonarQube flagged as having identical branches was simplified",
  S5850: "a regular expression with ^ or $ and | now groups its parts explicitly",
  S6861: "an exported variable is now declared with const instead of let or var",
  S7737: "a default parameter no longer uses an object literal",
  S7767: "number truncation now uses Math.trunc instead of a bit trick",
  S7773: "number helpers now come from Number (Number.parseInt, Number.isNaN) instead of the old globals",
  S930: "arguments SonarQube flagged as extra were removed from a call",
  S2310: "a loop that SonarQube flagged as changing its counter inside the body was rewritten",
  S6324: "a regular expression that SonarQube flagged as containing raw control characters was rewritten",
  S8786: "a regular expression that SonarQube flagged as possibly slow on long input was rewritten"
};

export function ruleMeaning(rule: string): string | null {
  const trimmed = rule.trim();
  if (trimmed === "") return null;
  const key = trimmed.includes(":") ? trimmed.slice(trimmed.lastIndexOf(":") + 1) : trimmed;
  return RULE_MEANINGS[key] ?? null;
}

const STEP_NAMES: Record<string, string> = {
  investigate: "checking the issue",
  code: "writing the fix",
  guard: "diff check",
  test: "tests",
  push: "push",
  pr: "opening the PR",
  gate: "SonarQube gate",
  merge: "merge"
};

export function plainStepName(step: string): string {
  return STEP_NAMES[step] ?? step;
}

const SHA40 = /\b[0-9a-f]{40}\b/gi;
const MAX_DETAIL = 300;

export function shortenDetail(text: string): string {
  const shortened = text.replace(SHA40, (sha) => sha.slice(0, 7)).replace(/\s+/g, " ").trim();
  if (shortened.length <= MAX_DETAIL) return shortened;
  return `${shortened.slice(0, MAX_DETAIL).trimEnd()}… (full text in ledger.jsonl)`;
}

export function formatAttempts(attempts: number[]): string {
  const unique = [...new Set(attempts)].sort((a, b) => a - b);
  if (unique.length === 0) return "";
  if (unique.length === 1) return `attempt ${unique[0]}`;
  const labels = unique.map((attempt) => String(attempt));
  const last = labels.pop();
  return `attempts ${labels.join(", ")} and ${last}`;
}

export function formatMessageCounts(messages: string[]): string {
  const counts = new Map<string, number>();
  for (const raw of messages) {
    const message = raw.trim();
    if (message === "") continue;
    counts.set(message, (counts.get(message) ?? 0) + 1);
  }
  const entries = [...counts.entries()].map(([message, count]) =>
    count > 1 ? `"${message}" ×${count}` : `"${message}"`
  );
  if (entries.length === 0) return "";
  const shown = entries.slice(0, 3);
  let text = shown.join("; ");
  if (entries.length > 3) text += `; and ${entries.length - 3} more`;
  return text;
}

function messagesFromData(data: Record<string, unknown>): string[] {
  const messages: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value === "string" && value.trim() !== "") messages.push(value.trim());
  };
  if (Array.isArray(data.messages)) {
    for (const entry of data.messages) {
      if (isRecord(entry)) add(entry.message);
      else add(entry);
    }
  }
  add(data.message);
  return messages;
}

function handoffDataFor(events: LedgerEvent[], itemId: string): Record<string, unknown> {
  let fallback: Record<string, unknown> | null = null;
  for (const event of events) {
    if (event.kind !== "handoff" || event.itemId !== itemId) continue;
    if (event.to !== "investigator") continue;
    const data = eventData(event);
    if (event.agent === "dispatcher") return data;
    if (fallback === null) fallback = data;
  }
  if (fallback !== null) return fallback;
  for (const event of events) {
    if (event.itemId !== itemId) continue;
    if (event.kind !== "item.merged" && event.kind !== "item.needs-you") continue;
    const data = eventData(event);
    if (Object.keys(data).length > 0) return data;
  }
  return {};
}

function prNumberForItem(events: LedgerEvent[], itemId: string): number | null {
  let prNumber: number | null = null;
  for (const event of events) {
    if (event.itemId !== itemId) continue;
    const data = eventData(event);
    const direct = firstNumber(data, ["prNumber", "number"]);
    if (direct !== null) prNumber = direct;
    const pr = isRecord(data.pr) ? data.pr : {};
    const nested = firstNumber(pr, ["number"]);
    if (nested !== null) prNumber = nested;
  }
  return prNumber;
}

function prLinkForItem(events: LedgerEvent[], itemId: string): string | null {
  let prNumber: number | null = null;
  let prUrl: string | null = null;
  for (const event of events) {
    if (event.itemId !== itemId) continue;
    const data = eventData(event);
    const number = firstNumber(data, ["prNumber", "number"]);
    if (number !== null) prNumber = number;
    const url = firstString(data, ["prUrl", "pullRequestUrl"]);
    if (url !== null) prUrl = url;
    const pr = isRecord(data.pr) ? data.pr : {};
    const nestedNumber = firstNumber(pr, ["number"]);
    if (nestedNumber !== null) prNumber = nestedNumber;
    const nestedUrl = firstString(pr, ["url"]);
    if (nestedUrl !== null) prUrl = nestedUrl;
  }
  if (prUrl !== null) {
    const label = prNumber === null ? "PR" : `#${prNumber}`;
    return `[${label}](${prUrl})`;
  }
  if (prNumber !== null) return `#${prNumber} (link ${NOT_RECORDED})`;
  return null;
}

function gateLinkForItem(events: LedgerEvent[], itemId: string): string | null {
  let gateUrl: string | null = null;
  for (const event of events) {
    if (event.itemId !== itemId) continue;
    const data = eventData(event);
    const url = firstString(data, ["gateUrl", "gateLink", "checkUrl"]);
    if (url !== null) gateUrl = url;
    const gate = isRecord(data.gate) ? data.gate : {};
    const nestedUrl = firstString(gate, ["url"]);
    if (nestedUrl !== null) gateUrl = nestedUrl;
  }
  return gateUrl === null ? null : `[gate](${gateUrl})`;
}

function sentence(text: string): string {
  const trimmed = text.trim();
  if (trimmed === "") return "";
  const capitalized = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  return /[.!?]$/.test(capitalized) ? capitalized : `${capitalized}.`;
}

function trimPeriod(text: string): string {
  return text.endsWith(".") ? text.slice(0, -1) : text;
}

function stripTrailingDots(text: string): string {
  let end = text.length;
  while (end > 0 && text.charAt(end - 1) === ".") end -= 1;
  return text.slice(0, end);
}

function endWithPeriod(text: string): string {
  const trimmed = stripTrailingDots(text.trim());
  if (trimmed === "") return "";
  if (/[!?]$/.test(trimmed)) return trimmed;
  return `${trimmed}.`;
}

function ensureSentenceEnd(text: string): string {
  const trimmed = text.trim();
  if (trimmed === "") return "";
  if (/[.!?]["')\]]?$/.test(trimmed)) return trimmed;
  return `${trimmed}.`;
}

const SESSION_IN_USE = /already names session/i;
const TIRION_LOG_MARKERS = ["tirion: session", "tool: "];
const STOPPED_EARLY = "stopped early because";
const CONTINUE_MARKER = " · continue it in the session";

export function cleanTranscript(text: string): string {
  if (SESSION_IN_USE.test(text)) {
    return "the coding tool refused to start because that session id was already in use";
  }
  if (TIRION_LOG_MARKERS.some((marker) => text.includes(marker))) {
    const start = text.lastIndexOf(STOPPED_EARLY);
    if (start < 0) return "the coding tool stopped without a finished fix (full text in ledger.jsonl)";
    const end = text.indexOf(CONTINUE_MARKER, start);
    const part = end < 0 ? text.slice(start) : text.slice(start, end);
    return part.trim();
  }
  return text;
}

export interface MergedSource {
  events: LedgerEvent[];
  repo?: string;
}

interface MergedReportEntry {
  item: MergedItem;
  repo: string;
  file: string;
  files: string[];
  rule: string;
  reportLabel: string | null;
  reportProject: string | null;
  messages: string[];
  proof: ProofRecord | null;
  proven: boolean;
  review: string | null;
  events: LedgerEvent[];
}

function itemField(events: LedgerEvent[], itemId: string, keys: string[]): string | null {
  for (const event of events) {
    if (event.itemId !== itemId) continue;
    const value = firstString(eventData(event), keys);
    if (value !== null) return value;
  }
  return null;
}

function itemNumberField(events: LedgerEvent[], itemId: string, keys: string[]): number | null {
  for (const event of events) {
    if (event.itemId !== itemId) continue;
    const value = firstNumber(eventData(event), keys);
    if (value !== null) return value;
  }
  return null;
}

function filesFromData(data: Record<string, unknown>): string[] {
  const files: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value === "string" && value.trim() !== "" && !files.includes(value.trim())) {
      files.push(value.trim());
    }
  };
  if (Array.isArray(data.files)) for (const entry of data.files) add(entry);
  if (Array.isArray(data.changedFiles)) for (const entry of data.changedFiles) add(entry);
  add(data.file);
  return files;
}

function filesForItem(events: LedgerEvent[], itemId: string, data: Record<string, unknown>): string[] {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined || event.itemId !== itemId) continue;
    if (event.kind === "item.merged" || event.kind === "item.needs-you") {
      const files = filesFromData(eventData(event));
      if (files.length > 0) return files;
    }
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined || event.itemId !== itemId) continue;
    if (event.kind === "step.finished" && event.step === "guard") {
      const files = filesFromData(eventData(event));
      if (files.length > 0) return files;
    }
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined || event.itemId !== itemId) continue;
    if (event.kind === "step.finished" && event.step === "code") {
      const files = filesFromData(eventData(event));
      if (files.length > 0) return files;
    }
  }
  return filesFromData(data);
}

function formatFiles(files: string[], fallback: string): string {
  const list = files.length > 0 ? files : [fallback];
  return list.map((file) => `\`${file}\``).join(", ");
}

function mergedReportEntry(source: MergedSource, item: MergedItem): MergedReportEntry {
  const data = handoffDataFor(source.events, item.itemId);
  const files = filesForItem(source.events, item.itemId, data);
  const proof = latestProofForItem(source.events, item.itemId);
  const proven = proof !== null && "file" in proof && proof.failedOnOld && proof.passedOnNew;
  const mergedItem: MergedItem = {
    ...item,
    prNumber: item.prNumber ?? itemNumberField(source.events, item.itemId, ["prNumber", "number"]),
    prUrl: item.prUrl ?? itemField(source.events, item.itemId, ["prUrl", "pullRequestUrl"]),
    gateUrl: item.gateUrl ?? itemField(source.events, item.itemId, ["gateUrl", "gateLink", "checkUrl"])
  };
  return {
    item: mergedItem,
    repo: source.repo ?? repoFromEvents(source.events),
    file: files[0] ?? firstString(data, ["file"]) ?? item.itemId,
    files,
    rule: firstString(data, ["rule"]) ?? "",
    reportLabel:
      firstString(data, ["reportLabel"]) ?? itemField(source.events, item.itemId, ["reportLabel"]),
    reportProject:
      firstString(data, ["reportProject"]) ?? itemField(source.events, item.itemId, ["reportProject"]),
    messages: messagesFromData(data),
    proof,
    proven,
    review: reviewSummaryFor(source.events, item.itemId),
    events: source.events
  };
}

function mergedReportEntries(sources: MergedSource[]): MergedReportEntry[] {
  const entries: MergedReportEntry[] = [];
  for (const source of sources) {
    for (const item of extractMerged(source.events)) {
      entries.push(mergedReportEntry(source, item));
    }
  }
  return entries;
}

function hasApprovedReview(events: LedgerEvent[], itemId: string): boolean {
  return events.some((event) => {
    if (event.kind !== "step.finished" || event.step !== "review" || event.itemId !== itemId) {
      return false;
    }
    const data = eventData(event);
    return data.skipped !== true && data.verdict === "approve";
  });
}

/** Count proven fixes that were merged without an approving review. */
export function countMergedWithoutReview(sources: MergedSource[]): number {
  let count = 0;
  for (const entry of mergedReportEntries(sources)) {
    if (!entry.proven) continue;
    if (!hasApprovedReview(entry.events, entry.item.itemId)) count += 1;
  }
  return count;
}

function issueText(entry: MergedReportEntry): string {
  const messages = [...new Set(entry.messages)];
  if (messages.length === 0) return entry.rule !== "" ? entry.rule : NOT_RECORDED;
  const text = messages.join("; ");
  return entry.rule !== "" ? `${text} (${entry.rule})` : text;
}

function prGateText(item: MergedItem): string {
  const gate = item.gateUrl === null ? `gate: ${NOT_RECORDED}` : `[gate](${item.gateUrl})`;
  return `PR ${formatPr(item)}, ${gate}`;
}

function realBugLine(entry: MergedReportEntry): string {
  if (entry.reportLabel !== null) {
    const project = entry.reportProject ?? NOT_RECORDED;
    return `- ${entry.reportLabel} — ${entry.repo} — ${prGateText(entry.item)}. Reported by a user of ${project}.`;
  }
  return `- ${entry.repo}: ${formatFiles(entry.files, entry.file)} — ${issueText(entry)} — ${prGateText(entry.item)}.`;
}

export function renderRealBugsFixed(sources: MergedSource[]): string[] {
  const entries = mergedReportEntries(sources).filter((entry) => entry.proven);
  const reported = entries.filter((entry) => entry.reportLabel !== null);
  const sonar = entries.filter((entry) => entry.reportLabel === null);
  const lines: string[] = [];
  for (const entry of [...reported, ...sonar]) {
    lines.push(realBugLine(entry));
    const proofFile = entry.proof !== null && "file" in entry.proof ? entry.proof.file : NOT_RECORDED;
    lines.push(`  Proof: \`${proofFile}\` fails on the old code and passes on the fix.`);
    if (entry.review !== null) lines.push(`  ${entry.review}`);
  }
  return lines;
}

function tidyUpLine(entry: MergedReportEntry): string {
  const gate = entry.item.gateUrl === null ? `gate: ${NOT_RECORDED}` : `[gate](${entry.item.gateUrl})`;
  let line = `PR ${formatPr(entry.item)} — ${entry.repo}: ${formatFiles(entry.files, entry.file)} (${gate}).`;
  const said = formatMessageCounts(entry.messages);
  if (said !== "") {
    line += entry.reportLabel !== null
      ? ` Report: ${ensureSentenceEnd(said)}`
      : ` SonarQube said: ${ensureSentenceEnd(said)}`;
  }
  return line;
}

export function renderTidyUps(sources: MergedSource[]): string[] {
  const entries = mergedReportEntries(sources).filter((entry) => !entry.proven);
  if (entries.length === 0) return [];
  const blocks: { header: string | null; entries: MergedReportEntry[] }[] = [];
  const byKey = new Map<string, { header: string | null; entries: MergedReportEntry[] }>();
  for (const entry of entries) {
    if (entry.reportLabel !== null) {
      const key = `report:${entry.reportLabel}`;
      let block = byKey.get(key);
      if (block === undefined) {
        block = { header: `**${entry.reportLabel}**`, entries: [] };
        byKey.set(key, block);
        blocks.push(block);
      }
      block.entries.push(entry);
      continue;
    }
    if (entry.rule === "") {
      blocks.push({ header: null, entries: [entry] });
      continue;
    }
    const meaning = ruleMeaning(entry.rule);
    const key = meaning !== null ? `meaning:${meaning}` : `rule:${entry.rule}`;
    const header = meaning !== null ? `**${sentence(meaning)}**` : `**Rule ${entry.rule}**`;
    let block = byKey.get(key);
    if (block === undefined) {
      block = { header, entries: [] };
      byKey.set(key, block);
      blocks.push(block);
    }
    block.entries.push(entry);
  }
  const lines: string[] = [];
  for (const block of blocks) {
    if (block.header === null) {
      for (const entry of block.entries) lines.push(`- ${tidyUpLine(entry)}`);
      continue;
    }
    const count = block.entries.length;
    lines.push(`- ${block.header} (${count} ${count === 1 ? "tidy-up" : "tidy-ups"})`);
    for (const entry of block.entries) lines.push(`  - ${tidyUpLine(entry)}`);
  }
  return lines;
}

export function renderFalseAlarms(sources: MergedSource[]): string[] {
  const lines: string[] = [];
  for (const source of sources) {
    for (const alarm of extractFalseAlarms(source.events, source.repo)) {
      const location = alarm.line !== null ? `\`${alarm.file}:${alarm.line}\`` : `\`${alarm.file}\``;
      const messagePart = alarm.message !== null ? ` — ${alarm.message}` : "";
      lines.push(`- ${alarm.repo}: ${location}${messagePart} — ${alarm.reason}`);
    }
  }
  return lines;
}

function mergedReportCounts(events: LedgerEvent[]): { real: number; reported: number; tidy: number } {
  const entries = mergedReportEntries([{ events }]);
  const real = entries.filter((entry) => entry.proven).length;
  const reported = entries.filter((entry) => entry.proven && entry.reportLabel !== null).length;
  return { real, reported, tidy: entries.length - real };
}

interface FailureGroup {
  step: string;
  detail: string;
  attempts: number[];
  lastIndex: number;
}

interface FailureBlock {
  kind: "item" | "shift" | "start-failed";
  itemId: string;
  groups: FailureGroup[];
  detail: string;
  index: number;
}

function failureBlocks(records: FailureRecord[]): FailureBlock[] {
  const blocks: FailureBlock[] = [];
  const itemBlocks = new Map<string, FailureBlock>();
  for (const record of records) {
    if (record.step === "crew.stopped") {
      blocks.push({
        kind: "shift",
        itemId: record.itemId,
        groups: [],
        detail: record.detail,
        index: record.index
      });
      continue;
    }
    if (record.step === "crew.start-failed") {
      blocks.push({
        kind: "start-failed",
        itemId: record.itemId,
        groups: [],
        detail: record.detail,
        index: record.index
      });
      continue;
    }
    let block = itemBlocks.get(record.itemId);
    if (block === undefined) {
      block = { kind: "item", itemId: record.itemId, groups: [], detail: "", index: record.index };
      itemBlocks.set(record.itemId, block);
      blocks.push(block);
    }
    const existing = block.groups.find((group) => group.step === record.step && group.detail === record.detail);
    if (existing === undefined) {
      block.groups.push({
        step: record.step,
        detail: record.detail,
        attempts: record.attempt === null ? [] : [record.attempt],
        lastIndex: record.index
      });
    } else {
      if (record.attempt !== null) existing.attempts.push(record.attempt);
      existing.lastIndex = Math.max(existing.lastIndex, record.index);
    }
  }
  return blocks;
}

function triedAgainAfter(
  events: LedgerEvent[],
  itemId: string,
  step: string,
  lastIndex: number,
  lastAttempt: number | null
): boolean {
  for (let index = lastIndex + 1; index < events.length; index += 1) {
    const event = events[index];
    if (event === undefined || event.itemId !== itemId) continue;
    if (event.kind !== "step.started") continue;
    if (event.step === step) return true;
    if (lastAttempt !== null && typeof event.attempt === "number" && event.attempt > lastAttempt) return true;
  }
  return false;
}

function highestAttempt(events: LedgerEvent[], itemId: string): number | null {
  let highest: number | null = null;
  for (const event of events) {
    if (event.itemId !== itemId) continue;
    if (typeof event.attempt !== "number" || !Number.isFinite(event.attempt)) continue;
    if (highest === null || event.attempt > highest) highest = event.attempt;
  }
  return highest;
}

function itemEnding(events: LedgerEvent[], itemId: string): string {
  const attempts = highestAttempt(events, itemId);
  const merged = events.some((event) => event.kind === "item.merged" && event.itemId === itemId);
  if (merged) {
    const prNumber = prNumberForItem(events, itemId);
    const prPart = prNumber === null ? "" : ` (#${prNumber})`;
    const attemptPart = attempts === null ? "" : ` on attempt ${attempts}`;
    return `merged in the end${prPart}${attemptPart}`;
  }
  const needsYou = events.some((event) => event.kind === "item.needs-you" && event.itemId === itemId);
  if (needsYou) {
    const attemptPart =
      attempts === null ? "" : ` after ${attempts} ${attempts === 1 ? "attempt" : "attempts"}`;
    return `handed to you${attemptPart}`;
  }
  return "no ending in the ledger";
}

function crewStartedAfter(events: LedgerEvent[], index: number): boolean {
  for (let later = index + 1; later < events.length; later += 1) {
    const kind = events[later]?.kind;
    if (kind === "crew.started" || kind === "crew.resumed") return true;
  }
  return false;
}

export function renderFailureEntries(events: LedgerEvent[], repo?: string): string[] {
  const entries: string[] = [];
  for (const block of failureBlocks(extractFailureRecords(events))) {
    if (block.kind === "shift") {
      const detail = trimPeriod(shortenDetail(cleanTranscript(block.detail)));
      const prefix = repo === undefined ? "- Shift error: " : `- ${repo}: Shift error: `;
      entries.push(`${prefix}${detail} — the shift stopped here.`);
      continue;
    }
    if (block.kind === "start-failed") {
      const detail = trimPeriod(shortenDetail(cleanTranscript(block.detail)));
      const prefix = repo === undefined ? "- The crew could not start: " : `- ${repo}: The crew could not start: `;
      const later = crewStartedAfter(events, block.index) ? " It started on a later try." : "";
      entries.push(`${prefix}${detail}.${later}`);
      continue;
    }
    const data = handoffDataFor(events, block.itemId);
    const files = filesForItem(events, block.itemId, data);
    const file = formatFiles(files, firstString(data, ["file"]) ?? block.itemId);
    const header = repo === undefined ? `- ${file}` : `- ${repo}: ${file}`;
    entries.push(`${header} — ${itemEnding(events, block.itemId)}`);
    for (const group of block.groups) {
      const detail = endWithPeriod(shortenDetail(cleanTranscript(group.detail)));
      const attempts = formatAttempts(group.attempts);
      const stepName = plainStepName(group.step);
      const prefix = attempts === "" ? stepName : `${attempts}, ${stepName}`;
      const lastAttempt = group.attempts.length === 0 ? null : Math.max(...group.attempts);
      const triedAgain = triedAgainAfter(events, block.itemId, group.step, group.lastIndex, lastAttempt);
      const retry = triedAgain ? " The crew tried again." : "";
      entries.push(`  - ${prefix}: ${detail}${retry}`);
    }
  }
  return entries;
}

export function renderServiceWaitLines(events: LedgerEvent[], repo?: string): string[] {
  return extractServiceWaits(events).map((wait) => {
    const label = wait.count === 1 ? "wait" : "waits";
    const minutes = (wait.totalMs / 60_000).toFixed(2);
    const prefix = repo === undefined ? "- " : `- ${repo}: `;
    return `${prefix}Waited for ${wait.service}: ${wait.count} ${label}, ${minutes} min`;
  });
}

function pickedUpItemIds(events: LedgerEvent[]): Set<string> {
  const handoffIds = new Set<string>();
  const allIds = new Set<string>();
  for (const event of events) {
    if (event.itemId === undefined || event.itemId === "") continue;
    allIds.add(event.itemId);
    if (event.kind === "handoff" && event.to === "investigator") handoffIds.add(event.itemId);
  }
  return handoffIds.size > 0 ? handoffIds : allIds;
}

interface UnfinishedItem {
  itemId: string;
  file: string | null;
  lastStep: string;
}

function unfinishedItems(events: LedgerEvent[]): UnfinishedItem[] {
  const pickedUp = pickedUpItemIds(events);
  const ended = new Set<string>();
  for (const event of events) {
    if (event.itemId === undefined) continue;
    if (event.kind === "item.merged" || event.kind === "item.needs-you") ended.add(event.itemId);
  }
  const items: UnfinishedItem[] = [];
  for (const itemId of pickedUp) {
    if (ended.has(itemId)) continue;
    const data = handoffDataFor(events, itemId);
    const file = firstString(data, ["file"]);
    let lastStep = NOT_RECORDED;
    for (const event of events) {
      if (event.itemId !== itemId) continue;
      if (event.step !== undefined) lastStep = plainStepName(event.step);
    }
    items.push({ itemId, file, lastStep });
  }
  return items;
}

export function renderNeedsHumanEntries(events: LedgerEvent[], repo?: string): string[] {
  const entries: string[] = [];
  for (const item of extractNeedsYou(events)) {
    const data = handoffDataFor(events, item.itemId);
    const files = filesForItem(events, item.itemId, data);
    const file = formatFiles(files, firstString(data, ["file"]) ?? item.itemId);
    const rule = firstString(data, ["rule"]) ?? NOT_RECORDED;
    const reportLabel = firstString(data, ["reportLabel"]);
    const reason = endWithPeriod(shortenDetail(cleanTranscript(item.reason)));
    const prLink = prLinkForItem(events, item.itemId);
    const gateLink = gateLinkForItem(events, item.itemId);
    const linkParts: string[] = [];
    if (prLink !== null) linkParts.push(`PR ${prLink}`);
    if (gateLink !== null) linkParts.push(gateLink);
    const prefix = repo === undefined ? "- " : `- ${repo}: `;
    let line = `${prefix}${file} — ${reason}`;
    if (linkParts.length > 0) {
      line += ` ${linkParts.join(", ")}.`;
    } else {
      const said = formatMessageCounts(messagesFromData(data));
      if (said !== "") {
        line += reportLabel !== null
          ? ` Report: ${ensureSentenceEnd(said)}`
          : ` SonarQube said: ${ensureSentenceEnd(said)}`;
      }
    }
    entries.push(line);
    entries.push(
      reportLabel !== null
        ? `  - ${reportLabel}, left for a human. The crew will not pick it up again in this run.`
        : `  - Rule ${rule}, left for a human. The crew will not pick it up again in this run.`
    );
  }
  for (const item of unfinishedItems(events)) {
    const filePart = item.file === null ? "" : ` — \`${item.file}\``;
    const prefix = repo === undefined ? `- \`${item.itemId}\`` : `- ${repo}: \`${item.itemId}\``;
    entries.push(`${prefix}${filePart} — unfinished: last recorded step was ${item.lastStep}`);
  }
  return entries;
}

export function renderLessonEntriesFor(sources: LedgerEvent[][]): string[] {
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const events of sources) {
    for (const event of events) {
      if (event.kind !== "lesson.saved") continue;
      const data = eventData(event);
      const rule = firstString(data, ["rule"]) ?? "";
      const itemId = event.itemId !== undefined && event.itemId !== "" ? event.itemId : NOT_RECORDED;
      const file = firstString(data, ["file"]) ?? itemId;
      const step = firstString(data, ["step"]) ?? event.step ?? "";
      const reason = firstString(data, ["reason"]);
      const content = firstString(data, ["content"]);
      const kind = firstString(data, ["kind"]) ?? "failure";
      const reasonText = reason ?? content ?? NOT_RECORDED;
      if (kind !== "success" && isInfrastructureProblem(step, reasonText)) continue;
      const key = lessonKey(rule, reasonText);
      if (seen.has(key)) continue;
      seen.add(key);
      const stepName = step === "" ? NOT_RECORDED : plainStepName(step);
      entries.push(`- \`${file}\` (${stepName}): ${shortenDetail(reasonText)}`);
    }
  }
  return entries;
}

export function renderLessonEntries(events: LedgerEvent[]): string[] {
  return renderLessonEntriesFor([events]);
}

export function creditNumberLines(credits: CreditsConfig | null, events: LedgerEvent[]): string[] {
  const waitMs = creditWaitMs(events);
  const waitLine =
    events.length === 0
      ? `- Time lost waiting for credits: ${NOT_RECORDED}`
      : `- Time lost waiting for credits: ${formatDuration(waitMs)}`;
  if (credits === null) {
    return [`- Model credits left (estimate): ${NOT_RECORDED}`, waitLine];
  }
  const estimate = estimateCredits(credits, [events]);
  const missing = estimate.missingCosts > 0 ? " (some steps have no recorded cost)" : "";
  return [
    `- Model credits left (estimate): ${estimate.estimate.toFixed(2)} INR${missing}`,
    waitLine
  ];
}

export function renderNumberLines(events: LedgerEvent[]): string[] {
  const hasEvents = events.length > 0;
  const mergedCount = hasEvents ? extractMerged(events).length : null;
  const counts = hasEvents ? mergedReportCounts(events) : null;
  const falseAlarms = hasEvents ? extractFalseAlarms(events).length : null;
  const sentBack = hasEvents ? countReviewerSendBacks(events) : null;
  const retried = hasEvents ? countAgentRetries(events) : null;
  const mergedWithoutReview = hasEvents ? countMergedWithoutReview([{ events }]) : null;
  const needsYouCount = hasEvents ? extractNeedsYou(events).length : null;
  const crashes = countCrashes(events);
  const cleanResumes = countCleanResumes(events);
  const runningHours = computeRunningHours(events);
  const totalHours = computeHours(events);
  const usage = sumUsage(events);
  const sonar = extractSonar(events);
  const repeated = extractRepeated(events);
  const credits = creditsFromEvents(events);
  const lines = [
    `- Merged: ${formatCount(mergedCount)}`,
    `- Real bugs fixed: ${formatCount(counts?.real ?? null)}`,
    `- Reported by users: ${formatCount(counts?.reported ?? null)}`,
    `- Tidy-ups: ${formatCount(counts?.tidy ?? null)}`,
    `- Sent back by the Reviewer: ${formatCount(sentBack)}`,
    `- Agent calls repeated: ${formatCount(retried)}`,
    `- Fixes merged without a review: ${formatCount(mergedWithoutReview)}`,
    `- SonarQube looks wrong: ${formatCount(falseAlarms)}`,
    `- Needs you: ${formatCount(needsYouCount)}`,
    ...sonarLines(sonar, { omitMissingSources: true }),
    `- Input tokens: ${formatTokens(usage?.inputTokens ?? null)}`,
    `- Cached input tokens: ${formatTokens(usage?.cachedInputTokens ?? null)}`,
    `- Output tokens: ${formatTokens(usage?.outputTokens ?? null)}`,
    `- Cost: ${formatCost(usage?.costInr ?? null)}`,
    ...creditNumberLines(credits, events),
    `- Time the crew was running: ${formatHours(runningHours)}`,
    `- Total time from first to last event: ${formatHours(totalHours)}`,
    `- Crashes survived: ${formatCount(crashes)}`
  ];
  if (cleanResumes > 0) lines.push(`- Resumed after a clean stop: ${cleanResumes}`);
  const mismatch = sonarMismatchSentence(sonar);
  if (mismatch !== null) lines.push("", mismatch);
  if (repeated !== null && repeated.length > 0) {
    lines.push("- Work repeated:");
    for (const entry of repeated) {
      lines.push(
        `  - \`${entry.itemId}\` attempt ${entry.attempt} step \`${entry.step}\`: ${entry.count} step.finished events`
      );
    }
  }
  return lines;
}

export interface StoryContext {
  repo: string | null;
  repos: string[];
  pickedUpCount: number;
  mergedCount: number;
  realBugsFixedCount: number;
  reportedBugsFixedCount: number;
  tidyUpsCount: number;
  falseAlarmCount: number;
  needsYouCount: number;
  unfinishedCount: number;
  failureCount: number;
  allFailuresMerged: boolean;
  firstFailureDetail: string | null;
  firstNeedsYouReason: string | null;
  provenUnmergedCount: number;
  shiftEnded: boolean;
  shiftError: boolean;
  crashes: number | null;
  sonarTimeouts: number;
  minutes: number | null;
  failedTargets: string[];
  missingLedgers: string[];
  unendedLedgers: string[];
}

function repoName(events: LedgerEvent[]): string | null {
  for (const event of events) {
    if (event.kind !== "crew.started") continue;
    const repo = firstString(eventData(event), ["repo"]);
    if (repo !== null) return repo;
  }
  return null;
}

function shiftEnding(events: LedgerEvent[]): { ended: boolean; error: boolean } {
  let lastStart = -1;
  let lastStop = -1;
  let lastStartFailed = -1;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (event.kind === "crew.started" || event.kind === "crew.resumed") lastStart = index;
    if (event.kind === "crew.stopped") lastStop = index;
    if (event.kind === "crew.start-failed") lastStartFailed = index;
  }
  if (lastStartFailed > lastStart && lastStartFailed > lastStop) {
    return { ended: true, error: true };
  }
  if (lastStart < 0 || lastStop <= lastStart) return { ended: false, error: false };
  const stopEvent = events[lastStop];
  const data = stopEvent === undefined ? {} : eventData(stopEvent);
  return { ended: true, error: firstString(data, ["error"]) !== null };
}

function countSonarTimeouts(events: LedgerEvent[]): number {
  const mergedIds = new Set<string>();
  for (const event of events) {
    if (event.kind === "item.merged" && event.itemId !== undefined) mergedIds.add(event.itemId);
  }
  let count = 0;
  for (const event of events) {
    if (event.kind !== "step.finished" || event.step !== "gate") continue;
    if (event.itemId === undefined || mergedIds.has(event.itemId)) continue;
    const data = eventData(event);
    const error = firstString(data, ["error", "reason"]);
    const findings = Array.isArray(data.findings)
      ? data.findings.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
      : [];
    const failed = data.ok === false || error !== null || findings.length > 0;
    if (!failed) continue;
    const detail = error ?? (findings.length > 0 ? findings.join("; ") : "step failed");
    if (/timed out/i.test(detail)) count += 1;
  }
  return count;
}

function countProvenUnmerged(events: LedgerEvent[]): number {
  const merged = new Set<string>();
  const itemIds = new Set<string>();
  for (const event of events) {
    if (event.itemId === undefined) continue;
    itemIds.add(event.itemId);
    if (event.kind === "item.merged") merged.add(event.itemId);
  }
  let count = 0;
  for (const itemId of itemIds) {
    if (merged.has(itemId)) continue;
    const proof = latestProofForItem(events, itemId);
    if (proof !== null && "file" in proof && proof.failedOnOld && proof.passedOnNew) count += 1;
  }
  return count;
}

export function storyContext(events: LedgerEvent[]): StoryContext {
  const pickedUp = pickedUpItemIds(events);
  const mergedIds = new Set<string>();
  const needsYouIds = new Set<string>();
  const falseAlarmIds = new Set<string>();
  for (const event of events) {
    if (event.itemId === undefined) continue;
    if (event.kind === "item.merged") mergedIds.add(event.itemId);
    if (event.kind === "item.needs-you") {
      if (eventData(event).falseAlarm === true) falseAlarmIds.add(event.itemId);
      else needsYouIds.add(event.itemId);
    }
  }
  const unfinishedCount = [...pickedUp].filter(
    (id) => !mergedIds.has(id) && !needsYouIds.has(id) && !falseAlarmIds.has(id)
  ).length;
  const failures = extractFailureRecords(events);
  const needsYou = extractNeedsYou(events);
  const counts = mergedReportCounts(events);
  const allFailuresMerged = failures.length > 0 && failures.every((failure) => mergedIds.has(failure.itemId));
  const shift = shiftEnding(events);
  const hours = computeRunningHours(events);
  const minutes = hours === null ? null : Math.round(hours * 60);
  const repo = repoName(events);
  return {
    repo,
    repos: repo === null ? [] : [repo],
    pickedUpCount: pickedUp.size,
    mergedCount: mergedIds.size,
    realBugsFixedCount: counts.real,
    reportedBugsFixedCount: counts.reported,
    tidyUpsCount: counts.tidy,
    falseAlarmCount: falseAlarmIds.size,
    needsYouCount: needsYouIds.size,
    unfinishedCount,
    failureCount: failures.length,
    allFailuresMerged,
    firstFailureDetail: failures.length > 0 ? shortenDetail(cleanTranscript(failures[0]!.detail)) : null,
    firstNeedsYouReason: needsYou.length > 0 ? shortenDetail(cleanTranscript(needsYou[0]!.reason)) : null,
    provenUnmergedCount: countProvenUnmerged(events),
    shiftEnded: shift.ended,
    shiftError: shift.error,
    crashes: countCrashes(events),
    sonarTimeouts: countSonarTimeouts(events),
    minutes,
    failedTargets: [],
    missingLedgers: [],
    unendedLedgers: shift.ended || repo === null ? [] : [repo]
  };
}

export interface CombineStoryOptions {
  repos: string[];
  failedTargets?: string[];
  missingLedgers?: string[];
}

export function combineStoryContexts(contexts: StoryContext[], options: CombineStoryOptions): StoryContext {
  const repos = [...options.repos];
  const missingLedgers = [...(options.missingLedgers ?? [])];
  const failedTargets = [...(options.failedTargets ?? [])];
  const sum = (pick: (ctx: StoryContext) => number): number =>
    contexts.reduce((total, ctx) => total + pick(ctx), 0);
  const failureCount = sum((ctx) => ctx.failureCount);
  const minutesValues = contexts.map((ctx) => ctx.minutes).filter((value): value is number => value !== null);
  const crashesValues = contexts.map((ctx) => ctx.crashes);
  let crashes: number | null = null;
  if (contexts.length > 0 && crashesValues.every((value): value is number => value !== null)) {
    crashes = crashesValues.reduce((total, value) => total + value, 0);
  }
  const unendedLedgers = repos.filter((repo, index) => {
    if (missingLedgers.includes(repo)) return false;
    const ctx = contexts[index];
    return ctx !== undefined && !ctx.shiftEnded;
  });
  return {
    repo: repos.length === 1 ? repos[0]! : null,
    repos,
    pickedUpCount: sum((ctx) => ctx.pickedUpCount),
    mergedCount: sum((ctx) => ctx.mergedCount),
    realBugsFixedCount: sum((ctx) => ctx.realBugsFixedCount),
    reportedBugsFixedCount: sum((ctx) => ctx.reportedBugsFixedCount),
    tidyUpsCount: sum((ctx) => ctx.tidyUpsCount),
    falseAlarmCount: sum((ctx) => ctx.falseAlarmCount),
    needsYouCount: sum((ctx) => ctx.needsYouCount),
    unfinishedCount: sum((ctx) => ctx.unfinishedCount),
    failureCount,
    allFailuresMerged:
      failureCount > 0 && contexts.every((ctx) => ctx.failureCount === 0 || ctx.allFailuresMerged),
    firstFailureDetail: contexts.find((ctx) => ctx.firstFailureDetail !== null)?.firstFailureDetail ?? null,
    firstNeedsYouReason: contexts.find((ctx) => ctx.firstNeedsYouReason !== null)?.firstNeedsYouReason ?? null,
    provenUnmergedCount: sum((ctx) => ctx.provenUnmergedCount),
    shiftEnded: contexts.length > 0 && contexts.every((ctx) => ctx.shiftEnded),
    shiftError: contexts.some((ctx) => ctx.shiftError),
    crashes,
    sonarTimeouts: sum((ctx) => ctx.sonarTimeouts),
    minutes: minutesValues.length === 0 ? null : minutesValues.reduce((total, value) => total + value, 0),
    failedTargets,
    missingLedgers,
    unendedLedgers
  };
}

function workSentence(ctx: StoryContext): string {
  let prefix: string;
  if (ctx.repos.length > 1) {
    prefix = `The crew worked through ${ctx.repos.length} repos (${ctx.repos.join(", ")}) and `;
  } else if (ctx.repo !== null) {
    prefix = `The crew worked on ${ctx.repo} and `;
  } else {
    prefix = "The crew ";
  }
  if (ctx.pickedUpCount === 0) {
    return `${prefix}picked up no jobs.`;
  }
  const jobs = ctx.pickedUpCount === 1 ? "job" : "jobs";
  const base = `${prefix}picked up ${ctx.pickedUpCount} ${jobs}`;
  if (ctx.pickedUpCount === 1) {
    if (ctx.mergedCount === 1) return `${base} and merged it.`;
    if (ctx.needsYouCount === 1) return `${base} and handed it to you.`;
    if (ctx.unfinishedCount === 1) return `${base} and left it unfinished.`;
  }
  if (ctx.mergedCount === ctx.pickedUpCount && ctx.needsYouCount === 0 && ctx.unfinishedCount === 0) {
    return `${base} and merged all ${ctx.mergedCount}.`;
  }
  const parts: string[] = [];
  if (ctx.mergedCount > 0) parts.push(`${ctx.mergedCount} merged`);
  if (ctx.needsYouCount > 0) parts.push(`${ctx.needsYouCount} handed to you`);
  if (ctx.unfinishedCount > 0) parts.push(`${ctx.unfinishedCount} unfinished`);
  if (parts.length === 0) return `${base}.`;
  return `${base}: ${parts.join(", ")}.`;
}

function sonarTimeoutSentence(count: number): string {
  if (count === 1) return "The crew waited for a SonarQube check once and it never came.";
  return `The crew waited for a SonarQube check ${count} times and it never came.`;
}

function capitalizeFirst(text: string): string {
  if (text === "") return text;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function statusSentence(ctx: StoryContext): string {
  const clauses: string[] = [];
  if (ctx.needsYouCount > 0) {
    if (ctx.needsYouCount === 1) {
      if (ctx.mergedCount === 0 && ctx.sonarTimeouts > 0) {
        clauses.push("1 job waits for you");
      } else if (ctx.firstNeedsYouReason !== null) {
        clauses.push(`1 job waits for you: ${trimPeriod(ctx.firstNeedsYouReason)}`);
      } else {
        clauses.push("1 job waits for you");
      }
    } else {
      clauses.push(`${ctx.needsYouCount} jobs wait for you`);
    }
  }
  if (ctx.unfinishedCount > 0) {
    clauses.push(ctx.unfinishedCount === 1 ? "1 job is unfinished" : `${ctx.unfinishedCount} jobs are unfinished`);
  }
  if (ctx.provenUnmergedCount > 0) {
    clauses.push(
      ctx.provenUnmergedCount === 1
        ? "1 fix is proven but not merged"
        : `${ctx.provenUnmergedCount} fixes are proven but not merged`
    );
  }
  if (ctx.falseAlarmCount > 0) {
    clauses.push(
      ctx.falseAlarmCount === 1
        ? "SonarQube looks wrong on 1 finding"
        : `SonarQube looks wrong on ${ctx.falseAlarmCount} findings`
    );
  }
  if (ctx.failedTargets.length > 0) {
    const verb = ctx.failedTargets.length === 1 ? "stopped with an error" : "stopped with errors";
    clauses.push(`${listNames(ctx.failedTargets)} ${verb}`);
  }
  if (ctx.missingLedgers.length > 0) {
    clauses.push(`no ledger is recorded for ${listNames(ctx.missingLedgers)}`);
  }
  if (!ctx.shiftEnded) {
    if (ctx.repos.length > 1) {
      if (ctx.unendedLedgers.length > 0) {
        const names = listNames(ctx.unendedLedgers);
        const ledgerWord = ctx.unendedLedgers.length === 1 ? "ledger" : "ledgers";
        const verb = ctx.unendedLedgers.length === 1 ? "does" : "do";
        clauses.push(`the ${ledgerWord} for ${names} ${verb} not show the shift ending, so this may not be the whole story`);
      }
    } else if (ctx.missingLedgers.length === 0) {
      clauses.push("the ledger does not show the shift ending, so this may not be the whole story");
    }
  }
  if (ctx.shiftError) {
    clauses.push("the shift stopped with an error");
  }
  const timeoutSentence =
    ctx.mergedCount === 0 && ctx.sonarTimeouts > 0 ? sonarTimeoutSentence(ctx.sonarTimeouts) : null;
  if (clauses.length > 0) {
    const sentence = `${capitalizeFirst(clauses.join("; "))}.`;
    return timeoutSentence === null ? sentence : `${sentence} ${timeoutSentence}`;
  }
  if (timeoutSentence !== null) return timeoutSentence;
  if (ctx.failureCount > 0) {
    if (
      ctx.allFailuresMerged &&
      ctx.shiftEnded &&
      !ctx.shiftError &&
      ctx.unfinishedCount === 0 &&
      ctx.provenUnmergedCount === 0 &&
      ctx.needsYouCount === 0
    ) {
      const steps = ctx.failureCount === 1 ? "step" : "steps";
      const verb = ctx.failureCount === 1 ? "was" : "were";
      return `${ctx.failureCount} ${steps} failed along the way and ${verb} sorted out; nothing is waiting for you.`;
    }
    const first = trimPeriod(ctx.firstFailureDetail ?? "a step failed");
    if (ctx.failureCount === 1) return `What went wrong: ${first}.`;
    return `What went wrong: ${first} (and ${ctx.failureCount - 1} more).`;
  }
  return "Nothing is waiting for you.";
}

function humourSentences(ctx: StoryContext): string[] {
  const sentences: string[] = [];
  if (ctx.crashes !== null && ctx.crashes > 0) {
    if (ctx.crashes === 1) sentences.push("The crew went down once and clocked back in once.");
    else sentences.push(`The crew went down ${ctx.crashes} times and clocked back in ${ctx.crashes} times.`);
  }
  if (ctx.minutes !== null && ctx.minutes >= 1 && ctx.minutes < 60) {
    const unit = ctx.minutes === 1 ? "minute" : "minutes";
    sentences.push(`The crew worked for ${ctx.minutes} ${unit} in all, so "night" is a courtesy title.`);
  }
  return sentences;
}

function fixesSentence(ctx: StoryContext): string | null {
  if (ctx.mergedCount === 0) return null;
  const real = ctx.realBugsFixedCount;
  const reported = ctx.reportedBugsFixedCount;
  const tidy = ctx.tidyUpsCount;
  let text: string;
  if (real > 0) {
    text = `fixed ${real} real ${real === 1 ? "bug" : "bugs"}`;
    if (reported > 0) {
      text +=
        reported === 1
          ? ", 1 of them reported by a user"
          : `, ${reported} of them reported by users`;
    }
    if (tidy > 0) {
      const tidyPart = `made ${tidy} ${tidy === 1 ? "tidy-up" : "tidy-ups"}`;
      text += reported > 0 ? `, and ${tidyPart}` : ` and ${tidyPart}`;
    }
  } else {
    text = "fixed no real bugs";
    if (tidy > 0) text += ` and made ${tidy} ${tidy === 1 ? "tidy-up" : "tidy-ups"}`;
  }
  return `It ${text}.`;
}

export function buildStoryFromContext(ctx: StoryContext): string {
  const sentences: string[] = [];
  if (ctx.mergedCount === 0) {
    sentences.push("Nothing was merged, so this is a report, not a victory lap.");
  }
  sentences.push(workSentence(ctx));
  const fixes = fixesSentence(ctx);
  if (fixes !== null) sentences.push(fixes);
  sentences.push(statusSentence(ctx));
  if (ctx.mergedCount > 0) {
    sentences.push(...humourSentences(ctx));
  }
  return sentences.join(" ");
}

export function noWorkStory(failedTargets: string[]): string {
  if (failedTargets.length === 0) return "No work is recorded.";
  const verb = failedTargets.length === 1 ? "stopped with an error" : "stopped with errors";
  return `Nothing was merged and no work is recorded. ${listNames(failedTargets)} ${verb}.`;
}

export function buildStory(events: LedgerEvent[]): string {
  if (events.length === 0) return "The ledger is empty, so there is no story to tell.";
  return buildStoryFromContext(storyContext(events));
}

export function renderCrashLine(events: LedgerEvent[], repo?: string): string | null {
  const crashes = countCrashes(events);
  if (crashes === null || crashes <= 0) return null;
  const repeated = extractRepeated(events);
  const times = crashes === 1 ? "once" : `${crashes} times`;
  const eachTime = crashes === 1 ? "" : " each time";
  const prefix = repo === undefined ? "- " : `- ${repo}: `;
  let line = `${prefix}The crew went down ${times} and resumed from its saved state${eachTime}.`;
  if (repeated !== null && repeated.length === 0) line += " No finished step ran twice.";
  return line;
}

export function buildMorningReport(events: LedgerEvent[], runId: string): string {
  const parts: string[] = [`# Morning report — ${runId}`, "", buildStory(events), ""];
  const sources: MergedSource[] = [{ events }];
  const realBugs = renderRealBugsFixed(sources);
  parts.push("## Real bugs fixed", "", ...(realBugs.length > 0 ? realBugs : ["None tonight."]), "");
  const tidyUps = renderTidyUps(sources);
  if (tidyUps.length > 0) {
    parts.push("## Tidy-ups", "", "These keep the behaviour the same. They fix no bug.", "", ...tidyUps, "");
  }
  const falseAlarms = renderFalseAlarms(sources);
  if (falseAlarms.length > 0) {
    parts.push(
      "## SonarQube looks wrong here",
      "",
      "The crew left this code alone. Mark each as a false positive if you agree.",
      "",
      ...falseAlarms,
      ""
    );
  }
  const modelSection = renderModelSection(events);
  if (modelSection !== "") parts.push(modelSection, "");
  const triageSection = renderTriageSection(events);
  if (triageSection !== "") parts.push(triageSection, "");
  const needsHumanEntries = renderNeedsHumanEntries(events);
  if (needsHumanEntries.length > 0) {
    parts.push("## Needs you", "", ...needsHumanEntries, "");
  }
  const failureEntries = renderFailureEntries(events);
  const crashLine = renderCrashLine(events);
  const waitLines = renderServiceWaitLines(events);
  const wrongLines = [...failureEntries, ...(crashLine === null ? [] : [crashLine]), ...waitLines];
  if (wrongLines.length > 0) {
    parts.push("## What went wrong", "", ...wrongLines, "");
  }
  const lessonEntries = renderLessonEntries(events);
  if (lessonEntries.length > 0) {
    parts.push("## Lessons learned", "", ...lessonEntries, "");
  }
  parts.push("## The numbers", "", ...renderNumberLines(events), "");
  return parts.join("\n");
}
