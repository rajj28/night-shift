import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { reapOrphans, recordChildrenIn } from "./children.ts";
import { loadConfig } from "./config.ts";
import { createCrew, type CrewOptions } from "./crew.ts";
import { runDesk } from "./desk.ts";
import { createForge } from "./forge.ts";
import { createOmegaInvestigator } from "./investigator.ts";
import { createOmegaReviewer } from "./reviewer.ts";
import { openLedger } from "./ledger.ts";
import { acquireStateLock } from "./lock.ts";
import { openQueue } from "./queue.ts";
import { superviseNight } from "./night.ts";
import { writeMorningReport } from "./report.ts";
import { createScan } from "./scan.ts";
import { createSonar } from "./sonar.ts";
import { readJson, writeJsonAtomic } from "./store.ts";
import { createTirionCoder } from "./coder.ts";
import { createTriage } from "./triage.ts";
import { createWorkspace, runBaselineCheck, type BaselineCommandResult } from "./worktree.ts";
import {
  checkShift,
  currentShiftId,
  DEFAULT_SHIFT_CONFIG,
  loadShiftConfig,
  reportShift,
  runShift,
  shiftStatus,
  stopShift,
  type CheckOptions,
  type CheckSummary,
  type ShiftPorts,
  type ShiftResult,
  type ShiftStatus
} from "./shift.ts";
import type {
  CoderPort,
  Config,
  CrewDeps,
  CrewResult,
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

export interface CliPorts {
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

export interface CliRunOptions {
  configPath?: string;
  runId?: string;
  maxItems?: number;
  now?: () => Date;
  ports?: CliPorts;
  crewOptions?: CrewOptions;
}

export interface CliResumeOptions {
  configPath?: string;
  runId?: string;
  maxItems?: number;
  now?: () => Date;
  ports?: CliPorts;
  crewOptions?: CrewOptions;
}

export interface CliStatusOptions {
  configPath?: string;
  runId?: string;
  shiftConfigPath?: string;
}

export interface CliStopOptions {
  configPath?: string;
  shiftConfigPath?: string;
}

export interface CliReportOptions {
  configPath?: string;
  runId?: string;
  shiftConfigPath?: string;
  shiftId?: string;
}

export interface CliShiftOptions {
  shiftConfigPath?: string;
  shiftId?: string;
  now?: () => Date;
  ports?: ShiftPorts | ((config: Config, configPath: string) => ShiftPorts);
  crewOptions?: CrewOptions;
}

export interface StatusResult {
  runId: string | null;
  stopped: boolean;
  stopFile: boolean;
  merged: string[];
  needsYou: string[];
  queued: number;
  active: number;
  lastEvent?: LedgerEvent;
  shift?: ShiftStatus;
}

interface CurrentRun {
  runId: string;
  startedAt: string;
}

interface ParsedArgs {
  command: string | undefined;
  configPath: string | undefined;
  shiftConfigPath: string | undefined;
  shiftId: string | undefined;
  runId: string | undefined;
  maxItems: number | undefined;
  keysDir: string | undefined;
  integrationsPath: string | undefined;
  dryRun: boolean;
  once: boolean;
  continueOnly: boolean;
  afterExit: number | undefined;
  json: boolean;
  tests: boolean;
  help: boolean;
}

const DEFAULT_CONFIG = "night-shift.config.json";

function configPathOf(options: { configPath?: string }): string {
  return options.configPath ?? process.env.NIGHT_SHIFT_CONFIG ?? DEFAULT_CONFIG;
}

function stateDirOf(config: Config): string {
  return resolve(process.cwd(), config.paths.stateDir);
}

function runsDirOf(config: Config): string {
  return resolve(process.cwd(), config.paths.runsDir);
}

function currentRunPath(config: Config): string {
  return join(stateDirOf(config), "current-run.json");
}

function readCurrentRun(config: Config): CurrentRun | null {
  const raw = readJson<CurrentRun>(currentRunPath(config));
  if (raw === null || typeof raw.runId !== "string" || raw.runId.trim() === "") return null;
  return raw;
}

function writeCurrentRun(config: Config, runId: string, now: Date): void {
  writeJsonAtomic(currentRunPath(config), { runId, startedAt: now.toISOString() });
}

interface RunOptionsFile {
  maxItems?: number;
}

function runOptionsPath(config: Config, runId: string): string {
  return join(runsDirOf(config), runId, "run-options.json");
}

function readRunOptions(config: Config, runId: string): RunOptionsFile {
  try {
    const raw = readJson<unknown>(runOptionsPath(config, runId));
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
    const maxItems = (raw as { maxItems?: unknown }).maxItems;
    if (typeof maxItems === "number" && Number.isInteger(maxItems) && maxItems >= 0) {
      return { maxItems };
    }
    return {};
  } catch {
    return {};
  }
}

function writeRunOptions(config: Config, runId: string, maxItems: number): void {
  writeJsonAtomic(runOptionsPath(config, runId), { maxItems });
}

function formatTimestamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

function newRunId(config: Config, now: Date): string {
  const base = `night-${formatTimestamp(now)}`;
  let candidate = base;
  let suffix = 2;
  while (existsSync(join(runsDirOf(config), candidate))) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function ledgerHasStopped(config: Config, runId: string): boolean {
  const ledgerPath = join(runsDirOf(config), runId, "ledger.jsonl");
  if (!existsSync(ledgerPath)) return false;
  const ledger = openLedger(join(runsDirOf(config), runId));
  const events = ledger.read();
  const last = [...events]
    .reverse()
    .find(
      (event) =>
        event.kind === "crew.started" ||
        event.kind === "crew.resumed" ||
        event.kind === "crew.start-failed" ||
        event.kind === "crew.stopped"
    );
  return last !== undefined && last.kind === "crew.stopped";
}

function resolveRunIdForRun(config: Config, options: CliRunOptions, now: Date): string {
  if (options.runId !== undefined && options.runId.trim() !== "") return options.runId;
  const current = readCurrentRun(config);
  if (current !== null && !ledgerHasStopped(config, current.runId)) return current.runId;
  return newRunId(config, now);
}

function resolveRunIdForResume(config: Config, options: { runId?: string }): string {
  if (options.runId !== undefined && options.runId.trim() !== "") return options.runId;
  const current = readCurrentRun(config);
  if (current !== null) return current.runId;
  throw new Error("No run to resume: pass --run-id or start a run first");
}

function buildDeps(
  config: Config,
  runId: string,
  options: { now?: () => Date; ports?: CliPorts }
): CrewDeps {
  const stateDir = stateDirOf(config);
  const runDir = join(runsDirOf(config), runId);
  const ledger = openLedger(runDir);
  const queue = openQueue(stateDir);
  const sonar = options.ports?.sonar ?? createSonar(config);
  const forge = options.ports?.forge ?? createForge(config);
  const workspace =
    options.ports?.workspace ??
    createWorkspace(config, { repoDir: resolve(process.cwd(), config.paths.targetDir) });
  const coder = options.ports?.coder ?? createTirionCoder(config);
  const investigator =
    options.ports?.investigator ??
    (config.investigator !== undefined && options.ports?.coder === undefined
      ? createOmegaInvestigator(config)
      : undefined);
  const reviewer =
    options.ports?.reviewer ??
    (config.investigator !== undefined && options.ports?.coder === undefined
      ? createOmegaReviewer(config)
      : undefined);
  const scan = options.ports?.scan ?? createScan(config);
  const triage =
    options.ports?.triage ??
    (config.triage !== undefined && options.ports?.coder === undefined ? createTriage(config) : undefined);
  const deps: CrewDeps = { config, ledger, queue, sonar, forge, workspace, coder, scan };
  if (investigator !== undefined) deps.investigator = investigator;
  if (reviewer !== undefined) deps.reviewer = reviewer;
  if (options.ports?.fallback !== undefined) deps.fallback = options.ports.fallback;
  if (triage !== undefined) deps.triage = triage;
  if (options.now !== undefined) deps.now = options.now;
  return deps;
}

/** Start a night, or resume the current run when it was interrupted. */
export async function run(options: CliRunOptions = {}): Promise<CrewResult> {
  const config = loadConfig(configPathOf(options));
  const stateDir = stateDirOf(config);
  const lock = acquireStateLock(stateDir);
  try {
    const reaped = await reapOrphans(stateDir);
    if (reaped.killed > 0) {
      console.error(`Reaped ${reaped.killed} orphan process group(s) in ${stateDir}`);
    }
    recordChildrenIn(stateDir);
    const now = options.now ?? (() => new Date());
    const runId = resolveRunIdForRun(config, options, now());
    const stored = readRunOptions(config, runId);
    const maxItems = options.maxItems ?? stored.maxItems;
    if (options.maxItems !== undefined) writeRunOptions(config, runId, options.maxItems);
    writeCurrentRun(config, runId, now());
    const deps = buildDeps(config, runId, options);
    const crewOptions: CrewOptions = { ...options.crewOptions };
    if (maxItems !== undefined) crewOptions.maxItems = maxItems;
    const crew = createCrew(deps, crewOptions);
    return await crew.run(runId);
  } finally {
    recordChildrenIn(null);
    lock.release();
  }
}

/** Resume an interrupted run from its saved ledger and checkpoints. */
export async function resume(options: CliResumeOptions = {}): Promise<CrewResult> {
  const config = loadConfig(configPathOf(options));
  const stateDir = stateDirOf(config);
  const lock = acquireStateLock(stateDir);
  try {
    const reaped = await reapOrphans(stateDir);
    if (reaped.killed > 0) {
      console.error(`Reaped ${reaped.killed} orphan process group(s) in ${stateDir}`);
    }
    recordChildrenIn(stateDir);
    const runId = resolveRunIdForResume(config, options);
    const stored = readRunOptions(config, runId);
    const maxItems = options.maxItems ?? stored.maxItems;
    if (options.maxItems !== undefined) writeRunOptions(config, runId, options.maxItems);
    const now = options.now ?? (() => new Date());
    writeCurrentRun(config, runId, now());
    const deps = buildDeps(config, runId, options);
    const crewOptions: CrewOptions = { ...options.crewOptions };
    if (maxItems !== undefined) crewOptions.maxItems = maxItems;
    const crew = createCrew(deps, crewOptions);
    return await crew.resume(runId);
  } finally {
    recordChildrenIn(null);
    lock.release();
  }
}

/** Read the current run and queue status without changing anything. */
export async function status(options: CliStatusOptions = {}): Promise<StatusResult> {
  const config = loadConfig(configPathOf(options));
  const current = readCurrentRun(config);
  const runId = options.runId ?? current?.runId ?? null;
  const queue = openQueue(stateDirOf(config));
  const items = queue.list();
  const result: StatusResult = {
    runId,
    stopped: false,
    stopFile: existsSync(join(stateDirOf(config), "STOP")),
    merged: [],
    needsYou: [],
    queued: items.filter((item) => item.status === "queued").length,
    active: items.filter((item) => item.status === "active").length
  };
  if (runId !== null) {
    const ledgerPath = join(runsDirOf(config), runId, "ledger.jsonl");
    const events = existsSync(ledgerPath) ? openLedger(join(runsDirOf(config), runId)).read() : [];
    const merged = new Set<string>();
    const needsYou = new Set<string>();
    for (const event of events) {
      if (event.kind === "item.merged" && event.itemId !== undefined) merged.add(event.itemId);
      if (event.kind === "item.needs-you" && event.itemId !== undefined) needsYou.add(event.itemId);
    }
    result.merged = [...merged];
    result.needsYou = [...needsYou];
    const lastCrew = [...events]
      .reverse()
      .find(
        (event) =>
          event.kind === "crew.started" ||
          event.kind === "crew.resumed" ||
          event.kind === "crew.start-failed" ||
          event.kind === "crew.stopped"
      );
    result.stopped = lastCrew !== undefined && lastCrew.kind === "crew.stopped";
    const lastEvent = events[events.length - 1];
    if (lastEvent !== undefined) result.lastEvent = lastEvent;
  }
  if (
    options.shiftConfigPath !== undefined ||
    (options.configPath === undefined && hasCurrentShift())
  ) {
    result.shift = shiftStatus({ shiftConfigPath: options.shiftConfigPath });
  }
  return result;
}

function hasCurrentShift(): boolean {
  try {
    return currentShiftId() !== null;
  } catch {
    return false;
  }
}

/** Write the STOP file in the state directory, or in every target of a shift. */
export function stop(options: CliStopOptions = {}): string {
  if (options.shiftConfigPath !== undefined) {
    return stopShift({ shiftConfigPath: options.shiftConfigPath }).join("\n");
  }
  const config = loadConfig(configPathOf(options));
  const stateDir = stateDirOf(config);
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, "STOP");
  writeFileSync(path, `${new Date().toISOString()}\n`, "utf8");
  return path;
}

/** Write and return the morning report for the current or named run or shift. */
export function report(options: CliReportOptions = {}): string {
  if (options.shiftConfigPath !== undefined || options.shiftId !== undefined) {
    return reportShift({ shiftConfigPath: options.shiftConfigPath, shiftId: options.shiftId });
  }
  const config = loadConfig(configPathOf(options));
  const runId = resolveRunIdForResume(config, options);
  return writeMorningReport(join(runsDirOf(config), runId));
}

/** Run a shift over every target in shift.json. */
export async function shift(options: CliShiftOptions = {}): Promise<ShiftResult> {
  return runShift({
    shiftConfigPath:
      options.shiftConfigPath ?? process.env.NIGHT_SHIFT_SHIFT_CONFIG ?? DEFAULT_SHIFT_CONFIG,
    shiftId: options.shiftId,
    now: options.now,
    ports: options.ports,
    crewOptions: options.crewOptions
  });
}

export interface CliCheckOptions extends CheckOptions {
  tests?: boolean;
}

function baselineDetail(result: BaselineCommandResult): string {
  const duration = `${result.durationMs}ms`;
  if (result.ok) return duration;
  return `${result.lines.join(" | ")} (${duration})`;
}

async function runBaselineChecks(
  summary: CheckSummary,
  shiftConfigPath: string
): Promise<CheckSummary> {
  const loaded = loadShiftConfig(shiftConfigPath);
  const results = [...summary.results];
  for (const target of loaded.targets) {
    const repo = target.config.target.repo;
    const targetResults = summary.results.filter((result) => result.target === repo);
    if (targetResults.length === 0 || !targetResults.every((result) => result.ok)) continue;
    try {
      const baseline = await runBaselineCheck(target.config, {
        repoDir: resolve(process.cwd(), target.config.paths.targetDir)
      });
      for (const command of baseline.results) {
        results.push({
          target: repo,
          check: `baseline-${command.name}`,
          ok: command.ok,
          detail: baselineDetail(command)
        });
      }
    } catch (error) {
      results.push({
        target: repo,
        check: "baseline",
        ok: false,
        detail: error instanceof Error ? error.message : String(error)
      });
    }
  }
  return { results, ok: results.every((result) => result.ok) };
}

/** Preflight every target of the shift. */
export async function check(options: CliCheckOptions = {}): Promise<CheckSummary> {
  const shiftConfigPath =
    options.shiftConfigPath ?? process.env.NIGHT_SHIFT_SHIFT_CONFIG ?? DEFAULT_SHIFT_CONFIG;
  const { tests, ...checkOptions } = options;
  const summary = await checkShift({ ...checkOptions, shiftConfigPath });
  if (tests !== true) return summary;
  return runBaselineChecks(summary, shiftConfigPath);
}

function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    command: undefined,
    configPath: undefined,
    shiftConfigPath: undefined,
    shiftId: undefined,
    runId: undefined,
    maxItems: undefined,
    keysDir: undefined,
    integrationsPath: undefined,
    dryRun: false,
    once: false,
    continueOnly: false,
    afterExit: undefined,
    json: false,
    tests: false,
    help: false
  };
  const positional: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
      continue;
    }
    if (arg === "--json") {
      parsed.json = true;
      continue;
    }
    if (arg === "--tests") {
      parsed.tests = true;
      continue;
    }
    if (arg === "--dry-run") {
      parsed.dryRun = true;
      continue;
    }
    if (arg === "--once") {
      parsed.once = true;
      continue;
    }
    if (arg === "--continue") {
      parsed.continueOnly = true;
      continue;
    }
    if (
      arg === "--config" ||
      arg === "--run-id" ||
      arg === "--max-items" ||
      arg === "--shift-config" ||
      arg === "--shift-id" ||
      arg === "--keys" ||
      arg === "--integrations" ||
      arg === "--after-exit"
    ) {
      const value = argv[index + 1];
      index += 1;
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      if (arg === "--config") parsed.configPath = value;
      else if (arg === "--run-id") parsed.runId = value;
      else if (arg === "--shift-config") parsed.shiftConfigPath = value;
      else if (arg === "--shift-id") parsed.shiftId = value;
      else if (arg === "--keys") parsed.keysDir = value;
      else if (arg === "--integrations") parsed.integrationsPath = value;
      else if (arg === "--after-exit") parsed.afterExit = parseAfterExit(value);
      else parsed.maxItems = parseMaxItems(value);
      continue;
    }
    if (arg.startsWith("--config=")) {
      parsed.configPath = arg.slice("--config=".length);
      continue;
    }
    if (arg.startsWith("--run-id=")) {
      parsed.runId = arg.slice("--run-id=".length);
      continue;
    }
    if (arg.startsWith("--max-items=")) {
      parsed.maxItems = parseMaxItems(arg.slice("--max-items=".length));
      continue;
    }
    if (arg.startsWith("--shift-config=")) {
      parsed.shiftConfigPath = arg.slice("--shift-config=".length);
      continue;
    }
    if (arg.startsWith("--shift-id=")) {
      parsed.shiftId = arg.slice("--shift-id=".length);
      continue;
    }
    if (arg.startsWith("--keys=")) {
      parsed.keysDir = arg.slice("--keys=".length);
      continue;
    }
    if (arg.startsWith("--integrations=")) {
      parsed.integrationsPath = arg.slice("--integrations=".length);
      continue;
    }
    if (arg.startsWith("--after-exit=")) {
      parsed.afterExit = parseAfterExit(arg.slice("--after-exit=".length));
      continue;
    }
    if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
    positional.push(arg);
  }
  parsed.command = positional[0];
  if (parsed.runId === undefined && positional[1] !== undefined) parsed.runId = positional[1];
  return parsed;
}

