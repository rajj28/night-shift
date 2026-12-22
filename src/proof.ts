import { basename } from "node:path";
import { sanitizeLesson } from "./lessons.ts";
import { REPORTED_BUG_RULE } from "./queue.ts";
import type {
  CommandResult,
  Config,
  Item,
  LedgerEvent,
  ProofConfig,
  WorkspacePort
} from "./types.ts";

export interface ProofPassed {
  file: string;
  failedOnOld: boolean;
  passedOnNew: boolean;
  oldOutput: string;
}

export interface ProofNoProof {
  noProof: string;
}

export type ProofRecord = ProofPassed | ProofNoProof;

export interface ProofCheckResult {
  ok: boolean;
  findings: string[];
  proof?: ProofRecord;
}

export interface CheckProofInput {
  config: Config;
  item: Item;
  workspace: WorkspacePort;
  codeSummary?: string;
  timeoutMs: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Resolve the proof test path for an item id. */
export function proofFileFor(proof: ProofConfig, itemId: string): string {
  return proof.file.replaceAll("{id}", itemId);
}

/** Resolve the proof command for a proof test path. */
export function proofCommandFor(proof: ProofConfig, file: string): string {
  return proof.command.replaceAll("{file}", file);
}

/** True when the item's rule is configured for proof tests. */
export function isProofItem(config: Config, item: Item): boolean {
  return config.proof !== undefined && config.proof.rules.includes(item.rule);
}

/** Extract the reason from a NO-PROOF line in Tirion's final message. */
export function parseNoProof(summary: string): string | null {
  for (const line of summary.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("NO-PROOF:")) continue;
    const reason = trimmed.slice("NO-PROOF:".length).trim();
    if (reason !== "") return reason;
  }
  return null;
}

/** Return the last lines of command output, redacted. */
export function lastLines(text: string, count = 5): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines
    .slice(-count)
    .map((line) => sanitizeLesson(line))
    .join("\n");
}

function isS8786(rule: string): boolean {
  return rule === "S8786" || rule.endsWith(":S8786");
}

const MISSING_MODULE_PATTERNS: readonly RegExp[] = [
  /Cannot find module\b/i,
  /\bMODULE_NOT_FOUND\b/,
  /\bERR_MODULE_NOT_FOUND\b/,
  /Cannot find package\b/i,
  /Failed to load file\b/i,
  /\bERR_PACKAGE_PATH_NOT_EXPORTED\b/
];
const MISSING_EXPORT_PATTERNS: readonly RegExp[] = [
  /does not provide an export named/i,
  /has no exported member/i,
  /is not exported from/i,
  /\bERR_EXPORT_NOT_FOUND\b/,
  /The requested module [^\n]{0,300}? does not provide an export/i
];
const TYPE_ERROR_PATTERNS: readonly RegExp[] = [
  /TypeError: [^\n]{0,300}? is not a function/,
  /TypeError: [^\n]{0,300}? is not a constructor/
];

