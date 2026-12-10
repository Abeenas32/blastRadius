# Error analysis (Phase 4, branch A)

Gate 2 sent the project to branch A (see README, "Gate log"). This file is P4A.1–P4A.3: why cases end wrong or
`INSUFFICIENT_EVIDENCE`, what was fixed, one fix at a time, and how much each fix moved the scores.
All runs: configs A/C/D/E, model `nvidia/nemotron-3.5-bolt-e4b` (the pinned model), inside `Dockerfile.eval`.

## P4A.1 Taxonomy

Categories (from TASKS.md): retrieval, tool limit, prompt, quote mismatch, entailment.

### Run 1: before any fix (eval/results/2026-12-09T09-14-50-310Z), injected set, 17 scored cases
E: 2 verified, 15 `INSUFFICIENT_EVIDENCE` (88.2%, K5 limit is 40%).

| Cause | Category | Cases | What happened |
|---|---|---|---|
| Claims state more than their quotes show | prompt | 13 | The agent wrote "the PR changed X to Y in src/a.ts" and quoted only the new line. The judge sees only quotes + statement (invariant 4), so file names, "the PR" and the old value can never be supported. |
| Judge reads the assertion backwards | entailment | ≥ 3 | vitest prints `expected 499 to be 500` (actual first). The judge took 499 as the expected value and called correct claims contradicted. |
| Root-cause file not in validly cited evidence | quote mismatch / retrieval | 2 | inj-07, inj-15: the file was named but no valid citation came from evidence that mentions it. |

### Run 2: after the prompt fix (eval/results/2026-12-09T09-35-46-712Z), same cases
E: 11 verified, 6 `INSUFFICIENT_EVIDENCE` (35.3%).

| Case | Category | Remaining cause |
|---|---|---|
| inj-02-percent-trunc | prompt | One claim still says "changed ... from" while quoting only the new line. |
| inj-03-format-padding | entailment | Claim needs an inference from code (`String(cents)` has no padding) that the judge would not make. |
| inj-07-ca-rate | prompt | Claim mentions a file path and a "replacement" its quotes do not show. |
| inj-08-cart-merge | quote mismatch | Quote not found in the cited evidence. |
| inj-13-csv-escaped-quote | quote mismatch | Quote not found in the cited evidence. |
| inj-15-new-split | quote mismatch | Quote not found; so the root-cause file had no valid citation either. |

No wrong answer was verified in either run (verified-but-wrong 0%). Every E failure is a refusal, not a wrong claim.

## P4A.2 Fixes, one at a time, with score deltas (1 run each, injected set, 17 scored)

| # | Fix | Why (cause above) | E correct | E INSUFFICIENT | C correct | D correct |
|---|---|---|---|---|---|---|
| 0 | none | | 11.8% | 88.2% | 94.1% | 88.2% |
| 1 | Agent prompt: "each claim is judged from its quotes alone"; quote diff `-`/`+` lines; no paths/ids in statements. Judge prompt: how to read `expected A to be B` and diff markers. Invariant 4 unchanged. | prompt + entailment | 64.7% | 35.3% | 100.0% | 82.4% |
| 2 | Citation check: if a quote is not found, retry the match with all whitespace removed (truncation-marker rule kept, 8-char minimum kept). | quote mismatch (models drop indentation after a diff marker) | see README results (final run 1) | | | |

Fix 1 changes the prompt shared by C, D and E, so all three were re-scored. A (the baseline) does not use these
prompts; it stayed at 88.2%. Fix 2's effect is measured by the final runs (README), whose first run uses the same
requests as run 2 up to the first citation check.

## P4A.3 Entailment hand-check (20 verdicts, run 2)

Every third verdict from the run-2 log, checked by reading the quotes against the statement.

| Verdicts | Agree | Disagree | Disagreement rate |
|---|---|---|---|
| 20 | 18 | 2 | **10%** |

The two disagreements go in opposite directions, so the judge is not biased one way:
- Too strict: "the function returned a zero discount instead of the expected amount" was rejected, although the
  quote shows `amount: 0` against an expected `500`.
