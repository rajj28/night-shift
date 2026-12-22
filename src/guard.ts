import { basename } from "node:path";
import type { GuardResult, Item, LimitsConfig } from "./types.ts";

interface DiffFile {
  path: string;
  added: string[];
  removed: string[];
}

const LOCKFILES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "bun.lock"
]);

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const SKIP_ONLY_TODO = /\.(?:skip|only|todo)(?:\s*\(|\.)/;
const ANALYSIS_SUPPRESSION = /nosonar|eslint-disable|@ts-ignore|@ts-nocheck|@ts-expect-error|istanbul\s+ignore|c8\s+ignore/i;
const TEST_DECLARATION = /\b(?:it|describe)\s*\(/;
const ASSERTION = /\b(?:assert|expect)\b/;

function normalizePath(path: string): string {
  let value = path.trim();
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  value = value.replace(/\\/g, "/");
  if (value.startsWith("a/") || value.startsWith("b/")) value = value.slice(2);
  while (value.startsWith("./")) value = value.slice(2);
  return value;
}

function parseDiffGitPath(line: string): string {
  const rest = line.slice("diff --git ".length).trim();
  const quoted = /^"a\/(.*)" "b\/(.*)"$/.exec(rest);
  if (quoted !== null) return normalizePath(quoted[2] ?? "");
  const split = rest.lastIndexOf(" b/");
  if (split !== -1) return normalizePath(rest.slice(split + 1));
  return normalizePath(rest);
}

function parseHeaderPath(raw: string): string {
  const withoutTab = raw.split("\t")[0] ?? "";
  const trimmed = withoutTab.trim();
  if (trimmed === "/dev/null") return "";
  return normalizePath(trimmed);
}

function parseDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  const byPath = new Map<string, DiffFile>();
  let current: DiffFile | null = null;
  let fromGitHeader = false;
  let oldRemaining = 0;
  let newRemaining = 0;

  function startFile(path: string): DiffFile {
    const existing = byPath.get(path);
    if (existing !== undefined) return existing;
    const file: DiffFile = { path, added: [], removed: [] };
    byPath.set(path, file);
    files.push(file);
    return file;
  }

  for (const line of diff.split("\n")) {
    if (oldRemaining > 0 || newRemaining > 0) {
      if (line.startsWith("\\")) continue;
      if (line.startsWith("+")) {
        current?.added.push(line.slice(1));
        newRemaining -= 1;
        continue;
      }
      if (line.startsWith("-")) {
        current?.removed.push(line.slice(1));
        oldRemaining -= 1;
        continue;
      }
      if (line.startsWith(" ") || line === "") {
        oldRemaining -= 1;
        newRemaining -= 1;
        continue;
      }
      oldRemaining = 0;
      newRemaining = 0;
    }
    if (line.startsWith("diff --git ")) {
      current = startFile(parseDiffGitPath(line));
      fromGitHeader = true;
      continue;
    }
    if (line.startsWith("--- ")) {
      const path = parseHeaderPath(line.slice(4));
      if (!fromGitHeader && path !== "") current = startFile(path);
      continue;
    }
    if (line.startsWith("+++ ")) {
      const path = parseHeaderPath(line.slice(4));
      if (!fromGitHeader && path !== "") current = startFile(path);
      fromGitHeader = false;
      continue;
    }
    const hunk = HUNK_HEADER.exec(line);
    if (hunk !== null) {
      oldRemaining = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newRemaining = hunk[4] === undefined ? 1 : Number(hunk[4]);
    }
  }
  return files.filter((file) => file.path !== "");
}

function isProtectedConfig(path: string): boolean {
  const base = basename(path);
  if (base === "package.json" || LOCKFILES.has(base)) return true;
  if (/^(?:ts|js)config.*\.json$/.test(base)) return true;
  if (/\.config\.(?:js|cjs|mjs|ts|cts|mts|json)$/.test(base)) return true;
  if (/^\.(?:eslintrc|prettierrc|babelrc|npmrc|nvmrc|editorconfig|env)/.test(base)) return true;
  if (base === "sonar-project.properties") return true;
  if (path === ".github" || path.startsWith(".github/")) return true;
  return false;
}

/** Check a unified diff against the item's file, size limit and safety rules. */
export function checkDiff(diff: string, item: Item, limits: LimitsConfig): GuardResult {
  const files = parseDiff(diff);
  const findings: string[] = [];
  const itemFile = normalizePath(item.file);
  let changedLines = 0;

  for (const file of files) {
    if (file.path !== itemFile) {
      findings.push(`file outside item: ${file.path} (expected ${itemFile})`);
    }
    if (isProtectedConfig(file.path)) {
      findings.push(`protected config file changed: ${file.path}`);
    }
    changedLines += file.added.length + file.removed.length;
    for (const line of file.added) {
      if (SKIP_ONLY_TODO.test(line)) {
        findings.push(`adds .skip/.only/.todo in ${file.path}: ${line.trim()}`);
      }
      if (ANALYSIS_SUPPRESSION.test(line)) {
        findings.push(`adds analysis suppression in ${file.path}: ${line.trim()}`);
      }
    }
    for (const line of file.removed) {
      if (TEST_DECLARATION.test(line)) {
        findings.push(`removes test declaration in ${file.path}: ${line.trim()}`);
      }
      if (ASSERTION.test(line)) {
        findings.push(`removes assertion in ${file.path}: ${line.trim()}`);
      }
    }
  }

  if (changedLines > limits.maxChangedLines) {
    findings.push(`changed lines ${changedLines} exceed limit ${limits.maxChangedLines}`);
  }

  return {
    ok: findings.length === 0,
    findings,
    changedLines,
    files: files.map((file) => file.path)
  };
}
