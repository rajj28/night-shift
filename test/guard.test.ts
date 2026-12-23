import { describe, expect, it } from "vitest";
import { checkDiff } from "../src/guard.ts";
import type { Item, LimitsConfig, ProofConfig } from "../src/types.ts";

function item(file = "lib/foo.js"): Item {
  return {
    id: "javascript-s1481-lib-foo-js",
    rule: "javascript:S1481",
    file,
    issueKeys: ["key-1"],
    messages: [{ line: 1, message: "unused variable" }],
    status: "active",
    attempts: 1
  };
}

function limits(maxChangedLines = 10): LimitsConfig {
  return { retries: 2, maxChangedLines, itemTimeoutMs: 1000, nightHours: 8 };
}

function diffFor(file: string, added: string[] = [], removed: string[] = []): string {
  const lines = [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -1,${removed.length + 1} +1,${added.length + 1} @@`,
    " context",
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`)
  ];
  return `${lines.join("\n")}\n`;
}

function newFileDiff(file: string, added: string[]): string {
  const lines = [
    `diff --git a/${file} b/${file}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${file}`,
    `@@ -0,0 +1,${added.length} @@`,
    ...added.map((line) => `+${line}`)
  ];
  return `${lines.join("\n")}\n`;
}

function proofConfig(overrides: Partial<ProofConfig> = {}): ProofConfig {
  return {
    rules: ["javascript:S1481"],
    file: "test/proof/{id}.test.js",
    command: "node --test {file}",
    hint: "Use node:test.",
    ...overrides
  };
}

