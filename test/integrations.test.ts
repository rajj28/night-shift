import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadFutureAgiKeys,
  loadJiraKeys,
  loadSlackKeys,
  parseIntegrations,
  parseKeyFile
} from "../src/integrations.ts";

const dirs: string[] = [];
const savedHome = process.env.HOME;

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-integrations-"));
  dirs.push(dir);
  return dir;
}

function writeKey(dir: string, name: string, content: string | Buffer): string {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
});

describe("parseIntegrations", () => {
  it("returns null for undefined and null", () => {
    expect(parseIntegrations(undefined)).toBeNull();
    expect(parseIntegrations(null)).toBeNull();
  });

  it("reports a problem when the block is not an object", () => {
    expect(parseIntegrations("nope")).toEqual({ problems: ["integrations must be an object"] });
    expect(parseIntegrations([])).toEqual({ problems: ["integrations must be an object"] });
  });

  it("parses a full valid block", () => {
    const result = parseIntegrations({
      slack: { keyFile: "/keys/slack.txt" },
      jira: { keyFile: "/keys/jira.txt", issueType: "Bug", projectName: "Night" },
      futureAgi: { keyFile: "/keys/futureagi.txt" },
      reportUrl: "https://example.com/{night}/MORNING.md",
      timeZone: "Asia/Kolkata"
    });
    expect(result).toEqual({
      slack: { keyFile: "/keys/slack.txt" },
      jira: { keyFile: "/keys/jira.txt", issueType: "Bug", projectName: "Night" },
      futureAgi: { keyFile: "/keys/futureagi.txt" },
      reportUrl: "https://example.com/{night}/MORNING.md",
      timeZone: "Asia/Kolkata",
      problems: []
    });
  });

  it("leaves out a service with a missing or empty keyFile and keeps the others", () => {
    const result = parseIntegrations({
      slack: { keyFile: "" },
      jira: { keyFile: "/keys/jira.txt" },
      futureAgi: { keyFile: "/keys/futureagi.txt" }
    });
    expect(result?.slack).toBeUndefined();
    expect(result?.jira).toEqual({ keyFile: "/keys/jira.txt" });
    expect(result?.futureAgi).toEqual({ keyFile: "/keys/futureagi.txt" });
    expect(result?.problems).toEqual(["integrations.slack.keyFile must be a non-empty string"]);
  });

  it("reports a service that is not an object", () => {
    const result = parseIntegrations({ slack: "xoxb-SECRET-VALUE" });
    expect(result?.slack).toBeUndefined();
    expect(result?.problems).toEqual(["integrations.slack must be an object"]);
    expect(result?.problems.join(" ")).not.toContain("SECRET");
  });

  it("names an unknown setting without leaking its value", () => {
    const result = parseIntegrations({
      slack: { keyFile: "/keys/slack.txt", tokn: "xoxb-SECRET-VALUE" }
    });
    expect(result?.slack).toBeUndefined();
    expect(result?.problems).toEqual(['integrations.slack has an unknown setting "tokn"']);
    expect(result?.problems.join(" ")).not.toContain("SECRET");
  });

  it("names an unknown top-level setting without leaking its value", () => {
    const result = parseIntegrations({ mystery: "xoxb-SECRET-VALUE" });
    expect(result?.problems).toEqual(['integrations has an unknown setting "mystery"']);
    expect(result?.problems.join(" ")).not.toContain("SECRET");
  });

  it("accepts loopback http baseUrl for slack and rejects anything else", () => {
    for (const baseUrl of ["http://127.0.0.1:8080", "http://localhost:3000", "http://[::1]:8080"]) {
      const result = parseIntegrations({ slack: { keyFile: "/k", baseUrl } });
      expect(result?.slack?.baseUrl).toBe(baseUrl);
      expect(result?.problems).toEqual([]);
    }
    for (const baseUrl of ["https://hooks.slack.com", "http://example.com", "not a url"]) {
      const result = parseIntegrations({ slack: { keyFile: "/k", baseUrl } });
      expect(result?.slack).toBeUndefined();
      expect(result?.problems.length).toBe(1);
    }
  });

  it("accepts https or loopback http baseUrl for futureAgi", () => {
    for (const baseUrl of ["https://api.example.com", "http://127.0.0.1:8080", "http://localhost:3000"]) {
      const result = parseIntegrations({ futureAgi: { keyFile: "/k", baseUrl } });
      expect(result?.futureAgi?.baseUrl).toBe(baseUrl);
      expect(result?.problems).toEqual([]);
    }
    const bad = parseIntegrations({ futureAgi: { keyFile: "/k", baseUrl: "http://example.com" } });
    expect(bad?.futureAgi).toBeUndefined();
    expect(bad?.problems.length).toBe(1);
  });

  it("does not allow baseUrl for jira", () => {
    const result = parseIntegrations({
      jira: { keyFile: "/k", baseUrl: "https://night.atlassian.net" }
    });
    expect(result?.jira).toBeUndefined();
    expect(result?.problems).toEqual(["integrations.jira.baseUrl is not allowed"]);
  });

  it("drops a bad reportUrl and keeps the rest", () => {
    const result = parseIntegrations({
      slack: { keyFile: "/k" },
      reportUrl: "http://example.com/{night}/MORNING.md"
    });
    expect(result?.reportUrl).toBeUndefined();
    expect(result?.slack).toEqual({ keyFile: "/k" });
    expect(result?.problems).toEqual(["integrations.reportUrl must be an https URL"]);
  });

  it("drops a bad timeZone and keeps the rest", () => {
    const result = parseIntegrations({
      slack: { keyFile: "/k" },
      timeZone: "Mars/Olympus"
    });
    expect(result?.timeZone).toBeUndefined();
    expect(result?.slack).toEqual({ keyFile: "/k" });
    expect(result?.problems).toEqual(["integrations.timeZone is not a valid time zone"]);
  });

  it("never puts a pasted token value in a problem", () => {
    const result = parseIntegrations({
      slack: { keyFile: "/k", baseUrl: "xoxb-SECRET-VALUE" },
      jira: { keyFile: "/k", baseUrl: "xoxb-SECRET-VALUE" },
      futureAgi: { keyFile: "/k", baseUrl: "xoxb-SECRET-VALUE" },
      reportUrl: "xoxb-SECRET-VALUE",
      timeZone: "xoxb-SECRET-VALUE",
      extra: "xoxb-SECRET-VALUE"
    });
    expect(result?.problems.length).toBeGreaterThan(0);
    expect(result?.problems.join(" ")).not.toContain("SECRET");
  });
});

