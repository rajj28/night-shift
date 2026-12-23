# night-shift

## What it does

night-shift is a tech debt night crew. It reads the open SonarQube issues of a repository, fixes the safe ones one file and one rule at a time, and merges only what SonarQube passes.

The default shift in `shift.json` covers four forks, in this order: mathjs (`night-shift.mathjs.json`), knex (`night-shift.knex.json`), nodemailer (`night-shift.nodemailer.json`) and moment (`night-shift.config.json`). The moment config targets github.com/rajj28/moment, branch `develop`, SonarQube project `rajj28_moment`. The mathjs config targets github.com/rajj28/mathjs, branch `develop`, SonarQube project `rajj28_mathjs`.

## The crew

| Agent | What it does | Hands to |
|---|---|---|
| Dispatcher | Splits open SonarQube issues into one item per file and rule, keeps the queue moving, refreshes the queue from SonarQube, and logs crew start and stop. | Investigator |
| Investigator | Confirms the SonarQube issue is still open and that the item is fixable (allowed rule, non-empty file), and recalls lessons for the rule. Then an Omega agent with a model reads the code through three read-only tools and writes a short brief for Tirion: what is wrong, the likely cause, what must not change, which tests cover it, and the risk. | Coder |
| Coder | Runs Tirion headless in the item's worktree to make the fix. | Gatekeeper |
| Reviewer | Challenges each real fix before it is pushed: it reads the bug report or SonarQube message, the root cause, the full diff and the proof test, and approves or sends it back once with concrete findings; a second send-back goes to needs-you, unmerged. | Coder (send-back), Gatekeeper (approve) |
| Gatekeeper | Checks the diff, runs tests and lint, commits and pushes, opens or finds the pull request, waits for the SonarQube gate on the pushed commit, and merges only when it is green. | Dispatcher (merged or needs-you), Coder (retry with findings), Night Editor (report) |
| Night Editor | Writes the morning report from the run ledger only. | Nobody |
| Triage desk | Reads the project's open bug reports once a night, checks each against the code with the Investigator's read-only tools, and sorts them into ready, duplicate, needs-info and not-a-bug for the morning report; it never starts a fix. | Nobody |

Tirion makes every code change to the target repository. No other agent writes code.

A config can also list hand-picked bug reports from real users in `reports`. Each report becomes an item with rule `night-shift:reported-bug` and id `reported-bug-<number>`, queued before SonarQube items. A reported bug always needs a proof test: `NO-PROOF` is refused, and the commit and pull request say `Fix reported bug <number>: <title>` without linking to the other project's issue.

## How a change gets merged

Steps run in this order for each item:

1. `investigate`: the Investigator checks that the SonarQube issue is still open and that the item is fixable, then writes a brief for Tirion. The brief is advice only: it cannot change which file Tirion may edit, and the guard, the tests and the SonarQube gate still decide.
2. `code`: the Coder runs Tirion in the item's worktree on branch `night-shift/<item id>`, with the SonarQube messages, findings from the last attempt, and recalled lessons.
3. `guard`: the Gatekeeper checks the diff against the guard rules.
4. `test`: the Gatekeeper runs `commands.test` and then `commands.lint` in the worktree. For rules in `proof.rules`, it also checks the proof test (see "Proof tests" below).
5. `push`: the Gatekeeper commits with the trailer `Night-Shift-Item: <item id>` and pushes the branch. If the remote branch already points at the same commit, it does not push again.
6. `pr`: the Gatekeeper finds an existing pull request for the branch or creates one against the target branch.
7. `gate`: the Gatekeeper waits for the pull request head to reach the pushed commit. In `crew` scan mode, if no SonarQube check run exists on that commit, the crew runs the SonarQube pull request scan itself. The test step runs `commands.test` with `NIGHT_SHIFT_COVERAGE_DIR` pointing at a per-item folder under the state directory, and if the command writes a non-empty `lcov.info` there, the crew passes it to the SonarQube pull request scan as `sonar.javascript.lcov.reportPaths`. The report is only used for the same item and attempt, and the folder is deleted when the item is merged or becomes needs-you. The gate then needs a completed check run with conclusion `success` from the `sonarqubecloud` app on that exact pushed commit. A missing check or a timeout means not green.
8. `merge`: the Gatekeeper merges the pull request with the pushed commit sha. The forge checks again that the pull request head matches that sha and that the `sonarqubecloud` check on it succeeded. An already merged pull request counts as success.