- Too lenient: "the baseline code for the California rate was 7.25" was accepted; the quote shows the constant,
  not what the baseline had.

Entailment remains an LLM judgment (ARCH 15); this rate is the measured cost of that.

## Classifier pass on all 30 cases (9 Dec 2026): two findings before the final LLM run

The first `classify` run with the 9 real cases (eval/results/2026-12-09T16-49-53-427Z) scored B = **5/9 real**,
26/30 combined, below the K2 bar (90%). The 4 misses had two causes.

### 1. Pipeline bug: reruns changed Jest's execution mode (real-cmd-1296)
Expected `REGRESSION`, got `DETERMINISM_REGRESSION` (the failing test looked inconsistent across reruns).
Three fresh full-suite probes failed the test 3/3 times. The failure is
`Cannot read properties of undefined (reading 'Symbol(kState)')`: an unbound `process.stdout.write`, which throws
when Jest runs the file in a **worker process**. The rerun step ran only the failing file, and Jest always runs a
single file **in-band**, where the call does not throw. The full suite with `-w 1` also passes. So the "flakiness"
came from the rerun changing the execution mode.

Fix (src/testing/rerun.ts, tests/rerun.test.ts): reruns use the same full-suite command as the first run and keep
only the failing files' results, so every observation comes from the same mode. Cost: each rerun is a full suite run,
and only happens when something failed. Category: **tool limit** (the test harness, not the model).

### 2. Label corrections (real-cmd-2251-fixed, real-cmd-2262, real-lux-1336)
These labels were wrong by the project's own written rules. They were corrected **after** seeing the classifier's
output. That is the kind of change that can hide a bad classifier, so here is each one with the fact that decides it:

| Case | Old label | New label | Deciding fact (probe output, not the classifier) |
|---|---|---|---|
| real-cmd-2251-fixed | NO_ISSUE | TEST_REMOVED | 16 tests that pass at the baseline are absent at the PR (`tests/help.wrap.test.js` deleted). The old label looked only at failures. |
| real-cmd-2262 | NO_ISSUE | TEST_REMOVED | Same deleted file. |
| real-lux-1336 | FIXED_BY_PR | PRE_EXISTING | 6 tests fail identically at both commits (Node 26 ICU). The documented overall-label order puts PRE_EXISTING above FIXED_BY_PR, the rule real-lux-1369 was already labelled by. The fixed tests are still listed in the case notes. |

Both old and new labels are reported in the README so that a reader can discount them.

## Real candidates probed and not used

The reasons were not written down when these were dropped. Below are the probe facts
(eval/results/probe-2026-12-09T10-12-18-734Z, probe-2026-12-09T10-27-29-399Z) and, where they are clear, what they show.

| Candidate | Baseline | PR | What the facts show |
|---|---|---|---|
| real-cmd-1206 | 0/238 failed | 30/238 failed | Reason not recorded. |
| real-cmd-1206-fixed | 2/238 failed (Jest timeouts) | 0/238 | Baseline failures are timeouts: timing-dependent, not a clean label. |
| real-cmd-1464 | 1/615 failed | 0/620 | Reason not recorded. |
| real-cmd-2251 | 0 failed | 0 failed | Duplicate of real-cmd-2251-fixed at the same SHAs as probed. |
| real-imm-1777 | 40/40 failed | 40/40 failed | The whole suite fails at both commits: no signal. |
| real-lux-1330 | 4–11 failed | 7–14 failed | Reason not recorded; its fix is real-lux-1336. |
| real-lux-642, real-lux-652 | ~893 tests | ~800 tests, 159 ids gone | Mass test-id changes: a classifier case about renames, not a root-cause case. |
| real-lux-803a, real-lux-803c | 914 tests | 925 / 66 tests | 803c: most of the suite stops loading. 803b was kept instead. |

## P6.3 Final run (eval/results/2026-12-09T18-02-22-779Z): per case, 3 runs

Each cell is the 3 runs. `ok` = the right root-cause file; `INS` = `INSUFFICIENT_EVIDENCE`; `none` = no valid report; otherwise the wrong file.

