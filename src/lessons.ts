import { join, resolve } from "node:path";
import { FileMemoryStore } from "@future-agi/omega-memory";
import type {
  MemoryConsolidationRecordWrite,
  MemoryQuery,
  MemoryRecord,
  MemoryScope,
  MemorySearchResult
} from "@future-agi/omega-memory";
import { matchesStatusCodes } from "./http.ts";
import type {
  Config,
  LessonFailureInput,
  LessonRecord,
  LessonSuccessInput,
  LessonsPort
} from "./types.ts";

const WORKSPACE_ID = "night-shift";
const LESSON_SCOPE: MemoryScope = "workspace";
const MAX_LESSON_CHARS = 300;
const RECALL_LIMIT = 100;
const MAX_RECALLED = 3;
const KEY_PLACEHOLDER = "<placeholder>";

const NETWORK_ERROR_PATTERNS: readonly RegExp[] = [
  /\bECONNRESET\b/i,
  /\bECONNREFUSED\b/i,
  /\bENOTFOUND\b/i,
  /\bETIMEDOUT\b/i,
  /\bEAI_AGAIN\b/i,
  /\bfetch failed\b/i,
  /\bsocket hang up\b/i,
  /\bnetwork error\b/i,
  /\brate[\s-]?limit/i,
  /\bHTTP(?:\/\d(?:\.\d)?)?\s+(?:429|502|503|504)\b/i,
  /\b(?:429|502|503|504)\s+(?:too many requests|bad gateway|service unavailable|gateway timeout)\b/i,
  /\bservice unavailable\b/i,
  /\bbad gateway\b/i,
  /\bgateway timeout\b/i
];

const TIMEOUT_PATTERN = /\btimed?\s*out\b|\btimeout\b|no SonarQube check run found/i;
const SESSION_ERROR_PATTERN = /already names session/i;
const SHA_PATTERN = /\b(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g;

/** True when a failure reason is an infrastructure problem rather than a coding lesson. */
export function isInfrastructureProblem(step: string, reason: string): boolean {
  if (matchesStatusCodes(reason, ["429", "502", "503", "504"])) return true;
  if (NETWORK_ERROR_PATTERNS.some((pattern) => pattern.test(reason))) return true;
  const normalizedStep = step.trim().toLowerCase();
  if (normalizedStep !== "guard" && normalizedStep !== "test" && TIMEOUT_PATTERN.test(reason)) {
    return true;
  }
  return normalizedStep === "code" && SESSION_ERROR_PATTERN.test(reason);
}

/** A stable key for a lesson, ignoring files, attempts, commits and redacted values. */
export function lessonKey(rule: string, reason: string): string {
  return `${rule} ${reason}`
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\[redacted\]/g, KEY_PLACEHOLDER)
    .replace(SHA_PATTERN, KEY_PLACEHOLDER);
}

/** Token patterns with a recognisable shape, safe to apply to brief strings. */
export const KNOWN_TOKEN_PATTERNS: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\bhttps?:\/\/[^/\s:@]+:[^/\s@]+@/gi
];

const TOKEN_PATTERNS: readonly RegExp[] = [
  ...KNOWN_TOKEN_PATTERNS,
  /\b(?:token|secret|password|passwd|api[_-]?key)\s*[:=]\s*\S+/gi,
  /\b[A-Fa-f0-9]{32,}\b/g,
  /\b[A-Za-z0-9+/=_-]{40,}\b/g
];

/** Strip token-like values, collapse whitespace and cap a lesson at 300 characters. */
export function sanitizeLesson(text: string): string {
  let value = text;
  for (const pattern of TOKEN_PATTERNS) {
    value = value.replace(pattern, "[redacted]");
  }
  value = value.replace(/\s+/g, " ").trim();
  if (value.length > MAX_LESSON_CHARS) value = value.slice(0, MAX_LESSON_CHARS);
  return value;
}

/** The subset of FileMemoryStore the lessons module uses. */
export interface LessonStore {
  get(id: string): Promise<MemoryRecord | undefined>;
  applyConsolidationWrite(record: MemoryConsolidationRecordWrite): Promise<MemoryRecord>;
  search(query: MemoryQuery): Promise<MemorySearchResult[]>;
  list(scope?: MemoryScope): Promise<MemoryRecord[]>;
}