```mermaid
flowchart TD
    A[investigate] --> B[code]
    B --> C[guard]
    C --> D[test]
    D --> E[push]
    E --> F[pr]
    F --> G[gate]
    G --> H[merge]
    C -->|findings| B
    D -->|findings| B
    G -->|findings| B
    H -->|merged| I[item.merged]
    C -->|retries exhausted| J[item.needs-you]
    D -->|retries exhausted| J
    G -->|retries exhausted| J
```

## Proof tests

For the rules listed in `proof.rules` (in the moment config: `javascript:S2259`, `javascript:S3923`, `javascript:S5850` and `javascript:S8786`; in the mathjs config: `javascript:S5850` and `javascript:S8786`), Tirion must also add one new test file at `proof.file` (for moment: `src/test/moment/night-shift-{id}.js`; for mathjs: `test/unit-tests/night-shift/{id}.test.js`). The test must fail on the old code and pass on the fix; for most rules the failure must be an assertion, and for S8786 a timeout on the old code also counts. The crew checks this in the `test` step: it runs the proof command on a temporary worktree at the base commit, then on the fix, then on the old code again to check it is repeatable. The guard requires the proof file to be new, with no deletions, at most 80 added lines, at least one assertion, and no file reads, process starts or dependence on its folder or how it was started.

Tirion may instead write no test and end its final message with `NO-PROOF: <reason>`. The crew accepts that as no proof, and the reason is recorded. The PR body has a `Proof` section with either the test file and the old-code output or the `NO-PROOF` line. For rules listed in `proof.required` (a subset of `proof.rules`; all four repo configs list their S8786 rule), a valid `NO-PROOF` ends the item at once as `needs-you` with the reason `SonarQube looks wrong here: <reason>` and `falseAlarm: true` in the ledger: no full test run, no retry, no push and no pull request. The Coder is told to leave the file unchanged and end with `NO-PROOF` when the old code is already fine. Reported-bug items are never false alarms.

The morning report leads with `Real bugs fixed` (merged items with a proof, reported bugs first, each with `Proof: <test file> fails on the old code and passes on the fix.`), then `Tidy-ups` (merged items without a proof, grouped by rule, introduced by `These keep the behaviour the same. They fix no bug.`), then `SonarQube looks wrong here` (the false alarms, with file, line, message and reason), then `Needs you` for the other needs-you items, followed by what went wrong, lessons and the numbers. Empty sections are left out, except `Real bugs fixed`, which says `None tonight.` The numbers include `Real bugs fixed`, `Reported by users`, `Tidy-ups` and `SonarQube looks wrong`; `Needs you` does not count false alarms.

## What happens when something breaks

- **Crash and restart.** State is saved after every step. The ledger is `runs/<runId>/ledger.jsonl` with a readable `runs/<runId>/night.log`, the queue is `state/queue.json`, and workflow checkpoints are in `runs/<runId>/checkpoints/`. `node src/cli.ts run` resumes the current interrupted run, and `node src/cli.ts resume` resumes it explicitly. A step whose `step.finished` event is already in the ledger for that item and attempt never runs again; its saved result is reused. An item left `active` is claimed first on resume.
- **SonarQube or the model is down.** Service errors (HTTP 401, 402, 403, 429, 5xx, network errors and timeouts) are treated as service problems. The step is not recorded as finished, its checkpoint is removed, and a `service.waiting` event is logged. The crew waits with exponential backoff from 30 seconds up to 10 minutes, checking the STOP file and the night end time while it waits, then retries the same step. If the SonarQube check run never appears, the item becomes needs-you after two waits. The Investigator's own model call is the exception. If it fails, the crew does not wait: the item carries on without a brief.
- **Model credits.** If `shift.json` has a `credits` block, the crew estimates the credits left from the balance read at `readAt` minus every recorded `costInr` in the shift's ledgers, and posts one Slack warning when the estimate reaches `alertAt`. When the provider refuses for lack of credits (HTTP 402, insufficient credits or payment required), the crew waits five minutes at a time without using a try, posts one Slack message when it starts and one when it recovers, and keeps the item for after a top-up.
- **Backup models.** A repo config can list up to five `fallback` models in order after the main provider, each with a Coder config set and/or an Omega agent provider (Claude Code or a chat endpoint). When the main provider refuses for lack of credits, the crew switches the Coder or the Omega agents to the next available backup without using a try, and tries the main provider again at the start of an item at most every 30 minutes. Usage is recorded per provider and model, Claude Code's cost is shown as plan usage (unknown), and backup usage never reduces the main provider's credit estimate.
- **A failed check goes back to Tirion.** A failed guard, test or gate records a failure lesson and hands the item back to the Coder with the findings for the next attempt. Retries skip `investigate`. A failed `code` step also retries. A guard failure with no diff, a closed pull request, a missing pushed sha and a failed merge are not retried.
- **Retries run out.** `limits.retries` is 2, so an item gets an initial attempt plus two retries. When attempts run out, the item becomes `needs-you` with a reason, the ledger records `item.needs-you`, the worktree is removed and the branch is kept. The item is left for a human: the morning report gives the reason and the PR or SonarQube finding, and `resume` does not pick it up again.