| Case | Expected file | A (baseline) | E (full verification) |
|---|---|---|---|
| inj-01 … inj-06 | (various) | ok ok ok | 5 INS in 18 runs, rest ok |
| inj-07-ca-rate | src/tax.ts | ok ok ok | INS INS INS |
| inj-08-cart-merge | src/cart.ts | ok ok ok | INS ok INS |
| inj-09 … inj-12 | (various) | ok ok ok | 1 to 2 INS each |
| inj-13-csv-escaped-quote | src/csv.ts | ok ok ok | INS INS INS |
| inj-14-catalog-price | tests/helpers/catalog.ts | none ok ok | ok ok ok |
| inj-15-new-split | src/money.ts | ok ok ok | INS INS INS |
| inj-16-env-config | vitest.config.ts | none none none | ok INS INS |
| inj-21-changed-failure | src/tax.ts | ok ok ok | ok tests/tax.test.ts tests/tax.test.ts |
| real-cmd-1296 | index.js | ok ok ok | INS INS INS |
| real-cmd-1365 | index.js | ok ok ok | tests/command.helpCommand.test.js, none, INS |
| real-cmd-1807 | lib/command.js | lib/help.js ×3 | INS INS INS |
| real-cmd-1828 | tests/help.showGlobalOptions.test.js | lib/help.js ×3 | INS, none, INS |
| real-lux-803b | test/datetime/format.test.js | src/datetime.js ×3 | INS INS ok |

What it shows:
- **inj-07, inj-13 and inj-15 are refused in every run**, as in run 2 above (prompt / quote mismatch), so fix 2 (whitespace-insensitive matching) did not cure them.
- **Real PRs: E refuses 11 of 15 runs.** Where A is right (1296, 1365), E's verified answer is withheld. Where A is wrong (1807, 1828, 803b), E mostly refuses instead of repeating the wrong file, which is the intended trade, but it is right only once.
- **Wrong verified answers point at the test file** (inj-21, real-cmd-1365): the agent blames the test that fails instead of the code it exercises.
- The claim-level causes of the real-PR refusals (which layer rejected which claim) have **not** been broken down yet: future work, see README.

## After the freeze was lifted (10 Dec 2026): Ultra runs, 1 run each

Model `nvidia/nemotron-3-ultra-550b-a55b`; the README ("Results after the freeze was lifted") has the score table.
Causes found, one run at a time, from the new rejection log (`verify (<level>) attempt N rejected by <layer>: ...`):

| Run | Blocking cause found | Evidence | Change made |
|---|---|---|---|
| Bolt replay of the real cases (cache, no new calls) | Real-PR refusals were the **citation** layer, not the judge: 51 of 54 rejected attempts | 61× quote not found, 26× root-cause file not validly cited, 14× boilerplate quote | Fix 3 (quote matching + closest-line hint) |
| Ultra, thinking on (2026-12-09T19-46-11-097Z) | **Empty answers**: 76 of 176 judge verdicts unreadable; baseline A 0/5 on real | Replies with no text and exactly max_tokens output tokens | Thinking switched off |
| Ultra, thinking off (2026-12-09T20-29-41-894Z) | **Step cap**: 18 investigations hit 12 steps without submitting (all real-PR C/D/E) | `no report (iteration_cap ...)` | Step budget: last 2 steps warn, last step submit-only |
| Ultra, step budget (2026-12-09T22-06-54-586Z) | Root-cause file not validly cited (18×), quote not found (12×), judge (4×) | rejection log | Ideas 1 (stack-trace seeding) and 3 (partial reports) |
| Ultra, ideas 1 and 3 (2026-12-10T05-10-54-859Z) | Unchanged: root-cause file not validly cited (24×) | rejection log; 0 partial reports passed | none (end of this round) |

What is still open on real PRs: the agent names a plausible file but never cites a valid quote from it, so the
citation layer refuses the report even when it would be right. Partial reports cannot help here, by design: they
still need a valid quote from the root-cause file. Whether stack-trace seeding put the right file in front of the
agent was not logged; that is the next diagnostic (README, "Future work").

The one wrong verified answer of the last run (real case, D and E) is the first wrong verified answer with Ultra.
With 1 run per configuration this cannot be told apart from noise.
