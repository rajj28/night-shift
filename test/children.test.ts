import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { reapOrphans, recordChildrenIn, runTracked } from "../src/children.ts";
import { processIdentity } from "../src/process-id.ts";
import { writeJsonAtomic } from "../src/store.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-children-"));
  dirs.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await sleep(20);
  }
}

async function waitForJson<T>(path: string, timeoutMs: number): Promise<T> {
  await waitFor(() => existsSync(path), timeoutMs);
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function waitForExit(child: ChildProcess): Promise<void> {
  return new Promise((resolveExit) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveExit();
      return;
    }
    child.once("exit", () => resolveExit());
  });
}

function killGroupPid(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group may already be gone.
  }
}

function killPid(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // The process may already be gone.
  }
}

function writeFakeProgram(root: string): string {
  const path = join(root, "fake-program.mjs");
  writeFileSync(
    path,
    `import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";

const logFile = process.env.CHILD_LOG;
const pidFile = process.env.CHILD_PIDS;
const isGrandchild = process.argv.includes("--grandchild");

function tick(label) {
  if (logFile) appendFileSync(logFile, label + " " + process.pid + "\\n");
}

if (isGrandchild) {
  setInterval(() => tick("grandchild"), 50);
} else {
  const grandchild = spawn(process.execPath, [process.argv[1], "--grandchild"], {
    stdio: "inherit"
  });
  if (pidFile) {
    writeFileSync(pidFile, JSON.stringify({ child: process.pid, grandchild: grandchild.pid }));
  }
  setInterval(() => tick("child"), 50);
}
`
  );
  return path;
}

function writeRunner(root: string): string {
  const path = join(root, "runner.mjs");
  const childrenUrl = pathToFileURL(resolve(process.cwd(), "src/children.ts")).href;
  writeFileSync(
    path,
    `import { recordChildrenIn, runTracked } from ${JSON.stringify(childrenUrl)};

recordChildrenIn(process.env.STATE_DIR);
const result = await runTracked(process.execPath, [process.env.FAKE_PROGRAM], {
  cwd: process.env.CWD,
  timeoutMs: 60000
});
process.exit(result.exitCode);
`
  );
  return path;
}

