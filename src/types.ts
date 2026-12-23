/**
 * Shared types and ports for night-shift. Every module builds against this file.
 * Port methods with side effects are idempotent and safe to call again after a crash.
 */

export type ItemStatus = "queued" | "active" | "merged" | "needs-you";

export type StepName =
  | "investigate"
  | "code"
  | "guard"
  | "test"
  | "review"
  | "push"
  | "pr"
  | "gate"
  | "merge";

export type AgentName =
  | "dispatcher"
  | "investigator"
  | "coder"
  | "reviewer"
  | "gatekeeper"
  | "night-editor"
  | "triage";

export type LedgerKind =
  | "step.started"
  | "step.finished"
  | "handoff"
  | "crew.started"
  | "crew.resumed"
  | "crew.start-failed"
  | "crew.stopped"
  | "item.merged"
  | "item.needs-you"
  | "lesson.saved"
  | "service.waiting"
  | "service.recovered"
  | "credits.low"
  | "scan.started"
  | "scan.finished"
  | "agent.started"
  | "agent.finished"
  | "agent.retried"
  | "model.switch"
  | "model.skip"
  | "model.probe"
  | "triage.started"
  | "triage.batch"
  | "triage.finished"
  | "triage.note";

export interface ItemMessage {
  line: number;
  message: string;
}

/** One item is one file plus one Sonar rule; id is a stable slug of rule and file. */
export interface Item {
  id: string;
  rule: string;
  file: string;
  issueKeys: string[];
  messages: ItemMessage[];
  status: ItemStatus;
  attempts: number;
  reason?: string;
}

export interface LedgerEvent {
  ts: string;
  runId: string;
  itemId?: string;
  attempt?: number;
  agent: AgentName;
  kind: LedgerKind;
  step?: StepName;
  to?: AgentName;
  data?: Record<string, unknown>;
}

export interface TargetConfig {
  owner: string;
  repo: string;
  branch: string;
  upstream?: string;
}

export interface GitHubConfig {
  apiUrl: string;
}

export type SonarScanMode = "crew" | "automatic";

export interface SonarConfig {
  hostUrl: string;
  organization: string;
  projectKey: string;
  scan: SonarScanMode;
  sources?: string;
  exclusions?: string;
}

export interface CommandsConfig {
  test: string;
  lint: string;
}

export interface HeldFindingConfig {
  rule: string;
  file: string;
  reason: string;
}

export interface RulesConfig {
  allow: string[];
  include: string[];
  exclude: string[];
  notes?: Record<string, string>;
  held?: HeldFindingConfig[];
}

export interface LimitsConfig {
  retries: number;
  maxChangedLines: number;
  itemTimeoutMs: number;
  nightHours: number;
}

export interface PricingConfig {
  currency: string;
  inputPerMillion: number;
  cachedInputPerMillion: number;
  outputPerMillion: number;
}

export interface TirionProfile {
  provider: string;
  model: string;
  pricing: PricingConfig;
}

export interface TirionConfig {
  modelProfile: string;
  profiles: Record<string, TirionProfile>;
  configSet?: string;
  maxModelRequests?: number;
}

export interface ProofConfig {
  rules: string[];
  required?: string[];
  file: string;
  command: string;
  hint: string;
  timeoutMs?: number;
}

export interface InvestigatorConfig {
  baseUrl: string;
  maxModelCalls: number;
  timeoutMs: number;
}

export interface PathsConfig {
  stateDir: string;
  runsDir: string;
  worktreesDir: string;
  targetDir: string;
}

export interface ReportConfig {
  number: number;
  project: string;
  title: string;
  file: string;
  symptom: string;
}

export interface CreditsConfig {
  balance: number;
  readAt: string;
  alertAt: number;
  currency: "INR";
}

export interface TriageConfig {
  repo: string;
  label: string;
  max: number;
}

export interface BugReport {
  number: number;
  title: string;
  body: string;
}

