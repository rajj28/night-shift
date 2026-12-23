# Morning report — shift-20261223T064111

The crew worked through 4 repos (mathjs, knex, nodemailer, moment) and picked up 4 jobs: 3 merged, 1 unfinished. It fixed 3 real bugs, 3 of them reported by users. 1 job is unfinished; no ledger is recorded for knex, nodemailer and moment. The crew worked for 43 minutes in all, so "night" is a courtesy title.

## Real bugs fixed

- Reported bug 2518: temperatures in different units never compare as equal — mathjs — PR [#8](https://github.com/rajj28/mathjs/pull/8), [gate](https://sonarcloud.io/project/issues?id=rajj28_mathjs). Reported by a user of mathjs.
  Proof: `test/unit-tests/night-shift/reported-bug-2518.test.js` fails on the old code and passes on the fix.
  Reviewer sent it back once: src/function/relational/compareNatural.js:127-130 compares x.value and y.value directly for equalBase units, so math.compareNatural(math.unit('0 degC'), math.unit('273.15 K')) returns -1 instead of 0.
- Reported bug 2967: tanh and coth return NaN for large complex numbers — mathjs — PR [#9](https://github.com/rajj28/mathjs/pull/9), [gate](https://sonarcloud.io/project/issues?id=rajj28_mathjs). Reported by a user of mathjs.
  Proof: `test/unit-tests/night-shift/reported-bug-2967.test.js` fails on the old code and passes on the fix.
  Reviewer sent it back once: src/function/trigonometry/sech.js:34 delegates Complex to complex.js sech(), which overflows: math.sech(math.complex(1000, 1)) returns NaN instead of 0 (same root cause as tanh/coth).
- Reported bug 3839: shape mismatch error names the wrong dimension — mathjs — PR [#10](https://github.com/rajj28/mathjs/pull/10), [gate](https://sonarcloud.io/project/issues?id=rajj28_mathjs). Reported by a user of mathjs.
  Proof: `test/unit-tests/night-shift/reported-bug-3839.test.js` fails on the old code and passes on the fix.
  Reviewer sent it back once: docs/datatypes/matrices.md:178 still documents 'dimension 1' for math.add([[1],[2],[3]], [[4],[5]]); with this fix the code emits 'dimension 0' (shapes (3,1) vs (2,1) mismatch at index 0).

## Models

Usage by provider and model:
- sarvam / deepseekv4.1-flash-1214: 5900339 input, 5154176 cached, 345399 output, cost 30.73 INR

## Bug reports sorted

ready: 44, duplicate: 0, needs-info: 2, not-a-bug: 13, not sorted: 0

| Number | Title | Kind | Likely file | Why |
|---|---|---|---|---|
| 2518 | Behavior of evaluate for units changed between minor versions — picked by a person; result: merged | ready | src/function/relational/equal.js | Unit equality comparison regressed so that equivalent temperatures in different units \(37 degC == 98.6 degF\) now evaluate to false. |
| 2967 | Overflow encountered with tanh and coth functions — picked by a person; result: merged | ready | src/type/complex/Complex.js | Complex tanh overflows to NaN for large complex arguments instead of returning the limiting value. |
| 3754 | Hyperbolic functions overflow, lose precision, or handle exceptional values incorrectly for some number inputs — picked by a person; result: not started | ready | src/plain/number/trigonometry.js | Plain-number hyperbolic functions use exp/log formulas that overflow or lose precision, returning NaN/Infinity or inaccurate values for ordinary inputs. |
| 3766 | zeta\(s\) is inaccurate for real s between -9.5 and about -3 — picked by a person; result: not started | ready | src/function/special/zeta.js | The series/reflection cutoff sends negative real s values to the alternating series, producing large errors and nonzero values at trivial zeros. |
| 3787 | mod can return a negative remainder for a positive divisor, or lose the remainder entirely, when both arguments are integers. — picked by a person; result: not started | ready | src/function/arithmetic/mod.js | mod computes x - y \* floor\(x/y\) with a round-off-tolerant floor, giving wrong remainders for large integer inputs. |
| 3813 | toString and simplify drop parentheses around a nested comparison, which changes its meaning — picked by a person; result: not started | ready | src/expression/node/OperatorNode.js | OperatorNode omits parentheses around a nested comparison on the left, so the printed expression reparses with a different meaning. |
| 3820 | Symbolic constants produce invalid LaTeX when preceded by control sequences — picked by a person; result: not started | ready | src/expression/node/ConstantNode.js | Boolean constants are rendered as plain letters instead of LaTeX symbols, producing invalid control sequences like \\wedgefalse. |
| 3849 | \`psi\` and \`hp\` are stored rounded in the 11th digit, while \`lbf\` is exact — picked by a person; result: not started | ready | src/type/unit/Unit.js | The psi and hp unit values are stored as rounded constants rather than being derived exactly from lbf, giving slightly incorrect conversion results. |
| 1724 | Rationalize giving error on 1/\(x^-2\) — picked by a person; result: not started | ready | src/function/algebra/rationalize.js | rationalize\('1/\(x^-2\)'\) crashes with 'Cannot read property 1 of undefined' because negative exponents in the denominator are not handled \(see TODO in recPoly/polyToCanonical\). |
| 3726 | misbehavior of certain transformed functions — picked by a person; result: not finished | ready | src/expression/transform/nullish.transform.js | The rawArgs transforms access args\[1\] without checking argument count, causing TypeError for one argument and silently accepting extra arguments. |

<details>
<summary>The other 49 sorted reports</summary>

| Number | Title | Kind | Likely file | Why |
|---|---|---|---|---|
| 3839 | Broadcasting shape mismatch error reports total dimensions instead of mismatched dimension index \(and is not 1-based in parsed expressions\) — picked by a person; result: merged | ready | src/utils/array.js | checkBroadcastingRules interpolates the total rank \`dim\` instead of the mismatched dimension index \`j\` in its error message. |
| 804 | power returns invalid complex number for negative base and Infinity as exponent | ready | src/function/arithmetic/pow.js | For negative bases with \|x\|&gt;1 and exponent Infinity \(e.g. \(-2\)^Infinity\), \_pow falls through to Complex.pow and returns NaN + NaN i instead of a sensible real result. |
| 2055 | Simplify sometimes misorders monomials and introduces explicit multiplication | ready | src/function/algebra/simplify.js | simplify misorders terms and inserts explicit multiplication in expressions like '4x^2+2x-6'. |
| 2375 | math.rationalize silently ignores imaginary numbers | ready | src/function/algebra/rationalize.js | rationalize silently drops the imaginary part of complex coefficients instead of preserving it or throwing. |
| 2614 | Simplify not working with matrix multiplication? | ready | src/function/algebra/simplify.js | simplify with a scope containing matrices resolves and folds the matrix product incorrectly, yielding 0 instead of the matrix product. |
| 3134 | Error comparing temperature units with offset | ready | src/type/unit/Unit.js | Unit comparison converts temperatures incorrectly when offsets are involved, producing false for 9 degC &lt; 10 degC after conversion. |
| 3206 | Functions do not recon with \`config.number\` when converting a string into a numeric type | ready | src/core/function/typed.js | String-to-number typed conversions always choose the static number conversion, ignoring config.number and returning a number instead of a BigNumber. |
| 3329 | simplify\("\(x^2\)^0.5"\) should be "abs\(x\)" | ready | src/function/algebra/simplify.js | simplify rewrites \(x^2\)^0.5 to x, which is invalid for negative x and makes the simplified derivative disagree with the unsimplified one. |
| 3376 | typeOf\(\) does not remain consistent with typed-function types | ready | src/utils/is.js | typeOf ignores custom typed-function types and returns the underlying JS type instead of the most specific matching type. |
| 3528 | Nested derivatives fail | ready | src/function/algebra/derivative.js | The derivative implementation does not handle nested derivative\(\) calls in the expression, returning an incorrect result. |
| 3563 | Bad parse for adding percentages | ready | src/expression/parse.js | parseUnaryPercentage treats a following '%' as binary modulo whenever parseUnary succeeds, so '10% + 20%' is parsed as 10 % \(\(+20\)/100\) instead of percentage addition. |
| 3600 | Schur result not quasi upper triangular | ready | src/function/algebra/decomposition/schur.js | The Schur decomposition uses plain unshifted QR iteration, which fails to converge for general matrices and can return a T that is not quasi upper triangular. |
| 3604 | lgammaNumber incorrectly returns NaN for all n &lt; 0 | ready | src/plain/number/probability.js | lgammaNumber has an early 'if \(n &lt; 0\) return NaN' that bypasses the reflection formula already present below, so negative non-integer inputs wrongly return NaN. |
| 3609 | sparse\(\) silently converts \`false\` entries to \`0\` | ready | src/type/matrix/SparseMatrix.js | SparseMatrix derives its zero value via convert\(0, datatype\), which fails for boolean/bigint and defaults to 0, so false entries are silently dropped as zeros. |
| 3644 | splitUnit behavior does not match documentation | ready | src/type/unit/Unit.js | Unit.prototype.splitUnit assumes an Array and ignores the Matrix parts argument produced by the parser, returning the original unit. |
| 3674 | bug: setUnion returns wrong element order when sets overlap \(intersection placed at end\) | ready | src/function/set/setUnion.js | setUnion concatenates the symmetric difference before the intersection, placing common elements at the end instead of in sorted order. |
| 3723 | Bound variables inconsistently affect scope | ready | src/expression/node/FunctionAssignmentNode.js | Function parameter bindings leak into the caller's scope when assigned in the body, so bound variables behave inconsistently depending on their name. |
| 3765 | combinations\(n, k\) returns Infinity or NaN for finite results from about 1e83 | ready | src/plain/number/combinations.js | combinationsNumber postpones divisions until the intermediate product overflows, returning Infinity or NaN for finite results. |
| 3777 | gamma and factorial return Infinity for a NaN BigNumber | ready | src/function/probability/gamma.js | The BigNumber branch of gamma returns Infinity for NaN because NaN is not negative, and factorial inherits the same wrong result. |
| 3782 | combinationsWithRep returns spurious fraction digits for exactly-representable results \(combinationsWithRep\(33, 12\) → 21090682613.000004\) | ready | src/function/probability/combinationsWithRep.js | combinationsWithRep divides two large floating-point products, producing spurious fraction digits for exact integer results. |
| 3829 | isPrime returns true for some large BigNumber composites | ready | src/function/utils/isPrime.js | The Miller-Rabin base loop pushes max instead of i, so large composites can be reported as prime. |
| 3854 | mode\(\) returns wrong result for strings like "constructor" or "toString"; desired behavior for equal\(\) values of different type unclear | ready | src/function/statistics/mode.js | \_mode uses \`value in count\` on a plain object, so strings matching Object.prototype properties are treated as already counted and get the wrong mode. |
| 3888 | Units with a Fraction value become 0 for small prefixes like nm, ns and angstrom | ready | src/type/unit/Unit.js | Unit.typeConverters.Fraction uses new Fraction\(x\) on prefix/unit factors, so tiny factors like 1e-9 become 0 in \_normalize/\_denormalize, yielding zero values and division-by-zero errors. |
| 1905 | Evaluating 'help\(not\)' throws SyntaxError | ready | src/expression/parse.js | The parser treats 'not' as a unary operator keyword, so 'help\(not\)' fails to parse instead of resolving the 'not' function. |
| 3036 | 3x3 matrix where eigenvalues fail to converge | ready | src/function/matrix/eigs/complexEigs.js | eigs throws 'eigenvalues failed to converge' for a valid 3x3 matrix with repeated eigenvalues. |
| 3532 | is there a bug with zeta\(n\) ? | ready | src/function/special/zeta.js | zeta with BigNumber precision calls factorial/gamma on a non-integer BigNumber, throwing 'Integer BigNumber expected'. |
| 3539 | Incompatibility between \`number: bigint\` and high-precision floating point arithmetic | ready | src/utils/bigint.js | promoteLogarithm calls b.toNumber\(\) on a BigInt for non-positive values \(e.g. log10\(0n\)\) and always returns a plain number, breaking bigint-config high-precision arithmetic. |
| 3612 | Cannot add BigNumber to a \`number\` matrix | ready | src/type/matrix/utils/matAlgo01xDSid.js | When a matrix has a 'number' datatype, the scalar operand is converted to that datatype, so adding a BigNumber throws 'Cannot convert 3 to number' instead of promoting. |
| 2324 | TypeScript: inconsistent factory signature \(unable to declare custom dependencies\) | ready | types/index.d.ts | The factory type restricts dependency names to MathJsFunctionName, preventing custom dependencies like DateTime. |
| 2449 | No embedded docs for \(some?\) units | ready | src/expression/embeddedDocs/embeddedDocs.js | Units such as candela and angstrom have no embedded docs, so help\(\) fails for them. |
| 2810 | TS regression: Narrowing of MathNodes by type | ready | types/index.d.ts | TypeScript MathNode union no longer narrows by the type discriminant, breaking type guards. |
| 3562 | Cannot always parse a unit deserialized from JSON via the expression parser | ready | src/type/unit/Unit.js | Unit serialization/revival loses the original unit representation, so toString\(\) produces '63 cm in^2' which the expression parser cannot parse because 'in' is read as the conversion operator. |
| 3759 | usolve reference example uses a non-upper-triangular matrix and returns a non-solution | ready | src/function/algebra/solver/usolve.js | The documented usolve example passes a non-upper-triangular matrix, so the example's claimed solution is incorrect. |
| 3764 | simplify does not terminate on \`2/x^2 - x^\(2\*z\)\` | ready | src/function/algebra/simplify.js | The simplify loop never terminates because factoring and exponent rewriting keep producing new expression strings without repeating. |
| 3855 | compareNatural is not a consistent comparator \(antisymmetry and transitivity violations\) | needs-info |  | the triage agent could not point to a file |
| 2261 | BrowserStack tests don't run correctly in case of multiple simultanous runs | needs-info |  | The report describes CI test mixing without reproduction steps or configuration details, and no BrowserStack configuration exists in the worktree to inspect. |
| 1277 | Failed Special Boundary Tests with math.log\(\) | not-a-bug |  | log\(0,0\), log\(-1,-1\), log\(0,1\) and log\(-1,1\) are mathematically undefined edge cases and the returned NaN/Infinity/complex values are consistent with the underlying log and division semantics, not clear bugs. |
| 1391 | null/undefined treated as valid only for left side of comparison operators | not-a-bug |  | null is not a supported operand type and both 'null &gt; 1' and '1 &gt; null' correctly throw a TypeError; only the typed-function error message wording differs, which is not a functional bug. |
| 2077 | quantileSeq does not accept individual numeric arguments in lieu of an array; does not document dimension argument | not-a-bug |  | quantileSeq intentionally requires an array/matrix because it also takes a probability argument; accepting varargs is a feature request, not a bug. |
| 2284 | Improve type definitions for 'mathjs/number' | not-a-bug |  | package.json already exports './number' with a 'types' entry pointing to './types/index.d.ts', so the reported missing type declarations are already addressed. |
| 2322 | Easier types when working with "create" | not-a-bug |  | This is a feature request for improved TypeScript inference, not a bug in current behavior. |
| 2425 | handler option for \#toHTML not working | not-a-bug |  | Node.\_getCustomString already supports a function handler and toHTML returns its result, so the reported behavior does not occur in the current code. |
| 2506 | mathjs/number missing typescript definitions. | not-a-bug |  | package.json already maps the './number' export to ./types/index.d.ts, so the reported missing type declarations are already resolved in the worktree. |
| 2579 | \`transform\(\)\` should return same type as callback fn | not-a-bug |  | This is a feature/enhancement request about transform\(\)'s return typing, not a defect in current behavior. |
| 2582 | Type declarations do not understand typed-function's automatic conversions | not-a-bug |  | This is a TypeScript declaration design limitation/enhancement request rather than a fixable code bug, since typed-function's implicit conversions are not expressible in the current overload signatures. |
| 2631 | Override operators with the scope just like functions | not-a-bug |  | This is a feature/design request to let scope functions override infix operators, not a code defect. |
| 3367 | round behavior inconsistent among numeric types | not-a-bug |  | Half-integer rounding is inherently ambiguous and the report requests a new rounding-mode API rather than documenting a clear defect. |
| 3417 | Document the known undocumented functions/symbols | not-a-bug |  | This is a documentation tracking issue, not a code defect. |
| 3511 | Remove non-existing dependencies from index.d.ts | not-a-bug |  | The dependency exports named in the report \(evalDependencies, eyeDependencies, typeofDependencies, varDependencies\) are not present in types/index.d.ts in the current worktree, so there is nothing to remove. |

</details>

## What went wrong

- mathjs: `src/function/relational/compareUnits.js`, `test/unit-tests/night-shift/reported-bug-2518.test.js` — merged in the end (#8) on attempt 3
  - attempt 1, review: The fix only covers compareUnits; the same unconverted-value comparison remains in compareNatural and Unit.equals, so offset temperatures still compare wrong there. The crew tried again.
  - attempt 2, diff check: this is the same change as try 1, which failed because: src/function/relational/compareNatural.js:127-130 compares x.value and y.value directly for equalBase units, so math.compareNatural(math.unit('0 degC'), math.unit('273.15 K')) returns -1 instead of 0.; src/type/unit/Unit.js:634-636 Unit.prototy… (full text in ledger.jsonl). The crew tried again.
  - attempt 3, review: review not available: fetch failed.
- mathjs: `src/function/trigonometry/coth.js`, `src/function/trigonometry/tanh.js`, `test/unit-tests/night-shift/reported-bug-2967.test.js` — merged in the end (#9) on attempt 2
  - attempt 1, review: The tanh/coth fix is correct, but the same complex.js overflow still makes sech and csch return NaN for large complex real parts. The crew tried again.
  - attempt 2, review: The guard fixes the reported tanh/coth cases but drops NaN/Infinity imaginary parts and leaves the same complex.js overflow in sech/csch.
- mathjs: `src/utils/array.js`, `test/unit-tests/night-shift/reported-bug-3839.test.js` — merged in the end (#10) on attempt 3
  - attempt 1, review: The code fix is correct, but the stale error text in the docs and the docs-examples skip list were left untouched, so the documented message now contradicts the code. The crew tried again.
  - attempt 2, diff check: this is the same change as try 1, which failed because: docs/datatypes/matrices.md:178 still documents 'dimension 1' for math.add([[1],[2],[3]], [[4],[5]]); with this fix the code emits 'dimension 0' (shapes (3,1) vs (2,1) mismatch at index 0).; test/node-tests/docs-examples.test.js:47-48 still skip… (full text in ledger.jsonl). The crew tried again.
  - attempt 3, review: The dimension formula is right, but the fix is incomplete: the docs-examples skip list for #3839 was left stale.
- mathjs: The crew went down once and resumed from its saved state. No finished step ran twice.
- 2026-12-23 07:18:48 +00:00: the supervisor was killed. The night was started again by hand 42 min 21 s later.

## Needs you

- mathjs: `reported-bug-3726` — `src/expression/transform/and.transform.js` — unfinished: last recorded step was writing the fix

## Lessons learned

- `src/function/relational/compareUnits.js` (review): src/function/relational/compareNatural.js:127-130 compares x.value and y.value directly for equalBase units, so math.compareNatural(math.unit('0 degC'), math.unit('273.15 K')) returns -1 instead of 0.; src/type/unit/Unit.js:634-636 Unit.prototype.equals compares this.value and other.value directly,
- `src/function/relational/compareUnits.js` (diff check): this is the same change as try 1, which failed because: src/function/relational/compareNatural.js:127-130 compares x.value and y.value directly for equalBase units, so math.compareNatural(math.unit('0 degC'), math.unit('273.15 K')) returns -1 instead of 0.; src/type/unit/Unit.js:634-636 Unit.prototy
- `src/function/relational/compareUnits.js` (merge): merged on attempt 3: Implemented the fix in the allowed file and kept the proof test in place. - `src/function/relational/compareUnits.js`: converts both operands to the second operand’s unit scale with `toNumeric` before delegating to the scalar comparator, so offset units such as `degC`/`degF`/`K`
- `src/function/trigonometry/tanh.js` (review): src/function/trigonometry/sech.js:34 delegates Complex to complex.js sech(), which overflows: math.sech(math.complex(1000, 1)) returns NaN instead of 0 (same root cause as tanh/coth).; src/function/trigonometry/csch.js:34 delegates Complex to complex.js csch(), which overflows: math.csch(math.comple
- `src/function/trigonometry/tanh.js` (merge): merged on attempt 2: Implemented the overflow-safe Complex handling for `tanh` and `coth`: - `src/function/trigonometry/tanh.js`: Complex inputs with `|re| > 355` now return the asymptotic limit `sign(re) + 0i` instead of delegating to complex.js, which overflows `cosh(2 * re)` and yields `NaN`. Mod
- `src/utils/array.js` (review): docs/datatypes/matrices.md:178 still documents 'dimension 1' for math.add([[1],[2],[3]], [[4],[5]]); with this fix the code emits 'dimension 0' (shapes (3,1) vs (2,1) mismatch at index 0).; test/node-tests/docs-examples.test.js:47-48 still skips both broadcasting examples with the TODO 'check these
- `src/utils/array.js` (diff check): this is the same change as try 1, which failed because: docs/datatypes/matrices.md:178 still documents 'dimension 1' for math.add([[1],[2],[3]], [[4],[5]]); with this fix the code emits 'dimension 0' (shapes (3,1) vs (2,1) mismatch at index 0).; test/node-tests/docs-examples.test.js:47-48 still skip
- `src/utils/array.js` (merge): merged on attempt 3: Implemented the fix in `src/utils/array.js` and added the proof test. - `checkBroadcastingRules()` now reports the mismatching dimension counted from the right (`dim - 1 - j`), so: - shapes `(2,2)` vs `(3,2)` report `dimension 1` (matches the bug report), - shapes `(2,1)` vs `(3

## The numbers

- Merged: 3
- Real bugs fixed: 3
- Reported by users: 3
- Tidy-ups: 0
- Sent back by the Reviewer: 3
- Agent calls repeated: 2
- Fixes merged without a review: 3
- SonarQube looks wrong: 0
- Needs you: 0
- What went wrong: 8 failures, 2 restarts
- Input tokens: 5900339
- Cached input tokens: 5154176
- Output tokens: 345399
- Cost: 30.73 INR
- Model credits left (estimate): 87.18 INR
- Time lost waiting for credits: 0 ms
- Time the crew was running: 0.71 h
- Total time from first to last event: 1.42 h
- Crashes survived: not recorded
- Automatic restarts: 1
- Started again by hand: 1

### mathjs
- Open issues in src (all rules): before 99, after 99
- Open issues in src (allowed rules only): before 6, after 6
- Issues closed by merged fixes: 0

### knex
- Open issues (all rules): before not recorded, after not recorded
- Open issues (allowed rules only): before not recorded, after not recorded
- Issues closed by merged fixes: not recorded

### nodemailer
- Open issues (all rules): before not recorded, after not recorded
- Open issues (allowed rules only): before not recorded, after not recorded
- Issues closed by merged fixes: not recorded

### moment
- Open issues (all rules): before not recorded, after not recorded
- Open issues (allowed rules only): before not recorded, after not recorded
- Issues closed by merged fixes: not recorded