## What it will not do

From the guard rules in `src/guard.ts` and the config:

- Change any file other than the item's file (and, for proof rules, the new proof test file).
- Change protected config files: `package.json`, lockfiles (`package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lockb`, `bun.lock`), `tsconfig*.json`, `jsconfig*.json`, `*.config.*`, dotfiles such as `.eslintrc`, `.prettierrc`, `.babelrc`, `.npmrc`, `.nvmrc`, `.editorconfig` and `.env*`, `sonar-project.properties`, or anything under `.github/`.
- Add `.skip`, `.only` or `.todo` to tests.
- Add analysis suppressions: `nosonar`, `eslint-disable`, `@ts-ignore`, `@ts-nocheck`, `@ts-expect-error`, `istanbul ignore` or `c8 ignore`.
- Add an inline eslint switch (`/* eslint-env` or `/* eslint`).
- Remove test declarations (`it` or `describe`) or assertions (`assert` or `expect`).
- Change more than `limits.maxChangedLines` lines (200 in the repo config). Proof test lines do not count toward this limit; a proof test file has its own limit of 80 added lines.
- Work on rules not in `rules.allow`, or files outside `rules.include` or inside `rules.exclude`. `src/test/` is excluded; a proof test file at `proof.file` is the one exception.
- Add `eval(` or `new Function(`.
- Add network or process access: imports or requires of `http`, `https`, `http2`, `net`, `tls`, `dgram`, `dns` or `child_process` (with or without `node:`), bare `fetch(`, `new WebSocket` or `new XMLHttpRequest`.
- Add hidden characters (bidi controls, line or paragraph separators, or a lone carriage return).
- Add a long whitespace run (100 or more whitespace characters on one line).
- Add an empty catch block.
- Add a hard-coded credential (a password, secret, API key or token assigned a string of 8 or more characters).
- Add a NUL byte, change a binary file, delete the item file, or make no code change (comments and whitespace only).
- Add a proof test file that is not new, has deletions, has more than 80 added lines, has no assertion, reads files, starts a process, or depends on its folder or how it was started.
- Merge without a completed `success` check from the `sonarqubecloud` app on the exact pushed commit.
- Run against a target that is not a fork owned by the configured owner, or a clone whose origin does not match the configured owner and repo.
- Wait for a human. A `STOP` file ends the night cleanly after the current step.
- Log or commit secrets. Secrets are read from files named by environment variables, and scanner output and lessons are redacted.

## Pull the plug yourself

Run the plug test:

```bash
npm run plug-test
```

It uses stand-ins for GitHub, SonarQube and Tirion, so it needs no keys. It kills real processes: it kills the crew during a SonarQube outage, a failed test, a scan, and three step points, resumes it each time, and checks that no work was repeated, no items were lost, no duplicate pull requests were created, worktrees were excluded, and lessons were saved. It also runs a two-target shift, kills it during the second target, and checks that the shift resumes and writes its reports. You can pass a seed:

```bash
node scripts/plug-test.ts --seed 1
```

To do it on a real run, start the night, kill the process, and start it again:

```bash
node src/cli.ts run
# in another terminal, find the process id and kill it
kill -9 <pid>
node src/cli.ts run
```

`run` resumes the current interrupted run from the saved ledger and checkpoints, so the step that was in flight runs again and finished steps do not. With `node src/cli.ts night`, the supervisor restarts the crew by itself after a crash; see "The whole night" below.

Stop and resume a real run:

```bash
node src/cli.ts stop
node src/cli.ts resume
node src/cli.ts resume <runId>
node src/cli.ts status
node src/cli.ts report
```

`stop` writes `state/STOP`; the crew ends cleanly after the current step. `resume` continues from the saved ledger and checkpoints. `run` also resumes an interrupted current run. For a shift, `stop` writes `STOP` for every target, `status` shows every target, and `report` writes `runs/<shift id>/MORNING.md` and `runs/<shift id>/LOG.md`.

## The whole night

`node src/cli.ts night` (or `npm run night`) supervises a shift. It starts the crew as a child process (`node src/cli.ts shift ...`) and restarts it when it exits before the shift is finished. `scripts/night.sh` wraps the same command and starts it again without `--continue` when it exits 21 (no saved night); `scripts/night.cmd` runs `scripts/night.sh` in WSL and restarts the supervisor itself after a crash.

The supervisor's limits, from `src/night.ts`:

- A crew run shorter than 60 seconds counts as a quick failure. After a quick failure it waits 5 seconds, then doubles the wait up to 300 seconds. After a normal run it waits 5 seconds and resets the quick-failure count.
- After 10 quick failures it logs `night.gave-up`, writes the report and exits 3.
- It exits 0 when the shift finishes, 2 when it cannot start (bad config, a STOP file, or a lock error), 4 when another supervisor already holds the lock, 20 when there is no unfinished night, and 21 when `--continue` finds no saved night. On SIGINT, SIGTERM or SIGHUP it stops the crew, waits up to 10 seconds, then kills it, and exits 130, 143 or 129.
- It watches a crew process started by an earlier supervisor and waits for it to end instead of starting a second one.

`scripts/night.sh` checks that `node` and `tirion` are on `PATH`, loads `.env` if it exists, and refuses to start (exit 2) if `GITHUB_TOKEN_FILE` or `SONAR_TOKEN_FILE` is missing or does not name a readable non-empty file, or if `SARVAM_KEY_FILE` is set and does not. If the supervisor exits 21 (no saved night), it runs again without `--continue`.

`scripts/night.cmd` runs `scripts/night.sh` in WSL (Ubuntu by default; set `NIGHT_SHIFT_DISTRO` to change it). It loops up to 200 tries: exit 0 starts the next session with `--continue --after-exit 0`, exit 21 starts a new night, exit 20 means the night is finished, and exits 2, 3, 130 and 4 end the script (exit 4 ends it on the first try; after a session has run, it waits 60 seconds and tries again). On any other exit it waits 10 seconds times the try count (at most 120 seconds), probes WSL, and if the probe fails tries to recover WSL (terminate the distro, then shut down WSL if no other distro is running) up to 5 rounds. It logs to `%USERPROFILE%\night-shift-night.log` (set `NIGHT_SHIFT_LOG` to change it).

The `.env` file names `GITHUB_TOKEN_FILE`, `SONAR_TOKEN_FILE` and `SARVAM_KEY_FILE` as absolute file paths. `SARVAM_KEY_FILE` is optional for the crew; without it the Investigator has no model key and items use the plain investigation.

## Slack and Jira

The Front Desk is a separate process that follows a night and tells Slack and Jira what happened. It only reads the night's files and writes its own outbox under `<nightDir>/desk/`; it never changes the crew's files.

```bash
node src/cli.ts desk [NIGHT]
node src/cli.ts desk --config night-shift.config.json
node src/cli.ts desk --shift-config shift.json
node src/cli.ts desk --keys ~/.night-shift-keys
node src/cli.ts desk --integrations integrations.json
node src/cli.ts desk --dry-run --once
```

Options:

- `NIGHT`: optional run id or path to a night folder. Without it, the desk looks for the current shift in the runs folder named by the config or shift file.
- `--config PATH`: config file (default `night-shift.config.json`).
- `--shift-config PATH`: shift file (default `shift.json`).
- `--keys DIR`: folder with `slack.txt` and `jira.txt` key files.
- `--integrations FILE`: integrations JSON file (default `integrations.json` if present).
- `--dry-run`: print what would be sent, without sending or writing.
- `--once`: run a single pass and exit.

Key files:

- `slack.txt`: `token=` (bot token starting `xoxb-`) and `channel=` (channel id or name).
- `jira.txt`: `site=` (Jira site URL), `email=`, `token=`, `project=` (short project key).

