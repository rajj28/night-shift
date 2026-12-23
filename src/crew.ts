import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agent,
  defineTeam,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge
} from "@future-agi/omega-core";
import type {
  AgentWorkflow,
  AgentWorkflowCheckpoint,
  AgentWorkflowRunOutput,
  AgentWorkflowStreamEvent,
  JsonObject,
  JsonValue,
  OmegaWorkflowStepLike,
  ToolDefinition
} from "@future-agi/omega-core";
import { DEFAULT_PROOF_TIMEOUT_MS } from "./config.ts";
import {
  CREDIT_WAIT_MS,
  estimateCredits,
  hasCreditAlert,
  isCreditRefusalError,
  isCreditRefusalText
} from "./credits.ts";
import {
  backupAgentsProvider,
  backupCoderProvider,
  backupServesRole,
  createFallbackPort,
  isBackupLimitText,
  mainAgentsProvider,
  mainCoderProvider,
  parseRetryAt
} from "./fallback.ts";
import { checkDiff, isProtectedConfig } from "./guard.ts";
import { matchesStatusPattern, stripTrailingSlashes } from "./http.ts";
import {
  isTestFile,
  runInvestigatorStep,
  validateBrief,
  type InvestigatorStepOutcome
} from "./investigator.ts";
import { createLessons, sanitizeLesson } from "./lessons.ts";
import { ensureNightTag, itemBranch, nightTag } from "./night-tag.ts";
import {
  checkProof,
  isRequiredProof,
  parseNoProof,
  proofFileFor,
  proofFromLedger,
  type ProofRecord
} from "./proof.ts";
import {
  issuesToItems,
  REPORTED_BUG_RULE,
  reportForItem,
  reportLabelFor,
  reportsToItems,
  type DurableQueue
} from "./queue.ts";
import { writeMorningReport } from "./report.ts";
import { reviewSummaryFor } from "./story.ts";
import { appendLine, readJson, writeJsonAtomic } from "./store.ts";
import { runTriage } from "./triage.ts";
import { childEnv, RefusedError } from "./worktree.ts";
import type {
  AgentCallContext,
  AgentName,
  AgentProviderSelection,
  BriefFile,
  CheckRun,
  CoderProviderConfig,
  CommandResult,
  Config,
  Crew,
  CrewDeps,
  CrewResult,
  CreditsConfig,
  FallbackConfig,
  FallbackPort,
  InvestigationBrief,
  InvestigatorAgentLog,
  Item,
  Ledger,
  LedgerEvent,
  LessonRecord,
  LessonsPort,
  ModelRole,
  PullRequest,
  PullRequestFindings,
  ReportConfig,
  Queue,
  ReviewRequest,
  ReviewResult,
  ReviewerPort,
  ScanResult,
  SonarIssue,
  StepName,
  TokenUsage,
  TriagePort,
  Workspace,
  WorkspacePort
} from "./types.ts";

const STEP_NAMES: readonly StepName[] = [
  "investigate",
  "code",
  "guard",
  "test",
  "review",
  "push",
  "pr",
  "gate",
  "merge"
];

const STEP_AGENTS: Record<StepName, AgentName> = {
  investigate: "investigator",
  code: "coder",
  guard: "gatekeeper",
  test: "gatekeeper",
  review: "reviewer",
  push: "gatekeeper",
  pr: "gatekeeper",
  gate: "gatekeeper",
  merge: "gatekeeper"
};

export const CREW_AGENT_IDS: readonly AgentName[] = [
  "dispatcher",
  "investigator",
  "coder",
  "reviewer",
  "gatekeeper",
  "night-editor"
];

export const CREW_TEAM_ID = "night-shift-crew";

export interface CrewOptions {
  /** Stop after this many items reach a terminal status. */
  maxItems?: number;
  /** How long to wait before checking Sonar again when the queue is empty. */
  sonarPollMs?: number;
  /** How long the gate waits for the SonarQube check run on the head sha. */
  gateTimeoutMs?: number;
  /** How often the gate polls check runs. */
  gatePollMs?: number;
  /** How long the gate waits for the pull request head to reach the pushed sha. */
  prHeadTimeoutMs?: number;
  /** Injectable sleep for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Fixed end of the night; replaces the nightHours calculation. */
  nightEnd?: Date;
  /** What to do when the queue is empty after a scan and refresh: wait (default) or finish. */
  whenEmpty?: "wait" | "finish";
}

type StepResult = Record<string, unknown> & { ok: boolean };

interface StepContext {
  deps: CrewDeps;
  runId: string;
  item: Item;
  attempt: number;
  findings: string[];
  options: CrewOptions;
  now: () => Date;
  nightEnd: number;
  nightNow: () => number;
  lessons: LessonsPort;
  workspace?: Workspace;
}

interface ItemOutcome {
  status: "merged" | "needs-you" | "stopped";
  stopReason?: string;
}

interface GateWaitResult {
  ok: boolean;
  findings: string[];
  missingCheck?: boolean;
  completedFailure?: boolean;
}

interface ServiceProblem {
  service: string;
  reason: string;
}

const SERVICE_HTTP_STATUSES = new Set([401, 402, 403, 429]);
const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "ECONNABORTED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET"
]);
const NETWORK_MESSAGE_PATTERNS: readonly RegExp[] = [
  /fetch failed/i,
  /network/i,
  /socket hang up/i,
  /connection (?:refused|reset|closed|timed out)/i,
  /getaddrinfo/i,
  /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNABORTED/i,
  /timed? ?out/i,
  /aborted/i,
  /service unavailable/i,
  /bad gateway/i,
  /gateway timeout/i,
  /too many requests/i,
  /rate.?limit/i,
  /could not resolve host/i,
  /unable to access/i,
  /remote end hung up/i,
  /RPC failed/i,
  /authentication failed/i,
  /invalid username or password/i,
  /permission denied \(publickey/i,
  /TLS/i,
  /certificate/i
];
const SERVICE_BACKOFF_BASE_MS = 30_000;
const SERVICE_BACKOFF_MAX_MS = 10 * 60 * 1000;
const PR_HEAD_TIMEOUT_MS = 5 * 60 * 1000;
const SONAR_SETTLE_INTERVAL_MS = 5_000;
const SONAR_SETTLE_TIMEOUT_MS = 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const record = error as { status?: unknown; statusCode?: unknown; cause?: unknown };
  if (typeof record.status === "number") return record.status;
  if (typeof record.statusCode === "number") return record.statusCode;
  if (record.cause !== undefined) {
    const nested = statusOf(record.cause);
    if (nested !== undefined) return nested;
  }
  const message = error instanceof Error ? error.message : String(error);
  const match = /\bHTTP\s+(\d{3})\b/i.exec(message);
  return match === null ? undefined : Number(match[1]);
}

function isServiceStatus(status: number): boolean {
  return SERVICE_HTTP_STATUSES.has(status) || status >= 500;
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const record = error as { code?: unknown; cause?: unknown };
  if (typeof record.code === "string") return record.code;
  if (record.cause !== undefined) return errorCodeOf(record.cause);
  return undefined;
}

function isNetworkError(error: unknown): boolean {
  if (error instanceof Error) {
    if (error.name === "AbortError" || error.name === "TimeoutError") return true;
  }
  const code = errorCodeOf(error);
  if (code !== undefined && NETWORK_ERROR_CODES.has(code)) return true;
  const message = errorMessage(error);
  return NETWORK_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
}

function classifyServiceError(error: unknown, fallbackService: string): ServiceProblem | null {
  const status = statusOf(error);
  if (status !== undefined) {
    if (isServiceStatus(status)) {
      return { service: fallbackService, reason: errorMessage(error) };
    }
    return null;
  }
  if (isNetworkError(error)) {
    return { service: fallbackService, reason: errorMessage(error) };
  }
  return null;
}

function shortReason(text: string): string {
  const clean = sanitizeLesson(text);
  return clean.length > 200 ? clean.slice(0, 200) : clean;
}

function isClearOutageReason(reason: string): boolean {
  const lower = reason.toLowerCase();
  if (lower.includes("provider request failed")) return true;
  if (
    lower.includes("rate limit") ||
    lower.includes("rate-limit") ||
    lower.includes("too many requests")
  ) {
    return true;
  }
  if (
    lower.includes("insufficient credit") ||
    lower.includes("insufficient_quota") ||
    lower.includes("quota")
  ) {
    return true;
  }
  if (lower.includes("connection refused") || lower.includes("connection reset")) return true;
  if (
    lower.includes("econnrefused") ||
    lower.includes("econnreset") ||
    lower.includes("enotfound") ||
    lower.includes("eai_again") ||
    lower.includes("etimedout")
  ) {
    return true;
  }
  if (
    lower.includes("fetch failed") ||
    lower.includes("socket hang up") ||
    lower.includes("network") ||
    lower.includes("dns")
  ) {
    return true;
  }
  if (lower.includes("service unavailable") || lower.includes("overloaded")) return true;
  if (
    lower.includes("unauthorized") ||
    lower.includes("forbidden") ||
    lower.includes("payment required") ||
    lower.includes("invalid api key") ||
    lower.includes("authentication")
  ) {
    return true;
  }
  if (
    lower.includes("http 401") ||
    lower.includes("http 402") ||
    lower.includes("http 403") ||
    lower.includes("http 429") ||
    lower.includes("http 5")
  ) {
    return true;
  }
  return matchesStatusPattern(reason);
}

function coderServiceWaitCapReached(deps: CrewDeps, item: Item, attempt: number): boolean {
  const events = deps.ledger.read();
  const prior: LedgerEvent[] = [];
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (event.kind === "service.recovered") break;
    if (event.kind !== "service.waiting") continue;
    if (event.itemId !== item.id || event.attempt !== attempt || event.step !== "code") break;
    prior.push(event);
    if (prior.length >= 3) break;
  }
  if (prior.length < 3) return false;
  return prior.every((event) => {
    const data = isRecord(event.data) ? event.data : {};
    const clearOutage =
      typeof data.clearOutage === "boolean"
        ? data.clearOutage
        : isClearOutageReason(stringField(data, "reason") ?? "");
    const workedSeconds =
      typeof data.workedSeconds === "number" && Number.isFinite(data.workedSeconds)
        ? data.workedSeconds
        : 0;
    return !clearOutage || workedSeconds > 60;
  });
}

function serviceResult(
  service: string,
  reason: string,
  extra: Record<string, unknown> = {}
): StepResult {
  return {
    ok: false,
    serviceProblem: true,
    service,
    reason: shortReason(reason),
    ...extra
  };
}

function serviceForStep(step: StepName): string {
  if (step === "investigate") return "sonar";
  if (step === "code" || step === "review") return "tirion";
  if (step === "push") return "git";
  if (step === "pr" || step === "gate" || step === "merge") return "github";
  return "workspace";
}

function isIssueGoneError(error: unknown): boolean {
  if (statusOf(error) === 404) return true;
  return /not found/i.test(errorMessage(error));
}

interface OpenOutage {
  service: string;
  waits: number;
  waitedMs: number;
}

function openOutage(events: LedgerEvent[]): OpenOutage | null {
  let waits = 0;
  let waitedMs = 0;
  let service = "";
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (event.kind === "service.recovered") break;
    if (event.kind !== "service.waiting") continue;
    waits += 1;
    const data = isRecord(event.data) ? event.data : {};
    const waitMs = typeof data.waitMs === "number" && Number.isFinite(data.waitMs) ? data.waitMs : 0;
    waitedMs += Math.max(0, waitMs);
    if (service === "") service = stringField(data, "service") ?? "unknown";
  }
  if (waits === 0) return null;
  return { service: service === "" ? "unknown" : service, waits, waitedMs };
}

function creditLedgersFor(deps: CrewDeps): LedgerEvent[][] {
  if (deps.creditLedgers !== undefined) return deps.creditLedgers();
  return [deps.ledger.read()];
}

function fallbackEntries(deps: CrewDeps): FallbackConfig[] {
  return deps.config.fallback ?? [];
}

function fallbackPortFor(deps: CrewDeps): FallbackPort {
  return deps.fallback ?? createFallbackPort(deps.config);
}

function roleForStep(step: StepName): ModelRole | undefined {
  if (step === "code") return "coder";
  if (step === "investigate" || step === "review") return "agents";
  return undefined;
}

function currentProviderFor(deps: CrewDeps, role: ModelRole): string {
  const events = deps.ledger.read();
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined || event.kind !== "model.switch") continue;
    const data = isRecord(event.data) ? event.data : {};
    if (data.role !== role) continue;
    const to = stringField(data, "to");
    if (to !== undefined) return to;
  }
  return "main";
}

function providerCooldownUntil(deps: CrewDeps, role: ModelRole, provider: string): number {
  let until = 0;
  for (const event of deps.ledger.read()) {
    const data = isRecord(event.data) ? event.data : {};
    if (event.kind === "model.switch" && data.role === role) {
      if (data.to === provider) until = 0;
      if (data.from === provider) {
        const retryAt = stringField(data, "retryAt");
        if (retryAt !== undefined) {
          const ms = Date.parse(retryAt);
          if (Number.isFinite(ms)) until = ms;
        }
      }
    } else if (event.kind === "model.probe" && data.role === role && data.provider === provider) {
      if (data.ok === true) {
        until = 0;
      } else {
        const retryAt = stringField(data, "retryAt");
        if (retryAt !== undefined) {
          const ms = Date.parse(retryAt);
          if (Number.isFinite(ms)) until = ms;
        }
      }
    }
  }
  return until;
}

function fallbackByName(deps: CrewDeps, name: string): FallbackConfig | undefined {
  return fallbackEntries(deps).find((entry) => entry.name === name);
}

function coderProviderFor(deps: CrewDeps): CoderProviderConfig {
  const current = currentProviderFor(deps, "coder");
  if (current !== "main") {
    const entry = fallbackByName(deps, current);
    if (entry !== undefined) {
      const selection = backupCoderProvider(entry);
      if (selection !== null) return selection;
    }
  }
  return mainCoderProvider(deps.config);
}

function agentsProviderFor(deps: CrewDeps): AgentProviderSelection {
  const current = currentProviderFor(deps, "agents");
  if (current !== "main") {
    const entry = fallbackByName(deps, current);
    if (entry !== undefined) {
      const selection = backupAgentsProvider(entry);
      if (selection !== null) return selection;
    }
  }
  return mainAgentsProvider(deps.config);
}

interface SwitchContext {
  itemId?: string;
  attempt?: number;
  step?: StepName;
  usage?: TokenUsage;
}

interface AdvanceOptions extends SwitchContext {
  retryAt?: string;
}

interface AdvanceResult {
  switched: boolean;
  provider: string;
}

function logModelSwitch(
  deps: CrewDeps,
  runId: string,
  role: ModelRole,
  from: string,
  to: string,
  reason: string,
  retryAt: string | undefined,
  context: SwitchContext
): void {
  const data: Record<string, unknown> = { role, from, to, reason: shortReason(reason) };
  if (retryAt !== undefined) data.retryAt = retryAt;
  if (context.usage !== undefined) data.usage = context.usage;
  const event: LedgerEvent = {
    ts: nowOf(deps)().toISOString(),
    runId,
    agent: role === "coder" ? "coder" : "investigator",
    kind: "model.switch",
    data
  };
  if (context.itemId !== undefined) event.itemId = context.itemId;
  if (context.attempt !== undefined) event.attempt = context.attempt;
  if (context.step !== undefined) event.step = context.step;
  deps.ledger.append(event);
}

function logModelSkipOnce(
  deps: CrewDeps,
  runId: string,
  role: ModelRole,
  backup: string,
  reason: string
): void {
  const already = deps.ledger.read().some((event) => {
    if (event.kind !== "model.skip") return false;
    const data = isRecord(event.data) ? event.data : {};
    return data.role === role && data.backup === backup;
  });
  if (already) return;
  deps.ledger.append({
    ts: nowOf(deps)().toISOString(),
    runId,
    agent: role === "coder" ? "coder" : "investigator",
    kind: "model.skip",
    data: { role, backup, reason: shortReason(reason) }
  });
}

function logModelProbe(
  deps: CrewDeps,
  runId: string,
  role: ModelRole,
  ok: boolean,
  reason: string | undefined,
  retryAt: string | undefined
): void {
  const data: Record<string, unknown> = { role, provider: "main", ok };
  if (reason !== undefined) data.reason = shortReason(reason);
  if (retryAt !== undefined) data.retryAt = retryAt;
  deps.ledger.append({
    ts: nowOf(deps)().toISOString(),
    runId,
    agent: role === "coder" ? "coder" : "investigator",
    kind: "model.probe",
    data
  });
}

