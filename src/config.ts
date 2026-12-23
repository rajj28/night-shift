import { readFileSync } from "node:fs";
import { findUnquotedShellOperator } from "./command.ts";
import { REPORTED_BUG_RULE } from "./queue.ts";
import type {
  CommandsConfig,
  Config,
  FallbackAgentsConfig,
  FallbackCoderConfig,
  FallbackConfig,
  GitHubConfig,
  HeldFindingConfig,
  InvestigatorConfig,
  LimitsConfig,
  PathsConfig,
  PricingConfig,
  ProofConfig,
  ReportConfig,
  RulesConfig,
  SonarConfig,
  SonarScanMode,
  TargetConfig,
  TirionConfig,
  TirionProfile,
  TriageConfig
} from "./types.ts";

declare module "./types.ts" {
  interface PathsConfig {
    linkNodeModules?: boolean;
  }
}

export interface ConfigValidators {
  fail: (message: string) => never;
  isRecord: (value: unknown) => value is Record<string, unknown>;
  requireRecord: (value: unknown, path: string) => Record<string, unknown>;
  requireString: (value: unknown, path: string) => string;
  requireNumber: (value: unknown, path: string, min?: number) => number;
  requireStringArray: (value: unknown, path: string) => string[];
}

export function createValidators(prefix: string): ConfigValidators {
  function fail(message: string): never {
    throw new Error(`${prefix}${message}`);
  }

  function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  function requireRecord(value: unknown, path: string): Record<string, unknown> {
    if (!isRecord(value)) fail(`${path} must be an object`);
    return value;
  }

  function requireString(value: unknown, path: string): string {
    if (typeof value !== "string" || value.trim() === "") fail(`${path} must be a non-empty string`);
    return value;
  }

  function requireNumber(value: unknown, path: string, min?: number): number {
    if (typeof value !== "number" || !Number.isFinite(value)) fail(`${path} must be a finite number`);
    if (min !== undefined && value < min) fail(`${path} must be >= ${min}`);
    return value;
  }

  function requireStringArray(value: unknown, path: string): string[] {
    if (!Array.isArray(value)) fail(`${path} must be an array of strings`);
    for (const entry of value) {
      if (typeof entry !== "string" || entry.trim() === "") fail(`${path} must contain only non-empty strings`);
    }
    return value as string[];
  }

  return { fail, isRecord, requireRecord, requireString, requireNumber, requireStringArray };
}

const validators = createValidators("Invalid config: ");
const fail: (message: string) => never = (message) => validators.fail(message);
const isRecord: (value: unknown) => value is Record<string, unknown> = (value) =>
  validators.isRecord(value);
const requireRecord: (value: unknown, path: string) => Record<string, unknown> = (value, path) =>
  validators.requireRecord(value, path);
const requireString: (value: unknown, path: string) => string = (value, path) =>
  validators.requireString(value, path);
const requireNumber: (value: unknown, path: string, min?: number) => number = (value, path, min) =>
  validators.requireNumber(value, path, min);
const requireStringArray: (value: unknown, path: string) => string[] = (value, path) =>
  validators.requireStringArray(value, path);

function parseTarget(value: unknown): TargetConfig {
  const raw = requireRecord(value, "target");
  const target: TargetConfig = {
    owner: requireString(raw.owner, "target.owner"),
    repo: requireString(raw.repo, "target.repo"),
    branch: requireString(raw.branch, "target.branch")
  };
  if (raw.upstream !== undefined) target.upstream = requireString(raw.upstream, "target.upstream");
  return target;
}

function parseGithub(value: unknown): GitHubConfig {
  const raw = requireRecord(value, "github");
  return { apiUrl: requireString(raw.apiUrl, "github.apiUrl") };
}

function parseScanMode(value: unknown): SonarScanMode {
  if (value === undefined) return "automatic";
  if (value === "crew" || value === "automatic") return value;
  fail('sonar.scan must be "crew" or "automatic"');
}

