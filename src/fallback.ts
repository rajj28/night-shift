import { chatCompletionsModel } from "@future-agi/omega-core";
import type { AgentSpec, ModelRequest } from "@future-agi/omega-core";
import { runTracked } from "./children.ts";
import { createClaudeCodeProvider, resolveClaudeBinary } from "./claude-code.ts";
import { readSecret } from "./config.ts";
import { isCreditRefusalError } from "./credits.ts";
import { childEnv } from "./worktree.ts";
import type {
  AgentProviderSelection,
  CoderProviderConfig,
  Config,
  FallbackAvailability,
  FallbackConfig,
  FallbackPort,
  ModelProbeResult,
  ModelRole
} from "./types.ts";

const MINUTE_MS = 60_000;
const DEFAULT_RETRY_MS = 30 * MINUTE_MS;
const PROBE_TIMEOUT_MS = 15_000;
const CLAUDE_PROBE_TIMEOUT_MS = 30_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeLimitText(text: string): string {
  let value = text;
  for (let index = 0; index < 3; index += 1) {
    const next = value
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16))
      )
      .replace(/\\(['’"])/g, "$1");
    if (next === value) break;
    value = next;
  }
  return value;
}

const CLAUDE_LIMIT_PATTERN =
  /you(?:['’]ve|\s+have)\s+hit\s+your\s+(?:(?:session|weekly|daily|5-hour|five-hour)\s+)?limit/i;
const RATE_LIMIT_PATTERN =
  /\bHTTP\s+429\b|\btoo\s+many\s+requests\b|\bprovider request failed\b[^\n]*\b429\b|\bmodel provider\b[^\n]*\bfailed:\s*429\b/i;

function isRateLimitText(text: string): boolean {
  return RATE_LIMIT_PATTERN.test(text);
}

/** True when the text says a backup is at its plan or daily limit. */
export function isBackupLimitText(text: string): boolean {
  const normalized = normalizeLimitText(text);
  if (
    /usage limit|plan limit|daily limit|limit reached|quota exceeded|out of credits|insufficient credits?|payment required|resets?\s+(?:at|in)|try again\s+(?:at|in)|retry[- ]after/i.test(
      normalized
    )
  ) {
    return true;
  }
  if (CLAUDE_LIMIT_PATTERN.test(normalized)) return true;
  return isRateLimitText(normalized);
}

function relativeMs(amount: number, unit: string): number {
  const lower = unit.toLowerCase();
  if (lower.startsWith("h")) return amount * 3_600_000;
  if (lower.startsWith("m")) return amount * MINUTE_MS;
  return amount * 1000;
}

function machineTimeZone(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return zone === undefined || zone === "" ? "UTC" : zone;
}

function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

interface ZoneParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function zoneParts(date: Date, timeZone: string): ZoneParts {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  });
  const parts = formatter.formatToParts(date);
  const get = (type: string): number => {
    const part = parts.find((entry) => entry.type === type);
    return part === undefined ? 0 : Number(part.value);
  };
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
    second: get("second")
  };
}

function zoneOffsetMs(date: Date, timeZone: string): number {
  const parts = zoneParts(date, timeZone);
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  );
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

function zonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): Date {
  const target = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = target;
  for (let index = 0; index < 3; index += 1) {
    const offset = zoneOffsetMs(new Date(guess), timeZone);
    const next = target - offset;
    if (next === guess) break;
    guess = next;
  }
  return new Date(guess);
}

function nextClockTime(
  now: Date,
  timeZone: string,
  hour: number,
  minute: number,
  month?: number,
  day?: number
): Date {
  const nowParts = zoneParts(now, timeZone);
  if (month !== undefined && day !== undefined) {
    let year = nowParts.year;
    let candidate = zonedTimeToUtc(year, month, day, hour, minute, timeZone);
    if (candidate.getTime() <= now.getTime()) {
      year += 1;
      candidate = zonedTimeToUtc(year, month, day, hour, minute, timeZone);
    }
    return candidate;
  }
  let year = nowParts.year;
  let currentMonth = nowParts.month;
  let currentDay = nowParts.day;
  let candidate = zonedTimeToUtc(year, currentMonth, currentDay, hour, minute, timeZone);
  if (candidate.getTime() <= now.getTime()) {
    const nextDay = new Date(Date.UTC(year, currentMonth - 1, currentDay + 1));
    year = nextDay.getUTCFullYear();
    currentMonth = nextDay.getUTCMonth() + 1;
    currentDay = nextDay.getUTCDate();
    candidate = zonedTimeToUtc(year, currentMonth, currentDay, hour, minute, timeZone);
  }
  return candidate;
}

const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12
};

