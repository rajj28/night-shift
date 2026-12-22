export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface HttpError extends Error {
  status: number;
}

export interface RequestOptions {
  fetch: FetchLike;
  sleep: (ms: number) => Promise<void>;
  retries: number;
  baseDelayMs: number;
  timeoutMs: number;
}

export function httpError(status: number, message: string): HttpError {
  return Object.assign(new Error(message), { status });
}

export function isHttpError(error: unknown): error is HttpError {
  return error instanceof Error && typeof (error as { status?: unknown }).status === "number";
}

export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get("retry-after");
  if (header === null) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return undefined;
}

export async function fetchWithTimeout(
  fetchFn: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function requestJson<T>(
  url: string,
  init: RequestInit,
  options: RequestOptions
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= options.retries; attempt += 1) {
    try {
      const response = await fetchWithTimeout(options.fetch, url, init, options.timeoutMs);
      if (response.status === 429 || response.status >= 500) {
        const body = await response.text().catch(() => "");
        if (attempt < options.retries) {
          const delay = retryAfterMs(response) ?? options.baseDelayMs * 2 ** attempt;
          await options.sleep(delay);
          continue;
        }
        throw httpError(response.status, `HTTP ${response.status} for ${url}: ${body}`);
      }
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw httpError(response.status, `HTTP ${response.status} for ${url}: ${body}`);
      }
      return (await response.json()) as T;
    } catch (error) {
      if (isHttpError(error)) throw error;
      lastError = error;
      if (attempt < options.retries) {
        await options.sleep(options.baseDelayMs * 2 ** attempt);
        continue;
      }
      throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** Remove every trailing slash without a regular expression. */
export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end -= 1;
  return value.slice(0, end);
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

function isWhitespace(ch: string): boolean {
  return ch !== "" && ch.trim() === "";
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function equalsIgnoreCase(text: string, index: number, word: string): boolean {
  if (index + word.length > text.length) return false;
  return text.slice(index, index + word.length).toLowerCase() === word;
}

function matchesStatusWith(text: string, isCode: (three: string) => boolean): boolean {
  for (let index = 0; index + 6 <= text.length; index += 1) {
    if (index > 0 && isWordChar(text.charAt(index - 1))) continue;
    if (!equalsIgnoreCase(text, index, "status")) continue;
    let pos = index + 6;
    const whitespaceStart = pos;
    while (pos < text.length && isWhitespace(text.charAt(pos))) pos += 1;
    if (pos > whitespaceStart && equalsIgnoreCase(text, pos, "code")) {
      pos += 4;
      while (pos < text.length && isWhitespace(text.charAt(pos))) pos += 1;
    }
    const separator = text.charAt(pos);
    if (separator === ":" || separator === "=") {
      pos += 1;
      while (pos < text.length && isWhitespace(text.charAt(pos))) pos += 1;
    }
    const three = text.slice(pos, pos + 3);
    if (three.length !== 3 || !isCode(three)) continue;
    const after = pos + 3;
    if (after < text.length && isWordChar(text.charAt(after))) continue;
    return true;
  }
  return false;
}

function isCoderStatus(three: string): boolean {
  if (three === "401" || three === "402" || three === "403" || three === "429") return true;
  return three.charAt(0) === "5" && isDigit(three.charAt(1)) && isDigit(three.charAt(2));
}

/**
 * Match the old /\bstatus(?:\s+code)?\s*[:=]?\s*(?:401|402|403|429|5\d\d)\b/i
 * pattern without any backtracking.
 */
export function matchesStatusPattern(text: string): boolean {
  return matchesStatusWith(text, isCoderStatus);
}

/** Match the old status pattern with an explicit set of three-digit codes. */
export function matchesStatusCodes(text: string, codes: readonly string[]): boolean {
  const set = new Set(codes);
  return matchesStatusWith(text, (three) => set.has(three));
}