export type TriageKind = "ready" | "duplicate" | "needs-info" | "not-a-bug";

export type TriageSeverity = "wrong result" | "crash" | "other";

export type TriageDisplayKind = TriageKind | "not sorted";

export interface TriageAnswer {
  number: number;
  kind: TriageKind;
  duplicateOf?: number;
  file?: string;
  severity: TriageSeverity;
  why: string;
}

export interface TriageReportResult {
  number: number;
  title: string;
  kind: TriageDisplayKind;
  duplicateOf?: number;
  file?: string;
  severity?: TriageSeverity;
  why?: string;
  pickedByPerson?: boolean;
  result?: string;
}

export interface TriageCounts {
  ready: number;
  duplicate: number;
  "needs-info": number;
  "not-a-bug": number;
  "not sorted": number;
}

export interface TriageBatchRequest {
  reports: BugReport[];
  root: string;
  provider?: AgentProviderSelection;
  signal?: AbortSignal;
  context?: AgentCallContext;
}

export interface TriageBatchResult {
  ok: boolean;
  answers?: unknown[];
  reason?: string;
  serviceProblem?: boolean;
  /** True when the provider refused for lack of model credits. */
  creditProblem?: boolean;
  /** True when a backup is at its plan or daily limit. */
  backupLimit?: boolean;
  /** When a limited backup may be tried again. */
  retryAt?: string;
  modelCalls: number;
  toolCalls: number;
  durationMs: number;
  usage?: TokenUsage;
}

export interface TriageReaderPort {
  /** Read open bug reports from the configured repo. GET only. */
  listReports(): Promise<BugReport[]>;
}

export interface TriageAgentPort {
  /** Run the triage agent on one small batch of reports. */
  triageBatch(request: TriageBatchRequest): Promise<TriageBatchResult>;
}

export interface TriagePort extends TriageReaderPort, TriageAgentPort {}

export interface FallbackCoderConfig {
  configSet: string;
  model: string;
  pricing?: PricingConfig;
}

export interface FallbackClaudeCodeAgentsConfig {
  kind: "claude-code";
  model: string;
}

export interface FallbackChatAgentsConfig {
  kind: "chat";
  baseUrl: string;
  model: string;
  keyEnv: string;
  pricing?: PricingConfig;
}

export type FallbackAgentsConfig = FallbackClaudeCodeAgentsConfig | FallbackChatAgentsConfig;

export interface FallbackConfig {
  name: string;
  coder?: FallbackCoderConfig;
  agents?: FallbackAgentsConfig;
}

export type ModelRole = "coder" | "agents";

export interface ModelProbeResult {
  ok: boolean;
  reason?: string;
  retryAt?: string;
}

export interface FallbackAvailability {
  available: boolean;
  reason?: string;
}

export interface FallbackPort {
  available(backup: FallbackConfig): Promise<FallbackAvailability>;
  probeMain(role: ModelRole): Promise<ModelProbeResult>;
  probeBackup?(backup: FallbackConfig): Promise<ModelProbeResult>;
}

export interface CoderProviderConfig {
  name: string;
  provider: string;
  model: string;
  configSet?: string;
  pricing?: PricingConfig;
  planUsage?: boolean;
  keyEnv?: string;
  backup?: boolean;
}

export interface AgentProviderSelection {
  name: string;
  kind: "main" | "claude-code" | "chat";
  provider: string;
  model: string;
  baseUrl?: string;
  keyEnv?: string;
  pricing?: PricingConfig;
  backup?: boolean;
}

export interface Config {
  target: TargetConfig;
  github: GitHubConfig;
  sonar: SonarConfig;
  commands: CommandsConfig;
  rules: RulesConfig;
  limits: LimitsConfig;
  tirion: TirionConfig;
  proof?: ProofConfig;
  reports?: ReportConfig[];
  investigator?: InvestigatorConfig;
  fallback?: FallbackConfig[];
  triage?: TriageConfig;
  paths: PathsConfig;
}