describe("parseKeyFile", () => {
  it("handles a BOM, CRLF, comments, spaces and quotes", () => {
    const text = '\uFEFF# comment\r\nTOKEN = "xoxb-abc"\r\nchannel=#general\r\n';
    expect(parseKeyFile(text)).toEqual({ token: "xoxb-abc", channel: "#general" });
  });

  it("lower-cases names and lets a later non-empty value win", () => {
    expect(parseKeyFile("TOKEN=first\ntoken=second")).toEqual({ token: "second" });
    expect(parseKeyFile("token=first\ntoken=")).toEqual({ token: "first" });
    expect(parseKeyFile("token=\ntoken=second")).toEqual({ token: "second" });
  });

  it("splits only on the first equals sign", () => {
    expect(parseKeyFile("token=a=b=c")).toEqual({ token: "a=b=c" });
  });

  it("strips one pair of matching quotes only", () => {
    expect(parseKeyFile('a="x"\nb=\'y\'\nc=""\nd="x\'')).toEqual({
      a: "x",
      b: "y",
      c: "",
      d: '"x\''
    });
  });

  it("ignores blank lines, comments and lines without an equals sign", () => {
    expect(parseKeyFile("\n# comment\nnoequals\n=empty\n")).toEqual({});
  });
});

describe("loadSlackKeys", () => {
  it("loads a bot token and normalises the channel", () => {
    const repo = tempDir();
    const keys = tempDir();
    const path = writeKey(keys, "slack.txt", "token=xoxb-abc\nchannel=#General\n");
    const result = loadSlackKeys({ keyFile: path }, repo);
    expect(result).toEqual({ ok: true, keys: { token: "xoxb-abc", channel: "general" } });
  });

  it("keeps a channel id as it is", () => {
    const repo = tempDir();
    const keys = tempDir();
    const path = writeKey(keys, "slack.txt", "token=xoxb-abc\nchannel=#C01234567\n");
    const result = loadSlackKeys({ keyFile: path }, repo);
    expect(result).toEqual({ ok: true, keys: { token: "xoxb-abc", channel: "C01234567" } });
  });

  it("rejects a token that is not a bot token without leaking it", () => {
    const repo = tempDir();
    const keys = tempDir();
    const path = writeKey(keys, "slack.txt", "token=SECRET-VALUE\nchannel=#general\n");
    const result = loadSlackKeys({ keyFile: path }, repo);
    expect(result).toEqual({
      ok: false,
      problem: `${path}: token= is not a bot token. It should start with xoxb-`
    });
    if (!result.ok) expect(result.problem).not.toContain("SECRET");
  });

  it("names the first missing value", () => {
    const repo = tempDir();
    const keys = tempDir();
    const noToken = writeKey(keys, "a.txt", "channel=#general\n");
    expect(loadSlackKeys({ keyFile: noToken }, repo)).toEqual({
      ok: false,
      problem: `${noToken} has no value for token=`
    });
    const noChannel = writeKey(keys, "b.txt", "token=xoxb-abc\n");
    expect(loadSlackKeys({ keyFile: noChannel }, repo)).toEqual({
      ok: false,
      problem: `${noChannel} has no value for channel=`
    });
  });

  it("requires an absolute path or ~/", () => {
    const repo = tempDir();
    expect(loadSlackKeys({ keyFile: "keys/slack.txt" }, repo)).toEqual({
      ok: false,
      problem: "keyFile must be a full path, or start with ~/"
    });
  });

  it("expands ~/ to the home folder", () => {
    const home = tempDir();
    const repo = tempDir();
    process.env.HOME = home;
    writeKey(home, "slack.txt", "token=xoxb-abc\nchannel=#general\n");
    const result = loadSlackKeys({ keyFile: "~/slack.txt" }, repo);
    expect(result).toEqual({ ok: true, keys: { token: "xoxb-abc", channel: "general" } });
  });

  it("reports a missing file", () => {
    const repo = tempDir();
    const keys = tempDir();
    const path = join(keys, "missing.txt");
    expect(loadSlackKeys({ keyFile: path }, repo)).toEqual({
      ok: false,
      problem: `${path} does not exist`
    });
  });

  it("rejects a key file inside the repo", () => {
    const repo = tempDir();
    const path = writeKey(repo, "slack.txt", "token=xoxb-abc\nchannel=#general\n");
    expect(loadSlackKeys({ keyFile: path }, repo)).toEqual({
      ok: false,
      problem: `${path} is inside the repo. Keep key files outside it`
    });
  });

  it("rejects a symlink outside the repo that points inside it", () => {
    const repo = tempDir();
    const keys = tempDir();
    const inside = writeKey(repo, "slack.txt", "token=xoxb-abc\nchannel=#general\n");
    const link = join(keys, "slack-link.txt");
    symlinkSync(inside, link);
    expect(loadSlackKeys({ keyFile: link }, repo)).toEqual({
      ok: false,
      problem: `${link} is inside the repo. Keep key files outside it`
    });
  });

  it("allows a symlink inside the repo that points outside it", () => {
    const repo = tempDir();
    const keys = tempDir();
    const outside = writeKey(keys, "slack.txt", "token=xoxb-abc\nchannel=#general\n");
    const link = join(repo, "slack-link.txt");
    symlinkSync(outside, link);
    expect(loadSlackKeys({ keyFile: link }, repo)).toEqual({
      ok: true,
      keys: { token: "xoxb-abc", channel: "general" }
    });
  });

  it("rejects a key file larger than 64 KB", () => {
    const repo = tempDir();
    const keys = tempDir();
    const path = writeKey(keys, "big.txt", "a".repeat(64 * 1024 + 1));
    expect(loadSlackKeys({ keyFile: path }, repo)).toEqual({
      ok: false,
      problem: `${path} is too big to be a key file`
    });
  });

  it("decodes a UTF-16 LE key file", () => {
    const repo = tempDir();
    const keys = tempDir();
    const text = "token=xoxb-abc\r\nchannel=#general\r\n";
    const buffer = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
    const path = writeKey(keys, "utf16.txt", buffer);
    expect(loadSlackKeys({ keyFile: path }, repo)).toEqual({
      ok: true,
      keys: { token: "xoxb-abc", channel: "general" }
    });
  });

  it.skipIf(process.getuid?.() === 0)("reports an unreadable key file", () => {
    const repo = tempDir();
    const keys = tempDir();
    const path = writeKey(keys, "locked.txt", "token=xoxb-abc\nchannel=#general\n");
    chmodSync(path, 0o000);
    expect(loadSlackKeys({ keyFile: path }, repo)).toEqual({
      ok: false,
      problem: `${path} can't be read (EACCES)`
    });
  });
});

