import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.ts";
import { buildNotes, buildTickets, type TicketRef } from "./desk-notes.ts";
import { memoryOutbox, openOutbox, type Outbox } from "./desk-outbox.ts";
import { buildView, findNightDir, readHeadline, readNight } from "./desk-read.ts";
import { resolveIntegrations } from "./desk-settings.ts";
import { createJiraSender, describeJiraError, type JiraSender } from "./desk-jira.ts";
import { createSlackSender, describeSlackError, type SlackSender } from "./desk-slack.ts";
import { plainSlack, refMark } from "./desk-text.ts";
import type { NightView } from "./desk-types.ts";
import { loadJiraKeys, loadSlackKeys, type Integrations } from "./integrations.ts";
import { acquireStateLock, type StateLock } from "./lock.ts";
import { loadShiftConfig } from "./shift.ts";

export interface DeskOptions {
  target?: string;
  configPath?: string;
  shiftConfigPath?: string;
  integrationsPath?: string;
  keysDir?: string;
  dryRun?: boolean;
  once?: boolean;
  pollMs?: number;
  cwd?: string;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

interface ServiceState {
  failures: number;
  nextAt: number;
}

interface LocatedNight {
  dir: string | null;
  configPath: string | null;
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_CONFIG = "night-shift.config.json";
const DEFAULT_SHIFT = "shift.json";
const MIN_POST_GAP_MS = 1100;
const BACKOFF_BASE_MS = 10_000;
const BACKOFF_MAX_MS = 300_000;
const GIVE_UP_AFTER_END_MS = 10 * 60 * 1000;

function runsDirFromConfig(configPath: string, cwd: string): string | null {
  try {
    const config = loadConfig(resolve(cwd, configPath));
    return resolve(cwd, config.paths.runsDir);
  } catch {
    return null;
  }
}

function locateNight(options: DeskOptions, cwd: string): LocatedNight {
  if (options.target !== undefined && options.target.trim() !== "") {
    const configPath = options.configPath === undefined ? null : resolve(cwd, options.configPath);
    const runsDir =
      (configPath === null ? null : runsDirFromConfig(configPath, cwd)) ?? resolve(cwd, "runs");
    return { dir: findNightDir(options.target, { cwd, runsDir }), configPath };
  }
  if (options.configPath !== undefined) {
    const configPath = resolve(cwd, options.configPath);
    const runsDir = runsDirFromConfig(configPath, cwd);
    if (runsDir === null) return { dir: null, configPath };
    return { dir: findNightDir(undefined, { cwd, runsDir }), configPath };
  }
  const shiftPath = resolve(cwd, options.shiftConfigPath ?? DEFAULT_SHIFT);
  if (existsSync(shiftPath)) {
    try {
      const loaded = loadShiftConfig(shiftPath);
      const first = loaded.targets[0];
      if (first !== undefined) {
        const runsDir = resolve(cwd, first.config.paths.runsDir);
        const dir = findNightDir(undefined, { cwd, runsDir });
        if (dir !== null) return { dir, configPath: resolve(cwd, first.configPath) };
      }
    } catch {
      // Fall through to the default config.
    }
  }
  const defaultPath = resolve(cwd, DEFAULT_CONFIG);
  const runsDir = runsDirFromConfig(defaultPath, cwd);
  if (runsDir === null) return { dir: null, configPath: null };
  return { dir: findNightDir(undefined, { cwd, runsDir }), configPath: defaultPath };
}

function outboxEmpty(nightDir: string): boolean {
  const path = join(nightDir, "desk", "outbox.jsonl");
  if (!existsSync(path)) return true;
  try {
    return readFileSync(path, "utf8").trim() === "";
  } catch {
    return false;
  }
}

function backoffMs(failures: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1), BACKOFF_MAX_MS);
}

interface Senders {
  slack: SlackSender | null;
  jira: JiraSender | null;
  integrations: Integrations | null;
  problems: string[];
}

function buildSenders(options: DeskOptions, cwd: string, env: Record<string, string | undefined>): Senders {
  const integrations = resolveIntegrations({
    ...(options.integrationsPath !== undefined ? { integrationsPath: options.integrationsPath } : {}),
    ...(options.keysDir !== undefined ? { keysDir: options.keysDir } : {}),
    cwd,
    env
  });
  const problems: string[] = [];
  let slack: SlackSender | null = null;
  let jira: JiraSender | null = null;
  if (integrations !== null) {
    problems.push(...integrations.problems);
    if (integrations.slack !== undefined) {
      const loaded = loadSlackKeys(integrations.slack, REPO_ROOT);
      if (loaded.ok) slack = createSlackSender(integrations.slack, loaded.keys);
      else problems.push(loaded.problem);
    }
    if (integrations.jira !== undefined) {
      const loaded = loadJiraKeys(integrations.jira, REPO_ROOT);
      if (loaded.ok) jira = createJiraSender(integrations.jira, loaded.keys);
      else problems.push(loaded.problem);
    }
  }
  return { slack, jira, integrations, problems };
}

