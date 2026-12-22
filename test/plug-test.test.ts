import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

describe("plug-test", () => {
  it("kills the crew three times, resumes it and reports no repeated work", () => {
    const output = execFileSync(process.execPath, ["scripts/plug-test.ts", "--seed", "1"], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 170_000
    });
    expect(output).toContain("seed: 1");
    expect(output).toContain("kill outage:");
    expect(output).toContain("service=sonar");
    expect(output).toContain("kill failure:");
    expect(output).toContain("kill scan:");
    expect(output).toContain("kill 1:");
    expect(output).toContain("kill 2:");
    expect(output).toContain("kill 3:");
    expect(output).toContain("work repeated: 0");
    expect(output).toContain("items lost: 0");
    expect(output).toContain("duplicate PRs: 0");
    expect(output).toContain("worktrees excluded: true");
    expect(output).toContain("lessons for failed try: 1");
    expect(output).toContain("lessons for merged retry: 1");
    expect(output).toContain("kill shift:");
    expect(output).toContain("shift work repeated: 0");
    expect(output).toContain("shift items lost: 0");
    expect(output).toContain("shift duplicate PRs: 0");
    expect(output).toContain("shift worktrees excluded: true");
    expect(output).toContain("shift resumed: true");
    expect(output).toContain("shift reports: true");
  }, 180_000);
});
