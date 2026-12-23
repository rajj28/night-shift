import { promises as fs } from "node:fs";
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agent,
  chatCompletionsModel
} from "@future-agi/omega-core";
import type { ModelProvider } from "@future-agi/omega-core";
import { createClaudeCodeProvider } from "./claude-code.ts";
import { readSecret } from "./config.ts";
import {
  addTokenUsage,
  mainAgentsProvider,
  runAgentWithRetry,
  usageMetaFor,
  type AgentRetryAttempt
} from "./fallback.ts";
import {
  MAX_TOOL_CALLS,
  REPORTED_BUG_MAX_TOOL_CALLS,
  contentToString,
  createReadOnlyTools,
  extractJson,
  finalUsage,
  isRecord,
  redactExact,
  wrapProvider,
  type CallState
} from "./investigator.ts";
import type {
  AgentCallContext,
  AgentName,
  AgentProviderSelection,
  Config,
  InvestigatorConfig,
  TirionProfile,
  TokenUsage
} from "./types.ts";

export interface AgentProviderOptions {
  provider?: ModelProvider;
  providerFor?: (selection: AgentProviderSelection) => ModelProvider | undefined;
  apiKey?: string;
  context?: AgentCallContext;
}

export interface AgentCallLimits {
  maxToolCalls: number;
  maxModelCalls: number;
  timeoutMs: number;
  totalTimeoutMs?: number;
}

export interface AgentCallSpec {
  agent: string;
  agentId: string;
  agentName: string;
  crewAgent: AgentName;
  instructions: string;
  input: (key: string | undefined) => string;
  root: string;
  limits: AgentCallLimits;
  tools: readonly string[];
}

export interface AgentCallRequest {
  config: Config;
  setup: AgentCallSetup;
  options: AgentProviderOptions;
  spec: AgentCallSpec;
}

export type AgentCallOutcome =
  | {
      ok: true;
      content: string;
      key?: string;
      calls: number;
      toolCalls: number;
      usage?: TokenUsage;
      selection: AgentProviderSelection;
    }
  | {
      ok: false;
      error: unknown;
      key?: string;
      calls: number;
      toolCalls: number;
      usage?: TokenUsage;
      selection: AgentProviderSelection;
      stopped: boolean;
    };

export type AgentConfigResult =
  | { ok: true; invConfig: InvestigatorConfig; profile: TirionProfile }
  | { ok: false; reason: string };

/** Check the shared agent config and return its pieces, or why it cannot run. */
export function resolveAgentConfig(config: Config, agentLabel: string): AgentConfigResult {
  const invConfig = config.investigator;
  if (invConfig === undefined) return { ok: false, reason: `${agentLabel} is not configured` };
  const profile = config.tirion.profiles[config.tirion.modelProfile];
  if (profile === undefined) return { ok: false, reason: "model profile is not configured" };
  return { ok: true, invConfig, profile };
}

export interface AgentCallSetup {
  selection: AgentProviderSelection;
  includeProvider: boolean;
  context: AgentCallContext;
  maxToolCalls: number;
  maxModelCalls: number;
  timeoutMs: number;
}

export type AgentCallSetupResult =
  | { ok: true; setup: AgentCallSetup }
  | { ok: false; reason: string };

export interface AgentConfigFailure {
  ok: false;
  reason: string;
  modelCalls: number;
  toolCalls: number;
  durationMs: number;
}

/** Build the shared not-configured result for an agent port. */
export function agentConfigFailure(reason: string, started: number): AgentConfigFailure {
  return { ok: false, reason, modelCalls: 0, toolCalls: 0, durationMs: Date.now() - started };
}

/** Resolve the shared config, selection, context and limits for one agent run. */
export function prepareAgentCall(
  config: Config,
  request: {
    provider?: AgentProviderSelection;
    context?: AgentCallContext;
    signal?: AbortSignal;
  },
  options: AgentProviderOptions,
  agentLabel: string,
  reportedBug: boolean
): AgentCallSetupResult {
  const resolved = resolveAgentConfig(config, agentLabel);
  if (!resolved.ok) return resolved;
  const invConfig = resolved.invConfig;
  const maxToolCalls = reportedBug ? REPORTED_BUG_MAX_TOOL_CALLS : MAX_TOOL_CALLS;
  const maxModelCalls = reportedBug ? invConfig.maxModelCalls * 2 : invConfig.maxModelCalls;
  const timeoutMs = reportedBug ? invConfig.timeoutMs * 2 : invConfig.timeoutMs;
  const selection = request.provider ?? mainAgentsProvider(config);
  const includeProvider = config.fallback !== undefined || request.provider !== undefined;
  const context: AgentCallContext = {
    ...(options.context ?? {}),
    ...(request.context ?? {}),
    ...(request.signal !== undefined ? { signal: request.signal } : {})
  };
  return {
    ok: true,
    setup: { selection, includeProvider, context, maxToolCalls, maxModelCalls, timeoutMs }
  };
}