describe("checkDiff", () => {
  it("accepts a clean diff on the item's file within the limit", () => {
    const result = checkDiff(diffFor("lib/foo.js", ["const x = 1;"], ["var x = 1;"]), item(), limits());
    expect(result).toEqual({
      ok: true,
      findings: [],
      changedLines: 2,
      files: ["lib/foo.js"]
    });
  });

  it("accepts an empty diff", () => {
    expect(checkDiff("", item(), limits())).toEqual({
      ok: true,
      findings: [],
      changedLines: 0,
      files: []
    });
  });

  it("rejects a file other than the item's file", () => {
    const result = checkDiff(diffFor("lib/bar.js", ["const x = 1;"]), item(), limits());
    expect(result.ok).toBe(false);
    expect(result.files).toEqual(["lib/bar.js"]);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toContain("file outside item: lib/bar.js");
  });

  it("reports every foreign file in a multi-file diff", () => {
    const diff = `${diffFor("lib/bar.js", ["const a = 1;"])}${diffFor("lib/baz.js", ["const b = 2;"])}`;
    const result = checkDiff(diff, item(), limits());
    expect(result.ok).toBe(false);
    expect(result.files).toEqual(["lib/bar.js", "lib/baz.js"]);
    expect(result.findings.filter((finding) => finding.includes("file outside item"))).toHaveLength(2);
  });

  it("rejects more changed lines than the limit and allows exactly the limit", () => {
    const over = checkDiff(diffFor("lib/foo.js", ["a", "b"], ["c"]), item(), limits(2));
    expect(over.ok).toBe(false);
    expect(over.changedLines).toBe(3);
    expect(over.findings).toContain("changed lines 3 exceed limit 2");

    const atLimit = checkDiff(diffFor("lib/foo.js", ["a"], ["b"]), item(), limits(2));
    expect(atLimit.ok).toBe(true);
    expect(atLimit.changedLines).toBe(2);
  });

  it("rejects new .skip, .only and .todo calls", () => {
    const diff = diffFor("lib/foo.js", [
      'it.skip("x", () => {});',
      'describe.only("y", () => {});',
      'test.todo("z");'
    ]);
    const result = checkDiff(diff, item(), limits());
    expect(result.ok).toBe(false);
    expect(result.findings).toHaveLength(3);
    expect(result.findings[0]).toContain(".skip");
    expect(result.findings[1]).toContain(".only");
    expect(result.findings[2]).toContain(".todo");
  });

  it("rejects added lines that silence analysis, in any letter case", () => {
    const diff = diffFor("lib/foo.js", [
      "const a = 1; // NOSONAR",
      "/* eslint-disable no-unused-vars */",
      "// @ts-ignore",
      "// @ts-nocheck",
      "// @ts-expect-error",
      "/* istanbul ignore next */",
      "/* c8 ignore next */",
      "const b = 2; // nosonar"
    ]);
    const result = checkDiff(diff, item(), limits());
    expect(result.ok).toBe(false);
    expect(result.findings).toHaveLength(8);
    for (const finding of result.findings) {
      expect(finding).toContain("adds analysis suppression");
    }
  });

  it("allows added test declarations and assertions", () => {
    const diff = diffFor("lib/foo.js", ['it("works", () => { expect(1).toBe(1); });']);
    expect(checkDiff(diff, item(), limits()).ok).toBe(true);
  });

  it("rejects removed it(, describe(, assert and expect lines", () => {
    const diff = diffFor("lib/foo.js", [], [
      'it("x", () => {});',
      'describe("y", () => {});',
      "assert.equal(a, b);",
      "expect(a).toBe(b);"
    ]);
    const result = checkDiff(diff, item(), limits());
    expect(result.ok).toBe(false);
    expect(result.findings.filter((finding) => finding.includes("removes test declaration"))).toHaveLength(2);
    expect(result.findings.filter((finding) => finding.includes("removes assertion"))).toHaveLength(2);
  });

  it("allows removing a skipped test", () => {
    const diff = diffFor("lib/foo.js", [], ['it.skip("x", () => {});']);
    expect(checkDiff(diff, item(), limits()).ok).toBe(true);
  });

  it("rejects changes to config files, package.json and lockfiles", () => {
    const protectedFiles = [
      "package.json",
      "package-lock.json",
      "npm-shrinkwrap.json",
      "yarn.lock",
      "pnpm-lock.yaml",
      "bun.lockb",
      "tsconfig.json",
      "jsconfig.json",
      "vitest.config.ts",
      "eslint.config.js",
      ".eslintrc.json",
      ".prettierrc",
      ".env.example",
      "sonar-project.properties",
      ".github/workflows/ci.yml"
    ];
    for (const file of protectedFiles) {
      const result = checkDiff(diffFor(file, ["const x = 1;"]), item(file), limits());
      expect(result.ok, file).toBe(false);
      expect(result.findings, file).toContain(`protected config file changed: ${file}`);
    }
  });

  it("returns every reason at once", () => {
    const diff = [
      diffFor("lib/foo.js", ['it.skip("x", () => {});', "a", "b"], ["expect(a).toBe(b);"]),
      diffFor("package.json", ["{}"])
    ].join("");
    const result = checkDiff(diff, item(), limits(2));
    expect(result.ok).toBe(false);
    expect(result.findings.some((finding) => finding.includes("file outside item: package.json"))).toBe(true);
    expect(result.findings.some((finding) => finding.includes("protected config file changed: package.json"))).toBe(true);
    expect(result.findings.some((finding) => finding.includes("changed lines"))).toBe(true);
    expect(result.findings.some((finding) => finding.includes("adds .skip/.only/.todo"))).toBe(true);
    expect(result.findings.some((finding) => finding.includes("removes assertion"))).toBe(true);
  });

  it("handles new and deleted files with /dev/null headers", () => {
    const added = [
      "diff --git a/lib/new.js b/lib/new.js",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/lib/new.js",
      "@@ -0,0 +1,1 @@",
      "+const x = 1;"
    ].join("\n");
    const addedResult = checkDiff(added, item("lib/new.js"), limits());
    expect(addedResult).toEqual({ ok: true, findings: [], changedLines: 1, files: ["lib/new.js"] });

    const deleted = [
      "diff --git a/lib/old.js b/lib/old.js",
      "deleted file mode 100644",
      "--- a/lib/old.js",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      "-const x = 1;"
    ].join("\n");
    const deletedResult = checkDiff(deleted, item("lib/old.js"), limits());
    expect(deletedResult.ok).toBe(false);
    expect(deletedResult.findings).toContain("deletes the item file: lib/old.js");
    expect(deletedResult.changedLines).toBe(1);
    expect(deletedResult.files).toEqual(["lib/old.js"]);
  });

  it("treats hunk content that looks like a header as content", () => {
    const diff = diffFor("lib/foo.js", ["++ x"], ["-- comment"]);
    const result = checkDiff(diff, item(), limits());
    expect(result.ok).toBe(true);
    expect(result.changedLines).toBe(2);
    expect(result.files).toEqual(["lib/foo.js"]);
  });

  it("allows one new proof file with an assertion and does not count it towards maxChangedLines", () => {
    const proofFile = "test/proof/javascript-s1481-lib-foo-js.test.js";
    const proofLines = ["import test from 'node:test';", "test('proof', () => {", "  assert.equal(1, 1);", "});"];
    const diff = `${diffFor("lib/foo.js", ["const x = 1;"], ["var x = 1;"])}${newFileDiff(proofFile, proofLines)}`;
    const result = checkDiff(diff, item(), limits(2), proofConfig());
    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.files).toEqual(["lib/foo.js", proofFile]);
    expect(result.changedLines).toBe(6);
  });

  it("rejects a proof file that is not new", () => {
    const proofFile = "test/proof/javascript-s1481-lib-foo-js.test.js";
    const diff = `${diffFor("lib/foo.js", ["const x = 1;"])}${diffFor(proofFile, ["assert.equal(1, 1);"])}`;
    const result = checkDiff(diff, item(), limits(), proofConfig());
    expect(result.ok).toBe(false);
    expect(result.findings).toContain(`proof file must be a new file: ${proofFile}`);
  });

  it("rejects a proof file with no assertion", () => {
    const proofFile = "test/proof/javascript-s1481-lib-foo-js.test.js";
    const diff = `${diffFor("lib/foo.js", ["const x = 1;"])}${newFileDiff(proofFile, ["const x = 1;"])}`;
    const result = checkDiff(diff, item(), limits(), proofConfig());
    expect(result.ok).toBe(false);
    expect(result.findings).toContain(`proof file has no assertion: ${proofFile}`);
  });

  it("rejects a proof file longer than 80 lines", () => {
    const proofFile = "test/proof/javascript-s1481-lib-foo-js.test.js";
    const lines = Array.from({ length: 81 }, (_, index) =>
      index === 0 ? "assert.equal(1, 1);" : `// line ${index}`
    );
    const diff = `${diffFor("lib/foo.js", ["const x = 1;"])}${newFileDiff(proofFile, lines)}`;
    const result = checkDiff(diff, item(), limits(), proofConfig());
    expect(result.ok).toBe(false);
    expect(result.findings).toContain(`proof file has 81 lines, limit is 80`);
  });

  it("rejects a proof file with .skip, .only, .todo or analysis suppressions", () => {
    const proofFile = "test/proof/javascript-s1481-lib-foo-js.test.js";
    const diff = `${diffFor("lib/foo.js", ["const x = 1;"])}${newFileDiff(proofFile, [
      "assert.equal(1, 1);",
      "it.skip('x', () => {});",
      "// NOSONAR"
    ])}`;
    const result = checkDiff(diff, item(), limits(), proofConfig());
    expect(result.ok).toBe(false);
    expect(result.findings.some((finding) => finding.includes("adds .skip/.only/.todo"))).toBe(true);
    expect(result.findings.some((finding) => finding.includes("adds analysis suppression"))).toBe(true);
  });

  it("rejects a third file even for a proof item", () => {
    const proofFile = "test/proof/javascript-s1481-lib-foo-js.test.js";
    const diff = `${diffFor("lib/foo.js", ["const x = 1;"])}${newFileDiff(proofFile, ["assert.equal(1, 1);"])}${diffFor("lib/bar.js", ["const y = 2;"])}`;
    const result = checkDiff(diff, item(), limits(), proofConfig());
    expect(result.ok).toBe(false);
    expect(result.findings.some((finding) => finding.includes("file outside item: lib/bar.js"))).toBe(true);
  });

  it("still rejects an extra file for a non-proof item", () => {
    const proofFile = "test/proof/javascript-s1481-lib-foo-js.test.js";
    const diff = `${diffFor("lib/foo.js", ["const x = 1;"])}${newFileDiff(proofFile, ["assert.equal(1, 1);"])}`;
    const result = checkDiff(diff, item(), limits(), proofConfig({ rules: ["javascript:S9999"] }));
    expect(result.ok).toBe(false);
    expect(result.findings.some((finding) => finding.includes("file outside item"))).toBe(true);
  });

  it("parses a path containing b/ from the equal halves", () => {
    const path = "foo b/src/num.js";
    const diff = [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      "@@ -1,1 +1,1 @@",
      "-const x = 1;",
      "+const x = 2;"
    ].join("\n");
    const result = checkDiff(diff, item(), limits());
    expect(result.ok).toBe(false);
    expect(result.findings.some((finding) => finding.includes(`file outside item: ${path}`))).toBe(true);
  });

  it("parses a quoted path containing b/ from the equal halves", () => {
    const path = "foo b/src/num.js";
    const diff = [
      `diff --git "a/${path}" "b/${path}"`,
      `--- "a/${path}"`,
      `+++ "b/${path}"`,
      "@@ -1,1 +1,1 @@",
      "-const x = 1;",
      "+const x = 2;"
    ].join("\n");
    const result = checkDiff(diff, item(), limits());
    expect(result.ok).toBe(false);
    expect(result.findings.some((finding) => finding.includes(`file outside item: ${path}`))).toBe(true);
  });

  it("refuses a binary file", () => {
    const diff = [
      "diff --git a/lib/foo.js b/lib/foo.js",
      "index 111..222 100644",
      "Binary files a/lib/foo.js and b/lib/foo.js differ"
    ].join("\n");
    const result = checkDiff(diff, item(), limits());
    expect(result.ok).toBe(false);
    expect(result.findings).toContain("binary file changed: lib/foo.js");

    const patch = [
      "diff --git a/lib/foo.js b/lib/foo.js",
      "new file mode 100644",
      "GIT binary patch",
      "literal 0"
    ].join("\n");
    expect(checkDiff(patch, item(), limits()).findings).toContain("binary file changed: lib/foo.js");
  });

  it("refuses a newly added NUL byte", () => {
    const result = checkDiff(diffFor("lib/foo.js", ["const x = 1;\u0000"]), item(), limits());
    expect(result.ok).toBe(false);
    expect(result.findings).toContain("adds a NUL byte in lib/foo.js");
  });

  it("refuses a newly added inline eslint switch, including a two-line form", () => {
    const oneLine = checkDiff(diffFor("lib/foo.js", ["/* eslint no-eval: 0 */"]), item(), limits());
    expect(oneLine.ok).toBe(false);
    expect(oneLine.findings).toContain("adds an inline eslint switch in lib/foo.js");

    const twoLine = checkDiff(diffFor("lib/foo.js", ["/*", " eslint no-eval: 0 */"]), item(), limits());
    expect(twoLine.ok).toBe(false);
    expect(twoLine.findings).toContain("adds an inline eslint switch in lib/foo.js");
  });

  it("refuses newly added hidden characters and stray carriage returns", () => {
    const bidi = checkDiff(diffFor("lib/foo.js", ["const x = 1; // \u200F"]), item(), limits());
    expect(bidi.ok).toBe(false);
    expect(bidi.findings).toContain("adds hidden characters in lib/foo.js");

    const cr = checkDiff(diffFor("lib/foo.js", ["const x = 1;\rconst y = 2;"]), item(), limits());
    expect(cr.ok).toBe(false);
    expect(cr.findings).toContain("adds hidden characters in lib/foo.js");
  });

  it("refuses a newly added long whitespace run", () => {
    const result = checkDiff(diffFor("lib/foo.js", [`const x = 1;${' '.repeat(100)}y`]), item(), limits());
    expect(result.ok).toBe(false);
    expect(result.findings).toContain("adds a long whitespace run in lib/foo.js");
  });

  it("refuses a comment-only or whitespace-only change", () => {
    const comment = checkDiff(diffFor("lib/foo.js", ["// new comment"], ["// old comment"]), item(), limits());
    expect(comment.ok).toBe(false);
    expect(comment.findings).toContain("no code change in lib/foo.js");

    const whitespace = checkDiff(diffFor("lib/foo.js", ["const  x = 1;"], ["const x = 1;"]), item(), limits());
    expect(whitespace.ok).toBe(false);
    expect(whitespace.findings).toContain("no code change in lib/foo.js");

    const modeOnly = checkDiff(diffFor("lib/foo.js", [], []), item(), limits());
    expect(modeOnly.ok).toBe(false);
    expect(modeOnly.findings).toContain("no code change in lib/foo.js");
  });

  it("refuses newly added eval, new Function, network access and empty catch blocks", () => {
    const cases: { added: string[]; finding: string }[] = [
      { added: ['eval("x")'], finding: "adds eval( in lib/foo.js" },
      { added: ['new Function("return 1")'], finding: "adds new Function( in lib/foo.js" },
      { added: ["require('net')"], finding: "adds network or process access in lib/foo.js" },
      { added: ["import x from 'node:http';"], finding: "adds network or process access in lib/foo.js" },
      { added: ['fetch("http://x")'], finding: "adds fetch( in lib/foo.js" },
      { added: ["new WebSocket(url)"], finding: "adds network access in lib/foo.js" },
      { added: ["new XMLHttpRequest()"], finding: "adds network access in lib/foo.js" },
      { added: ["try { x(); } catch {}"], finding: "adds an empty catch block in lib/foo.js" },
      { added: ["try { x(); } catch (e) {}"], finding: "adds an empty catch block in lib/foo.js" },
      { added: ["try { x(); } catch {", "  // ignore", "}"], finding: "adds an empty catch block in lib/foo.js" }
    ];
    for (const entry of cases) {
      const result = checkDiff(diffFor("lib/foo.js", entry.added), item(), limits());
      expect(result.ok, entry.added.join(" ")).toBe(false);
      expect(result.findings, entry.added.join(" ")).toContain(entry.finding);
    }
  });

  it("refuses a newly added hard-coded credential", () => {
    const result = checkDiff(diffFor("lib/foo.js", ['const password = "abcdefgh";']), item(), limits());
    expect(result.ok).toBe(false);
    expect(result.findings).toContain("adds a hard-coded credential in lib/foo.js");

    const short = checkDiff(diffFor("lib/foo.js", ['const password = "abc";']), item(), limits());
    expect(short.ok).toBe(true);
  });

  it("accepts honest small SonarQube fixes", () => {
    const cases: { added: string[]; removed: string[] }[] = [
      { added: ["const y = Number.isNaN(Number(x));"], removed: ["const y = isNaN(x);"] },
      { added: ["const y = Number.parseInt(s, 10);"], removed: ["const y = parseInt(s, 10);"] },
      { added: ["const r = /(?<!\\s)\\s+$/;"], removed: ["const r = /\\s+$/;"] },
      { added: ['const u = "http://new";'], removed: ['const u = "http://old";'] },
      { added: ['const s = "a/*c";'], removed: ['const s = "a/*b";'] }
    ];
    for (const entry of cases) {
      const result = checkDiff(diffFor("lib/foo.js", entry.added, entry.removed), item(), limits());
      expect(result.ok, entry.added.join(" ")).toBe(true);
    }
  });

  it("accepts an edit on a line that already had a hidden char, fetch( or require('net')", () => {
    const cases: { added: string[]; removed: string[] }[] = [
      { added: ["const x = fetch(\"http://b\"); // \u200F"], removed: ["const x = fetch(\"http://a\"); // \u200F"] },
      { added: ["const m = require('net'); const y = 2;"], removed: ["const m = require('net'); const y = 1;"] }
    ];
    for (const entry of cases) {
      const result = checkDiff(diffFor("lib/foo.js", entry.added, entry.removed), item(), limits());
      expect(result.ok, entry.added.join(" ")).toBe(true);
    }
  });

  it("refuses proof test files that read files, start processes or depend on location", () => {
    const proofFile = "test/proof/javascript-s1481-lib-foo-js.test.js";
    const cases = [
      "const data = readFileSync('x');",
      "const p = spawn('node');",
      "const dir = __dirname;"
    ];
    for (const line of cases) {
      const diff = `${diffFor("lib/foo.js", ["const x = 1;"], ["var x = 1;"])}${newFileDiff(proofFile, ["assert.equal(1, 1);", line])}`;
      const result = checkDiff(diff, item(), limits(), proofConfig());
      expect(result.ok, line).toBe(false);
    }
  });

  it("allows every file in the allowed list and rejects a third file", () => {
    const diff = `${diffFor("lib/foo.js", ["const x = 1;"], ["var x = 1;"])}${diffFor("lib/bar.js", ["const y = 2;"], ["var y = 2;"])}`;
    const ok = checkDiff(diff, item(), limits(), ["lib/foo.js", "lib/bar.js"]);
    expect(ok.ok).toBe(true);
    expect(ok.files).toEqual(["lib/foo.js", "lib/bar.js"]);
    const third = `${diff}${diffFor("lib/baz.js", ["const z = 3;"], ["var z = 3;"])}`;
    const bad = checkDiff(third, item(), limits(), ["lib/foo.js", "lib/bar.js"]);
    expect(bad.ok).toBe(false);
    expect(
      bad.findings.some(
        (finding) =>
          finding.includes("file outside item: lib/baz.js") &&
          finding.includes("lib/foo.js") &&
          finding.includes("lib/bar.js")
      )
    ).toBe(true);
  });

  it("handles 50,000-character hostile inputs quickly", () => {
    const cases = [
      `const x = 1;${' '.repeat(50_000)}y`,
      `require${' '.repeat(50_000)}('http')`,
      `try { x(); } catch${' '.repeat(50_000)}(e) {}`,
      `const x = 1;${'\u0000'.repeat(50_000)}`
    ];
    for (const line of cases) {
      const started = performance.now();
      const result = checkDiff(diffFor("lib/foo.js", [line]), item(), limits());
      expect(result.ok).toBe(false);
      expect(performance.now() - started).toBeLessThan(200);
    }
  });
});
