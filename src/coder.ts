import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { sanitizeLesson } from "./lessons.ts";
import type { CoderPort, CoderRequest, CoderResult, Config, TokenUsage } from "./types.ts";

const PERMISSION_MODE = "auto-approve-ask";
const PROCESS_GRACE_MS = 500;
const GIT_STATUS_TIMEOUT_MS = 30_000;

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
  const note = config.rules.notes?.[item.rule];
  if (note !== undefined) {
    lines.push("", "## Rule note", "", note);
  }
  lines.push(
    "",
    "## Instructions",
    "",
    `Edit only this file: \`${item.file}\`. Keep behaviour the same. Do not touch tests or config.`,
    ""
  );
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
  const ok = file.outcome?.status === "completed";
  const summary = ok ? (file.final_text ?? "") : (file.error ?? file.final_text ?? "Tirion failed");
  const usage = parseUsage(file, config);
  const result: CoderResult = { ok, summary, changedFiles };
  if (usage !== undefined) result.usage = usage;
  return result;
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

async function fix(config: Config, request: CoderRequest): Promise<CoderResult> {
  const dir = resolve(process.cwd(), config.paths.stateDir, "coder", request.item.id, `try-${request.attempt}`);
  mkdirSync(dir, { recursive: true });
  const taskPath = join(dir, "task.md");
  const resultPath = join(dir, "result.json");

  const existing = parseResultFile(resultPath);
  if (existing !== null) {
    const changed = await changedFiles(request.workspace.path);
    if (!changed.ok) return { ok: false, summary: changed.summary ?? "git status failed", changedFiles: [] };
    return toCoderResult(existing, changed.files, config);
  }
  if (existsSync(resultPath)) rmSync(resultPath, { force: true });

  writeFileSync(taskPath, buildTask(request, config));
  const timeoutSeconds = Math.max(1, Math.ceil(config.limits.itemTimeoutMs / 1000));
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
    `item-${request.item.id}-try-${request.attempt}`,
    "--format",
    "result-json",
    "--result-file",
    resultPath
  ];
  const execResult = await runFile("tirion", args, {
    cwd: dir,
    timeoutMs: config.limits.itemTimeoutMs + PROCESS_GRACE_MS
  });
  const parsed = parseResultFile(resultPath);
  const changed = await changedFiles(request.workspace.path);
  if (!changed.ok) return { ok: false, summary: changed.summary ?? "git status failed", changedFiles: [] };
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
