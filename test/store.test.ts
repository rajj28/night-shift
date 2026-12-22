import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendLine, readJson, writeJsonAtomic } from "../src/store.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-store-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("writeJsonAtomic", () => {
  it("creates parent directories and writes formatted JSON", () => {
    const dir = tempDir();
    const path = join(dir, "nested", "state.json");
    writeJsonAtomic(path, { status: "queued", count: 2 });
    expect(readFileSync(path, "utf8")).toBe('{\n  "status": "queued",\n  "count": 2\n}\n');
  });

  it("overwrites an existing file and leaves no temp files behind", () => {
    const dir = tempDir();
    const path = join(dir, "state.json");
    writeJsonAtomic(path, { value: 1 });
    writeJsonAtomic(path, { value: 2 });
    expect(readJson<{ value: number }>(path)).toEqual({ value: 2 });
    expect(readdirSync(dir)).toEqual(["state.json"]);
  });
});

describe("readJson", () => {
  it("returns null when the file does not exist", () => {
    const dir = tempDir();
    expect(readJson(join(dir, "missing.json"))).toBeNull();
  });

  it("parses an existing JSON file", () => {
    const dir = tempDir();
    const path = join(dir, "data.json");
    writeJsonAtomic(path, { items: ["a", "b"] });
    expect(readJson<{ items: string[] }>(path)).toEqual({ items: ["a", "b"] });
  });
});

describe("appendLine", () => {
  it("creates parent directories and appends lines in order", () => {
    const dir = tempDir();
    const path = join(dir, "logs", "events.jsonl");
    appendLine(path, "first");
    appendLine(path, "second");
    expect(readFileSync(path, "utf8")).toBe("first\nsecond\n");
  });
});