function parseMaxItems(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`--max-items must be a non-negative integer, got ${value}`);
  }
  return parsed;
}

function parseAfterExit(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`--after-exit must be a non-negative integer, got ${value}`);
  }
  return parsed;
}

function usage(): string {
  return [
    "Usage: node src/cli.ts <command> [options]",
    "",
    "Commands:",
    "  run [--max-items N] [--run-id ID]   Start a night or resume an interrupted one",
    "  resume [RUN_ID] [--max-items N]     Resume an interrupted run",
    "  shift [--shift-id ID]               Run every target in shift.json in order",
    "  night [--shift-id ID] [--shift-config PATH] [--continue] [--after-exit N]",
    "                                      Supervise a night and restart the crew when it dies",
    "  check [--tests]                     Preflight every target of the shift",
    "  status [RUN_ID]                     Show the current run and queue status",
    "  stop                                Write the STOP file in the state directory",
    "  report [RUN_ID]                     Write the morning report",
    "  desk [NIGHT]                        Follow a night and tell Slack and Jira",
    "",
    "Options:",
    "  --config PATH                       Config file (default night-shift.config.json)",
    "  --shift-config PATH                 Shift file (default shift.json)",
    "  --shift-id ID                       Shift id to run, resume or report",
    "  --max-items N                       Limit items for this run (kept for resume)",
    "  --keys DIR                          Folder with slack.txt and jira.txt key files",
    "  --integrations FILE                 Integrations JSON file",
    "  --dry-run                           Print what would be sent, without sending",
    "  --once                              Run a single pass and exit",
    "  --continue                          Continue only an unfinished night",
    "  --after-exit N                      Exit code of the previous session (started by script)",
    "  --json                              Print JSON where supported",
    "  --tests                             Also run test and lint on the base commit"
  ].join("\n");
}

