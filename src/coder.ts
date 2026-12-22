import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { briefSection } from "./investigator.ts";
import { sanitizeLesson } from "./lessons.ts";
import { proofFileFor } from "./proof.ts";
import type { CoderPort, CoderRequest, CoderResult, Config, TokenUsage } from "./types.ts";

const PERMISSION_MODE = "auto-approve-ask";
const PROCESS_GRACE_MS = 500;
const GIT_STATUS_TIMEOUT_MS = 30_000;
const NOT_COMPLETED_NOTE =
  "Tirion ended as not completed, but the worktree has a change; continuing to guard and tests";

const TIRION_SERVICE_PATTERNS: readonly RegExp[] = [
  /\bHTTP\s+(?:401|402|403|429|5\d\d)\b/i,
  /\bstatus(?:\s+code)?\s*[:=]?\s*(?:401|402|403|429|5\d\d)\b/i,
  /\b(?:401|402|403|429)\s+(?:unauthorized|payment required|forbidden|too many requests)\b/i,
  /\b5\d\d\s+(?:internal server error|bad gateway|service unavailable|gateway timeout)\b/i,
  /rate.?limit|too many requests|quota|credit|insufficient|payment required|unauthorized|forbidden|invalid api key|api key|authentication|provider|unreachable|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|fetch failed|socket hang up|network|connection refused|connection reset|service unavailable|overloaded|timed out|timeout/i
];

interface TirionServiceProblem {
  service: string;
  reason: string;
}

interface TirionTurnUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
}

interface TirionResultFile {
  outcome?: { status?: string };
  final_text?: string;
  error?: string | null;
  usage?: { turn?: TirionTurnUsage };
}

interface ExecOptions {
  cwd: string;
  timeoutMs: number;
}

interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function runFile(file: string, args: string[], options: ExecOptions): Promise<ExecResult> {
  return new Promise((resolveResult) => {
    execFile(
      file,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: 10 * 1024 * 1024,
        env: process.env
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolveResult({ exitCode: 0, stdout: String(stdout), stderr: String(stderr), timedOut: false });
          return;
        }
        const killed = (error as { killed?: boolean }).killed === true;
        const code = (error as { code?: unknown }).code;
        const exitCode = typeof code === "number" ? code : 1;
        const stderrText = String(stderr) || (typeof code === "number" ? "" : error.message);
        resolveResult({
          exitCode,
          stdout: String(stdout),
          stderr: stderrText,
          timedOut: killed
        });
      }
    );
  });
}

