import { describe, expect, it } from "vitest";
import {
  buildMorningReport,
  buildStory,
  buildStoryFromContext,
  combineStoryContexts,
  formatAttempts,
  formatMessageCounts,
  noWorkStory,
  plainStepName,
  renderLessonEntries,
  ruleMeaning,
  shortenDetail,
  storyContext
} from "../src/story.ts";
import type { LedgerEvent } from "../src/types.ts";

function event(overrides: Partial<LedgerEvent> = {}): LedgerEvent {
  return {
    ts: "2026-01-01T22:00:00.000Z",
    runId: "run-1",
    agent: "gatekeeper",
    kind: "step.started",
    ...overrides
  };
}

function handoff(itemId: string, rule: string, file: string, messages: { line: number; message: string }[] = []): LedgerEvent {
  return event({
    agent: "dispatcher",
    kind: "handoff",
    itemId,
    attempt: 1,
    to: "investigator",
    data: { rule, file, messages }
  });
}

function goodNight(): LedgerEvent[] {
  const events: LedgerEvent[] = [
    event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } })
  ];
  for (let index = 1; index <= 3; index += 1) {
    events.push(handoff(`item-${index}`, "javascript:S2259", `src/f${index}.js`, [{ line: 1, message: "use Number" }]));
    events.push(
      event({
        itemId: `item-${index}`,
        kind: "item.merged",
        data: {
          prNumber: index,
          prUrl: `https://github.com/rajj28/express/pull/${index}`,
          gateUrl: "https://sonarcloud.io/project/issues?id=rajj28_express"
        }
      })
    );
  }
  events.push(event({ ts: "2026-01-02T02:00:00.000Z", agent: "dispatcher", kind: "crew.stopped" }));
  return events;
}

