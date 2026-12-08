# ChangePilot v0.1

Given a failing test run, ChangePilot decides with deterministic code whether the PR caused the failure. If it did, the tool writes a root cause in which every claim cites stored evidence. It does not review code and does not predict failures.

> This README grows as the project passes its gates. Score tables are added only after real runs. No number here is invented.

## Quick start

```
npm ci
npm run check
npx tsx bin/changePilot.ts analyze --pr <number> --repo <path>
npx tsx bin/changePilot.ts eval --cases eval/cases [--agent]
```

LLM keys go in `.env` (see `.env.example`).
- **Development:** NVIDIA's free endpoint with `nvidia/nemotron-3.5-bolt-e4b` (free of charge, development only).
- **Reported numbers:** the pinned Claude models only (`CHANGEPILOT_LLM_PROVIDER=anthropic`).

## Decisions recorded in advance

### P1.7: if baseline A scores ≥ 90% (recorded 8 Dec 2026, before any config E result exists)
Injected cases put the root cause in the diff by construction, so the naive one-call baseline (A) is likely to score high on them. If A reaches 90% or more on the combined set, K4 ("E beats A by 10 points") cannot be met. We decide now, before seeing E:
1. **K3 is evaluated first**, as the spec orders it.
2. **K4 is then judged on the unsupported-claim rate, not on root-cause accuracy.** E must have a clearly lower share of claims whose cited evidence does not support them than A does. A's claims are not verified, so each of A's claims is run through the same citation check after the fact.
3. **The real-only subset is always reported on its own.** That is the number that matters, and it is reported even if it makes the result look worse.

### P1.4b: the classifier is total (ARCH 5.1)
A pair of per-test states that the spec table does not list gets the label `UNCLASSIFIABLE`. It is reported but not investigated. The pairs that get it are:
- stable fail → inconsistent
- inconsistent → stable pass
- inconsistent → stable fail
- absent → inconsistent
- absent at both commits

`UNCLASSIFIABLE` ranks above the "nothing to do" labels when the PR's overall label is chosen, so an unjudged test is never hidden behind `NO_ISSUE`.

One addition to the table: **a test absent at the baseline that passes at the PR is `NO_ISSUE`**. A new passing test cannot be a failure the PR caused. Labelling it `UNCLASSIFIABLE` would turn almost every PR that adds tests into `UNCLASSIFIABLE`.

Behaviour change: the following pairs used to get guessed labels and now get `UNCLASSIFIABLE`:
- stable fail → inconsistent: was `PRE_EXISTING_FLAKY`
- inconsistent → stable pass: was `NO_ISSUE`
- inconsistent → stable fail: was `PRE_EXISTING_FLAKY` or `CHANGED_FAILURE`
- absent → inconsistent: was `NEW_TEST_FAILS`

Eval cases labelled under the old rules must be checked again.

### Platform: Windows + Docker Desktop (changed from CLAUDE.md/ARCH 9, 8 Dec 2026)
CLAUDE.md and ARCH 9 say to work in WSL with worktrees on the WSL filesystem. Development happens on native Windows instead, so worktrees live under the OS temp directory (`os.tmpdir()`).

Untrusted PRs still run only inside `Dockerfile.eval`, now through Docker Desktop. The rule "never run strangers' PRs on the host" is unchanged.

Code changes for native Windows, in `src/utils/exec.ts`:
- Shell arguments are quoted for `cmd.exe` (double quotes), not POSIX single quotes.
- Timeouts and Ctrl+C kill the test runner's whole process tree with `taskkill /T /F`. Windows has no process groups, so `process.kill(-pid)` cannot do it.

The Ctrl+C cleanup is tested by calling its handler directly, because Windows cannot deliver a real SIGINT to a test process.

## Gate log
| Gate | Day | Decision | Numbers |
|---|---|---|---|
| K1 / P0.6 | 4 | _to fill from the eval cases_ | |
| K2/K3 / P1.6 | 8 | _to fill: P1.6 is ticked, but no K3 decision was ever written down_ | |
| G2 (K4–K6) | 14 | _after configs D and E are scored_ | |

## Outputs and exit codes
`analyze` prints the report and writes `report.md` and `report.json` under `.changepilot/reports/pr-<N>/`. All three are redacted for secrets. Logs and the LLM cache are redacted too.

Only a verified root cause is shown. Otherwise the report says `INSUFFICIENT_EVIDENCE` and lists why each attempt failed.

| Exit code | Meaning |
|---|---|
| 0 | The analysis completed (any classification) |
| 1 | Internal error |
| 2 | Bad config or bad usage |
| 3 | The spend limit was reached |

`eval --configs A,C,D,E` scores the chosen configs and writes the results table to `eval/results/<timestamp>.md`.

## Known limits (ARCH 15)
- The PR head is tested, not the merge result.
- TypeScript/JavaScript with Jest or Vitest only.
- Repos that need services are dropped or classified `ENV_*` or `BASELINE_UNAVAILABLE`.
- Entailment is an LLM judgment.
- 12 real cases is not a benchmark.
