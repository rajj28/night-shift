import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { creditsFromEvents, readCreditsConfig } from "./credits.ts";
import { openLedger } from "./ledger.ts";
import { compareStrings } from "./queue.ts";
import { describeNightEvent, formatDuration, readNightEvents, type NightEvent } from "./night-log.ts";
import { renderTriageSection } from "./triage.ts";
import {
  NOT_RECORDED,
  buildMorningReport,
  buildStoryFromContext,
  cleanTranscript,
  combineStoryContexts,
  computeHours,
  computeRunningHours,
  countAgentRetries,
  countCrashes,
  countMergedWithoutReview,
  countReviewerSendBacks,
  creditNumberLines,
  eventData,
  extractFailures,
  extractMerged,
  extractRepeated,
  extractSonar,
  firstNumber,
  firstString,
  formatCost,
  formatCount,
  formatHours,
  formatTokens,
  isRecord,
  noWorkStory,
  renderCrashLine,
  renderFailureEntries,
  renderFalseAlarms,
  renderLessonEntriesFor,
  renderModelSection,
  renderNeedsHumanEntries,
  renderRealBugsFixed,
  renderServiceWaitLines,
  renderSonarSection,
  renderTidyUps,
  resolveRunId,
  shortenDetail,
  storyContext,
  sumUsage
} from "./story.ts";
import type { RepeatedWork, StoryContext } from "./story.ts";
import type { CreditsConfig, LedgerEvent } from "./types.ts";

