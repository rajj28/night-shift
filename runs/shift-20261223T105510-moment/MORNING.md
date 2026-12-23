# Morning report — shift-20261223T105510-moment

The crew worked on moment and picked up 51 jobs: 46 merged, 4 handed to you. It fixed 1 real bug and made 45 tidy-ups. 4 jobs wait for you; SonarQube looks wrong on 1 finding.

## Real bugs fixed

- moment: `src/locale/hi.js`, `src/test/moment/night-shift-javascript-s5850-src-locale-hi-js.js` — Group parts of the regex together to make the intended operator precedence explicit. (javascript:S5850) — PR [#12](https://github.com/rajj28/moment/pull/12), [gate](https://sonarcloud.io/project/issues?id=rajj28_moment).
  Proof: `src/test/moment/night-shift-javascript-s5850-src-locale-hi-js.js` fails on the old code and passes on the fix.
  Reviewer: approved

## Tidy-ups

These keep the behaviour the same. They fix no bug.

- **An if/else that SonarQube flagged as having identical branches was simplified.** (2 tidy-ups)
  - PR [#10](https://github.com/rajj28/moment/pull/10) — moment: `src/locale/bs.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "This conditional operation returns the same value whether the condition is "true" or "false"."
  - PR [#11](https://github.com/rajj28/moment/pull/11) — moment: `src/locale/sv.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "This conditional operation returns the same value whether the condition is "true" or "false"."
- **Number helpers now come from Number (Number.parseInt, Number.isNaN) instead of the old globals.** (18 tidy-ups)
  - PR [#13](https://github.com/rajj28/moment/pull/13) — moment: `src/lib/create/date-from-array.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Prefer `Number.isFinite` over `isFinite`." ×2.
  - PR [#14](https://github.com/rajj28/moment/pull/14) — moment: `src/lib/duration/as.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Prefer `Number.NaN` over `NaN`."
  - PR [#15](https://github.com/rajj28/moment/pull/15) — moment: `src/lib/duration/create.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Prefer `Number.isNaN` over `isNaN`." ×2; "Prefer `Number.parseFloat` over `parseFloat`."
  - PR [#16](https://github.com/rajj28/moment/pull/16) — moment: `src/lib/duration/get.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Prefer `Number.NaN` over `NaN`." ×2.
  - PR [#17](https://github.com/rajj28/moment/pull/17) — moment: `src/lib/duration/valid.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Prefer `Number.isNaN` over `isNaN`."; "Prefer `Number.parseFloat` over `parseFloat`."; "Prefer `Number.NaN` over `NaN`."
  - PR [#18](https://github.com/rajj28/moment/pull/18) — moment: `src/lib/moment/add-subtract.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Prefer `Number.isNaN` over `isNaN`."
  - PR [#19](https://github.com/rajj28/moment/pull/19) — moment: `src/lib/moment/constructor.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Prefer `Number.NaN` over `NaN`." ×2.
  - PR [#20](https://github.com/rajj28/moment/pull/20) — moment: `src/lib/moment/diff.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Prefer `Number.NaN` over `NaN`." ×2.
  - PR [#21](https://github.com/rajj28/moment/pull/21) — moment: `src/lib/moment/get-set.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Prefer `Number.NaN` over `NaN`." ×2; "Prefer `Number.isNaN` over `isNaN`."
  - PR [#22](https://github.com/rajj28/moment/pull/22) — moment: `src/lib/units/day-of-week.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Prefer `Number.isNaN` over `isNaN`." ×2; "Prefer `Number.NaN` over `NaN`." ×3; "Prefer `Number.parseInt` over `parseInt`."
  - PR [#23](https://github.com/rajj28/moment/pull/23) — moment: `src/lib/units/era.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Prefer `Number.parseInt` over `parseInt`."
  - PR [#24](https://github.com/rajj28/moment/pull/24) — moment: `src/lib/units/month.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Prefer `Number.isNaN` over `isNaN`." ×2; "Prefer `Number.NaN` over `NaN`."
  - PR [#25](https://github.com/rajj28/moment/pull/25) — moment: `src/lib/units/offset.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Prefer `Number.NaN` over `NaN`."
  - PR [#26](https://github.com/rajj28/moment/pull/26) — moment: `src/lib/units/timestamp.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Prefer `Number.parseFloat` over `parseFloat`."
  - PR [#27](https://github.com/rajj28/moment/pull/27) — moment: `src/lib/units/year.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Prefer `Number.parseInt` over `parseInt`."
  - PR [#28](https://github.com/rajj28/moment/pull/28) — moment: `src/lib/utils/to-int.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Prefer `Number.isFinite` over `isFinite`."
  - PR [#29](https://github.com/rajj28/moment/pull/29) — moment: `src/locale/ja.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Prefer `Number.parseInt` over `parseInt`."
  - PR [#30](https://github.com/rajj28/moment/pull/30) — moment: `src/locale/lb.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Prefer `Number.parseInt` over `parseInt`."; "Prefer `Number.isNaN` over `isNaN`."
- **An exported variable is now declared with const instead of let or var.** (25 tidy-ups)
  - PR [#31](https://github.com/rajj28/moment/pull/31) — moment: `src/lib/duration/as.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead." ×10.
  - PR [#32](https://github.com/rajj28/moment/pull/32) — moment: `src/lib/duration/get.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead." ×7.
  - PR [#33](https://github.com/rajj28/moment/pull/33) — moment: `src/lib/format/format.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead." ×2.
  - PR [#34](https://github.com/rajj28/moment/pull/34) — moment: `src/lib/locale/base-config.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead."
  - PR [#35](https://github.com/rajj28/moment/pull/35) — moment: `src/lib/locale/calendar.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead."
  - PR [#36](https://github.com/rajj28/moment/pull/36) — moment: `src/lib/locale/formats.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead."
  - PR [#37](https://github.com/rajj28/moment/pull/37) — moment: `src/lib/locale/invalid.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead."
  - PR [#38](https://github.com/rajj28/moment/pull/38) — moment: `src/lib/locale/ordinal.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead." ×2.
  - PR [#39](https://github.com/rajj28/moment/pull/39) — moment: `src/lib/locale/relative.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead."
  - PR [#40](https://github.com/rajj28/moment/pull/40) — moment: `src/lib/moment/add-subtract.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead."
  - PR [#41](https://github.com/rajj28/moment/pull/41) — moment: `src/lib/moment/locale.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead."
  - PR [#42](https://github.com/rajj28/moment/pull/42) — moment: `src/lib/moment/now.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead."
  - PR [#43](https://github.com/rajj28/moment/pull/43) — moment: `src/lib/moment/prototype.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead."
  - PR [#44](https://github.com/rajj28/moment/pull/44) — moment: `src/lib/parse/regex.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead." ×19.
  - PR [#45](https://github.com/rajj28/moment/pull/45) — moment: `src/lib/units/constants.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead."
  - PR [#46](https://github.com/rajj28/moment/pull/46) — moment: `src/lib/units/day-of-month.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead."
  - PR [#47](https://github.com/rajj28/moment/pull/47) — moment: `src/lib/units/day-of-week.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead." ×3.
  - PR [#48](https://github.com/rajj28/moment/pull/48) — moment: `src/lib/units/millisecond.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead."
  - PR [#49](https://github.com/rajj28/moment/pull/49) — moment: `src/lib/units/minute.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead."
  - PR [#50](https://github.com/rajj28/moment/pull/50) — moment: `src/lib/units/second.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead."
  - PR [#51](https://github.com/rajj28/moment/pull/51) — moment: `src/lib/units/week.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead."
  - PR [#52](https://github.com/rajj28/moment/pull/52) — moment: `src/lib/units/year.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead."
  - PR [#53](https://github.com/rajj28/moment/pull/53) — moment: `src/lib/utils/index-of.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead."
  - PR [#54](https://github.com/rajj28/moment/pull/54) — moment: `src/lib/utils/keys.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead."
  - PR [#55](https://github.com/rajj28/moment/pull/55) — moment: `src/lib/utils/some.js` ([gate](https://sonarcloud.io/project/issues?id=rajj28_moment)). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead."

## SonarQube looks wrong here

The crew left this code alone. Mark each as a false positive if you agree.

- moment: `src/locale/ja.js:65` — Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking. — SonarQube looks wrong here: The flagged regex `/(?:^|\D)(元|\d+)年/` in `src/locale/ja.js` is linear in input length, since each digit run is scanned at most once, so no input shows the claimed super-linear backtracking.

## Models

- 2026-12-23 14:21:46 +00:00: Omega agents switched from main to claude-code (Model provider sarvam failed: 402 {"error":{"message":"No credits available.","code":"insufficient_quota_error","request_id":"[redacted]"}}).
- 2026-12-23 14:22:07 +00:00: Coder switched from main to claude-code (provider request failed: OpenAI-compatible (custom) rejected request (insufficient_quota_error): No credits available.).

Usage by provider and model:
- claude-code / claude-haiku-5-5 (backup claude-code): 4999709 input, 4407828 cached, 238000 output, cost plan usage (unknown)
- sarvam / deepseekv4.1-flash-1214: 0 input, 0 cached, 0 output, cost 0.00 INR

## Needs you

- `src/lib/locale/formats.js` — no diff produced. SonarQube said: "TypeError can be thrown as "formatCache" might be null or undefined here."
  - Rule javascript:S2259, left for a human. The crew will not pick it up again in this run.
- `src/lib/moment/min-max.js` — the crew was stuck on: npm run lint failed (exit 1): ERROR: "lint:eslint" exited with 1. SonarQube said: "Exporting mutable 'var' binding, use 'const' instead."
  - Rule javascript:S6861, left for a human. The crew will not pick it up again in this run.
- `src/lib/units/hour.js` — the crew was stuck on: npm run lint failed (exit 1): ERROR: "lint:eslint" exited with 1. SonarQube said: "Exporting mutable 'var' binding, use 'const' instead."
  - Rule javascript:S6861, left for a human. The crew will not pick it up again in this run.
- `src/lib/units/month.js` — this is the same change as try 2, which failed because: bash -c 'npx nyc --reporter=lcovonly --report-dir="$NIGHT_SHIFT_COVERAGE_DIR" --temp-dir="$NIGHT_SHIFT_COVERAGE_DIR/tmp" --check-coverage=false npm test' failed (exit 1): > moment@2.31.0 test > node scripts/test.js Global summary: 3940 tests, 1… (full text in ledger.jsonl). SonarQube said: "Exporting mutable 'var' binding, use 'const' instead." ×2.
  - Rule javascript:S6861, left for a human. The crew will not pick it up again in this run.

## What went wrong

- `src/locale/hi.js`, `src/test/moment/night-shift-javascript-s5850-src-locale-hi-js.js` — merged in the end (#12) on attempt 2
  - attempt 1, tests: npm run lint failed (exit 1): [warn] src/test/moment/night-shift-javascript-s5850-src-locale-hi-js.js [warn] Code style issues found in the above file. Run Prettier with --write to fix. ERROR: "format:check" exited with 1. npm notice npm notice New major version of npm available! 11.21.3 -> 12.2.3 n… (full text in ledger.jsonl). The crew tried again.
  - attempt 2, review: Each of the four flagged alternations in hi.js now has its own start anchor, and the proof test values match the 0-based month indices that monthsParse returns.
- `src/lib/locale/formats.js` — handed to you after 1 attempt
  - attempt 1, diff check: no diff produced.
- `src/locale/ja.js` — handed to you after 2 attempts
  - attempt 1, tests: proof test passed on the old code. The crew tried again.
- `src/lib/format/format.js` — merged in the end (#33) on attempt 2
  - attempt 1, tests: npm run lint failed (exit 1): ERROR: "lint:eslint" exited with 1. The crew tried again.
- `src/lib/moment/min-max.js` — handed to you after 3 attempts
  - attempt 1, writing the fix: the coding tool stopped without a finished fix (full text in ledger.jsonl). The crew tried again.
  - attempts 2 and 3, tests: npm run lint failed (exit 1): ERROR: "lint:eslint" exited with 1.
- `src/lib/units/hour.js` — handed to you after 3 attempts
  - attempts 1, 2 and 3, tests: npm run lint failed (exit 1): ERROR: "lint:eslint" exited with 1.
- `src/lib/units/month.js` — handed to you after 3 attempts
  - attempt 1, tests: npm run lint failed (exit 1): ERROR: "lint:eslint" exited with 1. The crew tried again.
  - attempt 2, tests: bash -c 'npx nyc --reporter=lcovonly --report-dir="$NIGHT_SHIFT_COVERAGE_DIR" --temp-dir="$NIGHT_SHIFT_COVERAGE_DIR/tmp" --check-coverage=false npm test' failed (exit 1): > moment@2.31.0 test > node scripts/test.js Global summary: 3940 tests, 160583 assertions, 1 failed tests, 1 failed assertions, 8… (full text in ledger.jsonl). The crew tried again.
  - attempt 3, diff check: this is the same change as try 2, which failed because: bash -c 'npx nyc --reporter=lcovonly --report-dir="$NIGHT_SHIFT_COVERAGE_DIR" --temp-dir="$NIGHT_SHIFT_COVERAGE_DIR/tmp" --check-coverage=false npm test' failed (exit 1): > moment@2.31.0 test > node scripts/test.js Global summary: 3940 tests, 1… (full text in ledger.jsonl).
- `src/lib/utils/index-of.js` — merged in the end (#53) on attempt 2
  - attempt 1, tests: npm run lint failed (exit 1): [warn] src/lib/utils/index-of.js [warn] Code style issues found in the above file. Run Prettier with --write to fix. ERROR: "format:check" exited with 1. The crew tried again.
- `src/lib/utils/keys.js` — merged in the end (#54) on attempt 2
  - attempt 1, tests: npm run lint failed (exit 1): [warn] src/lib/utils/keys.js [warn] Code style issues found in the above file. Run Prettier with --write to fix. ERROR: "format:check" exited with 1. The crew tried again.

## Lessons learned

- `src/locale/hi.js` (tests): npm run lint failed (exit 1): [warn] [redacted].js [warn] Code style issues found in the above file. Run Prettier with --write to fix. ERROR: "format:check" exited with 1. npm notice npm notice New major version of npm available! 11.21.3 -> 12.2.3 npm notice Changelog: https://github.com/npm/cli/rel
- `src/locale/hi.js` (merge): merged on attempt 2: The fix and the proof test are in place. I did not run the tests or Prettier, because the task said not to run tests or package managers, and `node_modules/.bin/prettier` isn't installed. **Fix (`src/locale/hi.js`):** The four flagged `monthsParse` regexes at lines 33, 40, 42 an
- `src/lib/locale/formats.js` (diff check): no diff produced
- `src/locale/ja.js` (tests): proof test passed on the old code
- `src/lib/format/format.js` (tests): npm run lint failed (exit 1): ERROR: "lint:eslint" exited with 1.
- `src/lib/format/format.js` (merge): merged on attempt 2: I changed `src/lib/format/format.js` so the lint `one-var` rule should pass. I did not run ESLint, because the task file says not to run package managers or tests. - **What was already there:** the working tree already had an uncommitted change that made `formattingTokens` and `
- `src/lib/units/month.js` (tests): bash -c 'npx nyc --reporter=lcovonly --report-dir="$NIGHT_SHIFT_COVERAGE_DIR" --temp-dir="$NIGHT_SHIFT_COVERAGE_DIR/tmp" --check-coverage=false npm test' failed (exit 1): > moment@2.31.0 test > node scripts/test.js Global summary: 3940 tests, 160583 assertions, 1 failed tests, 1 failed assertions, 8
- `src/lib/units/month.js` (diff check): this is the same change as try 2, which failed because: bash -c 'npx nyc --reporter=lcovonly --report-dir="$NIGHT_SHIFT_COVERAGE_DIR" --temp-dir="$NIGHT_SHIFT_COVERAGE_DIR/tmp" --check-coverage=false npm test' failed (exit 1): > moment@2.31.0 test > node scripts/test.js Global summary: 3940 tests, 1
- `src/lib/utils/index-of.js` (tests): npm run lint failed (exit 1): [warn] src/lib/utils/index-of.js [warn] Code style issues found in the above file. Run Prettier with --write to fix. ERROR: "format:check" exited with 1.
- `src/lib/utils/index-of.js` (merge): merged on attempt 2: I edited `src/lib/utils/index-of.js` to address the Prettier failure, but I could not run the formatter or lint check to confirm it passes. **What I found** - Line 1 already declared `const indexOf`, so the SonarQube "mutable `var` export" finding appears to be stale for the cur
- `src/lib/utils/keys.js` (tests): npm run lint failed (exit 1): [warn] src/lib/utils/keys.js [warn] Code style issues found in the above file. Run Prettier with --write to fix. ERROR: "format:check" exited with 1.
- `src/lib/utils/keys.js` (merge): merged on attempt 2: I changed `src/lib/utils/keys.js` so the export is a `const` binding and behavior is unchanged. I did not run lint, Prettier, or tests, since the task said to edit only this file and not run package managers. **What changed:** The working tree already had a `const` ternary from

## The numbers

- Merged: 46
- Real bugs fixed: 1
- Reported by users: 0
- Tidy-ups: 45
- Sent back by the Reviewer: 0
- Agent calls repeated: 0
- Fixes merged without a review: 0
- SonarQube looks wrong: 1
- Needs you: 4
- Open issues in src (all rules): before 127, after 23
- Open issues in src (allowed rules only): before 127, after 23
- Issues closed by merged fixes: 104
- Input tokens: 4999709
- Cached input tokens: 4407828
- Output tokens: 238000
- Cost: not recorded
- Model credits left (estimate): not recorded
- Time lost waiting for credits: 0 ms
- Time the crew was running: 2.75 h
- Total time from first to last event: 2.75 h
- Crashes survived: 0