function printResult(result: CrewResult): void {
  console.log(
    `run ${result.runId}: merged ${result.merged.length}, needs you ${result.needsYou.length}, stopped ${result.stopped}`
  );
}

function printStatus(result: StatusResult): void {
  console.log(`run: ${result.runId ?? "none"}`);
  console.log(`stopped: ${result.stopped}`);
  console.log(`STOP file: ${result.stopFile}`);
  console.log(`merged: ${result.merged.length}`);
  console.log(`needs you: ${result.needsYou.length}`);
  console.log(`queued: ${result.queued}`);
  console.log(`active: ${result.active}`);
  if (result.lastEvent !== undefined) {
    console.log(`last event: ${result.lastEvent.kind} ${result.lastEvent.ts}`);
  }
  if (result.shift !== undefined) {
    console.log(`shift: ${result.shift.shiftId ?? "none"}${result.shift.finished ? " (finished)" : ""}`);
    for (const target of result.shift.targets) {
      console.log(
        `  ${target.repo}: ${target.status} run ${target.runId || "none"} merged ${target.merged.length} needs you ${target.needsYou.length} queued ${target.queued} active ${target.active} stopped ${target.stopped} STOP ${target.stopFile}`
      );
    }
  }
}

function printShiftResult(result: ShiftResult): void {
  console.log(`shift ${result.shiftId}: finished ${result.finished}, stopped ${result.stopped}, night end ${result.nightEnd}`);
  for (const target of result.targets) {
    const detail = target.error === undefined ? "" : ` error: ${target.error}`;
    console.log(
      `  ${target.repo}: ${target.status} merged ${target.merged.length} needs you ${target.needsYou.length}${detail}`
    );
  }
}

