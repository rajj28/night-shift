import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";

export type ServiceName = "slack" | "jira" | "futureAgi";

export interface ServiceSettings {
  keyFile: string;
  baseUrl?: string;
  issueType?: string;
  projectName?: string;
}

export interface Integrations {
  slack?: ServiceSettings;
  jira?: ServiceSettings;
  futureAgi?: ServiceSettings;
  reportUrl?: string;
  timeZone?: string;
  problems: string[];
}

export interface SlackKeys {
  token: string;
  channel: string;
}

export interface JiraKeys {
  site: string;
  email: string;
  token: string;
  project: string;
}

export interface FutureAgiKeys {
  apiKey: string;
  secretKey: string;
}

export type Loaded<T> = { ok: true; keys: T } | { ok: false; problem: string };

const MAX_KEY_FILE_BYTES = 64 * 1024;
const SERVICE_NAMES: ServiceName[] = ["slack", "jira", "futureAgi"];
const SERVICE_SETTINGS = ["keyFile", "baseUrl", "issueType", "projectName"];
const TOP_LEVEL_SETTINGS = ["slack", "jira", "futureAgi", "reportUrl", "timeZone"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
}

function parseBaseUrl(service: ServiceName, value: unknown, problems: string[]): string | undefined {
  if (service === "jira") {
    problems.push("integrations.jira.baseUrl is not allowed");
    return undefined;
  }
  if (typeof value !== "string" || value.trim() === "") {
    problems.push(`integrations.${service}.baseUrl must be a non-empty string`);
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    problems.push(`integrations.${service}.baseUrl is not a valid URL`);
    return undefined;
  }
  const loopback = isLoopback(url.hostname);
  if (service === "slack") {
    if (url.protocol !== "http:" || !loopback) {
      problems.push("integrations.slack.baseUrl must be http on 127.0.0.1, localhost or [::1]");
      return undefined;
    }
  } else if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    problems.push("integrations.futureAgi.baseUrl must be https or http on 127.0.0.1, localhost or [::1]");
    return undefined;
  }
  return value;
}

function parseServiceSettings(service: ServiceName, raw: unknown, problems: string[]): ServiceSettings | null {
  if (!isRecord(raw)) {
    problems.push(`integrations.${service} must be an object`);
    return null;
  }
  let bad = false;
  for (const key of Object.keys(raw)) {
    if (!SERVICE_SETTINGS.includes(key)) {
      problems.push(`integrations.${service} has an unknown setting "${key}"`);
      bad = true;
    }
  }
  const keyFile = raw.keyFile;
  if (typeof keyFile !== "string" || keyFile.trim() === "") {
    problems.push(`integrations.${service}.keyFile must be a non-empty string`);
    bad = true;
  }
  const settings: ServiceSettings = { keyFile: typeof keyFile === "string" ? keyFile : "" };
  for (const field of ["issueType", "projectName"] as const) {
    const value = raw[field];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.trim() === "") {
      problems.push(`integrations.${service}.${field} must be a non-empty string`);
      bad = true;
    } else {
      settings[field] = value;
    }
  }
  if (raw.baseUrl !== undefined) {
    const baseUrl = parseBaseUrl(service, raw.baseUrl, problems);
    if (baseUrl === undefined) bad = true;
    else settings.baseUrl = baseUrl;
  }
  return bad ? null : settings;
}

function parseReportUrl(value: unknown, problems: string[]): string | undefined {
  if (typeof value !== "string" || value.trim() === "") {
    problems.push("integrations.reportUrl must be an https URL");
    return undefined;
  }
  try {
    const url = new URL(value.replaceAll("{night}", "night"));
    if (url.protocol !== "https:") {
      problems.push("integrations.reportUrl must be an https URL");
      return undefined;
    }
  } catch {
    problems.push("integrations.reportUrl must be an https URL");
    return undefined;
  }
  return value;
}

function parseTimeZone(value: unknown, problems: string[]): string | undefined {
  if (typeof value !== "string" || value.trim() === "") {
    problems.push("integrations.timeZone is not a valid time zone");
    return undefined;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
  } catch {
    problems.push("integrations.timeZone is not a valid time zone");
    return undefined;
  }
  return value;
}

/** Parse the `integrations` block of a config file without ever throwing. */
export function parseIntegrations(raw: unknown): Integrations | null {
  if (raw === undefined || raw === null) return null;
  const problems: string[] = [];
  if (!isRecord(raw)) return { problems: ["integrations must be an object"] };
  const result: Integrations = { problems };
  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_SETTINGS.includes(key)) {
      problems.push(`integrations has an unknown setting "${key}"`);
    }
  }
  for (const service of SERVICE_NAMES) {
    const value = raw[service];
    if (value === undefined) continue;
    const settings = parseServiceSettings(service, value, problems);
    if (settings !== null) result[service] = settings;
  }
  if (raw.reportUrl !== undefined) {
    const reportUrl = parseReportUrl(raw.reportUrl, problems);
    if (reportUrl !== undefined) result.reportUrl = reportUrl;
  }
  if (raw.timeZone !== undefined) {
    const timeZone = parseTimeZone(raw.timeZone, problems);
    if (timeZone !== undefined) result.timeZone = timeZone;
  }
  return result;
}