function orderedBackupsForRole(deps: CrewDeps, role: ModelRole, current: string): FallbackConfig[] {
  const entries = fallbackEntries(deps).filter((entry) => backupServesRole(entry, role));
  if (current === "main") return entries;
  const index = entries.findIndex((entry) => entry.name === current);
  if (index === -1) return entries;
  return [...entries.slice(index + 1), ...entries.slice(0, index)];
}

async function advanceProvider(
  deps: CrewDeps,
  runId: string,
  role: ModelRole,
  reason: string,
  options: AdvanceOptions = {}
): Promise<AdvanceResult> {
  const entries = fallbackEntries(deps);
  const current = currentProviderFor(deps, role);
  if (entries.length === 0) return { switched: false, provider: current };
  const now = nowOf(deps)();
  const nowMs = now.getTime();
  const port = fallbackPortFor(deps);
  const fromRetryAt = options.retryAt ?? parseRetryAt(reason, now);
  for (const candidate of orderedBackupsForRole(deps, role, current)) {
    if (candidate.name === current) continue;
    if (providerCooldownUntil(deps, role, candidate.name) > nowMs) continue;
    let availability;
    try {
      availability = await port.available(candidate);
    } catch (error) {
      availability = { available: false, reason: errorMessage(error) };
    }
    if (!availability.available) {
      logModelSkipOnce(deps, runId, role, candidate.name, availability.reason ?? "not available");
      continue;
    }
    logModelSwitch(deps, runId, role, current, candidate.name, reason, fromRetryAt, options);
    return { switched: true, provider: candidate.name };
  }
  if (current !== "main" && providerCooldownUntil(deps, role, "main") <= nowMs) {
    let probe;
    try {
      probe = await port.probeMain(role);
    } catch (error) {
      probe = {
        ok: false,
        reason: errorMessage(error),
        retryAt: new Date(nowMs + 30 * 60_000).toISOString()
      };
    }
    if (probe.ok) {
      logModelSwitch(deps, runId, role, current, "main", "main provider works again", undefined, options);
      return { switched: true, provider: "main" };
    }
    logModelProbe(
      deps,
      runId,
      role,
      false,
      probe.reason,
      probe.retryAt ?? new Date(nowMs + 30 * 60_000).toISOString()
    );
  }
  return { switched: false, provider: current };
}

async function maybeReturnToMain(deps: CrewDeps, runId: string, role: ModelRole): Promise<void> {
  if (fallbackEntries(deps).length === 0) return;
  const current = currentProviderFor(deps, role);
  if (current === "main") return;
  const now = nowOf(deps)();
  if (providerCooldownUntil(deps, role, "main") > now.getTime()) return;
  const port = fallbackPortFor(deps);
  let probe;
  try {
    probe = await port.probeMain(role);
  } catch (error) {
    probe = {
      ok: false,
      reason: errorMessage(error),
      retryAt: new Date(now.getTime() + 30 * 60_000).toISOString()
    };
  }
  if (probe.ok) {
    logModelSwitch(deps, runId, role, current, "main", "main provider works again", undefined, {});
  } else {
    logModelProbe(
      deps,
      runId,
      role,
      false,
      probe.reason,
      probe.retryAt ?? new Date(now.getTime() + 30 * 60_000).toISOString()
    );
  }
}

function backupServiceRetriesReached(
  deps: CrewDeps,
  itemId: string,
  attempt: number,
  step: StepName,
  backup: string
): boolean {
  const events = deps.ledger.read();
  const role = roleForStep(step);
  let lastSwitch = -1;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.kind !== "model.switch") continue;
    const data = isRecord(event.data) ? event.data : {};
    if (data.role === role) {
      lastSwitch = index;
      break;
    }
  }
  let count = 0;
  for (let index = lastSwitch + 1; index < events.length; index += 1) {
    const event = events[index];
    if (event === undefined || event.kind !== "service.waiting") continue;
    if (event.itemId !== itemId || event.attempt !== attempt || event.step !== step) continue;
    const data = isRecord(event.data) ? event.data : {};
    if (data.backup === backup) count += 1;
  }
  return count >= 3;
}

function needsCleanWorktree(deps: CrewDeps, itemId: string, attempt: number): boolean {
  const current = currentProviderFor(deps, "coder");
  if (current === "main") return false;
  const events = deps.ledger.read();
  let switchIndex = -1;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.kind !== "model.switch") continue;
    const data = isRecord(event.data) ? event.data : {};
    if (
      data.role === "coder" &&
      event.itemId === itemId &&
      event.attempt === attempt &&
      event.step === "code"
    ) {
      switchIndex = index;
      break;
    }
  }
  if (switchIndex === -1) return false;
  for (let index = switchIndex + 1; index < events.length; index += 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (event.itemId !== itemId || event.attempt !== attempt || event.step !== "code") continue;
    if (event.kind === "step.finished") return false;
    if (event.kind === "service.waiting") {
      const data = isRecord(event.data) ? event.data : {};
      if (data.backup === current) return false;
    }
  }
  return true;
}

async function resetWorkspace(deps: CrewDeps, item: Item): Promise<void> {
  if (typeof deps.workspace.reset === "function") await deps.workspace.reset(item);
}

function isBackupServiceFailure(reason: string): boolean {
  if (reason.startsWith("bad output:")) return false;
  return (
    isClearOutageReason(reason) ||
    isBackupLimitText(reason) ||
    /timed out|timeout|HTTP 401|HTTP 429|network|fetch failed|ECONN/i.test(reason)
  );
}

function checkCreditAlert(deps: CrewDeps, runId: string): void {
  const credits: CreditsConfig | undefined = deps.credits;
  if (credits === undefined) return;
  const ledgers = creditLedgersFor(deps);
  if (hasCreditAlert(ledgers)) return;
  const estimate = estimateCredits(credits, ledgers);
  if (estimate.estimate > credits.alertAt) return;
  deps.ledger.append({
    ts: nowOf(deps)().toISOString(),
    runId,
    agent: "dispatcher",
    kind: "credits.low",
    data: {
      balance: credits.balance,
      readAt: credits.readAt,
      alertAt: credits.alertAt,
      currency: credits.currency,
      spent: estimate.spent,
      estimate: estimate.estimate,
      missingCosts: estimate.missingCosts
    }
  });
}

function openCreditOutage(events: LedgerEvent[]): { waits: number; waitedMs: number } | null {
  let waits = 0;
  let waitedMs = 0;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) continue;
    const data = isRecord(event.data) ? event.data : {};
    if (event.kind === "service.recovered" && stringField(data, "service") === "credits") {
      return null;
    }
    if (event.kind === "service.waiting" && stringField(data, "service") === "credits") {
      waits += 1;
      const waitMs = typeof data.waitMs === "number" && Number.isFinite(data.waitMs) ? data.waitMs : 0;
      waitedMs += Math.max(0, waitMs);
    }
  }
  return waits > 0 ? { waits, waitedMs } : null;
}

function closeCreditOutageIfOpen(deps: CrewDeps, runId: string, step: StepName): void {
  const open = openCreditOutage(deps.ledger.read());
  if (open === null) return;
  deps.ledger.append({
    ts: nowOf(deps)().toISOString(),
    runId,
    agent: STEP_AGENTS[step],
    kind: "service.recovered",
    step,
    data: { service: "credits", waits: open.waits, waitedMs: open.waitedMs }
  });
}

function serviceWaitDelayMs(
  ledger: Ledger,
  itemId: string,
  attempt: number,
  step: StepName
): number {
  const events = ledger.read();
  let count = 0;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (event.kind === "service.recovered") break;
    if (
      event.kind === "service.waiting" &&
      event.itemId === itemId &&
      event.attempt === attempt &&
      event.step === step
    ) {
      count += 1;
    }
  }
  const delay = SERVICE_BACKOFF_BASE_MS * 2 ** Math.min(count, 10);
  return Math.min(delay, SERVICE_BACKOFF_MAX_MS);
}

function nowOf(deps: CrewDeps): () => Date {
  return deps.now ?? (() => new Date());
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function runDirFor(config: Config, runId: string): string {
  return resolve(process.cwd(), config.paths.runsDir, runId);
}

function stateDirFor(config: Config): string {
  return resolve(process.cwd(), config.paths.stateDir);
}

function nightTagFor(config: Config): string {
  return nightTag(stateDirFor(config));
}

function coverageDirFor(config: Config, itemId: string): string {
  return join(stateDirFor(config), "coverage", itemId);
}

function cleanupCoverage(config: Config, itemId: string): void {
  try {
    rmSync(coverageDirFor(config, itemId), { recursive: true, force: true });
  } catch {
    // Coverage cleanup is best-effort.
  }
}

function stopFileExists(config: Config): boolean {
  return existsSync(join(stateDirFor(config), "STOP"));
}

function isStepName(value: string): value is StepName {
  return (STEP_NAMES as readonly string[]).includes(value);
}

function stringField(data: unknown, key: string): string | undefined {
  if (!isRecord(data)) return undefined;
  const value = data[key];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function stringArrayField(data: unknown, key: string): string[] {
  if (!isRecord(data)) return [];
  const value = data[key];
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
}

function firstFinding(data: Record<string, unknown>): string | undefined {
  return stringArrayField(data, "findings")[0];
}

function logLessonsError(deps: CrewDeps, runId: string, message: string): void {
  deps.ledger.append({
    ts: nowOf(deps)().toISOString(),
    runId,
    agent: "dispatcher",
    kind: "handoff",
    to: "dispatcher",
    data: { lessonsError: message }
  });
}

function lessonsFor(deps: CrewDeps, runId: string): LessonsPort {
  if (deps.lessons !== undefined) return deps.lessons;
  return createLessons(deps.config, {
    onError: (message) => logLessonsError(deps, runId, message)
  });
}

async function pauseAfterFailureForTest(): Promise<void> {
  const raw = process.env.NIGHT_SHIFT_TEST_PAUSE_AFTER_FAILURE_MS;
  if (raw === undefined || raw.trim() === "") return;
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms <= 0) return;
  await defaultSleep(ms);
}

async function recallLessons(
  deps: CrewDeps,
  runId: string,
  lessons: LessonsPort,
  rule: string
): Promise<string[]> {
  try {
    return await lessons.recall(rule);
  } catch (error) {
    logLessonsError(deps, runId, errorMessage(error));
    return [];
  }
}

async function saveFailureLesson(
  deps: CrewDeps,
  runId: string,
  lessons: LessonsPort,
  input: { item: Item; attempt: number; step: StepName; reason: string }
): Promise<LessonRecord | null> {
  try {
    return await lessons.saveFailure(input);
  } catch (error) {
    logLessonsError(deps, runId, errorMessage(error));
    return null;
  }
}

async function saveSuccessLesson(
  deps: CrewDeps,
  runId: string,
  lessons: LessonsPort,
  input: { item: Item; attempt: number; summary?: string }
): Promise<LessonRecord | null> {
  try {
    return await lessons.saveSuccess(input);
  } catch (error) {
    logLessonsError(deps, runId, errorMessage(error));
    return null;
  }
}

function logLessonSaved(
  deps: CrewDeps,
  runId: string,
  item: Item,
  attempt: number,
  step: StepName,
  lesson: LessonRecord
): void {
  const alreadyLogged = deps.ledger
    .read()
    .some(
      (event) =>
        event.kind === "lesson.saved" &&
        isRecord(event.data) &&
        event.data.lessonId === lesson.id
    );
  if (alreadyLogged) return;
  deps.ledger.append({
    ts: nowOf(deps)().toISOString(),
    runId,
    itemId: item.id,
    attempt,
    agent: "gatekeeper",
    kind: "lesson.saved",
    step,
    data: {
      lessonId: lesson.id,
      rule: lesson.rule,
      file: lesson.file,
      step: lesson.step,
      reason: lesson.reason,
      kind: lesson.kind,
      content: lesson.content
    }
  });
}

function codeSummaryFor(ledger: Ledger, itemId: string, attempt: number): string | undefined {
  const events = ledger.read();
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (
      event.kind === "step.finished" &&
      event.itemId === itemId &&
      event.attempt === attempt &&
      event.step === "code"
    ) {
      return stringField(event.data, "summary");
    }
  }
  return undefined;
}

function itemForLesson(deps: CrewDeps, itemId: string): Item | null {
  const queued = deps.queue.get(itemId);
  if (queued !== null) return queued;
  for (const event of deps.ledger.read()) {
    if (event.itemId !== itemId) continue;
    const rule = stringField(event.data, "rule");
    const file = stringField(event.data, "file");
    if (rule !== undefined && file !== undefined) {
      return {
        id: itemId,
        rule,
        file,
        issueKeys: [],
        messages: [],
        status: "active",
        attempts: event.attempt ?? 1
      };
    }
  }
  return null;
}

async function recordFailureLesson(
  deps: CrewDeps,
  runId: string,
  lessons: LessonsPort,
  item: Item,
  step: StepName,
  reason: string
): Promise<void> {
  await pauseAfterFailureForTest();
  const saved = await saveFailureLesson(deps, runId, lessons, {
    item,
    attempt: item.attempts,
    step,
    reason
  });
  if (saved !== null) logLessonSaved(deps, runId, item, item.attempts, step, saved);
}

async function recordSuccessLesson(
  deps: CrewDeps,
  runId: string,
  lessons: LessonsPort,
  item: Item,
  attempt: number
): Promise<void> {
  if (attempt <= 1) return;
  const summary = codeSummaryFor(deps.ledger, item.id, attempt);
  const saved = await saveSuccessLesson(deps, runId, lessons, { item, attempt, summary });
  if (saved !== null) logLessonSaved(deps, runId, item, attempt, "merge", saved);
}

async function reconcileFailedStep(
  deps: CrewDeps,
  runId: string,
  lessons: LessonsPort,
  event: LedgerEvent
): Promise<void> {
  if (event.itemId === undefined || typeof event.attempt !== "number" || event.step === undefined) {
    return;
  }
  if (
    event.step !== "guard" &&
    event.step !== "test" &&
    event.step !== "gate" &&
    event.step !== "review"
  ) {
    return;
  }
  const data = isRecord(event.data) ? event.data : {};
  if (data.ok !== false || data.falseAlarm === true) return;
  const item = itemForLesson(deps, event.itemId);
  if (item === null) return;
  const findings = stringArrayField(data, "findings");
  const reason =
    findings.length > 0
      ? findings.join("; ")
      : stringField(data, "error") ?? `${event.step} failed`;
  const saved = await saveFailureLesson(deps, runId, lessons, {
    item,
    attempt: event.attempt,
    step: event.step,
    reason
  });
  if (saved !== null) logLessonSaved(deps, runId, item, event.attempt, event.step, saved);
}

async function reconcileMergedItem(
  deps: CrewDeps,
  runId: string,
  lessons: LessonsPort,
  event: LedgerEvent
): Promise<void> {
  if (event.itemId === undefined || typeof event.attempt !== "number" || event.attempt <= 1) {
    return;
  }
  const item = itemForLesson(deps, event.itemId);
  if (item === null) return;
  await recordSuccessLesson(deps, runId, lessons, item, event.attempt);
}

async function reconcileLessons(
  deps: CrewDeps,
  runId: string,
  lessons: LessonsPort
): Promise<void> {
  for (const event of deps.ledger.read()) {
    if (event.kind === "step.finished") {
      await reconcileFailedStep(deps, runId, lessons, event);
    } else if (event.kind === "item.merged") {
      await reconcileMergedItem(deps, runId, lessons, event);
    }
  }
}

function tail(text: string, max: number): string {
  return text.length <= max ? text : text.slice(text.length - max);
}

function contentOf(input: unknown): Record<string, unknown> {
  if (isRecord(input) && isRecord(input.content)) return input.content;
  if (isRecord(input)) return input;
  return {};
}

function extractToolContent(output: unknown): Record<string, unknown> {
  if (isRecord(output) && isRecord(output.content)) return { ...output.content };
  if (isRecord(output)) return { ...output };
  return {};
}

function logHandoff(
  deps: CrewDeps,
  runId: string,
  from: AgentName,
  to: AgentName,
  itemId?: string,
  attempt?: number,
  data?: Record<string, unknown>
): void {
  const event: LedgerEvent = {
    ts: nowOf(deps)().toISOString(),
    runId,
    agent: from,
    kind: "handoff",
    to
  };
  if (itemId !== undefined) event.itemId = itemId;
  if (attempt !== undefined) event.attempt = attempt;
  if (data !== undefined) event.data = data;
  deps.ledger.append(event);
}

