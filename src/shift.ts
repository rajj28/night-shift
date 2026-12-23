import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { reapOrphans, recordChildrenIn, runTracked } from "./children.ts";
import { createValidators, loadConfig, readSecret } from "./config.ts";
import { createCrew, type CrewOptions } from "./crew.ts";
import { createFallbackPort } from "./fallback.ts";
import { createForge } from "./forge.ts";
import { stripTrailingSlashes, type FetchLike } from "./http.ts";
import { createOmegaInvestigator } from "./investigator.ts";
import { createOmegaReviewer } from "./reviewer.ts";
import { openLedger } from "./ledger.ts";
import { acquireStateLock, type StateLock } from "./lock.ts";
import { openQueue } from "./queue.ts";
import { readJsonLines, writeShiftReport } from "./report.ts";
import { createScan } from "./scan.ts";
import { createSonar } from "./sonar.ts";
import { appendLine, readJson, writeJsonAtomic } from "./store.ts";
import { createTirionCoder } from "./coder.ts";
import { createTriage } from "./triage.ts";
import { createWorkspace } from "./worktree.ts";
import type {
  CoderPort,
  Config,
  CreditsConfig,
  CrewDeps,
  CrewResult,
  FallbackConfig,
  FallbackPort,
  ForgePort,
  InvestigatorPort,
  LedgerEvent,
  ReviewerPort,
  ScanPort,
  SonarPort,
  TriagePort,
  WorkspacePort
} from "./types.ts";

export const DEFAULT_SHIFT_CONFIG = "shift.json";

export interface ShiftConfig {
  nightHours: number;
  targets: string[];
  credits?: CreditsConfig;
}

export interface ShiftTargetConfig {
  configPath: string;
  config: Config;
}

export interface LoadedShiftConfig {
  config: ShiftConfig;
  shiftConfigPath: string;
  targets: ShiftTargetConfig[];
}

export interface CrewDepsPorts {
  sonar?: SonarPort;
  forge?: ForgePort;
  workspace?: WorkspacePort;
  coder?: CoderPort;
  investigator?: InvestigatorPort;
  reviewer?: ReviewerPort;
  scan?: ScanPort;
  fallback?: FallbackPort;
  triage?: TriagePort;
}

export type ShiftPorts = CrewDepsPorts;

export interface CrewDepsExtras {
  now?: () => Date;
  credits?: CreditsConfig;
  creditLedgers?: () => LedgerEvent[][];
}

export type ShiftPortsFactory = (config: Config, configPath: string) => ShiftPorts;

export interface ShiftOptions {
  shiftConfigPath?: string;
  shiftId?: string;
  now?: () => Date;
  ports?: ShiftPorts | ShiftPortsFactory;
  crewOptions?: CrewOptions;
}

export interface ShiftTargetResult {
  repo: string;
  runId: string;
  status: "finished" | "failed" | "skipped";
  merged: string[];
  needsYou: string[];
  stopped: boolean;
  stopReason?: string;
  error?: string;
}

export interface ShiftResult {
  shiftId: string;
  targets: ShiftTargetResult[];
  finished: boolean;
  stopped: boolean;
  nightEnd: string;
}

export type ShiftEventKind =
  | "shift.started"
  | "target.started"
  | "target.finished"
  | "target.failed"
  | "target.retry.started"
  | "target.retry.finished"
  | "shift.resumed"
  | "shift.finished";

export interface ShiftEvent {
  ts: string;
  kind: ShiftEventKind;
  shiftId: string;
  target?: string;
  runId?: string;
  data?: Record<string, unknown>;
}

export interface ShiftTargetStatus {
  repo: string;
  runId: string;
  status: "pending" | "running" | "finished" | "failed";
  merged: string[];
  needsYou: string[];
  stopped: boolean;
  stopFile: boolean;
  queued: number;
  active: number;
  lastEvent?: LedgerEvent;
}

export interface ShiftStatus {
  shiftId: string | null;
  finished: boolean;
  targets: ShiftTargetStatus[];
}

export interface ShiftStatusOptions {
  shiftConfigPath?: string;
  shiftId?: string;
}

export interface ShiftStopOptions {
  shiftConfigPath?: string;
  now?: () => Date;
}

export interface ShiftReportOptions {
  shiftConfigPath?: string;
  shiftId?: string;
}

export type ShiftState = "new" | "unfinished" | "finished";

export interface OpenShiftOptions {
  shiftConfigPath?: string;
  shiftId?: string;
  continueOnly?: boolean;
  now?: () => Date;
}

export interface OpenShiftResult {
  shiftId: string;
  shiftDir: string;
  stateDirs: string[];
  state: ShiftState;
}

export interface CheckResult {
  target: string;
  check: string;
  ok: boolean;
  detail: string;
}

export interface CheckSummary {
  results: CheckResult[];
  ok: boolean;
}

export interface CheckOptions {
  shiftConfigPath?: string;
  fetch?: FetchLike;
  githubToken?: string;
  sonarToken?: string;
  nodeVersion?: string;
  tirionBin?: string;
  tirionArgs?: string[];
  fallbackPort?: (config: Config) => FallbackPort;
}

const RETRY_MIN_REMAINING_MS = 20 * 60 * 1000;

const TOKEN_PATTERNS: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\b(?:token|secret|password|passwd|api[_-]?key)\s*[:=]\s*\S+/gi,
  /\bhttps?:\/\/[^/\s:@]+:[^/\s@]+@/gi,
  /\b[A-Fa-f0-9]{32,}\b/g,
  /\b[A-Za-z0-9+/=_-]{40,}\b/g
];

const validators = createValidators("Invalid shift config: ");
const fail: (message: string) => never = (message) => validators.fail(message);
const isRecord: (value: unknown) => value is Record<string, unknown> = (value) =>
  validators.isRecord(value);
const requireRecord: (value: unknown, path: string) => Record<string, unknown> = (value, path) =>
  validators.requireRecord(value, path);
const requireString: (value: unknown, path: string) => string = (value, path) =>
  validators.requireString(value, path);
const requireNumber: (value: unknown, path: string, min?: number) => number = (value, path, min) =>
  validators.requireNumber(value, path, min);
const requireStringArray: (value: unknown, path: string) => string[] = (value, path) =>
  validators.requireStringArray(value, path);

function parseCredits(value: unknown): CreditsConfig {
  const raw = requireRecord(value, "credits");
  const balance = requireNumber(raw.balance, "credits.balance", 0);
  const readAt = requireString(raw.readAt, "credits.readAt");
  if (!Number.isFinite(Date.parse(readAt))) fail("credits.readAt must be an ISO time");
  const alertAt = requireNumber(raw.alertAt, "credits.alertAt", 0);
  if (raw.currency !== "INR") fail('credits.currency must be "INR"');
  return { balance, readAt, alertAt, currency: "INR" };
}

