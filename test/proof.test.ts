import { describe, expect, it } from "vitest";
import {
  checkProof,
  lastLines,
  parseNoProof,
  proofCommandFor,
  proofFileFor,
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

class FakeProofWorkspace implements WorkspacePort {
  calls: string[] = [];
  exists = true;
  oldResult: CommandResult = { exitCode: 1, stdout: "old failed", stderr: "", timedOut: false };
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
    return { ...this.oldResult };
  }

  async cleanupProof(): Promise<void> {
    this.calls.push("cleanupProof");
  }

  async proofFileExists(): Promise<boolean> {
    this.calls.push("proofFileExists");
    return this.exists;
  }
}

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
      stdout: ["line1", "line2", "line3", "line4", "line5", `line6 ${token}`, "line7"].join("\n"),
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
      "cleanupProof"
    ]);
    expect(workspace.copied).toEqual(["test/proof/javascript-s1481-src-lib-a-js.test.js"]);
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
      oldOutput: "old failed"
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

  it("does nothing for a non-proof item", async () => {
    const config = makeConfig(["javascript:S9999"]);
    const item = makeItem();
    const workspace = new FakeProofWorkspace();

    const result = await checkProof({ config, item, workspace, timeoutMs: 5000 });

    expect(result).toEqual({ ok: true, findings: [] });
    expect(workspace.calls).toEqual([]);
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
        data: { prNumber: 42, prUrl: "https://github.com/rajj28/moment/pull/42" }
      }),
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
      "- moment: `src/lib/a.js` — javascript:S2259 — PR [#42](https://github.com/rajj28/moment/pull/42)"
    );
    expect(section).toContain("- moment: `src/lib/b.js` — no proof: cannot observe from outside");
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
