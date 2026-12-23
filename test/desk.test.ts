import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runDesk, type DeskOptions } from "../src/desk.ts";
import { buildNotes, buildTickets } from "../src/desk-notes.ts";
import type { NightView } from "../src/desk-types.ts";
import { compareStrings } from "../src/queue.ts";

const dirs: string[] = [];
const servers: Server[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-desk-run-"));
  dirs.push(dir);
  return dir;
}
function listen(server: Server, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}
function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve) => server.close(() => resolve()));
}

afterEach(async () => {
  for (const server of servers.splice(0)) await closeServer(server);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk: Buffer) => {
      data += chunk.toString("utf8");
    });
    req.on("end", () => resolve(data));
  });
}
function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

interface SlackState {
  token: string;
  refuseToken: boolean;
  attempts: number;
  failNext: number[];
  posts: { channel: string; text: string }[];
}
function slackServer(state: SlackState): Server {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const auth = req.headers.authorization ?? "";
    if (url.pathname === "/chat.postMessage") state.attempts += 1;
    if (state.refuseToken || auth !== `Bearer ${state.token}`) {
      sendJson(res, 200, { ok: false, error: "invalid_auth" });
      return;
    }
    if (url.pathname === "/chat.postMessage") {
      const fail = state.failNext.shift();
      if (fail === 429) {
        sendJson(res, 429, { ok: false, error: "ratelimited" }, { "retry-after": "1" });
        return;
      }
      if (fail !== undefined) {
        sendJson(res, fail, { ok: false, error: "http_error" });
        return;
      }
      const body = JSON.parse(await readBody(req)) as { channel: string; text: string };
      state.posts.push(body);
      sendJson(res, 200, { ok: true, channel: body.channel, ts: `${state.posts.length}.000` });
      return;
    }
    if (url.pathname === "/conversations.history") {
      const messages = state.posts.map((post, index) => ({ ts: `${index + 1}.000`, text: post.text }));
      sendJson(res, 200, { ok: true, messages });
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

interface JiraState {
  token: string;
  email: string;
  creates: { fields: Record<string, unknown> }[];
  issues: { key: string; fields: Record<string, unknown> }[];
}
function jiraServer(state: JiraState): Server {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const expected = `Basic ${Buffer.from(`${state.email}:${state.token}`).toString("base64")}`;
    if (req.headers.authorization !== expected) {
      sendJson(res, 401, { errorMessages: ["unauthorized"], errors: {} });
      return;
    }
    if (url.pathname === "/rest/api/3/search/jql") {
      const body = JSON.parse(await readBody(req)) as { jql: string };
      const label = /labels = "([^"]+)"/.exec(body.jql)?.[1];
      const issues = state.issues
        .filter((issue) => {
          const labels = issue.fields.labels;
          return label === undefined || (Array.isArray(labels) && labels.includes(label));
        })
        .map((issue) => ({
          key: issue.key,
          fields: { summary: issue.fields.summary, status: { name: "To Do" }, issuetype: { name: "Bug" } }
        }));
      sendJson(res, 200, { issues });
      return;
    }
    if (url.pathname === "/rest/api/3/issue") {
      const body = JSON.parse(await readBody(req)) as { fields: Record<string, unknown> };
      state.creates.push(body);
      const key = `NIGHT-${state.creates.length}`;
      state.issues.push({ key, fields: body.fields });
      sendJson(res, 201, { key, id: String(state.creates.length) });
      return;
    }
    res.writeHead(404);
    res.end();
  });
}
function writeNight(root: string, finished: boolean): string {
  const nightDir = join(root, "runs", "night-1");
  mkdirSync(nightDir, { recursive: true });
  const events: Record<string, unknown>[] = [
    { ts: "2026-01-01T22:00:00.000Z", runId: "night-1", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } },
    { ts: "2026-01-01T22:01:00.000Z", runId: "night-1", itemId: "item-1", attempt: 1, agent: "dispatcher", kind: "handoff", to: "investigator", data: { rule: "javascript:S2259", file: "src/a.js", messages: [{ line: 10, message: "first" }] } },
    { ts: "2026-01-01T22:05:00.000Z", runId: "night-1", itemId: "item-1", attempt: 1, agent: "gatekeeper", kind: "item.merged", data: { prNumber: 1, prUrl: "https://github.com/rajj28/express/pull/1", issueKeys: ["AX1"], messages: [{ line: 10, message: "first" }] } },
    { ts: "2026-01-01T22:06:00.000Z", runId: "night-1", itemId: "item-2", attempt: 1, agent: "dispatcher", kind: "handoff", to: "investigator", data: { rule: "javascript:S3923", file: "src/b.js", messages: [{ line: 20, message: "second" }] } },
    { ts: "2026-01-01T22:10:00.000Z", runId: "night-1", itemId: "item-2", attempt: 3, agent: "gatekeeper", kind: "item.needs-you", data: { reason: "still failing", messages: [{ line: 20, message: "second" }] } }
  ];
  if (finished) {
    events.push({ ts: "2026-01-01T22:15:00.000Z", runId: "night-1", agent: "dispatcher", kind: "crew.stopped", data: { reason: "all done" } });
  }
  writeFileSync(join(nightDir, "ledger.jsonl"), `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
  return nightDir;
}

interface Fixture {
  root: string;
  nightDir: string;
  integrationsPath: string;
  slackState: SlackState;
  jiraState: JiraState;
  slackSrv: Server;
  jiraSrv: Server;
  slackToken: string;
  jiraToken: string;
}
async function setup(options: {
  finished?: boolean;
  slackFailNext?: number[];
  refuseSlackToken?: boolean;
  slackPort?: number;
  listenSlack?: boolean;
} = {}): Promise<Fixture> {
  const root = tempDir();
  const nightDir = writeNight(root, options.finished !== false);
  const slackToken = "xoxb-test-token-12345";
  const jiraToken = "jira-secret-token-123";
  const slackState: SlackState = {
    token: slackToken,
    refuseToken: options.refuseSlackToken === true,
    attempts: 0,
    failNext: [...(options.slackFailNext ?? [])],
    posts: []
  };
  const jiraState: JiraState = { token: jiraToken, email: "bot@example.com", creates: [], issues: [] };
  const slackSrv = slackServer(slackState);
  const jiraSrv = jiraServer(jiraState);
  servers.push(slackSrv, jiraSrv);
  const slackPort = options.slackPort ?? (await listen(slackSrv));
  if (options.slackPort !== undefined && options.listenSlack !== false) await listen(slackSrv, slackPort);
  const jiraPort = await listen(jiraSrv);
  const slackKey = join(root, "slack.txt");
  writeFileSync(slackKey, `token=${slackToken}\nchannel=C0123456789\n`);
  const jiraKey = join(root, "jira.txt");
  writeFileSync(jiraKey, `site=http://127.0.0.1:${jiraPort}\nemail=bot@example.com\ntoken=${jiraToken}\nproject=NIGHT\n`);
  const integrationsPath = join(root, "integrations.json");
  writeFileSync(
    integrationsPath,
    JSON.stringify({
      slack: { keyFile: slackKey, baseUrl: `http://127.0.0.1:${slackPort}` },
      jira: { keyFile: jiraKey, issueType: "Bug" }
    })
  );
  return { root, nightDir, integrationsPath, slackState, jiraState, slackSrv, jiraSrv, slackToken, jiraToken };
}
function clock(start = "2026-01-01T22:20:00.000Z"): {
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  advance: (ms: number) => void;
  get: () => number;
} {
  let current = Date.parse(start);
  return {
    now: () => new Date(current),
    sleep: async (ms: number) => {
      current += ms;
    },
    advance: (ms: number) => {
      current += ms;
    },
    get: () => current
  };
}
function deskOptions(f: Fixture, c: ReturnType<typeof clock>, logs: string[], extra: Partial<DeskOptions> = {}): DeskOptions {
  return {
    cwd: f.root,
    target: f.nightDir,
    integrationsPath: f.integrationsPath,
    pollMs: 1000,
    now: c.now,
    sleep: c.sleep,
    log: (line: string) => logs.push(line),
    ...extra
  };
}
function walk(dir: string, base = dir, result: Record<string, string> = {}): Record<string, string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, base, result);
    else result[relative(base, full)] = readFileSync(full, "utf8");
  }
  return result;
}
async function freePort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  await closeServer(server);
  return port;
}

