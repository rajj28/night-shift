import { sanitizeLesson } from "./lessons.ts";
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

function oldCodeFailed(result: CommandResult, rule: string): { failed: boolean; reason?: string } {
  if (result.timedOut) {
    if (isS8786(rule)) return { failed: true };
    return { failed: false, reason: "proof test timed out on the old code" };
  }
  if (result.exitCode === 0) {
    return { failed: false, reason: "proof test passed on the old code" };
  }
  return { failed: true };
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
    const oldCheck = oldCodeFailed(oldResult, item.rule);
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
  prNumber: number | null;
  prUrl: string | null;
}

function itemDetails(events: LedgerEvent[], itemId: string): ItemDetails {
  let file = "";
  let rule = "";
  let prNumber: number | null = null;
  let prUrl: string | null = null;
  for (const event of events) {
    if (event.itemId !== itemId) continue;
    const data = isRecord(event.data) ? event.data : {};
    if (file === "" && typeof data.file === "string" && data.file.trim() !== "") file = data.file;
    if (rule === "" && typeof data.rule === "string" && data.rule.trim() !== "") rule = data.rule;
    if (typeof data.prNumber === "number" && Number.isFinite(data.prNumber)) prNumber = data.prNumber;
    if (typeof data.prUrl === "string" && data.prUrl.trim() !== "") prUrl = data.prUrl;
  }
  return { file, rule, prNumber, prUrl };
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

/**
 * Render the "Bugs proven" section from the ledger, or an empty string when
 * there are no proven bugs and no items without proof.
 */
export function renderBugsProven(events: LedgerEvent[]): string {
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
  if (latest.size === 0) return "";
  const repo = repoFromEvents(events);
  const proven: string[] = [];
  const noProof: string[] = [];
  for (const [itemId, entry] of latest) {
    const details = itemDetails(events, itemId);
    const file = details.file !== "" ? details.file : "not recorded";
    if ("noProof" in entry.proof) {
      noProof.push(`- ${repo}: \`${file}\` — no proof: ${entry.proof.noProof}`);
      continue;
    }
    if (entry.proof.failedOnOld && entry.proof.passedOnNew) {
      const rule = details.rule !== "" ? details.rule : "not recorded";
      const pr = formatPrLink(details.prNumber, details.prUrl);
      proven.push(`- ${repo}: \`${file}\` — ${rule} — PR ${pr}`);
    } else {
      const reason = entry.findings.length > 0 ? entry.findings.join("; ") : "proof failed";
      noProof.push(`- ${repo}: \`${file}\` — no proof: ${reason}`);
    }
  }
  if (proven.length === 0 && noProof.length === 0) return "";
  return ["## Bugs proven", "", ...proven, ...noProof].join("\n");
}
