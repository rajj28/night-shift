import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { reapOrphans } from "./children.ts";
import { acquireStateLock, stateLockOwner, type StateLock } from "./lock.ts";
import {
  appendNightEvent,
  describeNightEvent,
  readNightEvents,
  type NightEvent
} from "./night-log.ts";
import { isSameProcess } from "./process-id.ts";
import { writeShiftReport } from "./report.ts";
import {
  DEFAULT_SHIFT_CONFIG,
  loadShiftConfig,
  markShiftFinished,
  openShift,
  readShiftEvents,
  type LoadedShiftConfig,
  type OpenShiftResult
} from "./shift.ts";
import { readJson } from "./store.ts";

export interface NightPolicy {
  quickFailureMs: number;
  initialWaitMs: number;
  maxWaitMs: number;
  maxQuickFailures: number;
  stopGraceMs: number;
  watchPollMs: number;
}

export interface NightChildCommand {
  file: string;
  args: string[];
}

export interface SuperviseNightOptions {
  shiftConfigPath?: string;
  shiftId?: string;
  continueOnly?: boolean;
  afterExit?: number;
  childCommand?: NightChildCommand;
  policy?: Partial<NightPolicy>;
  print?: (line: string) => void;
}

export const DEFAULT_NIGHT_POLICY: NightPolicy = {
  quickFailureMs: 60_000,
  initialWaitMs: 5_000,
  maxWaitMs: 300_000,
  maxQuickFailures: 10,
  stopGraceMs: 10_000,
  watchPollMs: 1_000
};

interface ChildOutcome {
  pid: number | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  ranMs: number;
  error?: string;
}

interface WatchedProcess {
  pid: number;
  startTime: string | null;
  bootId: string | null;
  own: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolvePolicy(policy?: Partial<NightPolicy>): NightPolicy {
  return { ...DEFAULT_NIGHT_POLICY, ...(policy ?? {}) };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function signalExitCode(signal: NodeJS.Signals): number {
  if (signal === "SIGINT") return 130;
  if (signal === "SIGTERM") return 143;
  if (signal === "SIGHUP") return 129;
  return 1;
}

function safeReport(shiftDir: string): void {
  try {
    writeShiftReport(shiftDir);
  } catch (error) {
    console.error(`report write failed: ${errorMessage(error)}`);
  }
}

function safeLog(shiftDir: string, event: NightEvent, print: (line: string) => void): void {
  try {
    appendNightEvent(shiftDir, event);
  } catch (error) {
    console.error(`night log write failed: ${errorMessage(error)}`);
  }
  try {
    print(describeNightEvent(event));
  } catch (error) {
    console.error(`print failed: ${errorMessage(error)}`);
  }
}

function hasFinishedAt(shiftDir: string): boolean {
  const path = join(dirname(shiftDir), "current-shift.json");
  try {
    const record = readJson<Record<string, unknown>>(path);
    return record !== null && typeof record.finishedAt === "string" && record.finishedAt !== "";
  } catch {
    return false;
  }
}

function shiftFinishedReason(shiftDir: string): string | undefined {
  const events = readShiftEvents(shiftDir);
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.kind !== "shift.finished") continue;
    const data = event.data;
    if (typeof data === "object" && data !== null && !Array.isArray(data)) {
      const reason = (data as Record<string, unknown>).reason;
      if (typeof reason === "string" && reason !== "") return reason;
    }
    return undefined;
  }
  return undefined;
}

function ensureFinishedShift(shiftDir: string, shiftId: string, now: () => Date): void {
  const morningMissing = !existsSync(join(shiftDir, "MORNING.md"));
  const finishedAtMissing = !hasFinishedAt(shiftDir);
  if (!morningMissing && !finishedAtMissing) return;
  safeReport(shiftDir);
  try {
    markShiftFinished(shiftDir, shiftId, shiftFinishedReason(shiftDir), now);
  } catch (error) {
    console.error(`finishedAt write failed: ${errorMessage(error)}`);
  }
}

function stopFilesIn(stateDirs: string[]): string[] {
  return stateDirs.map((dir) => join(dir, "STOP")).filter((path) => existsSync(path));
}

