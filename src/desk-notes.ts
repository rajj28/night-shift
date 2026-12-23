import { formatRupees } from "./credits.ts";
import type { CreditAlertView, CreditOutageView, JobView, NightView, RepoView } from "./desk-types.ts";
import {
  cleanText,
  clock,
  duration,
  findingLabel,
  refMark,
  safeUrl,
  shortRule,
  slackCode,
  slackLink,
  slackText,
  zoneName
} from "./desk-text.ts";

export interface TicketRef {
  key: string;
  url: string;
}

export interface NoteOptions {
  timeZone?: string;
  reportUrl?: string;
  headline?: string | null;
  tickets?: Record<string, TicketRef>;
}

export interface Note {
  id: string;
  kind:
    | "start"
    | "merged"
    | "needs-you"
    | "restart"
    | "end"
    | "credits-low"
    | "credits-out"
    | "credits-back"
    | "model-switch";
  text: string;
  jobKey?: string;
}

export interface Ticket {
  id: string;
  jobKey: string;
  label: string;
  summary: string;
  description: string;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

function timeAt(iso: string, timeZone?: string): string {
  return `${clock(iso, timeZone)} ${zoneName(iso, timeZone)}`.trim();
}

function attemptsText(attempts: number): string {
  return `${attempts} attempt${attempts === 1 ? "" : "s"}`;
}

function lineSuffix(job: JobView): string {
  return job.line !== null ? `:${job.line}` : "";
}

function jobFiles(job: JobView): string[] {
  return job.files !== undefined && job.files.length > 0 ? job.files : [job.file];
}

function filesSlack(job: JobView): string {
  const files = jobFiles(job);
  if (files.length <= 1) return slackCode(job.file, 120);
  return files.map((file) => slackCode(file, 120)).join(", ");
}

function filesPlain(job: JobView): string {
  const files = jobFiles(job);
  return files.length <= 1 ? job.file : files.join(", ");
}

function prLink(job: JobView): string {
  const label = job.pr !== null ? `${job.repo}#${job.pr.number}` : job.repo;
  const url = job.pr !== null ? safeUrl(job.pr.url, ["github.com"]) : null;
  return slackLink(url, label);
}

function withRef(id: string, lines: string[]): string {
  return [...lines, refMark(id)].join("\n");
}

function startNote(view: NightView, options: NoteOptions): Note {
  const id = `${view.id}/start`;
  const lines = [`:crescent_moon: *Night shift started* at ${timeAt(view.startedAt, options.timeZone)}`];
  const repos = view.plannedRepos.length > 0 ? view.plannedRepos : view.repos.map((repo) => repo.name);
  if (repos.length > 0) {
    lines.push(`Repos: ${repos.map((name) => slackText(name, 80)).join(", ")}`);
  }
  if (view.plannedEnd !== null) {
    lines.push(`Planned until ${timeAt(view.plannedEnd, options.timeZone)}`);
  }
  return { id, kind: "start", text: withRef(id, lines) };
}

function ruleText(job: JobView): string {
  return job.reportLabel ?? shortRule(job.rule);
}

function mergedNote(view: NightView, job: JobView, options: NoteOptions): Note {
  const id = `${view.id}/merged/${job.key}`;
  const lines = [
    `:white_check_mark: *Merged* ${prLink(job)}: ${ruleText(job)} in ${filesSlack(job)}${lineSuffix(job)}`
  ];
  if (job.says !== null && job.says !== "") lines.push(`Says: ${slackText(job.says, 200)}`);
  if (job.proof === "proven") lines.push("Proof: a test failed on the old code and passes now");
  else if (job.proof === "none") lines.push("No test could show the difference");
  const end = job.endedAt ?? view.lastEventAt;
  const ms = Date.parse(end) - Date.parse(job.startedAt);
  lines.push(`${attemptsText(job.attempts)}, ${duration(ms)}`);
  return { id, kind: "merged", text: withRef(id, lines), jobKey: job.key };
}

function needsYouNote(view: NightView, job: JobView, options: NoteOptions): Note {
  const id = `${view.id}/needs/${job.key}`;
  const lines = [
    `:raising_hand: *Needs you*: ${slackText(job.repo, 80)}, ${ruleText(job)} in ${filesSlack(job)}${lineSuffix(job)}`
  ];
  if (job.falseAlarm) {
    lines.push("SonarQube looks wrong here. If you agree, mark it as a false positive.");
  }
  if (job.reason !== null && job.reason !== "") lines.push(`Why: ${slackText(job.reason, 300)}`);
  if (!job.falseAlarm && job.failedStep !== null) {
    lines.push(`Stopped at: ${slackText(job.failedStep, 60)} after ${attemptsText(job.attempts)}`);
  }
  if (job.pr !== null) lines.push(`PR: ${prLink(job)}`);
  const ticket = options.tickets?.[job.key];
  if (ticket !== undefined) {
    const host = hostOf(ticket.url);
    const url = host === null ? null : safeUrl(ticket.url, [host]);
    lines.push(`Jira: ${slackLink(url, ticket.key)}`);
  }
  return { id, kind: "needs-you", text: withRef(id, lines), jobKey: job.key };
}

function restartNote(view: NightView, restart: NightView["restarts"][number], options: NoteOptions): Note {
  const id = `${view.id}/restart/${restart.key}`;
  const ms = Date.parse(restart.backAt) - Date.parse(restart.stoppedAt);
  const lines = [
    `:arrows_counterclockwise: *The crew restarted*: down from ${clock(restart.stoppedAt, options.timeZone)} to ${timeAt(restart.backAt, options.timeZone)} (${duration(ms)}). ${restart.stepsAfter} step${restart.stepsAfter === 1 ? "" : "s"} finished since.`
  ];
  if (view.repeatedSteps === 0) lines.push("No finished step or merge ran twice.");
  else if (view.repeatedSteps !== null && view.repeatedSteps > 0) {
    lines.push(`${view.repeatedSteps} ran twice, worth a look.`);
  }
  return { id, kind: "restart", text: withRef(id, lines) };
}

function repoLine(repo: RepoView): string | null {
  if (repo.sonarBefore !== null && repo.sonarAfter !== null) {
    return `${slackText(repo.name, 80)}: ${repo.sonarBefore} -> ${repo.sonarAfter} open Sonar findings`;
  }
  return null;
}

function endNote(view: NightView, options: NoteOptions): Note {
  const id = `${view.id}/end`;
  const finishedAt = view.finishedAt ?? view.lastEventAt;
  const ms = Date.parse(finishedAt) - Date.parse(view.startedAt);
  const merged = view.jobs.filter((job) => job.status === "merged").length;
  const needs = view.jobs.filter((job) => job.status === "needs-you").length;
  const unfinished = view.jobs.filter((job) => job.status === "working").length;
  const lines = [
    `:sunrise: *Night shift finished* at ${timeAt(finishedAt, options.timeZone)} after ${duration(ms)}`,
    `${merged} merged, ${needs} need you, ${unfinished} unfinished`
  ];
  for (const repo of view.repos) {
    const line = repoLine(repo);
    if (line !== null) lines.push(line);
    if (repo.error !== null && repo.error !== "") {
      lines.push(`${slackText(repo.name, 80)}: ${slackText(repo.error, 200)}`);
    }
  }
  if (options.headline !== undefined && options.headline !== null && options.headline !== "") {
    lines.push(slackText(options.headline, 300));
  }
  if (view.triage !== null) {
    lines.push(
      `Bug reports sorted: ready ${view.triage.ready}, duplicate ${view.triage.duplicate}, needs-info ${view.triage["needs-info"]}, not-a-bug ${view.triage["not-a-bug"]}, not sorted ${view.triage["not sorted"]}`
    );
  }
  if (options.reportUrl !== undefined && options.reportUrl !== "") {
    const url = options.reportUrl.replaceAll("{night}", encodeURIComponent(view.id));
    const host = hostOf(url);
    const safe = host === null ? null : safeUrl(url, [host]);
    if (safe !== null) lines.push(`Report: ${slackLink(safe, "morning report")}`);
  }
  return { id, kind: "end", text: withRef(id, lines) };
}

function creditsLowNote(view: NightView, alert: CreditAlertView, index: number): Note {
  const id = `${view.id}/credits/low/${index}`;
  const lines = [
    `About ${formatRupees(alert.estimate)} of model credits left (estimate). The crew keeps working. Please top up.`
  ];
  if (alert.missingCosts) {
    lines.push("Some steps have no recorded cost, so the estimate may be too high.");
  }
  return { id, kind: "credits-low", text: withRef(id, lines) };
}

function creditsOutNote(view: NightView, outage: CreditOutageView, index: number): Note {
  const id = `${view.id}/credits/out/${index}`;
  return {
    id,
    kind: "credits-out",
    text: withRef(id, [
      "Model credits ran out. The crew is waiting and carries on by itself after a top-up."
    ])
  };
}

function creditsBackNote(view: NightView, outage: CreditOutageView, index: number): Note {
  const id = `${view.id}/credits/back/${index}`;
  return {
    id,
    kind: "credits-back",
    text: withRef(id, [
      `Model credits are back. The crew waited ${duration(outage.waitedMs)} and is carrying on.`
    ])
  };
}

function modelSwitchNote(
  view: NightView,
  sw: NightView["switches"][number],
  index: number,
  options: NoteOptions
): Note {
  const id = `${view.id}/model/${index}`;
  const role = sw.role === "coder" ? "Coder" : sw.role === "agents" ? "Omega agents" : sw.role;
  const action =
    sw.to === "main"
      ? `${role} went back to main`
      : `${role} switched from ${sw.from} to ${sw.to}`;
  const reason = sw.reason === "" ? "" : ` (${slackText(sw.reason, 200)})`;
  return {
    id,
    kind: "model-switch",
    text: withRef(id, [
      `:arrows_counterclockwise: *Model switch* at ${timeAt(sw.ts, options.timeZone)}: ${action}${reason}.`
    ])
  };
}

/** Build the Slack notes for a night, in the order things happened. */
export function buildNotes(view: NightView, options: NoteOptions = {}): Note[] {
  const middle: { ts: string; order: number; note: Note }[] = [];
  let order = 0;
  for (const job of view.jobs) {
    if (job.status === "merged") {
      middle.push({ ts: job.endedAt ?? job.startedAt, order: order++, note: mergedNote(view, job, options) });
    } else if (job.status === "needs-you") {
      middle.push({ ts: job.endedAt ?? job.startedAt, order: order++, note: needsYouNote(view, job, options) });
    }
  }
  const finished = view.finishedAt !== null;
  for (const restart of view.restarts) {
    if (restart.stepsAfter <= 0 && !finished) continue;
    middle.push({ ts: restart.backAt, order: order++, note: restartNote(view, restart, options) });
  }
  for (let index = 0; index < view.credits.alerts.length; index += 1) {
    const alert = view.credits.alerts[index];
    if (alert === undefined) continue;
    middle.push({ ts: alert.ts, order: order++, note: creditsLowNote(view, alert, index) });
  }
  for (let index = 0; index < view.credits.outages.length; index += 1) {
    const outage = view.credits.outages[index];
    if (outage === undefined) continue;
    middle.push({ ts: outage.startedAt, order: order++, note: creditsOutNote(view, outage, index) });
    if (outage.recoveredAt !== null) {
      middle.push({ ts: outage.recoveredAt, order: order++, note: creditsBackNote(view, outage, index) });
    }
  }
  for (let index = 0; index < view.switches.length; index += 1) {
    const sw = view.switches[index];
    if (sw === undefined) continue;
    middle.push({ ts: sw.ts, order: order++, note: modelSwitchNote(view, sw, index, options) });
  }
  middle.sort((a, b) => {
    const diff = Date.parse(a.ts) - Date.parse(b.ts);
    return diff !== 0 ? diff : a.order - b.order;
  });
  const notes: Note[] = [startNote(view, options)];
  for (const entry of middle) notes.push(entry.note);
  if (finished) notes.push(endNote(view, options));
  return notes;
}

/** Build one Jira ticket per needs-you job. */
export function buildTickets(view: NightView): Ticket[] {
  const tickets: Ticket[] = [];
  for (const job of view.jobs) {
    if (job.status !== "needs-you") continue;
    const repo = view.repos.find((entry) => entry.runId === job.runId);
    const label = findingLabel(job.repo, job.rule, job.file);
    const summary = cleanText(
      `[night-shift] ${job.repo}: ${ruleText(job)} in ${filesPlain(job)} needs you`,
      240
    );
    const lines: string[] = [];
    if (job.falseAlarm) {
      lines.push("SonarQube looks wrong here. If you agree, mark it as a false positive.");
      if (job.reason !== null && job.reason !== "") lines.push(`Why: ${cleanText(job.reason, 300)}`);
    } else {
      lines.push(`Why: ${cleanText(job.reason ?? "needs a person", 300)}`);
    }
    const files = jobFiles(job);
    lines.push(files.length > 1 ? `Files: ${files.join(", ")}` : `File: ${job.file}${lineSuffix(job)}`);
    if (job.says !== null && job.says !== "") {
      lines.push(`${job.reportLabel !== null ? "Report" : "Sonar message"}: ${cleanText(job.says, 300)}`);
    }
    if (job.pr !== null) lines.push(`PR: ${job.pr.url}`);
    if (repo !== undefined && repo.sonarHost !== null && repo.sonarProject !== null && job.issueKey !== null) {
      const base = repo.sonarHost.replace(/\/$/, "");
      lines.push(
        `Sonar: ${base}/project/issues?id=${encodeURIComponent(repo.sonarProject)}&issues=${encodeURIComponent(job.issueKey)}`
      );
    }
    lines.push(`Night: ${view.id}`);
    tickets.push({
      id: `${view.id}/jira/${job.key}`,
      jobKey: job.key,
      label,
      summary,
      description: lines.join("\n")
    });
  }
  return tickets;
}