/** Load and validate shift.json, including every target config and duplicate checks. */
export function loadShiftConfig(path: string): LoadedShiftConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read shift config ${path}: ${errorMessage(error)}`);
  }
  const raw = requireRecord(parsed, "shift config");
  const nightHours = requireNumber(raw.nightHours, "nightHours", 0);
  const targetPaths = requireStringArray(raw.targets, "targets");
  const credits = raw.credits === undefined ? undefined : parseCredits(raw.credits);
  if (targetPaths.length === 0) fail("targets must contain at least one target");
  const baseDir = dirname(resolve(path));
  const targets: ShiftTargetConfig[] = [];
  const repos = new Map<string, string>();
  const targetDirs = new Map<string, string>();
  const stateDirs = new Map<string, string>();
  for (const targetPath of targetPaths) {
    const configPath = resolve(baseDir, targetPath);
    const config = loadConfig(configPath);
    const repoKey = `${config.target.owner}/${config.target.repo}`.toLowerCase();
    const targetDirKey = resolve(process.cwd(), config.paths.targetDir);
    const stateDirKey = resolve(process.cwd(), config.paths.stateDir);
    if (repos.has(repoKey)) fail(`duplicate target owner/repo ${config.target.owner}/${config.target.repo}`);
    if (targetDirs.has(targetDirKey)) fail(`duplicate targetDir ${config.paths.targetDir}`);
    if (stateDirs.has(stateDirKey)) fail(`duplicate stateDir ${config.paths.stateDir}`);
    repos.set(repoKey, configPath);
    targetDirs.set(targetDirKey, configPath);
    stateDirs.set(stateDirKey, configPath);
    targets.push({ configPath, config });
  }
  return {
    config: { nightHours, targets: targetPaths, ...(credits !== undefined ? { credits } : {}) },
    shiftConfigPath: resolve(path),
    targets
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatTimestamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

/** Read runs/<shiftId>/shift.jsonl, ignoring a partial final line after a crash. */
export function readShiftEvents(shiftDir: string): ShiftEvent[] {
  return readJsonLines<ShiftEvent>(join(shiftDir, "shift.jsonl"));
}

function appendShiftEvent(shiftDir: string, event: ShiftEvent): void {
  appendLine(join(shiftDir, "shift.jsonl"), JSON.stringify(event));
}

function firstRunsDir(loaded: LoadedShiftConfig): string {
  const first = loaded.targets[0];
  if (first === undefined) throw new Error("Shift has no targets");
  return resolve(process.cwd(), first.config.paths.runsDir);
}

function shiftDirFor(loaded: LoadedShiftConfig, shiftId: string): string {
  return join(firstRunsDir(loaded), shiftId);
}

function currentShiftPath(loaded: LoadedShiftConfig): string {
  return join(firstRunsDir(loaded), "current-shift.json");
}

function readCurrentShiftId(loaded: LoadedShiftConfig): string | null {
  const raw = readJson<{ shiftId?: unknown }>(currentShiftPath(loaded));
  if (raw === null || typeof raw.shiftId !== "string" || raw.shiftId.trim() === "") return null;
  return raw.shiftId;
}

function writeCurrentShift(loaded: LoadedShiftConfig, shiftId: string, now: Date): void {
  writeJsonAtomic(currentShiftPath(loaded), { shiftId, startedAt: now.toISOString() });
}

function shiftIsFinished(shiftDir: string): boolean {
  return readShiftEvents(shiftDir).some((event) => event.kind === "shift.finished");
}

function shiftState(shiftDir: string): ShiftState {
  const events = readShiftEvents(shiftDir);
  if (events.some((event) => event.kind === "shift.finished")) return "finished";
  if (events.length > 0) return "unfinished";
  return "new";
}

/** Open the current or named shift without running it, creating a new id when needed. */
export function openShift(options: OpenShiftOptions = {}): OpenShiftResult | null {
  const loaded = loadShiftConfig(options.shiftConfigPath ?? DEFAULT_SHIFT_CONFIG);
  const now = options.now ?? (() => new Date());
  const stateDirs = loaded.targets.map((target) =>
    resolve(process.cwd(), target.config.paths.stateDir)
  );
  const explicit = options.shiftId !== undefined && options.shiftId.trim() !== "";
  const continueOnly = options.continueOnly === true;
  let shiftId: string;
  if (explicit) {
    shiftId = options.shiftId as string;
    const state = shiftState(shiftDirFor(loaded, shiftId));
    if (continueOnly && state === "new") return null;
    if (state === "new") writeCurrentShift(loaded, shiftId, now());
  } else {
    const current = readCurrentShiftId(loaded);
    if (current !== null && !shiftIsFinished(shiftDirFor(loaded, current))) {
      shiftId = current;
    } else if (continueOnly) {
      if (current === null) return null;
      shiftId = current;
    } else {
      shiftId = newShiftId(loaded, now());
      writeCurrentShift(loaded, shiftId, now());
    }
  }
  const shiftDir = shiftDirFor(loaded, shiftId);
  return { shiftId, shiftDir, stateDirs, state: shiftState(shiftDir) };
}

/** Add finishedAt and reason to current-shift.json for a finished shift. */
export function markShiftFinished(
  shiftDir: string,
  shiftId: string,
  reason: string | undefined,
  now: () => Date = () => new Date()
): void {
  const path = join(dirname(shiftDir), "current-shift.json");
  const existing = readJson<Record<string, unknown>>(path);
  const sameShift = existing !== null && existing.shiftId === shiftId;
  const startedAt =
    sameShift && typeof existing.startedAt === "string"
      ? existing.startedAt
      : now().toISOString();
  const record: Record<string, unknown> = {
    shiftId,
    startedAt,
    finishedAt: now().toISOString()
  };
  if (reason !== undefined) record.reason = reason;
  writeJsonAtomic(path, record);
}

function newShiftId(loaded: LoadedShiftConfig, now: Date): string {
  const base = `shift-${formatTimestamp(now)}`;
  let candidate = base;
  let suffix = 2;
  while (existsSync(shiftDirFor(loaded, candidate))) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function resolveShiftIdForRun(
  loaded: LoadedShiftConfig,
  options: { shiftId?: string },
  now: Date
): string {
  if (options.shiftId !== undefined && options.shiftId.trim() !== "") return options.shiftId;
  const current = readCurrentShiftId(loaded);
  if (current !== null && !shiftIsFinished(shiftDirFor(loaded, current))) return current;
  return newShiftId(loaded, now);
}

function resolveShiftIdForReport(
  loaded: LoadedShiftConfig,
  options: { shiftId?: string }
): string {
  if (options.shiftId !== undefined && options.shiftId.trim() !== "") return options.shiftId;
  const current = readCurrentShiftId(loaded);
  if (current !== null) return current;
  throw new Error("No shift to report: pass --shift-id or start a shift first");
}

/** Return the current shift id for the default or named shift config, or null. */
export function currentShiftId(shiftConfigPath?: string): string | null {
  const loaded = loadShiftConfig(shiftConfigPath ?? DEFAULT_SHIFT_CONFIG);
  return readCurrentShiftId(loaded);
}

function redactText(text: string, secrets: string[], maxLength = 500): string {
  let value = text;
  for (const secret of secrets) {
    if (secret !== "") value = value.split(secret).join("[redacted]");
  }
  for (const pattern of TOKEN_PATTERNS) value = value.replace(pattern, "[redacted]");
  value = value.replace(/\s+/g, " ").trim();
  if (value.length > maxLength) value = value.slice(0, maxLength);
  return value;
}

function secretsFromEnv(loaded?: LoadedShiftConfig): string[] {
  const secrets: string[] = [];
  for (const name of ["GITHUB_TOKEN_FILE", "SONAR_TOKEN_FILE", "SARVAM_KEY_FILE"]) {
    try {
      secrets.push(readSecret(name));
    } catch {
      // A missing secret is reported by the check command, not here.
    }
  }
  for (const target of loaded?.targets ?? []) {
    for (const entry of target.config.fallback ?? []) {
      if (entry.agents?.kind !== "chat") continue;
      const value = process.env[entry.agents.keyEnv];
      if (value !== undefined && value.trim() !== "") secrets.push(value);
    }
  }
  return secrets;
}

function parseOrigin(url: string): { owner: string; repo: string } | null {
  const match = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(url.trim());
  if (match === null) return null;
  const owner = match[1];
  const repo = match[2];
  if (owner === undefined || repo === undefined) return null;
  return { owner, repo };
}

function readLedgerEvents(runDir: string): LedgerEvent[] {
  return readJsonLines<LedgerEvent>(join(runDir, "ledger.jsonl"));
}

function ledgerSummary(runDir: string): { merged: string[]; needsYou: string[] } {
  const merged = new Set<string>();
  const needsYou = new Set<string>();
  for (const event of readLedgerEvents(runDir)) {
    if (event.kind === "item.merged" && event.itemId !== undefined) merged.add(event.itemId);
    if (event.kind === "item.needs-you" && event.itemId !== undefined) needsYou.add(event.itemId);
  }
  return { merged: [...merged], needsYou: [...needsYou] };
}

/** Build the ports and optional agents shared by single-repo runs and shift targets. */
export function buildCrewDeps(
  config: Config,
  ports: CrewDepsPorts,
  extras: CrewDepsExtras = {}
): Omit<CrewDeps, "ledger" | "queue"> {
  const sonar = ports.sonar ?? createSonar(config);
  const forge = ports.forge ?? createForge(config);
  const workspace =
    ports.workspace ??
    createWorkspace(config, { repoDir: resolve(process.cwd(), config.paths.targetDir) });
  const coder = ports.coder ?? createTirionCoder(config);
  const investigator =
    ports.investigator ??
    (config.investigator !== undefined && ports.coder === undefined
      ? createOmegaInvestigator(config)
      : undefined);
  const reviewer =
    ports.reviewer ??
    (config.investigator !== undefined && ports.coder === undefined
      ? createOmegaReviewer(config)
      : undefined);
  const scan = ports.scan ?? createScan(config);
  const triage =
    ports.triage ??
    (config.triage !== undefined && ports.coder === undefined ? createTriage(config) : undefined);
  const deps: Omit<CrewDeps, "ledger" | "queue"> = { config, sonar, forge, workspace, coder, scan };
  if (investigator !== undefined) deps.investigator = investigator;
  if (reviewer !== undefined) deps.reviewer = reviewer;
  if (ports.fallback !== undefined) deps.fallback = ports.fallback;
  if (triage !== undefined) deps.triage = triage;
  if (extras.now !== undefined) deps.now = extras.now;
  if (extras.credits !== undefined) deps.credits = extras.credits;
  if (extras.creditLedgers !== undefined) deps.creditLedgers = extras.creditLedgers;
  return deps;
}

export function buildDepsForTarget(
  config: Config,
  runId: string,
  options: { now?: () => Date },
  ports: ShiftPorts,
  shift?: { loaded: LoadedShiftConfig; shiftId: string }
): CrewDeps {
  const stateDir = resolve(process.cwd(), config.paths.stateDir);
  const runDir = resolve(process.cwd(), config.paths.runsDir, runId);
  const ledger = openLedger(runDir);
  const queue = openQueue(stateDir);
  const extras: CrewDepsExtras = {};
  if (options.now !== undefined) extras.now = options.now;
  if (shift !== undefined) {
    if (shift.loaded.config.credits !== undefined) extras.credits = shift.loaded.config.credits;
    extras.creditLedgers = () =>
      shift.loaded.targets.map((target) => {
        const dir = resolve(
          process.cwd(),
          target.config.paths.runsDir,
          `${shift.shiftId}-${target.config.target.repo}`
        );
        return readLedgerEvents(dir);
      });
  }
  const shared = buildCrewDeps(config, ports, extras);
  return { ...shared, ledger, queue };
}

function portsForTarget(
  options: ShiftOptions,
  config: Config,
  configPath: string
): ShiftPorts {
  if (typeof options.ports === "function") return options.ports(config, configPath);
  return options.ports ?? {};
}

function stopFileInAnyTarget(loaded: LoadedShiftConfig): boolean {
  return loaded.targets.some((target) =>
    existsSync(join(resolve(process.cwd(), target.config.paths.stateDir), "STOP"))
  );
}

function nightEndFromEvents(
  events: ShiftEvent[],
  nightHours: number,
  now: Date
): number {
  const started = events.find((event) => event.kind === "shift.started");
  if (started !== undefined) {
    const data = isRecord(started.data) ? started.data : {};
    if (typeof data.nightEnd === "string") {
      const parsed = Date.parse(data.nightEnd);
      if (Number.isFinite(parsed)) return parsed;
    }
    const startedMs = Date.parse(started.ts);
    if (Number.isFinite(startedMs)) return startedMs + nightHours * 3_600_000;
  }
  return now.getTime() + nightHours * 3_600_000;
}

function targetEntries(loaded: LoadedShiftConfig, shiftId: string): Record<string, unknown>[] {
  return loaded.targets.map((target) => {
    const repo = target.config.target.repo;
    const runId = `${shiftId}-${repo}`;
    return {
      repo,
      runId,
      configPath: target.configPath,
      runDir: resolve(process.cwd(), target.config.paths.runsDir, runId)
    };
  });
}

/** Run every target of the shift in order, resuming an interrupted shift. */
export async function runShift(options: ShiftOptions = {}): Promise<ShiftResult> {
  const loaded = loadShiftConfig(options.shiftConfigPath ?? DEFAULT_SHIFT_CONFIG);
  const locks: StateLock[] = [];
  try {
    for (const target of loaded.targets) {
      locks.push(acquireStateLock(resolve(process.cwd(), target.config.paths.stateDir)));
    }
    for (const target of loaded.targets) {
      const stateDir = resolve(process.cwd(), target.config.paths.stateDir);
      const reaped = await reapOrphans(stateDir);
      if (reaped.killed > 0) {
        console.error(`Reaped ${reaped.killed} orphan process group(s) in ${stateDir}`);
      }
    }
    return await runShiftLocked(loaded, options);
  } finally {
    recordChildrenIn(null);
    for (const lock of locks) lock.release();
  }
}

async function runShiftLocked(
  loaded: LoadedShiftConfig,
  options: ShiftOptions
): Promise<ShiftResult> {
  const now = options.now ?? (() => new Date());
  const shiftId = resolveShiftIdForRun(loaded, options, now());
  const shiftDir = shiftDirFor(loaded, shiftId);
  writeCurrentShift(loaded, shiftId, now());
  const existing = readShiftEvents(shiftDir);
  const isResume = existing.some((event) => event.kind === "shift.started");
  const nightEndMs = nightEndFromEvents(existing, loaded.config.nightHours, now());
  const nightEndIso = new Date(nightEndMs).toISOString();
  if (!isResume) {
    appendShiftEvent(shiftDir, {
      ts: now().toISOString(),
      kind: "shift.started",
      shiftId,
      data: {
        nightEnd: nightEndIso,
        nightHours: loaded.config.nightHours,
        targets: targetEntries(loaded, shiftId),
        ...(loaded.config.credits !== undefined ? { credits: loaded.config.credits } : {})
      }
    });
  } else {
    appendShiftEvent(shiftDir, {
      ts: now().toISOString(),
      kind: "shift.resumed",
      shiftId
    });
  }
  const events = readShiftEvents(shiftDir);
  const terminal = new Set<string>();
  const started = new Set<string>();
  const failedTargets = new Map<string, string>();
  const retryStarted = new Set<string>();
  const retryFinished = new Set<string>();
  for (const event of events) {
    if (event.target === undefined) continue;
    if (event.kind === "target.finished" || event.kind === "target.failed") terminal.add(event.target);
    if (event.kind === "target.started") started.add(event.target);
    if (event.kind === "target.failed") {
      const data = isRecord(event.data) ? event.data : {};
      failedTargets.set(event.target, typeof data.error === "string" ? data.error : "failed");
    }
    if (event.kind === "target.retry.started") retryStarted.add(event.target);
    if (event.kind === "target.retry.finished") retryFinished.add(event.target);
  }
  const results: ShiftTargetResult[] = [];
  const setResult = (result: ShiftTargetResult): void => {
    const index = results.findIndex((entry) => entry.repo === result.repo);
    if (index === -1) results.push(result);
    else results[index] = result;
  };
  const recordFinished = (
    repo: string,
    runId: string,
    result: CrewResult,
    eventKind: "target.finished" | "target.retry.finished",
    includeStatus: boolean
  ): boolean => {
    const data: Record<string, unknown> = {};
    if (includeStatus) data.status = "finished";
    data.merged = result.merged.length;
    data.needsYou = result.needsYou.length;
    data.stopped = result.stopped;
    data.stopReason = result.stopReason ?? null;
    appendShiftEvent(shiftDir, {
      ts: now().toISOString(),
      kind: eventKind,
      shiftId,
      target: repo,
      runId,
      data
    });
    const targetResult: ShiftTargetResult = {
      repo,
      runId,
      status: "finished",
      merged: result.merged,
      needsYou: result.needsYou,
      stopped: result.stopped
    };
    if (result.stopReason !== undefined) targetResult.stopReason = result.stopReason;
    setResult(targetResult);
    return result.stopReason === "STOP file found";
  };
  let stopped = false;
  let finishReason = "all targets finished";
  const secrets = secretsFromEnv(loaded);
  const firstPassRemaining = loaded.targets.filter(
    (target) => !terminal.has(target.config.target.repo)
  );
  const lastFirstPassRepo =
    firstPassRemaining[firstPassRemaining.length - 1]?.config.target.repo;
  const hasPendingRetry = (): boolean => {
    if (nightEndMs - now().getTime() < RETRY_MIN_REMAINING_MS) return false;
    return loaded.targets.some((target) => {
      const repo = target.config.target.repo;
      return failedTargets.has(repo) && !retryFinished.has(repo);
    });
  };
  for (let index = 0; index < loaded.targets.length; index += 1) {
    const target = loaded.targets[index];
    if (target === undefined) continue;
    const config = target.config;
    const repo = config.target.repo;
    const runId = `${shiftId}-${repo}`;
    const runDir = resolve(process.cwd(), config.paths.runsDir, runId);
    if (terminal.has(repo)) {
      const summary = ledgerSummary(runDir);
      const failedError = failedTargets.get(repo);
      const skipped: ShiftTargetResult = {
        repo,
        runId,
        status: failedError === undefined ? "finished" : "failed",
        merged: summary.merged,
        needsYou: summary.needsYou,
        stopped: false
      };
      if (failedError !== undefined) skipped.error = failedError;
      setResult(skipped);
      continue;
    }
    if (stopFileInAnyTarget(loaded)) {
      stopped = true;
      finishReason = "STOP file found";
      break;
    }
    if (now().getTime() >= nightEndMs) {
      finishReason = "night ended";
      break;
    }
    const isLast = repo === lastFirstPassRepo && !hasPendingRetry();
    const resumeTarget = started.has(repo);
    if (!resumeTarget) {
      appendShiftEvent(shiftDir, {
        ts: now().toISOString(),
        kind: "target.started",
        shiftId,
        target: repo,
        runId,
        data: { repo, runId, configPath: target.configPath, runDir }
      });
    }
    const ports = portsForTarget(options, config, target.configPath);
    const deps = buildDepsForTarget(config, runId, options, ports, { loaded, shiftId });
    const crewOptions: CrewOptions = {
      ...options.crewOptions,
      nightEnd: new Date(nightEndMs),
      whenEmpty: isLast ? "wait" : "finish"
    };
    const crew = createCrew(deps, crewOptions);
    recordChildrenIn(resolve(process.cwd(), config.paths.stateDir));
    try {
      const result: CrewResult = resumeTarget ? await crew.resume(runId) : await crew.run(runId);
      if (recordFinished(repo, runId, result, "target.finished", false)) {
        stopped = true;
        finishReason = "STOP file found";
        break;
      }
    } catch (error) {
      const redacted = redactText(errorMessage(error), secrets);
      failedTargets.set(repo, redacted);
      appendShiftEvent(shiftDir, {
        ts: now().toISOString(),
        kind: "target.failed",
        shiftId,
        target: repo,
        runId,
        data: { error: redacted }
      });
      setResult({
        repo,
        runId,
        status: "failed",
        merged: [],
        needsYou: [],
        stopped: false,
        error: redacted
      });
    }
  }
  if (!stopped && finishReason !== "night ended") {
    const retryCandidates = loaded.targets.filter((target) => {
      const repo = target.config.target.repo;
      return failedTargets.has(repo) && !retryFinished.has(repo);
    });
    const lastRetryRepo = retryCandidates[retryCandidates.length - 1]?.config.target.repo;
    for (const target of retryCandidates) {
      const config = target.config;
      const repo = config.target.repo;
      const runId = `${shiftId}-${repo}`;
      const runDir = resolve(process.cwd(), config.paths.runsDir, runId);
      if (stopFileInAnyTarget(loaded)) {
        stopped = true;
        finishReason = "STOP file found";
        break;
      }
      if (now().getTime() >= nightEndMs) {
        finishReason = "night ended";
        break;
      }
      if (nightEndMs - now().getTime() < RETRY_MIN_REMAINING_MS) break;
      const isLast = repo === lastRetryRepo;
      if (!retryStarted.has(repo)) {
        appendShiftEvent(shiftDir, {
          ts: now().toISOString(),
          kind: "target.retry.started",
          shiftId,
          target: repo,
          runId,
          data: { repo, runId }
        });
      }
      const ports = portsForTarget(options, config, target.configPath);
      const deps = buildDepsForTarget(config, runId, options, ports, { loaded, shiftId });
      const crewOptions: CrewOptions = {
        ...options.crewOptions,
        nightEnd: new Date(nightEndMs),
        whenEmpty: isLast ? "wait" : "finish"
      };
      const crew = createCrew(deps, crewOptions);
      recordChildrenIn(resolve(process.cwd(), config.paths.stateDir));
      try {
        const result: CrewResult = await crew.resume(runId);
        if (recordFinished(repo, runId, result, "target.retry.finished", true)) {
          stopped = true;
          finishReason = "STOP file found";
          break;
        }
      } catch (error) {
        const redacted = redactText(errorMessage(error), secrets);
        appendShiftEvent(shiftDir, {
          ts: now().toISOString(),
          kind: "target.retry.finished",
          shiftId,
          target: repo,
          runId,
          data: { status: "failed", error: redacted }
        });
        const summary = ledgerSummary(runDir);
        setResult({
          repo,
          runId,
          status: "failed",
          merged: summary.merged,
          needsYou: summary.needsYou,
          stopped: false,
          error: redacted
        });
      }
    }
  }
  appendShiftEvent(shiftDir, {
    ts: now().toISOString(),
    kind: "shift.finished",
    shiftId,
    data: { reason: finishReason }
  });
  writeShiftReport(shiftDir);
  markShiftFinished(shiftDir, shiftId, finishReason, now);
  return {
    shiftId,
    targets: results,
    finished: true,
    stopped,
    nightEnd: nightEndIso
  };
}

/** Write STOP in every target state directory of the shift. */
export function stopShift(options: ShiftStopOptions = {}): string[] {
  const loaded = loadShiftConfig(options.shiftConfigPath ?? DEFAULT_SHIFT_CONFIG);
  const now = options.now ?? (() => new Date());
  const paths: string[] = [];
  for (const target of loaded.targets) {
    const stateDir = resolve(process.cwd(), target.config.paths.stateDir);
    mkdirSync(stateDir, { recursive: true });
    const path = join(stateDir, "STOP");
    writeFileSync(path, `${now().toISOString()}\n`, "utf8");
    paths.push(path);
  }
  return paths;
}

/** Read the current or named shift and return status for every target. */
export function shiftStatus(options: ShiftStatusOptions = {}): ShiftStatus {
  const loaded = loadShiftConfig(options.shiftConfigPath ?? DEFAULT_SHIFT_CONFIG);
  const shiftId = options.shiftId ?? readCurrentShiftId(loaded);
  if (shiftId === null) {
    return {
      shiftId: null,
      finished: false,
      targets: loaded.targets.map((target) => ({
        repo: target.config.target.repo,
        runId: "",
        status: "pending",
        merged: [],
        needsYou: [],
        stopped: false,
        stopFile: existsSync(join(resolve(process.cwd(), target.config.paths.stateDir), "STOP")),
        queued: 0,
        active: 0
      }))
    };
  }
  const shiftDir = shiftDirFor(loaded, shiftId);
  const events = readShiftEvents(shiftDir);
  const finished = events.some((event) => event.kind === "shift.finished");
  const targets = loaded.targets.map((target) => {
    const repo = target.config.target.repo;
    const runId = `${shiftId}-${repo}`;
    const runDir = resolve(process.cwd(), target.config.paths.runsDir, runId);
    const ledgerEvents = readLedgerEvents(runDir);
    const merged = new Set<string>();
    const needsYou = new Set<string>();
    for (const event of ledgerEvents) {
      if (event.kind === "item.merged" && event.itemId !== undefined) merged.add(event.itemId);
      if (event.kind === "item.needs-you" && event.itemId !== undefined) needsYou.add(event.itemId);
    }
    const lastCrew = [...ledgerEvents]
      .reverse()
      .find(
        (event) =>
          event.kind === "crew.started" ||
          event.kind === "crew.resumed" ||
          event.kind === "crew.start-failed" ||
          event.kind === "crew.stopped"
      );
    const stopped = lastCrew !== undefined && lastCrew.kind === "crew.stopped";
    const lastEvent = ledgerEvents[ledgerEvents.length - 1];
    const targetEvents = events.filter((event) => event.target === repo);
    const retryFinishedEvent = [...targetEvents]
      .reverse()
      .find((event) => event.kind === "target.retry.finished");
    const retryStartedEvent = targetEvents.some((event) => event.kind === "target.retry.started");
    let status: ShiftTargetStatus["status"] = "pending";
    if (retryFinishedEvent !== undefined) {
      const data = isRecord(retryFinishedEvent.data) ? retryFinishedEvent.data : {};
      status = data.status === "failed" ? "failed" : "finished";
    } else if (retryStartedEvent) status = "running";
    else if (targetEvents.some((event) => event.kind === "target.finished")) status = "finished";
    else if (targetEvents.some((event) => event.kind === "target.failed")) status = "failed";
    else if (targetEvents.some((event) => event.kind === "target.started")) status = "running";
    const queue = openQueue(resolve(process.cwd(), target.config.paths.stateDir));
    const items = queue.list();
    const result: ShiftTargetStatus = {
      repo,
      runId,
      status,
      merged: [...merged],
      needsYou: [...needsYou],
      stopped,
      stopFile: existsSync(join(resolve(process.cwd(), target.config.paths.stateDir), "STOP")),
      queued: items.filter((item) => item.status === "queued").length,
      active: items.filter((item) => item.status === "active").length
    };
    if (lastEvent !== undefined) result.lastEvent = lastEvent;
    return result;
  });
  return { shiftId, finished, targets };
}

/** Write MORNING.md and LOG.md for the current or named shift. */
export function reportShift(options: ShiftReportOptions = {}): string {
  const loaded = loadShiftConfig(options.shiftConfigPath ?? DEFAULT_SHIFT_CONFIG);
  const shiftId = resolveShiftIdForReport(loaded, options);
  return writeShiftReport(shiftDirFor(loaded, shiftId));
}

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
}

function parseVersion(value: string): ParsedVersion | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(value.trim());
  if (match === null) return null;
  return {
    major: Number(match[1]),
    minor: match[2] === undefined ? 0 : Number(match[2]),
    patch: match[3] === undefined ? 0 : Number(match[3])
  };
}

function compareVersions(a: ParsedVersion, b: ParsedVersion): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

function hasLineTerminator(value: string): boolean {
  return (
    value.includes("\n") ||
    value.includes("\r") ||
    value.includes("\u2028") ||
    value.includes("\u2029")
  );
}

function splitComparator(trimmed: string): { op: string; raw: string } | null {
  const operators = [">=", "<=", ">", "<", "=", "^", "~", ""];
  for (const op of operators) {
    if (!trimmed.startsWith(op)) continue;
    const raw = trimmed.slice(op.length).trimStart();
    if (raw.length > 0 && !hasLineTerminator(raw)) return { op, raw };
  }
  return null;
}

export function satisfiesComparator(version: ParsedVersion, comparator: string): boolean {
  const trimmed = comparator.trim();
  if (trimmed === "" || trimmed === "*" || trimmed.toLowerCase() === "x") return true;
  const parsed = splitComparator(trimmed);
  if (parsed === null) return false;
  const op = parsed.op;
  const raw = parsed.raw;
  const parts = raw.split(".");
  const hasX = parts.some((part) => part === "x" || part === "X" || part === "*");
  if (hasX || parts.length < 3) {
    const first = parts[0];
    const second = parts[1];
    const major =
      first === undefined || first === "x" || first === "X" || first === "*" ? null : Number(first);
    const minor =
      second === undefined || second === "x" || second === "X" || second === "*"
        ? null
        : Number(second);
    if (major === null || !Number.isFinite(major)) return true;
    if (minor !== null && !Number.isFinite(minor)) return false;
    if (op === ">=") {
      return version.major > major || (version.major === major && (minor === null || version.minor >= minor));
    }
    if (op === ">") {
      return version.major > major || (version.major === major && minor !== null && version.minor > minor);
    }
    if (op === "<") {
      return version.major < major || (version.major === major && minor !== null && version.minor < minor);
    }
    if (op === "<=") {
      return version.major < major || (version.major === major && (minor === null || version.minor <= minor));
    }
    if (op === "^" || op === "~") {
      const lower: ParsedVersion = { major, minor: minor ?? 0, patch: 0 };
      if (compareVersions(version, lower) < 0) return false;
      if (op === "^") return version.major === major;
      return version.major === major && (minor === null || version.minor === minor);
    }
    if (version.major !== major) return false;
    if (minor !== null && version.minor !== minor) return false;
    return true;
  }
  const target = parseVersion(raw);
  if (target === null) return false;
  const cmp = compareVersions(version, target);
  switch (op) {
    case ">=":
      return cmp >= 0;
    case ">":
      return cmp > 0;
    case "<=":
      return cmp <= 0;
    case "<":
      return cmp < 0;
    case "=":
      return cmp === 0;
    case "^": {
      if (cmp < 0) return false;
      if (target.major > 0) return version.major === target.major;
      if (target.minor > 0) return version.major === 0 && version.minor === target.minor;
      return version.major === 0 && version.minor === 0 && version.patch === target.patch;
    }
    case "~":
      return cmp >= 0 && version.major === target.major && version.minor === target.minor;
    default:
      return cmp === 0;
  }
}

const RANGE_OPERATORS = [">=", "<=", ">", "<", "=", "^", "~"];

function splitComparators(alternative: string): string[] {
  const tokens = alternative.trim().split(/\s+/).filter((part) => part !== "");
  const comparators: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === undefined) continue;
    const next = tokens[index + 1];
    if (RANGE_OPERATORS.includes(token) && next !== undefined) {
      comparators.push(token + next);
      index++;
    } else {
      comparators.push(token);
    }
  }
  return comparators;
}

function satisfiesRange(versionText: string, range: string): boolean {
  const version = parseVersion(versionText);
  if (version === null) return false;
  for (const alternative of range.split("||")) {
    const comparators = splitComparators(alternative);
    if (comparators.length === 0) continue;
    if (comparators.every((comparator) => satisfiesComparator(version, comparator))) return true;
  }
  return false;
}

function readSecretOrNull(envName: string): string | null {
  try {
    return readSecret(envName);
  } catch {
    return null;
  }
}

function checkResult(target: string, check: string, ok: boolean, detail: string): CheckResult {
  return { target, check, ok, detail };
}

async function checkClone(
  repo: string,
  targetDir: string,
  config: Config,
  secrets: string[]
): Promise<CheckResult> {
  if (!existsSync(targetDir)) {
    return checkResult(repo, "clone", false, `clone not found at ${targetDir}`);
  }
  if (!existsSync(join(targetDir, ".git"))) {
    return checkResult(repo, "clone", false, `not a git clone at ${targetDir}`);
  }
  const result = await runTracked("git", ["-C", targetDir, "remote", "get-url", "origin"], {
    cwd: targetDir,
    timeoutMs: 30_000
  });
  if (result.exitCode !== 0) {
    return checkResult(
      repo,
      "clone",
      false,
      `cannot read origin: ${redactText(result.stderr.trim() || "git failed", secrets, 200)}`
    );
  }
  const origin = result.stdout.trim();
  const parsed = parseOrigin(origin);
  const expectedOwner = config.target.owner.toLowerCase();
  const expectedRepo = config.target.repo.toLowerCase();
  if (
    parsed === null ||
    parsed.owner.toLowerCase() !== expectedOwner ||
    parsed.repo.toLowerCase() !== expectedRepo
  ) {
    return checkResult(
      repo,
      "clone",
      false,
      `origin ${redactText(origin, secrets, 200)} does not match ${config.target.owner}/${config.target.repo}`
    );
  }
  return checkResult(repo, "clone", true, `origin matches ${config.target.owner}/${config.target.repo}`);
}

async function checkClean(repo: string, targetDir: string, secrets: string[]): Promise<CheckResult> {
  if (!existsSync(targetDir)) {
    return checkResult(repo, "clean", false, "clone not found");
  }
  const result = await runTracked("git", ["-C", targetDir, "status", "--porcelain"], {
    cwd: targetDir,
    timeoutMs: 30_000
  });
  if (result.exitCode !== 0) {
    return checkResult(
      repo,
      "clean",
      false,
      `git status failed: ${redactText(result.stderr.trim() || "git failed", secrets, 200)}`
    );
  }
  const dirty = result.stdout.trim();
  if (dirty !== "") {
    const firstLine = dirty.split("\n")[0] ?? dirty;
    return checkResult(repo, "clean", false, `uncommitted changes: ${redactText(firstLine, secrets, 200)}`);
  }
  return checkResult(repo, "clean", true, "no uncommitted changes");
}

function nodeRequirements(pkg: Record<string, unknown>): { label: string; range: string }[] {
  const requirements: { label: string; range: string }[] = [];
  const engines = isRecord(pkg.engines) ? pkg.engines : {};
  if (typeof engines.node === "string" && engines.node.trim() !== "") {
    requirements.push({ label: "engines.node", range: engines.node.trim() });
  }
  const devEngines = pkg.devEngines;
  const runtimeEntries: unknown[] = [];
  if (isRecord(devEngines)) {
    if (Array.isArray(devEngines.runtime)) runtimeEntries.push(...devEngines.runtime);
    else if (devEngines.runtime !== undefined) runtimeEntries.push(devEngines.runtime);
  } else if (Array.isArray(devEngines)) {
    runtimeEntries.push(...devEngines);
  }
  for (const entry of runtimeEntries) {
    if (!isRecord(entry)) continue;
    if (entry.name !== undefined && entry.name !== "node") continue;
    if (typeof entry.version === "string" && entry.version.trim() !== "") {
      requirements.push({ label: "devEngines.runtime", range: entry.version.trim() });
    }
  }
  return requirements;
}

function checkNode(repo: string, targetDir: string, nodeVersion: string): CheckResult {
  const packagePath = join(targetDir, "package.json");
  if (!existsSync(packagePath)) {
    return checkResult(repo, "node", false, "package.json not found");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(packagePath, "utf8"));
  } catch {
    return checkResult(repo, "node", false, "package.json is not valid JSON");
  }
  if (!isRecord(parsed)) return checkResult(repo, "node", false, "package.json is not an object");
  const requirements = nodeRequirements(parsed);
  if (requirements.length === 0) {
    return checkResult(repo, "node", true, `node ${nodeVersion}; no engines or devEngines requirement`);
  }
  for (const requirement of requirements) {
    if (!satisfiesRange(nodeVersion, requirement.range)) {
      return checkResult(
        repo,
        "node",
        false,
        `node ${nodeVersion} does not satisfy ${requirement.label} ${requirement.range}`
      );
    }
  }
  const labels = requirements.map((requirement) => `${requirement.label} ${requirement.range}`).join(", ");
  return checkResult(repo, "node", true, `node ${nodeVersion} satisfies ${labels}`);
}

function checkNodeModules(repo: string, targetDir: string): CheckResult {
  if (!existsSync(join(targetDir, "node_modules"))) {
    return checkResult(repo, "node_modules", false, "node_modules not found");
  }
  return checkResult(repo, "node_modules", true, "node_modules present");
}

async function fetchJson(
  fetchFn: FetchLike,
  url: string,
  token: string,
  accept: string
): Promise<{ ok: boolean; status: number; body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetchFn(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: accept },
      signal: controller.signal
    });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { ok: response.ok, status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

async function checkGithubPush(
  repo: string,
  config: Config,
  token: string | null,
  fetchFn: FetchLike,
  secrets: string[]
): Promise<CheckResult> {
  if (token === null) return checkResult(repo, "github", false, "missing GitHub token");
  const baseUrl = stripTrailingSlashes(config.github.apiUrl);
  const url = `${baseUrl}/repos/${encodeURIComponent(config.target.owner)}/${encodeURIComponent(config.target.repo)}`;
  try {
    const response = await fetchJson(fetchFn, url, token, "application/vnd.github+json");
    if (!response.ok) {
      return checkResult(repo, "github", false, `GitHub API HTTP ${response.status}`);
    }
    const data = isRecord(response.body) ? response.body : {};
    const permissions = isRecord(data.permissions) ? data.permissions : {};
    if (permissions.push === true || permissions.admin === true || permissions.maintain === true) {
      return checkResult(repo, "github", true, `token can push to ${config.target.owner}/${config.target.repo}`);
    }
    return checkResult(repo, "github", false, `token cannot push to ${config.target.owner}/${config.target.repo}`);
  } catch (error) {
    return checkResult(repo, "github", false, `GitHub check failed: ${redactText(errorMessage(error), secrets, 200)}`);
  }
}

async function checkSonarProject(
  repo: string,
  config: Config,
  token: string | null,
  fetchFn: FetchLike,
  secrets: string[]
): Promise<CheckResult> {
  if (token === null) return checkResult(repo, "sonar", false, "missing Sonar token");
  const baseUrl = stripTrailingSlashes(config.sonar.hostUrl);
  const validateUrl = `${baseUrl}/api/authentication/validate`;
  const componentUrl = `${baseUrl}/api/components/show?component=${encodeURIComponent(config.sonar.projectKey)}`;
  let stage = "authentication/validate";
  try {
    const validate = await fetchJson(fetchFn, validateUrl, token, "application/json");
    if (!validate.ok) {
      return checkResult(repo, "sonar", false, `SonarQube authentication/validate failed: HTTP ${validate.status}`);
    }
    const validateData = isRecord(validate.body) ? validate.body : {};
    if (validateData.valid !== true) {
      return checkResult(repo, "sonar", false, "SonarQube authentication/validate failed: token is not valid");
    }
    stage = "components/show";
    const component = await fetchJson(fetchFn, componentUrl, token, "application/json");
    if (!component.ok) {
      return checkResult(repo, "sonar", false, `SonarQube components/show failed: HTTP ${component.status}`);
    }
    const componentData = isRecord(component.body) ? component.body : {};
    const found =
      isRecord(componentData.component) && componentData.component.key === config.sonar.projectKey;
    if (!found) {
      return checkResult(
        repo,
        "sonar",
        false,
        `SonarQube components/show failed: project ${config.sonar.projectKey} not found`
      );
    }
    return checkResult(repo, "sonar", true, `token valid and project ${config.sonar.projectKey} exists`);
  } catch (error) {
    return checkResult(
      repo,
      "sonar",
      false,
      `SonarQube ${stage} failed: ${redactText(errorMessage(error), secrets, 200)}`
    );
  }
}

async function checkTirion(
  tirionBin: string | undefined,
  tirionArgs: string[] | undefined,
  secrets: string[]
): Promise<CheckResult> {
  const bin = tirionBin ?? "tirion";
  const args = tirionArgs ?? ["--version"];
  const result = await runTracked(bin, args, { cwd: process.cwd(), timeoutMs: 10_000 });
  if (result.exitCode === 0) return checkResult("all", "tirion", true, `${bin} runs`);
  const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
  return checkResult("all", "tirion", false, `${bin} failed: ${redactText(detail, secrets, 200)}`);
}

function decisionDenies(output: string): boolean {
  return output.split("\n").some((line) => {
    const words = line.trim().split(/\s+/);
    return words.length === 2 && words[0] === "decision" && words[1] === "deny";
  });
}

async function checkBackup(
  repo: string,
  entry: FallbackConfig,
  config: Config,
  options: CheckOptions,
  secrets: string[]
): Promise<CheckResult> {
  const check = `backup-${entry.name}`;
  const port = options.fallbackPort?.(config) ?? createFallbackPort(config);
  let availability;
  try {
    availability = await port.available(entry);
  } catch (error) {
    availability = { available: false, reason: errorMessage(error) };
  }
  if (!availability.available) {
    return checkResult(repo, check, false, `not set: ${redactText(availability.reason ?? "not available", secrets, 200)}`);
  }
  if (port.probeBackup === undefined) return checkResult(repo, check, true, "ok");
  try {
    const probe = await port.probeBackup(entry);
    if (probe.ok) return checkResult(repo, check, true, "ok");
    return checkResult(repo, check, false, `failing: ${redactText(probe.reason ?? "request failed", secrets, 200)}`);
  } catch (error) {
    return checkResult(repo, check, false, `failing: ${redactText(errorMessage(error), secrets, 200)}`);
  }
}

async function checkTirionConfigSet(
  tirionBin: string | undefined,
  configSet: string
): Promise<CheckResult> {
  const bin = tirionBin ?? "tirion";
  const target = join(process.cwd(), "README.md");
  const args = ["--config-set", configSet, "permissions", "check", "read", "--target", target];
  const result = await runTracked(bin, args, { cwd: process.cwd(), timeoutMs: 10_000 });
  const output = `${result.stdout}\n${result.stderr}`;
  if (result.exitCode === 0 && decisionDenies(output)) {
    return checkResult("all", "config-set", true, `config set "${configSet}" denies the crew's folder`);
  }
  const detail =
    result.exitCode === 0
      ? `config set "${configSet}" does not deny the crew's folder`
      : `config set "${configSet}" is missing or does not deny the crew's folder (exit code ${result.exitCode})`;
  return checkResult("all", "config-set", false, detail);
}

