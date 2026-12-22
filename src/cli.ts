import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.ts";
import { createCrew, type CrewOptions } from "./crew.ts";
import { createForge } from "./forge.ts";
import { openLedger } from "./ledger.ts";
import { openQueue } from "./queue.ts";
import { writeMorningReport } from "./report.ts";
import { createScan } from "./scan.ts";
import { createSonar } from "./sonar.ts";
import { readJson, writeJsonAtomic } from "./store.ts";
import { createTirionCoder } from "./coder.ts";
import { createWorkspace } from "./worktree.ts";
import type {
  CoderPort,
  Config,
  CrewDeps,
  CrewResult,
  ForgePort,
  LedgerEvent,
  ScanPort,
  SonarPort,
  WorkspacePort
} from "./types.ts";

export interface CliPorts {
  sonar?: SonarPort;
  forge?: ForgePort;
  workspace?: WorkspacePort;
  coder?: CoderPort;
  scan?: ScanPort;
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
  now?: () => Date;
  ports?: CliPorts;
  crewOptions?: CrewOptions;
}

export interface CliStatusOptions {
  configPath?: string;
  runId?: string;
}

export interface CliStopOptions {
  configPath?: string;
}

export interface CliReportOptions {
  configPath?: string;
  runId?: string;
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
}

interface CurrentRun {
  runId: string;
  startedAt: string;
}

interface ParsedArgs {
  command: string | undefined;
  configPath: string | undefined;
  runId: string | undefined;
  maxItems: number | undefined;
  json: boolean;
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
  const scan = options.ports?.scan ?? createScan(config);
  const deps: CrewDeps = { config, ledger, queue, sonar, forge, workspace, coder, scan };
  if (options.now !== undefined) deps.now = options.now;
  return deps;
}

/** Start a night, or resume the current run when it was interrupted. */
export async function run(options: CliRunOptions = {}): Promise<CrewResult> {
  const config = loadConfig(configPathOf(options));
  const now = options.now ?? (() => new Date());
  const runId = resolveRunIdForRun(config, options, now());
  writeCurrentRun(config, runId, now());
  const deps = buildDeps(config, runId, options);
  const crewOptions: CrewOptions = { ...options.crewOptions };
  if (options.maxItems !== undefined) crewOptions.maxItems = options.maxItems;
  const crew = createCrew(deps, crewOptions);
  return crew.run(runId);
}

/** Resume an interrupted run from its saved ledger and checkpoints. */
export async function resume(options: CliResumeOptions = {}): Promise<CrewResult> {
  const config = loadConfig(configPathOf(options));
  const runId = resolveRunIdForResume(config, options);
  const now = options.now ?? (() => new Date());
  writeCurrentRun(config, runId, now());
  const deps = buildDeps(config, runId, options);
  const crew = createCrew(deps, options.crewOptions);
  return crew.resume(runId);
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
          event.kind === "crew.stopped"
      );
    result.stopped = lastCrew !== undefined && lastCrew.kind === "crew.stopped";
    const lastEvent = events[events.length - 1];
    if (lastEvent !== undefined) result.lastEvent = lastEvent;
  }
  return result;
}

/** Write the STOP file in the state directory. */
export function stop(options: CliStopOptions = {}): string {
  const config = loadConfig(configPathOf(options));
  const stateDir = stateDirOf(config);
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, "STOP");
  writeFileSync(path, `${new Date().toISOString()}\n`, "utf8");
  return path;
}

/** Write and return the morning report for the current or named run. */
export function report(options: CliReportOptions = {}): string {
  const config = loadConfig(configPathOf(options));
  const runId = resolveRunIdForResume(config, options);
  return writeMorningReport(join(runsDirOf(config), runId));
}

function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    command: undefined,
    configPath: undefined,
    runId: undefined,
    maxItems: undefined,
    json: false,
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
    if (arg === "--config" || arg === "--run-id" || arg === "--max-items") {
      const value = argv[index + 1];
      index += 1;
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      if (arg === "--config") parsed.configPath = value;
      else if (arg === "--run-id") parsed.runId = value;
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

function usage(): string {
  return [
    "Usage: node src/cli.ts <command> [options]",
    "",
    "Commands:",
    "  run [--max-items N] [--run-id ID]   Start a night or resume an interrupted one",
    "  resume [RUN_ID]                     Resume an interrupted run",
    "  status [RUN_ID]                     Show the current run and queue status",
    "  stop                                Write the STOP file in the state directory",
    "  report [RUN_ID]                     Write the morning report",
    "",
    "Options:",
    "  --config PATH                       Config file (default night-shift.config.json)",
    "  --json                              Print JSON where supported"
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
          runId: parsed.runId
        });
        if (parsed.json) console.log(JSON.stringify(result));
        else printResult(result);
        return 0;
      }
      case "status": {
        const result = await status({ configPath: parsed.configPath, runId: parsed.runId });
        if (parsed.json) console.log(JSON.stringify(result));
        else printStatus(result);
        return 0;
      }
      case "stop": {
        const path = stop({ configPath: parsed.configPath });
        if (parsed.json) console.log(JSON.stringify({ stopFile: path }));
        else console.log(`STOP file written to ${path}`);
        return 0;
      }
      case "report": {
        const markdown = report({ configPath: parsed.configPath, runId: parsed.runId });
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
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