The integrations file can also set `slack.baseUrl` (http on loopback only), `jira.issueType` (default `Task`), `reportUrl` and `timeZone`. The desk posts start, merged, needs-you, restart and finished notes to Slack, and opens one Jira ticket per needs-you item. It records what it sent in `<nightDir>/desk/outbox.jsonl`, so a restart does not post twice. Failed Slack or Jira calls are retried later with backoff; a refused token is reported in one plain line. Tokens are never printed.

## Set up and run

- Node version: Node 22.18 or newer (`package.json` engines). Moment itself needs Node 24.
- Install dependencies:

  ```bash
  npm ci
  ```

- Install and configure Tirion. The Coder runs the `tirion` CLI headless in the item's worktree, so `tirion` must be on `PATH` and its provider credentials must be configured. Set the model profile in `night-shift.config.json` under `tirion.modelProfile` and `tirion.profiles.<name>` with `provider`, `model` and `pricing`. The repo config uses profile `sarvam`: provider `sarvam`, model `deepseekv4.1-flash-1214`, priced in INR.
- Add the Coder's config set to `~/.tirion/config/user-settings.toml` so Tirion refuses to read the crew's folder or the secrets folder:

  ```toml
  [config_sets.night-shift-coder.permissions]
  deny = [
    "Read(/home/you/night-shift*/**)",
    "Bash(*/home/you/night-shift*)",
    "Read(/home/you/night-shift-keys*/**)",
    "Bash(*/home/you/night-shift-keys*)"
  ]
  ```

  Replace `/home/you/night-shift` with the crew's folder and `/home/you/night-shift-keys` with the folder that holds the secret files. Without this config set, `node src/cli.ts check` fails: it runs `tirion --config-set night-shift-coder permissions check read --target <crew folder>/README.md` and requires the decision to be `deny`.
- Set `GITHUB_TOKEN_FILE` and `SONAR_TOKEN_FILE`. Each variable names a file that holds the secret; never put the secret itself in the environment. `.env.example` shows the shape. The GitHub token needs access to the fork (push, pull requests, checks, merge) and the SonarQube token needs access to the project's issues and scan API. `SARVAM_KEY_FILE` is optional and is used only by the Investigator; without it, items use the plain investigation.
- Prepare the target clone at `paths.targetDir` (default `../moment-fork`). Its `origin` must point at the configured fork (`rajj28/moment`). The crew creates worktrees under `paths.worktreesDir` and adds that directory to the clone's `.git/info/exclude`. It also keeps a scan clone at `<targetDir>/.worktrees/.scan`.
- Turn off Automatic Analysis on the target SonarQube Cloud project when `sonar.scan` is `crew`, because the crew scans pull requests itself. With `sonar.scan` set to `automatic`, the crew does not run the scanner and waits for an existing check run.
- To point `night-shift.config.json` at another repo, change `target.owner`, `target.repo`, `target.branch` and optional `target.upstream`; `sonar.organization`, `sonar.projectKey`, `sonar.sources` and `sonar.exclusions`; `commands.test` and `commands.lint`; `rules.allow`, `rules.include`, `rules.exclude` and `rules.notes`; `paths.targetDir`; `limits`; and the `tirion` profile. The target must be a fork owned by `target.owner`. `sonar.sources` defaults to `src` and `sonar.exclusions` to `src/test/**`. The crew scans only the source folder and leaves generated files and tests out. Target configs for knex, nodemailer and mathjs are included as `night-shift.knex.json`, `night-shift.nodemailer.json` and `night-shift.mathjs.json`. Removing the `investigator` section turns the agent off.
- Start a night:

  ```bash
  node src/cli.ts run
  ```

  `npm start` prints the usage; use `node src/cli.ts run` or `npm run night`. Options include `--config PATH`, `--run-id ID` and `--max-items N`.
- Run several repos in one night with a shift. `shift.json` lists the target configs and `nightHours`; targets run one after another, never in parallel, and share one night end. The last target stays on watch until the shift ends.

  ```bash
  node src/cli.ts shift [--shift-id ID] [--shift-config FILE]
  node src/cli.ts check [--shift-config FILE]
  node src/cli.ts check --tests [--shift-config FILE]
  ```

  `shift` resumes an interrupted shift when run again. Each target keeps its own ledger under run id `<shift id>-<repo>`, and the shift writes `runs/<shift id>/shift.jsonl`, `MORNING.md` and `LOG.md`. `check` is a preflight for every target: clone and origin, clean clone, Node engines and devEngines, `node_modules`, GitHub push access, Sonar token and project, and the `tirion` binary. It prints one line per check and exits 1 if any fails. `check --tests` also runs `commands.test` and `commands.lint` on the unchanged base commit in a temporary worktree, so run it once before a night to prove the baseline is green.

