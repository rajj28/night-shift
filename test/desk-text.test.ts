import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  cleanText,
  clock,
  duration,
  findingLabel,
  plainSlack,
  refMark,
  safeUrl,
  sameDay,
  shortRule,
  slackCode,
  slackLink,
  slackText,
  zoneName
} from "../src/desk-text.ts";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

describe("cleanText", () => {
  it("replaces control, zero-width and direction characters and collapses spaces", () => {
    expect(cleanText("a\u0000b\u200Bc\u202Ed\te\nf", 100)).toBe("a b c d e f");
    expect(cleanText("  a   b  ", 100)).toBe("a b");
  });

  it("cuts to max characters with an ellipsis", () => {
    expect(cleanText("abcdef", 4)).toBe("abc…");
    expect(cleanText("abcdef", 6)).toBe("abcdef");
    expect(cleanText("abcdef", 1)).toBe("…");
    expect(cleanText("abcdef", 0)).toBe("");
  });

  it("never cuts a surrogate pair in half", () => {
    expect(cleanText("abc😀def", 5)).toBe("abc…");
    expect(cleanText("ab😀cdef", 5)).toBe("ab😀…");
    for (const result of [cleanText("abc😀def", 5), cleanText("ab😀cdef", 5)]) {
      expect(result).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
      expect(result).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
  });
});

describe("slackText", () => {
  it("escapes ampersands and angle brackets", () => {
    expect(slackText("a & b <c>", 100)).toBe("a &amp; b &lt;c&gt;");
    expect(slackText("<!channel>", 100)).toBe("&lt;!channel&gt;");
    expect(slackText("<https://evil|x>", 100)).toBe("&lt;https://evil|x&gt;");
  });

  it("cuts before escaping so an escape is never cut in half", () => {
    expect(slackText("a&b&c", 3)).toBe("a&amp;…");
  });

  it("collapses newlines and removes direction marks", () => {
    expect(slackText("one\ntwo\u202Ethree", 100)).toBe("one two three");
  });
});

describe("slackCode", () => {
  it("wraps in backticks, replaces backticks and escapes", () => {
    expect(slackCode("a`b&c<d>", 100)).toBe("`a'b&amp;c&lt;d&gt;`");
  });

  it("keeps the end of a long path", () => {
    const result = slackCode("src/very/long/path.ts", 10);
    expect(result).toBe("`…g/path.ts`");
  });

  it("does not cut a surrogate pair when keeping the end", () => {
    const result = slackCode("ab😀cdef", 6);
    expect(result).toBe("`…cdef`");
    expect(result).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(result).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it("handles a zero max", () => {
    expect(slackCode("abc", 0)).toBe("``");
  });
});

describe("safeUrl", () => {
  it("returns a normalised https URL on an allowed host", () => {
    expect(safeUrl("https://github.com/rajj28/express", ["github.com"])).toBe(
      "https://github.com/rajj28/express"
    );
    expect(safeUrl("https://github.com", ["github.com"])).toBe("https://github.com/");
  });

  it("rejects a host that is not allowed", () => {
    expect(safeUrl("https://evil.example/x", ["github.com"])).toBeNull();
    expect(safeUrl("https://github.com:8443/x", ["github.com"])).toBeNull();
  });

  it("allows loopback http when the host is allowed", () => {
    expect(safeUrl("http://127.0.0.1:8080/x", ["127.0.0.1"])).toBe("http://127.0.0.1:8080/x");
    expect(safeUrl("http://localhost:3000/x", ["localhost"])).toBe("http://localhost:3000/x");
    expect(safeUrl("http://[::1]:8080/x", ["[::1]"])).toBe("http://[::1]:8080/x");
  });

  it("rejects non-loopback http and other protocols", () => {
    expect(safeUrl("http://github.com/x", ["github.com"])).toBeNull();
    expect(safeUrl("ftp://github.com/x", ["github.com"])).toBeNull();
  });

  it("rejects URLs with a user name or password", () => {
    expect(safeUrl("https://user:pass@github.com/x", ["github.com"])).toBeNull();
    expect(safeUrl("https://user@github.com/x", ["github.com"])).toBeNull();
  });

  it("returns null for missing or invalid values", () => {
    expect(safeUrl(null, ["github.com"])).toBeNull();
    expect(safeUrl(undefined, ["github.com"])).toBeNull();
    expect(safeUrl("", ["github.com"])).toBeNull();
    expect(safeUrl("not a url", ["github.com"])).toBeNull();
  });

  it("never returns a URL containing unsafe characters", () => {
    const encoded = safeUrl('https://github.com/a b<c>"d', ["github.com"]);
    expect(encoded).not.toBeNull();
    expect(encoded).not.toMatch(/[ <>|"\u0000-\u001F\u007F-\u009F]/);
    expect(safeUrl("https://github.com/a|b", ["github.com"])).toBeNull();
  });
});

describe("slackLink", () => {
  it("builds a link with an escaped label and no pipe", () => {
    expect(slackLink("https://github.com/x", "a|b<c>&")).toBe(
      "<https://github.com/x|ab&lt;c&gt;&amp;>"
    );
  });

  it("returns just the escaped label when there is no URL", () => {
    expect(slackLink(null, "a|b<c>")).toBe("ab&lt;c&gt;");
  });

  it("cuts the label to 80 characters", () => {
    const label = "x".repeat(100);
    expect(slackLink("https://github.com/x", label)).toBe(`<https://github.com/x|${"x".repeat(79)}…>`);
  });
});

describe("shortRule", () => {
  it("keeps only the part after the last colon", () => {
    expect(shortRule("javascript:S8786")).toBe("S8786");
    expect(shortRule("S1234")).toBe("S1234");
    expect(shortRule("a:b:c")).toBe("c");
  });
});

describe("clock", () => {
  it("formats 24-hour time in the given zone", () => {
    expect(clock("2024-01-01T23:05:00Z", "UTC")).toBe("23:05");
    expect(clock("2024-01-01T17:35:00Z", "Asia/Kolkata")).toBe("23:05");
    expect(clock("2024-01-01T00:05:00Z", "UTC")).toBe("00:05");
  });
});

describe("zoneName", () => {
  it("returns IST for Asia/Kolkata and UTC for UTC", () => {
    expect(zoneName("2024-01-01T00:00:00Z", "Asia/Kolkata")).toBe("IST");
    expect(zoneName("2024-01-01T00:00:00Z", "UTC")).toBe("UTC");
  });

  it("returns CET for Europe/Berlin", () => {
    expect(zoneName("2024-01-01T00:00:00Z", "Europe/Berlin")).toBe("CET");
  });
});

describe("sameDay", () => {
  it("compares calendar days in the given zone", () => {
    expect(sameDay("2024-01-01T10:00:00Z", "2024-01-01T20:00:00Z", "UTC")).toBe(true);
    expect(sameDay("2024-01-01T10:00:00Z", "2024-01-02T10:00:00Z", "UTC")).toBe(false);
    expect(sameDay("2024-01-01T23:30:00Z", "2024-01-02T00:30:00Z", "Asia/Kolkata")).toBe(true);
    expect(sameDay("2024-01-01T23:30:00Z", "2024-01-02T00:30:00Z", "UTC")).toBe(false);
  });
});

describe("duration", () => {
  it("formats short and long durations", () => {
    expect(duration(0)).toBe("under a minute");
    expect(duration(59_999)).toBe("under a minute");
    expect(duration(60_000)).toBe("1 min");
    expect(duration(7 * 60_000)).toBe("7 min");
    expect(duration(60 * 60_000)).toBe("1 h");
    expect(duration(72 * 60_000)).toBe("1 h 12 min");
    expect(duration(120 * 60_000)).toBe("2 h");
  });
});

describe("refMark and findingLabel", () => {
  it("builds a stable ref mark from the first 10 hex characters", () => {
    expect(refMark("abc")).toBe(`ref ${sha256("abc").slice(0, 10)}`);
    expect(refMark("abc")).toBe("ref ba7816bf8f");
  });

  it("builds a stable finding label from repo, rule and file", () => {
    const expected = `ns-${sha256("rajj28/express|javascript:S8786|src/a.ts").slice(0, 12)}`;
    expect(findingLabel("rajj28/express", "javascript:S8786", "src/a.ts")).toBe(expected);
    expect(findingLabel("rajj28/express", "javascript:S8786", "src/a.ts")).toMatch(/^ns-[0-9a-f]{12}$/);
    expect(findingLabel("rajj28/express", "javascript:S8786", "src/b.ts")).not.toBe(expected);
  });
});

describe("plainSlack", () => {
  it("turns links into label (url) and unescapes entities", () => {
    expect(plainSlack("<https://github.com/x|label>")).toBe("label (https://github.com/x)");
    expect(plainSlack("&lt;b&gt; &amp; *bold*")).toBe("<b> & *bold*");
    expect(plainSlack("&amp;lt;")).toBe("&lt;");
  });

  it("keeps an ordinary Slack link label and url", () => {
    expect(plainSlack("<https://github.com/x|the fix>")).toBe("the fix (https://github.com/x)");
  });

  it("handles a long run of open angle brackets in linear time", () => {
    const hostile = "<a".repeat(100_000);
    const started = performance.now();
    const result = plainSlack(hostile);
    const elapsed = performance.now() - started;
    expect(result).toBe(hostile);
    expect(elapsed).toBeLessThan(1000);
  });

  it("handles a long run of partial Slack links in linear time", () => {
    const hostile = "<a|b".repeat(50_000);
    const started = performance.now();
    const result = plainSlack(hostile);
    const elapsed = performance.now() - started;
    expect(result).toBe(hostile);
    expect(elapsed).toBeLessThan(1000);
  });
});
