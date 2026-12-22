import { describe, expect, it } from "vitest";
import { checkDiff } from "../src/guard.ts";
import type { Item, LimitsConfig } from "../src/types.ts";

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
    expect(deletedResult).toEqual({ ok: true, findings: [], changedLines: 1, files: ["lib/old.js"] });
  });

  it("treats hunk content that looks like a header as content", () => {
    const diff = diffFor("lib/foo.js", ["++ x"], ["-- comment"]);
    const result = checkDiff(diff, item(), limits());
    expect(result.ok).toBe(true);
    expect(result.changedLines).toBe(2);
    expect(result.files).toEqual(["lib/foo.js"]);
  });
});
