import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openQueue } from "../src/queue.ts";
import type { Item } from "../src/types.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-queue-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function item(id: string, overrides: Partial<Item> = {}): Item {
  return {
    id,
    rule: "javascript:S1481",
    file: `lib/${id}.js`,
    issueKeys: [`key-${id}`],
    messages: [{ line: 1, message: "unused variable" }],
    status: "queued",
    attempts: 0,
    ...overrides
  };
}

describe("openQueue", () => {
  it("starts empty and persists saved items across reopen", () => {
    const dir = tempDir();
    const queue = openQueue(dir);
    expect(queue.list()).toEqual([]);
    expect(queue.get("a")).toBeNull();
    expect(queue.claimNext()).toBeNull();

    queue.save(item("a"));
    const reopened = openQueue(dir);
    expect(reopened.list()).toEqual([item("a")]);
    expect(reopened.get("a")).toEqual(item("a"));
  });

  it("replaces an item with the same id without duplicates", () => {
    const dir = tempDir();
    const queue = openQueue(dir);
    queue.save(item("a"));
    queue.save(item("a", { status: "merged", attempts: 1 }));

    expect(queue.list()).toHaveLength(1);
    expect(queue.get("a")).toMatchObject({ status: "merged", attempts: 1 });
    expect(openQueue(dir).list()).toHaveLength(1);
  });

  it("adds new items and skips duplicate ids", () => {
    const dir = tempDir();
    const queue = openQueue(dir);
    queue.save(item("a"));
    queue.add([item("a", { status: "merged" }), item("b")]);

    expect(queue.list().map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(queue.get("a")?.status).toBe("queued");
    expect(openQueue(dir).list().map((entry) => entry.id)).toEqual(["a", "b"]);
  });

  it("replaces the whole queue and removes duplicate ids", () => {
    const dir = tempDir();
    const queue = openQueue(dir);
    queue.save(item("old"));
    queue.replaceAll([item("b"), item("b", { attempts: 2 }), item("c")]);

    const reopened = openQueue(dir);
    expect(reopened.list().map((entry) => entry.id)).toEqual(["b", "c"]);
    expect(reopened.get("b")?.attempts).toBe(2);
    expect(reopened.get("old")).toBeNull();
  });

  it("claims queued items in order and persists the active status", () => {
    const dir = tempDir();
    const queue = openQueue(dir);
    queue.add([item("a"), item("b")]);

    expect(queue.claimNext()?.id).toBe("a");
    expect(openQueue(dir).get("a")?.status).toBe("active");
    queue.update("a", { status: "merged" });
    expect(queue.claimNext()?.id).toBe("b");
    queue.update("b", { status: "merged" });
    expect(queue.claimNext()).toBeNull();
  });

  it("returns an interrupted active item first after a restart", () => {
    const dir = tempDir();
    const queue = openQueue(dir);
    queue.add([item("a"), item("b")]);
    expect(queue.claimNext()?.id).toBe("a");

    const reopened = openQueue(dir);
    expect(reopened.claimNext()?.id).toBe("a");
    expect(reopened.get("b")?.status).toBe("queued");

    reopened.update("a", { status: "merged" });
    expect(reopened.claimNext()?.id).toBe("b");
  });

  it("updates an item and persists the patch", () => {
    const dir = tempDir();
    const queue = openQueue(dir);
    queue.add([item("a")]);

    const updated = queue.update("a", { status: "needs-you", reason: "guard failed", attempts: 1 });
    expect(updated).toMatchObject({ id: "a", status: "needs-you", reason: "guard failed", attempts: 1 });
    expect(openQueue(dir).get("a")).toMatchObject({ status: "needs-you", reason: "guard failed" });
    expect(queue.update("missing", { status: "merged" })).toBeNull();
  });

  it("returns copies so callers cannot mutate stored state", () => {
    const dir = tempDir();
    const queue = openQueue(dir);
    queue.save(item("a"));

    const fetched = queue.get("a");
    if (fetched !== null) fetched.status = "merged";
    const listed = queue.list();
    listed[0]?.issueKeys.push("extra");

    expect(queue.get("a")?.status).toBe("queued");
    expect(queue.get("a")?.issueKeys).toEqual(["key-a"]);
  });
});