describe("loadJiraKeys", () => {
  it("loads and normalises Jira keys", () => {
    const repo = tempDir();
    const keys = tempDir();
    const path = writeKey(
      keys,
      "jira.txt",
      "site=night.atlassian.net\nemail=dev@example.com\ntoken=tok\nproject=night\n"
    );
    expect(loadJiraKeys({ keyFile: path }, repo)).toEqual({
      ok: true,
      keys: {
        site: "https://night.atlassian.net",
        email: "dev@example.com",
        token: "tok",
        project: "NIGHT"
      }
    });
  });

  it("keeps only the origin of the site", () => {
    const repo = tempDir();
    const keys = tempDir();
    const path = writeKey(
      keys,
      "jira.txt",
      "site=https://night.atlassian.net/jira/software\nemail=dev@example.com\ntoken=tok\nproject=NIGHT\n"
    );
    const result = loadJiraKeys({ keyFile: path }, repo);
    expect(result.ok && result.keys.site).toBe("https://night.atlassian.net");
  });

  it("accepts loopback http sites", () => {
    const repo = tempDir();
    const keys = tempDir();
    for (const site of ["http://127.0.0.1:8080", "http://localhost:2990"]) {
      const path = writeKey(
        keys,
        `jira-${site.length}.txt`,
        `site=${site}\nemail=dev@example.com\ntoken=tok\nproject=NIGHT\n`
      );
      const result = loadJiraKeys({ keyFile: path }, repo);
      expect(result.ok && result.keys.site).toBe(site);
    }
  });

  it("rejects a non-loopback http site without leaking it", () => {
    const repo = tempDir();
    const keys = tempDir();
    const path = writeKey(
      keys,
      "jira.txt",
      "site=http://SECRET.atlassian.net\nemail=dev@example.com\ntoken=tok\nproject=NIGHT\n"
    );
    const result = loadJiraKeys({ keyFile: path }, repo);
    expect(result).toEqual({
      ok: false,
      problem: `${path}: site= should look like https://NAME.atlassian.net`
    });
    if (!result.ok) expect(result.problem).not.toContain("SECRET");
  });

  it("rejects an email without @ without leaking it", () => {
    const repo = tempDir();
    const keys = tempDir();
    const path = writeKey(
      keys,
      "jira.txt",
      "site=night.atlassian.net\nemail=SECRET\ntoken=tok\nproject=NIGHT\n"
    );
    const result = loadJiraKeys({ keyFile: path }, repo);
    expect(result).toEqual({
      ok: false,
      problem: `${path}: email= should be an email address`
    });
    if (!result.ok) expect(result.problem).not.toContain("SECRET");
  });

  it("rejects a bad project key without leaking it", () => {
    const repo = tempDir();
    const keys = tempDir();
    const path = writeKey(
      keys,
      "jira.txt",
      "site=night.atlassian.net\nemail=dev@example.com\ntoken=tok\nproject=1SECRET\n"
    );
    const result = loadJiraKeys({ keyFile: path }, repo);
    expect(result).toEqual({
      ok: false,
      problem: `${path}: project= should be the short project key, like NIGHT`
    });
    if (!result.ok) expect(result.problem).not.toContain("SECRET");
  });

  it("names the first missing value in order", () => {
    const repo = tempDir();
    const keys = tempDir();
    const path = writeKey(keys, "jira.txt", "token=tok\n");
    expect(loadJiraKeys({ keyFile: path }, repo)).toEqual({
      ok: false,
      problem: `${path} has no value for site=`
    });
    const path2 = writeKey(keys, "jira2.txt", "site=night.atlassian.net\nemail=dev@example.com\nproject=NIGHT\n");
    expect(loadJiraKeys({ keyFile: path2 }, repo)).toEqual({
      ok: false,
      problem: `${path2} has no value for token=`
    });
  });
});

describe("loadFutureAgiKeys", () => {
  it("loads both keys", () => {
    const repo = tempDir();
    const keys = tempDir();
    const path = writeKey(keys, "futureagi.txt", "api_key=ak\nsecret_key=sk\n");
    expect(loadFutureAgiKeys({ keyFile: path }, repo)).toEqual({
      ok: true,
      keys: { apiKey: "ak", secretKey: "sk" }
    });
  });

  it("names the first missing value without leaking the other", () => {
    const repo = tempDir();
    const keys = tempDir();
    const path = writeKey(keys, "futureagi.txt", "api_key=SECRET\n");
    const result = loadFutureAgiKeys({ keyFile: path }, repo);
    expect(result).toEqual({
      ok: false,
      problem: `${path} has no value for secret_key=`
    });
    if (!result.ok) expect(result.problem).not.toContain("SECRET");
  });

  it("reports a missing api_key", () => {
    const repo = tempDir();
    const keys = tempDir();
    const path = writeKey(keys, "futureagi.txt", "secret_key=sk\n");
    expect(loadFutureAgiKeys({ keyFile: path }, repo)).toEqual({
      ok: false,
      problem: `${path} has no value for api_key=`
    });
  });
});