export interface SonarIssue {
  key: string;
  rule: string;
  file: string;
  line?: number;
  message: string;
  status: string;
  severity?: string;
  type?: string;
}

export interface SonarCountOptions {
  /** Count or list every rule instead of only the configured allowlist. */
  allRules?: boolean;
}

export interface PullRequestFindings {
  issues: SonarIssue[];
  totalIssues?: number;
  conditions: {
    metric: string;
    actual?: string;
    threshold?: string;
    comparator?: string;
  }[];
}

export interface SonarPort {
  /** List open issues for the configured Sonar project. */
  listIssues(options?: SonarCountOptions): Promise<SonarIssue[]>;
  /** Count open issues without fetching every issue, when the backend supports it. */
  countIssues?(options?: SonarCountOptions): Promise<number>;
  /** Fetch one issue by key. */
  getIssue(key: string): Promise<SonarIssue>;
  /** Fetch new issues and failed quality gate conditions for a pull request. */
  pullRequestFindings?(prNumber: number): Promise<PullRequestFindings>;
}

export interface ScanPullRequestInput {
  sha: string;
  prNumber: number;
  branch: string;
  base: string;
  coverageReport?: string;
}

export interface ScanBranchInput {
  base: string;
  sha: string;
}

export interface ScanResult {
  ok: boolean;
  sha: string;
  seconds: number;
  result: string;
  serviceProblem?: boolean;
  service?: string;
  reason?: string;
  output?: string;
}

export interface ScanPort {
  /** Fetch and resolve the current head sha of the base branch in the scan clone. */
  resolveBaseSha(base: string): Promise<string>;
  /** Scan a pull request at the given head sha. */
  scanPullRequest(input: ScanPullRequestInput): Promise<ScanResult>;
  /** Scan the base branch at the given sha and wait for its background task. */
  scanBranch(input: ScanBranchInput): Promise<ScanResult>;
}

export interface RepoInfo {
  owner: string;
  name: string;
  fork: boolean;
  parent: { owner: string; name: string } | null;
  defaultBranch: string;
}

export interface PullRequest {
  number: number;
  url: string;
  branch: string;
  baseBranch: string;
  headSha: string;
  state: "open" | "closed";
  merged: boolean;
}

export interface CreatePullRequestInput {
  branch: string;
  base: string;
  title: string;
  body: string;
}

export interface CheckRun {
  id: number;
  name: string;
  status: "queued" | "in_progress" | "completed";
  conclusion: string | null;
  headSha: string;
  appSlug?: string;
}

export interface MergeResult {
  merged: boolean;
  sha?: string;
  message?: string;
}

export interface ForgePort {
  /** Fetch repository metadata to verify the target is a fork owned by the configured owner. */
  getRepo(): Promise<RepoInfo>;
  /** Find an existing pull request for the branch, or null. */
  findPullRequest(branch: string): Promise<PullRequest | null>;
  /** Create a pull request for the branch. */
  createPullRequest(input: CreatePullRequestInput): Promise<PullRequest>;
  /** Fetch a pull request by number. */
  getPullRequest(number: number): Promise<PullRequest>;
  /** List check runs for a commit sha. */
  listCheckRuns(sha: string): Promise<CheckRun[]>;
  /** Merge the pull request only when its head sha matches the given sha. */
  mergePullRequest(number: number, sha: string): Promise<MergeResult>;
}

export interface Workspace {
  itemId: string;
  branch: string;
  path: string;
  baseBranch: string;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  receiptStatus?: string;
}

export interface CommitResult {
  sha: string;
  committed: boolean;
}

export interface PushResult {
  branch: string;
  sha: string;
  pushed: boolean;
}