/** Build the model provider for one agent selection. */
export function buildAgentProvider(
  config: Config,
  selection: AgentProviderSelection,
  options: AgentProviderOptions,
  timeoutMs: number,
  agentLabel: string
): { provider: ModelProvider; key?: string } {
  const resolved = resolveAgentConfig(config, agentLabel);
  if (!resolved.ok) throw new Error(resolved.reason);
  const { invConfig, profile } = resolved;
  if (options.providerFor !== undefined) {
    const provider = options.providerFor(selection);
    if (provider !== undefined) {
      return { provider, ...(options.apiKey !== undefined ? { key: options.apiKey } : {}) };
    }
  }
  if (options.provider !== undefined) {
    return {
      provider: options.provider,
      ...(options.apiKey !== undefined ? { key: options.apiKey } : {})
    };
  }
  if (selection.kind === "claude-code") {
    return { provider: createClaudeCodeProvider({ model: selection.model, timeoutMs }) };
  }
  if (selection.kind === "chat") {
    const keyEnv = selection.keyEnv;
    if (keyEnv === undefined) throw new Error("backup key variable is not configured");
    const envKey = process.env[keyEnv];
    if (envKey === undefined || envKey.trim() === "") throw new Error(`${keyEnv} is not set`);
    return {
      provider: chatCompletionsModel({
        id: selection.provider,
        baseUrl: selection.baseUrl ?? invConfig.baseUrl,
        model: selection.model,
        apiKey: envKey,
        timeoutMs,
        retry: false
      }),
      key: envKey
    };
  }
  const key = options.apiKey ?? readSecret("SARVAM_KEY_FILE");
  return {
    provider: chatCompletionsModel({
      id: profile.provider,
      baseUrl: invConfig.baseUrl,
      model: profile.model,
      apiKey: key,
      timeoutMs,
      retry: false
    }),
    key
  };
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** Parse the first JSON object or array inside surrounding prose. */
export function parseJsonLoose(text: string): unknown {
  const direct = tryParseJson(text);
  if (direct.ok) return direct.value;
  const candidates: string[] = [];
  const objectStart = text.indexOf("{");
  const objectEnd = text.lastIndexOf("}");
  if (objectStart !== -1 && objectEnd > objectStart) {
    candidates.push(text.slice(objectStart, objectEnd + 1));
  }
  const arrayStart = text.indexOf("[");
  const arrayEnd = text.lastIndexOf("]");
  if (arrayStart !== -1 && arrayEnd > arrayStart) {
    candidates.push(text.slice(arrayStart, arrayEnd + 1));
  }
  for (const candidate of candidates) {
    const parsed = tryParseJson(candidate);
    if (parsed.ok) return parsed.value;
  }
  return undefined;
}

export type ParsedJsonAnswer =
  | { ok: true; value: unknown }
  | { ok: false; reason: string };

/** Read a JSON value out of an agent answer, or explain why it is not JSON. */
export function parseJsonAnswer(content: string): ParsedJsonAnswer {
  const jsonText = extractJson(content);
  if (jsonText === null) return { ok: false, reason: "bad output: not JSON" };
  const parsed = parseJsonLoose(jsonText);
  if (parsed === undefined) return { ok: false, reason: "bad output: not JSON" };
  return { ok: true, value: parsed };
}

export type ParsedJsonObject =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; reason: string };

/** Read a JSON object out of an agent answer, or explain why it is not one. */
export function parseJsonObject(content: string): ParsedJsonObject {
  const jsonText = extractJson(content);
  if (jsonText === null) return { ok: false, reason: "bad output: not JSON" };
  let parsed: unknown;
  const direct = tryParseJson(jsonText);
  if (direct.ok) {
    parsed = direct.value;
  } else {
    const start = jsonText.indexOf("{");
    const end = jsonText.lastIndexOf("}");
    if (start === -1 || end <= start) return { ok: false, reason: "bad output: not JSON" };
    const sliced = tryParseJson(jsonText.slice(start, end + 1));
    if (!sliced.ok) return { ok: false, reason: "bad output: not JSON" };
    parsed = sliced.value;
  }
  if (!isRecord(parsed)) return { ok: false, reason: "bad output: not an object" };
  return { ok: true, value: parsed };
}

