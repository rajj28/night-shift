import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { REPORTED_BUG_RULE } from "../src/queue.ts";
import {
  checkProof,
  lastLines,
  parseNoProof,
  proofCommandFor,
  proofFileFor,
  proofFileProblems,
  proofFromLedger,
  renderBugsProven
} from "../src/proof.ts";
import type {
  CommandResult,
  Config,
  Item,
  LedgerEvent,
  Workspace,
  WorkspacePort
} from "../src/types.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function splitCommand(command: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  let hasToken = false;
  for (const char of command) {
    if (char === '"') {
      inQuotes = !inQuotes;
      hasToken = true;
      continue;
    }
    if (!inQuotes && /\s/.test(char)) {
      if (hasToken) {
        parts.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += char;
    hasToken = true;
  }
  if (hasToken) parts.push(current);
  return parts;
}

function runMomentProof(script: string, file = "src/test/moment/slow.js") {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-proof-"));
  dirs.push(dir);
  mkdirSync(join(dir, "scripts"));
  writeFileSync(join(dir, "scripts", "test.js"), script);
  const config = loadConfig(join(process.cwd(), "night-shift.config.json"));
  const command = proofCommandFor(config.proof!, file);
  const [program, ...args] = splitCommand(command);
  const result = spawnSync(program ?? "node", args, { cwd: dir, encoding: "utf8" });
  return { dir, status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function makeConfig(proofRules = ["javascript:S1481"]): Config {
  return {
    target: { owner: "rajj28", repo: "moment", branch: "develop" },
    github: { apiUrl: "https://api.github.com" },
    sonar: {
      hostUrl: "https://sonarcloud.io",
      organization: "rajj28",
      projectKey: "rajj28_moment",
      scan: "automatic"
    },
    commands: { test: "npm test", lint: "npm run lint" },
    rules: { allow: proofRules, include: ["src/lib/"], exclude: [] },
    limits: { retries: 2, maxChangedLines: 200, itemTimeoutMs: 5000, nightHours: 8 },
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
    proof: {
      rules: proofRules,
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test and assert."
    },
    paths: { stateDir: "state", runsDir: "runs", worktreesDir: ".worktrees", targetDir: "../moment-fork" }
  };
}

function makeItem(overrides: Partial<Item> = {}): Item {
  return {
    id: "javascript-s1481-src-lib-a-js",
    rule: "javascript:S1481",
    file: "src/lib/a.js",
    issueKeys: ["key-1"],
    messages: [{ line: 1, message: "unused variable" }],
    status: "active",
    attempts: 1,
    ...overrides
  };
}

const ASSERTION_FAILURE = "AssertionError: expected 1 to equal 2\n1 failing";

class FakeProofWorkspace implements WorkspacePort {
  calls: string[] = [];
  exists = true;
  oldResult: CommandResult = { exitCode: 1, stdout: ASSERTION_FAILURE, stderr: "", timedOut: false };
  oldResults: CommandResult[] = [];
  newResult: CommandResult = { exitCode: 0, stdout: "new passed", stderr: "", timedOut: false };
  copied: string[] = [];

  async prepare(item: Item): Promise<Workspace> {
    this.calls.push("prepare");
    return { itemId: item.id, branch: `night-shift/${item.id}`, path: "/tmp/item", baseBranch: "develop" };
  }

  async diff(): Promise<string> {
    return "";
  }

  async run(_item: Item, command: string): Promise<CommandResult> {
    this.calls.push(`run:${command}`);
    return { ...this.newResult };
  }

  async commit(): Promise<{ sha: string; committed: boolean }> {
    return { sha: "sha", committed: true };
  }

  async push(): Promise<{ branch: string; sha: string; pushed: boolean }> {
    return { branch: "branch", sha: "sha", pushed: true };
  }

  async cleanup(): Promise<void> {
    this.calls.push("cleanup");
  }

  async prepareProof(item: Item): Promise<Workspace> {
    this.calls.push("prepareProof");
    return {
      itemId: `${item.id}-proof`,
      branch: `proof/${item.id}`,
      path: "/tmp/proof",
      baseBranch: "develop"
    };
  }

  async copyProofFile(_item: Item, relativePath: string): Promise<void> {
    this.calls.push("copyProofFile");
    this.copied.push(relativePath);
  }

  async runProof(_item: Item, command: string): Promise<CommandResult> {
    this.calls.push(`runProof:${command}`);
    const next = this.oldResults.shift();
    return { ...(next ?? this.oldResult) };
  }

  async cleanupProof(): Promise<void> {
    this.calls.push("cleanupProof");
  }

  async proofFileExists(): Promise<boolean> {
    this.calls.push("proofFileExists");
    return this.exists;
  }
}

describe("proofFileProblems", () => {
  it("refuses reading files from disk", () => {
    for (const line of [
      "const a = readFile('x');",
      "const a = readFileSync('x');",
      "const a = createReadStream('x');",
      "const a = readdir('x');",
      "const a = readdirSync('x');",
      "const a = openSync('x');",
      "const a = readSync(fd);"
    ]) {
      expect(proofFileProblems([line]), line).not.toEqual([]);
    }
    expect(proofFileProblems(["const a = this._readFile('x');"])).toEqual([]);
  });

  it("refuses starting processes", () => {
    for (const line of [
      "const a = require('child_process');",
      "const a = execSync('x');",
      "const a = execFile('x');",
      "const a = execFileSync('x');",
      "const a = spawn('x');",
      "const a = spawnSync('x');",
      "const a = process.binding('fs');"
    ]) {
      expect(proofFileProblems([line]), line).not.toEqual([]);
    }
    expect(proofFileProblems(["const a = this._spawn('x');"])).toEqual([]);
  });

  it("refuses depending on the folder or how it was started", () => {
    for (const line of [
      "const a = __dirname;",
      "const a = __filename;",
      "const a = import.meta.url;",
      "const a = process.cwd();",
      "const a = process.env.PWD;",
      "const a = process.argv;",
      "const a = module.filename;",
      "const a = module.path;"
    ]) {
      expect(proofFileProblems([line]), line).not.toEqual([]);
    }
  });

  it("accepts a plain proof test", () => {
    expect(
      proofFileProblems([
        "import test from 'node:test';",
        "import assert from 'node:assert';"
      ])
    ).toEqual([]);
  });
});

describe("proof helpers", () => {
  it("resolves the proof file and command placeholders", () => {
    const config = makeConfig();
    const proof = config.proof!;
    expect(proofFileFor(proof, "item-1")).toBe("test/proof/item-1.test.js");
    expect(proofCommandFor(proof, "test/proof/item-1.test.js")).toBe(
      "node --test test/proof/item-1.test.js"
    );
  });

  it("parses a NO-PROOF line and ignores empty reasons", () => {
    expect(parseNoProof("fixed it\nNO-PROOF: cannot observe from outside\n")).toBe(
      "cannot observe from outside"
    );
    expect(parseNoProof("NO-PROOF:   ")).toBeNull();
    expect(parseNoProof("fixed it")).toBeNull();
  });

  it("returns the last five lines redacted", () => {
    const token = `ghp_${"a".repeat(36)}`;
    const text = ["line1", "line2", "line3", "line4", "line5", `line6 ${token}`, "line7", ""].join("\n");
    expect(lastLines(text)).toBe("line3\nline4\nline5\nline6 [redacted]\nline7");
  });
});

describe("checkProof", () => {
  it("passes when the test fails on the old code and passes on the fix", async () => {
    const config = makeConfig();
    const item = makeItem();
    const workspace = new FakeProofWorkspace();
    const token = `ghp_${"a".repeat(36)}`;
    workspace.oldResult = {
      exitCode: 1,
      stdout: [
        "AssertionError: expected 1 to equal 2",
        "1 failing",
        "line1",
        "line2",
        "line3",
        "line4",
        "line5",
        `line6 ${token}`,
        "line7"
      ].join("\n"),
      stderr: "",
      timedOut: false
    };

    const result = await checkProof({ config, item, workspace, timeoutMs: 5000 });

    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.proof).toEqual({
      file: "test/proof/javascript-s1481-src-lib-a-js.test.js",
      failedOnOld: true,
      passedOnNew: true,
      oldOutput: "line3\nline4\nline5\nline6 [redacted]\nline7"
    });
    expect(workspace.calls).toEqual([
      "proofFileExists",
      "prepareProof",
      "copyProofFile",
      "runProof:node --test test/proof/javascript-s1481-src-lib-a-js.test.js",
      "run:node --test test/proof/javascript-s1481-src-lib-a-js.test.js",
      "runProof:node --test test/proof/javascript-s1481-src-lib-a-js.test.js",
      "cleanupProof"
    ]);
    expect(workspace.copied).toEqual(["test/proof/javascript-s1481-src-lib-a-js.test.js"]);
  });

  it("fails when the test does not fail on the old code the second time", async () => {
    const config = makeConfig();
    const item = makeItem();
    const workspace = new FakeProofWorkspace();
    workspace.oldResults = [
      { exitCode: 1, stdout: ASSERTION_FAILURE, stderr: "", timedOut: false },
      { exitCode: 0, stdout: "passed the second time", stderr: "", timedOut: false }
    ];

    const result = await checkProof({ config, item, workspace, timeoutMs: 5000 });

    expect(result.ok).toBe(false);
    expect(result.findings).toEqual([
      "proof test is not repeatable: it did not fail on the old code the second time"
    ]);
    expect(workspace.calls).toContain("cleanupProof");
  });

  it("fails when the test passes on the old code", async () => {
    const config = makeConfig();
    const item = makeItem();
    const workspace = new FakeProofWorkspace();
    workspace.oldResult = { exitCode: 0, stdout: "passed", stderr: "", timedOut: false };

    const result = await checkProof({ config, item, workspace, timeoutMs: 5000 });

    expect(result.ok).toBe(false);
    expect(result.findings).toEqual(["proof test passed on the old code"]);
    expect(result.proof).toEqual({
      file: "test/proof/javascript-s1481-src-lib-a-js.test.js",
      failedOnOld: false,
      passedOnNew: false,
      oldOutput: "passed"
    });
    expect(workspace.calls).toContain("cleanupProof");
  });

  it("fails when the test fails on the new code", async () => {
    const config = makeConfig();
    const item = makeItem();
    const workspace = new FakeProofWorkspace();
    workspace.newResult = { exitCode: 1, stdout: "", stderr: "new failed", timedOut: false };

    const result = await checkProof({ config, item, workspace, timeoutMs: 5000 });

    expect(result.ok).toBe(false);
    expect(result.findings).toEqual(["proof test failed on the new code"]);
    expect(result.proof).toEqual({
      file: "test/proof/javascript-s1481-src-lib-a-js.test.js",
      failedOnOld: true,
      passedOnNew: false,
      oldOutput: ASSERTION_FAILURE
    });
    expect(workspace.calls).toContain("cleanupProof");
  });

  it("counts a timeout on the old code as failing only for S8786", async () => {
    const s8786 = makeConfig(["javascript:S8786"]);
    const s8786Item = makeItem({ id: "javascript-s8786-src-lib-a-js", rule: "javascript:S8786" });
    const s8786Workspace = new FakeProofWorkspace();
    s8786Workspace.oldResult = { exitCode: 1, stdout: "", stderr: "", timedOut: true };

    const s8786Result = await checkProof({
      config: s8786,
      item: s8786Item,
      workspace: s8786Workspace,
      timeoutMs: 5000
    });
    expect(s8786Result.ok).toBe(true);
    expect(s8786Result.proof).toMatchObject({ failedOnOld: true, passedOnNew: true });

    const other = makeConfig(["javascript:S1481"]);
    const otherWorkspace = new FakeProofWorkspace();
    otherWorkspace.oldResult = { exitCode: 1, stdout: "", stderr: "", timedOut: true };
    const otherResult = await checkProof({
      config: other,
      item: makeItem(),
      workspace: otherWorkspace,
      timeoutMs: 5000
    });
    expect(otherResult.ok).toBe(false);
    expect(otherResult.findings).toEqual(["proof test timed out on the old code"]);
    expect(otherResult.proof).toMatchObject({ failedOnOld: false, passedOnNew: false });
  });

  it("recognises an assertion failure from mocha, node:test and QUnit", async () => {
    const cases: { name: string; output: string }[] = [
      {
        name: "mocha",
        output: "  1) x\n       fails:\n\n      AssertionError: expected 1 to equal 2\n  0 passing (6ms)\n  1 failing"
      },
      {
        name: "node:test TAP",
        output: "not ok 1 - fails\n  code: 'ERR_ASSERTION'\n  name: 'AssertionError'\n# fail 1"
      },
      {
        name: "node:test spec",
        output: "✖ fails\n  AssertionError [ERR_ASSERTION]: expected 1 to equal 2\nℹ fail 1"
      },
      {
        name: "QUnit TAP",
        output: "not ok 1 x > fails\n  message: failed\n  actual  : 1\n  expected: 2\n# fail 1"
      },
      {
        name: "QUnit moment reporter",
        output: "x > fails\n    at Object.<anonymous> (test.js:2:48)\nGlobal summary:\n1 tests, 1 assertions, 1 failed tests, 1 failed assertions, 3ms"
      }
    ];
    for (const entry of cases) {
      const workspace = new FakeProofWorkspace();
      workspace.oldResult = { exitCode: 1, stdout: entry.output, stderr: "", timedOut: false };
      const result = await checkProof({
        config: makeConfig(),
        item: makeItem(),
        workspace,
        timeoutMs: 5000
      });
      expect(result.ok, entry.name).toBe(true);
    }
  });

  it("does not count a crash or a run with no tests as proof", async () => {
    const cases: { name: string; output: string; reason: string }[] = [
      {
        name: "mocha missing module",
        output: " Exception during run: Error: Cannot find module './nope.js'\n  code: 'MODULE_NOT_FOUND'",
        reason: "Cannot find module"
      },
      {
        name: "node:test missing module",
        output: "# Error: Cannot find module './nope.js'\nnot ok 1 - missing.test.js\n  code: 'ERR_TEST_FAILURE'\n# fail 1",
        reason: "Cannot find module"
      },
      {
        name: "QUnit missing module",
        output: "not ok 1 global failure\n  message: |+\n    Error: Failed to load file missing.test.js\n    Error: Cannot find module './nope.js'\nBail out! Error: Failed to load file missing.test.js\n# fail 2",
        reason: "Failed to load file"
      },
      {
        name: "mocha SyntaxError",
        output: " Exception during run: /tmp/syntax.test.js:1\nSyntaxError: Unexpected token ';'",
        reason: "SyntaxError"
      },
      {
        name: "node:test missing export",
        output: "# SyntaxError: The requested module './mod.mjs' does not provide an export named 'nope'\nnot ok 1 - missingexport.test.mjs\n# fail 1",
        reason: "does not provide an export named"
      },
      {
        name: "mocha found no tests",
        output: "  0 passing (1ms)",
        reason: "ran no tests"
      },
      {
        name: "QUnit found no tests",
        output: "TAP version 13\n  message: No tests were run.\n# pass 0",
        reason: "ran no tests"
      },
      {
        name: "node:test found no tests",
        output: "TAP version 13\n# Subtest: javascript-s1481-src-lib-a-js.test.js\nok 1 - javascript-s1481-src-lib-a-js.test.js\n# tests 1\n# pass 1\n# fail 0",
        reason: "ran no tests"
      },
      {
        name: "QUnit moment reporter thrown TypeError",
        output: "x > throws\nTypeError: Cannot read properties of null\n    at Object.<anonymous> (test.js:2:47)\nGlobal summary:\n1 tests, 1 assertions, 1 failed tests, 1 failed assertions, 3ms",
        reason: "did not fail with an assertion"
      },
      {
        name: "unclear failure",
        output: "something went wrong",
        reason: "did not fail with an assertion"
      }
    ];
    for (const entry of cases) {
      const workspace = new FakeProofWorkspace();
      workspace.oldResult = { exitCode: 1, stdout: entry.output, stderr: "", timedOut: false };
      const result = await checkProof({
        config: makeConfig(),
        item: makeItem(),
        workspace,
        timeoutMs: 5000
      });
      expect(result.ok, entry.name).toBe(false);
      expect(result.findings[0], entry.name).toContain(entry.reason);
      expect(result.proof, entry.name).toMatchObject({ failedOnOld: false, passedOnNew: false });
    }
  });

  it("carries on with a NO-PROOF reason when the test file is missing", async () => {
    const config = makeConfig();
    const item = makeItem();
    const workspace = new FakeProofWorkspace();
    workspace.exists = false;

    const result = await checkProof({
      config,
      item,
      workspace,
      codeSummary: "fixed\nNO-PROOF: cannot observe from outside",
      timeoutMs: 5000
    });

    expect(result.ok).toBe(true);
    expect(result.proof).toEqual({ noProof: "cannot observe from outside" });
    expect(workspace.calls).toEqual(["proofFileExists"]);
  });

  it("fails when the test file is missing and there is no NO-PROOF line", async () => {
    const config = makeConfig();
    const item = makeItem();
    const workspace = new FakeProofWorkspace();
    workspace.exists = false;

    const result = await checkProof({
      config,
      item,
      workspace,
      codeSummary: "fixed",
      timeoutMs: 5000
    });

    expect(result.ok).toBe(false);
    expect(result.findings[0]).toContain("missing");
    expect(result.proof).toBeUndefined();
  });

  it("refuses NO-PROOF for a reported bug", async () => {
    const config = makeConfig([REPORTED_BUG_RULE]);
    const item = makeItem({
      id: "reported-bug-3829",
      rule: REPORTED_BUG_RULE,
      issueKeys: [],
      messages: [{ line: 0, message: "isPrime returns true for a composite." }]
    });
    const workspace = new FakeProofWorkspace();
    workspace.exists = false;

    const result = await checkProof({
      config,
      item,
      workspace,
      codeSummary: "fixed\nNO-PROOF: cannot observe from outside",
      timeoutMs: 5000
    });

    expect(result.ok).toBe(false);
    expect(result.findings).toEqual(["a reported bug needs a proof test"]);
    expect(result.proof).toBeUndefined();
  });

  it("does nothing for a non-proof item", async () => {
    const config = makeConfig(["javascript:S9999"]);
    const item = makeItem();
    const workspace = new FakeProofWorkspace();

    const result = await checkProof({ config, item, workspace, timeoutMs: 5000 });

    expect(result).toEqual({ ok: true, findings: [] });
    expect(workspace.calls).toEqual([]);
  });
});

describe("moment proof command", () => {
  it("reports a QUnit assertion failure as a failed test, not a crash", async () => {
    const script = [
      'process.stderr.write("\\nx > slow\\n    at Object.<anonymous> (a.js:1:1)\\n");',
      'process.stdout.write("\\nGlobal summary:\\n1 tests, 2 assertions, 1 failed tests, 1 failed assertions, 4984ms\\n");',
      "process.exit(1);"
    ].join("\n");
    const run = runMomentProof(script);
    expect(run.status).toBe(1);
    const output = `${run.stdout}\n${run.stderr}`;
    expect(output).not.toContain("Error:");

    const workspace = new FakeProofWorkspace();
    workspace.oldResult = {
      exitCode: run.status ?? 1,
      stdout: run.stdout,
      stderr: run.stderr,
      timedOut: false
    };
    const result = await checkProof({
      config: makeConfig(),
      item: makeItem(),
      workspace,
      timeoutMs: 5000
    });
    expect(result.ok).toBe(true);
    expect(result.proof).toMatchObject({ failedOnOld: true, passedOnNew: true });
  });

  it("does not count a thrown TypeError as a proof", async () => {
    const run = runMomentProof('throw new TypeError("Cannot read properties of null");\n');
    expect(run.status).not.toBe(0);

    const workspace = new FakeProofWorkspace();
    workspace.oldResult = {
      exitCode: run.status ?? 1,
      stdout: run.stdout,
      stderr: run.stderr,
      timedOut: false
    };
    const result = await checkProof({
      config: makeConfig(),
      item: makeItem(),
      workspace,
      timeoutMs: 5000
    });
    expect(result.ok).toBe(false);
    expect(result.proof).toMatchObject({ failedOnOld: false, passedOnNew: false });
  });

  it("exits 1 when the test process is killed by a signal", () => {
    const run = runMomentProof('process.kill(process.pid, "SIGKILL");\n');
    expect(run.status).toBe(1);
  });

  it("exits 0 and passes --only=moment/<name> for a passing test", () => {
    const script = [
      'require("node:fs").writeFileSync("argv.json", JSON.stringify(process.argv.slice(2)));',
      "process.exit(0);"
    ].join("\n");
    const run = runMomentProof(script, "src/test/moment/slow.js");
    expect(run.status).toBe(0);
    const argv = JSON.parse(readFileSync(join(run.dir, "argv.json"), "utf8")) as string[];
    expect(argv).toEqual(["--only=moment/slow"]);
  });
});

describe("proof ledger helpers", () => {
  function event(overrides: Partial<LedgerEvent> = {}): LedgerEvent {
    return {
      ts: "2026-01-01T22:00:00.000Z",
      runId: "run-1",
      agent: "gatekeeper",
      kind: "step.finished",
      ...overrides
    };
  }

  it("finds a proof result in the test step data", () => {
    const events = [
      event({
        itemId: "item-1",
        attempt: 1,
        step: "test",
        data: {
          ok: true,
          proof: {
            file: "test/proof/item-1.test.js",
            failedOnOld: true,
            passedOnNew: true,
            oldOutput: "old failed"
          }
        }
      })
    ];
    expect(proofFromLedger(events, "item-1", 1)).toEqual({
      file: "test/proof/item-1.test.js",
      failedOnOld: true,
      passedOnNew: true,
      oldOutput: "old failed"
    });
    expect(proofFromLedger(events, "item-1", 2)).toBeNull();
  });

  it("finds a NO-PROOF result in the test step data", () => {
    const events = [
      event({
        itemId: "item-1",
        attempt: 1,
        step: "test",
        data: { ok: true, proof: { noProof: "cannot observe" } }
      })
    ];
    expect(proofFromLedger(events, "item-1", 1)).toEqual({ noProof: "cannot observe" });
  });

  it("renders proven bugs and items without proof, and nothing when there are none", () => {
    expect(renderBugsProven([])).toBe("");

    const events: LedgerEvent[] = [
      event({
        agent: "dispatcher",
        kind: "crew.started",
        data: { repo: "moment" }
      }),
      event({
        agent: "dispatcher",
        kind: "handoff",
        itemId: "item-1",
        attempt: 1,
        to: "investigator",
        data: {
          rule: "javascript:S2259",
          file: "src/lib/a.js",
          messages: [{ line: 1, message: "use Number" }]
        }
      }),
      event({
        itemId: "item-1",
        attempt: 1,
        step: "test",
        data: {
          ok: true,
          proof: {
            file: "test/proof/item-1.test.js",
            failedOnOld: true,
            passedOnNew: true,
            oldOutput: "old failed"
          }
        }
      }),
      event({
        itemId: "item-1",
        attempt: 1,
        step: "pr",
        data: { prNumber: 42, prUrl: "https://github.com/rajj28/moment/pull/42" }
      }),
      event({ itemId: "item-1", kind: "item.merged" }),
      event({
        agent: "dispatcher",
        kind: "handoff",
        itemId: "item-2",
        attempt: 1,
        to: "investigator",
        data: { rule: "javascript:S3923", file: "src/lib/b.js" }
      }),
      event({
        itemId: "item-2",
        attempt: 1,
        step: "test",
        data: { ok: true, proof: { noProof: "cannot observe from outside" } }
      })
    ];

    const section = renderBugsProven(events);
    expect(section).toContain("## Bugs proven");
    expect(section).toContain(
      "- moment: `src/lib/a.js` — use Number (javascript:S2259) — PR [#42](https://github.com/rajj28/moment/pull/42)"
    );
    expect(section).toContain("- moment: `src/lib/b.js` — no proof: cannot observe from outside");
  });

  it("lists a proven bug whose fix was not merged on its own line", () => {
    const events: LedgerEvent[] = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "moment" } }),
      event({
        agent: "dispatcher",
        kind: "handoff",
        itemId: "item-1",
        attempt: 1,
        to: "investigator",
        data: {
          rule: "javascript:S2259",
          file: "src/lib/a.js",
          messages: [{ line: 1, message: "use Number" }]
        }
      }),
      event({
        itemId: "item-1",
        attempt: 1,
        step: "test",
        data: {
          ok: true,
          proof: {
            file: "test/proof/item-1.test.js",
            failedOnOld: true,
            passedOnNew: true,
            oldOutput: "old failed"
          }
        }
      })
    ];
    const section = renderBugsProven(events);
    expect(section).toContain(
      "- moment: `src/lib/a.js` — use Number (javascript:S2259) — proven but not merged"
    );
  });

  it("never calls a bug proven unless both checks are in the ledger", () => {
    const events: LedgerEvent[] = [
      event({
        agent: "dispatcher",
        kind: "crew.started",
        data: { repo: "moment" }
      }),
      event({
        agent: "dispatcher",
        kind: "handoff",
        itemId: "item-1",
        attempt: 1,
        to: "investigator",
        data: { rule: "javascript:S2259", file: "src/lib/a.js" }
      }),
      event({
        itemId: "item-1",
        attempt: 1,
        step: "test",
        data: {
          ok: false,
          findings: ["proof test failed on the new code"],
          proof: {
            file: "test/proof/item-1.test.js",
            failedOnOld: true,
            passedOnNew: false,
            oldOutput: "old failed"
          }
        }
      })
    ];

    const section = renderBugsProven(events);
    expect(section).not.toContain("PR");
    expect(section).toContain("- moment: `src/lib/a.js` — no proof: proof test failed on the new code");
  });

  it("takes the repo from the PR link when the ledger has no repo field", () => {
    const events: LedgerEvent[] = [
      event({
        agent: "dispatcher",
        kind: "handoff",
        itemId: "item-1",
        attempt: 1,
        to: "investigator",
        data: { rule: "javascript:S2259", file: "src/lib/a.js" }
      }),
      event({
        itemId: "item-1",
        attempt: 1,
        step: "test",
        data: {
          ok: true,
          proof: {
            file: "test/proof/item-1.test.js",
            failedOnOld: true,
            passedOnNew: true,
            oldOutput: "old failed"
          }
        }
      }),
      event({
        itemId: "item-1",
        attempt: 1,
        step: "pr",
        data: { prNumber: 7, prUrl: "https://github.com/rajj28/knex/pull/7" }
      })
    ];
    expect(renderBugsProven(events)).toContain("- knex: `src/lib/a.js`");
  });
});
