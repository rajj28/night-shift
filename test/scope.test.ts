import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("scope safety", () => {
  it("blocks the @omega scope in .npmrc", () => {
    const npmrc = readFileSync(resolve(process.cwd(), ".npmrc"), "utf8");
    expect(npmrc).toContain("@omega:registry=https://omega-scope-blocked.invalid/");
  });

  it("does not depend on any @omega/ package", () => {
    for (const file of ["package.json", "package-lock.json"]) {
      const text = readFileSync(resolve(process.cwd(), file), "utf8");
      expect(text, file).not.toContain("@omega/");
    }
  });
});