describe("runDesk", () => {
  it("posts start, merged, needs-you and finished notes once and opens one Jira ticket with the configured issue type", async () => {
    const f = await setup();
    const c = clock();
    const logs: string[] = [];
    const before = walk(f.root);
    const options = deskOptions(f, c, logs, { once: true });
    expect(await runDesk(options)).toBe(0);
    expect(f.slackState.posts).toHaveLength(4);
    const texts = f.slackState.posts.map((post) => post.text);
    expect(texts[0]).toContain("Night shift started");
    expect(texts[1]).toContain("Merged");
    expect(texts[2]).toContain("Needs you");
    expect(texts[3]).toContain("Night shift finished");
    expect(f.jiraState.creates).toHaveLength(1);
    const fields = f.jiraState.creates[0]?.fields as { issuetype?: { name?: string }; labels?: string[] };
    expect(fields.issuetype?.name).toBe("Bug");
    expect(fields.labels).toContain("night-shift");
    expect(await runDesk(options)).toBe(0);
    expect(f.slackState.posts).toHaveLength(4);
    expect(f.jiraState.creates).toHaveLength(1);
    const after = walk(f.root);
    const changed = Object.keys(after).filter((path) => before[path] !== after[path]);
    expect(changed.length).toBeGreaterThan(0);
    const deskPrefix = relative(f.root, join(f.nightDir, "desk"));
    for (const path of changed) expect(path.startsWith(deskPrefix)).toBe(true);
    expect(readdirSync(join(f.nightDir, "desk")).sort(compareStrings)).toEqual(["outbox.jsonl"]);
  });

  it("shows one line with the triage counts in the finished note", async () => {
    const f = await setup();
    const ledgerPath = join(f.nightDir, "ledger.jsonl");
    const existing = readFileSync(ledgerPath, "utf8");
    const triageEvents = [
      {
        ts: "2026-01-01T22:11:00.000Z",
        runId: "night-1",
        agent: "triage",
        kind: "triage.started",
        data: {
          repo: "josdejong/mathjs",
          reports: [
            { number: 1, title: "one" },
            { number: 2, title: "two" }
          ],
          picked: []
        }
      },
      {
        ts: "2026-01-01T22:12:00.000Z",
        runId: "night-1",
        agent: "triage",
        kind: "triage.batch",
        data: {
          repo: "josdejong/mathjs",
          numbers: [1, 2],
          reports: [
            { number: 1, title: "one" },
            { number: 2, title: "two" }
          ],
          answers: [
            { number: 1, kind: "ready", file: "src/a.js", severity: "wrong result", why: "Wrong." },
            { number: 2, kind: "not-a-bug", severity: "other", why: "Expected." }
          ],
          modelCalls: 1,
          toolCalls: 0,
          durationMs: 1
        }
      },
      {
        ts: "2026-01-01T22:13:00.000Z",
        runId: "night-1",
        agent: "triage",
        kind: "triage.finished",
        data: { repo: "josdejong/mathjs", total: 2, stopped: false }
      }
    ];
    writeFileSync(ledgerPath, `${existing}${triageEvents.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    const c = clock();
    const logs: string[] = [];
    expect(await runDesk(deskOptions(f, c, logs, { once: true }))).toBe(0);
    const end = f.slackState.posts.find((post) => post.text.includes("Night shift finished"));
    expect(end?.text).toContain(
      "Bug reports sorted: ready 1, duplicate 0, needs-info 0, not-a-bug 1, not sorted 0"
    );
  });

  it("retries Slack 429 with Retry-After and 500 later without ending", async () => {
    const f = await setup({ slackFailNext: [429, 500] });
    const c = clock();
    const logs: string[] = [];
    expect(await runDesk(deskOptions(f, c, logs))).toBe(0);
    expect(f.slackState.attempts).toBe(6);
    expect(f.slackState.posts).toHaveLength(4);
    const output = logs.join("\n");
    expect(output).toContain("Slack is rate limiting the bot");
    expect(output).toContain("Slack request failed (http_error)");
    expect(c.get()).toBeGreaterThan(Date.parse("2026-01-01T22:20:00.000Z") + 10_000);
  });

  it("retries a closed port later and does not end", async () => {
    const port = await freePort();
    const f = await setup({ slackPort: port, listenSlack: false });
    const c = clock();
    const logs: string[] = [];
    let started = false;
    const sleep = async (ms: number): Promise<void> => {
      c.advance(ms);
      if (!started) {
        started = true;
        await listen(f.slackSrv, port);
      }
    };
    expect(await runDesk(deskOptions(f, c, logs, { sleep }))).toBe(0);
    expect(f.slackState.posts).toHaveLength(4);
    expect(logs.join("\n")).toContain("Slack request failed (network_error)");
  });

  it("a refused token gives one plain line and no token appears in output", async () => {
    const f = await setup({ refuseSlackToken: true });
    const c = clock();
    const logs: string[] = [];
    let sleeps = 0;
    const sleep = async (ms: number): Promise<void> => {
      c.advance(ms);
      sleeps += 1;
      if (sleeps >= 12) throw new Error("stop-test");
    };
    await expect(runDesk(deskOptions(f, c, logs, { sleep }))).rejects.toThrow("stop-test");
    expect(f.slackState.attempts).toBeGreaterThanOrEqual(2);
    expect(logs.filter((line) => line.includes("Slack rejected the bot token"))).toHaveLength(1);
    const output = logs.join("\n");
    expect(output).not.toContain(f.slackToken);
    expect(output).not.toContain(f.jiraToken);
  });

  it("--dry-run sends nothing and writes nothing", async () => {
    const f = await setup();
    const c = clock();
    const logs: string[] = [];
    expect(await runDesk(deskOptions(f, c, logs, { dryRun: true, once: true }))).toBe(0);
    expect(f.slackState.attempts).toBe(0);
    expect(f.slackState.posts).toHaveLength(0);
    expect(f.jiraState.creates).toHaveLength(0);
    expect(existsSync(join(f.nightDir, "desk"))).toBe(false);
    expect(logs.join("\n")).toContain("Jira:");
    expect(logs.join("\n")).toContain("Night shift started");
  });

  it("tells Slack and Jira that SonarQube looks wrong without saying the crew failed", () => {
    const view: NightView = {
      id: "night-1",
      dir: "/tmp/night-1",
      kind: "run",
      startedAt: "2026-01-01T22:00:00.000Z",
      plannedEnd: null,
      plannedRepos: ["express"],
      finishedAt: "2026-01-01T23:00:00.000Z",
      finishReason: "done",
      lastEventAt: "2026-01-01T23:00:00.000Z",
      repos: [
        {
          runId: "night-1",
          name: "express",
          owner: "rajj28",
          startedAt: "2026-01-01T22:00:00.000Z",
          error: null,
          sonarBefore: null,
          sonarAfter: null,
          closedByMerges: null,
          sonarHost: null,
          sonarProject: null,
          coderModel: null,
          held: []
        }
      ],
      jobs: [
        {
          key: "night-1/item-1",
          runId: "night-1",
          itemId: "item-1",
          repo: "express",
          rule: "javascript:S8786",
          reportLabel: null,
          file: "src/a.js",
          line: 12,
          says: "slow regex",
          findings: 1,
          issueKey: "k1",
          status: "needs-you",
          startedAt: "2026-01-01T22:00:00.000Z",
          endedAt: "2026-01-01T22:10:00.000Z",
          attempts: 1,
          pr: null,
          proof: "none",
          falseAlarm: true,
          reason: "SonarQube looks wrong here: the old code is already fast",
          failedStep: "test",
          steps: []
        }
      ],
      restarts: [],
      credits: { alerts: [], outages: [] },
      switches: [],
      triage: null,
      repeatedSteps: 0,
      unreadableLines: 0
    };
    const notes = buildNotes(view);
    const needs = notes.find((note) => note.kind === "needs-you");
    expect(needs?.text).toContain(
      "SonarQube looks wrong here. If you agree, mark it as a false positive."
    );
    expect(needs?.text).not.toMatch(/failed|Stopped at/i);
    const tickets = buildTickets(view);
    expect(tickets[0]?.description).toContain(
      "SonarQube looks wrong here. If you agree, mark it as a false positive."
    );
    expect(tickets[0]?.description).not.toMatch(/failed|Stopped at/i);
  });

  it("--once ends after one pass on an unfinished night", async () => {
    const f = await setup({ finished: false });
    const c = clock();
    const logs: string[] = [];
    const sleepMs: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      sleepMs.push(ms);
    };
    expect(await runDesk(deskOptions(f, c, logs, { once: true, sleep }))).toBe(0);
    expect(sleepMs.includes(1000)).toBe(false);
    expect(f.slackState.posts).toHaveLength(3);
    expect(f.slackState.posts.some((post) => post.text.includes("Night shift finished"))).toBe(false);
  });

  it("posts one low-credit warning and one credit outage start and recovery note", async () => {
    const f = await setup();
    const events = [
      { ts: "2026-01-01T22:00:00.000Z", runId: "night-1", agent: "dispatcher", kind: "crew.started", data: { repo: "express" } },
      { ts: "2026-01-01T22:01:00.000Z", runId: "night-1", agent: "dispatcher", kind: "credits.low", data: { estimate: 4.5, missingCosts: 1, currency: "INR" } },
      { ts: "2026-01-01T22:02:00.000Z", runId: "night-1", itemId: "item-1", attempt: 1, step: "code", agent: "coder", kind: "service.waiting", data: { service: "credits", waitMs: 300000 } },
      { ts: "2026-01-01T22:07:00.000Z", runId: "night-1", itemId: "item-1", attempt: 1, step: "code", agent: "coder", kind: "service.recovered", data: { service: "credits", waits: 1, waitedMs: 300000 } },
      { ts: "2026-01-01T22:08:00.000Z", runId: "night-1", agent: "dispatcher", kind: "crew.stopped", data: { reason: "all done" } }
    ];
    writeFileSync(join(f.nightDir, "ledger.jsonl"), `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
    const c = clock();
    const logs: string[] = [];
    expect(await runDesk(deskOptions(f, c, logs, { once: true }))).toBe(0);
    const texts = f.slackState.posts.map((post) => post.text);
    expect(texts.some((text) => text.includes("About ₹4.50 of model credits left (estimate). The crew keeps working. Please top up."))).toBe(true);
    expect(texts.some((text) => text.includes("Some steps have no recorded cost"))).toBe(true);
    expect(texts.some((text) => text.includes("Model credits ran out. The crew is waiting and carries on by itself after a top-up."))).toBe(true);
    expect(texts.some((text) => text.includes("Model credits are back. The crew waited 5 min and is carrying on."))).toBe(true);
  });
});