## The unattended run

The crew ran on its own for 6 h 10 min on 23 December 2026, from 16:25:10 to 22:35:45 IST.

- 4 projects and 90 jobs.
- 69 jobs were merged and 21 were left for a person.
- SonarQube closed 141 of 179 issues as fixed. Most of them were small clean-ups.

The Sarvam credit had already run out when this run started, so the crew used its backup, Claude Code with Claude Haiku.

Two earlier runs that day were cut off by power cuts. They do not count.

- [Run log](runs/shift-20261223T105510/LOG.md)
- [Morning report](runs/shift-20261223T105510/MORNING.md)
- [SonarQube Cloud project for this repo](https://sonarcloud.io/summary/new_code?id=rajj28_night-shift)

## How it was built

- 2026-12-22 Initial commit
- 2026-12-22 Scaffold: types, config, ledger, CI
- 2026-12-22 Add durable queue, diff guard and license
- 2026-12-22 Add SonarQube and GitHub ports
- 2026-12-22 Add Tirion coder and git worktrees
- 2026-12-22 Add morning report
- 2026-12-22 Add Omega crew, CLI and plug test
- 2026-12-22 Add a night supervisor that restarts the crew when it dies

## Tools used

Tirion wrote the code in this repo, using DeepSeek V4.1 Flash served by Sarvam and, after that credit ran out, Claude Haiku. Other AI tools used:

- Claude Code and Claude Duet: planning, writing the task prompts, running commands and reviewing the diffs. Claude Haiku is also the crew's backup model.
- Omega by Future AGI: the crew's agents.
- DeepSeek V4.1 Flash through Sarvam: the crew's main model, until the credit ran out.
- NVIDIA Nemotron: second backup model, only tested.
- Microsoft's text-to-speech voice: the narration of the demo video.

Each item runs as an Omega workflow with checkpoints (@future-agi/omega-core), lessons are kept in Omega's file memory store (omega-memory), and test and lint commands run through Omega's governed harness (omega-sdk). In the investigate step, the Investigator is an Omega agent with a model and three read-only tools. It uses the same model profile as Tirion (`sarvam`, `deepseekv4.1-flash-1214`) through Omega. It writes a short brief that Tirion gets as advice; if it fails or takes more than 60 seconds, the crew carries on without the brief and records why. The Reviewer and the Triage desk are also Omega agents with a model. The other roles are fixed code: the Coder step calls Tirion, and the Gatekeeper decides with checks, not with a model. SonarQube Cloud checks both this repo and the target.

## Known limits

- One item is one file and one rule. Issues that need changes across files, or changes to tests or config, are not handled.
- Tests and Tirion run as the same user as the crew. Tirion's deny rules refuse its reads and shell commands that name the crew's folder or the secrets folder; these rules match text, so they are a fence and not an operating-system sandbox.
- The guard checks the diff with text patterns, not a parser.
- Retries are capped by `limits.retries` (2), then the item becomes `needs-you` and is left for a human; `resume` does not pick it up again.
- The gate only accepts a completed `success` check from the `sonarqubecloud` GitHub app on the exact pushed commit. If the app is not installed or the check never appears, the item becomes `needs-you` after two waits.
- In `crew` scan mode, `sonar.sources` and `sonar.exclusions` come from the target config (defaults `src` and `src/test/**`), so a different repo layout needs a config change, not a code change.
- Lessons are best-effort: store errors are logged and ignored, timeouts and network errors are not kept as lessons, duplicates are dropped, and recall returns at most three lessons for the same rule.
- The morning report reads only the ledger; missing values show `not recorded`.
- The crew processes one item at a time. A shift runs one target at a time, never in parallel.
- The crew never waits for a human. `needs-you` items are left for a human, and `resume` does not pick them up again.
- The target must be a fork owned by the configured owner; the crew refuses otherwise.
- The Coder runs Tirion with `--no-subagents` and `auto-approve-ask`, and tells it not to run tests or network commands. The crew runs tests afterwards.

## License

MIT. See `LICENSE`.