function logScanStarted(
  deps: CrewDeps,
  runId: string,
  data: Record<string, unknown>,
  itemId?: string,
  attempt?: number,
  step?: StepName
): void {
  const event: LedgerEvent = {
    ts: nowOf(deps)().toISOString(),
    runId,
    agent: itemId === undefined ? "dispatcher" : "gatekeeper",
    kind: "scan.started",
    data
  };
  if (itemId !== undefined) event.itemId = itemId;
  if (attempt !== undefined) event.attempt = attempt;
  if (step !== undefined) event.step = step;
  deps.ledger.append(event);
}

function logScanFinished(
  deps: CrewDeps,
  runId: string,
  data: Record<string, unknown>,
  itemId?: string,
  attempt?: number,
  step?: StepName
): void {
  const event: LedgerEvent = {
    ts: nowOf(deps)().toISOString(),
    runId,
    agent: itemId === undefined ? "dispatcher" : "gatekeeper",
    kind: "scan.finished",
    data
  };
  if (itemId !== undefined) event.itemId = itemId;
  if (attempt !== undefined) event.attempt = attempt;
  if (step !== undefined) event.step = step;
  deps.ledger.append(event);
}

function lastEventIndex(events: LedgerEvent[], predicate: (event: LedgerEvent) => boolean): number {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event !== undefined && predicate(event)) return index;
  }
  return -1;
}

function scanFinishedData(result: ScanResult, extra: Record<string, unknown>): Record<string, unknown> {
  const data: Record<string, unknown> = {
    sha: result.sha,
    seconds: result.seconds,
    result: result.result,
    ...extra
  };
  if (result.reason !== undefined) data.reason = shortReason(result.reason);
  if (result.output !== undefined) data.output = result.output;
  return data;
}

interface SonarCounts {
  allowed?: number;
  all?: number;
}

async function readSonarCounts(deps: CrewDeps): Promise<SonarCounts> {
  const counts: SonarCounts = {};
  try {
    if (typeof deps.sonar.countIssues === "function") {
      counts.allowed = await deps.sonar.countIssues({ allRules: false });
    } else {
      counts.allowed = (await deps.sonar.listIssues()).length;
    }
  } catch {
    // A count failure is recorded as missing, not fatal.
  }
  try {
    if (typeof deps.sonar.countIssues === "function") {
      counts.all = await deps.sonar.countIssues({ allRules: true });
    } else {
      counts.all = counts.allowed;
    }
  } catch {
    // Leave the all-rules count missing.
  }
  return counts;
}

function countsWereRead(counts: SonarCounts): boolean {
  return counts.allowed !== undefined && counts.all !== undefined;
}

async function waitForStableSonarCounts(
  deps: CrewDeps,
  options: CrewOptions
): Promise<{ counts: SonarCounts; elapsedMs: number; settled: boolean }> {
  const sleep = options.sleep ?? defaultSleep;
  let previous = await readSonarCounts(deps);
  let elapsedMs = 0;
  while (elapsedMs < SONAR_SETTLE_TIMEOUT_MS) {
    const waitMs = Math.min(SONAR_SETTLE_INTERVAL_MS, SONAR_SETTLE_TIMEOUT_MS - elapsedMs);
    await sleep(waitMs);
    elapsedMs += waitMs;
    const current = await readSonarCounts(deps);
    if (
      countsWereRead(previous) &&
      countsWereRead(current) &&
      current.allowed === previous.allowed &&
      current.all === previous.all
    ) {
      return { counts: current, elapsedMs, settled: true };
    }
    previous = current;
  }
  return { counts: previous, elapsedMs, settled: false };
}

async function countClosedByMergedFixes(deps: CrewDeps): Promise<number | undefined> {
  const keys = new Set<string>();
  for (const event of deps.ledger.read()) {
    if (event.kind !== "item.merged") continue;
    const data = isRecord(event.data) ? event.data : {};
    const rawKeys = Array.isArray(data.issueKeys) ? data.issueKeys : [];
    for (const key of rawKeys) {
      if (typeof key === "string" && key !== "") keys.add(key);
    }
    if (rawKeys.length === 0 && event.itemId !== undefined) {
      const item = deps.queue.get(event.itemId);
      if (item !== null) {
        for (const key of item.issueKeys) keys.add(key);
      }
    }
  }
  if (keys.size === 0) return 0;
  let closed = 0;
  for (const key of keys) {
    let issue: SonarIssue;
    try {
      issue = await deps.sonar.getIssue(key);
    } catch {
      try {
        issue = await deps.sonar.getIssue(key);
      } catch {
        return undefined;
      }
    }
    if (issue.status.toUpperCase() === "CLOSED") closed += 1;
  }
  return closed;
}

async function scanBase(deps: CrewDeps, runId: string, options: CrewOptions): Promise<void> {
  if (deps.config.sonar.scan !== "crew") return;
  if (deps.scan === undefined) return;
  const base = deps.config.target.branch;
  let sha = "";
  try {
    sha = await deps.scan.resolveBaseSha(base);
  } catch (error) {
    const problem = classifyServiceError(error, "sonarqube");
    const reason = problem?.reason ?? errorMessage(error);
    logScanStarted(deps, runId, { sha: "", scanKind: "branch", base, coverage: false });
    logScanFinished(deps, runId, {
      sha: "",
      seconds: 0,
      result: problem !== null ? "service-problem" : "failed",
      scanKind: "branch",
      base,
      reason: shortReason(reason)
    });
    return;
  }
  logScanStarted(deps, runId, { sha, scanKind: "branch", base, coverage: false });
  const started = Date.now();
  let result: ScanResult;
  try {
    result = await deps.scan.scanBranch({ base, sha });
  } catch (error) {
    const problem = classifyServiceError(error, "sonarqube");
    const reason = problem?.reason ?? errorMessage(error);
    result = {
      ok: false,
      sha,
      seconds: Math.round((Date.now() - started) / 10) / 100,
      result: problem !== null ? "service-problem" : "failed",
      reason
    };
    if (problem !== null) {
      result.serviceProblem = true;
      result.service = "sonarqube";
    }
  }
  const data = scanFinishedData(result, { scanKind: "branch", base });
  if (result.ok) {
    const settled = await waitForStableSonarCounts(deps, options);
    data.settleMs = settled.elapsedMs;
    data.settleSeconds = Math.round(settled.elapsedMs / 10) / 100;
    data.settled = settled.settled;
    if (settled.counts.allowed !== undefined) data.sonarIssues = settled.counts.allowed;
    if (settled.counts.all !== undefined) data.sonarIssuesAll = settled.counts.all;
  }
  logScanFinished(deps, runId, data);
}

async function scanBaseAtStartIfNeeded(
  deps: CrewDeps,
  runId: string,
  options: CrewOptions
): Promise<void> {
  if (deps.config.sonar.scan !== "crew") return;
  if (deps.scan === undefined) return;
  const events = deps.ledger.read();
  const alreadyScanned = events.some(
    (event) =>
      event.kind === "scan.finished" &&
      isRecord(event.data) &&
      event.data.scanKind === "branch"
  );
  if (alreadyScanned) return;
  await scanBase(deps, runId, options);
}

async function scanBaseAfterMergeIfNeeded(
  deps: CrewDeps,
  runId: string,
  options: CrewOptions
): Promise<void> {
  if (deps.config.sonar.scan !== "crew") return;
  if (deps.scan === undefined) return;
  const events = deps.ledger.read();
  const lastMerge = lastEventIndex(events, (event) => event.kind === "item.merged");
  if (lastMerge === -1) return;
  const lastBaseScan = lastEventIndex(
    events,
    (event) =>
      event.kind === "scan.finished" &&
      isRecord(event.data) &&
      event.data.scanKind === "branch"
  );
  if (lastBaseScan > lastMerge) return;
  await scanBase(deps, runId, options);
}

function finishedResult(
  ledger: Ledger,
  itemId: string,
  attempt: number,
  step: StepName
): Record<string, unknown> | null {
  const events = ledger.read();
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (
      event.kind === "step.finished" &&
      event.itemId === itemId &&
      event.attempt === attempt &&
      event.step === step
    ) {
      return isRecord(event.data) ? { ...event.data } : { ok: true };
    }
  }
  return null;
}

function normalizeRepoPath(path: string): string {
  let value = path.trim().replace(/\\/g, "/");
  while (value.startsWith("./")) value = value.slice(2);
  return value;
}

function briefForItem(ledger: Ledger, itemId: string): InvestigationBrief | undefined {
  const investigate = finishedResult(ledger, itemId, 1, "investigate");
  return investigate === null ? undefined : validateBrief(investigate.brief);
}

function isMultiFileRule(config: Config, item: Item): boolean {
  return item.rule === REPORTED_BUG_RULE || (config.proof?.rules.includes(item.rule) ?? false);
}

function matchesRulePrefix(file: string, prefixes: string[]): boolean {
  return prefixes.some((prefix) => file.startsWith(normalizeRepoPath(prefix)));
}

function isAllowedBriefFile(path: string, item: Item, config: Config): boolean {
  if (path === "") return false;
  if (isTestFile(path)) return false;
  if (isProtectedConfig(path)) return false;
  const rules = config.rules;
  if (rules.include.length > 0 && !matchesRulePrefix(path, rules.include)) return false;
  if (rules.exclude.length > 0 && matchesRulePrefix(path, rules.exclude)) return false;
  if (
    (rules.held ?? []).some(
      (entry) => entry.rule === item.rule && normalizeRepoPath(entry.file) === path
    )
  ) {
    return false;
  }
  return true;
}

function allowedFilesFor(deps: CrewDeps, item: Item): string[] {
  const base = normalizeRepoPath(item.file);
  const files = [base];
  if (!isMultiFileRule(deps.config, item)) return files;
  const brief = briefForItem(deps.ledger, item.id);
  if (brief === undefined) return files;
  for (const entry of brief.files) {
    if (files.length >= 4) break;
    const path = normalizeRepoPath(entry.path);
    if (path === "" || files.includes(path)) continue;
    if (!isAllowedBriefFile(path, item, deps.config)) continue;
    files.push(path);
  }
  return files;
}

function allowedFileEntries(deps: CrewDeps, item: Item): BriefFile[] {
  const brief = briefForItem(deps.ledger, item.id);
  const base = normalizeRepoPath(item.file);
  return allowedFilesFor(deps, item).map((path) => {
    const entry = brief?.files.find((file) => normalizeRepoPath(file.path) === path);
    const reason =
      entry !== undefined && entry.reason.trim() !== ""
        ? entry.reason
        : path === base
          ? "the item's file"
          : "needed for the fix";
    return { path, reason };
  });
}

function changedFilesFor(ledger: Ledger, itemId: string, attempt: number): string[] {
  const events = ledger.read();
  const collect = (data: unknown, key: string): string[] => {
    const values = stringArrayField(data, key);
    const files: string[] = [];
    for (const value of values) {
      const path = normalizeRepoPath(value);
      if (path !== "" && !files.includes(path)) files.push(path);
    }
    return files;
  };
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (
      event !== undefined &&
      event.kind === "step.finished" &&
      event.itemId === itemId &&
      event.step === "guard" &&
      event.attempt === attempt
    ) {
      const files = collect(event.data, "files");
      if (files.length > 0) return files;
    }
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (
      event !== undefined &&
      event.kind === "step.finished" &&
      event.itemId === itemId &&
      event.step === "guard"
    ) {
      const files = collect(event.data, "files");
      if (files.length > 0) return files;
    }
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (
      event !== undefined &&
      event.kind === "step.finished" &&
      event.itemId === itemId &&
      event.step === "code" &&
      event.attempt === attempt
    ) {
      const files = collect(event.data, "changedFiles");
      if (files.length > 0) return files;
    }
  }
  return [];
}

function logInvestigatorAgents(
  deps: CrewDeps,
  runId: string,
  item: Item,
  attempt: number,
  agents: InvestigatorAgentLog[]
): void {
  for (const log of agents) {
    deps.ledger.append({
      ts: log.startedAt,
      runId,
      itemId: item.id,
      attempt,
      agent: "investigator",
      kind: "agent.started",
      step: "investigate",
      data: { agent: log.agent, role: log.agent }
    });
    const data: Record<string, unknown> = { agent: log.agent, role: log.agent, ok: log.ok };
    if (log.answer !== undefined && log.answer !== "") data.answer = log.answer;
    if (log.reason !== undefined && log.reason !== "") data.reason = log.reason;
    if (log.modelCalls !== undefined) data.modelCalls = log.modelCalls;
    if (log.toolCalls !== undefined) data.toolCalls = log.toolCalls;
    deps.ledger.append({
      ts: log.finishedAt,
      runId,
      itemId: item.id,
      attempt,
      agent: "investigator",
      kind: "agent.finished",
      step: "investigate",
      data
    });
  }
}

function sanitizeRootCause(text: string): string {
  const cleaned = text
    .replace(/https?:\/\/[^\s)]*\/issues\/\d+[^\s)]*/gi, "")
    .replace(/\bgithub\.com\/[^\s)]*\/issues\/\d+[^\s)]*/gi, "")
    .replace(/#\d+\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 300 ? `${cleaned.slice(0, 297).trimEnd()}...` : cleaned;
}

function filesSection(files: string[], fallback: string): string[] {
  const list = files.length > 0 ? files : [fallback];
  if (list.length === 1) return [`File: \`${list[0]}\``];
  return ["Files:", ...list.map((file) => `- \`${file}\``)];
}

function terminalEventFor(ledger: Ledger, itemId: string): LedgerEvent | null {
  const events = ledger.read();
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (event.itemId === itemId && (event.kind === "item.merged" || event.kind === "item.needs-you")) {
      return event;
    }
  }
  return null;
}

function findingsForAttempt(ledger: Ledger, itemId: string, attempt: number): string[] {
  const events = ledger.read();
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (
      event.kind === "handoff" &&
      event.itemId === itemId &&
      event.to === "coder" &&
      event.attempt === attempt
    ) {
      return stringArrayField(event.data, "findings");
    }
  }
  return [];
}

function diffHash(diff: string): string {
  return createHash("sha256").update(diff).digest("hex");
}

interface EarlierTry {
  attempt: number;
  finding: string;
}

function earlierIdenticalTry(
  ledger: Ledger,
  itemId: string,
  attempt: number,
  hash: string
): EarlierTry | null {
  let earliest: number | null = null;
  for (const event of ledger.read()) {
    if (
      event.kind !== "step.finished" ||
      event.itemId !== itemId ||
      event.step !== "guard" ||
      event.attempt === undefined ||
      event.attempt >= attempt ||
      !isRecord(event.data) ||
      event.data.diffHash !== hash
    ) {
      continue;
    }
    if (earliest === null || event.attempt < earliest) earliest = event.attempt;
  }
  if (earliest === null) return null;
  const findings = findingsForAttempt(ledger, itemId, earliest + 1);
  const finding = findings.length > 0 ? findings.join("; ") : "it failed";
  return { attempt: earliest, finding };
}

function stuckReasonFor(deps: CrewDeps, item: Item, reason: string): string {
  if (item.attempts <= 1) return reason;
  const previous = findingsForAttempt(deps.ledger, item.id, item.attempts).join("; ");
  if (previous === "" || previous !== reason) return reason;
  return `the crew was stuck on: ${reason}`;
}

function mergedIds(ledger: Ledger): string[] {
  const ids = new Set<string>();
  for (const event of ledger.read()) {
    if (event.kind === "item.merged" && event.itemId !== undefined) ids.add(event.itemId);
  }
  return [...ids];
}

function needsYouIds(ledger: Ledger): string[] {
  const ids = new Set<string>();
  for (const event of ledger.read()) {
    if (event.kind === "item.needs-you" && event.itemId !== undefined) ids.add(event.itemId);
  }
  return [...ids];
}

function countTerminalItems(ledger: Ledger): number {
  const ids = new Set<string>();
  for (const event of ledger.read()) {
    if ((event.kind === "item.merged" || event.kind === "item.needs-you") && event.itemId !== undefined) {
      ids.add(event.itemId);
    }
  }
  return ids.size;
}

function nightStart(ledger: Ledger, fallback: Date): Date {
  for (const event of ledger.read()) {
    if (event.kind === "crew.started") {
      const ms = Date.parse(event.ts);
      if (Number.isFinite(ms)) return new Date(ms);
    }
  }
  return fallback;
}

function claimNext(queue: Queue, proofRules: string[]): Item | null {
  const durable = queue as Partial<DurableQueue>;
  if (typeof durable.claimNext === "function") return durable.claimNext(proofRules);
  const items = queue.list();
  const active = items.find((item) => item.status === "active");
  if (active !== undefined) return active;
  const proof = new Set(proofRules);
  const queued =
    items.find((item) => item.status === "queued" && item.rule === REPORTED_BUG_RULE) ??
    items.find((item) => item.status === "queued" && proof.has(item.rule)) ??
    items.find((item) => item.status === "queued");
  if (queued === undefined) return null;
  const updated: Item = { ...queued, status: "active" };
  queue.save(updated);
  return updated;
}

