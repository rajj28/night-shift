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

  it("recognises Claude Code plan-limit messages with straight or curly apostrophes and inside JSON", () => {
    const messages = [
      "You've hit your limit · resets 3pm (Asia/Kolkata)",
      "You’ve hit your session limit · resets 7:30am (Asia/Kolkata)",
      "You've hit your weekly limit · resets Dec 26, 9am (Asia/Kolkata)",
      "Claude AI usage limit reached|1787000000"
    ];
    for (const message of messages) {
      expect(isBackupLimitText(message)).toBe(true);
      expect(isBackupLimitText(JSON.stringify({ error: message }))).toBe(true);
    }
    expect(
      isBackupLimitText('{"error":"You\\u2019ve hit your limit \\u00b7 resets 3pm (Asia/Kolkata)"}')
    ).toBe(true);
  });

  it("reads the reset time from Claude Code plan-limit messages", () => {
    const now = new Date("2026-01-01T00:00:00.000Z");
    expect(parseRetryAt("You've hit your limit · resets 3pm (Asia/Kolkata)", now)).toBe(
      "2026-01-01T09:30:00.000Z"
    );
    expect(parseRetryAt("You’ve hit your session limit · resets 7:30am (Asia/Kolkata)", now)).toBe(
      "2026-01-01T02:00:00.000Z"
    );
    expect(
      parseRetryAt("You've hit your weekly limit · resets Dec 26, 9am (Asia/Kolkata)", now)
    ).toBe("2026-12-26T03:30:00.000Z");
    expect(parseRetryAt("Claude AI usage limit reached|1787000000", now)).toBe(
      "2026-08-17T20:53:20.000Z"
    );
    expect(
      parseRetryAt(
        JSON.stringify({ error: "You've hit your limit · resets 3pm (Asia/Kolkata)" }),
        now
      )
    ).toBe("2026-01-01T09:30:00.000Z");
  });

  it("uses the next occurrence of a clock time and the machine zone when none is named", () => {
    const now = new Date("2026-01-01T00:00:00.000Z");
    expect(
      parseRetryAt("You've hit your limit · resets 3pm (Asia/Kolkata)", new Date("2026-01-01T10:00:00.000Z"))
    ).toBe("2026-01-02T09:30:00.000Z");
    expect(
      parseRetryAt(
        "You've hit your weekly limit · resets Dec 26, 9am (Asia/Kolkata)",
        new Date("2026-12-26T04:00:00.000Z")
      )
    ).toBe("2027-12-26T03:30:00.000Z");
    const local = new Date(parseRetryAt("You've hit your limit · resets 3pm", now));
    const hour = new Intl.DateTimeFormat("en-US", { hour: "2-digit", hourCycle: "h23" }).format(local);
    expect(hour).toBe("15");
    expect(local.getTime()).toBeGreaterThan(now.getTime());
    expect(local.getTime() - now.getTime()).toBeLessThanOrEqual(24 * 3_600_000);
    expect(parseRetryAt("You've hit your limit · resets 3pm (Not/AZone)", now)).toBe(
      "2026-01-01T00:30:00.000Z"
    );
  });

  it("treats a backup HTTP 429 or too many requests as a limit, not a bare 429 in test text", () => {
    const now = new Date("2026-01-01T00:00:00.000Z");
    expect(isBackupLimitText("HTTP 429 Too Many Requests")).toBe(true);
    expect(isBackupLimitText("too many requests")).toBe(true);
    expect(isBackupLimitText("provider request failed: 429")).toBe(true);
    expect(isBackupLimitText("Model provider nvidia failed: 429")).toBe(true);
    expect(
      isBackupLimitText(
        "test/unit-tests/function/combinatorics/catalan.test.js: assert.deepStrictEqual(catalan(math.bignumber(7)), math.bignumber(429))"
      )
    ).toBe(false);
    expect(parseRetryAt("HTTP 429 Too Many Requests; retry-after: 120", now)).toBe(
      "2026-01-01T00:02:00.000Z"
    );
    expect(parseRetryAt("HTTP 429 Too Many Requests; retry-after: 2 minutes", now)).toBe(
      "2026-01-01T00:02:00.000Z"
    );
    expect(parseRetryAt("HTTP 429 Too Many Requests", now)).toBe("2026-01-01T00:30:00.000Z");
  });

  it("parses quoted reset and retry-after values", () => {
    const now = new Date("2026-01-01T00:00:00.000Z");
    expect(parseRetryAt('resets at "2026-01-01T02:00:00Z"', now)).toBe("2026-01-01T02:00:00.000Z");
    expect(parseRetryAt("retry-after: '120'", now)).toBe("2026-01-01T00:02:00.000Z");
    expect(parseRetryAt("retry after 2 hours", now)).toBe("2026-01-01T02:00:00.000Z");
  });

  it("parses hostile reset and retry-after text in linear time", () => {
    const now = new Date("2026-01-01T00:00:00.000Z");
    const cases = [
      "resets" + " ".repeat(100_000) + "x",
      "retry-after" + " ".repeat(100_000) + "x"
    ];
    for (const text of cases) {
      const started = performance.now();
      expect(parseRetryAt(text, now)).toBe("2026-01-01T00:30:00.000Z");
      expect(performance.now() - started).toBeLessThan(1000);
    }
  });
});