function printStopFiles(paths: string[], print: (line: string) => void): void {
  print(`STOP file found: ${paths.join(", ")}`);
  print("Delete the STOP file(s) to start a new night.");
}

function clearCurrentShiftIf(shiftDir: string, shiftId: string): void {
  const path = join(dirname(shiftDir), "current-shift.json");
  try {
    const record = readJson<Record<string, unknown>>(path);
    if (record !== null && record.shiftId === shiftId) unlinkSync(path);
  } catch {
    // Best effort.
  }
}

function lastCrewStartedPid(shiftDir: string): number | null {
  const events = readNightEvents(shiftDir);
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.kind !== "night.crew-started") continue;
    const pid = event.data?.pid;
    if (typeof pid === "number") return pid;
  }
  return null;
}

function shiftIsFinished(shiftDir: string): boolean {
  return readShiftEvents(shiftDir).some((event) => event.kind === "shift.finished");
}

function findLockOwner(
  stateDirs: string[]
): { pid: number; startTime: string | null; bootId: string | null; stateDir: string } | null {
  for (const stateDir of stateDirs) {
    const owner = stateLockOwner(stateDir);
    if (owner !== null) return { ...owner, stateDir };
  }
  return null;
}

async function reapStateDirs(stateDirs: string[]): Promise<void> {
  for (const stateDir of stateDirs) {
    let lock: StateLock;
    try {
      lock = acquireStateLock(stateDir);
    } catch {
      continue;
    }
    try {
      await reapOrphans(stateDir);
    } catch (error) {
      console.error(`reap failed in ${stateDir}: ${errorMessage(error)}`);
    } finally {
      lock.release();
    }
  }
}

function describeFailure(outcome: ChildOutcome): string {
  if (outcome.error !== undefined) return outcome.error;
  if (outcome.signal !== null) return `killed by ${outcome.signal}`;
  if (outcome.exitCode !== null) return `exit code ${outcome.exitCode}`;
  return "the crew process ended";
}

/** Supervise a night, restarting the crew when it dies. Returns the exit code. */
export async function superviseNight(options: SuperviseNightOptions = {}): Promise<number> {
  const print = options.print ?? ((line: string) => console.log(line));
  const policy = resolvePolicy(options.policy);
  const now = (): Date => new Date();

  let loaded: LoadedShiftConfig;
  try {
    loaded = loadShiftConfig(options.shiftConfigPath ?? DEFAULT_SHIFT_CONFIG);
  } catch (error) {
    console.error(errorMessage(error));
    return 2;
  }

  const firstStateDir = resolve(process.cwd(), loaded.targets[0]?.config.paths.stateDir ?? "state");
  const supervisorLockDir = join(firstStateDir, "night");
  let supervisorLock: StateLock;
  try {
    supervisorLock = acquireStateLock(supervisorLockDir);
  } catch (error) {
    const owner = stateLockOwner(supervisorLockDir);
    if (owner !== null) {
      print(`The night is already supervised (process ${owner.pid}).`);
      return 4;
    }
    console.error(errorMessage(error));
    return 2;
  }

  try {
    return await superviseLocked(loaded, options, policy, print, now);
  } finally {
    supervisorLock.release();
  }
}

