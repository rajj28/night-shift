# night-shift

## What it does

night-shift is a tech debt night crew. It reads the open SonarQube issues of a repository, fixes the safe ones one file and one rule at a time, and merges only what SonarQube passes.

The target configured in `night-shift.config.json` is a fork of moment/moment: github.com/rajj28/moment, branch `develop`, SonarQube project `rajj28_moment`.

## The crew

| Agent | What it does | Hands to |
|---|---|---|
| Dispatcher | Splits open SonarQube issues into one item per file and rule, keeps the queue moving, refreshes the queue from SonarQube, and logs crew start and stop. | Investigator |
| Investigator | Confirms the SonarQube issue is still open and that the item is fixable (allowed rule, non-empty file), and recalls lessons for the rule. Then an Omega agent with a model reads the code through three read-only tools and writes a short brief for Tirion: what is wrong, the likely cause, what must not change, which tests cover it, and the risk. | Coder |
| Coder | Runs Tirion headless in the item's worktree to make the fix. | Gatekeeper |
| Gatekeeper | Checks the diff, runs tests and lint, commits and pushes, opens or finds the pull request, waits for the SonarQube gate on the pushed commit, and merges only when it is green. | Dispatcher (merged or needs-you), Coder (retry with findings), Night Editor (report) |
| Night Editor | Writes the morning report from the run ledger only. | Nobody |

Tirion makes every code change to the target repository. No other agent writes code.

## How a change gets merged

Steps run in this order for each item:

1. `investigate`: the Investigator checks that the SonarQube issue is still open and that the item is fixable, then writes a brief for Tirion. The brief is advice only: it cannot change which file Tirion may edit, and the guard, the tests and the SonarQube gate still decide.
2. `code`: the Coder runs Tirion in the item's worktree on branch `night-shift/<item id>`, with the SonarQube messages, findings from the last attempt, and recalled lessons.
3. `guard`: the Gatekeeper checks the diff against the guard rules.
4. `test`: the Gatekeeper runs `commands.test` and then `commands.lint` in the worktree.
5. `push`: the Gatekeeper commits with the trailer `Night-Shift-Item: <item id>` and pushes the branch. If the remote branch already points at the same commit, it does not push again.
6. `pr`: the Gatekeeper finds an existing pull request for the branch or creates one against the target branch.
7. `gate`: the Gatekeeper waits for the pull request head to reach the pushed commit. In `crew` scan mode, if no SonarQube check run exists on that commit, the crew runs the SonarQube pull request scan itself. The gate then needs a completed check run with conclusion `success` from the `sonarqubecloud` app on that exact pushed commit. A missing check or a timeout means not green.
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

## What happens when something breaks

- **Crash and restart.** State is saved after every step. The ledger is `runs/<runId>/ledger.jsonl` with a readable `runs/<runId>/night.log`, the queue is `state/queue.json`, and workflow checkpoints are in `runs/<runId>/checkpoints/`. `node src/cli.ts run` resumes the current interrupted run, and `node src/cli.ts resume` resumes it explicitly. A step whose `step.finished` event is already in the ledger for that item and attempt never runs again; its saved result is reused. An item left `active` is claimed first on resume.
- **SonarQube or the model is down.** Service errors (HTTP 401, 402, 403, 429, 5xx, network errors and timeouts) are treated as service problems. The step is not recorded as finished, its checkpoint is removed, and a `service.waiting` event is logged. The crew waits with exponential backoff from 30 seconds up to 10 minutes, checking the STOP file and the night end time while it waits, then retries the same step. If the SonarQube check run never appears, the item becomes needs-you after two waits. The Investigator's own model call is the exception. If it fails, the crew does not wait: the item carries on without a brief.
- **A failed check goes back to Tirion.** A failed guard, test or gate records a failure lesson and hands the item back to the Coder with the findings for the next attempt. Retries skip `investigate`. A failed `code` step also retries. A guard failure with no diff, a closed pull request, a missing pushed sha and a failed merge are not retried.
- **Retries run out.** `limits.retries` is 2, so an item gets an initial attempt plus two retries. When attempts run out, the item becomes `needs-you` with a reason, the ledger records `item.needs-you`, the worktree is removed and the branch is kept. The item is left for a human: the morning report gives the reason and the PR or SonarQube finding, and `resume` does not pick it up again.

## What it will not do

From the guard rules in `src/guard.ts` and the config:

- Change any file other than the item's file.
- Change protected config files: `package.json`, lockfiles (`package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lockb`, `bun.lock`), `tsconfig*.json`, `jsconfig*.json`, `*.config.*`, dotfiles such as `.eslintrc`, `.prettierrc`, `.babelrc`, `.npmrc`, `.nvmrc`, `.editorconfig` and `.env*`, `sonar-project.properties`, or anything under `.github/`.
- Add `.skip`, `.only` or `.todo` to tests.
- Add analysis suppressions: `nosonar`, `eslint-disable`, `@ts-ignore`, `@ts-nocheck`, `@ts-expect-error`, `istanbul ignore` or `c8 ignore`.
- Remove test declarations (`it` or `describe`) or assertions (`assert` or `expect`).
- Change more than `limits.maxChangedLines` lines (200 in the repo config).
- Work on rules not in `rules.allow`, or files outside `rules.include` or inside `rules.exclude`. `src/test/` is excluded.
- Merge without a completed `success` check from the `sonarqubecloud` app on the exact pushed commit.
- Run against a target that is not a fork owned by the configured owner, or a clone whose origin does not match the configured owner and repo.
- Wait for a human. A `STOP` file ends the night cleanly after the current step.
- Log or commit secrets. Secrets are read from files named by environment variables, and scanner output and lessons are redacted.