function addItems(queue: Queue, items: Item[]): void {
  const durable = queue as Partial<DurableQueue>;
  if (typeof durable.add === "function") {
    durable.add(items);
    return;
  }
  const known = new Set(queue.list().map((item) => item.id));
  for (const item of items) {
    if (known.has(item.id)) continue;
    known.add(item.id);
    queue.save(item);
  }
}

function updateItem(queue: Queue, id: string, patch: Partial<Item>): Item | null {
  const durable = queue as Partial<DurableQueue>;
  if (typeof durable.update === "function") return durable.update(id, patch);
  const current = queue.get(id);
  if (current === null) return null;
  const updated: Item = { ...current, ...patch, id: current.id };
  queue.save(updated);
  return updated;
}

function checkpointFileFor(config: Config, runId: string, itemId: string, attempt: number): string {
  const safe = itemId.replace(/[^a-zA-Z0-9._-]+/g, "-");
  return join(runDirFor(config, runId), "checkpoints", `${safe}-attempt-${attempt}.json`);
}

function readCheckpoint(
  path: string
): { workflowRunId: string; checkpoint: AgentWorkflowCheckpoint } | null {
  const raw = readJson<{ workflowRunId?: string; checkpoint?: AgentWorkflowCheckpoint }>(path);
  if (raw === null || raw.checkpoint === undefined) return null;
  return { workflowRunId: raw.workflowRunId ?? "", checkpoint: raw.checkpoint };
}

function saveCheckpoint(
  ctx: StepContext,
  path: string,
  checkpoint: AgentWorkflowCheckpoint,
  workflowRunId: string
): void {
  writeJsonAtomic(path, { workflowRunId, checkpoint });
  appendLine(
    join(runDirFor(ctx.deps.config, ctx.runId), "checkpoints.jsonl"),
    JSON.stringify({
      itemId: ctx.item.id,
      attempt: ctx.attempt,
      phase: checkpoint.phase,
      superstep: checkpoint.superstep,
      next: checkpoint.nextNodeIds
    })
  );
}

function writeReportIfPossible(config: Config, runId: string): void {
  const runDir = runDirFor(config, runId);
  if (!existsSync(join(runDir, "ledger.jsonl"))) return;
  try {
    writeMorningReport(runDir);
  } catch {
    // The report is best-effort; the ledger is the source of truth.
  }
}

function gitBinary(): string {
  for (const candidate of ["/usr/bin/git", "/usr/local/bin/git", "/bin/git"]) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("git not found at /usr/bin/git, /usr/local/bin/git or /bin/git");
}

function gitOutput(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolveResult, reject) => {
    execFile(
      gitBinary(),
      ["-C", cwd, ...args],
      { timeout: 30_000, maxBuffer: 10 * 1024 * 1024, env: childEnv() },
      (error, stdout, stderr) => {
        if (error === null) {
          resolveResult(String(stdout));
          return;
        }
        reject(new Error(`git ${args.join(" ")} failed: ${String(stderr).trim() || error.message}`));
      }
    );
  });
}

function parseOrigin(url: string): { owner: string; repo: string } | null {
  const match = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(url.trim());
  if (match === null) return null;
  const owner = match[1];
  const repo = match[2];
  if (owner === undefined || repo === undefined) return null;
  return { owner, repo };
}

async function ensureWorktreesExcluded(targetDir: string, worktreesDir: string): Promise<void> {
  const gitDir = (await gitOutput(targetDir, ["rev-parse", "--absolute-git-dir"])).trim();
  const infoDir = join(gitDir, "info");
  mkdirSync(infoDir, { recursive: true });
  const excludePath = join(infoDir, "exclude");
  const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
  const absolute = resolve(targetDir, worktreesDir);
  let rel = relative(targetDir, absolute).replace(/\\/g, "/");
  if (rel === "" || rel.startsWith("..") || rel.startsWith("/")) {
    rel = worktreesDir.replace(/\\/g, "/");
  }
  const pattern = rel.endsWith("/") ? rel : `${rel}/`;
  const lines = existing.split("\n").map((line) => line.trim());
  if (lines.includes(pattern) || lines.includes(pattern.slice(0, -1))) return;
  const prefix = existing === "" || existing.endsWith("\n") ? existing : `${existing}\n`;
  writeFileSync(excludePath, `${prefix}${pattern}\n`, "utf8");
}

async function prepareTarget(deps: CrewDeps): Promise<void> {
  const targetDir = resolve(process.cwd(), deps.config.paths.targetDir);
  if (!existsSync(targetDir)) throw new Error(`Target clone not found: ${targetDir}`);
  const origin = (await gitOutput(targetDir, ["remote", "get-url", "origin"])).trim();
  const parsed = parseOrigin(origin);
  const expectedOwner = deps.config.target.owner.toLowerCase();
  const expectedRepo = deps.config.target.repo.toLowerCase();
  if (
    parsed === null ||
    parsed.owner.toLowerCase() !== expectedOwner ||
    parsed.repo.toLowerCase() !== expectedRepo
  ) {
    throw new Error(
      `Target clone origin ${origin} is not ${deps.config.target.owner}/${deps.config.target.repo}`
    );
  }
  const repo = await deps.forge.getRepo();
  if (!repo.fork) {
    throw new Error(`Target ${deps.config.target.owner}/${deps.config.target.repo} is not a fork`);
  }
  if (
    repo.owner.toLowerCase() !== expectedOwner ||
    repo.name.toLowerCase() !== expectedRepo
  ) {
    throw new Error(
      `GitHub repository ${repo.owner}/${repo.name} does not match ${deps.config.target.owner}/${deps.config.target.repo}`
    );
  }
  await ensureWorktreesExcluded(targetDir, deps.config.paths.worktreesDir);
}

async function refreshQueueFromSonar(deps: CrewDeps, runId: string): Promise<number> {
  const before = new Set(deps.queue.list().map((item) => item.id));
  const reportItems = reportsToItems(deps.config);
  if (reportItems.length > 0) {
    const existing = deps.queue.list();
    const reportIds = new Set(reportItems.map((item) => item.id));
    const orderedReports = reportItems.map(
      (item) => existing.find((entry) => entry.id === item.id) ?? item
    );
    const others = existing.filter((item) => !reportIds.has(item.id));
    const next = [...orderedReports, ...others];
    const currentIds = existing.map((item) => item.id);
    const nextIds = next.map((item) => item.id);
    if (
      nextIds.length !== currentIds.length ||
      nextIds.some((id, index) => id !== currentIds[index])
    ) {
      deps.queue.replaceAll(next);
    }
  }
  let added = reportItems.filter((item) => !before.has(item.id)).length;
  try {
    const issues = await deps.sonar.listIssues();
    const items = issuesToItems(issues, deps.config);
    addItems(deps.queue, items);
    added += items.filter((item) => !before.has(item.id)).length;
  } catch (error) {
    logHandoff(deps, runId, "dispatcher", "dispatcher", undefined, undefined, {
      error: errorMessage(error)
    });
  }
  if (added > 0) {
    logHandoff(deps, runId, "dispatcher", "investigator", undefined, undefined, { added });
  }
  return added;
}

async function sleepWithStop(
  ms: number,
  deps: CrewDeps,
  nightEnd: number,
  options: CrewOptions,
  nightNow: () => number
): Promise<void> {
  const sleep = options.sleep ?? defaultSleep;
  const start = nightNow();
  const end = start + ms;
  while (true) {
    if (stopFileExists(deps.config)) return;
    const current = nightNow();
    if (current >= nightEnd) return;
    const remaining = end - current;
    if (remaining <= 0) return;
    const chunk = Math.min(1000, remaining);
    await sleep(chunk);
    if (nightNow() <= current) return;
  }
}

function isSonarCheck(run: CheckRun): boolean {
  return run.appSlug?.toLowerCase() === "sonarqubecloud";
}

async function waitForGate(ctx: StepContext, sha: string): Promise<GateWaitResult> {
  const { deps, options } = ctx;
  const timeoutMs =
    options.gateTimeoutMs ?? Math.min(deps.config.limits.itemTimeoutMs, 10 * 60 * 1000);
  const pollMs = Math.max(
    1,
    options.gatePollMs ?? Math.min(10_000, Math.max(10, Math.floor(timeoutMs / 10)))
  );
  const startReal = Date.now();
  const startInjected = ctx.now().getTime();
  const gateNow = (): number =>
    Math.max(ctx.now().getTime(), startInjected + (Date.now() - startReal));
  let lastMessage = `no SonarQube check run found for ${sha}`;
  let sawCheck = false;
  while (true) {
    const runs = await deps.forge.listCheckRuns(sha);
    const sonarRuns = runs.filter((run) => run.headSha === sha && isSonarCheck(run));
    if (sonarRuns.length > 0) {
      sawCheck = true;
      const failed = sonarRuns.find(
        (run) => run.status === "completed" && run.conclusion !== "success"
      );
      if (failed !== undefined) {
        return {
          ok: false,
          findings: [`SonarQube check concluded ${failed.conclusion ?? "unknown"}`],
          completedFailure: true
        };
      }
      if (sonarRuns.every((run) => run.status === "completed" && run.conclusion === "success")) {
        return { ok: true, findings: [] };
      }
      lastMessage = `SonarQube check on ${sha} is not complete`;
    }
    const elapsed = gateNow() - startInjected;
    if (elapsed >= timeoutMs) {
      if (!sawCheck) {
        return {
          ok: false,
          findings: [`no SonarQube check run found for ${sha}`],
          missingCheck: true
        };
      }
      return {
        ok: false,
        findings: [`Timed out waiting for SonarQube check on ${sha}: ${lastMessage}`]
      };
    }
    const remaining = timeoutMs - elapsed;
    await (options.sleep ?? defaultSleep)(Math.min(pollMs, remaining));
  }
}

interface PrHeadWaitResult {
  ok: boolean;
  serviceProblem?: boolean;
  reason?: string;
}

async function waitForPrHead(
  ctx: StepContext,
  prNumber: number,
  expectedSha: string
): Promise<PrHeadWaitResult> {
  const { deps, options } = ctx;
  const timeoutMs = options.prHeadTimeoutMs ?? PR_HEAD_TIMEOUT_MS;
  const pollMs = Math.max(
    1,
    options.gatePollMs ?? Math.min(10_000, Math.max(10, Math.floor(timeoutMs / 10)))
  );
  const startReal = Date.now();
  const startInjected = ctx.now().getTime();
  const gateNow = (): number =>
    Math.max(ctx.now().getTime(), startInjected + (Date.now() - startReal));
  let lastHead = "";
  while (true) {
    const pr = await deps.forge.getPullRequest(prNumber);
    if (pr.merged) return { ok: true };
    if (pr.state === "closed") {
      return { ok: false, serviceProblem: false, reason: "pull request is closed" };
    }
    lastHead = pr.headSha;
    if (pr.headSha === expectedSha) return { ok: true };
    const elapsed = gateNow() - startInjected;
    if (elapsed >= timeoutMs) {
      return {
        ok: false,
        serviceProblem: true,
        reason: `pull request head ${lastHead || "unknown"} did not reach ${expectedSha} within 5 minutes`
      };
    }
    const remaining = timeoutMs - elapsed;
    await (options.sleep ?? defaultSleep)(Math.min(pollMs, remaining));
  }
}

export function createCrewTeam(): AgentWorkflow {
  const dispatcher = agent({
    id: "dispatcher",
    name: "Dispatcher",
    instructions:
      "Split open SonarQube issues into one item per file and rule, keep the queue moving, and hand each item to the investigator.",
    handoffs: ["investigator"]
  });
  const investigator = agent({
    id: "investigator",
    name: "Investigator",
    instructions:
      "Confirm the SonarQube issue still exists and is fixable before handing the item to the coder.",
    handoffs: ["coder"]
  });
  const coder = agent({
    id: "coder",
    name: "Coder",
    instructions:
      "Run Tirion as a supervised CLI worker to fix the item in its worktree, then hand it to the gatekeeper.",
    handoffs: ["gatekeeper"]
  });
  const reviewer = agent({
    id: "reviewer",
    name: "Reviewer",
    instructions:
      "Challenge each real fix before it is pushed: approve it or send it back once with concrete findings.",
    handoffs: ["coder", "gatekeeper"]
  });
  const gatekeeper = agent({
    id: "gatekeeper",
    name: "Gatekeeper",
    instructions:
      "Guard the diff, run tests, push, open a pull request, wait for the SonarQube gate on the head sha, and merge only when it is green.",
    handoffs: ["dispatcher", "coder", "reviewer", "night-editor"]
  });
  const nightEditor = agent({
    id: "night-editor",
    name: "Night Editor",
    instructions: "Write the morning report from the run ledger only.",
    handoffs: []
  });
  return defineTeam({
    id: CREW_TEAM_ID,
    name: "Night-shift crew",
    agents: [dispatcher, investigator, coder, reviewer, gatekeeper, nightEditor],
    handoff: "previous"
  });
}

let cachedTeam: AgentWorkflow | null = null;

function crewTeam(): AgentWorkflow {
  cachedTeam ??= createCrewTeam();
  return cachedTeam;
}

function stepsForAttempt(ctx: StepContext): StepName[] {
  const steps =
    ctx.attempt === 1 ? [...STEP_NAMES] : STEP_NAMES.filter((step) => step !== "investigate");
  if (ctx.deps.config.proof?.rules.includes(ctx.item.rule) === true) return steps;
  return steps.filter((step) => step !== "review");
}

function buildItemWorkflow(
  ctx: StepContext,
  byStep: Map<StepName, ToolDefinition>
): AgentWorkflow {
  const steps = stepsForAttempt(ctx);
  const workflowSteps: OmegaWorkflowStepLike[] = [inputStep("input")];
  for (const step of steps) {
    const definition = byStep.get(step);
    if (definition === undefined) throw new Error(`Missing tool for step ${step}`);
    workflowSteps.push(toolStep(step, definition));
  }
  workflowSteps.push(outputStep("final"));
  const first = steps[0];
  if (first === undefined) throw new Error("Item workflow has no steps");
  const edges = [workflowEdge("input", first)];
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (step === undefined) continue;
    const next = steps[index + 1];
    if (next === undefined) {
      edges.push(workflowEdge(step, "final"));
    } else {
      edges.push(
        workflowEdge(step, next, { condition: { path: "output.content.ok", equals: true } })
      );
      edges.push(
        workflowEdge(step, "final", { condition: { path: "output.content.ok", equals: false } })
      );
    }
  }
  return defineWorkflow({
    id: `night-shift-item-${ctx.item.id}-attempt-${ctx.attempt}`,
    name: `Night-shift item ${ctx.item.id} attempt ${ctx.attempt}`,
    steps: workflowSteps,
    edges
  }).workflow;
}

function handleWorkflowEvent(
  ctx: StepContext,
  event: AgentWorkflowStreamEvent,
  drain: AbortController
): void {
  const nodeId = event.nodeId;
  if (nodeId === undefined || !isStepName(nodeId)) return;
  const step = nodeId;
  const agentName = STEP_AGENTS[step];
  const now = ctx.now();
  if (event.kind === "workflow.step.started") {
    if (!ctx.deps.ledger.hasFinished(ctx.item.id, ctx.attempt, step)) {
      ctx.deps.ledger.append({
        ts: now.toISOString(),
        runId: ctx.runId,
        itemId: ctx.item.id,
        attempt: ctx.attempt,
        agent: agentName,
        kind: "step.started",
        step
      });
    }
    return;
  }
  if (event.kind === "workflow.step.finished") {
    const content = extractToolContent(event.step?.output);
    if (content.serviceProblem === true) return;
    if (!ctx.deps.ledger.hasFinished(ctx.item.id, ctx.attempt, step)) {
      const data: Record<string, unknown> = { ...content };
      if (typeof data.ok !== "boolean") data.ok = event.step?.status === "succeeded";
      ctx.deps.ledger.append({
        ts: now.toISOString(),
        runId: ctx.runId,
        itemId: ctx.item.id,
        attempt: ctx.attempt,
        agent: agentName,
        kind: "step.finished",
        step,
        data
      });
      checkCreditAlert(ctx.deps, ctx.runId);
      if (data.ok === true && step === "investigate") {
        logHandoff(ctx.deps, ctx.runId, "investigator", "coder", ctx.item.id, ctx.attempt, {
          step
        });
      }
      if (data.ok === true && step === "code") {
        logHandoff(ctx.deps, ctx.runId, "coder", "gatekeeper", ctx.item.id, ctx.attempt, {
          step
        });
      }
      if (data.ok === true && step === "review") {
        logHandoff(ctx.deps, ctx.runId, "reviewer", "gatekeeper", ctx.item.id, ctx.attempt, {
          step
        });
      }
      const outage = openOutage(ctx.deps.ledger.read());
      if (outage !== null) {
        ctx.deps.ledger.append({
          ts: now.toISOString(),
          runId: ctx.runId,
          itemId: ctx.item.id,
          attempt: ctx.attempt,
          agent: agentName,
          kind: "service.recovered",
          step,
          data: { service: outage.service, waits: outage.waits, waitedMs: outage.waitedMs }
        });
      }
    }
    if (stopFileExists(ctx.deps.config)) drain.abort();
    return;
  }
  if (event.kind === "workflow.step.failed") {
    if (!ctx.deps.ledger.hasFinished(ctx.item.id, ctx.attempt, step)) {
      const message = event.error ?? "step failed";
      ctx.deps.ledger.append({
        ts: now.toISOString(),
        runId: ctx.runId,
        itemId: ctx.item.id,
        attempt: ctx.attempt,
        agent: agentName,
        kind: "step.finished",
        step,
        data: { ok: false, error: message, findings: [message] }
      });
    }
    if (stopFileExists(ctx.deps.config)) drain.abort();
  }
}

