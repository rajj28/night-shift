import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireStateLock, stateLockOwner } from "../src/lock.ts";
import { appendNightEvent, describeNightEvent, readNightEvents } from "../src/night-log.ts";
import { openShift } from "../src/shift.ts";

const dirs: string[] = [];
const processes: ChildProcess[] = [];
const extraPids: number[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-night-"));
  dirs.push(dir);
  return dir;
}

function killPid(pid: number, signal: NodeJS.Signals = "SIGKILL"): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Gone.
  }
}

afterEach(() => {
  for (const child of processes.splice(0)) {
    if (child.pid !== undefined) killPid(child.pid);
  }
  for (const pid of extraPids.splice(0)) killPid(pid);
  for (const dir of dirs.splice(0)) {
    const pidsPath = join(dir, "control", "pids.log");
    if (existsSync(pidsPath)) {
      for (const line of readFileSync(pidsPath, "utf8").split("\n")) {
        const pid = Number(line.trim());
        if (Number.isInteger(pid) && pid > 0) killPid(pid);
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await sleep(intervalMs);
  }
}

function readLines(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "");
}

function writeWorkspace(root: string): { shiftConfigPath: string; runsDir: string; stateDir: string } {
  const stateDir = join(root, "state");
  const runsDir = join(root, "runs");
  const targetConfig = {
    target: { owner: "rajj28", repo: "express", branch: "master" },
    github: { apiUrl: "https://api.github.com" },
    sonar: { hostUrl: "https://sonarcloud.io", organization: "org", projectKey: "key" },
    commands: { test: "npm test", lint: "npm run lint" },
    rules: { allow: ["javascript:S1481"], include: ["src/lib/"], exclude: ["src/test/"] },
    limits: { retries: 2, maxChangedLines: 200, itemTimeoutMs: 1000, nightHours: 8 },
    tirion: {
      modelProfile: "sarvam",
      profiles: {
        sarvam: {
          provider: "sarvam",
          model: "deepseekv4.1-flash-1214",
          pricing: { currency: "INR", inputPerMillion: 14, cachedInputPerMillion: 0.25, outputPerMillion: 55 }
        }
      }
    },
    paths: { stateDir, runsDir, worktreesDir: ".worktrees", targetDir: join(root, "repo") }
  };
  const targetPath = join(root, "target.json");
  writeFileSync(targetPath, JSON.stringify(targetConfig));
  const shiftConfigPath = join(root, "shift.json");
  writeFileSync(shiftConfigPath, JSON.stringify({ nightHours: 8, targets: [targetPath] }));
  return { shiftConfigPath, runsDir, stateDir };
}

function writeChildScript(root: string): string {
  const lockUrl = new URL("../src/lock.ts", import.meta.url).href;
  const path = join(root, "child.mjs");
  const source = `
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { acquireStateLock } from ${JSON.stringify(lockUrl)};

const runsDir = process.argv[2];
const controlDir = process.argv[3];
const stateDirs = process.argv.slice(4);
const current = JSON.parse(readFileSync(join(runsDir, "current-shift.json"), "utf8"));
const shiftId = current.shiftId;
const shiftDir = join(runsDir, shiftId);

const countPath = join(controlDir, "count.txt");
let runIndex = 0;
if (existsSync(countPath)) runIndex = Number(readFileSync(countPath, "utf8").trim()) || 0;
writeFileSync(countPath, String(runIndex + 1));
appendFileSync(join(controlDir, "runs.log"), runIndex + " " + process.pid + "\\n");
appendFileSync(join(controlDir, "pids.log"), process.pid + "\\n");

const locks = [];
for (const stateDir of stateDirs) {
  try { locks.push(acquireStateLock(stateDir)); } catch {}
}
process.on("exit", () => { for (const lock of locks) { try { lock.release(); } catch {} } });

const plan = JSON.parse(readFileSync(join(controlDir, "plan.json"), "utf8"));
const behavior = plan[runIndex] ?? plan[plan.length - 1] ?? { type: "finish" };

function appendShiftEvent(event) {
  mkdirSync(shiftDir, { recursive: true });
  appendFileSync(join(shiftDir, "shift.jsonl"), JSON.stringify(event) + "\\n");
}
function finish(reason = "all targets finished") {
  appendShiftEvent({ ts: new Date().toISOString(), kind: "shift.finished", shiftId, data: { reason } });
  process.exit(0);
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

if (behavior.type === "finish") finish(behavior.reason);
else if (behavior.type === "exit") process.exit(behavior.code ?? 1);
else if (behavior.type === "sleep-exit") { await sleep(behavior.ms ?? 100); process.exit(behavior.code ?? 1); }
else if (behavior.type === "wait") setInterval(() => {}, 1000);
else if (behavior.type === "sleep-finish") { await sleep(behavior.ms ?? 1000); finish(behavior.reason); }
else finish();
`;
  writeFileSync(path, source);
  return path;
}

function writeRunner(root: string): string {
  const nightUrl = new URL("../src/night.ts", import.meta.url).href;
  const path = join(root, "runner.mjs");
  const source = `
import { readFileSync } from "node:fs";
import { superviseNight } from ${JSON.stringify(nightUrl)};
const options = JSON.parse(readFileSync(process.argv[2], "utf8"));
const code = await superviseNight(options);
process.exitCode = code;
`;
  writeFileSync(path, source);
  return path;
}

interface Harness {
  root: string;
  controlDir: string;
  shiftConfigPath: string;
  runsDir: string;
  stateDir: string;
  childScript: string;
  runner: string;
}

function createHarness(): Harness {
  const root = tempDir();
  const controlDir = join(root, "control");
  mkdirSync(controlDir, { recursive: true });
  const { shiftConfigPath, runsDir, stateDir } = writeWorkspace(root);
  const childScript = writeChildScript(root);
  const runner = writeRunner(root);
  return { root, controlDir, shiftConfigPath, runsDir, stateDir, childScript, runner };
}

function setPlan(h: Harness, plan: unknown[]): void {
  writeFileSync(join(h.controlDir, "plan.json"), JSON.stringify(plan));
}

function supervisorOptions(h: Harness, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    shiftConfigPath: h.shiftConfigPath,
    childCommand: {
      file: process.execPath,
      args: [h.childScript, h.runsDir, h.controlDir, h.stateDir]
    },
    policy: {
      quickFailureMs: 300,
      initialWaitMs: 50,
      maxWaitMs: 200,
      maxQuickFailures: 3,
      stopGraceMs: 300,
      watchPollMs: 20
    },
    ...extra
  };
}

interface SupervisorHandle {
  child: ChildProcess;
  stdout: () => string;
  stderr: () => string;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function startSupervisor(h: Harness, extra: Record<string, unknown> = {}): SupervisorHandle {
  const optionsPath = join(h.controlDir, `options-${Date.now()}-${Math.random()}.json`);
  writeFileSync(optionsPath, JSON.stringify(supervisorOptions(h, extra)));
  const child = spawn(process.execPath, [h.runner, optionsPath], {
    stdio: ["ignore", "pipe", "pipe"]
  });
  processes.push(child);
  let out = "";
  let err = "";
  child.stdout?.on("data", (chunk) => {
    out += String(chunk);
  });
  child.stderr?.on("data", (chunk) => {
    err += String(chunk);
  });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  return { child, stdout: () => out, stderr: () => err, exit };
}

function nightEvents(h: Harness): Record<string, unknown>[] {
  const currentPath = join(h.runsDir, "current-shift.json");
  if (!existsSync(currentPath)) return [];
  const current = JSON.parse(readFileSync(currentPath, "utf8")) as { shiftId: string };
  const path = join(h.runsDir, current.shiftId, "night.jsonl");
  if (!existsSync(path)) return [];
  return readLines(path).map((line) => JSON.parse(line) as Record<string, unknown>);
}

function currentShiftId(h: Harness): string | null {
  const path = join(h.runsDir, "current-shift.json");
  if (!existsSync(path)) return null;
  return (JSON.parse(readFileSync(path, "utf8")) as { shiftId: string }).shiftId;
}

describe("night-log", () => {
  it("writes jsonl and readable log lines and skips damaged lines", () => {
    const dir = tempDir();
    const event = {
      ts: "2026-01-01T00:00:00.000Z",
      shiftId: "s1",
      kind: "night.started" as const,
      data: { pid: 1, by: "hand" }
    };
    appendNightEvent(dir, event);
    writeFileSync(join(dir, "night.jsonl"), `${readFileSync(join(dir, "night.jsonl"), "utf8")}{broken\n`);
    expect(readNightEvents(dir)).toHaveLength(1);
    expect(readFileSync(join(dir, "night.log"), "utf8")).toContain("The night was started by hand.");
    expect(describeNightEvent({ ...event, kind: "night.crew-started", data: { pid: 7, restart: 1 } })).toBe(
      "The crew was restarted automatically (process 7, restart 2 of this night)."
    );
  });
});

describe("openShift and stateLockOwner", () => {
  it("opens a new shift, keeps it, and reports finished state", () => {
    const root = tempDir();
    const { shiftConfigPath, runsDir } = writeWorkspace(root);
    const first = openShift({ shiftConfigPath, now: () => new Date("2026-01-01T00:00:00Z") });
    expect(first?.state).toBe("new");
    expect(existsSync(join(runsDir, "current-shift.json"))).toBe(true);
    const second = openShift({ shiftConfigPath, continueOnly: true });
    expect(second?.shiftId).toBe(first?.shiftId);
    const shiftDir = first?.shiftDir ?? "";
    mkdirSync(shiftDir, { recursive: true });
    writeFileSync(
      join(shiftDir, "shift.jsonl"),
      `${JSON.stringify({ ts: "2026-01-01T00:00:01Z", kind: "shift.finished", shiftId: first?.shiftId, data: { reason: "done" } })}\n`
    );
    expect(openShift({ shiftConfigPath, continueOnly: true })?.state).toBe("finished");
    expect(openShift({ shiftConfigPath, continueOnly: true })?.shiftId).toBe(first?.shiftId);
  });

  it("returns the live lock owner and null for a dead one", () => {
    const dir = tempDir();
    expect(stateLockOwner(dir)).toBeNull();
    const lock = acquireStateLock(dir);
    expect(stateLockOwner(dir)?.pid).toBe(process.pid);
    lock.release();
    expect(stateLockOwner(dir)).toBeNull();
  });
});

describe("superviseNight", () => {
  it("finishes at the first try", async () => {
    const h = createHarness();
    setPlan(h, [{ type: "finish" }]);
    const sup = startSupervisor(h);
    const result = await sup.exit;
    expect(result.code).toBe(0);
    expect(readLines(join(h.controlDir, "runs.log"))).toHaveLength(1);
    const kinds = nightEvents(h).map((event) => event.kind);
    expect(kinds).toEqual(["night.started", "night.crew-started", "night.crew-ended", "night.finished"]);
    const shiftId = currentShiftId(h);
    expect(existsSync(join(h.runsDir, shiftId ?? "", "MORNING.md"))).toBe(true);
    const current = JSON.parse(readFileSync(join(h.runsDir, "current-shift.json"), "utf8")) as Record<string, unknown>;
    expect(typeof current.finishedAt).toBe("string");
  }, 30_000);

  it("gives up after three quick failures", async () => {
    const h = createHarness();
    setPlan(h, [{ type: "exit", code: 1 }]);
    const sup = startSupervisor(h);
    const result = await sup.exit;
    expect(result.code).toBe(3);
    expect(readLines(join(h.controlDir, "runs.log"))).toHaveLength(3);
    const events = nightEvents(h);
    const waiting = events.filter((event) => event.kind === "night.waiting");
    expect(waiting.map((event) => (event.data as Record<string, unknown>).waitMs)).toEqual([50, 100]);
    const gaveUp = events.find((event) => event.kind === "night.gave-up");
    expect(gaveUp?.data).toMatchObject({ quickFailures: 3, last: "exit code 1" });
  }, 30_000);

  it("returns 4 beside a living supervisor and starts nothing", async () => {
    const h = createHarness();
    setPlan(h, [{ type: "wait" }]);
    const first = startSupervisor(h);
    await waitFor(() => readLines(join(h.controlDir, "pids.log")).length === 1);
    const second = startSupervisor(h);
    const result = await second.exit;
    expect(result.code).toBe(4);
    expect(second.stdout()).toContain("already supervised");
    expect(second.stdout()).toContain(String(first.child.pid));
    expect(readLines(join(h.controlDir, "runs.log"))).toHaveLength(1);
    killPid(first.child.pid ?? 0);
    await first.exit;
  }, 30_000);

  it("watches the old child after the supervisor is killed", async () => {
    const h = createHarness();
    setPlan(h, [{ type: "sleep-finish", ms: 5000 }]);
    const first = startSupervisor(h);
    await waitFor(() => readLines(join(h.controlDir, "pids.log")).length === 1);
    killPid(first.child.pid ?? 0);
    await first.exit;
    const second = startSupervisor(h);
    const result = await second.exit;
    expect(result.code).toBe(0);
    expect(readLines(join(h.controlDir, "runs.log"))).toHaveLength(1);
    const events = nightEvents(h);
    expect(events.some((event) => event.kind === "night.resumed")).toBe(true);
    const watching = events.find((event) => event.kind === "night.watching");
    expect(watching?.data).toMatchObject({ own: true });
  }, 30_000);

  it("returns 130 on SIGINT and does not restart the child", async () => {
    const h = createHarness();
    setPlan(h, [{ type: "wait" }]);
    const sup = startSupervisor(h);
    await waitFor(() => readLines(join(h.controlDir, "pids.log")).length === 1);
    killPid(sup.child.pid ?? 0, "SIGINT");
    const result = await sup.exit;
    expect(result.code).toBe(130);
    expect(readLines(join(h.controlDir, "runs.log"))).toHaveLength(1);
    const stopped = nightEvents(h).find((event) => event.kind === "night.stopped");
    expect(stopped?.data).toMatchObject({ signal: "SIGINT" });
  }, 30_000);

  it("returns 2 for a leftover STOP file and leaves no current shift", async () => {
    const h = createHarness();
    mkdirSync(h.stateDir, { recursive: true });
    writeFileSync(join(h.stateDir, "STOP"), "stop\n");
    const sup = startSupervisor(h);
    const result = await sup.exit;
    expect(result.code).toBe(2);
    expect(sup.stdout()).toContain("STOP");
    expect(existsSync(join(h.runsDir, "current-shift.json"))).toBe(false);
    expect(readLines(join(h.controlDir, "runs.log"))).toHaveLength(0);
  }, 30_000);

  it("returns 21 with --continue when there is no saved night", async () => {
    const h = createHarness();
    const sup = startSupervisor(h, { continueOnly: true });
    const result = await sup.exit;
    expect(result.code).toBe(21);
    expect(sup.stdout()).toContain("no unfinished night");
  }, 30_000);

  it("returns 20 with --continue when the night really finished", async () => {
    const h = createHarness();
    setPlan(h, [{ type: "finish" }]);
    const first = startSupervisor(h);
    expect((await first.exit).code).toBe(0);
    const sup = startSupervisor(h, { continueOnly: true });
    const result = await sup.exit;
    expect(result.code).toBe(20);
    expect(sup.stdout()).toContain("no unfinished night");
  }, 30_000);

  it("waits for a foreign lock owner and never signals it", async () => {
    const h = createHarness();
    setPlan(h, [{ type: "finish" }]);
    const lockUrl = new URL("../src/lock.ts", import.meta.url).href;
    const foreignScript = join(h.root, "foreign.mjs");
    writeFileSync(
      foreignScript,
      `import { acquireStateLock } from ${JSON.stringify(lockUrl)};\n` +
        `const lock = acquireStateLock(process.argv[2]);\n` +
        `process.stdout.write("locked\\n");\n` +
        `setInterval(() => {}, 1000);\n`
    );
    const foreign = spawn(process.execPath, [foreignScript, h.stateDir], {
      stdio: ["ignore", "pipe", "pipe"]
    });
    processes.push(foreign);
    await new Promise<void>((resolve) => {
      foreign.stdout?.on("data", (chunk) => {
        if (String(chunk).includes("locked")) resolve();
      });
    });
    const sup = startSupervisor(h);
    await waitFor(() => nightEvents(h).some((event) => event.kind === "night.watching"));
    expect(foreign.exitCode).toBeNull();
    killPid(foreign.pid ?? 0);
    const result = await sup.exit;
    expect(result.code).toBe(0);
    const watching = nightEvents(h).find((event) => event.kind === "night.watching");
    expect(watching?.data).toMatchObject({ own: false, stateDir: h.stateDir });
  }, 30_000);
});