function parseSonar(value: unknown): SonarConfig {
  const raw = requireRecord(value, "sonar");
  return {
    hostUrl: requireString(raw.hostUrl, "sonar.hostUrl"),
    organization: requireString(raw.organization, "sonar.organization"),
    projectKey: requireString(raw.projectKey, "sonar.projectKey"),
    scan: parseScanMode(raw.scan),
    sources: raw.sources === undefined ? "src" : requireString(raw.sources, "sonar.sources"),
    exclusions:
      raw.exclusions === undefined
        ? "src/test/**"
        : requireString(raw.exclusions, "sonar.exclusions")
  };
}

function requireShellCommand(value: unknown, path: string): string {
  const command = requireString(value, path);
  const operator = findUnquotedShellOperator(command);
  if (operator !== null) {
    fail(`${path} must not contain an unquoted shell operator (${operator}); wrap it in bash -c '...'`);
  }
  return command;
}

function parseCommands(value: unknown): CommandsConfig {
  const raw = requireRecord(value, "commands");
  return {
    test: requireShellCommand(raw.test, "commands.test"),
    lint: requireShellCommand(raw.lint, "commands.lint")
  };
}

function parseNotes(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const raw = requireRecord(value, "rules.notes");
  const notes: Record<string, string> = {};
  for (const [rule, note] of Object.entries(raw)) {
    notes[rule] = requireString(note, `rules.notes.${rule}`);
  }
  return notes;
}

function parseHeld(value: unknown, allow: string[]): HeldFindingConfig[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) fail("rules.held must be an array");
  const held: HeldFindingConfig[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const raw = requireRecord(value[index], `rules.held[${index}]`);
    const rule = requireString(raw.rule, `rules.held[${index}].rule`);
    const file = requireString(raw.file, `rules.held[${index}].file`);
    const reason = requireString(raw.reason, `rules.held[${index}].reason`);
    if (!allow.includes(rule)) {
      fail(`rules.held entry "${rule}" must be in rules.allow`);
    }
    held.push({ rule, file, reason });
  }
  return held;
}

function parseRules(value: unknown): RulesConfig {
  const raw = requireRecord(value, "rules");
  const rules: RulesConfig = {
    allow: requireStringArray(raw.allow, "rules.allow"),
    include: requireStringArray(raw.include, "rules.include"),
    exclude: requireStringArray(raw.exclude, "rules.exclude")
  };
  const notes = parseNotes(raw.notes);
  if (notes !== undefined) rules.notes = notes;
  const held = parseHeld(raw.held, rules.allow);
  if (held !== undefined) rules.held = held;
  return rules;
}

function parseLimits(value: unknown): LimitsConfig {
  const raw = requireRecord(value, "limits");
  return {
    retries: requireNumber(raw.retries, "limits.retries", 0),
    maxChangedLines: requireNumber(raw.maxChangedLines, "limits.maxChangedLines", 1),
    itemTimeoutMs: requireNumber(raw.itemTimeoutMs, "limits.itemTimeoutMs", 1),
    nightHours: requireNumber(raw.nightHours, "limits.nightHours", 0)
  };
}

function parsePricing(value: unknown, path: string): PricingConfig {
  const raw = requireRecord(value, path);
  return {
    currency: requireString(raw.currency, `${path}.currency`),
    inputPerMillion: requireNumber(raw.inputPerMillion, `${path}.inputPerMillion`, 0),
    cachedInputPerMillion: requireNumber(raw.cachedInputPerMillion, `${path}.cachedInputPerMillion`, 0),
    outputPerMillion: requireNumber(raw.outputPerMillion, `${path}.outputPerMillion`, 0)
  };
}

function parseProfile(value: unknown, path: string): TirionProfile {
  const raw = requireRecord(value, path);
  return {
    provider: requireString(raw.provider, `${path}.provider`),
    model: requireString(raw.model, `${path}.model`),
    pricing: parsePricing(raw.pricing, `${path}.pricing`)
  };
}

function parseConfigSet(value: unknown, path = "tirion.configSet"): string {
  const configSet = requireString(value, path);
  if (!/^[A-Za-z0-9_-]+$/.test(configSet)) {
    fail(`${path} must contain only letters, digits, - and _`);
  }
  return configSet;
}

function parseMaxModelRequests(value: unknown): number {
  const maxModelRequests = requireNumber(value, "tirion.maxModelRequests", 1);
  if (!Number.isInteger(maxModelRequests)) {
    fail("tirion.maxModelRequests must be a positive integer");
  }
  return maxModelRequests;
}

