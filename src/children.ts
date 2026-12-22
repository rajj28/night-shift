import { spawn } from "node:child_process";
import { readdirSync, readFileSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { processIdentity } from "./process-id.ts";
import { writeJsonAtomic } from "./store.ts";

const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;
const KILL_RESOLVE_GRACE_MS = 2000;
const REAP_POLL_MS = 20;
const SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

export interface RunTrackedOptions {
  cwd: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
}

export interface TrackedResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

interface ChildRecord {
  pid: number;
  startTime: string | null;
  bootId: string | null;
  program: string;
}

interface ProcStat {
  state: string;
  pgrp: number;
  startTime: string;
}

let recordDir: string | null = null;
const runningGroups = new Set<number>();
const signalHandlers = new Map<NodeJS.Signals, () => void>();
let handlersInstalled = false;

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group may already be gone.
  }
}

function killAllRunningGroups(): void {
  for (const pid of runningGroups) killGroup(pid);
}

function onExit(): void {
  killAllRunningGroups();
}

function installHandlers(): void {
  if (handlersInstalled) return;
  handlersInstalled = true;
  for (const signal of SIGNALS) {
    const handler = (): void => {
      killAllRunningGroups();
      removeHandlers();
      process.kill(process.pid, signal);
    };
    signalHandlers.set(signal, handler);
    process.on(signal, handler);
  }
  process.on("exit", onExit);
}

function removeHandlers(): void {
  if (!handlersInstalled) return;
  handlersInstalled = false;
  for (const signal of SIGNALS) {
    const handler = signalHandlers.get(signal);
    if (handler !== undefined) process.off(signal, handler);
  }
  signalHandlers.clear();
  process.off("exit", onExit);
}

function addRunning(pid: number): void {
  runningGroups.add(pid);
  installHandlers();
}

function removeRunning(pid: number): void {
  runningGroups.delete(pid);
  if (runningGroups.size === 0) removeHandlers();
}

/** Set where child records are written, or null to stop recording. */
export function recordChildrenIn(stateDir: string | null): void {
  recordDir = stateDir === null || stateDir === "" ? null : join(stateDir, "children");
}

function writeChildRecord(pid: number, file: string): string | null {
  if (recordDir === null) return null;
  const identity = processIdentity(pid);
  if (identity === null) return null;
  const path = join(recordDir, `${pid}.json`);
  try {
    writeJsonAtomic(path, {
      pid,
      startTime: identity.startTime,
      bootId: identity.bootId,
      program: basename(file)
    });
    return path;
  } catch {
    return null;
  }
}

function removeRecord(path: string | null): void {
  if (path === null) return;
  try {
    unlinkSync(path);
  } catch {
    // Best effort.
  }
}

function readProcStat(pid: number): ProcStat | null {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = raw.lastIndexOf(")");
    if (close === -1) return null;
    const fields = raw.slice(close + 1).trim().split(/\s+/);
    const state = fields[0];
    const pgrp = Number(fields[2]);
    const startTime = fields[19];
    if (state === undefined || startTime === undefined || !Number.isInteger(pgrp)) return null;
    return { state, pgrp, startTime };
  } catch {
    return null;
  }
}

function isDeadState(state: string): boolean {
  return state === "Z" || state === "X" || state === "x";
}

function liveGroupMembers(pgid: number): number[] {
  const members: number[] = [];
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return members;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    const stat = readProcStat(pid);
    if (stat === null) continue;
    if (stat.pgrp !== pgid || isDeadState(stat.state)) continue;
    members.push(pid);
  }
  return members;
}

async function waitForGroupGone(pgid: number, waitMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  while (true) {
    if (liveGroupMembers(pgid).length === 0) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await sleep(Math.min(REAP_POLL_MS, remaining));
  }
}

function parseChildRecord(raw: string): ChildRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const { pid, startTime, bootId, program } = record;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
  if (startTime !== null && typeof startTime !== "string") return null;
  if (bootId !== null && typeof bootId !== "string") return null;
  if (typeof program !== "string") return null;
  return { pid, startTime, bootId, program };
}

