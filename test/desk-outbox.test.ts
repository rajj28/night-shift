import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { memoryOutbox, openOutbox } from "../src/desk-outbox.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-outbox-"));
  dirs.push(dir);
  return dir;
}

function fixedClock(times: string[]): () => Date {
  let index = 0;
  return () => new Date(times[Math.min(index++, times.length - 1)] ?? "2024-01-01T00:00:00Z");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("memoryOutbox", () => {
  it("records a sending attempt and then a delivery", () => {
    const outbox = memoryOutbox(fixedClock(["2024-01-01T10:00:00Z", "2024-01-01T10:01:00Z"]));
    outbox.markSending("slack", "item-1", { text: "hello" });
    expect(outbox.attempt("item-1")).toEqual({
      id: "item-1",
      service: "slack",
      at: "2024-01-01T10:00:00.000Z",
      payload: { text: "hello" }
    });
    expect(outbox.delivered("item-1")).toBeUndefined();
    expect(outbox.openAttempts("slack")).toHaveLength(1);

    outbox.markDelivered("item-1", { ts: "123.456" }, true);
    expect(outbox.attempt("item-1")).toBeUndefined();
    expect(outbox.delivered("item-1")).toEqual({
      id: "item-1",
      service: "slack",
      at: "2024-01-01T10:01:00.000Z",
      payload: { text: "hello" },
      remote: { ts: "123.456" },
      found: true
    });
    expect(outbox.openAttempts("slack")).toEqual([]);
    expect(outbox.allDelivered("slack")).toHaveLength(1);
  });

  it("throws when marking delivered for an id that was never sent", () => {
    const outbox = memoryOutbox();
    expect(() => outbox.markDelivered("missing", {}, false)).toThrow(Error);
  });

  it("does nothing on a second markDelivered", () => {
    const outbox = memoryOutbox(fixedClock(["2024-01-01T10:00:00Z", "2024-01-01T10:01:00Z", "2024-01-01T10:02:00Z"]));
    outbox.markSending("slack", "item-1", { text: "hello" });
    outbox.markDelivered("item-1", { ts: "1" }, true);
    outbox.markDelivered("item-1", { ts: "2" }, false);
    expect(outbox.delivered("item-1")?.remote).toEqual({ ts: "1" });
    expect(outbox.delivered("item-1")?.found).toBe(true);
    expect(outbox.delivered("item-1")?.at).toBe("2024-01-01T10:01:00.000Z");
  });

  it("updates at and payload on a repeated markSending but keeps the first place", () => {
    const outbox = memoryOutbox(
      fixedClock(["2024-01-01T10:00:00Z", "2024-01-01T10:01:00Z", "2024-01-01T10:02:00Z"])
    );
    outbox.markSending("slack", "a", { n: 1 });
    outbox.markSending("slack", "b", { n: 2 });
    outbox.markSending("slack", "a", { n: 3 });
    expect(outbox.openAttempts("slack").map((attempt) => attempt.id)).toEqual(["a", "b"]);
    expect(outbox.attempt("a")).toEqual({
      id: "a",
      service: "slack",
      at: "2024-01-01T10:02:00.000Z",
      payload: { n: 3 }
    });
  });

  it("filters by service and keeps oldest first", () => {
    const outbox = memoryOutbox(
      fixedClock([
        "2024-01-01T10:00:00Z",
        "2024-01-01T10:01:00Z",
        "2024-01-01T10:02:00Z",
        "2024-01-01T10:03:00Z"
      ])
    );
    outbox.markSending("slack", "s1", {});
    outbox.markSending("jira", "j1", {});
    outbox.markSending("slack", "s2", {});
    outbox.markDelivered("s1", {}, true);
    outbox.markDelivered("j1", {}, false);
    expect(outbox.openAttempts("slack").map((attempt) => attempt.id)).toEqual(["s2"]);
    expect(outbox.openAttempts("jira")).toEqual([]);
    expect(outbox.allDelivered("slack").map((item) => item.id)).toEqual(["s1"]);
    expect(outbox.allDelivered("jira").map((item) => item.id)).toEqual(["j1"]);
  });
});

describe("openOutbox", () => {
  it("does not create the file when opened", () => {
    const dir = tempDir();
    const path = join(dir, "outbox.jsonl");
    openOutbox(path);
    expect(existsSync(path)).toBe(false);
  });

  it("writes sending and sent lines and reads them back", () => {
    const dir = tempDir();
    const path = join(dir, "outbox.jsonl");
    const outbox = openOutbox(path, fixedClock(["2024-01-01T10:00:00Z", "2024-01-01T10:01:00Z"]));
    outbox.markSending("slack", "item-1", { text: "hello" });
    outbox.markDelivered("item-1", { ts: "123.456" }, true);

    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? "")).toEqual({
      ts: "2024-01-01T10:00:00.000Z",
      id: "item-1",
      service: "slack",
      state: "sending",
      payload: { text: "hello" }
    });
    expect(JSON.parse(lines[1] ?? "")).toEqual({
      ts: "2024-01-01T10:01:00.000Z",
      id: "item-1",
      service: "slack",
      state: "sent",
      remote: { ts: "123.456" },
      found: true
    });

    const reopened = openOutbox(path);
    expect(reopened.attempt("item-1")).toBeUndefined();
    expect(reopened.delivered("item-1")).toEqual({
      id: "item-1",
      service: "slack",
      at: "2024-01-01T10:01:00.000Z",
      payload: { text: "hello" },
      remote: { ts: "123.456" },
      found: true
    });
  });

  it("treats a sent line without a sending line as delivered with an empty payload", () => {
    const dir = tempDir();
    const path = join(dir, "outbox.jsonl");
    writeFileSync(
      path,
      `${JSON.stringify({
        ts: "2024-01-01T10:00:00.000Z",
        id: "orphan",
        service: "jira",
        state: "sent",
        remote: { key: "NIGHT-1" },
        found: false
      })}\n`
    );
    const outbox = openOutbox(path);
    expect(outbox.delivered("orphan")).toEqual({
      id: "orphan",
      service: "jira",
      at: "2024-01-01T10:00:00.000Z",
      payload: {},
      remote: { key: "NIGHT-1" },
      found: false
    });
    expect(outbox.attempt("orphan")).toBeUndefined();
  });

  it("skips lines that do not parse or lack fields", () => {
    const dir = tempDir();
    const path = join(dir, "outbox.jsonl");
    const good = JSON.stringify({
      ts: "2024-01-01T10:00:00.000Z",
      id: "good",
      service: "slack",
      state: "sending",
      payload: { n: 1 }
    });
    const lines = [
      "not json",
      JSON.stringify({ ts: "x", id: "no-service", state: "sending", payload: {} }),
      JSON.stringify({ ts: "x", id: "no-payload", service: "slack", state: "sending" }),
      JSON.stringify({ ts: "x", id: "bad-state", service: "slack", state: "other" }),
      JSON.stringify({ ts: "x", id: "bad-found", service: "slack", state: "sent", remote: {} }),
      good
    ];
    writeFileSync(path, `${lines.join("\n")}\n`);
    const outbox = openOutbox(path);
    expect(outbox.openAttempts("slack").map((attempt) => attempt.id)).toEqual(["good"]);
    expect(outbox.delivered("bad-found")).toBeUndefined();
  });

  it("reopens after a torn sent line with the attempt still open", () => {
    const dir = tempDir();
    const path = join(dir, "outbox.jsonl");
    const sending = JSON.stringify({
      ts: "2024-01-01T10:00:00.000Z",
      id: "item-1",
      service: "slack",
      state: "sending",
      payload: { text: "hello" }
    });
    writeFileSync(path, `${sending}\n{"ts":"2024-01-01T10:01:00.000Z","id":"item-1","state":"sent"`);

    const outbox = openOutbox(path, fixedClock(["2024-01-01T10:02:00Z"]));
    expect(outbox.delivered("item-1")).toBeUndefined();
    expect(outbox.attempt("item-1")?.payload).toEqual({ text: "hello" });

    outbox.markSending("slack", "item-2", { text: "second" });
    const content = readFileSync(path, "utf8");
    expect(content).toContain('"id":"item-2"');
    expect(content).toContain('\n{"ts":"2024-01-01T10:02:00.000Z","id":"item-2"');

    const reopened = openOutbox(path);
    expect(reopened.attempt("item-1")?.payload).toEqual({ text: "hello" });
    expect(reopened.attempt("item-2")?.payload).toEqual({ text: "second" });
    expect(reopened.openAttempts("slack").map((attempt) => attempt.id)).toEqual(["item-1", "item-2"]);
  });

  it("adds a newline before a sent line after a torn line", () => {
    const dir = tempDir();
    const path = join(dir, "outbox.jsonl");
    const sending = JSON.stringify({
      ts: "2024-01-01T10:00:00.000Z",
      id: "item-1",
      service: "slack",
      state: "sending",
      payload: { text: "hello" }
    });
    writeFileSync(path, `${sending}\n{"torn":`);

    const outbox = openOutbox(path, fixedClock(["2024-01-01T10:01:00Z"]));
    outbox.markDelivered("item-1", { ts: "1" }, true);
    const content = readFileSync(path, "utf8");
    expect(content).toContain('{"torn":\n{"ts":"2024-01-01T10:01:00.000Z","id":"item-1"');

    const reopened = openOutbox(path);
    expect(reopened.delivered("item-1")?.remote).toEqual({ ts: "1" });
  });

  it("keeps the first sending order and latest payload after reopening", () => {
    const dir = tempDir();
    const path = join(dir, "outbox.jsonl");
    const outbox = openOutbox(
      path,
      fixedClock(["2024-01-01T10:00:00Z", "2024-01-01T10:01:00Z", "2024-01-01T10:02:00Z"])
    );
    outbox.markSending("slack", "a", { n: 1 });
    outbox.markSending("slack", "b", { n: 2 });
    outbox.markSending("slack", "a", { n: 3 });

    const reopened = openOutbox(path);
    expect(reopened.openAttempts("slack").map((attempt) => attempt.id)).toEqual(["a", "b"]);
    expect(reopened.attempt("a")).toEqual({
      id: "a",
      service: "slack",
      at: "2024-01-01T10:02:00.000Z",
      payload: { n: 3 }
    });
  });

  it("does not write a second sent line for the same id", () => {
    const dir = tempDir();
    const path = join(dir, "outbox.jsonl");
    const outbox = openOutbox(path, fixedClock(["2024-01-01T10:00:00Z", "2024-01-01T10:01:00Z"]));
    outbox.markSending("slack", "item-1", {});
    outbox.markDelivered("item-1", { ts: "1" }, true);
    outbox.markDelivered("item-1", { ts: "2" }, false);
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("throws without writing when marking delivered for an unknown id", () => {
    const dir = tempDir();
    const path = join(dir, "outbox.jsonl");
    const outbox = openOutbox(path);
    expect(() => outbox.markDelivered("missing", {}, false)).toThrow(Error);
    expect(existsSync(path)).toBe(false);
  });
});