/** Parse `name=value` lines from a key file. */
export function parseKeyFile(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (const rawLine of withoutBom.split(/\r\n|\n|\r/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const index = line.indexOf("=");
    if (index === -1) continue;
    const name = line.slice(0, index).trim().toLowerCase();
    if (name === "") continue;
    let value = line.slice(index + 1).trim();
    if (value.length >= 2) {
      const first = value[0];
      const last = value[value.length - 1];
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        value = value.slice(1, -1);
      }
    }
    if (value !== "" || !(name in result)) result[name] = value;
  }
  return result;
}

interface KeyFileText {
  ok: true;
  text: string;
  path: string;
}

interface KeyFileProblem {
  ok: false;
  problem: string;
}

function readKeyFile(settings: ServiceSettings, repoDir: string): KeyFileText | KeyFileProblem {
  const rawPath = settings.keyFile;
  if (typeof rawPath !== "string" || rawPath.trim() === "") {
    return { ok: false, problem: "keyFile must be a full path, or start with ~/" };
  }
  const path = rawPath.startsWith("~/") ? join(homedir(), rawPath.slice(2)) : rawPath;
  if (!isAbsolute(path)) {
    return { ok: false, problem: "keyFile must be a full path, or start with ~/" };
  }
  let realFile: string;
  try {
    realFile = realpathSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, problem: `${path} does not exist` };
    return { ok: false, problem: `${path} can't be read (${code ?? "error"})` };
  }
  let realRepo: string;
  try {
    realRepo = realpathSync(repoDir);
  } catch {
    realRepo = resolve(repoDir);
  }
  const repoPrefix = realRepo.endsWith(sep) ? realRepo : realRepo + sep;
  if (realFile === realRepo || realFile.startsWith(repoPrefix)) {
    return { ok: false, problem: `${path} is inside the repo. Keep key files outside it` };
  }
  let size: number;
  try {
    size = statSync(realFile).size;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, problem: `${path} can't be read (${code ?? "error"})` };
  }
  if (size > MAX_KEY_FILE_BYTES) {
    return { ok: false, problem: `${path} is too big to be a key file` };
  }
  let buffer: Buffer;
  try {
    buffer = readFileSync(realFile);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, problem: `${path} can't be read (${code ?? "error"})` };
  }
  const text =
    buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe
      ? buffer.subarray(2).toString("utf16le")
      : buffer.toString("utf8");
  return { ok: true, text, path };
}

function firstMissing(keys: Record<string, string>, names: string[], path: string): string | null {
  for (const name of names) {
    const value = keys[name];
    if (value === undefined || value.trim() === "") {
      return `${path} has no value for ${name}=`;
    }
  }
  return null;
}

/** Load and validate Slack keys from the configured key file. */
export function loadSlackKeys(settings: ServiceSettings, repoDir: string): Loaded<SlackKeys> {
  const file = readKeyFile(settings, repoDir);
  if (!file.ok) return { ok: false, problem: file.problem };
  const keys = parseKeyFile(file.text);
  const missing = firstMissing(keys, ["token", "channel"], file.path);
  if (missing !== null) return { ok: false, problem: missing };
  const token = keys.token ?? "";
  if (!token.startsWith("xoxb-")) {
    return { ok: false, problem: `${file.path}: token= is not a bot token. It should start with xoxb-` };
  }
  let channel = (keys.channel ?? "").replace(/^#/, "");
  if (channel === "") return { ok: false, problem: `${file.path} has no value for channel=` };
  if (!/^[CG][A-Z0-9]{8,}$/.test(channel)) channel = channel.toLowerCase();
  return { ok: true, keys: { token, channel } };
}

function normalizeJiraSite(value: string): string | null {
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value) ? value : `https://${value}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol === "https:") return url.origin;
  if (url.protocol === "http:" && isLoopback(url.hostname)) return url.origin;
  return null;
}

/** Load and validate Jira keys from the configured key file. */
export function loadJiraKeys(settings: ServiceSettings, repoDir: string): Loaded<JiraKeys> {
  const file = readKeyFile(settings, repoDir);
  if (!file.ok) return { ok: false, problem: file.problem };
  const keys = parseKeyFile(file.text);
  const missing = firstMissing(keys, ["site", "email", "token", "project"], file.path);
  if (missing !== null) return { ok: false, problem: missing };
  const site = normalizeJiraSite(keys.site ?? "");
  if (site === null) {
    return { ok: false, problem: `${file.path}: site= should look like https://NAME.atlassian.net` };
  }
  const email = keys.email ?? "";
  if (!email.includes("@")) {
    return { ok: false, problem: `${file.path}: email= should be an email address` };
  }
  const project = (keys.project ?? "").toUpperCase();
  if (!/^[A-Z][A-Z0-9_]+$/.test(project)) {
    return { ok: false, problem: `${file.path}: project= should be the short project key, like NIGHT` };
  }
  return { ok: true, keys: { site, email, token: keys.token ?? "", project } };
}

/** Load and validate Future AGI keys from the configured key file. */
export function loadFutureAgiKeys(settings: ServiceSettings, repoDir: string): Loaded<FutureAgiKeys> {
  const file = readKeyFile(settings, repoDir);
  if (!file.ok) return { ok: false, problem: file.problem };
  const keys = parseKeyFile(file.text);
  const missing = firstMissing(keys, ["api_key", "secret_key"], file.path);
  if (missing !== null) return { ok: false, problem: missing };
  return { ok: true, keys: { apiKey: keys.api_key ?? "", secretKey: keys.secret_key ?? "" } };
}