function readChildRecord(path: string): ChildRecord | null {
  try {
    return parseChildRecord(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function matchesLiveProcess(record: ChildRecord): boolean {
  if (record.startTime === null || record.bootId === null) return false;
  const current = processIdentity(record.pid);
  if (current === null) return false;
  if (current.startTime === null || current.bootId === null) return false;
  if (current.startTime !== record.startTime || current.bootId !== record.bootId) return false;
  const stat = readProcStat(record.pid);
  if (stat === null || isDeadState(stat.state)) return false;
  return stat.pgrp === record.pid;
}

/** Kill process groups left behind by a previous run and remove their records. */
export async function reapOrphans(
  stateDir: string,
  options: { waitMs?: number } = {}
): Promise<{ killed: number }> {
  const waitMs = options.waitMs ?? 10_000;
  const dir = join(stateDir, "children");
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return { killed: 0 };
  }
  let killed = 0;
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const path = join(dir, entry);
    const record = readChildRecord(path);
    if (record === null || !matchesLiveProcess(record)) {
      removeRecord(path);
      continue;
    }
    killGroup(record.pid);
    const gone = await waitForGroupGone(record.pid, waitMs);
    if (!gone) {
      throw new Error(`Orphan process group ${record.pid} is still alive after ${waitMs}ms`);
    }
    removeRecord(path);
    killed += 1;
  }
  return { killed };
}

/** Run a program in its own process group, tracking it for crash recovery. */
export function runTracked(
  file: string,
  args: string[],
  options: RunTrackedOptions
): Promise<TrackedResult> {
  return new Promise((resolveResult) => {
    const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const pid = child.pid;
    let recordPath: string | null = null;
    if (pid !== undefined) {
      addRunning(pid);
      recordPath = writeChildRecord(pid, file);
    }
    child.stdin?.end();

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let maxBufferMessage: string | null = null;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const stdoutText = (): string => Buffer.concat(stdoutChunks).toString();
    const stderrText = (): string => Buffer.concat(stderrChunks).toString();

    const clearTimers = (): void => {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      timeoutTimer = undefined;
      killTimer = undefined;
    };

    const finish = (result: TrackedResult): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (pid !== undefined) removeRunning(pid);
      resolveResult(result);
    };

    const fallbackResult = (): TrackedResult => {
      const out = stdoutText();
      const err = stderrText();
      if (timedOut) {
        return {
          exitCode: 1,
          stdout: out,
          stderr: err || `Command failed: ${file}\n`,
          timedOut: true
        };
      }
      return {
        exitCode: 1,
        stdout: out,
        stderr: err || maxBufferMessage || "",
        timedOut: false
      };
    };

    const killAndScheduleResolve = (): void => {
      if (pid !== undefined) killGroup(pid);
      if (killTimer === undefined) {
        killTimer = setTimeout(() => finish(fallbackResult()), KILL_RESOLVE_GRACE_MS);
      }
    };

    const triggerMaxBuffer = (stream: "stdout" | "stderr"): void => {
      if (maxBufferMessage !== null) return;
      maxBufferMessage = `${stream} maxBuffer length exceeded`;
      killAndScheduleResolve();
    };

    const collect = (stream: "stdout" | "stderr", chunk: Buffer): void => {
      const chunks = stream === "stdout" ? stdoutChunks : stderrChunks;
      const current = stream === "stdout" ? stdoutBytes : stderrBytes;
      const remaining = maxBuffer - current;
      if (remaining <= 0) {
        triggerMaxBuffer(stream);
        return;
      }
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        if (stream === "stdout") stdoutBytes = maxBuffer;
        else stderrBytes = maxBuffer;
        triggerMaxBuffer(stream);
        return;
      }
      chunks.push(chunk);
      if (stream === "stdout") stdoutBytes += chunk.length;
      else stderrBytes += chunk.length;
    };

    child.stdout?.on("data", (chunk: Buffer) => collect("stdout", chunk));
    child.stderr?.on("data", (chunk: Buffer) => collect("stderr", chunk));

    child.on("exit", () => {
      removeRecord(recordPath);
      recordPath = null;
    });

    child.on("error", (error: Error) => {
      removeRecord(recordPath);
      recordPath = null;
      if (settled) return;
      const out = stdoutText();
      const err = stderrText() || error.message;
      finish({ exitCode: 1, stdout: out, stderr: err, timedOut: false });
    });

    child.on("close", (code: number | null) => {
      if (settled) return;
      const out = stdoutText();
      const err = stderrText();
      if (timedOut) {
        finish({
          exitCode: 1,
          stdout: out,
          stderr: err || `Command failed: ${file}\n`,
          timedOut: true
        });
        return;
      }
      if (maxBufferMessage !== null) {
        finish({ exitCode: 1, stdout: out, stderr: err || maxBufferMessage, timedOut: false });
        return;
      }
      if (code === 0) {
        finish({ exitCode: 0, stdout: out, stderr: err, timedOut: false });
        return;
      }
      if (code !== null) {
        finish({ exitCode: code, stdout: out, stderr: err, timedOut: false });
        return;
      }
      finish({
        exitCode: 1,
        stdout: out,
        stderr: err || `Command failed: ${file}\n`,
        timedOut: false
      });
    });

    if (Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killAndScheduleResolve();
      }, options.timeoutMs);
    }
  });
}
