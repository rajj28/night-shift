import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

export interface ProcessIdentity {
  pid: number;
  startTime: string | null;
  bootId: string | null;
}

function readBootId(): string | null {
  try {
    const value = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return value === "" ? null : value;
  } catch {
    return null;
  }
}

function readProcStat(pid: number): { state: string; startTime: string } | null {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = raw.lastIndexOf(")");
    if (close === -1) return null;
    const fields = raw.slice(close + 1).trim().split(/\s+/);
    const state = fields[0];
    const startTime = fields[19];
    if (state === undefined || startTime === undefined) return null;
    return { state, startTime };
  } catch {
    return null;
  }
}

function psBinary(): string | null {
  for (const candidate of ["/usr/bin/ps", "/bin/ps"]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function readPsStartTime(pid: number): string | null {
  const binary = psBinary();
  if (binary === null) return null;
  try {
    const output = execFileSync(binary, ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    return output === "" ? null : output;
  } catch {
    return null;
  }
}

/** Return the identity of a live process, or null when it is gone or a zombie. */
export function processIdentity(pid: number): ProcessIdentity | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (existsSync("/proc")) {
    const stat = readProcStat(pid);
    if (stat === null) return null;
    if (stat.state === "Z" || stat.state === "X" || stat.state === "x") return null;
    return { pid, startTime: stat.startTime, bootId: readBootId() };
  }
  const startTime = readPsStartTime(pid);
  if (startTime === null) return null;
  return { pid, startTime, bootId: null };
}

/** True only when the saved process is alive with the same start time and boot id. */
export function isSameProcess(saved: {
  pid: number;
  startTime: string | null;
  bootId: string | null;
}): boolean {
  const current = processIdentity(saved.pid);
  if (current === null) return false;
  if (saved.startTime === null || current.startTime === null) return true;
  return saved.startTime === current.startTime && saved.bootId === current.bootId;
}