/** Preflight every target of the shift and the tirion binary. */
export async function checkShift(options: CheckOptions = {}): Promise<CheckSummary> {
  const loaded = loadShiftConfig(options.shiftConfigPath ?? DEFAULT_SHIFT_CONFIG);
  const fetchFn = options.fetch ?? globalThis.fetch;
  const secrets = secretsFromEnv(loaded);
  if (options.githubToken !== undefined) secrets.push(options.githubToken);
  if (options.sonarToken !== undefined) secrets.push(options.sonarToken);
  const githubToken = options.githubToken ?? readSecretOrNull("GITHUB_TOKEN_FILE");
  const sonarToken = options.sonarToken ?? readSecretOrNull("SONAR_TOKEN_FILE");
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const results: CheckResult[] = [];
  try {
    for (const target of loaded.targets) {
      const config = target.config;
      const repo = config.target.repo;
      const targetDir = resolve(process.cwd(), config.paths.targetDir);
      recordChildrenIn(resolve(process.cwd(), config.paths.stateDir));
      results.push(await checkClone(repo, targetDir, config, secrets));
      results.push(await checkClean(repo, targetDir, secrets));
      results.push(checkNode(repo, targetDir, nodeVersion));
      results.push(checkNodeModules(repo, targetDir));
      results.push(await checkGithubPush(repo, config, githubToken, fetchFn, secrets));
      results.push(await checkSonarProject(repo, config, sonarToken, fetchFn, secrets));
      for (const entry of config.fallback ?? []) {
        results.push(await checkBackup(repo, entry, config, options, secrets));
      }
    }
    recordChildrenIn(null);
    results.push(await checkTirion(options.tirionBin, options.tirionArgs, secrets));
    const configSets = [
      ...new Set(
        loaded.targets.flatMap((target) => {
          const sets: string[] = [];
          if (target.config.tirion.configSet !== undefined) sets.push(target.config.tirion.configSet);
          for (const entry of target.config.fallback ?? []) {
            if (entry.coder !== undefined) sets.push(entry.coder.configSet);
          }
          return sets;
        })
      )
    ];
    for (const configSet of configSets) {
      results.push(await checkTirionConfigSet(options.tirionBin, configSet));
    }
  } finally {
    recordChildrenIn(null);
  }
  return { results, ok: results.every((result) => result.ok) };
}