describe("story helpers", () => {
  it("maps known rules and ignores unknown ones", () => {
    expect(ruleMeaning("javascript:S2259")).toBe(
      "a value that SonarQube flagged as possibly null or undefined is now checked before use"
    );
    expect(ruleMeaning("S930")).toBe("arguments SonarQube flagged as extra were removed from a call");
    expect(ruleMeaning("javascript:S3403")).toBe(
      "a strict comparison that SonarQube flagged as always having the same result was rewritten"
    );
    expect(ruleMeaning("javascript:S3923")).toBe(
      "an if/else that SonarQube flagged as having identical branches was simplified"
    );
    expect(ruleMeaning("javascript:S6861")).toBe(
      "an exported variable is now declared with const instead of let or var"
    );
    expect(ruleMeaning("javascript:S7737")).toBe("a default parameter no longer uses an object literal");
    expect(ruleMeaning("javascript:S2310")).toBe(
      "a loop that SonarQube flagged as changing its counter inside the body was rewritten"
    );
    expect(ruleMeaning("javascript:S6324")).toBe(
      "a regular expression that SonarQube flagged as containing raw control characters was rewritten"
    );
    expect(ruleMeaning("javascript:S8786")).toBe(
      "a regular expression that SonarQube flagged as possibly slow on long input was rewritten"
    );
    expect(ruleMeaning("javascript:S9999")).toBeNull();
  });

  it("uses plain step names", () => {
    expect(plainStepName("code")).toBe("writing the fix");
    expect(plainStepName("gate")).toBe("SonarQube gate");
    expect(plainStepName("push")).toBe("push");
  });

  it("shortens shas, collapses whitespace and cuts long details", () => {
    const sha = "a".repeat(40);
    expect(shortenDetail(`failed at ${sha}\n  next`)).toBe("failed at aaaaaaa next");
    const long = shortenDetail("x".repeat(301));
    expect(long.endsWith("… (full text in ledger.jsonl)")).toBe(true);
    expect(long.length).toBeLessThan(340);
  });

  it("formats attempts and message counts", () => {
    expect(formatAttempts([2, 3])).toBe("attempts 2 and 3");
    expect(formatAttempts([1])).toBe("attempt 1");
    const counts = formatMessageCounts(["a", "a", "b", "c", "d"]);
    expect(counts).toContain('"a" ×2');
    expect(counts).toContain("and 1 more");
  });

  it("drops infrastructure lessons and duplicates but keeps success lessons", () => {
    const entries = renderLessonEntries([
      event({ kind: "lesson.saved", data: { rule: "javascript:S2259", file: "src/a.js", step: "code", reason: "network error ECONNRESET", kind: "failure" } }),
      event({ kind: "lesson.saved", data: { rule: "javascript:S2259", file: "src/a.js", step: "code", reason: "same reason", kind: "failure" } }),
      event({ kind: "lesson.saved", data: { rule: "javascript:S2259", file: "src/b.js", step: "code", reason: "same reason", kind: "failure" } }),
      event({ kind: "lesson.saved", data: { rule: "javascript:S2259", file: "src/c.js", step: "merge", reason: "network error ECONNRESET", kind: "success" } })
    ]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toBe("- `src/a.js` (writing the fix): same reason");
    expect(entries[1]).toBe("- `src/c.js` (merge): network error ECONNRESET");
  });
});

describe("buildMorningReport", () => {
  it("writes a good night with three merges", () => {
    const markdown = buildMorningReport(goodNight(), "run-1");
    expect(markdown).toContain(
      "The crew worked on express and picked up 3 jobs and merged all 3. It fixed no real bugs and made 3 tidy-ups. Nothing is waiting for you."
    );
    expect(markdown).toContain("## Tidy-ups");
    expect(markdown).toContain("These keep the behaviour the same. They fix no bug.");
    expect(markdown).toContain(
      "- **A value that SonarQube flagged as possibly null or undefined is now checked before use.** (3 tidy-ups)"
    );
    expect(markdown).toContain(
      "  - PR [#1](https://github.com/rajj28/express/pull/1) — express: `src/f1.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_express)). SonarQube said: \"use Number\"."
    );
    expect(markdown).toContain("- Merged: 3");
    expect(markdown).toContain("- Real bugs fixed: 0");
    expect(markdown).toContain("- Reported by users: 0");
    expect(markdown).toContain("- Tidy-ups: 3");
    expect(markdown).toContain("- SonarQube looks wrong: 0");
    expect(markdown).toContain("- Needs you: 0");
    expect(markdown).not.toContain("None recorded.");
  });

  it("opens with nothing merged and groups two gate timeouts", () => {
    const events = [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js", [{ line: 1, message: "use Number" }]),
      event({ itemId: "item-1", attempt: 1, step: "gate", kind: "step.finished", data: { ok: false, findings: ["no SonarQube check run found"] } }),
      event({ itemId: "item-1", attempt: 2, step: "gate", kind: "step.finished", data: { ok: false, findings: ["no SonarQube check run found"] } }),
      event({ itemId: "item-1", kind: "item.needs-you", data: { reason: "SonarQube never reported", repro: "node src/cli.ts resume run-1" } }),
      event({ ts: "2026-01-01T23:00:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ];
    const markdown = buildMorningReport(events, "run-1");
    const story = buildStory(events);
    expect(story.startsWith("Nothing was merged")).toBe(true);
    expect(story).not.toMatch(/success|great|all good|well done/i);
    expect(story).toContain("picked up 1 job and handed it to you");
    expect(markdown).toContain("- `src/a.js` — handed to you after 2 attempts");
    expect(markdown).toContain("  - attempts 1 and 2, SonarQube gate: no SonarQube check run found.");
    expect(markdown).toContain("handed to you");
    expect(markdown).toContain("- `src/a.js` — SonarQube never reported. SonarQube said: \"use Number\".");
    expect(markdown).toContain(
      "  - Rule javascript:S2259, left for a human. The crew will not pick it up again in this run."
    );
    expect(markdown).not.toContain("cli.ts resume");
    expect(markdown).not.toContain("None recorded.");
  });

  it("reports a failure that was later merged", () => {
    const events = [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S7773", "src/a.js", [{ line: 1, message: "use Number" }]),
      event({ itemId: "item-1", attempt: 1, step: "test", kind: "step.finished", data: { ok: false, error: "npm test exited 1" } }),
      event({ itemId: "item-1", attempt: 2, step: "code", kind: "step.started" }),
      event({ itemId: "item-1", kind: "item.merged", data: { prNumber: 4, prUrl: "https://github.com/rajj28/express/pull/4", gateUrl: "https://sonarcloud.io/project/issues?id=rajj28_express" } }),
      event({ ts: "2026-01-01T23:00:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain("- `src/a.js` — merged in the end (#4) on attempt 2");
    expect(markdown).toContain("  - attempt 1, tests: npm test exited 1. The crew tried again.");
    expect(markdown).toContain("PR [#4](https://github.com/rajj28/express/pull/4)");
    expect(markdown).toContain("1 step failed along the way and was sorted out; nothing is waiting for you.");
  });

  it("says the ledger does not show the shift ending", () => {
    const events = [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({ itemId: "item-1", attempt: 1, step: "code", kind: "step.started" }),
      event({ itemId: "item-1", attempt: 1, step: "code", kind: "step.finished", data: { ok: true } })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain("the ledger does not show the shift ending, so this may not be the whole story.");
    expect(markdown).not.toContain("Nothing is waiting for you");
    expect(markdown).toContain("unfinished: last recorded step was writing the fix");
    expect(markdown).toContain("- Merged: 0");
    expect(markdown).toContain("- Needs you: 0");
    expect(markdown).toContain("- Crashes survived: 0");
  });

  it("says only that an empty ledger has no story", () => {
    const markdown = buildMorningReport([], "run-empty");
    expect(markdown).toContain("The ledger is empty, so there is no story to tell.");
    expect(markdown).toContain("- Merged: not recorded");
    expect(markdown).not.toContain("None recorded.");
    expect(markdown).not.toContain("## Merged");
  });

  it("keeps proven but not merged separate and stops nothing waiting", () => {
    const events = [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "moment" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({
        itemId: "item-1",
        attempt: 1,
        step: "test",
        kind: "step.finished",
        data: { ok: true, proof: { file: "test/proof/item-1.test.js", failedOnOld: true, passedOnNew: true, oldOutput: "old failed" } }
      }),
      event({ ts: "2026-01-01T23:00:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain("## Real bugs fixed");
    expect(markdown).toContain("None tonight.");
    expect(markdown).not.toContain("Nothing is waiting for you");
    expect(markdown).toContain("1 fix is proven but not merged.");
  });

  it("gives the same text for the same ledger twice", () => {
    const events = goodNight();
    expect(buildMorningReport(events, "run-1")).toBe(buildMorningReport(events, "run-1"));
  });
});

describe("merged grouping", () => {
  it("groups by rule meaning, labels unknown rules and leaves no-rule items plain", () => {
    const events = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S7773", "src/a.js", [{ line: 1, message: "Prefer `Number.NaN` over `NaN`." }]),
      handoff("item-2", "javascript:S7773", "src/b.js", [{ line: 2, message: "use Number" }]),
      handoff("item-3", "javascript:S1234", "src/c.js"),
      handoff("item-4", "", "src/d.js"),
      event({
        itemId: "item-1",
        attempt: 1,
        step: "test",
        kind: "step.finished",
        data: { ok: true, proof: { file: "test/proof/item-1.test.js", failedOnOld: true, passedOnNew: true, oldOutput: "old failed" } }
      }),
      event({
        itemId: "item-2",
        attempt: 1,
        step: "test",
        kind: "step.finished",
        data: { ok: true, proof: { noProof: "cannot observe" } }
      }),
      event({
        itemId: "item-3",
        attempt: 1,
        step: "test",
        kind: "step.finished",
        data: { ok: true, proof: { file: "test/proof/item-3.test.js", failedOnOld: false, passedOnNew: false, oldOutput: "passed" } }
      }),
      event({ itemId: "item-1", kind: "item.merged", data: { prNumber: 4, prUrl: "https://github.com/rajj28/express/pull/4", gateUrl: "https://sonarcloud.io/project/issues?id=rajj28_express" } }),
      event({ itemId: "item-2", kind: "item.merged", data: { prNumber: 5, prUrl: "https://github.com/rajj28/express/pull/5" } }),
      event({ itemId: "item-3", kind: "item.merged", data: { prNumber: 6, prUrl: "https://github.com/rajj28/express/pull/6", gateUrl: "https://sonarcloud.io/project/issues?id=rajj28_express" } }),
      event({ itemId: "item-4", kind: "item.merged", data: { prNumber: 7, prUrl: "https://github.com/rajj28/express/pull/7", gateUrl: "https://sonarcloud.io/project/issues?id=rajj28_express" } }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain("## Real bugs fixed");
    expect(markdown).toContain(
      "- express: `src/a.js` — Prefer `Number.NaN` over `NaN`. (javascript:S7773) — PR [#4](https://github.com/rajj28/express/pull/4), [gate](https://sonarcloud.io/project/issues?id=rajj28_express)."
    );
    expect(markdown).toContain(
      "  Proof: `test/proof/item-1.test.js` fails on the old code and passes on the fix."
    );
    expect(markdown).toContain("## Tidy-ups");
    expect(markdown).toContain(
      "- **Number helpers now come from Number (Number.parseInt, Number.isNaN) instead of the old globals.** (1 tidy-up)"
    );
    expect(markdown).toContain(
      "  - PR [#5](https://github.com/rajj28/express/pull/5) — express: `src/b.js` (gate: not recorded). SonarQube said: \"use Number\"."
    );
    expect(markdown).toContain("- **Rule javascript:S1234** (1 tidy-up)");
    expect(markdown).toContain(
      "  - PR [#6](https://github.com/rajj28/express/pull/6) — express: `src/c.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_express))."
    );
    expect(markdown).toContain(
      "- PR [#7](https://github.com/rajj28/express/pull/7) — express: `src/d.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_express))."
    );
  });
});

describe("bugs proven summary", () => {
  it("counts proven and unproven fixes", () => {
    const events = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "moment" } }),
      handoff("item-1", "javascript:S2259", "src/a.js", [{ line: 1, message: "use Number" }]),
      handoff("item-2", "javascript:S3923", "src/b.js"),
      event({
        itemId: "item-1",
        attempt: 1,
        step: "test",
        kind: "step.finished",
        data: { ok: true, proof: { file: "test/proof/item-1.test.js", failedOnOld: true, passedOnNew: true, oldOutput: "old failed" } }
      }),
      event({
        itemId: "item-2",
        attempt: 1,
        step: "test",
        kind: "step.finished",
        data: { ok: true, proof: { noProof: "cannot observe" } }
      }),
      event({ itemId: "item-1", kind: "item.merged", data: { prNumber: 1, prUrl: "https://github.com/rajj28/moment/pull/1" } }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain("## Real bugs fixed");
    expect(markdown).toContain(
      "- moment: `src/a.js` — use Number (javascript:S2259) — PR [#1](https://github.com/rajj28/moment/pull/1), gate: not recorded."
    );
    expect(markdown).toContain(
      "  Proof: `test/proof/item-1.test.js` fails on the old code and passes on the fix."
    );
    expect(markdown).not.toContain("no proof: cannot observe");
  });

  it("leaves out the without-proof part when every fix was proven", () => {
    const events = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "moment" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({
        itemId: "item-1",
        attempt: 1,
        step: "test",
        kind: "step.finished",
        data: { ok: true, proof: { file: "test/proof/item-1.test.js", failedOnOld: true, passedOnNew: true, oldOutput: "old failed" } }
      }),
      event({ itemId: "item-1", kind: "item.merged", data: { prNumber: 1, prUrl: "https://github.com/rajj28/moment/pull/1" } }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain("## Real bugs fixed");
    expect(markdown).toContain(
      "  Proof: `test/proof/item-1.test.js` fails on the old code and passes on the fix."
    );
    expect(markdown).not.toContain("without proof");
  });

  it("says nothing was proven when no fix was proven", () => {
    const events = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "moment" } }),
      handoff("item-1", "javascript:S3923", "src/b.js"),
      event({
        itemId: "item-1",
        attempt: 1,
        step: "test",
        kind: "step.finished",
        data: { ok: true, proof: { noProof: "cannot observe" } }
      }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain("## Real bugs fixed");
    expect(markdown).toContain("None tonight.");
    expect(markdown).not.toContain("0 proven");
  });
});

describe("what went wrong", () => {
  it("nests failures under one bullet per item with endings and attempts", () => {
    const events = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/locale/ja.js"),
      event({ itemId: "item-1", attempt: 1, step: "code", kind: "step.finished", data: { ok: false, error: "first failure." } }),
      event({ itemId: "item-1", attempt: 2, step: "code", kind: "step.started" }),
      event({ itemId: "item-1", attempt: 2, step: "test", kind: "step.finished", data: { ok: false, findings: ["proof test passed on the old code"] } }),
      event({ itemId: "item-1", attempt: 3, step: "test", kind: "step.started" }),
      event({ itemId: "item-1", attempt: 3, step: "test", kind: "step.finished", data: { ok: false, error: "still failing" } }),
      event({ itemId: "item-1", kind: "item.needs-you", data: { reason: "gave up" } }),
      event({ itemId: "item-2", attempt: 1, step: "test", kind: "step.finished", data: { ok: false, error: "same failure" } }),
      event({ itemId: "item-2", attempt: 2, step: "test", kind: "step.finished", data: { ok: false, error: "same failure" } }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain("- `src/locale/ja.js` — handed to you after 3 attempts");
    expect(markdown).toContain("  - attempt 1, writing the fix: first failure. The crew tried again.");
    expect(markdown).toContain("  - attempt 2, tests: proof test passed on the old code. The crew tried again.");
    expect(markdown).toContain("  - attempt 3, tests: still failing.");
    expect(markdown).toContain("- `item-2` — no ending in the ledger");
    expect(markdown).toContain("  - attempts 1 and 2, tests: same failure.");
    expect(markdown).not.toContain("first failure..");
  });

  it("shortens Tirion tool logs and session errors", () => {
    const log =
      "warning: Custom provider profile ... tirion: session abc tool: read_slice ... tirion: incomplete after 40s · 17 tool calls ... warning: stopped early because the model did not produce a usable result after retrying. Completion recovery stopped: the check still fails · continue it in the session with more";
    const events = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({ itemId: "item-1", attempt: 1, step: "code", kind: "step.finished", data: { ok: false, error: log } }),
      handoff("item-2", "javascript:S2259", "src/b.js"),
      event({ itemId: "item-2", attempt: 1, step: "code", kind: "step.finished", data: { ok: false, error: "tirion: session abc tool: read_slice without the phrase" } }),
      handoff("item-3", "javascript:S2259", "src/c.js"),
      event({ itemId: "item-3", attempt: 1, step: "code", kind: "step.finished", data: { ok: false, error: '--session-id: session id "x" already names session' } }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain(
      "  - attempt 1, writing the fix: stopped early because the model did not produce a usable result after retrying. Completion recovery stopped: the check still fails."
    );
    expect(markdown).not.toContain("tirion: session");
    expect(markdown).not.toContain("tool: read_slice");
    expect(markdown).toContain(
      "  - attempt 1, writing the fix: the coding tool stopped without a finished fix (full text in ledger.jsonl)."
    );
    expect(markdown).toContain(
      "  - attempt 1, writing the fix: the coding tool refused to start because that session id was already in use."
    );
  });

  it("uses the cleaned transcript for needs-you reasons and the story", () => {
    const log =
      "tirion: session abc tool: read_slice stopped early because the model did not produce a usable result after retrying · continue it in the session with more";
    const events = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({ itemId: "item-1", kind: "item.needs-you", data: { reason: log, repro: "node src/cli.ts resume run-1" } }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain(
      "- `src/a.js` — stopped early because the model did not produce a usable result after retrying."
    );
    expect(markdown).not.toContain("tirion: session");
    expect(buildStory(events)).toContain(
      "1 job waits for you: stopped early because the model did not produce a usable result after retrying."
    );
  });

  it("adds the crash line and says when no finished step ran twice", () => {
    const events = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      event({ agent: "dispatcher", kind: "crew.resumed" }),
      event({ agent: "dispatcher", kind: "crew.resumed" }),
      event({ agent: "dispatcher", kind: "crew.resumed" }),
      event({ itemId: "item-1", attempt: 1, step: "investigate", kind: "step.finished", data: { ok: true } }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain(
      "- The crew went down 3 times and resumed from its saved state each time. No finished step ran twice."
    );
  });

  it("does not claim no step ran twice when a step did repeat", () => {
    const events = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      event({ agent: "dispatcher", kind: "crew.resumed" }),
      event({ itemId: "item-1", attempt: 1, step: "guard", kind: "step.finished", data: { ok: true } }),
      event({ itemId: "item-1", attempt: 1, step: "guard", kind: "step.finished", data: { ok: true } }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain("- The crew went down once and resumed from its saved state.");
    expect(markdown).not.toContain("No finished step ran twice.");
  });
});

describe("story", () => {
  it("uses the gate timeout sentence instead of the raw reason", () => {
    const events = [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({ itemId: "item-1", attempt: 1, step: "gate", kind: "step.finished", data: { ok: false, findings: ["SonarQube check timed out"] } }),
      event({ itemId: "item-1", attempt: 2, step: "gate", kind: "step.finished", data: { ok: false, findings: ["SonarQube check timed out"] } }),
      event({ itemId: "item-1", kind: "item.needs-you", data: { reason: "SonarQube check timed out after 10 minutes", repro: "node src/cli.ts resume run-1" } }),
      event({ itemId: "item-1", attempt: 1, step: "gate", kind: "service.waiting", data: { service: "sonar", reason: "timed out", waitMs: 1000 } }),
      event({ ts: "2026-01-01T23:00:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ];
    const story = buildStory(events);
    expect(story).toContain("The crew waited for a SonarQube check 2 times and it never came.");
    expect(story).not.toContain("SonarQube check timed out after 10 minutes");
    expect(story.split(/(?<=[.!?])\s+/).length).toBeLessThanOrEqual(4);
  });

  it("does not use the timeout sentence when something merged", () => {
    const events = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({ itemId: "item-1", kind: "item.merged", data: { prNumber: 1, prUrl: "https://github.com/rajj28/express/pull/1" } }),
      handoff("item-2", "javascript:S2259", "src/b.js"),
      event({ itemId: "item-2", attempt: 1, step: "gate", kind: "step.finished", data: { ok: false, findings: ["check timed out"] } }),
      event({ itemId: "item-2", kind: "item.needs-you", data: { reason: "gate timed out" } }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ];
    expect(buildStory(events)).not.toContain("It waited for a SonarQube check");
  });

  it("puts crashes before the short-shift line and keeps zero-merge nights to the victory lap", () => {
    const events = [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({ itemId: "item-1", kind: "item.merged", data: { prNumber: 1, prUrl: "https://github.com/rajj28/express/pull/1" } }),
      event({ ts: "2026-01-01T22:10:00.000Z", agent: "dispatcher", kind: "crew.resumed" }),
      event({ ts: "2026-01-01T22:30:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ];
    const story = buildStory(events);
    expect(story).toContain(
      "The crew went down once and clocked back in once. The crew worked for 20 minutes in all, so \"night\" is a courtesy title."
    );
    expect(story.split(/(?<=[.!?])\s+/).length).toBeLessThanOrEqual(5);
    const zeroMerge = [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({ itemId: "item-1", kind: "item.needs-you", data: { reason: "gave up" } }),
      event({ ts: "2026-01-01T22:10:00.000Z", agent: "dispatcher", kind: "crew.resumed" }),
      event({ ts: "2026-01-01T22:30:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ];
    const zeroStory = buildStory(zeroMerge);
    expect(zeroStory.startsWith("Nothing was merged, so this is a report, not a victory lap.")).toBe(true);
    expect(zeroStory).not.toContain("clocked back in");
    expect(zeroStory).not.toContain("courtesy title");
  });

  it("says steps failed along the way when every failure was on a merged item", () => {
    const events = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({ itemId: "item-1", attempt: 1, step: "test", kind: "step.finished", data: { ok: false, error: "npm test exited 1" } }),
      event({ itemId: "item-1", attempt: 2, step: "test", kind: "step.finished", data: { ok: false, error: "npm test exited 1" } }),
      event({ itemId: "item-1", kind: "item.merged", data: { prNumber: 1, prUrl: "https://github.com/rajj28/express/pull/1" } }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ];
    expect(buildStory(events)).toContain(
      "2 steps failed along the way and were sorted out; nothing is waiting for you."
    );
  });

  it("does not say steps were sorted out when something is still open", () => {
    const events = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({ itemId: "item-1", attempt: 1, step: "test", kind: "step.finished", data: { ok: false, error: "npm test exited 1" } }),
      event({ itemId: "item-1", kind: "item.merged", data: { prNumber: 1, prUrl: "https://github.com/rajj28/express/pull/1" } }),
      handoff("item-2", "javascript:S2259", "src/b.js"),
      event({ itemId: "item-2", attempt: 1, step: "test", kind: "step.finished", data: { ok: true, proof: { file: "test/proof/item-2.test.js", failedOnOld: true, passedOnNew: true, oldOutput: "old failed" } } }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ];
    const story = buildStory(events);
    expect(story).not.toContain("sorted out");
    expect(story).toContain("1 fix is proven but not merged");
  });

  it("mentions needs-you, unfinished, proven unmerged and a missing ending in one sentence", () => {
    const events = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({ itemId: "item-1", kind: "item.needs-you", data: { reason: "gave up" } }),
      handoff("item-2", "javascript:S2259", "src/b.js"),
      event({ itemId: "item-2", attempt: 1, step: "code", kind: "step.started" }),
      handoff("item-3", "javascript:S2259", "src/c.js"),
      event({ itemId: "item-3", attempt: 1, step: "test", kind: "step.finished", data: { ok: true, proof: { file: "test/proof/item-3.test.js", failedOnOld: true, passedOnNew: true, oldOutput: "old failed" } } })
    ];
    const story = buildStory(events);
    expect(story).toContain(
      "1 job waits for you: gave up; 2 jobs are unfinished; 1 fix is proven but not merged; the ledger does not show the shift ending, so this may not be the whole story."
    );
    expect(story.split(/(?<=[.!?])\s+/).length).toBeLessThanOrEqual(4);
  });

  it("says the ledger does not show the shift ending when nothing else is open", () => {
    const events = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({ itemId: "item-1", kind: "item.merged", data: { prNumber: 1, prUrl: "https://github.com/rajj28/express/pull/1" } })
    ];
    expect(buildStory(events)).toContain(
      "The ledger does not show the shift ending, so this may not be the whole story."
    );
  });

  it("omits the repo when it is missing and reads counts naturally", () => {
    const events = [
      event({ agent: "dispatcher", kind: "crew.started" }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({ itemId: "item-1", kind: "item.needs-you", data: { reason: "gave up" } }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ];
    const story = buildStory(events);
    expect(story).toContain("The crew picked up 1 job and handed it to you.");
    expect(story).not.toContain("the repo");
  });

  it("reads merged and mixed counts naturally", () => {
    const mergedAll = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      handoff("item-2", "javascript:S2259", "src/b.js"),
      handoff("item-3", "javascript:S2259", "src/c.js"),
      event({ itemId: "item-1", kind: "item.merged", data: { prNumber: 1 } }),
      event({ itemId: "item-2", kind: "item.merged", data: { prNumber: 2 } }),
      event({ itemId: "item-3", kind: "item.merged", data: { prNumber: 3 } }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ];
    expect(buildStory(mergedAll)).toContain(
      "The crew worked on express and picked up 3 jobs and merged all 3."
    );
    const mixed = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      handoff("item-2", "javascript:S2259", "src/b.js"),
      handoff("item-3", "javascript:S2259", "src/c.js"),
      handoff("item-4", "javascript:S2259", "src/d.js"),
      event({ itemId: "item-1", kind: "item.merged", data: { prNumber: 1 } }),
      event({ itemId: "item-2", kind: "item.merged", data: { prNumber: 2 } }),
      event({ itemId: "item-3", kind: "item.merged", data: { prNumber: 3 } }),
      event({ itemId: "item-4", kind: "item.needs-you", data: { reason: "gave up" } }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ];
    expect(buildStory(mixed)).toContain(
      "The crew worked on express and picked up 4 jobs: 3 merged, 1 handed to you."
    );
  });

  it("leaves a crash gap out of running time but keeps it in total time", () => {
    const events = [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      event({ ts: "2026-01-01T22:00:00.000Z", itemId: "item-1", attempt: 1, step: "code", kind: "step.started" }),
      event({ ts: "2026-01-02T00:00:00.000Z", agent: "dispatcher", kind: "crew.resumed" }),
      event({ ts: "2026-01-02T00:30:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain("- Time the crew was running: 0.50 h");
    expect(markdown).toContain("- Total time from first to last event: 2.50 h");
    expect(markdown).toContain("- Crashes survived: 1");
  });

  it("leaves the dead gap out when a base scan comes before crew.resumed", () => {
    const events = [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      event({ ts: "2026-01-01T22:00:00.000Z", itemId: "item-1", attempt: 1, step: "code", kind: "step.started" }),
      event({ ts: "2026-01-02T00:00:00.000Z", agent: "dispatcher", kind: "scan.started", data: { scanKind: "branch" } }),
      event({ ts: "2026-01-02T00:01:00.000Z", agent: "dispatcher", kind: "scan.finished", data: { scanKind: "branch", result: "success" } }),
      event({ ts: "2026-01-02T00:01:00.000Z", agent: "dispatcher", kind: "crew.resumed" }),
      event({ ts: "2026-01-02T00:30:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain("- Time the crew was running: 0.50 h");
    expect(markdown).toContain("- Total time from first to last event: 2.50 h");
  });

  it("says failed targets stopped with an error in the story", () => {
    const events = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({ itemId: "item-1", kind: "item.needs-you", data: { reason: "gave up" } }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ];
    const one = combineStoryContexts([storyContext(events)], { repos: ["express"], failedTargets: ["knex"] });
    expect(buildStoryFromContext(one)).toContain("knex stopped with an error");
    const several = combineStoryContexts([storyContext(events)], {
      repos: ["express"],
      failedTargets: ["knex", "moment"]
    });
    expect(buildStoryFromContext(several)).toContain("knex and moment stopped with errors");
  });

  it("names failed targets when no work is recorded", () => {
    expect(noWorkStory(["knex", "express"])).toBe(
      "Nothing was merged and no work is recorded. knex and express stopped with errors."
    );
    expect(noWorkStory(["knex"])).toBe("Nothing was merged and no work is recorded. knex stopped with an error.");
    expect(noWorkStory([])).toBe("No work is recorded.");
  });

  it("does not count a resume after a clean stop as a crash and leaves its gap out", () => {
    const events = [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      event({ ts: "2026-01-01T22:10:00.000Z", agent: "dispatcher", kind: "crew.stopped" }),
      event({ ts: "2026-01-02T00:10:00.000Z", agent: "dispatcher", kind: "crew.resumed" }),
      event({ ts: "2026-01-02T00:20:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain("- Time the crew was running: 0.33 h");
    expect(markdown).toContain("- Total time from first to last event: 2.33 h");
    expect(markdown).toContain("- Crashes survived: 0");
    expect(markdown).toContain("- Resumed after a clean stop: 1");
    expect(buildStory(events)).not.toContain("went down");
  });

  it("reports a failed start check that later started without counting a crash", () => {
    const events = [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.start-failed", data: { error: "network down" } }),
      event({ ts: "2026-01-02T00:00:00.000Z", agent: "dispatcher", kind: "crew.resumed" }),
      event({ ts: "2026-01-02T00:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      event({ ts: "2026-01-02T00:30:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain("- The crew could not start: network down. It started on a later try.");
    expect(markdown).toContain("- Crashes survived: 0");
    expect(markdown).toContain("- Time the crew was running: 0.50 h");
    expect(markdown).toContain("- Total time from first to last event: 2.50 h");
    expect(buildStory(events)).not.toContain("went down");
  });

  it("counts one crash when a start check fails after the crew started", () => {
    const events = [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      event({ ts: "2026-01-01T22:10:00.000Z", agent: "dispatcher", kind: "crew.start-failed", data: { error: "network down" } }),
      event({ ts: "2026-01-01T22:20:00.000Z", agent: "dispatcher", kind: "crew.resumed" }),
      event({ ts: "2026-01-01T22:30:00.000Z", agent: "dispatcher", kind: "crew.stopped" })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain("- Crashes survived: 1");
    expect(markdown).toContain("- The crew could not start: network down. It started on a later try.");
  });

  it("counts one crash and keeps the before counts when killed during the opening scan", () => {
    const events = [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "scan.started", data: { scanKind: "branch" } }),
      event({ ts: "2026-01-02T00:00:00.000Z", agent: "dispatcher", kind: "scan.started", data: { scanKind: "branch" } }),
      event({ ts: "2026-01-02T00:00:00.000Z", agent: "dispatcher", kind: "scan.finished", data: { scanKind: "branch", result: "success" } }),
      event({ ts: "2026-01-02T00:00:00.000Z", agent: "dispatcher", kind: "crew.resumed" }),
      event({
        ts: "2026-01-02T00:00:00.000Z",
        agent: "dispatcher",
        kind: "crew.started",
        data: { repo: "express", sonarBefore: 10, sonarBeforeAll: 15, sonarIssues: 10, sonarIssuesAll: 15, sonarSources: "src" }
      }),
      event({ ts: "2026-01-02T00:30:00.000Z", agent: "dispatcher", kind: "crew.stopped", data: { sonarAfter: 8, sonarAfterAll: 12 } })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain("- Crashes survived: 1");
    expect(markdown).toContain("- Open issues in src (all rules): before 15, after 12");
    expect(markdown).toContain("- Open issues in src (allowed rules only): before 10, after 8");
    expect(markdown).toContain("- Time the crew was running: 0.50 h");
    expect(markdown).toContain("- Total time from first to last event: 2.50 h");
  });

  it("says the shift stopped with an error when only a failed start check is recorded", () => {
    const events = [
      event({ ts: "2026-01-01T22:00:00.000Z", agent: "dispatcher", kind: "crew.start-failed", data: { error: "network down" } })
    ];
    const story = buildStory(events);
    expect(story).toContain("The shift stopped with an error.");
    expect(story).not.toContain("does not show the shift ending");
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain("- The crew could not start: network down.");
    expect(markdown).toContain("- Crashes survived: 0");
  });

  it("prints needs-you items with a PR and gate, or with the SonarQube finding when there is none", () => {
    const events = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S8786", "src/locale/ja.js", [{ line: 1, message: "slow regex" }]),
      event({
        itemId: "item-1",
        attempt: 1,
        step: "pr",
        kind: "step.finished",
        data: {
          prNumber: 1,
          prUrl: "https://github.com/rajj28/express/pull/1",
          gateUrl: "https://sonarcloud.io/project/issues?id=rajj28_express"
        }
      }),
      event({ itemId: "item-1", kind: "item.needs-you", data: { reason: "retries ran out", repro: "node src/cli.ts resume run-1" } }),
      handoff("item-2", "javascript:S2259", "src/a.js", [{ line: 2, message: "use Number" }]),
      event({ itemId: "item-2", kind: "item.needs-you", data: { reason: "gave up", repro: "node src/cli.ts resume run-1" } }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain(
      "- `src/locale/ja.js` — retries ran out. PR [#1](https://github.com/rajj28/express/pull/1), [gate](https://sonarcloud.io/project/issues?id=rajj28_express)."
    );
    expect(markdown).toContain(
      "  - Rule javascript:S8786, left for a human. The crew will not pick it up again in this run."
    );
    expect(markdown).toContain("- `src/a.js` — gave up. SonarQube said: \"use Number\".");
    expect(markdown).toContain(
      "  - Rule javascript:S2259, left for a human. The crew will not pick it up again in this run."
    );
    expect(markdown).not.toContain("resume run");
    expect(markdown).not.toContain("cli.ts resume");
  });

  it("omits the missing Sonar source folder from the numbers labels", () => {
    const events = [
      event({ agent: "dispatcher", kind: "crew.started", data: { sonarBefore: 5, sonarBeforeAll: 8 } }),
      event({ agent: "dispatcher", kind: "crew.stopped", data: { sonarAfter: 4, sonarAfterAll: 7 } })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain("- Open issues (all rules): before 8, after 7");
    expect(markdown).toContain("- Open issues (allowed rules only): before 5, after 4");
    expect(markdown).not.toContain("Open issues in not recorded");
  });
});

describe("real fixes, tidy-ups and false alarms", () => {
  it("reports one of each kind in order and counts them separately", () => {
    const events: LedgerEvent[] = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "moment" } }),
      event({
        agent: "dispatcher",
        kind: "handoff",
        itemId: "reported-bug-3829",
        attempt: 1,
        to: "investigator",
        data: {
          rule: "night-shift:reported-bug",
          file: "src/a.js",
          reportLabel: "Reported bug 3829: isPrime calls some large composite numbers prime",
          reportProject: "mathjs",
          messages: [{ line: 0, message: "isPrime returns true for a composite." }]
        }
      }),
      event({
        itemId: "reported-bug-3829",
        attempt: 1,
        step: "test",
        kind: "step.finished",
        data: {
          ok: true,
          proof: {
            file: "test/proof/reported-bug-3829.test.js",
            failedOnOld: true,
            passedOnNew: true,
            oldOutput: "old failed"
          }
        }
      }),
      event({
        itemId: "reported-bug-3829",
        kind: "item.merged",
        data: {
          prNumber: 1,
          prUrl: "https://github.com/rajj28/moment/pull/1",
          gateUrl: "https://sonarcloud.io/project/issues?id=rajj28_moment",
          reportLabel: "Reported bug 3829: isPrime calls some large composite numbers prime",
          reportProject: "mathjs"
        }
      }),
      handoff("item-2", "javascript:S2259", "src/b.js", [{ line: 2, message: "use Number" }]),
      event({
        itemId: "item-2",
        attempt: 1,
        step: "test",
        kind: "step.finished",
        data: {
          ok: true,
          proof: {
            file: "test/proof/item-2.test.js",
            failedOnOld: true,
            passedOnNew: true,
            oldOutput: "old failed"
          }
        }
      }),
      event({
        itemId: "item-2",
        kind: "item.merged",
        data: {
          prNumber: 2,
          prUrl: "https://github.com/rajj28/moment/pull/2",
          gateUrl: "https://sonarcloud.io/project/issues?id=rajj28_moment"
        }
      }),
      handoff("item-3", "javascript:S7773", "src/c.js", [{ line: 3, message: "use Number" }]),
      event({
        itemId: "item-3",
        attempt: 1,
        step: "test",
        kind: "step.finished",
        data: { ok: true, proof: { noProof: "cannot observe" } }
      }),
      event({
        itemId: "item-3",
        kind: "item.merged",
        data: { prNumber: 3, prUrl: "https://github.com/rajj28/moment/pull/3" }
      }),
      handoff("item-4", "javascript:S8786", "src/d.js", [{ line: 4, message: "slow regex" }]),
      event({
        itemId: "item-4",
        kind: "item.needs-you",
        data: {
          reason: "SonarQube looks wrong here: the old code is already fast",
          falseAlarm: true,
          messages: [{ line: 4, message: "slow regex" }]
        }
      }),
      handoff("item-5", "javascript:S3923", "src/e.js"),
      event({ itemId: "item-5", kind: "item.needs-you", data: { reason: "retries ran out" } }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain(
      "fixed 2 real bugs, 1 of them reported by a user, and made 1 tidy-up"
    );
    expect(markdown).toContain("SonarQube looks wrong on 1 finding");
    expect(markdown).toContain("1 job waits for you: retries ran out");
    expect(markdown).toContain("## Real bugs fixed");
    expect(markdown).toContain(
      "- Reported bug 3829: isPrime calls some large composite numbers prime — moment — PR [#1](https://github.com/rajj28/moment/pull/1), [gate](https://sonarcloud.io/project/issues?id=rajj28_moment). Reported by a user of mathjs."
    );
    expect(markdown).toContain(
      "  Proof: `test/proof/reported-bug-3829.test.js` fails on the old code and passes on the fix."
    );
    expect(markdown).toContain(
      "- moment: `src/b.js` — use Number (javascript:S2259) — PR [#2](https://github.com/rajj28/moment/pull/2), [gate](https://sonarcloud.io/project/issues?id=rajj28_moment)."
    );
    expect(markdown).toContain(
      "  Proof: `test/proof/item-2.test.js` fails on the old code and passes on the fix."
    );
    expect(markdown.indexOf("Reported bug 3829")).toBeLessThan(markdown.indexOf("src/b.js"));
    expect(markdown).toContain("## Tidy-ups");
    expect(markdown).toContain("These keep the behaviour the same. They fix no bug.");
    expect(markdown).toContain(
      "  - PR [#3](https://github.com/rajj28/moment/pull/3) — moment: `src/c.js` (gate: not recorded). SonarQube said: \"use Number\"."
    );
    expect(markdown).toContain("## SonarQube looks wrong here");
    expect(markdown).toContain(
      "The crew left this code alone. Mark each as a false positive if you agree."
    );
    expect(markdown).toContain(
      "- moment: `src/d.js:4` — slow regex — SonarQube looks wrong here: the old code is already fast"
    );
    expect(markdown).toContain("## Needs you");
    expect(markdown).toContain("- `src/e.js` — retries ran out.");
    expect(markdown).not.toContain("- `src/d.js` — SonarQube looks wrong here");
    expect(markdown).toContain("- Real bugs fixed: 2");
    expect(markdown).toContain("- Reported by users: 1");
    expect(markdown).toContain("- Tidy-ups: 1");
    expect(markdown).toContain("- SonarQube looks wrong: 1");
    expect(markdown).toContain("- Needs you: 1");
  });

  it("says none tonight and leaves out empty sections", () => {
    const events = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "moment" } }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ];
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain("## Real bugs fixed\n\nNone tonight.");
    expect(markdown).not.toContain("## Tidy-ups");
    expect(markdown).not.toContain("## SonarQube looks wrong here");
    expect(markdown).not.toContain("## Needs you");
    expect(markdown).toContain("- Real bugs fixed: 0");
    expect(markdown).toContain("- Reported by users: 0");
    expect(markdown).toContain("- Tidy-ups: 0");
    expect(markdown).toContain("- SonarQube looks wrong: 0");
  });
});

describe("endWithPeriod", () => {
  it("handles a 50,000-character trailing dot run quickly", () => {
    const events = [
      event({ agent: "dispatcher", kind: "crew.started", data: { repo: "express" } }),
      handoff("item-1", "javascript:S2259", "src/a.js"),
      event({
        itemId: "item-1",
        attempt: 1,
        step: "code",
        kind: "step.finished",
        data: { ok: false, error: `failed${".".repeat(50_000)}` }
      }),
      event({ agent: "dispatcher", kind: "crew.stopped" })
    ];
    const started = performance.now();
    const markdown = buildMorningReport(events, "run-1");
    expect(markdown).toContain("failed");
    expect(performance.now() - started).toBeLessThan(200);
  });
});