/** Follow a night and tell Slack and Jira what happened. */
export async function runDesk(options: DeskOptions = {}): Promise<number> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const log = options.log ?? ((line: string) => console.log(line));
  const dryRun = options.dryRun === true;
  const once = options.once === true;
  const pollMs = options.pollMs ?? 5000;

  const printed = new Set<string>();
  const sayOnce = (key: string, message: string): void => {
    if (printed.has(key)) return;
    printed.add(key);
    log(message);
  };

  const senders = buildSenders(options, cwd, env);
  for (const problem of senders.problems) sayOnce(`problem:${problem}`, problem);
  if (!dryRun && senders.slack === null && senders.jira === null) {
    log("No Slack or Jira service is set up. Add key files with --keys <folder> (slack.txt, jira.txt) or an integrations file.");
    return 1;
  }

  const slackState: ServiceState = { failures: 0, nextAt: 0 };
  const jiraState: ServiceState = { failures: 0, nextAt: 0 };
  const refusedBySlack = new Set<string>();
  const leftUnknown = new Set<string>();
  const seenDirs = new Set<string>();
  const ignoredDirs = new Set<string>();
  let lastPostAt = 0;
  let waitingSaid = false;

  let currentDir: string | null = null;
  let outbox: Outbox | null = null;
  let lock: StateLock | null = null;

  const switchNight = (dir: string): void => {
    if (dir === currentDir) return;
    if (lock !== null) {
      lock.release();
      lock = null;
    }
    currentDir = dir;
    if (dryRun) {
      outbox = memoryOutbox(now);
      return;
    }
    const deskDir = join(dir, "desk");
    lock = acquireStateLock(deskDir, now);
    outbox = openOutbox(join(deskDir, "outbox.jsonl"), now);
  };

  const dryPass = (view: NightView): void => {
    if (outbox === null) return;
    for (const ticket of buildTickets(view)) {
      if (outbox.delivered(ticket.id) !== undefined) continue;
      log(`Jira: ${ticket.summary}`);
      outbox.markSending("jira", ticket.id, { label: ticket.label, summary: ticket.summary });
      outbox.markDelivered(ticket.id, { key: "dry-run", url: "" }, false);
    }
    const tickets: Record<string, TicketRef> = {};
    for (const ticket of buildTickets(view)) {
      const delivered = outbox.delivered(ticket.id);
      if (delivered !== undefined && typeof delivered.remote.key === "string" && typeof delivered.remote.url === "string") {
        tickets[ticket.jobKey] = { key: delivered.remote.key, url: delivered.remote.url };
      }
    }
    const headline = view.finishedAt !== null ? readHeadline(view.dir, view.finishedAt) : null;
    const notes = buildNotes(view, {
      ...(senders.integrations?.timeZone !== undefined ? { timeZone: senders.integrations.timeZone } : {}),
      ...(senders.integrations?.reportUrl !== undefined ? { reportUrl: senders.integrations.reportUrl } : {}),
      headline,
      tickets
    });
    for (const note of notes) {
      if (outbox.delivered(note.id) !== undefined) continue;
      log(plainSlack(note.text));
      outbox.markSending("slack", note.id, { text: note.text });
      outbox.markDelivered(note.id, { channel: "dry-run", ts: "" }, false);
    }
  };

  const livePass = async (view: NightView): Promise<{ failed: boolean; pending: boolean }> => {
    if (outbox === null) return { failed: false, pending: false };
    let failed = false;
    let pending = false;
    const nowMs = now().getTime();

    if (senders.jira !== null) {
      if (nowMs < jiraState.nextAt) {
        pending = true;
      } else {
        for (const ticket of buildTickets(view)) {
          if (outbox.delivered(ticket.id) !== undefined) continue;
          try {
            const existing = await senders.jira.findOpen(ticket.label);
            if (existing !== null) {
              if (outbox.attempt(ticket.id) === undefined) {
                outbox.markSending("jira", ticket.id, { label: ticket.label, summary: ticket.summary });
              }
              outbox.markDelivered(ticket.id, { key: existing.key, url: existing.url }, true);
            } else {
              outbox.markSending("jira", ticket.id, { label: ticket.label, summary: ticket.summary });
              const created = await senders.jira.create(ticket);
              outbox.markDelivered(ticket.id, { key: created.key, url: created.url }, false);
            }
            jiraState.failures = 0;
            jiraState.nextAt = 0;
          } catch (error) {
            const message = describeJiraError(error);
            sayOnce(`jira:${message}`, message);
            jiraState.failures += 1;
            jiraState.nextAt = now().getTime() + backoffMs(jiraState.failures);
            failed = true;
            pending = true;
            break;
          }
        }
      }
    }

    if (senders.slack !== null) {
      if (now().getTime() < slackState.nextAt) {
        pending = true;
      } else {
        const tickets: Record<string, TicketRef> = {};
        for (const ticket of buildTickets(view)) {
          const delivered = outbox.delivered(ticket.id);
          if (delivered !== undefined && typeof delivered.remote.key === "string" && typeof delivered.remote.url === "string") {
            tickets[ticket.jobKey] = { key: delivered.remote.key, url: delivered.remote.url };
          }
        }
        const headline = view.finishedAt !== null ? readHeadline(view.dir, view.finishedAt) : null;
        const notes = buildNotes(view, {
          ...(senders.integrations?.timeZone !== undefined ? { timeZone: senders.integrations.timeZone } : {}),
          ...(senders.integrations?.reportUrl !== undefined ? { reportUrl: senders.integrations.reportUrl } : {}),
          headline,
          tickets
        });
        for (const note of notes) {
          if (outbox.delivered(note.id) !== undefined) continue;
          if (outbox.attempt(note.id) !== undefined) {
            const found = await senders.slack.findRef(refMark(note.id));
            if (found === "found") {
              outbox.markDelivered(note.id, { found: true }, true);
              slackState.failures = 0;
              slackState.nextAt = 0;
              continue;
            }
            if (found === "unknown" && !refusedBySlack.has(note.id)) {
              sayOnce(`unknown:${note.id}`, `Could not check whether ${note.id} was already posted; leaving it.`);
              pending = true;
              continue;
            }
          }
          const gap = lastPostAt + MIN_POST_GAP_MS - now().getTime();
          if (lastPostAt > 0 && gap > 0) await sleep(gap);
          try {
            outbox.markSending("slack", note.id, { text: note.text });
            const sent = await senders.slack.post(note.text);
            outbox.markDelivered(note.id, { channel: sent.channel, ts: sent.ts }, false);
            refusedBySlack.delete(note.id);
            lastPostAt = now().getTime();
            slackState.failures = 0;
            slackState.nextAt = 0;
          } catch (error) {
            refusedBySlack.add(note.id);
            const message = describeSlackError(error);
            sayOnce(`slack:${message}`, message);
            slackState.failures += 1;
            slackState.nextAt = now().getTime() + backoffMs(slackState.failures);
            failed = true;
            pending = true;
            break;
          }
        }
      }
    }
    return { failed, pending };
  };

  try {
    for (;;) {
      const located = locateNight(options, cwd);
      let view: NightView | null = null;
      if (located.dir !== null) {
        try {
          const raw = readNight(
            located.dir,
            located.configPath === null ? undefined : { configPath: located.configPath }
          );
          view = raw === null ? null : buildView(raw);
        } catch {
          view = null;
        }
      }
      if (located.dir === null || view === null) {
        if (!waitingSaid) {
          waitingSaid = true;
          log("Waiting for a night to start.");
        }
        if (once) return 0;
        await sleep(pollMs);
        continue;
      }
      if (ignoredDirs.has(view.id)) {
        if (once) return 0;
        await sleep(pollMs);
        continue;
      }
      if (!seenDirs.has(view.id)) {
        seenDirs.add(view.id);
        if (
          view.finishedAt !== null &&
          (options.target === undefined || options.target.trim() === "") &&
          !dryRun &&
          outboxEmpty(located.dir)
        ) {
          ignoredDirs.add(view.id);
          log(`The last night (${view.id}) is already over. Waiting for the next one.`);
          if (once) return 0;
          await sleep(pollMs);
          continue;
        }
      }
      switchNight(located.dir);
      let failed = false;
      let pending = false;
      try {
        if (dryRun) {
          dryPass(view);
        } else {
          const result = await livePass(view);
          failed = result.failed;
          pending = result.pending;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        sayOnce(`pass:${message}`, `Desk pass failed: ${message}`);
        failed = true;
        pending = true;
      }
      if (dryRun) {
        if (view.finishedAt !== null || once) return 0;
        await sleep(pollMs);
        continue;
      }
      if (once) return failed ? 1 : 0;
      if (view.finishedAt !== null) {
        if (!pending && !failed) return 0;
        const endMs = Date.parse(view.finishedAt);
        if (Number.isFinite(endMs) && now().getTime() - endMs >= GIVE_UP_AFTER_END_MS) return 1;
      }
      await sleep(pollMs);
    }
  } finally {
    (lock as StateLock | null)?.release();
  }
}