export interface WorkspacePort {
  /** Create or reuse the worktree and branch for the item. */
  prepare(item: Item): Promise<Workspace>;
  /** Return the worktree diff against the base branch. */
  diff(item: Item): Promise<string>;
  /** Run a command in the item's worktree with a timeout and optional extra environment. */
  run(item: Item, command: string, timeoutMs: number, env?: Record<string, string>): Promise<CommandResult>;
  /** Commit all worktree changes with the item trailer. */
  commit(item: Item, message: string): Promise<CommitResult>;
  /** Push the item's branch to the configured remote. */
  push(item: Item): Promise<PushResult>;
  /** Remove the item's worktree while keeping its branch. */
  cleanup(item: Item): Promise<void>;
  /** Create or reuse a temporary worktree at the base commit for proof checks. */
  prepareProof(item: Item): Promise<Workspace>;
  /** Copy one file from the item's worktree into the proof worktree. */
  copyProofFile(item: Item, relativePath: string): Promise<void>;
  /** Run a command in the proof worktree with a timeout. */
  runProof(item: Item, command: string, timeoutMs: number): Promise<CommandResult>;
  /** Remove the proof worktree. */
  cleanupProof(item: Item): Promise<void>;
  /** True when the file exists in the item's worktree. */
  proofFileExists(item: Item, relativePath: string): Promise<boolean>;
  /** Reset the item's worktree to the base commit, discarding uncommitted work. */
  reset?(item: Item): Promise<void>;
}

export interface TokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costInr?: number;
  provider?: string;
  model?: string;
  backup?: string;
  planUsage?: boolean;
}

export interface CoderRequest {
  item: Item;
  workspace: Workspace;
  findings: string[];
  attempt: number;
  lessons?: string[];
  brief?: InvestigationBrief;
  /** Every file the item may change, with the reason it is listed. */
  allowedFiles?: BriefFile[];
  provider?: CoderProviderConfig;
}

export interface CoderResult {
  ok: boolean;
  summary: string;
  changedFiles: string[];
  usage?: TokenUsage;
  /** True when Tirion failed before doing any work because the model provider was unavailable. */
  serviceProblem?: boolean;
  /** True when the provider refused for lack of model credits. */
  creditProblem?: boolean;
  /** True when a backup is at its plan or daily limit. */
  backupLimit?: boolean;
  /** When a limited backup may be tried again. */
  retryAt?: string;
  service?: string;
  reason?: string;
  /** Extra note for the ledger when the code step is accepted with a caveat. */
  note?: string;
}

export interface CoderPort {
  /** Run Tirion to fix the item in its workspace and return a summary and usage. */
  fix(request: CoderRequest): Promise<CoderResult>;
}

export interface BriefFile {
  path: string;
  reason: string;
}

export interface InvestigationBrief {
  wrong: string;
  cause: string;
  rootCause: string;
  files: BriefFile[];
  droppedFiles?: BriefFile[];
  mustNotChange: string[];
  tests: string[];
  risk: "low" | "medium" | "high";
  riskReason: string;
}

export interface InvestigatorAgentLog {
  agent: string;
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  answer?: string;
  reason?: string;
  modelCalls?: number;
  toolCalls?: number;
}

export interface InvestigatorRequest {
  item: Item;
  workspace: Workspace;
  provider?: AgentProviderSelection;
  context?: AgentCallContext;
}

export interface InvestigatorResult {
  ok: boolean;
  brief?: InvestigationBrief;
  reason?: string;
  /** True when the provider refused for lack of model credits. */
  creditProblem?: boolean;
  /** True when a backup is at its plan or daily limit. */
  backupLimit?: boolean;
  /** When a limited backup may be tried again. */
  retryAt?: string;
  modelCalls: number;
  toolCalls: number;
  durationMs: number;
  usage?: TokenUsage;
  agents?: InvestigatorAgentLog[];
}

export interface InvestigatorPort {
  investigate(request: InvestigatorRequest): Promise<InvestigatorResult>;
}

export type ReviewVerdict = "approve" | "send-back";

