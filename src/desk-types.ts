export interface StepView {
  step: string;
  agent: string;
  attempt: number;
  startedAt: string;
  endedAt: string | null;
  ok: boolean | null;
  /** The crew went down while this step was running. */
  interrupted: boolean;
  usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number } | null;
}

export interface JobView {
  /** runId + "/" + itemId */
  key: string;
  runId: string;
  itemId: string;
  repo: string;
  rule: string;
  reportLabel: string | null;
  file: string;
  files?: string[];
  line: number | null;
  /** SonarQube's first message, untrusted text. */
  says: string | null;
  findings: number;
  issueKey: string | null;
  status: "working" | "merged" | "needs-you";
  startedAt: string;
  endedAt: string | null;
  attempts: number;
  pr: { number: number; url: string } | null;
  proof: "proven" | "none" | null;
  /** True when the crew left the code alone because SonarQube looks wrong. */
  falseAlarm: boolean;
  /** Untrusted text. */
  reason: string | null;
  failedStep: string | null;
  steps: StepView[];
}

export interface HeldView {
  rule: string;
  file: string;
  reason: string;
}

export interface RepoView {
  runId: string;
  name: string;
  owner: string | null;
  startedAt: string | null;
  error: string | null;
  sonarBefore: number | null;
  sonarAfter: number | null;
  closedByMerges: number | null;
  sonarHost: string | null;
  sonarProject: string | null;
  coderModel: string | null;
  held: HeldView[];
}

export interface RestartView {
  key: string;
  stoppedAt: string;
  backAt: string;
  /** Steps that finished after the crew came back. */
  stepsAfter: number;
}

export interface CreditAlertView {
  ts: string;
  estimate: number;
  missingCosts: boolean;
  currency: string;
}

export interface CreditOutageView {
  startedAt: string;
  recoveredAt: string | null;
  waitedMs: number;
  waits: number;
}

export interface ModelSwitchView {
  ts: string;
  role: string;
  from: string;
  to: string;
  reason: string;
}

import type { TriageCounts } from "./types.ts";

export interface NightView {
  id: string;
  dir: string;
  kind: "shift" | "run";
  startedAt: string;
  plannedEnd: string | null;
  plannedRepos: string[];
  finishedAt: string | null;
  finishReason: string | null;
  lastEventAt: string;
  repos: RepoView[];
  jobs: JobView[];
  restarts: RestartView[];
  credits: {
    alerts: CreditAlertView[];
    outages: CreditOutageView[];
  };
  switches: ModelSwitchView[];
  triage: TriageCounts | null;
  /** Finished steps or merges that happened again; null when the log can't prove it either way. */
  repeatedSteps: number | null;
  unreadableLines: number;
}