/** CLI entry point. Returns the process exit code. */
export async function main(argv: string[]): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  if (parsed.help || parsed.command === undefined) {
    console.log(usage());
    return 0;
  }
  try {
    switch (parsed.command) {
      case "run": {
        const result = await run({
          configPath: parsed.configPath,
          runId: parsed.runId,
          maxItems: parsed.maxItems
        });
        if (parsed.json) console.log(JSON.stringify(result));
        else printResult(result);
        return 0;
      }
      case "resume": {
        const result = await resume({
          configPath: parsed.configPath,
          runId: parsed.runId,
          maxItems: parsed.maxItems
        });
        if (parsed.json) console.log(JSON.stringify(result));
        else printResult(result);
        return 0;
      }
      case "shift": {
        const result = await shift({
          shiftConfigPath: parsed.shiftConfigPath,
          shiftId: parsed.shiftId
        });
        if (parsed.json) console.log(JSON.stringify(result));
        else printShiftResult(result);
        return 0;
      }
      case "night": {
        return await superviseNight({
          shiftConfigPath: parsed.shiftConfigPath,
          shiftId: parsed.shiftId,
          continueOnly: parsed.continueOnly,
          afterExit: parsed.afterExit
        });
      }
      case "check": {
        const summary = await check({ shiftConfigPath: parsed.shiftConfigPath, tests: parsed.tests });
        for (const result of summary.results) {
          console.log(`${result.ok ? "ok" : "FAIL"} ${result.target} ${result.check}: ${result.detail}`);
        }
        return summary.ok ? 0 : 1;
      }
      case "status": {
        const shiftConfigPath =
          parsed.shiftConfigPath ??
          (parsed.configPath === undefined && existsSync(join(process.cwd(), DEFAULT_SHIFT_CONFIG))
            ? DEFAULT_SHIFT_CONFIG
            : undefined);
        const result = await status({
          configPath: parsed.configPath,
          runId: parsed.runId,
          shiftConfigPath
        });
        if (parsed.json) console.log(JSON.stringify(result));
        else printStatus(result);
        return 0;
      }
      case "stop": {
        const useShift =
          parsed.shiftConfigPath !== undefined ||
          (parsed.configPath === undefined && existsSync(join(process.cwd(), DEFAULT_SHIFT_CONFIG)));
        if (useShift) {
          const paths = stopShift({ shiftConfigPath: parsed.shiftConfigPath });
          if (parsed.json) console.log(JSON.stringify({ stopFiles: paths }));
          else console.log(`STOP files written to ${paths.join(", ")}`);
          return 0;
        }
        const path = stop({ configPath: parsed.configPath });
        if (parsed.json) console.log(JSON.stringify({ stopFile: path }));
        else console.log(`STOP file written to ${path}`);
        return 0;
      }
      case "desk": {
        return await runDesk({
          ...(parsed.runId !== undefined ? { target: parsed.runId } : {}),
          ...(parsed.configPath !== undefined ? { configPath: parsed.configPath } : {}),
          ...(parsed.shiftConfigPath !== undefined ? { shiftConfigPath: parsed.shiftConfigPath } : {}),
          ...(parsed.keysDir !== undefined ? { keysDir: parsed.keysDir } : {}),
          ...(parsed.integrationsPath !== undefined ? { integrationsPath: parsed.integrationsPath } : {}),
          dryRun: parsed.dryRun,
          once: parsed.once
        });
      }
      case "report": {
        const useShift =
          parsed.shiftConfigPath !== undefined ||
          parsed.shiftId !== undefined ||
          (parsed.configPath === undefined && parsed.runId === undefined && hasCurrentShift());
        const markdown = useShift
          ? reportShift({ shiftConfigPath: parsed.shiftConfigPath, shiftId: parsed.shiftId })
          : report({ configPath: parsed.configPath, runId: parsed.runId });
        console.log(markdown);
        return 0;
      }
      default:
        console.error(`Unknown command: ${parsed.command}`);
        console.error(usage());
        return 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

const entry = process.argv[1];
if (entry !== undefined && resolve(entry) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