/** Run one agent call with retries and return its answer plus counted calls and usage. */
export async function runAgentCall(request: AgentCallRequest): Promise<AgentCallOutcome> {
  const { config, setup, options, spec } = request;
  const { selection, context, includeProvider } = setup;
  const { limits } = spec;
  const now = context.now ?? (() => new Date());
  const totalTimeoutMs = limits.totalTimeoutMs ?? limits.timeoutMs;
  const deadline = now().getTime() + Math.max(limits.timeoutMs, totalTimeoutMs);
  let calls = 0;
  let toolCalls = 0;
  let usage: TokenUsage | undefined;
  let lastKey: string | undefined;
  const runOnce = async (attempt: AgentRetryAttempt): Promise<{ content: string }> => {
    const tryState: CallState = { calls: 0, toolCalls: 0, maxToolCalls: limits.maxToolCalls };
    const tryMeta = usageMetaFor(attempt.selection, includeProvider);
    let recorded = false;
    const record = (): void => {
      if (recorded) return;
      recorded = true;
      calls += tryState.calls;
      toolCalls += tryState.toolCalls;
      usage = addTokenUsage(usage, finalUsage(tryState.usage, undefined, tryMeta));
    };
    const controller = new AbortController();
    const onAbort = (): void => controller.abort(new Error(`${spec.crewAgent} aborted`));
    if (attempt.signal !== undefined) {
      if (attempt.signal.aborted) onAbort();
      else attempt.signal.addEventListener("abort", onAbort, { once: true });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const built = buildAgentProvider(
        config,
        attempt.selection,
        options,
        attempt.timeoutMs,
        spec.crewAgent
      );
      lastKey = built.key;
      const rootReal = await fs.realpath(spec.root);
      const provider = wrapProvider(built.provider, limits.maxModelCalls, tryState);
      const tools = new ToolRegistry();
      for (const definition of createReadOnlyTools(rootReal, controller.signal, built.key, tryState)) {
        tools.register(definition);
      }
      const providers = new ProviderRegistry();
      providers.register(provider);
      const agentSpec = agent({
        id: spec.agentId,
        name: spec.agentName,
        model: provider.id,
        tools: [...spec.tools],
        instructions: spec.instructions
      });
      const runtime = new OmegaRuntime({
        tools,
        providers,
        maxTurns: Math.max(1, limits.maxModelCalls - 1),
        maxModelCalls: limits.maxModelCalls,
        modelRetry: false,
        journal: false,
        autoTracing: false,
        streaming: "off"
      });
      const runPromise = runtime.run(agentSpec.spec, {
        input: spec.input(built.key),
        signal: controller.signal
      });
      runPromise.catch(() => undefined);
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort(new Error(`${spec.crewAgent} timed out`));
          reject(new Error(`${spec.crewAgent} timed out after ${attempt.timeoutMs} ms`));
        }, attempt.timeoutMs);
      });
      const out = await Promise.race([runPromise, timeoutPromise]);
      record();
      return { content: contentToString(out.content) };
    } catch (error) {
      record();
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (attempt.signal !== undefined) attempt.signal.removeEventListener("abort", onAbort);
      controller.abort();
    }
  };
  const outcome = await runAgentWithRetry<{ content: string }>({
    agent: spec.agent,
    crewAgent: spec.crewAgent,
    config,
    provider: selection,
    context,
    totalTimeoutMs: Math.max(0, deadline - now().getTime()),
    perTryTimeoutMs: limits.timeoutMs,
    run: runOnce,
    redact: (text) => redactExact(text, lastKey)
  });
  const base = {
    key: lastKey,
    calls,
    toolCalls,
    ...(usage !== undefined ? { usage } : {})
  };
  if (!outcome.ok) {
    return {
      ...base,
      ok: false,
      error: outcome.error,
      selection: outcome.selection,
      stopped: outcome.stopped
    };
  }
  return { ...base, ok: true, content: outcome.value.content, selection: outcome.selection };
}