const CLOCK_RESET_PATTERN =
  /resets?\s+(?:at\s+|on\s+)?(?:(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([^()]+)\))?/i;

function parseClockReset(text: string, now: Date): string | null {
  const match = CLOCK_RESET_PATTERN.exec(text);
  if (match === null) return null;
  const monthName = match[1];
  const dayText = match[2];
  const hourText = match[3];
  const minuteText = match[4];
  const meridiem = match[5];
  const zoneText = match[6];
  if (hourText === undefined || meridiem === undefined) return null;
  const hour12 = Number(hourText);
  if (!Number.isInteger(hour12) || hour12 < 1 || hour12 > 12) return null;
  const minute = minuteText === undefined ? 0 : Number(minuteText);
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  const hour = (hour12 % 12) + (meridiem.toLowerCase() === "pm" ? 12 : 0);
  let month: number | undefined;
  let day: number | undefined;
  if (monthName !== undefined && dayText !== undefined) {
    month = MONTHS[monthName.toLowerCase()];
    day = Number(dayText);
    if (month === undefined || !Number.isInteger(day) || day < 1 || day > 31) return null;
  }
  const timeZone = zoneText === undefined ? machineTimeZone() : zoneText.trim();
  if (!isValidTimeZone(timeZone)) return null;
  return nextClockTime(now, timeZone, hour, minute, month, day).toISOString();
}

const EPOCH_RESET_PATTERN = /(?:usage\s+)?limit\s+reached\s*\|\s*(\d{9,12})\b/i;

