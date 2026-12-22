import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync
} from "node:fs";
import { dirname, join } from "node:path";
import { isSameProcess, processIdentity, type ProcessIdentity } from "./process-id.ts";

export interface StateLock {
  release(): void;
}

interface LockRecord {
  pid: number;
  startTime: string | null;
  bootId: string | null;
  token: string;
  acquiredAt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseLockRecord(raw: string): LockRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { pid, startTime, bootId, token, acquiredAt } = parsed;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
  if (startTime !== null && typeof startTime !== "string") return null;
  if (bootId !== null && typeof bootId !== "string") return null;
  if (typeof token !== "string" || token === "") return null;
  if (typeof acquiredAt !== "string") return null;
  return { pid, startTime, bootId, token, acquiredAt };
}

function readRaw(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function readLockRecord(path: string): LockRecord | null {
  const raw = readRaw(path);
  return raw === null ? null : parseLockRecord(raw);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function safeUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Best effort.
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function writeTempLock(dir: string, record: LockRecord): string {
  const tempPath = join(dir, `lock.json.${process.pid}.${record.token}.tmp`);
  const fd = openSync(tempPath, "wx");
  try {
    writeSync(fd, `${JSON.stringify(record, null, 2)}\n`);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    safeUnlink(tempPath);
    throw error;
  }
  closeSync(fd);
  return tempPath;
}

function tryCreateLock(lockPath: string, record: LockRecord): boolean {
  const tempPath = writeTempLock(dirname(lockPath), record);
  try {
    linkSync(tempPath, lockPath);
    return true;
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    throw error;
  } finally {
    safeUnlink(tempPath);
  }
}

function alreadyRunningError(stateDir: string, pid: number): Error {
  return new Error(
    `Another night-shift is already running in ${stateDir} (pid ${pid}). Use status or stop.`
  );
}

function releaseLock(lockPath: string, token: string): void {
  try {
    const record = readLockRecord(lockPath);
    if (record !== null && record.token === token) unlinkSync(lockPath);
  } catch {
    // release never throws
  }
}

/** Return the live owner of the state lock, or null when there is none. */
export function stateLockOwner(stateDir: string): ProcessIdentity | null {
  const record = readLockRecord(join(stateDir, "lock.json"));
  if (record === null) return null;
  if (!isSameProcess(record)) return null;
  return { pid: record.pid, startTime: record.startTime, bootId: record.bootId };
}

/** Take the state-directory lock, taking over a stale lock when its owner is gone. */
export function acquireStateLock(
  stateDir: string,
  now: () => Date = () => new Date()
): StateLock {
  mkdirSync(stateDir, { recursive: true });
  const lockPath = join(stateDir, "lock.json");
  const identity = processIdentity(process.pid);
  const token = randomBytes(16).toString("hex");
  const record: LockRecord = {
    pid: process.pid,
    startTime: identity?.startTime ?? null,
    bootId: identity?.bootId ?? null,
    token,
    acquiredAt: now().toISOString()
  };
  const maxAttempts = 50;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (tryCreateLock(lockPath, record)) {
      sleepSync(5);
      if (readLockRecord(lockPath)?.token === token) {
        return { release: () => releaseLock(lockPath, token) };
      }
      continue;
    }
    const beforeRaw = readRaw(lockPath);
    if (beforeRaw === null) continue;
    const existing = parseLockRecord(beforeRaw);
    if (existing !== null && existing.token === token) {
      return { release: () => releaseLock(lockPath, token) };
    }
    if (existing !== null && isSameProcess(existing)) {
      throw alreadyRunningError(stateDir, existing.pid);
    }
    const stalePath = join(stateDir, `lock.json.stale.${process.pid}.${token}.${attempt}`);
    try {
      renameSync(lockPath, stalePath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      throw error;
    }
    const afterRaw = readRaw(stalePath);
    if (afterRaw === beforeRaw) {
      safeUnlink(stalePath);
      continue;
    }
    try {
      linkSync(stalePath, lockPath);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") {
        safeUnlink(stalePath);
        throw error;
      }
    }
    safeUnlink(stalePath);
  }
  throw new Error(`Could not acquire the state lock in ${stateDir} after ${maxAttempts} attempts`);
}