export interface ReviewRequest {
  item: Item;
  workspace: Workspace;
  rootCause?: string;
  diff: string;
  proofFile: string;
  proofTest: string;
  report?: ReportConfig;
  provider?: AgentProviderSelection;
  context?: AgentCallContext;
}

export interface ReviewResult {
  ok: boolean;
  verdict?: ReviewVerdict;
  reason?: string;
  findings?: string[];
  modelCalls: number;
  toolCalls: number;
  durationMs: number;
  usage?: TokenUsage;
  /** True when the provider refused for lack of model credits. */
  creditProblem?: boolean;
  /** True when a backup is at its plan or daily limit. */
  backupLimit?: boolean;
  /** When a limited backup may be tried again. */
  retryAt?: string;
}

export interface ReviewerPort {
  review(request: ReviewRequest): Promise<ReviewResult>;
}

export interface LessonRecord {
  id: string;
  content: string;
  rule: string;
  file: string;
  step: string;
  reason: string;
  itemId: string;
  attempt: number;
  kind: "failure" | "success";
}

export interface LessonFailureInput {
  item: Item;
  attempt: number;
  step: StepName;
  reason: string;
}

export interface LessonSuccessInput {
  item: Item;
  attempt: number;
  summary?: string;
}

export interface LessonsPort {
  /** Save a failed-try lesson; returns the stored record (new or existing), or null when the store failed. */
  saveFailure(input: LessonFailureInput): Promise<LessonRecord | null>;
  /** Save what worked after a retry; returns the stored record (new or existing), or null when the store failed. */
  saveSuccess(input: LessonSuccessInput): Promise<LessonRecord | null>;
  /** Recall at most three lessons for the same rule. */
  recall(rule: string): Promise<string[]>;
  /** List all stored lessons. */
  list(): Promise<LessonRecord[]>;
}

export interface Ledger {
  /** Append an event to ledger.jsonl and one readable line to night.log. */
  append(event: LedgerEvent): void;
  /** Read all events in order. */
  read(): LedgerEvent[];
  /** True when step.finished exists for the item, attempt and step. */
  hasFinished(itemId: string, attempt: number, step: StepName): boolean;
}

/** Per-call context shared by the Omega agent retry helper. */
export interface AgentCallContext {
  ledger?: Ledger;
  fallback?: FallbackPort;
  runId?: string;
  itemId?: string;
  attempt?: number;
  step?: StepName;
  signal?: AbortSignal;
  shouldStop?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

export interface Queue {
  /** Load all items from the queue file. */
  list(): Item[];
  /** Get one item by id, or null. */
  get(id: string): Item | null;
  /** Insert or replace an item and save the queue. */
  save(item: Item): void;
  /** Replace the whole queue and save it. */
  replaceAll(items: Item[]): void;
}

export interface GuardResult {
  ok: boolean;
  findings: string[];
  changedLines: number;
  files: string[];
}

export interface CrewDeps {
  config: Config;
  ledger: Ledger;
  queue: Queue;
  sonar: SonarPort;
  forge: ForgePort;
  workspace: WorkspacePort;
  coder: CoderPort;
  investigator?: InvestigatorPort;
  reviewer?: ReviewerPort;
  scan?: ScanPort;
  lessons?: LessonsPort;
  now?: () => Date;
  /** Shift-level credits block, when shift.json sets one. */
  credits?: CreditsConfig;
  /** Read every ledger of the shift (all targets), including this run's. */
  creditLedgers?: () => LedgerEvent[][];
  /** Backup model availability and main provider probes. */
  fallback?: FallbackPort;
  /** Read and sort open bug reports beside the normal work. */
  triage?: TriagePort;
}

export interface CrewResult {
  runId: string;
  merged: string[];
  needsYou: string[];
  stopped: boolean;
  stopReason?: string;
}

export interface Crew {
  /** Run the night for the given run id, processing queued items until done or STOP. */
  run(runId: string): Promise<CrewResult>;
  /** Resume an interrupted run from its saved ledger state. */
  resume(runId: string): Promise<CrewResult>;
}