function buildPrBody(
  item: Item,
  proof: ProofRecord | null,
  report?: ReportConfig,
  changedFiles: string[] = [],
  rootCause?: string,
  reviewLine?: string
): string {
  const lines = [`Night-shift item: \`${item.id}\``, ""];
  if (report !== undefined) {
    lines.push(
      ...filesSection(changedFiles, item.file),
      "",
      `Reported by a user of ${report.project}, report number ${report.number}`
    );
  } else {
    lines.push(`Rule: \`${item.rule}\``, ...filesSection(changedFiles, item.file), "", "SonarQube findings:");
    for (const message of item.messages) {
      lines.push(`- Line ${message.line}: ${message.message}`);
    }
  }
  const cleanRootCause = rootCause === undefined ? "" : sanitizeRootCause(rootCause);
  if (cleanRootCause !== "") {
    lines.push("", "## Root cause", "", cleanRootCause);
  }
  if (proof !== null) {
    lines.push("", "## Proof", "");
    if ("noProof" in proof) {
      lines.push(`NO-PROOF: ${proof.noProof}`);
    } else {
      lines.push(
        `Test file: \`${proof.file}\``,
        "",
        "fails on the old code:",
        "```",
        proof.oldOutput,
        "```",
        "",
        "passes on the fix."
      );
    }
  }
  if (reviewLine !== undefined && reviewLine !== "") {
    lines.push("", reviewLine);
  }
  lines.push("", `Night-Shift-Item: ${item.id}`);
  return lines.join("\n");
}

async function runInvestigationWithFallback(
  ctx: StepContext,
  item: Item
): Promise<{ service?: StepResult; outcome?: InvestigatorStepOutcome }> {
  const { deps } = ctx;
  const context: AgentCallContext = {
    ledger: deps.ledger,
    fallback: fallbackPortFor(deps),
    runId: ctx.runId,
    itemId: item.id,
    attempt: ctx.attempt,
    step: "investigate",
    shouldStop: () => stopFileExists(deps.config),
    ...(ctx.options.sleep !== undefined ? { sleep: ctx.options.sleep } : {}),
    now: ctx.now
  };
  while (true) {
    const provider = agentsProviderFor(deps);
    const outcome = await runInvestigatorStep(
      deps.investigator!,
      deps.workspace,
      item,
      fallbackEntries(deps).length > 0 || provider.backup === true ? provider : undefined,
      context
    );
    const current = currentProviderFor(deps, "agents");
    const isBackup = current !== "main";
    const reason = outcome.meta.reason ?? "model credits ran out";
    const credit = outcome.creditProblem === true || isCreditRefusalText(reason);
    const limit = outcome.backupLimit === true || (isBackup && isBackupLimitText(reason));
    const serviceFailure = isBackup && outcome.meta.mode === "plain" && isBackupServiceFailure(reason);
    if (fallbackEntries(deps).length > 0 && (credit || limit || serviceFailure)) {
      const advance = await advanceProvider(deps, ctx.runId, "agents", reason, {
        itemId: item.id,
        attempt: ctx.attempt,
        step: "investigate",
        ...(outcome.retryAt !== undefined ? { retryAt: outcome.retryAt } : {}),
        ...(outcome.usage !== undefined ? { usage: outcome.usage } : {})
      });
      if (advance.switched) continue;
    }
    if (credit || limit || serviceFailure) {
      const extra: Record<string, unknown> = { creditProblem: true };
      if (outcome.usage !== undefined) extra.usage = outcome.usage;
      if (isBackup) extra.backup = current;
      return { service: serviceResult("credits", reason, extra) };
    }
    return { outcome };
  }
}

function triagePortWithFallback(
  deps: CrewDeps,
  runId: string,
  options: CrewOptions,
  now: () => Date
): TriagePort {
  const port = deps.triage!;
  const context: AgentCallContext = {
    ledger: deps.ledger,
    fallback: fallbackPortFor(deps),
    runId,
    shouldStop: () => stopFileExists(deps.config),
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
    now
  };
  return {
    listReports: () => port.listReports(),
    async triageBatch(request) {
      while (true) {
        const provider = agentsProviderFor(deps);
        const result = await port.triageBatch({
          ...request,
          ...(fallbackEntries(deps).length > 0 || provider.backup === true ? { provider } : {}),
          context: { ...(request.context ?? {}), ...context }
        });
        const current = currentProviderFor(deps, "agents");
        const isBackup = current !== "main";
        const reason = result.reason ?? "model credits ran out";
        const credit = result.creditProblem === true || isCreditRefusalText(reason);
        const limit = result.backupLimit === true || (isBackup && isBackupLimitText(reason));
        const serviceFailure =
          isBackup && result.serviceProblem === true && isBackupServiceFailure(reason);
        if (fallbackEntries(deps).length > 0 && (credit || limit || serviceFailure)) {
          const advance = await advanceProvider(deps, runId, "agents", reason, {
            ...(result.retryAt !== undefined ? { retryAt: result.retryAt } : {}),
            ...(result.usage !== undefined ? { usage: result.usage } : {})
          });
          if (advance.switched) continue;
        }
        return result;
      }
    }
  };
}

async function investigateStep(ctx: StepContext): Promise<StepResult> {
  const { deps, item } = ctx;
  const isReportedBug = item.rule === REPORTED_BUG_RULE;
  if (item.file.trim() === "" || (!isReportedBug && !deps.config.rules.allow.includes(item.rule))) {
    return {
      ok: false,
      findings: ["item is not fixable: file or rule is not allowed"],
      reason: "not fixable"
    };
  }
  if (isReportedBug) {
    const proof = deps.config.proof;
    if (proof !== undefined) {
      await deps.workspace.prepare(item);
      if (await deps.workspace.proofFileExists(item, proofFileFor(proof, item.id))) {
        return {
          ok: false,
          findings: ["already fixed on an earlier night"],
          reason: "already fixed on an earlier night"
        };
      }
    }
    const lessons = await recallLessons(deps, ctx.runId, ctx.lessons, item.rule);
    const result: StepResult = { ok: true, issueKeys: [], lessons };
    if (deps.investigator !== undefined) {
      const investigation = await runInvestigationWithFallback(ctx, item);
      if (investigation.service !== undefined) return investigation.service;
      const outcome = investigation.outcome!;
      if (outcome.brief !== undefined) result.brief = outcome.brief;
      if (outcome.usage !== undefined) result.usage = outcome.usage;
      if (outcome.agents !== undefined) {
        logInvestigatorAgents(deps, ctx.runId, item, ctx.attempt, outcome.agents);
      }
      result.investigator = outcome.meta;
    }
    return result;
  }
  const openKeys: string[] = [];
  let lastError = "";
  for (const key of item.issueKeys) {
    try {
      const issue = await deps.sonar.getIssue(key);
      const status = issue.status.toUpperCase();
      if (status === "OPEN" || status === "CONFIRMED" || status === "REOPENED") {
        openKeys.push(key);
      }
    } catch (error) {
      if (isIssueGoneError(error)) continue;
      const problem = classifyServiceError(error, "sonar");
      if (problem !== null) return serviceResult(problem.service, problem.reason);
      lastError = errorMessage(error);
    }
  }
  if (openKeys.length === 0) {
    if (lastError !== "") {
      return { ok: false, findings: [lastError], reason: lastError };
    }
    return { ok: false, findings: ["issue no longer exists"], reason: "issue no longer exists" };
  }
  const lessons = await recallLessons(deps, ctx.runId, ctx.lessons, item.rule);
  const result: StepResult = { ok: true, issueKeys: openKeys, lessons };
  if (deps.investigator !== undefined) {
    const investigation = await runInvestigationWithFallback(ctx, item);
    if (investigation.service !== undefined) return investigation.service;
    const outcome = investigation.outcome!;
    if (outcome.brief !== undefined) result.brief = outcome.brief;
    if (outcome.usage !== undefined) result.usage = outcome.usage;
    if (outcome.agents !== undefined) {
      logInvestigatorAgents(deps, ctx.runId, item, ctx.attempt, outcome.agents);
    }
    result.investigator = outcome.meta;
  }
  return result;
}

async function codeStep(ctx: StepContext, input: JsonObject): Promise<StepResult> {
  const { deps, item, attempt, findings } = ctx;
  let workspace: Workspace;
  try {
    workspace = await deps.workspace.prepare(item);
  } catch (error) {
    const problem = classifyServiceError(error, "git");
    if (problem !== null) return serviceResult(problem.service, problem.reason);
    throw error;
  }
  ctx.workspace = workspace;
  if (needsCleanWorktree(deps, item.id, attempt)) {
    await resetWorkspace(deps, item);
  }
  const previous = contentOf(input);
  const lessons = stringArrayField(previous, "lessons");
  const investigate = finishedResult(deps.ledger, item.id, 1, "investigate");
  const brief = investigate === null ? undefined : validateBrief(investigate.brief);
  const allowedFiles = allowedFileEntries(deps, item);
  while (true) {
    const provider = coderProviderFor(deps);
    const result = await deps.coder.fix({
      item,
      workspace,
      findings,
      attempt,
      ...(lessons.length > 0 ? { lessons } : {}),
      ...(brief !== undefined ? { brief } : {}),
      allowedFiles,
      ...(fallbackEntries(deps).length > 0 || provider.backup === true ? { provider } : {})
    });
    if (result.serviceProblem === true) {
      const reason = result.reason ?? result.summary;
      const current = currentProviderFor(deps, "coder");
      const isBackup = current !== "main";
      const credit = result.creditProblem === true;
      const limit = result.backupLimit === true || (isBackup && isBackupLimitText(reason));
      const retriesReached =
        isBackup && backupServiceRetriesReached(deps, item.id, attempt, "code", current);
      if (fallbackEntries(deps).length > 0 && (credit || limit || retriesReached)) {
        const advance = await advanceProvider(deps, ctx.runId, "coder", reason, {
          itemId: item.id,
          attempt,
          step: "code",
          ...(result.retryAt !== undefined ? { retryAt: result.retryAt } : {}),
          ...(result.usage !== undefined ? { usage: result.usage } : {})
        });
        if (advance.switched) {
          await resetWorkspace(deps, item);
          continue;
        }
      }
      const details = result as unknown as { clearOutage?: unknown; workedSeconds?: unknown };
      const extra: Record<string, unknown> = {};
      if (typeof details.clearOutage === "boolean") extra.clearOutage = details.clearOutage;
      if (typeof details.workedSeconds === "number" && Number.isFinite(details.workedSeconds)) {
        extra.workedSeconds = details.workedSeconds;
      }
      if (result.creditProblem === true) extra.creditProblem = true;
      if (result.usage !== undefined) extra.usage = result.usage;
      if (isBackup) extra.backup = current;
      if (result.backupLimit === true) extra.backupLimit = true;
      if (result.retryAt !== undefined) extra.retryAt = result.retryAt;
      return serviceResult(result.service ?? "tirion", reason, extra);
    }
    const data: StepResult = {
      ok: result.ok,
      summary: result.summary,
      changedFiles: result.changedFiles
    };
    if (result.note !== undefined) data.note = result.note;
    if (result.usage !== undefined) data.usage = result.usage;
    if (!result.ok) {
      data.findings = [result.summary];
      data.error = result.summary;
    }
    return data;
  }
}

async function guardStep(ctx: StepContext): Promise<StepResult> {
  const { deps, item } = ctx;
  const workspace = ctx.workspace ?? (await deps.workspace.prepare(item));
  ctx.workspace = workspace;
  const diff = await deps.workspace.diff(item);
  if (diff.trim() === "") {
    if (isRequiredProof(deps.config, item)) {
      const codeSummary = codeSummaryFor(deps.ledger, item.id, ctx.attempt);
      if (parseNoProof(codeSummary ?? "") !== null) {
        return { ok: true, noDiff: true, findings: [], changedLines: 0, files: [] };
      }
    }
    return { ok: false, noDiff: true, findings: ["no diff produced"], error: "no diff produced" };
  }
  const hash = diffHash(diff);
  const earlier = earlierIdenticalTry(deps.ledger, item.id, ctx.attempt, hash);
  if (earlier !== null) {
    const finding = `this is the same change as try ${earlier.attempt}, which failed because: ${earlier.finding}; take a different approach`;
    return { ok: false, findings: [finding], changedLines: 0, files: [], diffHash: hash };
  }
  const allowedFiles = allowedFilesFor(deps, item);
  const result = checkDiff(diff, item, deps.config.limits, deps.config.proof, allowedFiles);
  return {
    ok: result.ok,
    findings: result.findings,
    changedLines: result.changedLines,
    files: result.files,
    diffHash: hash
  };
}