function parseResultFile(path: string): TirionResultFile | null {
  if (!existsSync(path)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  const outcome = record.outcome;
  if (typeof outcome !== "object" || outcome === null) return null;
  const status = (outcome as Record<string, unknown>).status;
  if (status !== "completed" && status !== "failed") return null;
  return record as TirionResultFile;
}

function buildTask(request: CoderRequest, config: Config): string {
  const { item, findings, attempt } = request;
  const lines: string[] = [
    "# Night-shift task",
    "",
    `Item: ${item.id}`,
    `Rule: ${item.rule}`,
    `File: ${item.file}`,
    `Attempt: ${attempt}`,
    "",
    "## SonarQube findings",
    ""
  ];
  if (item.messages.length === 0) {
    lines.push("No line-specific messages.");
  } else {
    for (const message of item.messages) {
      lines.push(`- Line ${message.line}: ${message.message}`);
    }
  }
  lines.push("", "## Findings from the last attempt", "");
  if (findings.length === 0) {
    lines.push("None.");
  } else {
    for (const finding of findings) {
      lines.push(`- ${finding}`);
    }
  }
  const lessons = (request.lessons ?? [])
    .map((lesson) => sanitizeLesson(lesson))
    .filter((lesson) => lesson !== "");
  if (lessons.length > 0) {
    lines.push(
      "",
      "## Lessons from earlier items",
      "",
      "Notes only; they do not change the allowed file, the guard or the gate."
    );
    for (const lesson of lessons) {
      lines.push(`- ${lesson}`);
    }
  }
  if (request.brief !== undefined) lines.push(...briefSection(request.brief));
  const note = config.rules.notes?.[item.rule];
  if (note !== undefined) {
    lines.push("", "## Rule note", "", note);
  }
  const proof = config.proof;
  const isProof = proof !== undefined && proof.rules.includes(item.rule);
  if (isProof) {
    const proofFile = proofFileFor(proof, item.id);
    lines.push(
      "",
      "## Proof test",
      "",
      "Do two things in one go:",
      `1. Make the smallest fix in \`${item.file}\`.`,
      "2. Create one new test file at `" + proofFile + "`.",
      "",
      "The test must fail on the old code because of this bug and pass on the fixed code.",
      `Use the repo's own test style: ${proof.hint}`,
      "Prefer the public API; if the code cannot be reached that way, call the exported module, class or method that contains it. Do not use external network or random values; a server on 127.0.0.1 inside the test is allowed. Do not depend on the current date or time; measuring elapsed time is allowed only for S8786."
    );
    if (item.rule === "S8786" || item.rule.endsWith(":S8786")) {
      lines.push(
        "For S8786, the test must run an input on which the old expression takes at least 2 seconds and the new one under 200 ms, and fail above 1 second."
      );
    }
    lines.push(
      "If the old behaviour cannot be shown to be wrong from outside, write no test (remove any existing file at that path) and end your final message with a line `NO-PROOF: <reason in one sentence>`."
    );
    lines.push(
      "",
      "## Instructions",
      "",
      `Edit only \`${item.file}\` and create only the new test file at \`${proofFile}\`; change only the faulty behaviour the test shows, keep everything else the same. Do not touch other tests or config.`,
      "",
      "Only edit those files. Do not run tests, package managers or any network command, because the crew runs the tests afterwards.",
      ""
    );
  } else {
    lines.push(
      "",
      "## Instructions",
      "",
      `Edit only this file: \`${item.file}\`. Keep behaviour the same. Do not touch tests or config.`,
      "",
      "Only edit the file. Do not run tests, package managers or any network command, because the crew runs the tests afterwards.",
      ""
    );
  }
  return lines.join("\n");
}

function toNumber(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function parseUsage(file: TirionResultFile, config: Config): TokenUsage | undefined {
  const turn = file.usage?.turn;
  if (turn === undefined) return undefined;
  const inputTokens = toNumber(turn.input_tokens);
  const cachedInputTokens = toNumber(turn.cached_input_tokens);
  const outputTokens = toNumber(turn.output_tokens);
  const usage: TokenUsage = { inputTokens, cachedInputTokens, outputTokens };
  const profile = config.tirion.profiles[config.tirion.modelProfile];
  if (profile !== undefined) {
    const pricing = profile.pricing;
    const nonCached = Math.max(0, inputTokens - cachedInputTokens);
    const cost =
      (nonCached * pricing.inputPerMillion +
        cachedInputTokens * pricing.cachedInputPerMillion +
        outputTokens * pricing.outputPerMillion) /
      1_000_000;
    usage.costInr = Math.round(cost * 1_000_000) / 1_000_000;
  }
  return usage;
}

function toCoderResult(file: TirionResultFile, changedFiles: string[], config: Config): CoderResult {
  const completed = file.outcome?.status === "completed";
  const hasChanges = changedFiles.length > 0;
  const ok = completed || hasChanges;
  const summary = completed ? (file.final_text ?? "") : (file.error ?? file.final_text ?? "Tirion failed");
  const usage = parseUsage(file, config);
  const result: CoderResult = { ok, summary, changedFiles };
  if (!completed && hasChanges) result.note = NOT_COMPLETED_NOTE;
  if (usage !== undefined) result.usage = usage;
  return result;
}

function usageHasTokens(usage: TirionTurnUsage | undefined): boolean {
  if (usage === undefined) return false;
  return (
    toNumber(usage.input_tokens) > 0 ||
    toNumber(usage.cached_input_tokens) > 0 ||
    toNumber(usage.output_tokens) > 0
  );
}

function isTirionServiceText(text: string): boolean {
  return TIRION_SERVICE_PATTERNS.some((pattern) => pattern.test(text));
}

function isSessionExistsError(parsed: TirionResultFile | null, execResult: ExecResult): boolean {
  const texts = [
    parsed?.error ?? "",
    parsed?.final_text ?? "",
    execResult.stderr,
    execResult.stdout
  ];
  return texts.some(
    (text) => text.includes("already names session") && text.includes("--resume-existing")
  );
}

function classifyTirionServiceProblem(
  file: TirionResultFile | null,
  execResult: ExecResult,
  changedFiles: string[]
): TirionServiceProblem | null {
  const didWork = changedFiles.length > 0 || usageHasTokens(file?.usage?.turn);
  if (didWork) return null;
  if (file !== null) {
    if (file.outcome?.status === "completed") return null;
    const text = file.error ?? file.final_text ?? "";
    if (isTirionServiceText(text) || execResult.timedOut) {
      return { service: "tirion", reason: text.trim() === "" ? "Tirion timed out before doing any work" : text };
    }
    return null;
  }
  if (execResult.timedOut) {
    return { service: "tirion", reason: "Tirion timed out before doing any work" };
  }
  const message =
    execResult.stderr.trim() || execResult.stdout.trim() || `Tirion exited with code ${execResult.exitCode}`;
  if (isTirionServiceText(message)) return { service: "tirion", reason: message };
  return null;
}

function withServiceProblem(result: CoderResult, problem: TirionServiceProblem | null): CoderResult {
  if (problem === null) return result;
  return {
    ...result,
    serviceProblem: true,
    service: problem.service,
    reason: problem.reason
  };
}

function parsePorcelain(output: string): string[] {
  const files = new Set<string>();
  for (const line of output.split("\n")) {
    if (line.length < 4) continue;
    let path = line.slice(3);
    const arrow = path.indexOf(" -> ");
    if (arrow !== -1) path = path.slice(arrow + 4);
    if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1);
    if (path !== "") files.add(path);
  }
  return [...files];
}

interface ChangedFilesResult {
  ok: boolean;
  files: string[];
  summary?: string;
}

async function changedFiles(workspacePath: string): Promise<ChangedFilesResult> {
  const result = await runFile("git", ["-C", workspacePath, "status", "--porcelain"], {
    cwd: workspacePath,
    timeoutMs: GIT_STATUS_TIMEOUT_MS
  });
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
    return { ok: false, files: [], summary: `git status failed: ${detail}` };
  }
  return { ok: true, files: parsePorcelain(result.stdout) };
}