async function superviseLocked(
  loaded: LoadedShiftConfig,
  options: SuperviseNightOptions,
  policy: NightPolicy,
  print: (line: string) => void,
  now: () => Date
): Promise<number> {
  const stateDirs = loaded.targets.map((target) =>
    resolve(process.cwd(), target.config.paths.stateDir)
  );
  const explicit = options.shiftId !== undefined && options.shiftId.trim() !== "";
  const continueOnly = options.continueOnly === true;

  const inspected = openShift({
    shiftConfigPath: loaded.shiftConfigPath,
    shiftId: explicit ? options.shiftId : undefined,
    continueOnly: true,
    now
  });

  let opened: OpenShiftResult | null = null;
  if (inspected === null) {
    if (continueOnly) {
      print("There is no unfinished night.");
      return 21;
    }
    const stopFiles = stopFilesIn(stateDirs);
    if (stopFiles.length > 0) {
      printStopFiles(stopFiles, print);
      return 2;
    }
    opened = openShift({
      shiftConfigPath: loaded.shiftConfigPath,
      shiftId: explicit ? options.shiftId : undefined,
      continueOnly: false,
      now
    });
  } else if (inspected.state === "finished") {
    if (continueOnly || explicit) {
      ensureFinishedShift(inspected.shiftDir, inspected.shiftId, now);
      print("There is no unfinished night.");
      return 20;
    }
    if (!existsSync(join(inspected.shiftDir, "MORNING.md"))) {
      ensureFinishedShift(inspected.shiftDir, inspected.shiftId, now);
      print("The current shift is finished; its report was written. There is no new night to start.");
      return 0;
    }
    const stopFiles = stopFilesIn(stateDirs);
    if (stopFiles.length > 0) {
      printStopFiles(stopFiles, print);
      return 2;
    }
    opened = openShift({
      shiftConfigPath: loaded.shiftConfigPath,
      continueOnly: false,
      now
    });
  } else if (inspected.state === "new") {
    const stopFiles = stopFilesIn(stateDirs);
    if (stopFiles.length > 0) {
      clearCurrentShiftIf(inspected.shiftDir, inspected.shiftId);
      printStopFiles(stopFiles, print);
      return 2;
    }
    opened = inspected;
  } else {
    opened = inspected;
  }

  if (opened === null) {
    print("There is no unfinished night.");
    return 20;
  }

  const shiftId = opened.shiftId;
  const shiftDir = opened.shiftDir;
  const shiftStateDirs = opened.stateDirs;

  const existingNight = readNightEvents(shiftDir);
  const by = options.afterExit !== undefined ? "script" : "hand";
  if (existingNight.length === 0) {
    const data: Record<string, unknown> = { pid: process.pid, by };
    if (options.afterExit !== undefined) data.afterExit = options.afterExit;
    safeLog(shiftDir, { ts: now().toISOString(), shiftId, kind: "night.started", data }, print);
  } else {
    const last = existingNight[existingNight.length - 1];
    const endingKinds = new Set(["night.stopped", "night.finished", "night.gave-up"]);
    const data: Record<string, unknown> = { pid: process.pid, by };
    if (options.afterExit !== undefined) data.afterExit = options.afterExit;
    if (last !== undefined && !endingKinds.has(last.kind)) data.lastSeen = last.ts;
    safeLog(shiftDir, { ts: now().toISOString(), shiftId, kind: "night.resumed", data }, print);
  }

  let stopSignal: NodeJS.Signals | null = null;
  let stopWaiters: (() => void)[] = [];
  let activeChild: ChildProcess | null = null;
  let watched: WatchedProcess | null = null;
  let graceTimer: NodeJS.Timeout | null = null;
  let crewStarts = existingNight.filter((event) => event.kind === "night.crew-started").length;
  const watchedLogged = new Set<number>();
  for (const event of existingNight) {
    if (event.kind === "night.watching" && typeof event.data?.pid === "number") {
      watchedLogged.add(event.data.pid);
    }
  }

  function clearGraceTimer(): void {
    if (graceTimer !== null) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
  }

  function notifyStopWaiters(): void {
    for (const resolveWaiter of stopWaiters.splice(0)) resolveWaiter();
  }

  function signalActive(signal: NodeJS.Signals): void {
    if (activeChild !== null && activeChild.pid !== undefined) {
      try {
        activeChild.kill(signal);
      } catch {
        // Gone.
      }
      return;
    }
    if (watched !== null && watched.own) {
      try {
        process.kill(watched.pid, signal);
      } catch {
        // Gone.
      }
    }
  }

  function killActive(): void {
    if (activeChild !== null && activeChild.pid !== undefined) {
      try {
        activeChild.kill("SIGKILL");
      } catch {
        // Gone.
      }
      return;
    }
    if (watched !== null && watched.own) {
      try {
        process.kill(watched.pid, "SIGKILL");
      } catch {
        // Gone.
      }
    }
  }

  function startGraceTimer(): void {
    if (graceTimer !== null) return;
    graceTimer = setTimeout(() => {
      graceTimer = null;
      killActive();
    }, policy.stopGraceMs);
  }

  function handleSignal(signal: NodeJS.Signals): void {
    if (stopSignal !== null) {
      clearGraceTimer();
      killActive();
      notifyStopWaiters();
      return;
    }
    stopSignal = signal;
    signalActive(signal);
    notifyStopWaiters();
    if (activeChild !== null || (watched !== null && watched.own)) startGraceTimer();
  }

  function sleepOrStop(ms: number): Promise<void> {
    if (stopSignal !== null) return Promise.resolve();
    return new Promise((resolveSleep) => {
      let timer: NodeJS.Timeout | undefined;
      const done = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        const index = stopWaiters.indexOf(done);
        if (index !== -1) stopWaiters.splice(index, 1);
        resolveSleep();
      };
      timer = setTimeout(done, ms);
      stopWaiters.push(done);
    });
  }

  async function waitForProcessGoneOrStop(owner: WatchedProcess, pollMs: number): Promise<void> {
    while (isSameProcess(owner)) {
      if (stopSignal !== null) return;
      await sleepOrStop(pollMs);
    }
  }

  async function waitForWatchedGone(owner: WatchedProcess, graceMs: number, pollMs: number): Promise<void> {
    const deadline = Date.now() + graceMs;
    while (isSameProcess(owner)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        try {
          process.kill(owner.pid, "SIGKILL");
        } catch {
          // Gone.
        }
        const killDeadline = Date.now() + 2000;
        while (isSameProcess(owner) && Date.now() < killDeadline) await sleep(20);
        return;
      }
      await sleep(Math.min(pollMs, remaining));
    }
  }

  async function handleStop(signal: NodeJS.Signals): Promise<number> {
    if (watched !== null && watched.own) {
      await waitForWatchedGone(watched, policy.stopGraceMs, policy.watchPollMs);
    }
    clearGraceTimer();
    await reapStateDirs(shiftStateDirs);
    safeLog(
      shiftDir,
      { ts: now().toISOString(), shiftId, kind: "night.stopped", data: { signal } },
      print
    );
    safeReport(shiftDir);
    return signalExitCode(signal);
  }

  function runCrewChild(restart: number): Promise<ChildOutcome> {
    return new Promise((resolveOutcome) => {
      const startedAt = Date.now();
      const command = options.childCommand ?? {
        file: process.execPath,
        args: [
          fileURLToPath(new URL("./cli.ts", import.meta.url)),
          "shift",
          "--shift-config",
          loaded.shiftConfigPath,
          "--shift-id",
          shiftId
        ]
      };
      let child: ChildProcess;
      try {
        child = spawn(command.file, command.args, {
          cwd: process.cwd(),
          env: process.env,
          stdio: ["ignore", "inherit", "inherit"],
          detached: false
        });
      } catch (error) {
        resolveOutcome({
          pid: null,
          exitCode: null,
          signal: null,
          ranMs: Date.now() - startedAt,
          error: errorMessage(error)
        });
        return;
      }
      let settled = false;
      let spawned = false;
      const finish = (outcome: ChildOutcome): void => {
        if (settled) return;
        settled = true;
        resolveOutcome(outcome);
      };
      child.once("spawn", () => {
        spawned = true;
        const pid = child.pid;
        if (pid === undefined) {
          finish({
            pid: null,
            exitCode: null,
            signal: null,
            ranMs: Date.now() - startedAt,
            error: "The crew process could not be started."
          });
          return;
        }
        activeChild = child;
        safeLog(
          shiftDir,
          {
            ts: now().toISOString(),
            shiftId,
            kind: "night.crew-started",
            data: { pid, restart }
          },
          print
        );
        crewStarts += 1;
        if (stopSignal !== null) {
          signalActive(stopSignal);
          startGraceTimer();
        }
      });
      child.once("error", (error) => {
        if (!spawned) {
          finish({
            pid: null,
            exitCode: null,
            signal: null,
            ranMs: Date.now() - startedAt,
            error: error.message
          });
        }
      });
      child.once("exit", (code, signal) => {
        if (activeChild === child) activeChild = null;
        clearGraceTimer();
        finish({
          pid: child.pid ?? null,
          exitCode: code,
          signal,
          ranMs: Date.now() - startedAt
        });
      });
    });
  }

  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  const handlers = new Map<NodeJS.Signals, () => void>();
  for (const signal of signals) {
    const handler = (): void => handleSignal(signal);
    handlers.set(signal, handler);
    process.on(signal, handler);
  }

  try {
    let quickFailures = 0;
    let waitMs = policy.initialWaitMs;

    while (true) {
      if (stopSignal !== null) return await handleStop(stopSignal);
      if (shiftIsFinished(shiftDir)) break;

      const owner = findLockOwner(shiftStateDirs);
      if (owner !== null) {
        const own = owner.pid === lastCrewStartedPid(shiftDir);
        if (!watchedLogged.has(owner.pid)) {
          watchedLogged.add(owner.pid);
          safeLog(
            shiftDir,
            {
              ts: now().toISOString(),
              shiftId,
              kind: "night.watching",
              data: { pid: owner.pid, own, stateDir: owner.stateDir }
            },
            print
          );
        }
        watched = { pid: owner.pid, startTime: owner.startTime, bootId: owner.bootId, own };
        await waitForProcessGoneOrStop(watched, policy.watchPollMs);
        if (stopSignal !== null) {
          if (watched.own) await waitForWatchedGone(watched, policy.stopGraceMs, policy.watchPollMs);
          if (own) {
            safeLog(
              shiftDir,
              {
                ts: now().toISOString(),
                shiftId,
                kind: "night.crew-ended",
                data: { pid: owner.pid, exitCode: null, signal: null, ranMs: null, known: false }
              },
              print
            );
          }
          const code = await handleStop(stopSignal);
          watched = null;
          return code;
        }
        watched = null;
        if (own) {
          safeLog(
            shiftDir,
            {
              ts: now().toISOString(),
              shiftId,
              kind: "night.crew-ended",
              data: { pid: owner.pid, exitCode: null, signal: null, ranMs: null, known: false }
            },
            print
          );
        }
        continue;
      }

      const restart = crewStarts;
      const outcome = await runCrewChild(restart);
      if (outcome.error !== undefined) {
        safeLog(
          shiftDir,
          {
            ts: now().toISOString(),
            shiftId,
            kind: "night.crew-ended",
            data: {
              pid: outcome.pid,
              exitCode: outcome.exitCode,
              signal: outcome.signal,
              ranMs: outcome.ranMs,
              known: true,
              error: outcome.error
            }
          },
          print
        );
      } else {
        safeLog(
          shiftDir,
          {
            ts: now().toISOString(),
            shiftId,
            kind: "night.crew-ended",
            data: {
              pid: outcome.pid,
              exitCode: outcome.exitCode,
              signal: outcome.signal,
              ranMs: outcome.ranMs,
              known: true
            }
          },
          print
        );
      }
      if (stopSignal !== null) return await handleStop(stopSignal);
      if (shiftIsFinished(shiftDir)) break;

      await reapStateDirs(shiftStateDirs);

      const quick = outcome.ranMs < policy.quickFailureMs;
      if (quick) {
        quickFailures += 1;
        if (quickFailures >= policy.maxQuickFailures) {
          safeLog(
            shiftDir,
            {
              ts: now().toISOString(),
              shiftId,
              kind: "night.gave-up",
              data: { quickFailures, last: describeFailure(outcome) }
            },
            print
          );
          safeReport(shiftDir);
          return 3;
        }
        waitMs = Math.min(policy.maxWaitMs, policy.initialWaitMs * 2 ** (quickFailures - 1));
      } else {
        quickFailures = 0;
        waitMs = policy.initialWaitMs;
      }

      safeLog(
        shiftDir,
        {
          ts: now().toISOString(),
          shiftId,
          kind: "night.waiting",
          data: { waitMs, quickFailures, limit: policy.maxQuickFailures }
        },
        print
      );
      await sleepOrStop(waitMs);
      if (stopSignal !== null) return await handleStop(stopSignal);
    }

    const reason = shiftFinishedReason(shiftDir) ?? "finished";
    safeLog(
      shiftDir,
      { ts: now().toISOString(), shiftId, kind: "night.finished", data: { reason } },
      print
    );
    safeReport(shiftDir);
    try {
      markShiftFinished(shiftDir, shiftId, reason, now);
    } catch (error) {
      console.error(`finishedAt write failed: ${errorMessage(error)}`);
    }
    return 0;
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    clearGraceTimer();
  }
}
