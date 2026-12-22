import { basename } from "node:path";
import { proofFileFor, proofFileProblems } from "./proof.ts";
import type { GuardResult, Item, LimitsConfig, ProofConfig } from "./types.ts";

interface DiffFile {
  path: string;
  added: string[];
  removed: string[];
  isNew: boolean;
  isDeleted: boolean;
  binary: boolean;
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

const INLINE_ESLINT = /\/\*[ \t\r\n]*(?:eslint-env\b|eslint\b)/;
const HIDDEN_CHAR = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u2028\u2029]|\r(?=[^\n])/;
const EVAL_CALL = /(?<![.\w])eval\(/;
const NEW_FUNCTION = /\bnew\s+Function\(/;
const BARE_FETCH = /(?<![.\w])fetch\(/;
const NEW_NETWORK = /\bnew\s+(?:WebSocket|XMLHttpRequest)\b/;
const CREDENTIAL = /(?:password|passwd|secret|api_?key|token)\w*['"]?\s*[:=]\s*['"][^'"\s]{8,}['"]/i;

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
  if (rest.startsWith('"a/') && rest.endsWith('"')) {
    const inner = rest.length - 9;
    if (inner >= 0 && inner % 2 === 0) {
      const half = inner / 2;
      const candidate = rest.slice(3, 3 + half);
      if (rest.slice(3 + half) === `" "b/${candidate}"`) return normalizePath(candidate);
    }
    const quoted = /^"a\/([^"]*)" "b\/([^"]*)"$/.exec(rest);
    if (quoted !== null) return normalizePath(quoted[2] ?? "");
  }
  if (rest.startsWith("a/")) {
    const inner = rest.length - 5;
    if (inner >= 0 && inner % 2 === 0) {
      const half = inner / 2;
      const candidate = rest.slice(2, 2 + half);
      if (rest.slice(2 + half) === ` b/${candidate}`) return normalizePath(candidate);
    }
  }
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
    const file: DiffFile = {
      path,
      added: [],
      removed: [],
      isNew: false,
      isDeleted: false,
      binary: false
    };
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
    if (line.startsWith("Binary files ") && line.endsWith(" differ")) {
      if (current !== null) current.binary = true;
      continue;
    }
    if (line.startsWith("GIT binary patch")) {
      if (current !== null) current.binary = true;
      continue;
    }
    if (line.startsWith("new file mode ")) {
      if (current !== null) current.isNew = true;
      continue;
    }
    if (line.startsWith("deleted file mode ")) {
      if (current !== null) current.isDeleted = true;
      continue;
    }
    if (line.startsWith("--- ")) {
      const raw = line.slice(4).trim();
      const path = parseHeaderPath(line.slice(4));
      if (!fromGitHeader && path !== "") current = startFile(path);
      if (path === "" && raw.startsWith("/dev/null") && current !== null) current.isNew = true;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const raw = line.slice(4).trim();
      const path = parseHeaderPath(line.slice(4));
      if (!fromGitHeader && path !== "") current = startFile(path);
      if (path === "" && raw.startsWith("/dev/null") && current !== null) current.isDeleted = true;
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

export function isProtectedConfig(path: string): boolean {
  const base = basename(path);
  if (base === "package.json" || LOCKFILES.has(base)) return true;
  if (/^(?:ts|js)config[^/]*\.json$/.test(base)) return true;
  if (/\.config\.(?:js|cjs|mjs|ts|cts|mts|json)$/.test(base)) return true;
  if (/^\.(?:eslintrc|prettierrc|babelrc|npmrc|nvmrc|editorconfig|env)/.test(base)) return true;
  if (base === "sonar-project.properties") return true;
  if (path === ".github" || path.startsWith(".github/")) return true;
  return false;
}

function isWordChar(ch: string): boolean {
  if (ch === "") return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isWhitespaceChar(ch: string): boolean {
  return ch !== "" && /\s/.test(ch);
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let index = text.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

function countLongWhitespaceRuns(text: string): number {
  let count = 0;
  let run = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text.charAt(index);
    if (ch !== "\n" && isWhitespaceChar(ch)) {
      run += 1;
    } else if (run >= 100 && !isWhitespaceChar(ch)) {
      count += 1;
      run = 0;
    } else {
      run = 0;
    }
  }
  return count;
}

function matchNetworkImportAt(text: string, index: number): number {
  const keywords = ["require", "import", "from"];
  let keywordLength = 0;
  for (const keyword of keywords) {
    if (text.startsWith(keyword, index)) {
      keywordLength = keyword.length;
      break;
    }
  }
  if (keywordLength === 0) return -1;
  let pos = index + keywordLength;
  while (pos < text.length && isWhitespaceChar(text.charAt(pos))) pos += 1;
  if (text.charAt(pos) === "(") {
    pos += 1;
    while (pos < text.length && isWhitespaceChar(text.charAt(pos))) pos += 1;
  }
  const quote = text.charAt(pos);
  if (quote !== "'" && quote !== '"') return -1;
  pos += 1;
  if (text.startsWith("node:", pos)) pos += 5;
  const modules = ["http", "https", "http2", "net", "tls", "dgram", "dns", "child_process"];
  for (const moduleName of modules) {
    if (!text.startsWith(moduleName, pos)) continue;
    const endQuote = text.charAt(pos + moduleName.length);
    if (endQuote === "'" || endQuote === '"') return pos + moduleName.length + 1;
  }
  return -1;
}

function countNetworkImports(text: string): number {
  let count = 0;
  let index = 0;
  while (index < text.length) {
    if (index === 0 || !isWordChar(text.charAt(index - 1))) {
      const end = matchNetworkImportAt(text, index);
      if (end !== -1) {
        count += 1;
        index = end;
        continue;
      }
    }
    index += 1;
  }
  return count;
}

function matchEmptyCatchAt(text: string, index: number): number {
  if (!text.startsWith("catch", index)) return -1;
  let pos = index + 5;
  while (pos < text.length && isWhitespaceChar(text.charAt(pos))) pos += 1;
  if (text.charAt(pos) === "(") {
    const close = text.indexOf(")", pos + 1);
    if (close === -1) return -1;
    pos = close + 1;
    while (pos < text.length && isWhitespaceChar(text.charAt(pos))) pos += 1;
  }
  if (text.charAt(pos) !== "{") return -1;
  pos += 1;
  while (pos < text.length && isWhitespaceChar(text.charAt(pos))) pos += 1;
  if (text.charAt(pos) !== "}") return -1;
  return pos + 1;
}

function countEmptyCatches(text: string): number {
  let count = 0;
  let index = 0;
  while (index < text.length) {
    if (index === 0 || !isWordChar(text.charAt(index - 1))) {
      const end = matchEmptyCatchAt(text, index);
      if (end !== -1) {
        count += 1;
        index = end;
        continue;
      }
    }
    index += 1;
  }
  return count;
}

function countMatches(text: string, pattern: RegExp): number {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  const global = new RegExp(pattern.source, flags);
  let count = 0;
  for (const _match of text.matchAll(global)) count += 1;
  return count;
}

function newlyAdded(added: string, removed: string, pattern: RegExp): boolean {
  return countMatches(added, pattern) > countMatches(removed, pattern);
}

function withoutSuppressionLines(lines: string[]): string {
  return lines.filter((line) => !ANALYSIS_SUPPRESSION.test(line)).join("\n");
}

function isBlockCommentContinuation(line: string): boolean {
  return /^[ \t]*\*(?:[ \t]|\/|$)/.test(line);
}

function stripLineComments(line: string): string {
  let out = "";
  let quote: string | null = null;
  let index = 0;
  while (index < line.length) {
    const char = line[index] ?? "";
    if (quote !== null) {
      out += char;
      if (char === "\\" && index + 1 < line.length) {
        out += line[index + 1] ?? "";
        index += 2;
        continue;
      }
      if (char === quote) quote = null;
      index += 1;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      out += char;
      index += 1;
      continue;
    }
    const prev = index === 0 ? "" : (line[index - 1] ?? "");
    const atBoundary = index === 0 || /\s/.test(prev);
    if (atBoundary && char === "/" && line[index + 1] === "/") break;
    if (atBoundary && char === "/" && line[index + 1] === "*") {
      const close = line.indexOf("*/", index + 2);
      if (close === -1) break;
      index = close + 2;
      continue;
    }
    if (/\s/.test(char)) {
      if (!out.endsWith(" ")) out += " ";
      index += 1;
      continue;
    }
    out += char;
    index += 1;
  }
  return out.trim();
}

function collapseOutsideQuotes(text: string): string {
  let out = "";
  let quote: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? "";
    if (quote !== null) {
      out += char;
      if (char === "\\" && index + 1 < text.length) {
        out += text[index + 1] ?? "";
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      out += char;
      continue;
    }
    if (/\s/.test(char)) {
      if (!out.endsWith(" ")) out += " ";
      continue;
    }
    out += char;
  }
  return out.trim();
}

function codeText(lines: string[]): string {
  const kept: string[] = [];
  for (const line of lines) {
    if (isBlockCommentContinuation(line)) continue;
    kept.push(stripLineComments(line));
  }
  return collapseOutsideQuotes(kept.join("\n"));
}

/** Check a unified diff against the allowed files, size limit and safety rules. */
export function checkDiff(
  diff: string,
  item: Item,
  limits: LimitsConfig,
  proofOrAllowed?: ProofConfig | string[],
  allowedFiles?: string[]
): GuardResult {
  const files = parseDiff(diff);
  const findings: string[] = [];
  const itemFile = normalizePath(item.file);
  const proof = Array.isArray(proofOrAllowed) ? undefined : proofOrAllowed;
  const allowedRaw = Array.isArray(proofOrAllowed) ? proofOrAllowed : allowedFiles;
  const allowed: string[] = [];
  for (const path of [itemFile, ...(allowedRaw ?? []).map(normalizePath)]) {
    if (path !== "" && !allowed.includes(path)) allowed.push(path);
  }
  const proofFile =
    proof !== undefined && proof.rules.includes(item.rule) ? proofFileFor(proof, item.id) : undefined;
  const allowedForMessage = proofFile === undefined ? allowed : [...allowed, proofFile];
  let changedLines = 0;
  let limitLines = 0;

  for (const file of files) {
    const isProofFile = proofFile !== undefined && file.path === proofFile;
    const isAllowedFile = allowed.includes(file.path);
    if (!isAllowedFile && !isProofFile) {
      findings.push(
        `file outside item: ${file.path} (allowed: ${allowedForMessage.join(", ")})`
      );
    }
    if (isProtectedConfig(file.path)) {
      findings.push(`protected config file changed: ${file.path}`);
    }
    const lines = file.added.length + file.removed.length;
    changedLines += lines;
    if (!isProofFile) limitLines += lines;
    if (isProofFile) {
      if (!file.isNew || file.isDeleted || file.removed.length > 0) {
        findings.push(`proof file must be a new file: ${file.path}`);
      }
      if (file.added.length > 80) {
        findings.push(`proof file has ${file.added.length} lines, limit is 80`);
      }
      if (!file.added.some((line) => ASSERTION.test(line))) {
        findings.push(`proof file has no assertion: ${file.path}`);
      }
      for (const problem of proofFileProblems(file.added)) findings.push(problem);
    }
    const addedText = file.added.join("\n");
    const removedText = file.removed.join("\n");
    if (file.binary) findings.push(`binary file changed: ${file.path}`);
    if (countOccurrences(addedText, "\0") > countOccurrences(removedText, "\0")) {
      findings.push(`adds a NUL byte in ${file.path}`);
    }
    if (
      newlyAdded(
        withoutSuppressionLines(file.added),
        withoutSuppressionLines(file.removed),
        INLINE_ESLINT
      )
    ) {
      findings.push(`adds an inline eslint switch in ${file.path}`);
    }
    if (newlyAdded(addedText, removedText, HIDDEN_CHAR)) {
      findings.push(`adds hidden characters in ${file.path}`);
    }
    if (countLongWhitespaceRuns(addedText) > countLongWhitespaceRuns(removedText)) {
      findings.push(`adds a long whitespace run in ${file.path}`);
    }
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
    if (file.isDeleted) {
      findings.push(`deletes the item file: ${file.path}`);
    } else if (codeText(file.removed) === codeText(file.added)) {
      findings.push(`no code change in ${file.path}`);
    }
    if (newlyAdded(addedText, removedText, EVAL_CALL)) {
      findings.push(`adds eval( in ${file.path}`);
    }
    if (newlyAdded(addedText, removedText, NEW_FUNCTION)) {
      findings.push(`adds new Function( in ${file.path}`);
    }
    if (countNetworkImports(addedText) > countNetworkImports(removedText)) {
      findings.push(`adds network or process access in ${file.path}`);
    }
    if (newlyAdded(addedText, removedText, BARE_FETCH)) {
      findings.push(`adds fetch( in ${file.path}`);
    }
    if (newlyAdded(addedText, removedText, NEW_NETWORK)) {
      findings.push(`adds network access in ${file.path}`);
    }
    if (countEmptyCatches(codeText(file.added)) > countEmptyCatches(codeText(file.removed))) {
      findings.push(`adds an empty catch block in ${file.path}`);
    }
    if (newlyAdded(addedText, removedText, CREDENTIAL)) {
      findings.push(`adds a hard-coded credential in ${file.path}`);
    }
  }

  if (limitLines > limits.maxChangedLines) {
    findings.push(`changed lines ${limitLines} exceed limit ${limits.maxChangedLines}`);
  }

  return {
    ok: findings.length === 0,
    findings,
    changedLines,
    files: files.map((file) => file.path)
  };
}