describe("children", () => {
  afterEach(() => {
    recordChildrenIn(null);
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("reaps an orphaned child and its grandchild after the parent is SIGKILLed", async () => {
    const root = tempDir();
    const stateDir = join(root, "state");
    const logFile = join(root, "ticks.log");
    const pidFile = join(root, "pids.json");
    const fakeProgram = writeFakeProgram(root);
    const runner = writeRunner(root);
    const nodeChild = spawn(process.execPath, [runner], {
      env: {
        ...process.env,
        STATE_DIR: stateDir,
        FAKE_PROGRAM: fakeProgram,
        CWD: root,
        CHILD_LOG: logFile,
        CHILD_PIDS: pidFile
      },
      stdio: "ignore"
    });
    let childPid: number | undefined;
    let grandchildPid: number | undefined;
    try {
      const pids = await waitForJson<{ child: number; grandchild: number }>(pidFile, 5000);
      childPid = pids.child;
      grandchildPid = pids.grandchild;
      const recordPath = join(stateDir, "children", `${childPid}.json`);
      await waitFor(() => existsSync(recordPath), 5000);
      await waitFor(
        () => processIdentity(childPid!) !== null && processIdentity(grandchildPid!) !== null,
        5000
      );
      await waitFor(() => existsSync(logFile), 2000);
      const sizeBefore = statSync(logFile).size;
      await waitFor(() => statSync(logFile).size > sizeBefore, 2000);

      const exited = waitForExit(nodeChild);
      process.kill(nodeChild.pid!, "SIGKILL");
      await exited;

      expect(processIdentity(childPid)).not.toBeNull();
      expect(processIdentity(grandchildPid)).not.toBeNull();
      const sizeAfterKill = statSync(logFile).size;
      await sleep(200);
      expect(statSync(logFile).size).toBeGreaterThan(sizeAfterKill);

      const result = await reapOrphans(stateDir, { waitMs: 5000 });
      expect(result.killed).toBe(1);
      await waitFor(
        () => processIdentity(childPid!) === null && processIdentity(grandchildPid!) === null,
        2000
      );
      expect(existsSync(recordPath)).toBe(false);
      const sizeAfterReap = statSync(logFile).size;
      await sleep(200);
      expect(statSync(logFile).size).toBe(sizeAfterReap);
    } finally {
      if (nodeChild.exitCode === null && nodeChild.signalCode === null) {
        try {
          process.kill(nodeChild.pid!, "SIGKILL");
        } catch {
          // The process may already be gone.
        }
      }
      killGroupPid(childPid);
      killPid(grandchildPid);
    }
  }, 30_000);

  it("does not kill a live process when the record startTime differs and removes the record", async () => {
    const root = tempDir();
    const stateDir = join(root, "state");
    const live = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore"
    });
    const pid = live.pid!;
    try {
      const identity = processIdentity(pid);
      expect(identity).not.toBeNull();
      const recordPath = join(stateDir, "children", `${pid}.json`);
      writeJsonAtomic(recordPath, {
        pid,
        startTime: `${identity!.startTime}9`,
        bootId: identity!.bootId,
        program: "node"
      });
      const result = await reapOrphans(stateDir, { waitMs: 1000 });
      expect(result.killed).toBe(0);
      expect(processIdentity(pid)).not.toBeNull();
      expect(existsSync(recordPath)).toBe(false);
    } finally {
      killGroupPid(pid);
    }
  }, 30_000);

  it("does not kill when the record has no startTime or bootId and removes the record", async () => {
    const root = tempDir();
    const stateDir = join(root, "state");
    const live = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore"
    });
    const pid = live.pid!;
    try {
      const identity = processIdentity(pid);
      expect(identity).not.toBeNull();
      const recordPath = join(stateDir, "children", `${pid}.json`);
      writeJsonAtomic(recordPath, {
        pid,
        startTime: null,
        bootId: identity!.bootId,
        program: "node"
      });
      const result = await reapOrphans(stateDir, { waitMs: 1000 });
      expect(result.killed).toBe(0);
      expect(processIdentity(pid)).not.toBeNull();
      expect(existsSync(recordPath)).toBe(false);
    } finally {
      killGroupPid(pid);
    }
  }, 30_000);

  it("kills the grandchild on timeout and resolves", async () => {
    const root = tempDir();
    const stateDir = join(root, "state");
    const logFile = join(root, "ticks.log");
    const pidFile = join(root, "pids.json");
    const fakeProgram = writeFakeProgram(root);
    recordChildrenIn(stateDir);
    let childPid: number | undefined;
    let grandchildPid: number | undefined;
    try {
      const result = await runTracked(process.execPath, [fakeProgram], {
        cwd: root,
        timeoutMs: 4000,
        env: { ...process.env, CHILD_LOG: logFile, CHILD_PIDS: pidFile }
      });
      expect(result.timedOut).toBe(true);
      expect(result.exitCode).toBe(1);
      const pids = JSON.parse(readFileSync(pidFile, "utf8")) as {
        child: number;
        grandchild: number;
      };
      childPid = pids.child;
      grandchildPid = pids.grandchild;
      await waitFor(
        () => processIdentity(childPid!) === null && processIdentity(grandchildPid!) === null,
        2000
      );
      expect(existsSync(join(stateDir, "children", `${childPid}.json`))).toBe(false);
    } finally {
      recordChildrenIn(null);
      killGroupPid(childPid);
      killPid(grandchildPid);
    }
  }, 30_000);

  it("kills children and exits by SIGTERM when the node process receives SIGTERM", async () => {
    const root = tempDir();
    const stateDir = join(root, "state");
    const logFile = join(root, "ticks.log");
    const pidFile = join(root, "pids.json");
    const fakeProgram = writeFakeProgram(root);
    const runner = writeRunner(root);
    const nodeChild = spawn(process.execPath, [runner], {
      env: {
        ...process.env,
        STATE_DIR: stateDir,
        FAKE_PROGRAM: fakeProgram,
        CWD: root,
        CHILD_LOG: logFile,
        CHILD_PIDS: pidFile
      },
      stdio: "ignore"
    });
    let childPid: number | undefined;
    let grandchildPid: number | undefined;
    try {
      const pids = await waitForJson<{ child: number; grandchild: number }>(pidFile, 5000);
      childPid = pids.child;
      grandchildPid = pids.grandchild;
      await waitFor(() => existsSync(join(stateDir, "children", `${childPid}.json`)), 5000);
      const exited = waitForExit(nodeChild);
      process.kill(nodeChild.pid!, "SIGTERM");
      await exited;
      expect(nodeChild.signalCode).toBe("SIGTERM");
      await waitFor(
        () => processIdentity(childPid!) === null && processIdentity(grandchildPid!) === null,
        2000
      );
    } finally {
      if (nodeChild.exitCode === null && nodeChild.signalCode === null) {
        try {
          process.kill(nodeChild.pid!, "SIGKILL");
        } catch {
          // The process may already be gone.
        }
      }
      killGroupPid(childPid);
      killPid(grandchildPid);
    }
  }, 30_000);

  it("keeps the result behaviour for missing programs, non-zero exits and normal output", async () => {
    const root = tempDir();
    const missing = await runTracked("definitely-not-a-program-xyz", [], {
      cwd: root,
      timeoutMs: 5000
    });
    expect(missing.exitCode).toBe(1);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toContain("ENOENT");
    expect(missing.timedOut).toBe(false);

    const failed = await runTracked(
      process.execPath,
      ["-e", "process.stderr.write('bad'); process.exit(3)"],
      { cwd: root, timeoutMs: 5000 }
    );
    expect(failed.exitCode).toBe(3);
    expect(failed.stderr).toBe("bad");
    expect(failed.timedOut).toBe(false);

    const silent = await runTracked(process.execPath, ["-e", "process.exit(2)"], {
      cwd: root,
      timeoutMs: 5000
    });
    expect(silent.exitCode).toBe(2);
    expect(silent.stderr).toBe("");
    expect(silent.timedOut).toBe(false);

    const ok = await runTracked(
      process.execPath,
      ["-e", "process.stdout.write('hello'); process.stderr.write('err')"],
      { cwd: root, timeoutMs: 5000 }
    );
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toBe("hello");
    expect(ok.stderr).toBe("err");
    expect(ok.timedOut).toBe(false);

    const tooMuch = await runTracked(
      process.execPath,
      ["-e", "process.stdout.write('x'.repeat(100))"],
      { cwd: root, timeoutMs: 5000, maxBuffer: 10 }
    );
    expect(tooMuch.exitCode).toBe(1);
    expect(tooMuch.stdout).toBe("x".repeat(10));
    expect(tooMuch.stderr).toContain("maxBuffer");
    expect(tooMuch.timedOut).toBe(false);
  }, 30_000);
});