const PROOF_FILE_READ = /\b(?:readFile|readFileSync|createReadStream|readdir|readdirSync|openSync|readSync)\b/;
const PROOF_PROCESS = /\b(?:child_process|execSync|execFile|execFileSync|spawnSync|process\.binding)\b|\bspawn\s*\(/;
const PROOF_LOCATION = /\b(?:__dirname|__filename|import\.meta|process\.env\.PWD|process\.argv|module\.filename|module\.path)\b|\bprocess\.cwd\s*\(/;

/** Refuse proof test lines that read files, start processes or depend on their location. */
export function proofFileProblems(lines: string[]): string[] {
  const text = lines.join("\n");
  const problems: string[] = [];
  const fileRead = PROOF_FILE_READ.exec(text);
  if (fileRead !== null) problems.push(`proof test reads files from disk: ${fileRead[0]}`);
  const process = PROOF_PROCESS.exec(text);
  if (process !== null) problems.push(`proof test starts a process: ${process[0]}`);
  const location = PROOF_LOCATION.exec(text);
  if (location !== null) {
    problems.push(`proof test depends on its folder or how it was started: ${location[0]}`);
  }
  return problems;
}

function firstMatchingLine(text: string, patterns: readonly RegExp[]): string | null {
  for (const line of text.split(/\r?\n/)) {
    for (const pattern of patterns) {
      if (pattern.test(line)) return line.trim();
    }
  }
  return null;
}

function crashReason(output: string): string | null {
  const missingModule = firstMatchingLine(output, MISSING_MODULE_PATTERNS);
  if (missingModule !== null) return missingModule;
  const syntax = firstMatchingLine(output, [/\bSyntaxError\b/]);
  if (syntax !== null) return syntax;
  const missingExport = firstMatchingLine(output, MISSING_EXPORT_PATTERNS);
  if (missingExport !== null) return missingExport;
  return firstMatchingLine(output, TYPE_ERROR_PATTERNS);
}

function foundNoTests(output: string, file: string): boolean {
  if (/No tests were run\./i.test(output)) return true;
  if (/\b0 passing\b/.test(output) && !/\b[1-9]\d{0,8} failing\b/.test(output)) return true;
  if (/# tests 0\b/.test(output) || /ℹ tests 0\b/.test(output)) return true;
  const base = basename(file);
  const subtestNames = [...output.matchAll(/^# Subtest: (.+)$/gm)].map((match) =>
    (match[1] ?? "").trim()
  );
  if (subtestNames.length === 1 && (subtestNames[0] === base || subtestNames[0] === file)) return true;
  const specLines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[✔✖]\s/.test(line));
  if (specLines.length === 1 && specLines[0]?.includes(base) === true) return true;
  return false;
}

function assertionFailed(output: string): boolean {
  if (
    /\bAssertionError\b/.test(output) &&
    (/\b[1-9]\d{0,8} failing\b/.test(output) || /^[ \t]*[1-9]\d{0,8}\)[ \t]/m.test(output))
  ) {
    return true;
  }
  if (
    /(?:\bERR_ASSERTION\b|\bAssertionError\b)/.test(output) &&
    (/# fail [1-9]\d{0,8}\b/.test(output) || /ℹ fail [1-9]\d{0,8}\b/.test(output))
  ) {
    return true;
  }
  if (
    /^not ok \d{1,9} (?!global failure)/m.test(output) &&
    /^# fail [1-9]\d{0,8}\b/m.test(output) &&
    /^[ \t]+actual[ \t]*:/m.test(output) &&
    /^[ \t]+expected[ \t]*:/m.test(output)
  ) {
    return true;
  }
  const summary = /(\d{1,9}) tests, (\d{1,9}) assertions, (\d{1,9}) failed tests, (\d{1,9}) failed assertions/.exec(output);
  if (summary !== null) {
    const tests = Number(summary[1]);
    const failedTests = Number(summary[3]);
    const failedAssertions = Number(summary[4]);
    if (
      tests > 0 &&
      failedTests > 0 &&
      failedAssertions > 0 &&
      !/^[ \t]*[A-Za-z]*Error:/m.test(output)
    ) {
      return true;
    }
  }
  return false;
}

function oldCodeFailed(
  result: CommandResult,
  rule: string,
  file: string
): { failed: boolean; reason?: string } {
  if (result.timedOut) {
    if (isS8786(rule)) return { failed: true };
    return { failed: false, reason: "proof test timed out on the old code" };
  }
  const output = outputOf(result);
  if (result.exitCode === 0) {
    if (foundNoTests(output, file)) {
      return { failed: false, reason: "proof test ran no tests on the old code" };
    }
    return { failed: false, reason: "proof test passed on the old code" };
  }
  const crash = crashReason(output);
  if (crash !== null) {
    return { failed: false, reason: `proof test crashed on the old code: ${crash}` };
  }
  if (foundNoTests(output, file)) {
    return { failed: false, reason: "proof test ran no tests on the old code" };
  }
  if (assertionFailed(output)) return { failed: true };
  return { failed: false, reason: "proof test did not fail with an assertion on the old code" };
}

function newCodePassed(result: CommandResult): boolean {
  return !result.timedOut && result.exitCode === 0;
}

function outputOf(result: CommandResult): string {
  return `${result.stdout}\n${result.stderr}`;
}

/**
 * Check a proof item: the test must fail on the base commit and pass on the fix.
 * The item's worktree is never switched to old code; a temporary worktree is used.
 */
export async function checkProof(input: CheckProofInput): Promise<ProofCheckResult> {
  const { config, item, workspace, codeSummary, timeoutMs } = input;
  const proof = config.proof;
  if (proof === undefined || !proof.rules.includes(item.rule)) {
    return { ok: true, findings: [] };
  }
  const file = proofFileFor(proof, item.id);
  const exists = await workspace.proofFileExists(item, file);
  if (!exists) {
    if (item.rule === REPORTED_BUG_RULE) {
      return { ok: false, findings: ["a reported bug needs a proof test"] };
    }
    const reason = parseNoProof(codeSummary ?? "");
    if (reason !== null) {
      return { ok: true, findings: [], proof: { noProof: reason } };
    }
    return {
      ok: false,
      findings: [`proof test file ${file} is missing and no NO-PROOF line was given`]
    };
  }
  const command = proofCommandFor(proof, file);
  let attempted = false;
  try {
    attempted = true;
    await workspace.prepareProof(item);
    await workspace.copyProofFile(item, file);
    const oldResult = await workspace.runProof(item, command, timeoutMs);
    const oldOutput = lastLines(outputOf(oldResult));
    const oldCheck = oldCodeFailed(oldResult, item.rule, file);
    if (!oldCheck.failed) {
      const reason = oldCheck.reason ?? "proof test did not fail on the old code";
      return {
        ok: false,
        findings: [reason],
        proof: { file, failedOnOld: false, passedOnNew: false, oldOutput }
      };
    }
    const newResult = await workspace.run(item, command, timeoutMs);
    const passedOnNew = newCodePassed(newResult);
    if (!passedOnNew) {
      const reason = newResult.timedOut
        ? "proof test timed out on the new code"
        : "proof test failed on the new code";
      return {
        ok: false,
        findings: [reason],
        proof: { file, failedOnOld: true, passedOnNew: false, oldOutput }
      };
    }
    const repeatResult = await workspace.runProof(item, command, timeoutMs);
    const repeatCheck = oldCodeFailed(repeatResult, item.rule, file);
    if (!repeatCheck.failed) {
      return {
        ok: false,
        findings: ["proof test is not repeatable: it did not fail on the old code the second time"],
        proof: { file, failedOnOld: true, passedOnNew: true, oldOutput }
      };
    }
    return {
      ok: true,
      findings: [],
      proof: { file, failedOnOld: true, passedOnNew: true, oldOutput }
    };
  } finally {
    if (attempted) {
      try {
        await workspace.cleanupProof(item);
      } catch {
        // Cleanup is best-effort; prepareProof removes a leftover on resume.
      }
    }
  }
}

function proofRecordFromData(data: Record<string, unknown>): ProofRecord | null {
  const proof = data.proof;
  if (!isRecord(proof)) return null;
  if (typeof proof.noProof === "string" && proof.noProof.trim() !== "") {
    return { noProof: proof.noProof };
  }
  if (
    typeof proof.file === "string" &&
    typeof proof.failedOnOld === "boolean" &&
    typeof proof.passedOnNew === "boolean" &&
    typeof proof.oldOutput === "string"
  ) {
    return {
      file: proof.file,
      failedOnOld: proof.failedOnOld,
      passedOnNew: proof.passedOnNew,
      oldOutput: proof.oldOutput
    };
  }
  return null;
}

/** Find the proof result saved in the test step for an item attempt. */
export function proofFromLedger(
  events: LedgerEvent[],
  itemId: string,
  attempt: number
): ProofRecord | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (event.kind !== "step.finished" || event.step !== "test") continue;
    if (event.itemId !== itemId || event.attempt !== attempt) continue;
    const data = isRecord(event.data) ? event.data : {};
    const proof = proofRecordFromData(data);
    if (proof !== null) return proof;
  }
  return null;
}

interface ItemDetails {
  file: string;
  rule: string;
  reportLabel: string | null;
  messages: string[];
  prNumber: number | null;
  prUrl: string | null;
}

function messagesFromData(data: Record<string, unknown>): string[] {
  const messages: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value === "string" && value.trim() !== "") messages.push(value.trim());
  };
  if (Array.isArray(data.messages)) {
    for (const entry of data.messages) {
      if (isRecord(entry)) add(entry.message);
      else add(entry);
    }
  }
  add(data.message);
  add(data.sonarMessage);
  return messages;
}

