import { chatCompletionsModel } from "@future-agi/omega-core";
import type { AgentSpec, ModelRequest } from "@future-agi/omega-core";
import { runTracked } from "./children.ts";
import { createClaudeCodeProvider } from "./claude-code.ts";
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

/** True when the text says a backup is at its plan or daily limit. */
export function isBackupLimitText(text: string): boolean {
  return /usage limit|plan limit|daily limit|limit reached|quota exceeded|out of credits|insufficient credits?|payment required|resets?\s+(?:at|in)|try again\s+(?:at|in)|retry[- ]after/i.test(
    text
  );
}

function relativeMs(amount: number, unit: string): number {
  const lower = unit.toLowerCase();
  if (lower.startsWith("h")) return amount * 3_600_000;
  if (lower.startsWith("m")) return amount * MINUTE_MS;
  return amount * 1000;
}

/** Read the reset time from a limit message, or 30 minutes from now when it gives none. */
export function parseRetryAt(text: string, now: Date): string {
  const iso = /(?:resets?|reset|try again|available|retry)\s+(?:at|on|after|until)?\s*:?\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/i.exec(
    text
  );
  if (iso?.[1] !== undefined) {
    const ms = Date.parse(iso[1]);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  const relative = /(?:resets?|reset|try again|retry|available)\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/i.exec(
    text
  );
  if (relative?.[1] !== undefined && relative[2] !== undefined) {
    const amount = Number(relative[1]);
    if (Number.isFinite(amount) && amount >= 0) {
      return new Date(now.getTime() + relativeMs(amount, relative[2])).toISOString();
    }
  }
  const retryAfter = /retry[- ]after\s*:?\s*(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/i.exec(
    text
  );
  if (retryAfter?.[1] !== undefined && retryAfter[2] !== undefined) {
    const amount = Number(retryAfter[1]);
    if (Number.isFinite(amount) && amount >= 0) {
      return new Date(now.getTime() + relativeMs(amount, retryAfter[2])).toISOString();
    }
  }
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

function probeFailure(error: unknown, now: Date): ModelProbeResult {
  const reason = errorMessage(error);
  const retryAt = isCreditRefusalError(error) || isBackupLimitText(reason) ? parseRetryAt(reason, now) : new Date(now.getTime() + DEFAULT_RETRY_MS).toISOString();
  return { ok: false, reason, retryAt };
}

async function probeChat(
  id: string,
  baseUrl: string,
  model: string,
  apiKey: string,
  timeoutMs: number,
  now: Date
): Promise<ModelProbeResult> {
  try {
    const provider = chatCompletionsModel({ id, baseUrl, model, apiKey, timeoutMs, retry: false });
    const response = await provider.generate(tinyRequest(provider.id));
    const content = typeof response.content === "string" ? response.content : "";
    if (content.trim() === "") return { ok: false, reason: "empty response", retryAt: new Date(now.getTime() + DEFAULT_RETRY_MS).toISOString() };
    return { ok: true };
  } catch (error) {
    return probeFailure(error, now);
  }
}

async function claudeAuthStatus(): Promise<FallbackAvailability> {
  const result = await runTracked("claude", ["auth", "status"], {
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
      return probeChat(profile.provider, baseUrl, profile.model, key, PROBE_TIMEOUT_MS, now);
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
          return probeFailure(error, now);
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
        now
      );
    }
  };
}
