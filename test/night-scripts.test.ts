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

  it("night.cmd keeps the caller environment clean and returns the child exit code", () => {
    const content = readFileSync(resolve(process.cwd(), "scripts", "night.cmd"), "utf8");
    const lines = content.split("\r\n");
    const setlocalLine = lines.findIndex((line) => line.trim() === "setlocal");
    const copyFlagLine = lines.findIndex((line) => line.includes('set "NIGHT_SHIFT_COPY=1"'));
    expect(setlocalLine).toBeGreaterThan(-1);
    expect(setlocalLine).toBeLessThan(copyFlagLine);
    expect(lines[1]).toContain("/i");
    expect(lines[1]).toContain('"%~f0"=="%NIGHT_SHIFT_COPY_PATH%"');
    expect(lines[1]).toContain("goto :main");
    const finishIndex = lines.findIndex((line) => line.trim() === ":finish");
    expect(finishIndex).toBeGreaterThan(-1);
    const finishBlock = lines.slice(finishIndex, finishIndex + 4).join("\n");
    expect(finishBlock).not.toContain("del ");
    const parentLine = lines.find((line) => line.includes('call "%NIGHT_SHIFT_COPY_PATH%" %*'));
    expect(parentLine).toBeDefined();
    expect(parentLine).toContain('call set "CODE=%%ERRORLEVEL%%"');
    expect(parentLine).toContain('del "%NIGHT_SHIFT_COPY_PATH%"');
    expect(parentLine).toContain("exit /b");
  });

  it("night.cmd starts again without --continue on exit code 21", () => {
    const content = readFileSync(resolve(process.cwd(), "scripts", "night.cmd"), "utf8");
    expect(content).toContain('if "%RC%"=="21" goto :noSavedNight');
    const lines = content.split("\r\n");
    const labelIndex = lines.findIndex((line) => line.trim() === ":noSavedNight");
    expect(labelIndex).toBeGreaterThan(-1);
    const block = lines.slice(labelIndex, labelIndex + 4).join("\n");
    expect(block).toContain('set "FIRST=1"');
    expect(block).toContain("goto :sessionLoop");
  });

  it("night.sh starts again without --continue on exit code 21", () => {
    const content = readFileSync(resolve(process.cwd(), "scripts", "night.sh"), "utf8");
    expect(content).toContain('if [ "$code" -eq 21 ]');
    expect(content).toContain('if [ "$arg" != "--continue" ]');
    expect(content).toContain('exec node --env-file-if-exists=.env src/cli.ts night "${args[@]}"');
  });
});