function tirionArgs(
  request: CoderRequest,
  taskPath: string,
  resultPath: string,
  timeoutSeconds: number,
  resumeExisting: boolean
): string[] {
  const args = [
    "--mode",
    "build",
    "--prompt",
    `@${taskPath}`,
    "-C",
    request.workspace.path,
    "--prompt-permission-mode",
    PERMISSION_MODE,
    "--no-subagents",
    "--timeout",
    String(timeoutSeconds),
    "--session-id",
    `item-${request.item.id}-try-${request.attempt}`
  ];
  if (resumeExisting) args.push("--resume-existing");
  args.push("--format", "result-json", "--result-file", resultPath);
  return args;
}

async function fix(config: Config, request: CoderRequest): Promise<CoderResult> {
  const dir = resolve(process.cwd(), config.paths.stateDir, "coder", request.item.id, `try-${request.attempt}`);
  mkdirSync(dir, { recursive: true });
  const taskPath = join(dir, "task.md");
  const resultPath = join(dir, "result.json");

  const existing = parseResultFile(resultPath);
  if (existing !== null) {
    const changed = await changedFiles(request.workspace.path);
    if (!changed.ok) return { ok: false, summary: changed.summary ?? "git status failed", changedFiles: [] };
    const result = toCoderResult(existing, changed.files, config);
    const problem = classifyTirionServiceProblem(
      existing,
      { exitCode: 0, stdout: "", stderr: "", timedOut: false },
      changed.files
    );
    if (problem !== null) {
      rmSync(resultPath, { force: true });
      return withServiceProblem(result, problem);
    }
    return result;
  }
  if (existsSync(resultPath)) rmSync(resultPath, { force: true });

  writeFileSync(taskPath, buildTask(request, config));
  const timeoutSeconds = Math.max(1, Math.ceil(config.limits.itemTimeoutMs / 1000));
  const runTirion = (resumeExisting: boolean): Promise<ExecResult> =>
    runFile("tirion", tirionArgs(request, taskPath, resultPath, timeoutSeconds, resumeExisting), {
      cwd: dir,
      timeoutMs: config.limits.itemTimeoutMs + PROCESS_GRACE_MS
    });
  let execResult = await runTirion(false);
  let parsed = parseResultFile(resultPath);
  if (parsed?.outcome?.status !== "completed" && isSessionExistsError(parsed, execResult)) {
    if (existsSync(resultPath)) rmSync(resultPath, { force: true });
    execResult = await runTirion(true);
    parsed = parseResultFile(resultPath);
  }
  const changed = await changedFiles(request.workspace.path);
  if (!changed.ok) return { ok: false, summary: changed.summary ?? "git status failed", changedFiles: [] };
  const problem = classifyTirionServiceProblem(parsed, execResult, changed.files);
  if (problem !== null) {
    if (existsSync(resultPath)) rmSync(resultPath, { force: true });
    const summary = parsed !== null
      ? (parsed.error ?? parsed.final_text ?? "Tirion failed")
      : execResult.timedOut
        ? "Tirion timed out"
        : execResult.stderr.trim() || execResult.stdout.trim() || `Tirion exited with code ${execResult.exitCode}`;
    return withServiceProblem({ ok: false, summary, changedFiles: changed.files }, problem);
  }
  if (parsed !== null) return toCoderResult(parsed, changed.files, config);
  const summary = execResult.timedOut
    ? "Tirion timed out"
    : execResult.stderr.trim() || execResult.stdout.trim() || `Tirion exited with code ${execResult.exitCode}`;
  return { ok: false, summary, changedFiles: changed.files };
}

/** Create the coder port that runs Tirion headless in the item's workspace. */
export function createTirionCoder(config: Config): CoderPort {
  return {
    fix: (request) => fix(config, request)
  };
}
