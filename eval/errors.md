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