function parseTirion(value: unknown): TirionConfig {
  const raw = requireRecord(value, "tirion");
  const modelProfile = requireString(raw.modelProfile, "tirion.modelProfile");
  const profilesRaw = requireRecord(raw.profiles, "tirion.profiles");
  const profiles: Record<string, TirionProfile> = {};
  for (const [name, profile] of Object.entries(profilesRaw)) {
    profiles[name] = parseProfile(profile, `tirion.profiles.${name}`);
  }
  if (profiles[modelProfile] === undefined) {
    fail(`tirion.modelProfile "${modelProfile}" is not defined in tirion.profiles`);
  }
  const configSet = raw.configSet === undefined ? undefined : parseConfigSet(raw.configSet);
  const maxModelRequests =
    raw.maxModelRequests === undefined ? undefined : parseMaxModelRequests(raw.maxModelRequests);
  return {
    modelProfile,
    profiles,
    ...(configSet !== undefined ? { configSet } : {}),
    ...(maxModelRequests !== undefined ? { maxModelRequests } : {})
  };
}

function isSafeRelativePath(value: string): boolean {
  if (value.startsWith("/") || value.startsWith("\\")) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  return !value.split(/[\\/]+/).includes("..");
}

export const DEFAULT_PROOF_TIMEOUT_MS = 120_000;

const DEFAULT_INVESTIGATOR_MAX_MODEL_CALLS = 6;
const DEFAULT_INVESTIGATOR_TIMEOUT_MS = 60_000;

function parseInvestigator(value: unknown): InvestigatorConfig {
  const raw = requireRecord(value, "investigator");
  const baseUrl = requireString(raw.baseUrl, "investigator.baseUrl");
  if (!baseUrl.startsWith("https://")) fail("investigator.baseUrl must start with https://");
  const maxModelCalls =
    raw.maxModelCalls === undefined
      ? DEFAULT_INVESTIGATOR_MAX_MODEL_CALLS
      : requireNumber(raw.maxModelCalls, "investigator.maxModelCalls", 2);
  if (!Number.isInteger(maxModelCalls) || maxModelCalls > 6) {
    fail("investigator.maxModelCalls must be an integer between 2 and 6");
  }
  const timeoutMs =
    raw.timeoutMs === undefined
      ? DEFAULT_INVESTIGATOR_TIMEOUT_MS
      : requireNumber(raw.timeoutMs, "investigator.timeoutMs", 1);
  if (timeoutMs > 60_000) {
    fail("investigator.timeoutMs must be between 1 and 60000");
  }
  return { baseUrl, maxModelCalls, timeoutMs };
}

function parseTriage(value: unknown): TriageConfig {
  const raw = requireRecord(value, "triage");
  const repo = requireString(raw.repo, "triage.repo");
  const parts = repo.split("/");
  if (parts.length !== 2 || parts.some((part) => part.trim() === "" || /\s/.test(part))) {
    fail("triage.repo must be owner/name");
  }
  const label = requireString(raw.label, "triage.label");
  const max = requireNumber(raw.max, "triage.max", 1);
  if (!Number.isInteger(max) || max > 100) {
    fail("triage.max must be an integer between 1 and 100");
  }
  return { repo, label, max };
}

function parseProof(value: unknown, rules: RulesConfig): ProofConfig {
  const raw = requireRecord(value, "proof");
  const proofRules = requireStringArray(raw.rules, "proof.rules");
  for (const rule of proofRules) {
    if (rule !== REPORTED_BUG_RULE && !rules.allow.includes(rule)) {
      fail(`proof.rules entry "${rule}" must be in rules.allow`);
    }
  }
  let required: string[] | undefined;
  if (raw.required !== undefined) {
    required = requireStringArray(raw.required, "proof.required");
    for (const rule of required) {
      if (!proofRules.includes(rule)) {
        fail(`proof.required entry "${rule}" must be in proof.rules`);
      }
    }
  }
  const file = requireString(raw.file, "proof.file");
  if (!file.includes("{id}")) fail("proof.file must contain {id}");
  if (!isSafeRelativePath(file)) fail("proof.file must be a relative path without ..");
  const command = requireShellCommand(raw.command, "proof.command");
  if (!command.includes("{file}")) fail("proof.command must contain {file}");
  const hint = requireString(raw.hint, "proof.hint");
  const timeoutMs =
    raw.timeoutMs === undefined
      ? DEFAULT_PROOF_TIMEOUT_MS
      : requireNumber(raw.timeoutMs, "proof.timeoutMs", 1);
  return {
    rules: proofRules,
    ...(required !== undefined ? { required } : {}),
    file,
    command,
    hint,
    timeoutMs
  };
}