function itemDetails(events: LedgerEvent[], itemId: string): ItemDetails {
  let file = "";
  let rule = "";
  let reportLabel: string | null = null;
  const messages: string[] = [];
  let prNumber: number | null = null;
  let prUrl: string | null = null;
  for (const event of events) {
    if (event.itemId !== itemId) continue;
    const data = isRecord(event.data) ? event.data : {};
    if (file === "" && typeof data.file === "string" && data.file.trim() !== "") file = data.file;
    if (rule === "" && typeof data.rule === "string" && data.rule.trim() !== "") rule = data.rule;
    if (reportLabel === null && typeof data.reportLabel === "string" && data.reportLabel.trim() !== "") {
      reportLabel = data.reportLabel.trim();
    }
    if (messages.length === 0) messages.push(...messagesFromData(data));
    if (typeof data.prNumber === "number" && Number.isFinite(data.prNumber)) prNumber = data.prNumber;
    if (typeof data.prUrl === "string" && data.prUrl.trim() !== "") prUrl = data.prUrl;
  }
  return { file, rule, reportLabel, messages, prNumber, prUrl };
}

function repoFromEvents(events: LedgerEvent[]): string {
  for (const event of events) {
    const data = isRecord(event.data) ? event.data : {};
    if (typeof data.repo === "string" && data.repo.trim() !== "") return data.repo.trim();
  }
  for (const event of events) {
    const data = isRecord(event.data) ? event.data : {};
    const url = typeof data.prUrl === "string" ? data.prUrl : "";
    const match = /github\.com\/[^/]+\/([^/]+)\/pull\//i.exec(url);
    if (match?.[1] !== undefined) return match[1];
  }
  return "not recorded";
}

