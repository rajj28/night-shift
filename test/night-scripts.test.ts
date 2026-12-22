import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("night scripts", () => {
  it("night.sh parses as bash", () => {
    const script = resolve(process.cwd(), "scripts", "night.sh");
    expect(() => execFileSync("bash", ["-n", script], { stdio: "pipe" })).not.toThrow();
  });

  it("night.cmd uses CRLF line ends only", () => {
    const content = readFileSync(resolve(process.cwd(), "scripts", "night.cmd"), "utf8");
    expect(content.length).toBeGreaterThan(0);
    expect(content.endsWith("\r\n")).toBe(true);
    for (const line of content.split("\r\n")) {
      expect(line).not.toContain("\n");
      expect(line).not.toContain("\r");
    }
  });
});