function normalizeReportFile(file: string): string {
  let value = file.trim().replace(/\\/g, "/");
  while (value.startsWith("./")) value = value.slice(2);
  return value;
}

function reportFileAllowed(file: string, rules: RulesConfig): boolean {
  const normalized = normalizeReportFile(file);
  const matches = (prefixes: string[]): boolean =>
    prefixes.some((prefix) => normalized.startsWith(normalizeReportFile(prefix)));
  if (rules.include.length > 0 && !matches(rules.include)) return false;
  if (rules.exclude.length > 0 && matches(rules.exclude)) return false;
  return true;
}

function parseReports(
  value: unknown,
  rules: RulesConfig,
  proof: ProofConfig | undefined
): ReportConfig[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) fail("reports must be an array");
  const reports: ReportConfig[] = [];
  const seen = new Set<number>();
  for (let index = 0; index < value.length; index += 1) {
    const raw = requireRecord(value[index], `reports[${index}]`);
    const number = requireNumber(raw.number, `reports[${index}].number`);
    if (!Number.isInteger(number) || number < 1) {
      fail(`reports[${index}].number must be a positive integer`);
    }
    if (seen.has(number)) fail(`reports[${index}].number must be unique`);
    seen.add(number);
    const project = requireString(raw.project, `reports[${index}].project`);
    const title = requireString(raw.title, `reports[${index}].title`);
    const file = requireString(raw.file, `reports[${index}].file`);
    if (!isSafeRelativePath(file)) fail(`reports[${index}].file must be a relative path without ..`);
    if (!reportFileAllowed(file, rules)) {
      fail(`reports[${index}].file must be allowed by rules.include and rules.exclude`);
    }
    const symptom = requireString(raw.symptom, `reports[${index}].symptom`);
    reports.push({ number, project, title, file, symptom });
  }
  if (reports.length > 0) {
    if (proof === undefined) fail("reports require proof to be set");
    if (!proof.rules.includes(REPORTED_BUG_RULE)) {
      fail(`proof.rules must include "${REPORTED_BUG_RULE}" when reports are set`);
    }
  }
  return reports;
}

function rejectUnknownKeys(raw: Record<string, unknown>, allowed: string[], path: string): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) fail(`${path} has an unknown setting "${key}"`);
  }
}

function parseFallbackCoder(value: unknown, path: string): FallbackCoderConfig {
  const raw = requireRecord(value, path);
  rejectUnknownKeys(raw, ["configSet", "model", "pricing"], path);
  const coder: FallbackCoderConfig = {
    configSet: parseConfigSet(raw.configSet, `${path}.configSet`),
    model: requireString(raw.model, `${path}.model`)
  };
  if (raw.pricing !== undefined) coder.pricing = parsePricing(raw.pricing, `${path}.pricing`);
  return coder;
}

function parseFallbackAgents(value: unknown, path: string): FallbackAgentsConfig {
  const raw = requireRecord(value, path);
  const kind = raw.kind;
  if (kind === "claude-code") {
    rejectUnknownKeys(raw, ["kind", "model"], path);
    return { kind: "claude-code", model: requireString(raw.model, `${path}.model`) };
  }
  if (kind === "chat") {
    rejectUnknownKeys(raw, ["kind", "baseUrl", "model", "keyEnv", "pricing"], path);
    const baseUrl = requireString(raw.baseUrl, `${path}.baseUrl`);
    if (!baseUrl.startsWith("https://")) fail(`${path}.baseUrl must start with https://`);
    const keyEnv = requireString(raw.keyEnv, `${path}.keyEnv`);
    if (!/^[A-Z][A-Z0-9_]*$/.test(keyEnv)) {
      fail(`${path}.keyEnv must be an environment variable name`);
    }
    const agents: FallbackAgentsConfig = {
      kind: "chat",
      baseUrl,
      model: requireString(raw.model, `${path}.model`),
      keyEnv
    };
    if (raw.pricing !== undefined) agents.pricing = parsePricing(raw.pricing, `${path}.pricing`);
    return agents;
  }
  fail(`${path}.kind must be "claude-code" or "chat"`);
}