/** Write runs/<runId>/MORNING.md from the run ledger and return its markdown. */
export function writeMorningReport(runDir: string): string {
  const events = openLedger(runDir).read();
  const runId = resolveRunId(events, runDir);
  const markdown = buildMorningReport(events, runId);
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

export function readJsonLines<T>(path: string): T[] {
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

function retryOutcome(retry: TargetRetryInfo): string {
  if (!retry.finished) return "The outcome is not recorded.";
  if (retry.status === "failed") {
    if (retry.error === null) return "It failed again.";
    const error = shortenDetail(cleanTranscript(retry.error));
    return `It failed again (${error}).`;
  }
  const parts: string[] = [];
  if (retry.merged !== null) parts.push(`merged ${retry.merged}`);
  if (retry.needsYou !== null) parts.push(`needs you ${retry.needsYou}`);
  if (parts.length === 0) return "The outcome is not recorded.";
  return `It ${parts.join(", ")}.`;
}

function renderTargetRetry(retry: TargetRetryInfo | null): string | null {
  if (retry === null) return null;
  if (!retry.finished) return "The crew tried again; the outcome is not recorded.";
  if (retry.status === "failed") {
    if (retry.error === null) return "The crew tried again and it failed again.";
    const error = shortenDetail(cleanTranscript(retry.error));
    return `The crew tried again and it failed again (${error}).`;
  }
  const parts: string[] = [];
  if (retry.merged !== null) parts.push(`merged ${retry.merged}`);
  if (retry.needsYou !== null) parts.push(`needs you ${retry.needsYou}`);
  if (parts.length === 0) return "The crew tried again; the outcome is not recorded.";
  return `The crew tried again: ${parts.join(", ")}.`;
}

function failedTargetNames(shiftEvents: ShiftEvent[]): string[] {
  const names: string[] = [];
  for (let index = 0; index < shiftEvents.length; index += 1) {
    const event = shiftEvents[index];
    if (event === undefined || event.kind !== "target.failed") continue;
    const repo = event.target !== undefined && event.target !== "" ? event.target : "target";
    if (names.includes(repo)) continue;
    const retried = shiftEvents.slice(index + 1).some((later) => {
      if (later.target !== repo || later.kind !== "target.retry.finished") return false;
      const data = eventData(later);
      const status = firstString(data, ["status"]) ?? (data.ok === false ? "failed" : "finished");
      return status !== "failed";
    });
    if (!retried) names.push(repo);
  }
  return names;
}

function renderTargetFailureEntries(shiftEvents: ShiftEvent[], targets: ShiftTargetInfo[]): string[] {
  const repos = new Set<string>();
  for (const event of shiftEvents) {
    if (event.kind !== "target.failed" && event.kind !== "target.retry.started" && event.kind !== "target.retry.finished") continue;
    if (event.target !== undefined && event.target !== "") repos.add(event.target);
  }
  const ordered = [
    ...targets.map((target) => target.repo).filter((repo) => repos.has(repo)),
    ...[...repos].filter((repo) => !targets.some((target) => target.repo === repo)).sort(compareStrings)
  ];
  const entries: string[] = [];
  for (const repo of ordered) {
    const failedEvent = shiftEvents.find((event) => event.kind === "target.failed" && event.target === repo);
    const retry = extractTargetRetry(shiftEvents, repo);
    if (failedEvent === undefined && retry === null) continue;
    if (failedEvent === undefined) {
      const outcome = retry === null ? null : retryOutcome(retry);
      let line = `- **${repo}** was tried again.`;
      if (outcome !== null) line += ` ${outcome}`;
      entries.push(line);
      continue;
    }
    const error = firstString(eventData(failedEvent), ["error", "reason"]) ?? NOT_RECORDED;
    const detail = shortenDetail(cleanTranscript(error));
    let line = `- **${repo}** stopped with an error: ${detail.endsWith(".") ? detail : `${detail}.`}`;
    const retryText = renderTargetRetry(retry);
    if (retryText !== null) line += ` ${retryText}`;
    entries.push(line);
  }
  return entries;
}

interface ShiftTargetData {
  repo: string;
  events: LedgerEvent[];
  context: StoryContext;
  sonar: ReturnType<typeof extractSonar>;
}

function nightEventTime(ts: string): string {
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? formatLocalTime(new Date(ms)) : ts;
}

function lowerFirst(text: string): string {
  return text.length === 0 ? text : text.charAt(0).toLowerCase() + text.slice(1);
}

function durationBetween(fromTs: string, toTs: string): string {
  const from = Date.parse(fromTs);
  const to = Date.parse(toTs);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return formatDuration(0);
  return formatDuration(Math.max(0, to - from));
}

function crewEndedSentence(event: NightEvent): string {
  const data = event.data ?? {};
  const ranMs = firstNumber(data, ["ranMs"]) ?? 0;
  const signal = firstString(data, ["signal"]);
  if (signal !== null) return `the crew process was killed by ${signal} after ${formatDuration(ranMs)}.`;
  const exitCode = firstNumber(data, ["exitCode"]);
  if (exitCode !== null) {
    return `the crew process ended with exit code ${exitCode} after ${formatDuration(ranMs)}.`;
  }
  const error = firstString(data, ["error"]);
  if (error !== null) return `the crew process ended: ${error}`;
  if (data.known === false) {
    return "the crew process ended; the reason is not known because an earlier supervisor had started it.";
  }
  return `the crew process ended after ${formatDuration(ranMs)}.`;
}

function resumedSentence(event: NightEvent, fromTs: string): string {
  const duration = durationBetween(fromTs, event.ts);
  if (event.data?.by === "script") {
    return `The night was started again automatically by scripts/night.cmd ${duration} later.`;
  }
  return `The night was started again by hand ${duration} later.`;
}

function nextCrewEndedOutcome(nightEvents: NightEvent[], index: number): string | null {
  const event = nightEvents[index];
  if (event === undefined) return null;
  for (let nextIndex = index + 1; nextIndex < nightEvents.length; nextIndex += 1) {
    const next = nightEvents[nextIndex];
    if (next === undefined) continue;
    if (next.kind === "night.finished") return null;
    if (next.kind === "night.crew-started") {
      return `It was restarted automatically ${durationBetween(event.ts, next.ts)} later.`;
    }
    if (next.kind === "night.resumed") return resumedSentence(next, event.ts);
    if (next.kind === "night.gave-up" || next.kind === "night.stopped") {
      return "It was not started again.";
    }
  }
  return "It was not started again.";
}

function crewEndedExplains(nightEvents: NightEvent[], index: number, lastSeen: string): boolean {
  for (let previous = index - 1; previous >= 0; previous -= 1) {
    const event = nightEvents[previous];
    if (event === undefined) continue;
    if (event.ts === lastSeen) return event.kind === "night.crew-ended";
  }
  return false;
}

function newestEventBefore(
  resumeTs: string,
  nightEvents: NightEvent[],
  resumeIndex: number,
  targetEvents: LedgerEvent[]
): string | null {
  const resumeMs = Date.parse(resumeTs);
  if (!Number.isFinite(resumeMs)) return null;
  let newestMs = -Infinity;
  let newestTs: string | null = null;
  const consider = (ts: string): void => {
    const ms = Date.parse(ts);
    if (!Number.isFinite(ms) || ms >= resumeMs) return;
    if (ms > newestMs) {
      newestMs = ms;
      newestTs = ts;
    }
  };
  for (let index = 0; index < resumeIndex; index += 1) {
    const event = nightEvents[index];
    if (event !== undefined) consider(event.ts);
  }
  for (const event of targetEvents) consider(event.ts);
  return newestTs;
}

function newerTimestamp(candidate: string | null, current: string): string {
  if (candidate === null) return current;
  const candidateMs = Date.parse(candidate);
  const currentMs = Date.parse(current);
  if (!Number.isFinite(candidateMs)) return current;
  if (!Number.isFinite(currentMs)) return candidate;
  return candidateMs > currentMs ? candidate : current;
}

function renderNightWrongLines(nightEvents: NightEvent[], targetEvents: LedgerEvent[]): string[] {
  const entries: { ts: number; text: string }[] = [];
  const add = (ts: string, text: string): void => {
    const ms = Date.parse(ts);
    entries.push({ ts: Number.isFinite(ms) ? ms : 0, text: `- ${nightEventTime(ts)}: ${text}` });
  };
  for (let index = 0; index < nightEvents.length; index += 1) {
    const event = nightEvents[index];
    if (event === undefined) continue;
    if (event.kind === "night.crew-ended") {
      const outcome = nextCrewEndedOutcome(nightEvents, index);
      if (outcome === null) continue;
      add(event.ts, `${crewEndedSentence(event)} ${outcome}`);
    } else if (event.kind === "night.resumed") {
      const lastSeen = firstString(event.data ?? {}, ["lastSeen"]);
      if (lastSeen !== null && !crewEndedExplains(nightEvents, index, lastSeen)) {
        const newest = newestEventBefore(event.ts, nightEvents, index, targetEvents);
        const fromTs = newerTimestamp(newest, lastSeen);
        add(fromTs, `the supervisor was killed. ${resumedSentence(event, fromTs)}`);
      }
    } else if (event.kind === "night.gave-up" || event.kind === "night.stopped") {
      add(event.ts, lowerFirst(describeNightEvent(event)));
    }
  }
  entries.sort((a, b) => a.ts - b.ts);
  return entries.map((entry) => entry.text);
}

function creditsFromShiftEvents(shiftEvents: ShiftEvent[]): CreditsConfig | null {
  for (const event of shiftEvents) {
    if (event.kind !== "shift.started") continue;
    const credits = readCreditsConfig(eventData(event).credits);
    if (credits !== null) return credits;
  }
  return null;
}

function buildShiftMorningReport(
  shiftDir: string,
  shiftEvents: ShiftEvent[],
  nightEvents: NightEvent[]
): string {
  const shiftId = resolveShiftId(shiftEvents, shiftDir);
  const targets = shiftTargets(shiftEvents);
  const data: ShiftTargetData[] = [];
  const repeated: RepeatedWork[] = [];
  let totalEvents = 0;
  let failureCount = 0;
  for (const target of targets) {
    const events = readTargetLedger(target.runDir);
    totalEvents += events.length;
    failureCount += extractFailures(events).length;
    const targetRepeated = extractRepeated(events);
    if (targetRepeated !== null) {
      for (const entry of targetRepeated) {
        repeated.push({ ...entry, itemId: `${target.repo}/${entry.itemId}` });
      }
    }
    data.push({ repo: target.repo, events, context: storyContext(events), sonar: extractSonar(events) });
  }
  const targetFailedEvents = shiftEvents.filter((event) => event.kind === "target.failed");
  failureCount += targetFailedEvents.length;
  const missingLedgers = data.filter((entry) => entry.events.length === 0).map((entry) => entry.repo);
  const combined = combineStoryContexts(
    data.map((entry) => entry.context),
    { repos: data.map((entry) => entry.repo), failedTargets: failedTargetNames(shiftEvents), missingLedgers }
  );
  const hasEvents = totalEvents > 0;
  const story = !hasEvents ? noWorkStory(combined.failedTargets) : buildStoryFromContext(combined);
  const mergedCount = hasEvents ? combined.mergedCount : null;
  const needsYouCount = hasEvents ? combined.needsYouCount : null;
  const realBugsFixedCount = hasEvents ? combined.realBugsFixedCount : null;
  const reportedBugsFixedCount = hasEvents ? combined.reportedBugsFixedCount : null;
  const tidyUpsCount = hasEvents ? combined.tidyUpsCount : null;
  const falseAlarmCount = hasEvents ? combined.falseAlarmCount : null;
  const crashes = combined.crashes;
  const allEvents = data.flatMap((entry) => entry.events);
  const sentBackCount = hasEvents ? countReviewerSendBacks(allEvents) : null;
  const retriedCount = hasEvents ? countAgentRetries(allEvents) : null;
  const credits = creditsFromShiftEvents(shiftEvents) ?? creditsFromEvents(allEvents);
  const usage = sumUsage(allEvents);
  const runningValues = data
    .map((entry) => computeRunningHours(entry.events))
    .filter((value): value is number => value !== null);
  const runningHours = runningValues.length === 0 ? null : runningValues.reduce((total, value) => total + value, 0);
  const totalHours = computeHours(allEvents);
  const automaticRestarts = nightEvents.filter((event) => {
    if (event.kind === "night.crew-started") {
      const restart = firstNumber(event.data ?? {}, ["restart"]);
      return restart !== null && restart >= 1;
    }
    return event.kind === "night.resumed" && event.data?.by === "script";
  }).length;
  const manualRestarts = nightEvents.filter(
    (event) => event.kind === "night.resumed" && event.data?.by !== "script"
  ).length;
  const totalRestarts = automaticRestarts + manualRestarts;
  const failurePart =
    failureCount > 0 ? `${failureCount} failure${failureCount === 1 ? "" : "s"}` : "";
  const restartPart =
    totalRestarts > 0 ? `${totalRestarts} restart${totalRestarts === 1 ? "" : "s"}` : "";
  const whatWentWrong =
    [failurePart, restartPart].filter((part) => part !== "").join(", ") || "nothing recorded";
  const parts: string[] = [`# Morning report — ${shiftId}`, "", story, ""];
  const sources = data.map((entry) => ({ events: entry.events, repo: entry.repo }));
  const mergedWithoutReviewCount = hasEvents ? countMergedWithoutReview(sources) : null;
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
  const modelSection = renderModelSection(allEvents);
  if (modelSection !== "") parts.push(modelSection, "");
  const triageSection = renderTriageSection(allEvents);
  if (triageSection !== "") parts.push(triageSection, "");
  const wrongLines = [
    ...data.flatMap((entry) => renderFailureEntries(entry.events, entry.repo)),
    ...renderTargetFailureEntries(shiftEvents, targets),
    ...data.flatMap((entry) => {
      const line = renderCrashLine(entry.events, entry.repo);
      return line === null ? [] : [line];
    }),
    ...data.flatMap((entry) => renderServiceWaitLines(entry.events, entry.repo)),
    ...renderNightWrongLines(nightEvents, allEvents)
  ];
  if (wrongLines.length > 0) parts.push("## What went wrong", "", ...wrongLines, "");
  const needsHumanEntries = data.flatMap((entry) => renderNeedsHumanEntries(entry.events, entry.repo));
  if (needsHumanEntries.length > 0) parts.push("## Needs you", "", ...needsHumanEntries, "");
  const lessonEntries = renderLessonEntriesFor(data.map((entry) => entry.events));
  if (lessonEntries.length > 0) parts.push("## Lessons learned", "", ...lessonEntries, "");
  const numberLines = [
    `- Merged: ${formatCount(mergedCount)}`,
    `- Real bugs fixed: ${formatCount(realBugsFixedCount)}`,
    `- Reported by users: ${formatCount(reportedBugsFixedCount)}`,
    `- Tidy-ups: ${formatCount(tidyUpsCount)}`,
    `- Sent back by the Reviewer: ${formatCount(sentBackCount)}`,
    `- Agent calls repeated: ${formatCount(retriedCount)}`,
    `- Fixes merged without a review: ${formatCount(mergedWithoutReviewCount)}`,
    `- SonarQube looks wrong: ${formatCount(falseAlarmCount)}`,
    `- Needs you: ${formatCount(needsYouCount)}`,
    `- What went wrong: ${whatWentWrong}`,
    `- Input tokens: ${formatTokens(usage?.inputTokens ?? null)}`,
    `- Cached input tokens: ${formatTokens(usage?.cachedInputTokens ?? null)}`,
    `- Output tokens: ${formatTokens(usage?.outputTokens ?? null)}`,
    `- Cost: ${formatCost(usage?.costInr ?? null)}`,
    ...creditNumberLines(credits, allEvents),
    `- Time the crew was running: ${formatHours(runningHours)}`,
    `- Total time from first to last event: ${formatHours(totalHours)}`,
    `- Crashes survived: ${formatCount(crashes)}`
  ];
  if (nightEvents.length > 0) {
    numberLines.push(`- Automatic restarts: ${formatCount(automaticRestarts)}`);
    if (manualRestarts > 0) numberLines.push(`- Started again by hand: ${formatCount(manualRestarts)}`);
  }
  if (repeated.length > 0) {
    numberLines.push("- Work repeated:");
    for (const entry of repeated) {
      numberLines.push(
        `  - \`${entry.itemId}\` attempt ${entry.attempt} step \`${entry.step}\`: ${entry.count} step.finished events`
      );
    }
  }
  for (const entry of data) {
    numberLines.push("", `### ${entry.repo}`, renderSonarSection(entry.sonar, { omitMissingSources: true }));
  }
  parts.push("## The numbers", "", ...numberLines, "");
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
      const reportLabel = firstString(data, ["reportLabel"]);
      let detail = status ?? reason ?? findings;
      if (detail === "" && reportLabel !== null) detail = reportLabel;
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
    case "service.recovered": {
      const service = firstString(data, ["service"]) ?? "service";
      const waits = firstNumber(data, ["waits"]) ?? 0;
      const waitedMs = firstNumber(data, ["waitedMs"]) ?? 0;
      const minutes = Math.round(waitedMs / 60_000);
      return `${service} is back after ${waits} pause${waits === 1 ? "" : "s"}, about ${minutes} min`;
    }
    case "credits.low": {
      const estimate = firstNumber(data, ["estimate"]);
      const missing = firstNumber(data, ["missingCosts"]) ?? 0;
      const amount = estimate === null ? NOT_RECORDED : `${estimate.toFixed(2)} INR`;
      const note = missing > 0 ? ", some steps have no recorded cost" : "";
      return `model credits low: about ${amount} left (estimate)${note}`;
    }
    case "scan.started": {
      const kind = firstString(data, ["scanKind"]) ?? "SonarQube";
      return `started ${kind} scan`;
    }
    case "agent.started": {
      const role = firstString(data, ["agent", "role"]) ?? "agent";
      return `started ${role} for ${item}${attempt}`;
    }
    case "agent.finished": {
      const role = firstString(data, ["agent", "role"]) ?? "agent";
      const answer = firstString(data, ["answer"]);
      const reason = firstString(data, ["reason"]);
      const status = data.ok === false ? `failed${reason === null ? "" : `: ${reason}`}` : "finished";
      return `${status} ${role} for ${item}${attempt}${answer === null ? "" : `: ${answer}`}`;
    }
    case "agent.retried": {
      const role = firstString(data, ["agent", "role"]) ?? "agent";
      const provider = firstString(data, ["provider"]) ?? "main";
      const reason = firstString(data, ["reason"]);
      return `repeated ${role} on ${provider}${reason === null ? "" : `: ${reason}`}`;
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
    case "model.switch": {
      const role = firstString(data, ["role"]) ?? "model";
      const from = firstString(data, ["from"]) ?? "main";
      const to = firstString(data, ["to"]) ?? "main";
      const reason = firstString(data, ["reason"]);
      const action =
        to === "main"
          ? `${role} went back to main`
          : `${role} switched from ${from} to ${to}`;
      return `${action}${reason === null ? "" : `: ${reason}`}`;
    }
    case "model.skip": {
      const role = firstString(data, ["role"]) ?? "model";
      const backup = firstString(data, ["backup"]) ?? "backup";
      const reason = firstString(data, ["reason"]);
      return `skipped ${backup} for ${role}${reason === null ? "" : `: ${reason}`}`;
    }
    case "model.probe": {
      const role = firstString(data, ["role"]) ?? "model";
      const reason = firstString(data, ["reason"]);
      if (data.ok === true) return `main provider works for ${role}`;
      return `main provider still failing for ${role}${reason === null ? "" : `: ${reason}`}`;
    }
    case "triage.started": {
      const repo = firstString(data, ["repo"]) ?? "the repo";
      const total = firstNumber(data, ["total"]);
      return `triage started for ${repo}${total === null ? "" : `: ${total} open bug reports`}`;
    }
    case "triage.batch": {
      const repo = firstString(data, ["repo"]) ?? "the repo";
      const numbers = Array.isArray(data.numbers) ? data.numbers.length : 0;
      return `triage sorted ${numbers} bug report${numbers === 1 ? "" : "s"} for ${repo}`;
    }
    case "triage.finished": {
      const repo = firstString(data, ["repo"]) ?? "the repo";
      const reason = firstString(data, ["reason"]);
      if (data.stopped === true) {
        return `triage stopped for ${repo}${reason === null ? "" : `: ${reason}`}`;
      }
      return `triage finished for ${repo}`;
    }
    case "triage.note": {
      const repo = firstString(data, ["repo"]) ?? "the repo";
      const reason = firstString(data, ["reason"]);
      return `triage note for ${repo}${reason === null ? "" : `: ${reason}`}`;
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

function buildShiftLog(
  shiftDir: string,
  shiftEvents: ShiftEvent[],
  nightEvents: NightEvent[]
): string {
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
    let outageOpen = false;
    for (const event of readTargetLedger(target.runDir)) {
      if (event.kind === "service.waiting") {
        if (outageOpen) continue;
        outageOpen = true;
      } else if (event.kind === "service.recovered") {
        outageOpen = false;
      }
      addLine(
        event.ts,
        target.repo,
        event.agent,
        describeLedgerEvent(event),
        linkFromData(eventData(event))
      );
    }
  }
  for (const event of nightEvents) {
    addLine(event.ts, "shift", "supervisor", describeNightEvent(event), "");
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
  const nightEvents = readNightEvents(shiftDir);
  const morning = buildShiftMorningReport(shiftDir, shiftEvents, nightEvents);
  const log = buildShiftLog(shiftDir, shiftEvents, nightEvents);
  mkdirSync(shiftDir, { recursive: true });
  writeFileSync(join(shiftDir, "MORNING.md"), morning, "utf8");
  writeFileSync(join(shiftDir, "LOG.md"), log, "utf8");
  return morning;
}