export interface LessonsOptions {
  /** Override the lessons file path (defaults to <stateDir>/lessons.json). */
  filePath?: string;
  /** Inject a store for tests. */
  store?: LessonStore;
  /** Called when the store fails; the caller logs it and carries on. */
  onError?: (message: string) => void;
}

function stableId(itemId: string, attempt: number, step: string): string {
  return `lesson-${itemId}-try-${attempt}-${step}`;
}

function metadataString(metadata: MemoryRecord["metadata"], key: string): string | undefined {
  if (metadata === undefined) return undefined;
  const value = metadata[key];
  return typeof value === "string" ? value : undefined;
}

function metadataNumber(metadata: MemoryRecord["metadata"], key: string): number | undefined {
  if (metadata === undefined) return undefined;
  const value = metadata[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stepFromContent(content: string): string {
  const match = /(?:^|\s)step=([^\s:]+)/.exec(content);
  return match?.[1] ?? "";
}

function isLineTerminator(ch: string): boolean {
  return ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
}

function isWhitespaceChar(ch: string): boolean {
  return ch !== "" && /\s/.test(ch);
}

function reasonFromContent(content: string): string {
  let index = content.indexOf("step=");
  while (index !== -1) {
    const atBoundary = index === 0 || isWhitespaceChar(content.charAt(index - 1));
    if (atBoundary) {
      let pos = index + 5;
      const start = pos;
      while (pos < content.length && !isWhitespaceChar(content.charAt(pos)) && content.charAt(pos) !== ":") pos += 1;
      if (pos > start && content.charAt(pos) === ":") {
        pos += 1;
        while (pos < content.length && isWhitespaceChar(content.charAt(pos))) pos += 1;
        let end = pos;
        while (end < content.length && !isLineTerminator(content.charAt(end))) end += 1;
        const atEnd = end === content.length ||
          (end === content.length - 1 && isLineTerminator(content.charAt(end))) ||
          (end === content.length - 2 && content.charAt(end) === "\r" && content.charAt(end + 1) === "\n");
        if (atEnd) return content.slice(pos, end);
      }
    }
    index = content.indexOf("step=", index + 1);
  }
  return content;
}

function lessonFromRecord(record: MemoryRecord): LessonRecord {
  const metadata = record.metadata;
  const kind = metadataString(metadata, "kind");
  return {
    id: metadataString(metadata, "lessonId") ?? record.id,
    content: sanitizeLesson(record.content),
    rule: metadataString(metadata, "rule") ?? "",
    file: metadataString(metadata, "file") ?? "",
    step: metadataString(metadata, "step") ?? "",
    reason: metadataString(metadata, "reason") ?? "",
    itemId: metadataString(metadata, "itemId") ?? "",
    attempt: metadataNumber(metadata, "attempt") ?? 0,
    kind: kind === "success" ? "success" : "failure"
  };
}

function lessonRecord(
  id: string,
  content: string,
  rule: string,
  file: string,
  step: string,
  reason: string,
  itemId: string,
  attempt: number,
  kind: "failure" | "success"
): LessonRecord {
  return { id, content, rule, file, step, reason, itemId, attempt, kind };
}

function memoryRecord(
  lesson: LessonRecord
): MemoryConsolidationRecordWrite {
  return {
    id: lesson.id,
    scope: LESSON_SCOPE,
    workspaceId: WORKSPACE_ID,
    content: lesson.content,
    tags: ["lesson", lesson.rule],
    importance: 0.5,
    metadata: {
      lessonId: lesson.id,
      rule: lesson.rule,
      file: lesson.file,
      step: lesson.step,
      reason: lesson.reason,
      itemId: lesson.itemId,
      attempt: lesson.attempt,
      kind: lesson.kind
    }
  };
}

/** Create the lessons memory backed by a FileMemoryStore in the state directory. */
export function createLessons(config: Config, options: LessonsOptions = {}): LessonsPort {
  const filePath =
    options.filePath ?? join(resolve(process.cwd(), config.paths.stateDir), "lessons.json");
  const onError = options.onError ?? (() => undefined);
  let store: LessonStore | undefined = options.store;
  let storeFailed = false;

  function reportError(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    onError(`lessons: ${message}`);
  }

  function getStore(): LessonStore | undefined {
    if (store !== undefined) return store;
    if (storeFailed) return undefined;
    try {
      store = new FileMemoryStore(filePath, { readLog: false });
      return store;
    } catch (error) {
      storeFailed = true;
      reportError(error);
      return undefined;
    }
  }

  async function saveLesson(lesson: LessonRecord): Promise<LessonRecord | null> {
    const active = getStore();
    if (active === undefined) return null;
    try {
      const existing = await active.get(lesson.id);
      if (existing !== undefined) return lessonFromRecord(existing);
      const saved = await active.applyConsolidationWrite(memoryRecord(lesson));
      return lessonFromRecord(saved);
    } catch (error) {
      reportError(error);
      return null;
    }
  }

  return {
    async saveFailure(input: LessonFailureInput): Promise<LessonRecord | null> {
      const reason = sanitizeLesson(input.reason);
      if (isInfrastructureProblem(input.step, reason)) return null;
      const content = sanitizeLesson(
        `rule=${input.item.rule} file=${input.item.file} step=${input.step}: ${reason}`
      );
      const id = stableId(input.item.id, input.attempt, input.step);
      return saveLesson(
        lessonRecord(
          id,
          content,
          input.item.rule,
          input.item.file,
          input.step,
          reason,
          input.item.id,
          input.attempt,
          "failure"
        )
      );
    },

    async saveSuccess(input: LessonSuccessInput): Promise<LessonRecord | null> {
      const summary = input.summary === undefined ? "" : sanitizeLesson(input.summary);
      const reason = sanitizeLesson(
        `merged on attempt ${input.attempt}${summary === "" ? "" : `: ${summary}`}`
      );
      const content = sanitizeLesson(
        `rule=${input.item.rule} file=${input.item.file} step=merge: ${reason}`
      );
      const id = stableId(input.item.id, input.attempt, "merge");
      return saveLesson(
        lessonRecord(
          id,
          content,
          input.item.rule,
          input.item.file,
          "merge",
          reason,
          input.item.id,
          input.attempt,
          "success"
        )
      );
    },

    async recall(rule: string): Promise<string[]> {
      const active = getStore();
      if (active === undefined) return [];
      try {
        const results = await active.search({
          text: rule,
          scopes: [LESSON_SCOPE],
          workspaceId: WORKSPACE_ID,
          limit: RECALL_LIMIT
        });
        const records = results
          .map((result) => result.record)
          .filter((record) => metadataString(record.metadata, "rule") === rule)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        const seen = new Set<string>();
        const lessons: string[] = [];
        for (const record of records) {
          const content = sanitizeLesson(record.content);
          if (content === "") continue;
          const kind = metadataString(record.metadata, "kind");
          const step = metadataString(record.metadata, "step") ?? stepFromContent(content);
          const reason = metadataString(record.metadata, "reason") ?? reasonFromContent(content);
          if (kind !== "success" && isInfrastructureProblem(step, reason)) continue;
          const key = lessonKey(rule, reason);
          if (seen.has(key)) continue;
          seen.add(key);
          lessons.push(content);
          if (lessons.length >= MAX_RECALLED) break;
        }
        return lessons;
      } catch (error) {
        reportError(error);
        return [];
      }
    },

    async list(): Promise<LessonRecord[]> {
      const active = getStore();
      if (active === undefined) return [];
      try {
        const records = await active.list(LESSON_SCOPE);
        return records
          .filter(
            (record) =>
              record.workspaceId === WORKSPACE_ID &&
              (metadataString(record.metadata, "lessonId") !== undefined ||
                record.tags.includes("lesson"))
          )
          .map((record) => lessonFromRecord(record))
          .sort((a, b) => a.id.localeCompare(b.id));
      } catch (error) {
        reportError(error);
        return [];
      }
    }
  };
}