function parseFallback(value: unknown): FallbackConfig[] {
  if (!Array.isArray(value)) fail("fallback must be an array");
  if (value.length > 5) fail("fallback must have at most 5 entries");
  const entries: FallbackConfig[] = [];
  const names = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const path = `fallback[${index}]`;
    const raw = requireRecord(value[index], path);
    rejectUnknownKeys(raw, ["name", "coder", "agents"], path);
    const name = requireString(raw.name, `${path}.name`);
    if (!/^[A-Za-z0-9_-]+$/.test(name)) {
      fail(`${path}.name must contain only letters, digits, - and _`);
    }
    if (names.has(name)) fail(`${path}.name must be unique`);
    names.add(name);
    const entry: FallbackConfig = { name };
    if (raw.coder !== undefined) entry.coder = parseFallbackCoder(raw.coder, `${path}.coder`);
    if (raw.agents !== undefined) entry.agents = parseFallbackAgents(raw.agents, `${path}.agents`);
    if (entry.coder === undefined && entry.agents === undefined) {
      fail(`${path} must have coder or agents`);
    }
    entries.push(entry);
  }
  return entries;
}

function parsePaths(value: unknown): PathsConfig {
  const raw = requireRecord(value, "paths");
  if (raw.linkNodeModules !== undefined && typeof raw.linkNodeModules !== "boolean") {
    fail("paths.linkNodeModules must be a boolean");
  }
  return {
    stateDir: requireString(raw.stateDir, "paths.stateDir"),
    runsDir: requireString(raw.runsDir, "paths.runsDir"),
    worktreesDir: requireString(raw.worktreesDir, "paths.worktreesDir"),
    targetDir: requireString(raw.targetDir, "paths.targetDir"),
    linkNodeModules: raw.linkNodeModules === true
  };
}

/** Load and validate the night-shift config file. */
export function loadConfig(path: string): Config {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read config ${path}: ${(error as Error).message}`);
  }
  const raw = requireRecord(parsed, "config");
  const rules = parseRules(raw.rules);
  const proof = raw.proof === undefined ? undefined : parseProof(raw.proof, rules);
  const reports = parseReports(raw.reports, rules, proof);
  const investigator =
    raw.investigator === undefined ? undefined : parseInvestigator(raw.investigator);
  const fallback = raw.fallback === undefined ? undefined : parseFallback(raw.fallback);
  const triage = raw.triage === undefined ? undefined : parseTriage(raw.triage);
  return {
    target: parseTarget(raw.target),
    github: parseGithub(raw.github),
    sonar: parseSonar(raw.sonar),
    commands: parseCommands(raw.commands),
    rules,
    limits: parseLimits(raw.limits),
    tirion: parseTirion(raw.tirion),
    ...(proof !== undefined ? { proof } : {}),
    ...(reports !== undefined ? { reports } : {}),
    ...(investigator !== undefined ? { investigator } : {}),
    ...(fallback !== undefined ? { fallback } : {}),
    ...(triage !== undefined ? { triage } : {}),
    paths: parsePaths(raw.paths)
  };
}

/** Read a secret from the file named by the given environment variable. */
export function readSecret(envName: string): string {
  const filePath = process.env[envName];
  if (filePath === undefined || filePath.trim() === "") {
    throw new Error(`Missing environment variable ${envName}`);
  }
  let value: string;
  try {
    value = readFileSync(filePath, "utf8").trim();
  } catch {
    throw new Error(`Cannot read secret file named by ${envName}`);
  }
  if (value === "") throw new Error(`Secret file named by ${envName} is empty`);
  return value;
}