function formatPrLink(prNumber: number | null, prUrl: string | null): string {
  if (prUrl !== null) {
    const label = prNumber === null ? "PR" : `#${prNumber}`;
    return `[${label}](${prUrl})`;
  }
  if (prNumber !== null) return `#${prNumber} (link not recorded)`;
  return "not recorded";
}

interface LatestProof {
  proof: ProofRecord;
  findings: string[];
}

function describeIssue(details: ItemDetails): string {
  if (details.reportLabel !== null) return details.reportLabel;
  const messages = [...new Set(details.messages)];
  if (messages.length === 0) return details.rule !== "" ? details.rule : "not recorded";
  const text = messages.join("; ");
  return details.rule !== "" ? `${text} (${details.rule})` : text;
}

export interface BugsProvenSummary {
  lines: string[];
  provenCount: number;
  hasResults: boolean;
}

/** Collect the "Bugs proven" lines for one ledger, optionally naming the repo. */
export function collectBugsProven(events: LedgerEvent[], repoOverride?: string): BugsProvenSummary {
  const latest = new Map<string, LatestProof>();
  for (const event of events) {
    if (event.kind !== "step.finished" || event.step !== "test" || event.itemId === undefined) continue;
    const data = isRecord(event.data) ? event.data : {};
    const proof = proofRecordFromData(data);
    if (proof === null) continue;
    const findings = Array.isArray(data.findings)
      ? data.findings.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
      : [];
    latest.set(event.itemId, { proof, findings });
  }
  if (latest.size === 0) return { lines: [], provenCount: 0, hasResults: false };
  const repo = repoOverride ?? repoFromEvents(events);
  const merged = new Set<string>();
  for (const event of events) {
    if (event.kind === "item.merged" && event.itemId !== undefined) merged.add(event.itemId);
  }
  const proven: string[] = [];
  const unmerged: string[] = [];
  const noProof: string[] = [];
  let provenCount = 0;
  for (const [itemId, entry] of latest) {
    const details = itemDetails(events, itemId);
    const file = details.file !== "" ? details.file : "not recorded";
    if ("noProof" in entry.proof) {
      noProof.push(`- ${repo}: \`${file}\` — no proof: ${entry.proof.noProof}`);
      continue;
    }
    if (entry.proof.failedOnOld && entry.proof.passedOnNew) {
      provenCount += 1;
      const what = describeIssue(details);
      const pr = formatPrLink(details.prNumber, details.prUrl);
      if (merged.has(itemId)) {
        proven.push(`- ${repo}: \`${file}\` — ${what} — PR ${pr}`);
      } else {
        const prPart = pr === "not recorded" ? "" : ` — PR ${pr}`;
        unmerged.push(`- ${repo}: \`${file}\` — ${what} — proven but not merged${prPart}`);
      }
    } else {
      const reason = entry.findings.length > 0 ? entry.findings.join("; ") : "proof failed";
      noProof.push(`- ${repo}: \`${file}\` — no proof: ${reason}`);
    }
  }
  const lines = [...proven, ...unmerged, ...noProof];
  return { lines, provenCount, hasResults: lines.length > 0 };
}

/**
 * Render the "Bugs proven" section from the ledger, or an empty string when
 * there are no proven bugs and no items without proof.
 */
export function renderBugsProven(events: LedgerEvent[]): string {
  const summary = collectBugsProven(events);
  if (!summary.hasResults) return "";
  return ["## Bugs proven", "", ...summary.lines].join("\n");
}
