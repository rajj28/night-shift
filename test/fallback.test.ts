import { describe, expect, it } from "vitest";
import {
  backupAgentsProvider,
  backupCoderProvider,
  backupServesRole,
  isBackupLimitText,
  parseRetryAt
} from "../src/fallback.ts";
import type { FallbackConfig } from "../src/types.ts";

const claude: FallbackConfig = {
  name: "claude-code",
  coder: { configSet: "night-shift-coder-claude", model: "claude-haiku-5-5" },
  agents: { kind: "claude-code", model: "claude-haiku-5-5" }
};

const nvidia: FallbackConfig = {
  name: "nvidia",
  coder: {
    configSet: "night-shift-coder-nvidia",
    model: "nvidia/nemotron-3-ultra-550b-a55b",
    pricing: { currency: "INR", inputPerMillion: 0, cachedInputPerMillion: 0, outputPerMillion: 0 }
  },
  agents: {
    kind: "chat",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    model: "nvidia/nemotron-3-ultra-550b-a55b",
    keyEnv: "NVIDIA_API_KEY",
    pricing: { currency: "INR", inputPerMillion: 0, cachedInputPerMillion: 0, outputPerMillion: 0 }
  }
};

describe("fallback helpers", () => {
  it("builds coder and agent selections for claude-code and nvidia", () => {
    expect(backupServesRole(claude, "coder")).toBe(true);
    expect(backupServesRole(claude, "agents")).toBe(true);
    expect(backupCoderProvider(claude)).toMatchObject({
      name: "claude-code",
      configSet: "night-shift-coder-claude",
      model: "claude-haiku-5-5",
      planUsage: true,
      backup: true
    });
    expect(backupAgentsProvider(claude)).toMatchObject({ kind: "claude-code", model: "claude-haiku-5-5" });
    expect(backupCoderProvider(nvidia)).toMatchObject({
      name: "nvidia",
      configSet: "night-shift-coder-nvidia",
      keyEnv: "NVIDIA_API_KEY",
      backup: true
    });
    expect(backupAgentsProvider(nvidia)).toMatchObject({
      kind: "chat",
      baseUrl: "https://integrate.api.nvidia.com/v1",
      keyEnv: "NVIDIA_API_KEY"
    });
  });

  it("reads a reset time or defaults to 30 minutes", () => {
    const now = new Date("2026-01-01T00:00:00.000Z");
    expect(parseRetryAt("usage limit resets at 2026-01-01T02:00:00Z", now)).toBe(
      "2026-01-01T02:00:00.000Z"
    );
    expect(parseRetryAt("try again in 15 minutes", now)).toBe("2026-01-01T00:15:00.000Z");
    expect(parseRetryAt("plan limit reached", now)).toBe("2026-01-01T00:30:00.000Z");
    expect(isBackupLimitText("daily limit reached")).toBe(true);
    expect(isBackupLimitText("HTTP 401 Unauthorized")).toBe(false);
  });
});
