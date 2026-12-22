import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireStateLock } from "../src/lock.ts";
import { processIdentity } from "../src/process-id.ts";

const dirs: string[] = [];
const children: ChildProcess[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-lock-"));
  dirs.push(dir);
  return dir;
}

function writeLockScript(dir: string): string {
  const path = join(dir, "lock-child.mjs");
  const lockUrl = new URL("../src/lock.ts", import.meta.url).href;
  const source = `
import { acquireStateLock } from ${JSON.stringify(lockUrl)};
const stateDir = process.argv[2];
const mode = process.argv[3] ?? "hold";
try {
  const lock = acquireStateLock(stateDir);
  process.stdout.write(mode === "race" ? "won\\n" : "locked\\n");
  process.on("SIGTERM", () => {
    lock.release();
    process.exit(0);
  });
  setInterval(() => {}, 1000);
} catch (error) {
  if (mode === "race") {
    process.stdout.write("lost\\n");
  } else {
    process.stdout.write("error:" + (error instanceof Error ? error.message : String(error)) + "\\n");
    process.exitCode = 1;
  }
}
`;
  writeFileSync(path, source);
  return path;
}

interface ChildHandle {
  child: ChildProcess;
  line: Promise<string>;
}

function spawnLockChild(script: string, stateDir: string, mode: string): ChildHandle {
  const child = spawn(process.execPath, [script, stateDir, mode], {
    stdio: ["ignore", "pipe", "pipe"]
  });
  children.push(child);
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const line = new Promise<string>((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      reject(new Error(`child timed out; stderr: ${stderr}`));
    }, 15_000);
    child.stdout?.on("data", (chunk) => {
      buffer += String(chunk);
      const index = buffer.indexOf("\n");
      if (index !== -1) {
        clearTimeout(timer);
        resolve(buffer.slice(0, index).trim());
      }
    });
    child.once("exit", (code, signal) => {
      if (buffer.includes("\n")) return;
      clearTimeout(timer);
      reject(
        new Error(`child exited before reporting (code ${code}, signal ${signal}); stderr: ${stderr}`)
      );
    });
  });
  return { child, line };
}

function waitExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", () => resolve()));
}

async function killChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGKILL");
  await waitExit(child);
}

afterEach(async () => {
  await Promise.all(children.splice(0).map((child) => killChild(child)));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("acquireStateLock", () => {
  it("refuses a second acquire while a live child holds the lock", async () => {
    const dir = tempDir();
    const script = writeLockScript(dir);
    const { child, line } = spawnLockChild(script, dir, "hold");
    expect(await line).toBe("locked");
    let message = "";
    try {
      acquireStateLock(dir);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("already running");
    expect(message).toContain(String(child.pid));
    expect(message).toContain(dir);
    await killChild(child);
  }, 30_000);

  it("takes over the lock after the holder is killed", async () => {
    const dir = tempDir();
    const script = writeLockScript(dir);
    const { child, line } = spawnLockChild(script, dir, "hold");
    expect(await line).toBe("locked");
    await killChild(child);
    const lock = acquireStateLock(dir);
    const record = JSON.parse(readFileSync(join(dir, "lock.json"), "utf8")) as { pid: number };
    expect(record.pid).toBe(process.pid);
    lock.release();
    expect(existsSync(join(dir, "lock.json"))).toBe(false);
  }, 30_000);

  it("treats a lock with a live pid but a different startTime as stale", () => {
    const dir = tempDir();
    const identity = processIdentity(process.pid);
    expect(identity).not.toBeNull();
    expect(identity?.startTime).not.toBeNull();
    writeFileSync(
      join(dir, "lock.json"),
      JSON.stringify({
        pid: process.pid,
        startTime: `${identity?.startTime ?? "0"}-different`,
        bootId: identity?.bootId ?? null,
        token: "old-token",
        acquiredAt: new Date().toISOString()
      })
    );
    const lock = acquireStateLock(dir);
    const record = JSON.parse(readFileSync(join(dir, "lock.json"), "utf8")) as { token: string };
    expect(record.token).not.toBe("old-token");
    lock.release();
  });

  it("takes over a garbage lock file", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "lock.json"), "{ not json");
    const lock = acquireStateLock(dir);
    const record = JSON.parse(readFileSync(join(dir, "lock.json"), "utf8")) as { pid: number };
    expect(record.pid).toBe(process.pid);
    lock.release();
    writeFileSync(join(dir, "lock.json"), JSON.stringify({ pid: "nope" }));
    const second = acquireStateLock(dir);
    second.release();
  });

  it("gives exactly one owner when six children race for one stale lock", async () => {
    const dir = tempDir();
    const script = writeLockScript(dir);
    const identity = processIdentity(process.pid);
    writeFileSync(
      join(dir, "lock.json"),
      JSON.stringify({
        pid: process.pid,
        startTime: `${identity?.startTime ?? "0"}-stale`,
        bootId: identity?.bootId ?? null,
        token: "stale-token",
        acquiredAt: new Date().toISOString()
      })
    );
    const handles = Array.from({ length: 6 }, () => spawnLockChild(script, dir, "race"));
    const lines = await Promise.all(handles.map((handle) => handle.line));
    expect(lines.filter((line) => line === "won")).toHaveLength(1);
    expect(lines.filter((line) => line === "lost")).toHaveLength(5);
    const winner = handles[lines.indexOf("won")];
    expect(winner).toBeDefined();
    const record = JSON.parse(readFileSync(join(dir, "lock.json"), "utf8")) as { pid: number };
    expect(record.pid).toBe(winner?.child.pid);
    await Promise.all(handles.map((handle) => killChild(handle.child)));
  }, 30_000);

  it("release leaves another owner's lock alone", () => {
    const dir = tempDir();
    const lock = acquireStateLock(dir);
    const identity = processIdentity(process.pid);
    writeFileSync(
      join(dir, "lock.json"),
      JSON.stringify({
        pid: process.pid,
        startTime: identity?.startTime ?? null,
        bootId: identity?.bootId ?? null,
        token: "other-token",
        acquiredAt: new Date().toISOString()
      })
    );
    lock.release();
    const record = JSON.parse(readFileSync(join(dir, "lock.json"), "utf8")) as { token: string };
    expect(record.token).toBe("other-token");
    rmSync(join(dir, "lock.json"));
    const second = acquireStateLock(dir);
    second.release();
    expect(existsSync(join(dir, "lock.json"))).toBe(false);
  });

  it("returns null for invalid pids and an identity for the current process", () => {
    expect(processIdentity(0)).toBeNull();
    expect(processIdentity(-1)).toBeNull();
    const identity = processIdentity(process.pid);
    expect(identity?.pid).toBe(process.pid);
  });
});
