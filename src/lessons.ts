import { join, resolve } from "node:path";
import { FileMemoryStore } from "@future-agi/omega-memory";
import type {
  MemoryConsolidationRecordWrite,
  MemoryQuery,
  MemoryRecord,
  MemoryScope,
  MemorySearchResult
} from "@future-agi/omega-memory";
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
const RECALL_LIMIT = 20;
const MAX_RECALLED = 3;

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
        return results
          .map((result) => result.record)
          .filter((record) => metadataString(record.metadata, "rule") === rule)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .map((record) => sanitizeLesson(record.content))
          .filter((content) => content !== "")
          .slice(0, MAX_RECALLED);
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
