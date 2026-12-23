import { join } from "node:path";
import { readJson, writeJsonAtomic } from "./store.ts";
import type { Config, HeldFindingConfig, Item, Queue, ReportConfig, RulesConfig, SonarIssue } from "./types.ts";

export const REPORTED_BUG_RULE = "night-shift:reported-bug";

export function reportLabelFor(report: ReportConfig): string {
  return `Reported bug ${report.number}: ${report.title}`;
}

export function reportForItem(config: Config, item: Item): ReportConfig | undefined {
  if (item.rule !== REPORTED_BUG_RULE) return undefined;
  return config.reports?.find((report) => `reported-bug-${report.number}` === item.id);
}

export function reportLabelForItem(config: Config, item: Item): string | undefined {
  const report = reportForItem(config, item);
  return report === undefined ? undefined : reportLabelFor(report);
}

/** Convert configured user bug reports into queued items, in config order. */
export function reportsToItems(config: Config): Item[] {
  const reports = config.reports ?? [];
  return reports.map((report) => ({
    id: `reported-bug-${report.number}`,
    rule: REPORTED_BUG_RULE,
    file: normalizeFile(report.file),
    issueKeys: [],
    messages: [{ line: 0, message: `${report.title}. ${report.symptom}` }],
    status: "queued",
    attempts: 0
  }));
}

/** Queue with the extra operations the crew needs beyond the shared Queue port. */
export interface DurableQueue extends Queue {
  /** Add items whose ids are not already present. */
  add(items: Item[]): void;
  /** Return an interrupted active item first, otherwise claim the next queued item, preferring proof rules. */
  claimNext(proofRules?: string[]): Item | null;
  /** Merge a patch into an existing item and save the queue. */
  update(id: string, patch: Partial<Item>): Item | null;
}

interface QueueFile {
  items: Item[];
}

/** Compare two strings by UTF-16 code units, for Array.prototype.sort. */
export function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function cloneItem(item: Item): Item {
  return structuredClone(item);
}

function dedupe(items: Item[]): Item[] {
  const byId = new Map<string, Item>();
  for (const item of items) byId.set(item.id, item);
  return [...byId.values()];
}

function parseQueueFile(raw: QueueFile | Item[] | null): Item[] {
  if (raw === null) return [];
  const items = Array.isArray(raw) ? raw : raw.items;
  if (!Array.isArray(items)) return [];
  return dedupe(items);
}

function normalizeFile(file: string): string {
  let value = file.trim().replace(/\\/g, "/");
  while (value.startsWith("./")) value = value.slice(2);
  return value;
}

function slugify(value: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  let start = 0;
  let end = slug.length;
  while (start < end && slug[start] === "-") start += 1;
  while (end > start && slug[end - 1] === "-") end -= 1;
  return slug.slice(start, end);
}

function itemId(rule: string, file: string): string {
  return `${slugify(rule)}-${slugify(file)}`;
}

function matchesPrefix(file: string, prefixes: string[]): boolean {
  return prefixes.some((prefix) => file.startsWith(normalizeFile(prefix)));
}

function isIncluded(file: string, rules: RulesConfig): boolean {
  if (rules.include.length > 0 && !matchesPrefix(file, rules.include)) return false;
  if (rules.exclude.length > 0 && matchesPrefix(file, rules.exclude)) return false;
  return true;
}

function isHeld(rule: string, file: string, rules: RulesConfig): boolean {
  const held = rules.held ?? [];
  return held.some((entry) => entry.rule === rule && normalizeFile(entry.file) === file);
}

/** Convert Sonar issues into queued items, ordered by rules.allow and filtered by include/exclude. */
export function issuesToItems(issues: SonarIssue[], config: Config): Item[] {
  const items: Item[] = [];
  const seenRules = new Set<string>();
  for (const rule of config.rules.allow) {
    if (seenRules.has(rule)) continue;
    seenRules.add(rule);
    const byFile = new Map<string, SonarIssue[]>();
    for (const issue of issues) {
      if (issue.rule !== rule) continue;
      const file = normalizeFile(issue.file);
      if (!isIncluded(file, config.rules)) continue;
      if (isHeld(rule, file, config.rules)) continue;
      const group = byFile.get(file);
      if (group === undefined) byFile.set(file, [issue]);
      else group.push(issue);
    }
    for (const file of [...byFile.keys()].sort(compareStrings)) {
      const group = byFile.get(file) ?? [];
      items.push({
        id: itemId(rule, file),
        rule,
        file,
        issueKeys: group.map((issue) => issue.key),
        messages: group.map((issue) => ({ line: issue.line ?? 0, message: issue.message })),
        status: "queued",
        attempts: 0
      });
    }
  }
  const proofRules = new Set(config.proof?.rules ?? []);
  if (proofRules.size === 0) return items;
  const proofItems = items.filter((item) => proofRules.has(item.rule));
  const rest = items.filter((item) => !proofRules.has(item.rule));
  return [...proofItems, ...rest];
}

export interface HeldFinding {
  rule: string;
  file: string;
  reason: string;
  count: number;
}

/** Return the held entries that match at least one issue, with the number of matching issues. */
export function heldFindings(issues: SonarIssue[], config: Config): HeldFinding[] {
  const held: HeldFindingConfig[] = config.rules.held ?? [];
  const result: HeldFinding[] = [];
  for (const entry of held) {
    const file = normalizeFile(entry.file);
    const count = issues.filter(
      (issue) => issue.rule === entry.rule && normalizeFile(issue.file) === file
    ).length;
    if (count > 0) result.push({ rule: entry.rule, file, reason: entry.reason, count });
  }
  return result;
}

/** Open the durable queue file in the state directory. */
export function openQueue(stateDir: string): DurableQueue {
  const path = join(stateDir, "queue.json");
  let items = parseQueueFile(readJson<QueueFile | Item[]>(path));

  function persist(): void {
    writeJsonAtomic(path, { items });
  }

  return {
    list(): Item[] {
      return items.map(cloneItem);
    },
    get(id: string): Item | null {
      const item = items.find((entry) => entry.id === id);
      return item === undefined ? null : cloneItem(item);
    },
    save(item: Item): void {
      const index = items.findIndex((entry) => entry.id === item.id);
      if (index === -1) items.push(cloneItem(item));
      else items[index] = cloneItem(item);
      persist();
    },
    replaceAll(next: Item[]): void {
      items = dedupe(next.map(cloneItem));
      persist();
    },
    add(next: Item[]): void {
      const known = new Set(items.map((entry) => entry.id));
      let changed = false;
      for (const item of next) {
        if (known.has(item.id)) continue;
        known.add(item.id);
        items.push(cloneItem(item));
        changed = true;
      }
      if (changed) persist();
    },
    claimNext(proofRules: string[] = []): Item | null {
      const active = items.find((entry) => entry.status === "active");
      if (active !== undefined) return cloneItem(active);
      const proof = new Set(proofRules);
      const queued =
        items.find((entry) => entry.status === "queued" && entry.rule === REPORTED_BUG_RULE) ??
        items.find((entry) => entry.status === "queued" && proof.has(entry.rule)) ??
        items.find((entry) => entry.status === "queued");
      if (queued === undefined) return null;
      queued.status = "active";
      persist();
      return cloneItem(queued);
    },
    update(id: string, patch: Partial<Item>): Item | null {
      const index = items.findIndex((entry) => entry.id === id);
      if (index === -1) return null;
      const current = items[index];
      if (current === undefined) return null;
      const updated: Item = { ...current, ...patch, id: current.id };
      items[index] = updated;
      persist();
      return cloneItem(updated);
    }
  };
}
