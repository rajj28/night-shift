# Night log — shift-20261223T064111

| Local time | Repo | Agent | What happened | Link |
|---|---|---|---|---|
| 2026-12-23 06:41:11 +00:00 | shift | supervisor | The night was started by hand. | - |
| 2026-12-23 06:41:11 +00:00 | shift | supervisor | The crew started (process 3255). | - |
| 2026-12-23 06:41:13 +00:00 | shift | dispatcher | shift started | - |
| 2026-12-23 06:41:13 +00:00 | mathjs | dispatcher | started target mathjs | - |
| 2026-12-23 06:41:14 +00:00 | mathjs | dispatcher | started branch scan | - |
| 2026-12-23 06:42:25 +00:00 | mathjs | dispatcher | finished branch scan: success, settled in 5.00 s | - |
| 2026-12-23 06:42:26 +00:00 | mathjs | dispatcher | crew started | - |
| 2026-12-23 06:42:26 +00:00 | mathjs | dispatcher | handed work from dispatcher to investigator: added 18 | - |
| 2026-12-23 06:42:26 +00:00 | mathjs | dispatcher | handed reported-bug-2518 from dispatcher to investigator: Reported bug 2518: temperatures in different units never compare as equal | - |
| 2026-12-23 06:42:26 +00:00 | mathjs | investigator | started investigate for reported-bug-2518 attempt 1 | - |
| 2026-12-23 06:42:27 +00:00 | mathjs | triage | triage started for josdejong/mathjs: 59 open bug reports | - |
| 2026-12-23 06:42:28 +00:00 | mathjs | investigator | started cause-scout for reported-bug-2518 attempt 1 | - |
| 2026-12-23 06:42:28 +00:00 | mathjs | investigator | started location-scout for reported-bug-2518 attempt 1 | - |
| 2026-12-23 06:42:34 +00:00 | mathjs | triage | triage sorted 5 bug reports for josdejong/mathjs | - |
| 2026-12-23 06:42:42 +00:00 | mathjs | investigator | finished location-scout for reported-bug-2518 attempt 1: Unit comparison assumes equalBase implies identical scale/offset; offset units (degC, degF) and prefixed units need conversion via Unit.to/toNumeric before comparing. The same raw-value assumption... | - |
| 2026-12-23 06:42:52 +00:00 | mathjs | investigator | finished cause-scout for reported-bug-2518 attempt 1: compareUnits.js dispatches typed.find(self, [x.valueType(), y.valueType()])(x.value, y.value) directly instead of first converting one operand into the other's unit (e.g. via Unit.to, which... | - |
| 2026-12-23 06:42:52 +00:00 | mathjs | investigator | started lead for reported-bug-2518 attempt 1 | - |
| 2026-12-23 06:43:01 +00:00 | mathjs | investigator | finished lead for reported-bug-2518 attempt 1: The 'Unit, Unit' signature in compareUnits.js dispatches typed.find(self, [x.valueType(), y.valueType()])(x.value, y.value) on unconverted values instead of first converting one operand into the... | - |
| 2026-12-23 06:43:01 +00:00 | mathjs | investigator | finished investigate for reported-bug-2518 attempt 1 | - |
| 2026-12-23 06:43:01 +00:00 | mathjs | investigator | handed reported-bug-2518 from investigator to coder: step investigate | - |
| 2026-12-23 06:43:01 +00:00 | mathjs | coder | started code for reported-bug-2518 attempt 1 | - |
| 2026-12-23 06:43:13 +00:00 | mathjs | triage | triage sorted 5 bug reports for josdejong/mathjs | - |
| 2026-12-23 06:43:23 +00:00 | mathjs | triage | triage sorted 5 bug reports for josdejong/mathjs | - |
| 2026-12-23 06:43:42 +00:00 | mathjs | triage | triage sorted 5 bug reports for josdejong/mathjs | - |
| 2026-12-23 06:44:01 +00:00 | mathjs | coder | finished code for reported-bug-2518 attempt 1 | - |
| 2026-12-23 06:44:01 +00:00 | mathjs | coder | handed reported-bug-2518 from coder to gatekeeper: step code | - |
| 2026-12-23 06:44:01 +00:00 | mathjs | gatekeeper | started guard for reported-bug-2518 attempt 1 | - |
| 2026-12-23 06:44:01 +00:00 | mathjs | gatekeeper | finished guard for reported-bug-2518 attempt 1 | - |
| 2026-12-23 06:44:01 +00:00 | mathjs | gatekeeper | started test for reported-bug-2518 attempt 1 | - |
| 2026-12-23 06:44:58 +00:00 | mathjs | triage | triage sorted 5 bug reports for josdejong/mathjs | - |
| 2026-12-23 06:45:49 +00:00 | mathjs | gatekeeper | finished test for reported-bug-2518 attempt 1 | - |
| 2026-12-23 06:45:49 +00:00 | mathjs | reviewer | started review for reported-bug-2518 attempt 1 | - |
| 2026-12-23 06:46:22 +00:00 | mathjs | triage | triage sorted 5 bug reports for josdejong/mathjs | - |
| 2026-12-23 06:46:47 +00:00 | mathjs | triage | triage sorted 5 bug reports for josdejong/mathjs | - |
| 2026-12-23 06:47:09 +00:00 | mathjs | triage | triage sorted 5 bug reports for josdejong/mathjs | - |
| 2026-12-23 06:47:11 +00:00 | mathjs | reviewer | repeated reviewer on main: Model stream stalled: Model provider sarvam sent no first byte of its streamed answer within 60 s (firstByteTimeoutMs). Send the turn again, or pick another model. To wait longer, raise firstByteTi... | - |
| 2026-12-23 06:47:17 +00:00 | mathjs | triage | triage sorted 5 bug reports for josdejong/mathjs | - |
| 2026-12-23 06:47:40 +00:00 | mathjs | reviewer | failed review for reported-bug-2518 attempt 1: The fix only covers compareUnits; the same unconverted-value comparison remains in compareNatural and Unit.equals, so offset temperatures still compare wrong there. | - |
| 2026-12-23 06:47:40 +00:00 | mathjs | gatekeeper | saved a lesson for reported-bug-2518 | - |
| 2026-12-23 06:47:40 +00:00 | mathjs | gatekeeper | handed reported-bug-2518 from gatekeeper to coder: src/function/relational/compareNatural.js:127-130 compares x.value and y.value directly for equalBase units, so math.compareNatural(math.unit('0 degC'), math.unit('273.15 K')) returns -1 instead of 0.; src/type/unit/Unit.js:634-636 Unit.prototype.equals compares this.value and other.value directly, so math.unit('0 degC').equals(math.unit('273.15 K')) returns false. | - |
| 2026-12-23 06:47:40 +00:00 | mathjs | coder | started code for reported-bug-2518 attempt 2 | - |
| 2026-12-23 06:49:15 +00:00 | mathjs | triage | triage sorted 5 bug reports for josdejong/mathjs | - |
| 2026-12-23 06:49:18 +00:00 | mathjs | coder | finished code for reported-bug-2518 attempt 2 | - |
| 2026-12-23 06:49:18 +00:00 | mathjs | coder | handed reported-bug-2518 from coder to gatekeeper: step code | - |
| 2026-12-23 06:49:18 +00:00 | mathjs | gatekeeper | started guard for reported-bug-2518 attempt 2 | - |
| 2026-12-23 06:49:18 +00:00 | mathjs | gatekeeper | failed guard for reported-bug-2518 attempt 2: this is the same change as try 1, which failed because: src/function/relational/compareNatural.js:127-130 compares x.value and y.value directly for equalBase units, so math.compareNatural(math.unit('0 degC'), math.unit('273.15 K')) returns -1 instead of 0.; src/type/unit/Unit.js:634-636 Unit.prototype.equals compares this.value and other.value directly, so math.unit('0 degC').equals(math.unit('273.15 K')) returns false.; take a different approach | - |
| 2026-12-23 06:49:18 +00:00 | mathjs | gatekeeper | saved a lesson for reported-bug-2518 | - |
| 2026-12-23 06:49:18 +00:00 | mathjs | gatekeeper | handed reported-bug-2518 from gatekeeper to coder: this is the same change as try 1, which failed because: src/function/relational/compareNatural.js:127-130 compares x.value and y.value directly for equalBase units, so math.compareNatural(math.unit('0 degC'), math.unit('273.15 K')) returns -1 instead of 0.; src/type/unit/Unit.js:634-636 Unit.prototype.equals compares this.value and other.value directly, so math.unit('0 degC').equals(math.unit('273.15 K')) returns false.; take a different approach | - |
| 2026-12-23 06:49:18 +00:00 | mathjs | coder | started code for reported-bug-2518 attempt 3 | - |
| 2026-12-23 06:50:02 +00:00 | mathjs | triage | triage sorted 5 bug reports for josdejong/mathjs | - |
| 2026-12-23 06:50:16 +00:00 | mathjs | triage | triage sorted 4 bug reports for josdejong/mathjs | - |
| 2026-12-23 06:50:16 +00:00 | mathjs | triage | triage finished for josdejong/mathjs | - |
| 2026-12-23 06:53:56 +00:00 | mathjs | coder | finished code for reported-bug-2518 attempt 3 | - |
| 2026-12-23 06:53:56 +00:00 | mathjs | coder | handed reported-bug-2518 from coder to gatekeeper: step code | - |
| 2026-12-23 06:53:56 +00:00 | mathjs | gatekeeper | started guard for reported-bug-2518 attempt 3 | - |
| 2026-12-23 06:53:56 +00:00 | mathjs | gatekeeper | finished guard for reported-bug-2518 attempt 3 | - |
| 2026-12-23 06:53:56 +00:00 | mathjs | gatekeeper | started test for reported-bug-2518 attempt 3 | - |
| 2026-12-23 06:55:44 +00:00 | mathjs | gatekeeper | finished test for reported-bug-2518 attempt 3 | - |
| 2026-12-23 06:55:44 +00:00 | mathjs | reviewer | started review for reported-bug-2518 attempt 3 | - |
| 2026-12-23 06:57:32 +00:00 | mathjs | reviewer | repeated reviewer on main: Model stream stalled: Model provider sarvam sent no first byte of its streamed answer within 60 s (firstByteTimeoutMs). Send the turn again, or pick another model. To wait longer, raise firstByteTi... | - |
| 2026-12-23 06:57:42 +00:00 | mathjs | reviewer | failed review for reported-bug-2518 attempt 3: review not available: fetch failed | - |
| 2026-12-23 06:57:42 +00:00 | mathjs | reviewer | handed reported-bug-2518 from reviewer to gatekeeper: step review | - |
| 2026-12-23 06:57:42 +00:00 | mathjs | gatekeeper | started push for reported-bug-2518 attempt 3 | - |
| 2026-12-23 06:57:47 +00:00 | mathjs | gatekeeper | finished push for reported-bug-2518 attempt 3 | - |
| 2026-12-23 06:57:47 +00:00 | mathjs | gatekeeper | started pr for reported-bug-2518 attempt 3 | - |
| 2026-12-23 06:57:49 +00:00 | mathjs | gatekeeper | finished pr for reported-bug-2518 attempt 3 | https://github.com/rajj28/mathjs/pull/8 |
| 2026-12-23 06:57:49 +00:00 | mathjs | gatekeeper | started gate for reported-bug-2518 attempt 3 | - |
| 2026-12-23 06:57:50 +00:00 | mathjs | gatekeeper | started pull-request scan | - |
| 2026-12-23 06:58:31 +00:00 | mathjs | gatekeeper | finished pull-request scan: success | - |
| 2026-12-23 06:58:42 +00:00 | mathjs | gatekeeper | finished gate for reported-bug-2518 attempt 3 | https://github.com/rajj28/mathjs/pull/8 |
| 2026-12-23 06:58:42 +00:00 | mathjs | gatekeeper | started merge for reported-bug-2518 attempt 3 | - |
| 2026-12-23 06:58:46 +00:00 | mathjs | gatekeeper | finished merge for reported-bug-2518 attempt 3 | https://github.com/rajj28/mathjs/pull/8 |
| 2026-12-23 06:58:46 +00:00 | mathjs | gatekeeper | merged reported-bug-2518 | https://github.com/rajj28/mathjs/pull/8 |
| 2026-12-23 06:58:46 +00:00 | mathjs | gatekeeper | handed reported-bug-2518 from gatekeeper to dispatcher: merged | - |
| 2026-12-23 06:58:46 +00:00 | mathjs | gatekeeper | saved a lesson for reported-bug-2518 | - |
| 2026-12-23 06:58:46 +00:00 | mathjs | dispatcher | handed reported-bug-2967 from dispatcher to investigator: Reported bug 2967: tanh and coth return NaN for large complex numbers | - |
| 2026-12-23 06:58:46 +00:00 | mathjs | investigator | started investigate for reported-bug-2967 attempt 1 | - |
| 2026-12-23 06:58:47 +00:00 | mathjs | investigator | started cause-scout for reported-bug-2967 attempt 1 | - |
| 2026-12-23 06:58:47 +00:00 | mathjs | investigator | started location-scout for reported-bug-2967 attempt 1 | - |
| 2026-12-23 06:59:01 +00:00 | mathjs | investigator | finished location-scout for reported-bug-2967 attempt 1: Complex hyperbolic functions are not implemented in mathjs; they are inherited from the complex.js package, which lacks the large-argument asymptotic handling (tanh -> sign(re), coth -> sign(re))... | - |
| 2026-12-23 06:59:01 +00:00 | mathjs | investigator | finished cause-scout for reported-bug-2967 attempt 1: mathjs has no Complex tanh/coth implementation of its own and relies on complex.js, which uses an unguarded exp(2z) formula that overflows for |re| > ~355, producing NaN instead of the asymptotic ±1. | - |
| 2026-12-23 06:59:01 +00:00 | mathjs | investigator | started lead for reported-bug-2967 attempt 1 | - |
| 2026-12-23 06:59:13 +00:00 | mathjs | investigator | finished lead for reported-bug-2967 attempt 1: mathjs has no Complex tanh/coth implementation of its own and delegates to complex.js, which uses an unguarded exp(2z) formula that overflows for |re| > ~355, producing NaN instead of the... | - |
| 2026-12-23 06:59:13 +00:00 | mathjs | investigator | finished investigate for reported-bug-2967 attempt 1 | - |
| 2026-12-23 06:59:13 +00:00 | mathjs | investigator | handed reported-bug-2967 from investigator to coder: step investigate | - |
| 2026-12-23 06:59:13 +00:00 | mathjs | coder | started code for reported-bug-2967 attempt 1 | - |
| 2026-12-23 07:00:02 +00:00 | mathjs | coder | finished code for reported-bug-2967 attempt 1 | - |
| 2026-12-23 07:00:02 +00:00 | mathjs | coder | handed reported-bug-2967 from coder to gatekeeper: step code | - |
| 2026-12-23 07:00:02 +00:00 | mathjs | gatekeeper | started guard for reported-bug-2967 attempt 1 | - |
| 2026-12-23 07:00:02 +00:00 | mathjs | gatekeeper | finished guard for reported-bug-2967 attempt 1 | - |
| 2026-12-23 07:00:02 +00:00 | mathjs | gatekeeper | started test for reported-bug-2967 attempt 1 | - |
| 2026-12-23 07:01:49 +00:00 | mathjs | gatekeeper | finished test for reported-bug-2967 attempt 1 | - |
| 2026-12-23 07:01:49 +00:00 | mathjs | reviewer | started review for reported-bug-2967 attempt 1 | - |
| 2026-12-23 07:03:43 +00:00 | mathjs | reviewer | failed review for reported-bug-2967 attempt 1: The tanh/coth fix is correct, but the same complex.js overflow still makes sech and csch return NaN for large complex real parts. | - |
| 2026-12-23 07:03:43 +00:00 | mathjs | gatekeeper | saved a lesson for reported-bug-2967 | - |
| 2026-12-23 07:03:43 +00:00 | mathjs | gatekeeper | handed reported-bug-2967 from gatekeeper to coder: src/function/trigonometry/sech.js:34 delegates Complex to complex.js sech(), which overflows: math.sech(math.complex(1000, 1)) returns NaN instead of 0 (same root cause as tanh/coth).; src/function/trigonometry/csch.js:34 delegates Complex to complex.js csch(), which overflows: math.csch(math.complex(1000, 1)) returns NaN instead of 0 (same root cause as tanh/coth). | - |
| 2026-12-23 07:03:43 +00:00 | mathjs | coder | started code for reported-bug-2967 attempt 2 | - |
| 2026-12-23 07:06:12 +00:00 | mathjs | coder | finished code for reported-bug-2967 attempt 2 | - |
| 2026-12-23 07:06:12 +00:00 | mathjs | coder | handed reported-bug-2967 from coder to gatekeeper: step code | - |
| 2026-12-23 07:06:12 +00:00 | mathjs | gatekeeper | started guard for reported-bug-2967 attempt 2 | - |
| 2026-12-23 07:06:12 +00:00 | mathjs | gatekeeper | finished guard for reported-bug-2967 attempt 2 | - |
| 2026-12-23 07:06:12 +00:00 | mathjs | gatekeeper | started test for reported-bug-2967 attempt 2 | - |
| 2026-12-23 07:07:58 +00:00 | mathjs | gatekeeper | finished test for reported-bug-2967 attempt 2 | - |
| 2026-12-23 07:07:58 +00:00 | mathjs | reviewer | started review for reported-bug-2967 attempt 2 | - |
| 2026-12-23 07:09:31 +00:00 | mathjs | reviewer | failed review for reported-bug-2967 attempt 2: The guard fixes the reported tanh/coth cases but drops NaN/Infinity imaginary parts and leaves the same complex.js overflow in sech/csch. | - |
| 2026-12-23 07:09:31 +00:00 | mathjs | reviewer | handed reported-bug-2967 from reviewer to gatekeeper: step review | - |
| 2026-12-23 07:09:31 +00:00 | mathjs | gatekeeper | started push for reported-bug-2967 attempt 2 | - |
| 2026-12-23 07:09:33 +00:00 | mathjs | gatekeeper | finished push for reported-bug-2967 attempt 2 | - |
| 2026-12-23 07:09:33 +00:00 | mathjs | gatekeeper | started pr for reported-bug-2967 attempt 2 | - |
| 2026-12-23 07:09:35 +00:00 | mathjs | gatekeeper | finished pr for reported-bug-2967 attempt 2 | https://github.com/rajj28/mathjs/pull/9 |
| 2026-12-23 07:09:35 +00:00 | mathjs | gatekeeper | started gate for reported-bug-2967 attempt 2 | - |
| 2026-12-23 07:09:36 +00:00 | mathjs | gatekeeper | started pull-request scan | - |
| 2026-12-23 07:10:12 +00:00 | mathjs | gatekeeper | finished pull-request scan: success | - |
| 2026-12-23 07:10:23 +00:00 | mathjs | gatekeeper | finished gate for reported-bug-2967 attempt 2 | https://github.com/rajj28/mathjs/pull/9 |
| 2026-12-23 07:10:23 +00:00 | mathjs | gatekeeper | started merge for reported-bug-2967 attempt 2 | - |
| 2026-12-23 07:10:27 +00:00 | mathjs | gatekeeper | finished merge for reported-bug-2967 attempt 2 | https://github.com/rajj28/mathjs/pull/9 |
| 2026-12-23 07:10:27 +00:00 | mathjs | gatekeeper | merged reported-bug-2967 | https://github.com/rajj28/mathjs/pull/9 |
| 2026-12-23 07:10:27 +00:00 | mathjs | gatekeeper | handed reported-bug-2967 from gatekeeper to dispatcher: merged | - |
| 2026-12-23 07:10:27 +00:00 | mathjs | gatekeeper | saved a lesson for reported-bug-2967 | - |
| 2026-12-23 07:10:27 +00:00 | mathjs | dispatcher | handed reported-bug-3839 from dispatcher to investigator: Reported bug 3839: shape mismatch error names the wrong dimension | - |
| 2026-12-23 07:10:27 +00:00 | mathjs | investigator | started investigate for reported-bug-3839 attempt 1 | - |
| 2026-12-23 07:10:29 +00:00 | mathjs | investigator | started cause-scout for reported-bug-3839 attempt 1 | - |
| 2026-12-23 07:10:29 +00:00 | mathjs | investigator | started location-scout for reported-bug-3839 attempt 1 | - |
| 2026-12-23 07:10:49 +00:00 | mathjs | investigator | finished location-scout for reported-bug-3839 attempt 1: Dimension index used in the error message is the argument's rank rather than the aligned dimension index `n`; the same wrong output is baked into docs/datatypes/matrices.md and into the skip list... | - |
| 2026-12-23 07:10:58 +00:00 | mathjs | investigator | finished cause-scout for reported-bug-3839 attempt 1: Copy/paste of the rank variable `dim` into the error string in checkBroadcastingRules; the per-dimension index (`j`/`n`) computed in the same loop was never used in the message, so every mismatch... | - |
| 2026-12-23 07:10:58 +00:00 | mathjs | investigator | started lead for reported-bug-3839 attempt 1 | - |
| 2026-12-23 07:11:15 +00:00 | mathjs | investigator | finished lead for reported-bug-3839 attempt 1: The rank variable `dim` was copied into the error string in checkBroadcastingRules; the per-dimension index `n` computed in the same loop was never used in the message, so all mismatches are... | - |
| 2026-12-23 07:11:15 +00:00 | mathjs | investigator | finished investigate for reported-bug-3839 attempt 1 | - |
| 2026-12-23 07:11:15 +00:00 | mathjs | investigator | handed reported-bug-3839 from investigator to coder: step investigate | - |
| 2026-12-23 07:11:15 +00:00 | mathjs | coder | started code for reported-bug-3839 attempt 1 | - |
| 2026-12-23 07:12:48 +00:00 | mathjs | coder | finished code for reported-bug-3839 attempt 1 | - |
| 2026-12-23 07:12:48 +00:00 | mathjs | coder | handed reported-bug-3839 from coder to gatekeeper: step code | - |
| 2026-12-23 07:12:48 +00:00 | mathjs | gatekeeper | started guard for reported-bug-3839 attempt 1 | - |
| 2026-12-23 07:12:48 +00:00 | mathjs | gatekeeper | finished guard for reported-bug-3839 attempt 1 | - |
| 2026-12-23 07:12:48 +00:00 | mathjs | gatekeeper | started test for reported-bug-3839 attempt 1 | - |
| 2026-12-23 07:14:38 +00:00 | mathjs | gatekeeper | finished test for reported-bug-3839 attempt 1 | - |
| 2026-12-23 07:14:38 +00:00 | mathjs | reviewer | started review for reported-bug-3839 attempt 1 | - |
| 2026-12-23 07:15:00 +00:00 | mathjs | reviewer | failed review for reported-bug-3839 attempt 1: The code fix is correct, but the stale error text in the docs and the docs-examples skip list were left untouched, so the documented message now contradicts the code. | - |
| 2026-12-23 07:15:00 +00:00 | mathjs | gatekeeper | saved a lesson for reported-bug-3839 | - |
| 2026-12-23 07:15:00 +00:00 | mathjs | gatekeeper | handed reported-bug-3839 from gatekeeper to coder: docs/datatypes/matrices.md:178 still documents 'dimension 1' for math.add([[1],[2],[3]], [[4],[5]]); with this fix the code emits 'dimension 0' (shapes (3,1) vs (2,1) mismatch at index 0).; test/node-tests/docs-examples.test.js:47-48 still skips both broadcasting examples with the TODO 'check these two again once the dimension in the broadcasting error is fixed (see #3839)'; the fix landed without un-skipping them, so the wrong doc text is never caught. | - |
| 2026-12-23 07:15:00 +00:00 | mathjs | coder | started code for reported-bug-3839 attempt 2 | - |
| 2026-12-23 07:15:25 +00:00 | mathjs | coder | finished code for reported-bug-3839 attempt 2 | - |
| 2026-12-23 07:15:25 +00:00 | mathjs | coder | handed reported-bug-3839 from coder to gatekeeper: step code | - |
| 2026-12-23 07:15:25 +00:00 | mathjs | gatekeeper | started guard for reported-bug-3839 attempt 2 | - |
| 2026-12-23 07:15:25 +00:00 | mathjs | gatekeeper | failed guard for reported-bug-3839 attempt 2: this is the same change as try 1, which failed because: docs/datatypes/matrices.md:178 still documents 'dimension 1' for math.add([[1],[2],[3]], [[4],[5]]); with this fix the code emits 'dimension 0' (shapes (3,1) vs (2,1) mismatch at index 0).; test/node-tests/docs-examples.test.js:47-48 still skips both broadcasting examples with the TODO 'check these two again once the dimension in the broadcasting error is fixed (see #3839)'; the fix landed without un-skipping them, so the wrong doc text is never caught.; take a different approach | - |
| 2026-12-23 07:15:25 +00:00 | mathjs | gatekeeper | saved a lesson for reported-bug-3839 | - |
| 2026-12-23 07:15:25 +00:00 | mathjs | gatekeeper | handed reported-bug-3839 from gatekeeper to coder: this is the same change as try 1, which failed because: docs/datatypes/matrices.md:178 still documents 'dimension 1' for math.add([[1],[2],[3]], [[4],[5]]); with this fix the code emits 'dimension 0' (shapes (3,1) vs (2,1) mismatch at index 0).; test/node-tests/docs-examples.test.js:47-48 still skips both broadcasting examples with the TODO 'check these two again once the dimension in the broadcasting error is fixed (see #3839)'; the fix landed without un-skipping them, so the wrong doc text is never caught.; take a different approach | - |
| 2026-12-23 07:15:25 +00:00 | mathjs | coder | started code for reported-bug-3839 attempt 3 | - |
| 2026-12-23 07:17:00 +00:00 | mathjs | coder | finished code for reported-bug-3839 attempt 3 | - |
| 2026-12-23 07:17:00 +00:00 | mathjs | coder | handed reported-bug-3839 from coder to gatekeeper: step code | - |
| 2026-12-23 07:17:00 +00:00 | mathjs | gatekeeper | started guard for reported-bug-3839 attempt 3 | - |
| 2026-12-23 07:17:00 +00:00 | mathjs | gatekeeper | finished guard for reported-bug-3839 attempt 3 | - |
| 2026-12-23 07:17:00 +00:00 | mathjs | gatekeeper | started test for reported-bug-3839 attempt 3 | - |
| 2026-12-23 07:18:48 +00:00 | mathjs | gatekeeper | finished test for reported-bug-3839 attempt 3 | - |
| 2026-12-23 07:18:48 +00:00 | mathjs | reviewer | started review for reported-bug-3839 attempt 3 | - |
| 2026-12-23 08:01:09 +00:00 | shift | supervisor | The night was started again by hand and continues. The supervisor before it was killed; its last entry was at 2026-12-23T06:41:11.201Z. | - |
| 2026-12-23 08:01:09 +00:00 | shift | supervisor | The crew was restarted automatically (process 1070, restart 2 of this night). | - |
| 2026-12-23 08:01:12 +00:00 | shift | dispatcher | shift resumed after a restart | - |
| 2026-12-23 08:01:12 +00:00 | mathjs | dispatcher | crew resumed after a restart | - |
| 2026-12-23 08:01:13 +00:00 | mathjs | dispatcher | handed reported-bug-3839 from dispatcher to investigator: Reported bug 3839: shape mismatch error names the wrong dimension | - |
| 2026-12-23 08:01:13 +00:00 | mathjs | reviewer | started review for reported-bug-3839 attempt 3 | - |
| 2026-12-23 08:03:05 +00:00 | mathjs | reviewer | failed review for reported-bug-3839 attempt 3: The dimension formula is right, but the fix is incomplete: the docs-examples skip list for #3839 was left stale. | - |
| 2026-12-23 08:03:05 +00:00 | mathjs | reviewer | handed reported-bug-3839 from reviewer to gatekeeper: step review | - |
| 2026-12-23 08:03:05 +00:00 | mathjs | gatekeeper | started push for reported-bug-3839 attempt 3 | - |
| 2026-12-23 08:03:07 +00:00 | mathjs | gatekeeper | finished push for reported-bug-3839 attempt 3 | - |
| 2026-12-23 08:03:07 +00:00 | mathjs | gatekeeper | started pr for reported-bug-3839 attempt 3 | - |
| 2026-12-23 08:03:09 +00:00 | mathjs | gatekeeper | finished pr for reported-bug-3839 attempt 3 | https://github.com/rajj28/mathjs/pull/10 |
| 2026-12-23 08:03:09 +00:00 | mathjs | gatekeeper | started gate for reported-bug-3839 attempt 3 | - |
| 2026-12-23 08:03:10 +00:00 | mathjs | gatekeeper | started pull-request scan | - |
| 2026-12-23 08:03:51 +00:00 | mathjs | gatekeeper | finished pull-request scan: success | - |
| 2026-12-23 08:03:51 +00:00 | mathjs | gatekeeper | finished gate for reported-bug-3839 attempt 3 | https://github.com/rajj28/mathjs/pull/10 |
| 2026-12-23 08:03:51 +00:00 | mathjs | gatekeeper | started merge for reported-bug-3839 attempt 3 | - |
| 2026-12-23 08:03:55 +00:00 | mathjs | gatekeeper | finished merge for reported-bug-3839 attempt 3 | https://github.com/rajj28/mathjs/pull/10 |
| 2026-12-23 08:03:55 +00:00 | mathjs | gatekeeper | merged reported-bug-3839 | https://github.com/rajj28/mathjs/pull/10 |
| 2026-12-23 08:03:55 +00:00 | mathjs | gatekeeper | handed reported-bug-3839 from gatekeeper to dispatcher: merged | - |
| 2026-12-23 08:03:55 +00:00 | mathjs | gatekeeper | saved a lesson for reported-bug-3839 | - |
| 2026-12-23 08:03:55 +00:00 | mathjs | dispatcher | handed reported-bug-3726 from dispatcher to investigator: Reported bug 3726: and, bitAnd and nullish crash in the parser when an argument is missing | - |
| 2026-12-23 08:03:55 +00:00 | mathjs | investigator | started investigate for reported-bug-3726 attempt 1 | - |
| 2026-12-23 08:03:57 +00:00 | mathjs | investigator | started cause-scout for reported-bug-3726 attempt 1 | - |
| 2026-12-23 08:03:57 +00:00 | mathjs | investigator | started location-scout for reported-bug-3726 attempt 1 | - |
| 2026-12-23 08:04:14 +00:00 | mathjs | investigator | finished location-scout for reported-bug-3726 attempt 1: Short-circuiting rawArgs transforms bypass the typed-function arity check by compiling arguments themselves, but never validate the argument count first; the same missing guard exists in the... | - |
| 2026-12-23 08:04:16 +00:00 | mathjs | investigator | finished cause-scout for reported-bug-3726 attempt 1: Missing arity guard in the rawArgs transform wrappers: they short-circuit on the first argument and then unconditionally compile args[1], instead of validating args.length and delegating to the... | - |
| 2026-12-23 08:04:16 +00:00 | mathjs | investigator | started lead for reported-bug-3726 attempt 1 | - |
| 2026-12-23 08:04:25 +00:00 | mathjs | investigator | finished lead for reported-bug-3726 attempt 1: Missing arity guard in the rawArgs transform wrappers: they compile args[1] unconditionally instead of validating args.length and delegating to the typed function (which enforces the minimum... | - |
| 2026-12-23 08:04:25 +00:00 | mathjs | investigator | finished investigate for reported-bug-3726 attempt 1 | - |
| 2026-12-23 08:04:25 +00:00 | mathjs | investigator | handed reported-bug-3726 from investigator to coder: step investigate | - |
| 2026-12-23 08:04:25 +00:00 | mathjs | coder | started code for reported-bug-3726 attempt 1 | - |
| 2026-12-23 08:05:00 +00:00 | mathjs | coder | finished code for reported-bug-3726 attempt 1 | - |
| 2026-12-23 08:05:00 +00:00 | mathjs | coder | handed reported-bug-3726 from coder to gatekeeper: step code | - |
| 2026-12-23 08:05:01 +00:00 | mathjs | dispatcher | started branch scan | - |
| 2026-12-23 08:06:12 +00:00 | mathjs | dispatcher | finished branch scan: success, settled in 5.00 s | - |
| 2026-12-23 08:06:13 +00:00 | mathjs | dispatcher | crew stopped: STOP file found | - |
| 2026-12-23 08:06:13 +00:00 | mathjs | dispatcher | handed work from dispatcher to night-editor: merged 3, needsYou 0 | - |
| 2026-12-23 08:06:13 +00:00 | mathjs | dispatcher | finished target mathjs (merged 3, needs you 0) | - |
| 2026-12-23 08:06:13 +00:00 | shift | dispatcher | shift finished: STOP file found | - |
| 2026-12-23 08:06:13 +00:00 | shift | supervisor | The crew process ended with exit code 0 after 5 min 4 s. | - |
| 2026-12-23 08:06:13 +00:00 | shift | supervisor | The night is finished: STOP file found. | - |