async function testStep(ctx: StepContext): Promise<StepResult> {
  const { deps, item } = ctx;
  const workspace = ctx.workspace ?? (await deps.workspace.prepare(item));
  ctx.workspace = workspace;
  const findings: string[] = [];
  const commands: {
    command: string;
    exitCode: number;
    timedOut: boolean;
    receiptStatus?: string;
  }[] = [];
  let proof: ProofRecord | undefined;
  if (deps.config.proof !== undefined && deps.config.proof.rules.includes(item.rule)) {
    const codeSummary = codeSummaryFor(deps.ledger, item.id, ctx.attempt);
    const proofResult = await checkProof({
      config: deps.config,
      item,
      workspace: deps.workspace,
      ...(codeSummary !== undefined ? { codeSummary } : {}),
      timeoutMs: deps.config.proof.timeoutMs ?? DEFAULT_PROOF_TIMEOUT_MS
    });
    if (proofResult.proof !== undefined) proof = proofResult.proof;
    if (!proofResult.ok) {
      findings.push(...proofResult.findings);
      const data: StepResult = { ok: false, findings, commands };
      if (proof !== undefined) data.proof = proof;
      return data;
    }
    if (proof !== undefined && "noProof" in proof && isRequiredProof(deps.config, item)) {
      const reason = `SonarQube looks wrong here: ${proof.noProof}`;
      return {
        ok: false,
        falseAlarm: true,
        reason,
        findings: [reason],
        proof,
        commands
      };
    }
  }
  const coverageDir = coverageDirFor(deps.config, item.id);
  rmSync(coverageDir, { recursive: true, force: true });
  mkdirSync(coverageDir, { recursive: true });
  const commandsToRun = [deps.config.commands.lint, deps.config.commands.test].filter(
    (command) => command.trim() !== ""
  );
  let testPassed = false;
  for (const command of commandsToRun) {
    const isTest = command === deps.config.commands.test;
    const result = await deps.workspace.run(
      item,
      command,
      deps.config.limits.itemTimeoutMs,
      isTest ? { NIGHT_SHIFT_COVERAGE_DIR: coverageDir } : undefined
    );
    const entry: { command: string; exitCode: number; timedOut: boolean; receiptStatus?: string } = {
      command,
      exitCode: result.exitCode,
      timedOut: result.timedOut
    };
    if (result.receiptStatus !== undefined) entry.receiptStatus = result.receiptStatus;
    commands.push(entry);
    if (result.timedOut) {
      findings.push(`${command} timed out`);
      break;
    }
    if (result.exitCode !== 0) {
      const detail = tail(
        result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`,
        2000
      );
      findings.push(`${command} failed (exit ${result.exitCode}): ${detail}`);
      break;
    }
    if (isTest) testPassed = true;
  }
  const data: StepResult = { ok: findings.length === 0, findings, commands };
  if (proof !== undefined) data.proof = proof;
  if (testPassed) {
    const report = join(coverageDir, "lcov.info");
    try {
      if (existsSync(report) && statSync(report).size > 0) data.coverageReport = report;
    } catch {
      // A missing or unreadable report is not an error.
    }
  }
  return data;
}

function unavailableReview(
  reason: string,
  meta?: { modelCalls?: number; toolCalls?: number; durationMs?: number; usage?: TokenUsage }
): StepResult {
  const clean = shortReason(reason);
  const data: StepResult = {
    ok: true,
    verdict: "unavailable",
    reason: `review not available: ${clean}`,
    review: `review not available: ${clean}`,
    reviewer: {
      mode: "unavailable",
      modelCalls: meta?.modelCalls ?? 0,
      toolCalls: meta?.toolCalls ?? 0,
      durationMs: meta?.durationMs ?? 0,
      reason: clean
    }
  };
  if (meta?.usage !== undefined) data.usage = meta.usage;
  return data;
}

function readProofTest(workspace: Workspace, proofFile: string): string | null {
  try {
    const root = resolve(workspace.path);
    const full = resolve(root, proofFile);
    const rel = relative(root, full);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
    return readFileSync(full, "utf8");
  } catch {
    return null;
  }
}

function hasPriorSendBack(ledger: Ledger, itemId: string): boolean {
  return ledger.read().some(
    (event) =>
      event.kind === "step.finished" &&
      event.itemId === itemId &&
      event.step === "review" &&
      isRecord(event.data) &&
      event.data.verdict === "send-back" &&
      event.data.recordedOnly !== true
  );
}

async function runReviewWithFallback(
  ctx: StepContext,
  reviewer: ReviewerPort,
  base: Omit<ReviewRequest, "provider">
): Promise<{ service?: StepResult; result?: ReviewResult }> {
  const { deps, item } = ctx;
  const context: AgentCallContext = {
    ledger: deps.ledger,
    fallback: fallbackPortFor(deps),
    runId: ctx.runId,
    itemId: item.id,
    attempt: ctx.attempt,
    step: "review",
    shouldStop: () => stopFileExists(deps.config),
    ...(ctx.options.sleep !== undefined ? { sleep: ctx.options.sleep } : {}),
    now: ctx.now
  };
  while (true) {
    const provider = agentsProviderFor(deps);
    const request: ReviewRequest = {
      ...base,
      ...(fallbackEntries(deps).length > 0 || provider.backup === true ? { provider } : {}),
      context
    };
    let result: ReviewResult;
    try {
      result = await reviewer.review(request);
    } catch (error) {
      const message = errorMessage(error);
      const current = currentProviderFor(deps, "agents");
      const isBackup = current !== "main";
      const credit = isCreditRefusalError(error) || isCreditRefusalText(message);
      const limit = isBackup && isBackupLimitText(message);
      if (fallbackEntries(deps).length > 0 && (credit || limit)) {
        const advance = await advanceProvider(deps, ctx.runId, "agents", message, {
          itemId: item.id,
          attempt: ctx.attempt,
          step: "review",
          ...(limit ? { retryAt: parseRetryAt(message, new Date()) } : {})
        });
        if (advance.switched) continue;
      }
      if (credit || limit) {
        const extra: Record<string, unknown> = { creditProblem: true };
        if (isBackup) extra.backup = current;
        return { service: serviceResult("credits", message, extra) };
      }
      return {
        result: { ok: false, reason: message, modelCalls: 0, toolCalls: 0, durationMs: 0 }
      };
    }
    const current = currentProviderFor(deps, "agents");
    const isBackup = current !== "main";
    const reason = result.reason ?? "model credits ran out";
    const credit = result.creditProblem === true || isCreditRefusalText(reason);
    const limit = result.backupLimit === true || (isBackup && isBackupLimitText(reason));
    const serviceFailure = isBackup && !result.ok && isBackupServiceFailure(reason);
    if (fallbackEntries(deps).length > 0 && (credit || limit || serviceFailure)) {
      const advance = await advanceProvider(deps, ctx.runId, "agents", reason, {
        itemId: item.id,
        attempt: ctx.attempt,
        step: "review",
        ...(result.retryAt !== undefined ? { retryAt: result.retryAt } : {}),
        ...(result.usage !== undefined ? { usage: result.usage } : {})
      });
      if (advance.switched) continue;
    }
    if (credit || limit || serviceFailure) {
      const extra: Record<string, unknown> = { creditProblem: true };
      if (result.usage !== undefined) extra.usage = result.usage;
      if (isBackup) extra.backup = current;
      return { service: serviceResult("credits", reason, extra) };
    }
    return { result };
  }
}

async function reviewStep(ctx: StepContext): Promise<StepResult> {
  const { deps, item } = ctx;
  const proof = proofFromLedger(deps.ledger.read(), item.id, ctx.attempt);
  if (proof === null || !("file" in proof) || !proof.failedOnOld || !proof.passedOnNew) {
    return { ok: true, skipped: true };
  }
  const reviewer = deps.reviewer;
  if (reviewer === undefined) {
    return unavailableReview("reviewer is not configured");
  }
  let workspace: Workspace;
  try {
    workspace = ctx.workspace ?? (await deps.workspace.prepare(item));
  } catch (error) {
    return unavailableReview(`cannot prepare the worktree: ${errorMessage(error)}`);
  }
  ctx.workspace = workspace;
  let diff: string;
  try {
    diff = await deps.workspace.diff(item);
  } catch (error) {
    return unavailableReview(`cannot read the diff: ${errorMessage(error)}`);
  }
  const proofTest = readProofTest(workspace, proof.file);
  if (proofTest === null) {
    return unavailableReview(`cannot read proof test ${proof.file}`);
  }
  const brief = briefForItem(deps.ledger, item.id);
  const report = reportForItem(deps.config, item);
  const request: Omit<ReviewRequest, "provider"> = {
    item,
    workspace,
    diff,
    proofFile: proof.file,
    proofTest,
    ...(brief !== undefined ? { rootCause: brief.rootCause } : {}),
    ...(report !== undefined ? { report } : {})
  };
  const reviewed = await runReviewWithFallback(ctx, reviewer, request);
  if (reviewed.service !== undefined) return reviewed.service;
  const result = reviewed.result!;
  const meta = {
    modelCalls: result.modelCalls,
    toolCalls: result.toolCalls,
    durationMs: result.durationMs,
    ...(result.usage !== undefined ? { usage: result.usage } : {})
  };
  if (!result.ok) {
    return unavailableReview(result.reason ?? "review failed", meta);
  }
  const verdict = result.verdict;
  if (verdict !== "approve" && verdict !== "send-back") {
    return unavailableReview("invalid verdict", meta);
  }
  const reason = shortReason(result.reason ?? "");
  const findings = (result.findings ?? [])
    .map((finding) => sanitizeLesson(finding))
    .filter((finding) => finding !== "")
    .slice(0, 3);
  const base: StepResult = {
    ok: true,
    verdict,
    reason,
    reviewer: {
      mode: "agent",
      modelCalls: result.modelCalls,
      toolCalls: result.toolCalls,
      durationMs: result.durationMs
    }
  };
  if (result.usage !== undefined) base.usage = result.usage;
  if (verdict === "approve") {
    base.findings = [];
    return base;
  }
  if (findings.length === 0) {
    return unavailableReview("send-back without findings", meta);
  }
  if (hasPriorSendBack(deps.ledger, item.id)) {
    return {
      ...base,
      ok: false,
      verdict: "send-back",
      objectedTwice: true,
      sentBack: false,
      findings,
      reason: reason === "" ? findings[0] : reason
    };
  }
  return {
    ...base,
    ok: false,
    verdict: "send-back",
    sentBack: true,
    findings,
    reason: reason === "" ? findings[0] : reason
  };
}

async function pushStep(ctx: StepContext): Promise<StepResult> {
  const { deps, item } = ctx;
  try {
    const report = reportForItem(deps.config, item);
    const message =
      report !== undefined
        ? `Fix reported bug ${report.number}: ${report.title}`
        : `Fix ${item.rule} in ${item.file}`;
    const commit = await deps.workspace.commit(item, message);
    const result = await deps.workspace.push(item);
    return {
      ok: true,
      branch: result.branch,
      sha: result.sha,
      pushed: result.pushed,
      committed: commit.committed,
      commitSha: commit.sha
    };
  } catch (error) {
    if (error instanceof RefusedError) {
      const message = errorMessage(error);
      return { ok: false, findings: [message], error: message };
    }
    throw error;
  }
}

async function prStep(ctx: StepContext, input: JsonObject): Promise<StepResult> {
  const { deps, item } = ctx;
  const previous = contentOf(input);
  const branch =
    typeof previous.branch === "string" && previous.branch !== ""
      ? previous.branch
      : itemBranch(item.id, nightTagFor(deps.config));
  const pushedSha = stringField(previous, "sha") ?? stringField(previous, "commitSha") ?? "";
  const base = deps.config.target.branch;
  let pr: PullRequest | null = await deps.forge.findPullRequest(branch);
  if (pr === null) {
    const proof = proofFromLedger(deps.ledger.read(), item.id, ctx.attempt);
    const report = reportForItem(deps.config, item);
    const title =
      report !== undefined
        ? `Fix reported bug ${report.number}: ${report.title}`
        : `Fix ${item.rule} in ${item.file}`;
    const brief = briefForItem(deps.ledger, item.id);
    const changedFiles = changedFilesFor(deps.ledger, item.id, ctx.attempt);
    const reviewLine = reviewSummaryFor(deps.ledger.read(), item.id) ?? undefined;
    pr = await deps.forge.createPullRequest({
      branch,
      base,
      title,
      body: buildPrBody(item, proof, report, changedFiles, brief?.rootCause, reviewLine)
    });
  }
  const result: StepResult = {
    ok: true,
    prNumber: pr.number,
    prUrl: pr.url,
    branch: pr.branch,
    baseBranch: pr.baseBranch,
    headSha: pr.headSha,
    state: pr.state,
    merged: pr.merged
  };
  if (pushedSha !== "") result.sha = pushedSha;
  return result;
}

const MAX_GATE_CONDITIONS = 5;
const MAX_GATE_ISSUES = 10;
const GATE_FINDINGS_RETRY_MS = 5_000;
const GATE_FINDINGS_RETRIES = 3;

function formatGateCondition(condition: PullRequestFindings["conditions"][number]): string {
  let line = `Quality gate: ${condition.metric}`;
  if (condition.actual !== undefined && condition.actual !== "") {
    line += ` is ${condition.actual}`;
  }
  if (condition.threshold !== undefined && condition.threshold !== "") {
    const comparator = condition.comparator?.toUpperCase();
    if (comparator === "GT") line += `, must not be above ${condition.threshold}`;
    else if (comparator === "LT") line += `, must not be below ${condition.threshold}`;
    else line += `, required ${condition.threshold}`;
  }
  return line;
}

function formatGateIssue(issue: SonarIssue): string {
  const location = issue.line === undefined ? issue.file : `${issue.file}:${issue.line}`;
  return `New issue ${issue.rule} at ${location}: ${issue.message}`;
}

function hasGateDetails(
  result: PullRequestFindings | null | undefined
): result is PullRequestFindings {
  if (result === undefined || result === null) return false;
  const conditions = Array.isArray(result.conditions) ? result.conditions : [];
  const issues = Array.isArray(result.issues) ? result.issues : [];
  return conditions.length > 0 || issues.length > 0;
}

async function gateFindingsWithDetails(
  ctx: StepContext,
  prNumber: number,
  base: string[]
): Promise<string[]> {
  const port = ctx.deps.sonar;
  if (typeof port.pullRequestFindings !== "function") return base;
  const sleep = ctx.options.sleep ?? defaultSleep;
  let result: PullRequestFindings | null | undefined;
  for (let attempt = 0; attempt <= GATE_FINDINGS_RETRIES; attempt += 1) {
    if (attempt > 0) {
      if (stopFileExists(ctx.deps.config) || ctx.nightNow() >= ctx.nightEnd) return base;
      await sleep(GATE_FINDINGS_RETRY_MS);
      if (stopFileExists(ctx.deps.config) || ctx.nightNow() >= ctx.nightEnd) return base;
    }
    try {
      result = await port.pullRequestFindings(prNumber);
    } catch {
      result = undefined;
    }
    if (hasGateDetails(result)) break;
  }
  if (!hasGateDetails(result)) return base;
  const lines: string[] = [];
  const conditions = Array.isArray(result.conditions) ? result.conditions : [];
  for (const condition of conditions.slice(0, MAX_GATE_CONDITIONS)) {
    lines.push(sanitizeLesson(formatGateCondition(condition)));
  }
  const issues = Array.isArray(result.issues) ? result.issues : [];
  const shown = issues.slice(0, MAX_GATE_ISSUES);
  for (const issue of shown) {
    lines.push(sanitizeLesson(formatGateIssue(issue)));
  }
  const total =
    typeof result.totalIssues === "number" && Number.isFinite(result.totalIssues)
      ? result.totalIssues
      : issues.length;
  const more = total - shown.length;
  if (more > 0) lines.push(sanitizeLesson(`and ${more} more new issues`));
  return [...base, ...lines];
}

async function gateStep(ctx: StepContext, input: JsonObject): Promise<StepResult> {
  const { deps, item } = ctx;
  const previous = contentOf(input);
  const branch =
    typeof previous.branch === "string" && previous.branch !== ""
      ? previous.branch
      : itemBranch(item.id, nightTagFor(deps.config));
  const expectedSha =
    stringField(previous, "sha") ??
    stringField(previous, "pushedSha") ??
    stringField(previous, "commitSha") ??
    "";
  let pr: PullRequest | null = await deps.forge.findPullRequest(branch);
  if (pr === null) {
    const prNumber = typeof previous.prNumber === "number" ? previous.prNumber : undefined;
    if (prNumber !== undefined) pr = await deps.forge.getPullRequest(prNumber);
  }
  if (pr === null) {
    return { ok: false, findings: ["pull request not found"], error: "pull request not found" };
  }
  const gateUrl = `${stripTrailingSlashes(deps.config.sonar.hostUrl)}/project/issues?id=${encodeURIComponent(deps.config.sonar.projectKey)}`;
  if (pr.merged) {
    return {
      ok: true,
      merged: true,
      prNumber: pr.number,
      prUrl: pr.url,
      headSha: expectedSha !== "" ? expectedSha : pr.headSha,
      gateUrl
    };
  }
  if (pr.state === "closed") {
    return {
      ok: false,
      retryable: false,
      prNumber: pr.number,
      prUrl: pr.url,
      headSha: expectedSha !== "" ? expectedSha : pr.headSha,
      gateUrl,
      findings: ["pull request is closed"],
      error: "pull request is closed"
    };
  }
  if (expectedSha === "") {
    return {
      ok: false,
      retryable: false,
      prNumber: pr.number,
      prUrl: pr.url,
      gateUrl,
      findings: ["missing pushed sha"],
      error: "missing pushed sha"
    };
  }
  if (pr.headSha !== expectedSha) {
    const headWait = await waitForPrHead(ctx, pr.number, expectedSha);
    if (!headWait.ok) {
      if (headWait.serviceProblem === true) {
        return serviceResult("github", headWait.reason ?? "pull request head did not update");
      }
      const reason = headWait.reason ?? "pull request head did not update";
      return {
        ok: false,
        retryable: false,
        prNumber: pr.number,
        prUrl: pr.url,
        headSha: expectedSha,
        gateUrl,
        findings: [reason],
        error: reason
      };
    }
  }
  const headSha = expectedSha;
  if (deps.config.sonar.scan === "crew") {
    const runs = await deps.forge.listCheckRuns(headSha);
    const existing = runs.some((run) => run.headSha === headSha && isSonarCheck(run));
    if (!existing) {
      if (deps.scan === undefined) {
        return serviceResult("sonarqube", "SonarQube scan port is not configured");
      }
      const base = deps.config.target.branch;
      const testFinished = finishedResult(deps.ledger, item.id, ctx.attempt, "test");
      const coverageReport =
        testFinished === null ? undefined : stringField(testFinished, "coverageReport");
      logScanStarted(
        deps,
        ctx.runId,
        {
          sha: headSha,
          scanKind: "pull-request",
          prNumber: pr.number,
          branch,
          base,
          coverage: coverageReport !== undefined
        },
        item.id,
        ctx.attempt,
        "gate"
      );
      let scanResult: ScanResult;
      try {
        scanResult = await deps.scan.scanPullRequest({
          sha: headSha,
          prNumber: pr.number,
          branch,
          base,
          ...(coverageReport !== undefined ? { coverageReport } : {})
        });
      } catch (error) {
        const problem = classifyServiceError(error, "sonarqube");
        const reason = problem?.reason ?? errorMessage(error);
        scanResult = {
          ok: false,
          sha: headSha,
          seconds: 0,
          result: problem !== null ? "service-problem" : "failed",
          reason
        };
        if (problem !== null) {
          scanResult.serviceProblem = true;
          scanResult.service = "sonarqube";
        }
      }
      logScanFinished(
        deps,
        ctx.runId,
        scanFinishedData(scanResult, {
          scanKind: "pull-request",
          prNumber: pr.number,
          branch,
          base
        }),
        item.id,
        ctx.attempt,
        "gate"
      );
      if (scanResult.serviceProblem === true) {
        return serviceResult("sonarqube", scanResult.reason ?? "SonarQube scan failed");
      }
      if (!scanResult.ok) {
        const reason = scanResult.reason ?? "SonarQube scan failed";
        return {
          ok: false,
          prNumber: pr.number,
          prUrl: pr.url,
          headSha,
          gateUrl,
          findings: [reason],
          error: reason
        };
      }
    }
  }
  const gate = await waitForGate(ctx, headSha);
  if (!gate.ok) {
    if (gate.missingCheck === true) {
      const reason = gate.findings[0] ?? `no SonarQube check run found for ${headSha}`;
      return {
        ok: false,
        serviceProblem: true,
        service: "sonarqube",
        reason,
        missingCheck: true,
        findings: gate.findings
      };
    }
    const shortError = gate.findings[0] ?? `SonarQube check concluded failure`;
    const findings =
      gate.completedFailure === true
        ? await gateFindingsWithDetails(ctx, pr.number, gate.findings)
        : gate.findings;
    return {
      ok: false,
      prNumber: pr.number,
      prUrl: pr.url,
      headSha,
      gateUrl,
      findings,
      error: shortError
    };
  }
  return { ok: true, prNumber: pr.number, prUrl: pr.url, headSha, gateUrl };
}

async function mergeStep(ctx: StepContext, input: JsonObject): Promise<StepResult> {
  const { deps } = ctx;
  const previous = contentOf(input);
  const prNumber = typeof previous.prNumber === "number" ? previous.prNumber : undefined;
  const headSha = typeof previous.headSha === "string" ? previous.headSha : "";
  const prUrl = typeof previous.prUrl === "string" ? previous.prUrl : "";
  const gateUrl = typeof previous.gateUrl === "string" ? previous.gateUrl : undefined;
  if (previous.merged === true) {
    return { ok: true, merged: true, prNumber, prUrl, headSha, gateUrl };
  }
  if (prNumber === undefined || headSha === "") {
    return {
      ok: false,
      retryable: false,
      findings: ["gate result is missing pull request or head sha"],
      error: "gate result is missing pull request or head sha"
    };
  }
  const result = await deps.forge.mergePullRequest(prNumber, headSha);
  if (!result.merged) {
    const message = result.message ?? "merge failed";
    return {
      ok: false,
      retryable: false,
      prNumber,
      prUrl,
      headSha,
      gateUrl,
      findings: [message],
      error: message
    };
  }
  return {
    ok: true,
    merged: true,
    prNumber,
    prUrl,
    headSha: result.sha ?? headSha,
    gateUrl,
    message: result.message
  };
}

async function runStep(step: StepName, ctx: StepContext, input: JsonObject): Promise<StepResult> {
  switch (step) {
    case "investigate":
      return investigateStep(ctx);
    case "code":
      return codeStep(ctx, input);
    case "guard":
      return guardStep(ctx);
    case "test":
      return testStep(ctx);
    case "review":
      return reviewStep(ctx);
    case "push":
      return pushStep(ctx);
    case "pr":
      return prStep(ctx, input);
    case "gate":
      return gateStep(ctx, input);
    case "merge":
      return mergeStep(ctx, input);
  }
}

function createStepTools(ctx: StepContext): {
  tools: ToolDefinition[];
  byStep: Map<StepName, ToolDefinition>;
} {
  const byStep = new Map<StepName, ToolDefinition>();
  for (const step of stepsForAttempt(ctx)) {
    const definition = tool({
      name: `night_shift_${step}`,
      description: `Run the ${step} step for item ${ctx.item.id}.`,
      execute: async (input) => {
        const cached = finishedResult(ctx.deps.ledger, ctx.item.id, ctx.attempt, step);
        if (cached !== null) return cached as unknown as JsonValue;
        try {
          const result = await runStep(step, ctx, input);
          return result as unknown as JsonValue;
        } catch (error) {
          const problem = classifyServiceError(error, serviceForStep(step));
          if (problem !== null) {
            return serviceResult(problem.service, problem.reason) as unknown as JsonValue;
          }
          const message = errorMessage(error);
          return { ok: false, findings: [message], error: message } as unknown as JsonValue;
        }
      }
    });
    byStep.set(step, definition);
  }
  return { tools: [...byStep.values()], byStep };
}

async function runItemWorkflow(ctx: StepContext): Promise<AgentWorkflowRunOutput> {
  const { tools, byStep } = createStepTools(ctx);
  const workflow = buildItemWorkflow(ctx, byStep);
  const registry = new ToolRegistry();
  for (const definition of tools) registry.register(definition);
  const runtime = new OmegaRuntime({ tools: registry, providers: new ProviderRegistry() });
  const checkpointPath = checkpointFileFor(
    ctx.deps.config,
    ctx.runId,
    ctx.item.id,
    ctx.attempt
  );
  const saved = readCheckpoint(checkpointPath);
  const drain = new AbortController();
  const onEvent = (event: AgentWorkflowStreamEvent): void => {
    handleWorkflowEvent(ctx, event, drain);
  };
  const onCheckpoint = (
    checkpoint: AgentWorkflowCheckpoint,
    context: Readonly<Pick<AgentWorkflowStreamEvent, "workflowId" | "workflowRunId" | "traceId">>
  ): void => {
    saveCheckpoint(ctx, checkpointPath, checkpoint, context.workflowRunId);
  };
  const runner = new AgentWorkflowRunner({ runtime, onEvent, onCheckpoint, journal: false });
  const input = { itemId: ctx.item.id, attempt: ctx.attempt, findings: ctx.findings };
  if (saved !== null) {
    const savedInput =
      isRecord(saved.checkpoint.state) && saved.checkpoint.state.input !== undefined
        ? saved.checkpoint.state.input
        : input;
    return runner.resume(
      workflow,
      { input: savedInput, drain: drain.signal },
      { checkpoint: saved.checkpoint }
    );
  }
  return runner.run(workflow, { input, drain: drain.signal });
}

function lastStepResult(
  run: AgentWorkflowRunOutput
): { step: StepName; content: Record<string, unknown> } | null {
  let last: { step: StepName; content: Record<string, unknown> } | null = null;
  for (const stepResult of run.steps) {
    if (!isStepName(stepResult.nodeId)) continue;
    if (stepResult.status !== "succeeded") continue;
    last = { step: stepResult.nodeId, content: extractToolContent(stepResult.output) };
  }
  return last;
}

async function cleanupWorkspace(deps: CrewDeps, item: Item): Promise<void> {
  try {
    await deps.workspace.cleanup(item);
  } catch {
    // Cleanup is best-effort; the branch is kept.
  }
}

async function markMerged(
  deps: CrewDeps,
  runId: string,
  item: Item,
  content: Record<string, unknown>,
  lessons: LessonsPort
): Promise<ItemOutcome> {
  const now = nowOf(deps)();
  const data: Record<string, unknown> = {};
  if (typeof content.prNumber === "number") data.prNumber = content.prNumber;
  if (typeof content.prUrl === "string") data.prUrl = content.prUrl;
  if (typeof content.gateUrl === "string") data.gateUrl = content.gateUrl;
  if (typeof content.headSha === "string") data.sha = content.headSha;
  data.issueKeys = [...item.issueKeys];
  data.messages = item.messages;
  const files = changedFilesFor(deps.ledger, item.id, item.attempts);
  if (files.length > 0) data.files = files;
  const report = reportForItem(deps.config, item);
  if (report !== undefined) {
    data.reportLabel = reportLabelFor(report);
    data.reportProject = report.project;
  }
  deps.ledger.append({
    ts: now.toISOString(),
    runId,
    itemId: item.id,
    attempt: item.attempts,
    agent: "gatekeeper",
    kind: "item.merged",
    data
  });
  updateItem(deps.queue, item.id, { status: "merged", reason: undefined });
  logHandoff(deps, runId, "gatekeeper", "dispatcher", item.id, item.attempts, {
    status: "merged"
  });
  await recordSuccessLesson(deps, runId, lessons, item, item.attempts);
  await cleanupWorkspace(deps, item);
  cleanupCoverage(deps.config, item.id);
  return { status: "merged" };
}

async function markNeedsYou(
  deps: CrewDeps,
  runId: string,
  item: Item,
  reason: string,
  agentName: AgentName = "gatekeeper",
  extraData?: Record<string, unknown>
): Promise<ItemOutcome> {
  const now = nowOf(deps)();
  const report = reportForItem(deps.config, item);
  const data: Record<string, unknown> = {
    reason,
    repro: `node src/cli.ts resume ${runId}`,
    messages: item.messages,
    ...(extraData ?? {})
  };
  const files = changedFilesFor(deps.ledger, item.id, item.attempts);
  if (files.length > 0) data.files = files;
  if (report !== undefined) {
    data.reportLabel = reportLabelFor(report);
    data.reportProject = report.project;
  }
  deps.ledger.append({
    ts: now.toISOString(),
    runId,
    itemId: item.id,
    attempt: item.attempts,
    agent: agentName,
    kind: "item.needs-you",
    data
  });
  updateItem(deps.queue, item.id, { status: "needs-you", reason });
  logHandoff(deps, runId, agentName, "dispatcher", item.id, item.attempts, {
    status: "needs-you",
    reason
  });
  await cleanupWorkspace(deps, item);
  cleanupCoverage(deps.config, item.id);
  return { status: "needs-you" };
}

async function reconcileTerminalItem(deps: CrewDeps, item: Item): Promise<ItemOutcome | null> {
  const terminal = terminalEventFor(deps.ledger, item.id);
  if (terminal === null) return null;
  const status = terminal.kind === "item.merged" ? "merged" : "needs-you";
  const reason = terminal.kind === "item.needs-you" ? stringField(terminal.data, "reason") : undefined;
  updateItem(deps.queue, item.id, { status, reason });
  cleanupCoverage(deps.config, item.id);
  return { status };
}

function activateItem(deps: CrewDeps, item: Item): Item {
  if (item.attempts < 1) {
    return (
      updateItem(deps.queue, item.id, { status: "active", attempts: 1 }) ?? {
        ...item,
        status: "active",
        attempts: 1
      }
    );
  }
  if (item.status !== "active") {
    return updateItem(deps.queue, item.id, { status: "active" }) ?? { ...item, status: "active" };
  }
  return item;
}

type StepOutcome =
  | { kind: "done"; outcome: ItemOutcome }
  | { kind: "retry"; item: Item }
  | {
      kind: "service";
      service: string;
      reason: string;
      step: StepName;
      missingCheck?: boolean;
      clearOutage?: boolean;
      workedSeconds?: number;
      usage?: TokenUsage;
      creditProblem?: boolean;
    };

async function objectedTwiceOutcome(
  deps: CrewDeps,
  runId: string,
  item: Item,
  content: Record<string, unknown>
): Promise<StepOutcome> {
  const reason = stringField(content, "reason") ?? firstFinding(content) ?? "no reason given";
  const findings = stringArrayField(content, "findings");
  const outcome = await markNeedsYou(
    deps,
    runId,
    item,
    `the Reviewer objected twice: ${reason}`,
    "reviewer",
    { verdict: "send-back", findings }
  );
  return { kind: "done", outcome };
}

async function handleStepOutcome(
  deps: CrewDeps,
  runId: string,
  item: Item,
  step: StepName,
  content: Record<string, unknown>,
  lessons: LessonsPort
): Promise<StepOutcome> {
  if (content.creditProblem === true) {
    const reason = stringField(content, "reason") ?? firstFinding(content) ?? "model credits ran out";
    const usage = isRecord(content.usage) ? (content.usage as unknown as TokenUsage) : undefined;
    return {
      kind: "service",
      service: "credits",
      reason,
      step,
      creditProblem: true,
      ...(usage !== undefined ? { usage } : {})
    };
  }
  if (content.serviceProblem === true) {
    const recorded = finishedResult(deps.ledger, item.id, item.attempts, step);
    if (recorded !== null && recorded.ok === false) content = recorded;
  }
  if (content.serviceProblem === true) {
    const service = stringField(content, "service") ?? "unknown";
    const reason = stringField(content, "reason") ?? firstFinding(content) ?? "service unavailable";
    const usage = isRecord(content.usage) ? (content.usage as unknown as TokenUsage) : undefined;
    const creditProblem =
      (service === "tirion" || service === "investigator" || service === "credits") &&
      isCreditRefusalText(reason);
    if (creditProblem) {
      return {
        kind: "service",
        service: "credits",
        reason,
        step,
        creditProblem: true,
        ...(usage !== undefined ? { usage } : {})
      };
    }
    closeCreditOutageIfOpen(deps, runId, step);
    if (content.missingCheck === true) {
      const prior = deps.ledger
        .read()
        .filter(
          (event) =>
            event.kind === "service.waiting" &&
            event.itemId === item.id &&
            isRecord(event.data) &&
            event.data.missingCheck === true
        ).length;
      if (prior >= 2) {
        return {
          kind: "done",
          outcome: await markNeedsYou(deps, runId, item, "SonarQube never reported")
        };
      }
      return {
        kind: "service",
        service,
        reason,
        step,
        missingCheck: true,
        ...(usage !== undefined ? { usage } : {})
      };
    }
    const clearOutage =
      typeof content.clearOutage === "boolean"
        ? content.clearOutage
        : isClearOutageReason(reason);
    const workedSeconds =
      typeof content.workedSeconds === "number" && Number.isFinite(content.workedSeconds)
        ? content.workedSeconds
        : 0;
    const capWorthy = !clearOutage || workedSeconds > 60;
    if (
      step === "code" &&
      service === "tirion" &&
      capWorthy &&
      coderServiceWaitCapReached(deps, item, item.attempts)
    ) {
      const failedData: Record<string, unknown> = {
        ok: false,
        findings: [reason],
        error: reason
      };
      if (usage !== undefined) failedData.usage = usage;
      if (!deps.ledger.hasFinished(item.id, item.attempts, "code")) {
        deps.ledger.append({
          ts: nowOf(deps)().toISOString(),
          runId,
          itemId: item.id,
          attempt: item.attempts,
          agent: "coder",
          kind: "step.finished",
          step: "code",
          data: failedData
        });
        checkCreditAlert(deps, runId);
      }
      content = {
        ...content,
        ok: false,
        serviceProblem: false,
        findings: [reason],
        error: reason,
        retryable: true
      };
    } else {
      return {
        kind: "service",
        service,
        reason,
        step,
        clearOutage,
        workedSeconds,
        ...(usage !== undefined ? { usage } : {})
      };
    }
  }
  if (content.falseAlarm === true) {
    const reason =
      stringField(content, "reason") ?? firstFinding(content) ?? "SonarQube looks wrong here";
    return {
      kind: "done",
      outcome: await markNeedsYou(deps, runId, item, reason, "gatekeeper", { falseAlarm: true })
    };
  }
  if (content.ok === true) {
    if (step === "merge") {
      return { kind: "done", outcome: await markMerged(deps, runId, item, content, lessons) };
    }
    return {
      kind: "done",
      outcome: await markNeedsYou(deps, runId, item, `workflow ended after ${step} without merging`)
    };
  }
  if (content.objectedTwice === true) {
    return objectedTwiceOutcome(deps, runId, item, content);
  }
  if (step === "investigate") {
    const reason = stringField(content, "reason") ?? firstFinding(content) ?? "issue is not fixable";
    return { kind: "done", outcome: await markNeedsYou(deps, runId, item, reason, "investigator") };
  }
  const failureFindings = stringArrayField(content, "findings");
  const reason =
    failureFindings.length > 0
      ? failureFindings.join("; ")
      : stringField(content, "error") ?? `${step} failed`;
  if (step === "guard" || step === "test" || step === "gate" || step === "review") {
    await recordFailureLesson(deps, runId, lessons, item, step, reason);
  }
  if (step === "guard" && content.noDiff === true) {
    return { kind: "done", outcome: await markNeedsYou(deps, runId, item, "no diff produced") };
  }
  const retryable =
    content.retryable !== false &&
    (step === "code" ||
      step === "guard" ||
      step === "test" ||
      step === "gate" ||
      step === "review");
  if (retryable && item.attempts <= deps.config.limits.retries) {
    const nextAttempt = item.attempts + 1;
    const findings = failureFindings.length > 0 ? failureFindings : [reason];
    const handoffLogged = deps.ledger
      .read()
      .some(
        (event) =>
          event.kind === "handoff" &&
          event.itemId === item.id &&
          event.to === "coder" &&
          event.attempt === nextAttempt
      );
    if (!handoffLogged) {
      logHandoff(deps, runId, "gatekeeper", "coder", item.id, nextAttempt, { findings });
    }
    const updated = updateItem(deps.queue, item.id, {
      status: "active",
      attempts: nextAttempt,
      reason: undefined
    });
    const nextItem = updated ?? {
      ...item,
      status: "active",
      attempts: nextAttempt,
      reason: undefined
    };
    return { kind: "retry", item: nextItem };
  }
  const failureAgent: AgentName =
    step === "code" ? "coder" : step === "review" ? "reviewer" : "gatekeeper";
  const finalReason = stuckReasonFor(deps, item, reason);
  return { kind: "done", outcome: await markNeedsYou(deps, runId, item, finalReason, failureAgent) };
}

async function processItem(
  deps: CrewDeps,
  runId: string,
  item: Item,
  options: CrewOptions,
  lessons: LessonsPort,
  nightEnd: number,
  nightNow: () => number
): Promise<ItemOutcome> {
  const terminal = await reconcileTerminalItem(deps, item);
  if (terminal !== null) return terminal;
  let current = activateItem(deps, item);
  if (fallbackEntries(deps).length > 0) {
    await maybeReturnToMain(deps, runId, "coder");
    await maybeReturnToMain(deps, runId, "agents");
  }
  const report = reportForItem(deps.config, current);
  logHandoff(deps, runId, "dispatcher", "investigator", current.id, current.attempts, {
    rule: current.rule,
    file: current.file,
    messages: current.messages,
    ...(report !== undefined
      ? { reportLabel: reportLabelFor(report), reportProject: report.project }
      : {})
  });
  while (true) {
    const attempt = current.attempts;
    const findings = attempt > 1 ? findingsForAttempt(deps.ledger, current.id, attempt) : [];
    const ctx: StepContext = {
      deps,
      runId,
      item: current,
      attempt,
      findings,
      options,
      now: () => nowOf(deps)(),
      nightEnd,
      nightNow,
      lessons
    };
    let runResult: AgentWorkflowRunOutput;
    try {
      runResult = await runItemWorkflow(ctx);
    } catch (error) {
      return markNeedsYou(deps, runId, current, `workflow failed: ${errorMessage(error)}`);
    }
    if (runResult.status === "waiting") return { status: "stopped" };
    if (runResult.status === "failed") {
      return markNeedsYou(
        deps,
        runId,
        current,
        `workflow failed: ${runResult.statusReason ?? "unknown error"}`
      );
    }
    const last = lastStepResult(runResult);
    if (last === null) {
      return markNeedsYou(deps, runId, current, "workflow produced no step result");
    }
    const outcome = await handleStepOutcome(
      deps,
      runId,
      current,
      last.step,
      last.content,
      lessons
    );
    if (outcome.kind === "done") return outcome.outcome;
    if (outcome.kind === "service") {
      rmSync(checkpointFileFor(deps.config, runId, current.id, attempt), { force: true });
      const waitMs =
        outcome.creditProblem === true
          ? CREDIT_WAIT_MS
          : serviceWaitDelayMs(deps.ledger, current.id, attempt, outcome.step);
      const waitData: Record<string, unknown> = {
        service: outcome.service,
        reason: shortReason(outcome.reason),
        waitMs
      };
      if (outcome.creditProblem === true) waitData.creditProblem = true;
      if (outcome.missingCheck === true) waitData.missingCheck = true;
      if (outcome.clearOutage !== undefined) waitData.clearOutage = outcome.clearOutage;
      if (outcome.workedSeconds !== undefined) waitData.workedSeconds = outcome.workedSeconds;
      if (outcome.usage !== undefined) waitData.usage = outcome.usage;
      const role = roleForStep(outcome.step);
      if (role !== undefined) {
        const currentProvider = currentProviderFor(deps, role);
        if (currentProvider !== "main") waitData.backup = currentProvider;
      }
      deps.ledger.append({
        ts: nowOf(deps)().toISOString(),
        runId,
        itemId: current.id,
        attempt,
        agent: STEP_AGENTS[outcome.step],
        kind: "service.waiting",
        step: outcome.step,
        data: waitData
      });
      await sleepWithStop(waitMs, deps, nightEnd, options, nightNow);
      if (stopFileExists(deps.config)) {
        return { status: "stopped", stopReason: "STOP file found" };
      }
      if (nightNow() >= nightEnd) {
        return { status: "stopped", stopReason: "night ended" };
      }
      continue;
    }
    current = outcome.item;
  }
}

interface LoopResult {
  stopped: boolean;
  stopReason?: string;
  maxItemsReached: boolean;
}

async function runLoop(
  deps: CrewDeps,
  runId: string,
  options: CrewOptions,
  nightEnd: number,
  nightNow: () => number,
  lessons: LessonsPort
): Promise<LoopResult> {
  let stopped = false;
  let stopReason: string | undefined;
  let maxItemsReached = false;
  while (true) {
    if (stopFileExists(deps.config)) {
      stopped = true;
      stopReason = "STOP file found";
      break;
    }
    if (nightNow() >= nightEnd) break;
    const processed = countTerminalItems(deps.ledger);
    if (options.maxItems !== undefined && processed >= options.maxItems) {
      stopped = true;
      maxItemsReached = true;
      break;
    }
    const item = claimNext(deps.queue, deps.config.proof?.rules ?? []);
    if (item === null) {
      await scanBaseAfterMergeIfNeeded(deps, runId, options);
      const added = await refreshQueueFromSonar(deps, runId);
      if (added > 0) continue;
      if (options.whenEmpty === "finish") {
        stopped = true;
        stopReason = "queue empty";
        break;
      }
      const remaining = nightEnd - nightNow();
      if (remaining <= 0) break;
      const waitMs = Math.min(options.sonarPollMs ?? 60_000, remaining);
      await sleepWithStop(waitMs, deps, nightEnd, options, nightNow);
      continue;
    }
    const outcome = await processItem(deps, runId, item, options, lessons, nightEnd, nightNow);
    if (outcome.status === "stopped") {
      if (outcome.stopReason !== "night ended") {
        stopped = true;
        stopReason = outcome.stopReason ?? "STOP file found";
      }
      break;
    }
  }
  return { stopped, stopReason, maxItemsReached };
}

function isInterrupted(events: LedgerEvent[]): boolean {
  const hasStarted = events.some((event) => event.kind === "crew.started");
  const lastCrew = [...events]
    .reverse()
    .find(
      (event) =>
        event.kind === "crew.started" ||
        event.kind === "crew.resumed" ||
        event.kind === "crew.start-failed" ||
        event.kind === "crew.stopped"
    );
  return hasStarted && lastCrew !== undefined && lastCrew.kind !== "crew.stopped";
}

async function logCrewStart(
  deps: CrewDeps,
  runId: string,
  team: AgentWorkflow,
  shouldResume: boolean,
  now: () => Date
): Promise<void> {
  const hasStarted = deps.ledger.read().some((event) => event.kind === "crew.started");
  if (shouldResume) {
    deps.ledger.append({
      ts: now().toISOString(),
      runId,
      agent: "dispatcher",
      kind: "crew.resumed"
    });
    if (hasStarted) return;
  }
  const counts = await readSonarCounts(deps);
  const data: Record<string, unknown> = {
    team: team.id,
    sonarSources: deps.config.sonar.sources ?? "src"
  };
  if (deps.config.proof !== undefined) data.repo = deps.config.target.repo;
  if (deps.credits !== undefined) data.credits = deps.credits;
  if (counts.allowed !== undefined) {
    data.sonarBefore = counts.allowed;
    data.sonarIssues = counts.allowed;
  }
  if (counts.all !== undefined) data.sonarBeforeAll = counts.all;
  deps.ledger.append({
    ts: now().toISOString(),
    runId,
    agent: "dispatcher",
    kind: "crew.started",
    data
  });
}

async function logCrewError(
  deps: CrewDeps,
  runId: string,
  error: unknown,
  now: () => Date
): Promise<void> {
  const message = errorMessage(error);
  const counts = await readSonarCounts(deps);
  const data: Record<string, unknown> = { error: shortReason(message) };
  if (counts.allowed !== undefined) {
    data.sonarAfter = counts.allowed;
    data.sonarIssues = counts.allowed;
  }
  if (counts.all !== undefined) data.sonarAfterAll = counts.all;
  deps.ledger.append({
    ts: now().toISOString(),
    runId,
    agent: "dispatcher",
    kind: "crew.stopped",
    data
  });
}

async function finishRun(
  deps: CrewDeps,
  runId: string,
  options: CrewOptions,
  loop: LoopResult,
  now: () => Date
): Promise<CrewResult> {
  await scanBaseAfterMergeIfNeeded(deps, runId, options);
  const counts = await readSonarCounts(deps);
  const closedByMergedFixes = await countClosedByMergedFixes(deps);
  const data: Record<string, unknown> = {};
  if (counts.allowed !== undefined) {
    data.sonarAfter = counts.allowed;
    data.sonarIssues = counts.allowed;
  }
  if (counts.all !== undefined) data.sonarAfterAll = counts.all;
  if (closedByMergedFixes !== undefined) data.sonarClosedByMergedFixes = closedByMergedFixes;
  if (loop.stopReason !== undefined) data.reason = loop.stopReason;
  if (loop.maxItemsReached) data.maxItems = options.maxItems;
  deps.ledger.append({
    ts: now().toISOString(),
    runId,
    agent: "dispatcher",
    kind: "crew.stopped",
    data
  });
  const merged = mergedIds(deps.ledger);
  const needsYou = needsYouIds(deps.ledger);
  logHandoff(deps, runId, "dispatcher", "night-editor", undefined, undefined, {
    merged: merged.length,
    needsYou: needsYou.length
  });
  writeReportIfPossible(deps.config, runId);
  const result: CrewResult = { runId, merged, needsYou, stopped: loop.stopped };
  if (loop.stopReason !== undefined) result.stopReason = loop.stopReason;
  return result;
}

function logStartFailed(deps: CrewDeps, runId: string, error: unknown, now: () => Date): void {
  deps.ledger.append({
    ts: now().toISOString(),
    runId,
    agent: "dispatcher",
    kind: "crew.start-failed",
    data: { error: shortReason(errorMessage(error)) }
  });
}

async function prepareTargetWithRetry(
  deps: CrewDeps,
  runId: string,
  options: CrewOptions,
  nightEnd: number,
  nightNow: () => number,
  now: () => Date
): Promise<void> {
  let waitMs = SERVICE_BACKOFF_BASE_MS;
  while (true) {
    try {
      await prepareTarget(deps);
      const outage = openOutage(deps.ledger.read());
      if (outage !== null) {
        deps.ledger.append({
          ts: now().toISOString(),
          runId,
          agent: "dispatcher",
          kind: "service.recovered",
          data: { service: outage.service, waits: outage.waits, waitedMs: outage.waitedMs }
        });
      }
      return;
    } catch (error) {
      const problem = classifyServiceError(error, "github");
      if (problem === null) {
        logStartFailed(deps, runId, error, now);
        throw error;
      }
      if (stopFileExists(deps.config) || nightNow() >= nightEnd) {
        logStartFailed(deps, runId, error, now);
        throw error;
      }
      deps.ledger.append({
        ts: now().toISOString(),
        runId,
        agent: "dispatcher",
        kind: "service.waiting",
        data: { service: problem.service, reason: shortReason(problem.reason), waitMs }
      });
      await sleepWithStop(waitMs, deps, nightEnd, options, nightNow);
      if (stopFileExists(deps.config) || nightNow() >= nightEnd) {
        logStartFailed(deps, runId, error, now);
        throw error;
      }
      waitMs = Math.min(waitMs * 2, SERVICE_BACKOFF_MAX_MS);
    }
  }
}

async function runNight(
  deps: CrewDeps,
  runId: string,
  options: CrewOptions,
  team: AgentWorkflow,
  resume: boolean
): Promise<CrewResult> {
  const now = nowOf(deps);
  ensureNightTag(stateDirFor(deps.config), now());
  const shouldResume = resume || isInterrupted(deps.ledger.read());
  const startedAt = shouldResume ? nightStart(deps.ledger, now()) : now();
  const nightEnd =
    options.nightEnd !== undefined
      ? options.nightEnd.getTime()
      : startedAt.getTime() + deps.config.limits.nightHours * 3_600_000;
  const realStart = Date.now();
  const injectedStart = now().getTime();
  const nightNow = (): number =>
    Math.max(now().getTime(), injectedStart + (Date.now() - realStart));
  await prepareTargetWithRetry(deps, runId, options, nightEnd, nightNow, now);
  await scanBaseAtStartIfNeeded(deps, runId, options);
  await logCrewStart(deps, runId, team, shouldResume, now);
  checkCreditAlert(deps, runId);
  for (const item of deps.queue.list()) {
    if (item.status === "queued" || item.status === "active") {
      await reconcileTerminalItem(deps, item);
    }
  }
  await refreshQueueFromSonar(deps, runId);
  const lessons = lessonsFor(deps, runId);
  await reconcileLessons(deps, runId, lessons);
  const triageController = new AbortController();
  if (deps.config.triage !== undefined && deps.triage !== undefined) {
    const triagePort = triagePortWithFallback(deps, runId, options, now);
    void runTriage({
      config: deps.config,
      ledger: deps.ledger,
      port: triagePort,
      runId,
      now,
      signal: triageController.signal
    }).catch((error) => {
      if (triageController.signal.aborted) return;
      deps.ledger.append({
        ts: now().toISOString(),
        runId,
        agent: "triage",
        kind: "triage.note",
        data: {
          repo: deps.config.triage?.repo ?? "",
          reason: shortReason(errorMessage(error))
        }
      });
    });
  }
  let loop: LoopResult;
  try {
    loop = await runLoop(deps, runId, options, nightEnd, nightNow, lessons);
  } catch (error) {
    triageController.abort();
    await logCrewError(deps, runId, error, now);
    throw error;
  }
  triageController.abort();
  return finishRun(deps, runId, options, loop, now);
}

function splitCommandChain(command: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] ?? "";
    if (quote !== null) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === "&" && command[index + 1] === "&") {
      parts.push(current.trim());
      current = "";
      index += 1;
      continue;
    }
    current += char;
  }
  parts.push(current.trim());
  return parts.filter((part) => part !== "");
}

function chainWorkspace(workspace: WorkspacePort): WorkspacePort {
  return {
    prepare: (item) => workspace.prepare(item),
    diff: (item) => workspace.diff(item),
    async run(item, command, timeoutMs, env): Promise<CommandResult> {
      const parts = splitCommandChain(command);
      if (parts.length <= 1) return workspace.run(item, command, timeoutMs, env);
      let last: CommandResult = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      for (const part of parts) {
        last = await workspace.run(item, part, timeoutMs, env);
        if (last.exitCode !== 0 || last.timedOut) return last;
      }
      return last;
    },
    commit: (item, message) => workspace.commit(item, message),
    push: (item) => workspace.push(item),
    cleanup: (item) => workspace.cleanup(item),
    prepareProof: (item) => workspace.prepareProof(item),
    copyProofFile: (item, relativePath) => workspace.copyProofFile(item, relativePath),
    runProof: (item, command, timeoutMs) => workspace.runProof(item, command, timeoutMs),
    cleanupProof: (item) => workspace.cleanupProof(item),
    proofFileExists: (item, relativePath) => workspace.proofFileExists(item, relativePath)
  };
}

/** Create the night-shift crew backed by the given ports. */
export function createCrew(deps: CrewDeps, options: CrewOptions = {}): Crew {
  const team = crewTeam();
  const chained: CrewDeps = { ...deps, workspace: chainWorkspace(deps.workspace) };
  return {
    run: (runId) => runNight(chained, runId, options, team, false),
    resume: (runId) => runNight(chained, runId, options, team, true)
  };
}
