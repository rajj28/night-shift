import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureNightTag, itemBranch, itemWorktreeName, nightTag } from "../src/night-tag.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-tag-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("night-tag", () => {
  it("returns an empty tag when the state folder has no tag file", () => {
    const stateDir = join(tempDir(), "state");
    expect(nightTag(stateDir)).toBe("");
  });

  it("creates a tag once and keeps it on later calls", () => {
    const stateDir = join(tempDir(), "state");
    const first = ensureNightTag(stateDir, new Date("2026-01-02T03:04:05.000Z"));
    expect(first).toMatch(/^n20260102-030405-[0-9a-f]{4}$/);
    expect(nightTag(stateDir)).toBe(first);
    expect(readFileSync(join(stateDir, "night-tag"), "utf8").trim()).toBe(first);
    expect(readdirSync(stateDir)).toEqual(["night-tag"]);

    const second = ensureNightTag(stateDir, new Date("2026-02-03T04:05:06.000Z"));
    expect(second).toBe(first);
  });

  it("leaves an old state folder with queue.json untagged", () => {
    const stateDir = join(tempDir(), "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "queue.json"), JSON.stringify({ items: [] }));

    expect(ensureNightTag(stateDir, new Date("2026-01-02T03:04:05.000Z"))).toBe("");
    expect(existsSync(join(stateDir, "night-tag"))).toBe(false);
    expect(nightTag(stateDir)).toBe("");
  });

  it("rejects a malformed tag file without replacing it", () => {
    const stateDir = join(tempDir(), "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "night-tag"), "not-a-tag\n");

    expect(() => nightTag(stateDir)).toThrow(/Malformed night tag/);
    expect(() => ensureNightTag(stateDir, new Date("2026-01-02T03:04:05.000Z"))).toThrow(
      /Malformed night tag/
    );
    expect(readFileSync(join(stateDir, "night-tag"), "utf8")).toBe("not-a-tag\n");
  });

  it("rejects an unreadable tag path", () => {
    const stateDir = join(tempDir(), "state");
    mkdirSync(join(stateDir, "night-tag"), { recursive: true });

    expect(() => nightTag(stateDir)).toThrow();
  });

  it("builds branch and worktree names with and without a tag", () => {
    expect(itemBranch("rule-file", "")).toBe("night-shift/rule-file");
    expect(itemBranch("rule-file", "n20260102-030405-abcd")).toBe(
      "night-shift/n20260102-030405-abcd/rule-file"
    );
    expect(itemWorktreeName("rule-file", "")).toBe("rule-file");
    expect(itemWorktreeName("rule-file", "n20260102-030405-abcd")).toBe(
      "n20260102-030405-abcd/rule-file"
    );
  });
});