function parseEpochReset(text: string): string | null {
  const match = EPOCH_RESET_PATTERN.exec(text);
  if (match?.[1] === undefined) return null;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

const ISO_DATE_AT_START = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/i;
const NUMBER_AT_START = /^\d+(?:\.\d+)?/;
const RESET_SLICE_CHARS = 256;
const ISO_CONNECTORS = ["at", "on", "after", "until"];

function isWhitespace(char: string): boolean {
  return /\s/.test(char);
}

function skipWhitespace(text: string, index: number): number {
  let current = index;
  while (current < text.length && isWhitespace(text[current] ?? "")) current += 1;
  return current;
}

function startsWithWord(text: string, index: number, word: string): boolean {
  return text.slice(index, index + word.length).toLowerCase() === word;
}

function parseIsoAfterKeyword(slice: string): string | null {
  let index = skipWhitespace(slice, 0);
  for (const connector of ISO_CONNECTORS) {
    if (startsWithWord(slice, index, connector)) {
      index += connector.length;
      break;
    }
  }
  index = skipWhitespace(slice, index);
  if (slice[index] === ":") index += 1;
  index = skipWhitespace(slice, index);
  if (slice[index] === '"' || slice[index] === "'") index += 1;
  const match = ISO_DATE_AT_START.exec(slice.slice(index));
  return match === null ? null : match[0];
}

function parseIsoReset(text: string): string | null {
  const keyword = /(?:resets?|try again|available|retry(?:[- ]after)?)/gi;
  let match: RegExpExecArray | null;
  while ((match = keyword.exec(text)) !== null) {
    const start = match.index + match[0].length;
    const slice = text.slice(start, start + RESET_SLICE_CHARS);
    const dateText = parseIsoAfterKeyword(slice);
    if (dateText !== null) {
      const ms = Date.parse(dateText);
      return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
    }
  }
  return null;
}

interface RetryAfterParse {
  matched: boolean;
  value: string | null;
}

function parseRetryAfterSlice(slice: string, now: Date): RetryAfterParse {
  let index = skipWhitespace(slice, 0);
  if (slice[index] === ":") index += 1;
  index = skipWhitespace(slice, index);
  if (slice[index] === '"' || slice[index] === "'") index += 1;
  const numberMatch = NUMBER_AT_START.exec(slice.slice(index));
  if (numberMatch === null) return { matched: false, value: null };
  index += numberMatch[0].length;
  if (slice[index] === '"' || slice[index] === "'") index += 1;
  index = skipWhitespace(slice, index);
  const unitMatch = /^[A-Za-z]+/.exec(slice.slice(index));
  const unit = unitMatch === null ? undefined : unitMatch[0];
  const amount = Number(numberMatch[0]);
  if (!Number.isFinite(amount) || amount < 0) return { matched: true, value: null };
  if (unit === undefined || /^(?:seconds?|secs?|s)$/i.test(unit)) {
    return { matched: true, value: new Date(now.getTime() + amount * 1000).toISOString() };
  }
  if (/^(?:minutes?|mins?|m)$/i.test(unit)) {
    return { matched: true, value: new Date(now.getTime() + amount * MINUTE_MS).toISOString() };
  }
  if (/^(?:hours?|hrs?|h)$/i.test(unit)) {
    return { matched: true, value: new Date(now.getTime() + amount * 3_600_000).toISOString() };
  }
  return { matched: true, value: null };
}

function parseRetryAfter(text: string, now: Date): string | null {
  const keyword = /retry[- ]after/gi;
  let match: RegExpExecArray | null;
  while ((match = keyword.exec(text)) !== null) {
    const start = match.index + match[0].length;
    const slice = text.slice(start, start + RESET_SLICE_CHARS);
    const parsed = parseRetryAfterSlice(slice, now);
    if (parsed.matched) return parsed.value;
  }
  return null;
}

/** Read the reset time from a limit message, or 30 minutes from now when it gives none. */
export function parseRetryAt(text: string, now: Date): string {
  const normalized = normalizeLimitText(text);
  const iso = parseIsoReset(normalized);
  if (iso !== null) return iso;
  const relative = /(?:resets?|reset|try again|retry|available)\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/i.exec(
    normalized
  );
  if (relative?.[1] !== undefined && relative[2] !== undefined) {
    const amount = Number(relative[1]);
    if (Number.isFinite(amount) && amount >= 0) {
      return new Date(now.getTime() + relativeMs(amount, relative[2])).toISOString();
    }
  }
  const retryAfter = parseRetryAfter(normalized, now);
  if (retryAfter !== null) return retryAfter;
  const epoch = parseEpochReset(normalized);
  if (epoch !== null) return epoch;
  const clock = parseClockReset(normalized, now);
  if (clock !== null) return clock;
  return new Date(now.getTime() + DEFAULT_RETRY_MS).toISOString();
}

/** True when a backup entry serves the given role. */
export function backupServesRole(backup: FallbackConfig, role: ModelRole): boolean {
  return role === "coder" ? backup.coder !== undefined : backup.agents !== undefined;
}

/** The Coder provider selection for the main provider. */
export function mainCoderProvider(config: Config): CoderProviderConfig {
  const profile = config.tirion.profiles[config.tirion.modelProfile];
  const selection: CoderProviderConfig = {
    name: "main",
    provider: profile?.provider ?? "main",
    model: profile?.model ?? "main",
    backup: false
  };
  if (config.tirion.configSet !== undefined) selection.configSet = config.tirion.configSet;
  if (profile !== undefined) selection.pricing = profile.pricing;
  return selection;
}

/** The Coder provider selection for a backup entry, or null when it has no Coder. */
export function backupCoderProvider(backup: FallbackConfig): CoderProviderConfig | null {
  if (backup.coder === undefined) return null;
  const selection: CoderProviderConfig = {
    name: backup.name,
    provider: backup.agents?.kind === "claude-code" ? "claude-code" : backup.name,
    model: backup.coder.model,
    configSet: backup.coder.configSet,
    backup: true
  };
  if (backup.coder.pricing !== undefined) selection.pricing = backup.coder.pricing;
  else selection.planUsage = true;
  if (backup.agents?.kind === "chat") selection.keyEnv = backup.agents.keyEnv;
  return selection;
}

/** The Omega agent provider selection for the main provider. */
export function mainAgentsProvider(config: Config): AgentProviderSelection {
  const profile = config.tirion.profiles[config.tirion.modelProfile];
  const selection: AgentProviderSelection = {
    name: "main",
    kind: "main",
    provider: profile?.provider ?? "main",
    model: profile?.model ?? "main",
    backup: false
  };
  if (profile !== undefined) selection.pricing = profile.pricing;
  return selection;
}

/** The Omega agent provider selection for a backup entry, or null when it has no agents. */
export function backupAgentsProvider(backup: FallbackConfig): AgentProviderSelection | null {
  if (backup.agents === undefined) return null;
  if (backup.agents.kind === "claude-code") {
    return {
      name: backup.name,
      kind: "claude-code",
      provider: "claude-code",
      model: backup.agents.model,
      backup: true
    };
  }
  const selection: AgentProviderSelection = {
    name: backup.name,
    kind: "chat",
    provider: backup.name,
    model: backup.agents.model,
    baseUrl: backup.agents.baseUrl,
    keyEnv: backup.agents.keyEnv,
    backup: true
  };
  if (backup.agents.pricing !== undefined) selection.pricing = backup.agents.pricing;
  return selection;
}

function tinyRequest(model: string): ModelRequest {
  const agentSpec: AgentSpec = {
    id: "probe",
    name: "Probe",
    instructions: "Reply with OK.",
    model,
    tools: []
  };
  return {
    agent: agentSpec,
    messages: [{ role: "user", content: "Reply with OK." }],
    tools: [],
    modalities: ["text"]
  };
}

function probeFailure(error: unknown, now: Date, backup: boolean): ModelProbeResult {
  const reason = errorMessage(error);
  const limit = backup
    ? isBackupLimitText(reason)
    : isBackupLimitText(reason) && !isRateLimitText(normalizeLimitText(reason));
  const retryAt = isCreditRefusalError(error) || limit ? parseRetryAt(reason, now) : new Date(now.getTime() + DEFAULT_RETRY_MS).toISOString();
  return { ok: false, reason, retryAt };
}

async function probeChat(
  id: string,
  baseUrl: string,
  model: string,
  apiKey: string,
  timeoutMs: number,
  now: Date,
  backup: boolean
): Promise<ModelProbeResult> {
  try {
    const provider = chatCompletionsModel({ id, baseUrl, model, apiKey, timeoutMs, retry: false });
    const response = await provider.generate(tinyRequest(provider.id));
    const content = typeof response.content === "string" ? response.content : "";
    if (content.trim() === "") return { ok: false, reason: "empty response", retryAt: new Date(now.getTime() + DEFAULT_RETRY_MS).toISOString() };
    return { ok: true };
  } catch (error) {
    return probeFailure(error, now, backup);
  }
}

async function claudeAuthStatus(): Promise<FallbackAvailability> {
  const binary = resolveClaudeBinary();
  if (binary === null) return { available: false, reason: "Claude Code is not installed" };
  const result = await runTracked(binary, ["auth", "status"], {
    cwd: process.cwd(),
    timeoutMs: 10_000,
    env: childEnv()
  });
  const output = `${result.stdout}\n${result.stderr}`;
  if (result.exitCode !== 0) {
    if (/ENOENT|not found|command not found/i.test(output)) {
      return { available: false, reason: "Claude Code is not installed" };
    }
    return { available: false, reason: "Claude Code is not signed in" };
  }
  if (/not logged in|not signed in|logged out|"loggedIn"\s*:\s*false/i.test(output)) {
    return { available: false, reason: "Claude Code is not signed in" };
  }
  return { available: true };
}

/** Create the default fallback port backed by the real providers and Claude Code. */
export function createFallbackPort(config: Config): FallbackPort {
  return {
    async available(backup: FallbackConfig): Promise<FallbackAvailability> {
      if (backup.agents?.kind === "claude-code") return claudeAuthStatus();
      if (backup.agents?.kind === "chat") {
        const key = process.env[backup.agents.keyEnv];
        if (key === undefined || key.trim() === "") {
          return { available: false, reason: `${backup.agents.keyEnv} is not set` };
        }
      }
      return { available: true };
    },
    async probeMain(_role: ModelRole): Promise<ModelProbeResult> {
      const now = new Date();
      const profile = config.tirion.profiles[config.tirion.modelProfile];
      if (profile === undefined) return { ok: false, reason: "model profile is not configured", retryAt: new Date(now.getTime() + DEFAULT_RETRY_MS).toISOString() };
      const baseUrl = config.investigator?.baseUrl;
      if (baseUrl === undefined) return { ok: false, reason: "main provider base URL is not configured", retryAt: new Date(now.getTime() + DEFAULT_RETRY_MS).toISOString() };
      let key: string;
      try {
        key = readSecret("SARVAM_KEY_FILE");
      } catch (error) {
        return { ok: false, reason: errorMessage(error), retryAt: new Date(now.getTime() + DEFAULT_RETRY_MS).toISOString() };
      }
      return probeChat(profile.provider, baseUrl, profile.model, key, PROBE_TIMEOUT_MS, now, false);
    },
    async probeBackup(backup: FallbackConfig): Promise<ModelProbeResult> {
      const now = new Date();
      if (backup.agents === undefined) return { ok: true };
      if (backup.agents.kind === "claude-code") {
        const auth = await claudeAuthStatus();
        if (!auth.available) return { ok: false, reason: auth.reason ?? "Claude Code is not available" };
        try {
          const provider = createClaudeCodeProvider({
            model: backup.agents.model,
            timeoutMs: CLAUDE_PROBE_TIMEOUT_MS
          });
          const response = await provider.generate(tinyRequest(provider.id));
          const content = typeof response.content === "string" ? response.content : "";
          if (content.trim() === "") return { ok: false, reason: "empty response" };
          return { ok: true };
        } catch (error) {
          return probeFailure(error, now, true);
        }
      }
      const key = process.env[backup.agents.keyEnv];
      if (key === undefined || key.trim() === "") {
        return { ok: false, reason: `${backup.agents.keyEnv} is not set` };
      }
      return probeChat(
        backup.name,
        backup.agents.baseUrl,
        backup.agents.model,
        key,
        PROBE_TIMEOUT_MS,
        now,
        true
      );
    }
  };
}