## Pull the plug yourself

Run the plug test:

```bash
npm run plug-test
```

It kills the crew during a SonarQube outage, a failed test, a scan, and three step points, resumes it each time, and checks that no work was repeated, no items were lost, no duplicate pull requests were created, worktrees were excluded, and lessons were saved. It uses fake versions of Tirion, SonarQube and GitHub, but the process kill is real. You can pass a seed:

```bash
node scripts/plug-test.ts --seed 1
```

Stop and resume a real run:

```bash
node src/cli.ts stop
node src/cli.ts resume
node src/cli.ts resume <runId>
node src/cli.ts status
node src/cli.ts report
```

`stop` writes `state/STOP`; the crew ends cleanly after the current step. `resume` continues from the saved ledger and checkpoints. `run` also resumes an interrupted current run. For a shift, `stop` writes `STOP` for every target, `status` shows every target, and `report` writes `runs/<shift id>/MORNING.md` and `runs/<shift id>/LOG.md`.

## Set up and run

- Node version: Node 22.18 or newer (`package.json` engines). Moment itself needs Node 24.
- Install dependencies:

  ```bash
  npm ci
  ```

- Install and configure Tirion. The Coder runs the `tirion` CLI headless in the item's worktree, so `tirion` must be on `PATH` and its provider credentials must be configured. Set the model profile in `night-shift.config.json` under `tirion.modelProfile` and `tirion.profiles.<name>` with `provider`, `model` and `pricing`. The repo config uses profile `sarvam`: provider `sarvam`, model `deepseekv4.1-flash-1214`, priced in INR.
- Set `GITHUB_TOKEN_FILE` and `SONAR_TOKEN_FILE`. Each variable names a file that holds the secret; never put the secret itself in the environment. `.env.example` shows the shape. The GitHub token needs access to the fork (push, pull requests, checks, merge) and the SonarQube token needs access to the project's issues and scan API. `SARVAM_KEY_FILE` is optional and is used only by the Investigator; without it, items use the plain investigation.
- Prepare the target clone at `paths.targetDir` (default `../moment-fork`). Its `origin` must point at the configured fork (`rajj28/moment`). The crew creates worktrees under `paths.worktreesDir` and adds that directory to the clone's `.git/info/exclude`. It also keeps a scan clone at `<targetDir>/.worktrees/.scan`.
- Turn off Automatic Analysis on the target SonarQube Cloud project when `sonar.scan` is `crew`, because the crew scans pull requests itself. With `sonar.scan` set to `automatic`, the crew does not run the scanner and waits for an existing check run.
- To point `night-shift.config.json` at another repo, change `target.owner`, `target.repo`, `target.branch` and optional `target.upstream`; `sonar.organization`, `sonar.projectKey`, `sonar.sources` and `sonar.exclusions`; `commands.test` and `commands.lint`; `rules.allow`, `rules.include`, `rules.exclude` and `rules.notes`; `paths.targetDir`; `limits`; and the `tirion` profile. The target must be a fork owned by `target.owner`. `sonar.sources` defaults to `src` and `sonar.exclusions` to `src/test/**`. The crew scans only the source folder and leaves generated files and tests out. Target configs for knex and nodemailer are included as `night-shift.knex.json` and `night-shift.nodemailer.json`. Removing the `investigator` section turns the agent off.
- Start a night:

  ```bash
  node src/cli.ts run
  ```

  `npm start` runs the same command. Options include `--config PATH`, `--run-id ID` and `--max-items N`.
- Run several repos in one night with a shift. `shift.json` lists the target configs and `nightHours`; targets run one after another, never in parallel, and share one night end. The last target stays on watch until the shift ends.

  ```bash
  node src/cli.ts shift [--shift-id ID] [--shift-config FILE]
  node src/cli.ts check [--shift-config FILE]
  ```

  `shift` resumes an interrupted shift when run again. Each target keeps its own ledger under run id `<shift id>-<repo>`, and the shift writes `runs/<shift id>/shift.jsonl`, `MORNING.md` and `LOG.md`. `check` is a preflight for every target: clone and origin, clean clone, Node engines and devEngines, `node_modules`, GitHub push access, Sonar token and project, and the `tirion` binary. It prints one line per check and exits 1 if any fails.

## The unattended run

Results of the overnight run go here.

## Tools used

Tirion wrote the code in this repo, using DeepSeek V4.1 Flash served by Sarvam. Claude Code was used for planning, writing the task prompts, running commands and reviewing the diffs. Each item runs as an Omega workflow with checkpoints (@future-agi/omega-core), lessons are kept in Omega's file memory store (omega-memory), and test and lint commands run through Omega's governed harness (omega-sdk). In the investigate step, the Investigator is an Omega agent with a model and three read-only tools. It writes a short brief that Tirion gets as advice; if it fails or takes more than 60 seconds, the crew carries on without the brief and records why. The other roles are fixed code: the Coder step calls Tirion, and the Gatekeeper decides with checks, not with a model. SonarQube Cloud checks both this repo and the target.

## Known limits

- One item is one file and one rule. Issues that need changes across files, or changes to tests or config, are not handled.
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
