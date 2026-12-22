import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { ServiceName } from "./integrations.ts";

export interface Attempt {
  id: string;
  service: ServiceName;
  at: string;
  payload: Record<string, unknown>;
}

export interface Delivered extends Attempt {
  remote: Record<string, unknown>;
  found: boolean;
}

export interface Outbox {
  attempt(id: string): Attempt | undefined;
  delivered(id: string): Delivered | undefined;
  openAttempts(service: ServiceName): Attempt[];
  allDelivered(service: ServiceName): Delivered[];
  markSending(service: ServiceName, id: string, payload: Record<string, unknown>): void;
  markDelivered(id: string, remote: Record<string, unknown>, found: boolean): void;
}

interface SendingRecord {
  id: string;
  service: ServiceName;
  at: string;
  payload: Record<string, unknown>;
  order: number;
}

interface SentRecord {
  id: string;
  service: ServiceName;
  at: string;
  payload: Record<string, unknown>;
  remote: Record<string, unknown>;
  found: boolean;
  order: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isServiceName(value: unknown): value is ServiceName {
  return value === "slack" || value === "jira" || value === "futureAgi";
}

function createOutbox(write: (line: string) => void, now: () => Date, lines: string[]): Outbox {
  const sending = new Map<string, SendingRecord>();
  const sent = new Map<string, SentRecord>();
  let sendingOrder = 0;
  let sentOrder = 0;

  function applySending(service: ServiceName, id: string, at: string, payload: Record<string, unknown>): void {
    const existing = sending.get(id);
    if (existing === undefined) {
      sending.set(id, { id, service, at, payload, order: sendingOrder });
      sendingOrder += 1;
    } else {
      existing.service = service;
      existing.at = at;
      existing.payload = payload;
    }
  }

  function applySent(
    service: ServiceName,
    id: string,
    at: string,
    remote: Record<string, unknown>,
    found: boolean
  ): void {
    const payload = sending.get(id)?.payload ?? {};
    const existing = sent.get(id);
    if (existing === undefined) {
      sent.set(id, { id, service, at, payload, remote, found, order: sentOrder });
      sentOrder += 1;
    } else {
      existing.service = service;
      existing.at = at;
      existing.payload = payload;
      existing.remote = remote;
      existing.found = found;
    }
  }

  for (const line of lines) {
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const { ts, id, service, state } = parsed;
    if (typeof ts !== "string" || ts === "") continue;
    if (typeof id !== "string" || id === "") continue;
    if (!isServiceName(service)) continue;
    if (state === "sending") {
      if (!isRecord(parsed.payload)) continue;
      applySending(service, id, ts, parsed.payload);
    } else if (state === "sent") {
      if (!isRecord(parsed.remote)) continue;
      if (typeof parsed.found !== "boolean") continue;
      applySent(service, id, ts, parsed.remote, parsed.found);
    }
  }

  function toAttempt(record: SendingRecord): Attempt {
    return { id: record.id, service: record.service, at: record.at, payload: record.payload };
  }

  function toDelivered(record: SentRecord): Delivered {
    return {
      id: record.id,
      service: record.service,
      at: record.at,
      payload: record.payload,
      remote: record.remote,
      found: record.found
    };
  }

  return {
    attempt(id: string): Attempt | undefined {
      if (sent.has(id)) return undefined;
      const record = sending.get(id);
      return record === undefined ? undefined : toAttempt(record);
    },
    delivered(id: string): Delivered | undefined {
      const record = sent.get(id);
      return record === undefined ? undefined : toDelivered(record);
    },
    openAttempts(service: ServiceName): Attempt[] {
      return [...sending.values()]
        .filter((record) => record.service === service && !sent.has(record.id))
        .sort((a, b) => a.order - b.order)
        .map(toAttempt);
    },
    allDelivered(service: ServiceName): Delivered[] {
      return [...sent.values()]
        .filter((record) => record.service === service)
        .sort((a, b) => a.order - b.order)
        .map(toDelivered);
    },
    markSending(service: ServiceName, id: string, payload: Record<string, unknown>): void {
      const at = now().toISOString();
      write(JSON.stringify({ ts: at, id, service, state: "sending", payload }));
      applySending(service, id, at, payload);
    },
    markDelivered(id: string, remote: Record<string, unknown>, found: boolean): void {
      if (sent.has(id)) return;
      const record = sending.get(id);
      if (record === undefined) throw new Error(`No sending attempt for ${id}`);
      const at = now().toISOString();
      write(JSON.stringify({ ts: at, id, service: record.service, state: "sent", remote, found }));
      applySent(record.service, id, at, remote, found);
    }
  };
}

function appendRaw(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "a");
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Open the file-backed outbox, reading existing records without writing. */
export function openOutbox(path: string, now: () => Date = () => new Date()): Outbox {
  let text = "";
  let exists = false;
  if (existsSync(path)) {
    exists = true;
    text = readFileSync(path, "utf8");
  }
  let needsNewline = exists && text.length > 0 && !text.endsWith("\n");
  const write = (line: string): void => {
    if (needsNewline) {
      appendRaw(path, `\n${line}\n`);
      needsNewline = false;
    } else {
      appendRaw(path, `${line}\n`);
    }
  };
  return createOutbox(write, now, text.split("\n"));
}

/** In-memory outbox with the same behaviour as the file-backed one. */
export function memoryOutbox(now: () => Date = () => new Date()): Outbox {
  return createOutbox(() => {}, now, []);
}
