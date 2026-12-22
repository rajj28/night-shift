import { createHash } from "node:crypto";

const BAD_CHARS = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g;
const ZONE_LOCALES = ["en-US", "en-GB", "en-IN", "en-AU"];

function sanitize(value: string): string {
  return value.replace(BAD_CHARS, " ").replace(/\s+/g, " ").trim();
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function cutEnd(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  let cut = text.slice(0, max - 1);
  if (cut.length > 0 && isHighSurrogate(cut.charCodeAt(cut.length - 1))) {
    cut = cut.slice(0, -1);
  }
  return `${cut}…`;
}

function cutStart(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  let tail = text.slice(text.length - (max - 1));
  if (tail.length > 0 && isLowSurrogate(tail.charCodeAt(0))) {
    tail = tail.slice(1);
  }
  return `…${tail}`;
}

function escapeSlack(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeHost(value: string): string {
  const lower = value.toLowerCase();
  return lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
}

function isLoopbackHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function zoneNameFor(locale: string, date: Date, timeZone?: string): string {
  const options: Intl.DateTimeFormatOptions = { timeZoneName: "short" };
  if (timeZone !== undefined) options.timeZone = timeZone;
  const parts = new Intl.DateTimeFormat(locale, options).formatToParts(date);
  return parts.find((part) => part.type === "timeZoneName")?.value ?? "";
}

function dayKey(date: Date, timeZone?: string): string {
  const options: Intl.DateTimeFormatOptions = { year: "numeric", month: "2-digit", day: "2-digit" };
  if (timeZone !== undefined) options.timeZone = timeZone;
  const parts = new Intl.DateTimeFormat("en-CA", options).formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value ?? "";
  const month = parts.find((part) => part.type === "month")?.value ?? "";
  const day = parts.find((part) => part.type === "day")?.value ?? "";
  return `${year}-${month}-${day}`;
}

/** Clean untrusted text and cut it to at most `max` characters. */
export function cleanText(value: string, max: number): string {
  return cutEnd(sanitize(value), max);
}

/** Clean and Slack-escape text, cutting before escaping. */
export function slackText(value: string, max: number): string {
  return escapeSlack(cleanText(value, max));
}

/** Clean, Slack-escape and wrap text in backticks, keeping the end when cut. */
export function slackCode(value: string, max: number): string {
  const text = cutStart(sanitize(value), max).replace(/`/g, "'");
  return `\`${escapeSlack(text)}\``;
}

/** Return a normalised URL only when it is safe to put in a message. */
export function safeUrl(value: string | null | undefined, hosts: string[]): string | null {
  if (value === null || value === undefined || value === "") return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username !== "" || url.password !== "") return null;
  const hostname = normalizeHost(url.hostname);
  const host = url.host.toLowerCase();
  const allowed = hosts.some((entry) => {
    if (entry.toLowerCase() === host) return true;
    return url.protocol === "http:" && isLoopbackHost(url.hostname) && normalizeHost(entry) === hostname;
  });
  if (!allowed) return null;
  if (url.protocol === "https:") {
    // Any https URL on an allowed host is fine.
  } else if (url.protocol === "http:" && isLoopbackHost(url.hostname)) {
    // Loopback http is allowed for local tests and self-hosting.
  } else {
    return null;
  }
  const href = url.href;
  if (/[ <>|"\u0000-\u001F\u007F-\u009F]/.test(href)) return null;
  return href;
}

/** Build a Slack link, or just the escaped label when there is no URL. */
export function slackLink(url: string | null, label: string): string {
  const safeLabel = slackText(label, 80).replace(/\|/g, "");
  if (url === null || url === "") return safeLabel;
  return `<${url}|${safeLabel}>`;
}

/** Turn `javascript:S8786` into `S8786`. */
export function shortRule(rule: string): string {
  const index = rule.lastIndexOf(":");
  return index === -1 ? rule : rule.slice(index + 1);
}

/** Format an ISO time as 24-hour `HH:MM` in the given time zone. */
export function clock(iso: string, timeZone?: string): string {
  const options: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  if (timeZone !== undefined) options.timeZone = timeZone;
  return new Intl.DateTimeFormat("en-GB", options).format(new Date(iso));
}

/** Return a short zone name such as IST, CET or UTC. */
export function zoneName(iso: string, timeZone?: string): string {
  const date = new Date(iso);
  let fallback = "";
  for (const locale of ZONE_LOCALES) {
    const name = zoneNameFor(locale, date, timeZone);
    if (locale === "en-GB") fallback = name;
    if (name !== "" && !/^GMT[+-]/.test(name)) return name;
  }
  return fallback;
}

/** True when two ISO times fall on the same calendar day in the time zone. */
export function sameDay(a: string, b: string, timeZone?: string): boolean {
  return dayKey(new Date(a), timeZone) === dayKey(new Date(b), timeZone);
}

/** Format a duration in milliseconds as a short human string. */
export function duration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) return "under a minute";
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 60) return `${totalMinutes} min`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`;
}

/** Stable short reference mark for an item id. */
export function refMark(id: string): string {
  return `ref ${sha256(id).slice(0, 10)}`;
}

/** Stable label for a finding, independent of line numbers. */
export function findingLabel(repo: string, rule: string, file: string): string {
  return `ns-${sha256(`${repo}|${rule}|${file}`).slice(0, 12)}`;
}

/** Turn a Slack message back into readable terminal text. */
export function plainSlack(text: string): string {
  return text
    .replace(/<([^<|>]+)\|([^<>]+)>/g, "$2 ($1)")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}
