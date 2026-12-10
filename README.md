# ChangePilot v0.1

**Did this pull request break the tests, and if so, why?**

ChangePilot runs a PR's test suite at two commits: the commit the PR branched from, and the PR head. It compares the results test by test and decides, with deterministic code, whether the PR caused the failures. When the PR did cause them, an LLM agent investigates and writes a root-cause report. Every sentence in that report must cite evidence the tool actually collected, and the report is checked before you see it. A report that fails the check is not shown. You get `INSUFFICIENT_EVIDENCE` and the reasons instead.

ChangePilot is **not** a code reviewer and does **not** predict failures. It explains failures that actually happened.

> **Result in one line** (see [Results](#results)): the deterministic classification was right on 30/30 cases. The verified root-cause report (config E) does **not** beat a naive one-call baseline. With the small Bolt model it found the right file in 37.9% of cases (baseline 80.3%). After the freeze was lifted on 10 Dec, with the largest free model (Nemotron 3 Ultra) and five fixes, it reaches 59.1% (76.5% on injected bugs, with no wrong verified answer there), but on real PRs it still almost never verifies (0/5), and the baseline is now at 95.5%.
>
> No number in this README is invented. Scores appear only after real runs, with the run's results file named next to them.

---

## Contents

1. [How it works in one minute](#how-it-works-in-one-minute)
2. [Features](#features)
3. [Quick start](#quick-start)
4. [Usage](#usage)
5. [Configuration](#configuration)
6. [Workflow: the analysis pipeline](#workflow-the-analysis-pipeline)
7. [Classifications](#classifications)
8. [Root cause and verification](#root-cause-and-verification)
9. [Architecture](#architecture)
10. [Security model](#security-model)
11. [Evaluation](#evaluation)
12. [How long does an analysis take?](#how-long-does-an-analysis-take)
13. [Development](#development)
14. [Decisions recorded in advance](#decisions-recorded-in-advance)
15. [Gate log](#gate-log)
16. [Known limits](#known-limits)

---

## How it works in one minute

<img width="2880" height="1684" alt="image" src="https://github.com/user-attachments/assets/6230ae9b-246d-4827-a4c3-80c9a01032c8" />


Everything rests on three **trust zones**:

| Zone | Produces | Trust |
|---|---|---|
| Deterministic code | test results, classification, citation checks, redaction | authoritative |
| LLM agent | hypothesis and claims | untrusted until verified |
| PR content (code, logs, test names) | evidence | untrusted **data**, never instructions |

A lower zone never overrides a higher one. The agent cannot change a classification, nothing can tell the verifier to pass, and text inside a PR cannot change how the agent behaves.

---

## Features

- **A verdict from deterministic code.** The classification comes from a pure, total function: every possible pair of test states maps to a label, and none is guessed. The LLM never decides whether the PR is to blame.
- **Two-commit comparison.** Tests run at the merge-base and at the PR head in separate git worktrees, so "it was already failing" (`PRE_EXISTING`) is told apart from "the PR broke it" (`REGRESSION`).
- **Flakiness detection.** Every test that fails at either commit is rerun 3 times at **both** commits. A test counts as stable only when all 4 runs agree, which separates flaky tests from real regressions.
- **13 labels.** For example `REGRESSION`, `FIXED_BY_PR`, `PRE_EXISTING_FLAKY` and `ENV_BROKEN_BY_PR`. See [Classifications](#classifications).
- **An agent that cites its evidence.** The agent gets four read-only tools (`getDiff`, `getFailure`, `readFile`, `searchCode`). It has no shell, no network and no write access. Every tool result is stored as numbered evidence (`ev_001`, …).
- **Three-layer verification.**
  1. A schema check on the agent's answer.
  2. A deterministic citation check: every quoted string must really appear in the evidence entry it cites.
  3. An LLM entailment judge that sees only a claim and its quotes, and nothing else.
- **An honest failure mode.** When verification fails twice in a row, the answer is `INSUFFICIENT_EVIDENCE` with the reasons. An unverified guess is never shown as a root cause.
- **Secret redaction everywhere.** Prompts, evidence, cache, logs, console output, `report.md` and `report.json` are all redacted. Test processes run with an explicit environment allowlist, so your API keys never reach PR code.
- **Cost and loop limits.** At most 12 agent iterations, at most 2 verification retries, a token budget per cluster, a USD spend ledger and an automatic stop at $50. The default NVIDIA endpoint is free.
- **Works without an LLM.** With no API key, `analyze` still classifies the PR. Only the root-cause step is skipped.
- **A built-in evaluation harness.** Labelled cases (real PRs and injected bugs), configs A–E compared against each other, and 3 runs per case reported as mean and range. The harness runs inside a hardened Docker sandbox.

---

## Quick start

### Requirements

- Node.js (developed and tested on Node 26, which the sandbox image also uses) and git.
- A **JavaScript or TypeScript** project whose tests run with **Jest or Vitest**.
- The project's `origin` remote must be on GitHub, because the PR is fetched as `refs/pull/<N>/head`. This works for PRs from forks too.
- Optional: an NVIDIA API key (free at [build.nvidia.com](https://build.nvidia.com)) for the root-cause report.
- Optional: Docker Desktop, only for running the evaluation sandbox.

### Install

```powershell
git clone <this repo> changepilot
cd changepilot
npm ci
npm run check        # typecheck + all tests
npm run build        # optional: compiles to dist/, provides the `cpa` binary
```

### Add an API key (optional)

```powershell
Copy-Item .env.example .env
```

Then open `.env` and replace `nvapi-REPLACE_ME` with your key. `.env` is git-ignored. Without a key, ChangePilot classifies the PR and skips the root-cause step.

### Describe the project under test

Put a `.changepilotrc.json` in the root of the repository you want to analyze:

```json
{
  "baseBranch": "main",
  "installCommand": "npm ci",
  "testCommand": "npx vitest run",
  "reporter": "vitest"
}
```

For Jest, use `"testCommand": "npx jest"` and `"reporter": "jest"`. ChangePilot adds the JSON-reporter flags itself.

### Analyze a PR

```powershell
npx tsx bin/changePilot.ts analyze --pr 123 --repo C:\path\to\your\repo
```

> ⚠️ `analyze` **installs and runs the PR's code on your machine**. Use it on PRs you trust, such as your own team's. To look at strangers' PRs, use the Docker sandbox described under [Evaluation](#evaluation).

---

## Usage

The CLI has three commands. Run them with `npx tsx bin/changePilot.ts <command>` or, after `npm run build`, with `node dist/bin/changePilot.js <command>` (the `cpa` binary).

Global flags: `-v, --verbose` (debug logging), `--version`, `--help`.

### `analyze`: decide whether a PR caused its failing tests

```
analyze --pr <number> [--repo <path>] [--config <path>] [--json]
```

| Flag | Meaning | Default |
|---|---|---|
| `--pr <number>` | pull request number (required) | – |
| `--repo <path>` | local clone of the repository | current folder |
| `--config <path>` | config file to use | search for `.changepilotrc.json` |
| `--json` | print the report as JSON on stdout | off |

**What you get:**

- The report, printed on stdout: the overall classification, a table of per-test labels, and then, for each failure cluster, either a **verified root cause** (file, summary, claims with their evidence ids) or `INSUFFICIENT_EVIDENCE` with the reasons.
- `report.md` and `report.json` under `.changepilot/reports/pr-<N>/`.
- Progress and logs on stderr, so `--json | jq` works.

The shape of a verified report. This is an illustration of the format, not real output:

```
╭──────────────────────────────────────────────────────╮
│ PR #1807   baseline 471ec40   head 555b029           │
│ Classification: REGRESSION                           │
│ <one-line reason>                                    │
╰──────────────────────────────────────────────────────╯
┌────────────────┬─────────────────────────────────────────────┐
│ Classification │ Test                                        │
│ REGRESSION     │ tests/help.visibleArguments.test.js :: …    │
└────────────────┴─────────────────────────────────────────────┘

Failure group 1 (4 test(s)): <normalized error signature>
  Root cause (verified): lib/command.js
  <summary>
  - <claim statement> [ev_002]
  - <claim statement> [ev_001]
```

**Exit codes**, for scripts and CI:

| Code | Meaning |
|---|---|
| 0 | The analysis completed, whatever the classification. Finding a regression is a success. |
| 1 | Internal error |
| 2 | Bad config or bad usage |
| 3 | The spend limit was reached. Partial results are kept. |

### `clean`: remove leftovers

```
clean [--repo <path>]
```

Removes worktrees left behind by a crashed or interrupted run, and prunes git's worktree records in `--repo`. Normal runs clean up after themselves: worktrees are released in `finally`, and also on Ctrl+C.

### `eval`: score the configs against labelled cases

```
eval [--cases <dir>] [--configs A,C,D,E] [--runs <n>] [--classifier-only] [--agent]
```

| Flag | Meaning | Default |
|---|---|---|
| `--cases <dir>` | folder of case JSON files | `eval/cases` |
| `--configs <list>` | LLM configs to score, out of A, C, D and E. B (the classifier) is always scored. | `A` |
| `--runs <n>` | LLM runs per case. The final table uses 3. | 1 |
| `--classifier-only` | no LLM at all: classification accuracy only, free | off |
| `--agent` | shorthand for also scoring C | off |
| `--fresh` | ignore the checkpoint of an unfinished earlier run | off |

**Save as you go.** Each finished case is written to `.changepilot/eval-checkpoint.json`. If a run crashes, running the same command again reuses the finished cases and retries the dropped ones. "The same command" means the same configs, run count and models. The checkpoint is deleted once the results file is written.

It writes `eval/results/<timestamp>.json` and `.md`. Run strangers' PRs **only** through the Docker runner described in [Evaluation](#evaluation).

---

## Configuration

### `.changepilotrc.json`

The file is validated with zod, and **an unknown key is an error**, so a typo such as `maxIteration` fails loudly instead of being ignored.

| Key | Meaning | Default |
|---|---|---|
| `testCommand` | base test command; reporter flags are added for you | **required** |
| `reporter` | `"jest"` or `"vitest"` | **required** |
| `installCommand` | dependency install | `npm ci` |
| `baseBranch` | branch to use when GitHub cannot say which branch the PR targets | `main` |
| `parallel` | run tests in parallel; only for suites that are safe in parallel | `false` |
| `testTimeoutMs` / `installTimeoutMs` | per-run timeouts; the whole process tree is killed when they expire | 10 min / 15 min |
| `memoryLimitMb` | memory limit for test processes | 4096 |
| `rerunCount` | reruns of each failing test at each commit | 3 |
| `maxIterations` | agent loop limit per cluster | 12 |
| `maxRetries` | verification retries after a rejected report | 2 |
| `maxClusters` | failure clusters investigated per PR | 3 |
| `agentTokenBudget` | tokens (in + out) for one cluster | 300 000 |
| `agentMaxOutputTokens` | tokens per model call | 4 000 |
| `maxToolChars` | longest tool result; longer results are cut, with a visible marker | 12 000 |
| `models.agent` / `models.entailment` | model ids | the pinned model |
| `pricingUsdPerMTok` | USD price per million tokens, per model; add an entry only for a paid endpoint | `{}` (free) |
| `budgetUsd` | spend limit; the run stops with exit code 3 when it is reached | 50 |
| `workDir` / `cacheDir` | working folder and LLM cache | `.changepilot`, `.changepilot/llm-cache` |

### Environment variables (`.env`)

| Variable | Meaning |
|---|---|
| `CHANGEPILOT_LLM_API_KEY` | NVIDIA key (`nvapi-…`). Without it, only classification runs. |
| `CHANGEPILOT_LLM_BASE_URL` | OpenAI-compatible endpoint. Default: `https://integrate.api.nvidia.com/v1` |
| `CHANGEPILOT_LLM_MODEL` | agent model. Default: the pinned model. Any other value marks eval results **NOT REPORTABLE**. |
| `CHANGEPILOT_LLM_ENTAILMENT_MODEL` | entailment judge model. Default: the pinned model. |
| `GITHUB_TOKEN` | optional, for reading PR metadata from private repositories or under rate limits |

**Provider:** NVIDIA's OpenAI-compatible endpoint is the only one. **Pinned model:** `nvidia/nemotron-3-ultra-550b-a55b` (since 10 Dec 2026; `nvidia/nemotron-3.5-bolt-e4b` before) for the agent, the baseline and the judge. The endpoint must support tool calls.

---

## Workflow: the analysis pipeline

```mermaid
flowchart TD
    A["1 · Ingest<br/>config, PR ref, merge-base"] --> B["2 · Workspace<br/>2 git worktrees + install"]
    B --> C["3 · Run<br/>full suite at both commits,<br/>rerun failures ×3 at both"]
    C --> D["4 · Classify<br/>pure function → label"]
    D -->|"NO_ISSUE, PRE_EXISTING, FIXED_BY_PR, …"| H["8 · Render<br/>CLI + report.md + report.json"]
    D -->|"REGRESSION, NEW_TEST_FAILS, …"| E["5 · Cluster<br/>by error signature, max 3"]
    E --> F["6 · Investigate<br/>agent + read-only tools → evidence store"]
    F --> G{"7 · Verify<br/>citations → entailment"}
    G -->|pass| H
    G -->|"fail, retries left"| F
    G -->|"fail ×3"| I["INSUFFICIENT_EVIDENCE<br/>+ reasons"] --> H
    H --> J["9 · Cleanup<br/>remove worktrees (finally)"]
```

Step by step:

1. **Ingest** (`src/ingestion`). Loads the config, fetches `refs/pull/<N>/head` into a private ref, asks GitHub which branch the PR targets (falling back to `baseBranch`), and computes the **merge-base**. Your working folder is never touched.
2. **Workspace** (`src/workspace`). Creates two git worktrees under the OS temp folder, one at the merge-base and one at the PR head, and installs dependencies in each.
3. **Run** (`src/testing`). Runs the full suite once per commit with the JSON reporter, then reruns every test that failed at *either* commit 3 more times at *both* commits. Each rerun uses the same full-suite command, so the runner's execution mode does not change between runs (see "Decisions"). Children get an explicit environment (`extendEnv: false`), a timeout and a memory limit. On timeout, the whole process tree is killed.
4. **Classify** (`src/classifier`). Normalizes failure text: ANSI codes, absolute paths, timestamps, ports, hashes and durations are removed. Then it matches tests by id and labels each one. The PR's overall label is the most actionable per-test label. Whole-suite problems ("can't install", "suite won't start") are decided first.
5. **Cluster** (`src/testing/cluster.ts`). Groups the failures that need investigation by normalized error signature, and keeps at most 3 clusters. Any others are listed as "not analyzed".
6. **Investigate** (`src/agent`). A hand-written loop: call the model, run the requested tools, append the results, repeat. Every tool result is redacted, stored as evidence with an id, and cut with a visible marker when it is too long. The agent must finish with a `submit_report` call that passes the schema.
7. **Verify** (`src/verify`). Citation check, then the entailment judge. A rejected report goes back to the agent **with the reasons**, at most 2 times.
8. **Render** (`src/report`, `src/security`). CLI output, `report.md` and `report.json`, all redacted.
9. **Cleanup**. Worktrees are removed in `finally`, on Ctrl+C, and by `clean`.

---

## Classifications

Each test has a **behaviour** at each commit, taken from its 4 runs: *pass* (all passed), *fail* (all failed), *flaky* (mixed) or *absent*.

| Baseline → PR | Label | Investigated? |
|---|---|---|
| pass → pass | `NO_ISSUE` | no |
| pass → fail | `REGRESSION` | **yes** |
| pass → flaky | `DETERMINISM_REGRESSION` | **yes** |
| fail → pass | `FIXED_BY_PR` | no |
| fail → fail, same failure text | `PRE_EXISTING` | no |
| fail → fail, different failure text | `CHANGED_FAILURE` | **yes** |
| flaky → flaky | `PRE_EXISTING_FLAKY` | no |
| absent → fail | `NEW_TEST_FAILS` | **yes** |
| absent → pass | `NO_ISSUE` | no |
| present → absent | `TEST_REMOVED` | no |
| anything not listed above | `UNCLASSIFIABLE` (reported, never guessed) | no |

Whole-suite labels, decided before tests are compared one by one:

| Situation | Label |
|---|---|
| The baseline cannot be set up, or its suite won't start | `BASELINE_UNAVAILABLE` |
| The suite fails to start identically at both commits | `ENV_PRE_EXISTING` |
| The baseline runs, but the PR cannot install or start | `ENV_BROKEN_BY_PR` (**investigated**) |

The overall label is the first label present in this order:

`ENV_BROKEN_BY_PR` → `REGRESSION` → `DETERMINISM_REGRESSION` → `CHANGED_FAILURE` → `NEW_TEST_FAILS` → `UNCLASSIFIABLE` → `BASELINE_UNAVAILABLE` → `ENV_PRE_EXISTING` → `PRE_EXISTING` → `PRE_EXISTING_FLAKY` → `TEST_REMOVED` → `FIXED_BY_PR` → `NO_ISSUE`

---

## Root cause and verification

The agent's final answer must match this shape (zod, strict: unknown keys are rejected):

```json
{
  "rootCause": { "file": "lib/command.js", "symbol": "addArgument" },
  "summary": "…",
  "claims": [
    { "statement": "…", "evidence": [{ "evidenceId": "ev_002", "quote": "…exact text…" }] }
  ],
  "unverified": ["suspicions the agent could not support"]
}
```

The agent cannot supply a classification or a confidence score. Those keys are rejected.

Before a report is shown, three layers check it:

| Layer | Check | Who |
|---|---|---|
| 1. Schema | The answer has the shape above. Free text is rejected. | zod |
| 2. Citations | Each `evidenceId` exists in this run. Each `quote` appears in that entry once both are normalized the same way, with a whitespace-insensitive fallback. A quote may not span a truncation marker and must be at least 8 meaningful characters (no lone `Error` or `FAIL`). `rootCause.file` must appear in at least one cited entry. | deterministic code, **no LLM** |
| 3. Entailment | For each claim, a separate judge sees **only** the statement and its quotes and answers whether the quotes support it. | LLM judge |

If any layer fails, the reasons go back to the agent: "quote not found in ev_003", "not supported by its quotes", and so on. After 2 failed retries, the cluster's result is `INSUFFICIENT_EVIDENCE`. That is a valid, honest output, not an error.

**Honest limit:** a fully verified report can still be wrong. The citation check proves the quotes are real, and the judge only says they support the claim. The eval therefore reports a *verified-but-wrong* rate.

---

## Architecture

### Project layout

```
bin/changePilot.ts          entry point → src/cli
src/
  cli/                      commands (analyze, clean, eval), exit-code mapping, LLM setup
  config/                   .changepilotrc.json schema (zod), loader, env/.env handling
  ingestion/                git: fetch PR ref, merge-base; GitHub: PR base branch
  workspace/                worktrees (acquire → use → release in finally), dependency install
  testing/                  suite runner, reruns, Jest/Vitest JSON parser, failure clustering
  classifier/               classify(): pure, total, no I/O
  orchestrator/             wires steps 1–6 together (runPipeline, investigateRun, analyze)
  agent/
    llm.ts                  the ONLY file that talks to the LLM provider (retries, Retry-After)
    loop.ts                 hand-written tool loop with iteration and token limits
    investigate.ts          per-cluster investigation plus the verification gate
    prompts.ts              system prompts (agent, retry feedback)
    spend.ts                USD ledger and budget stop
    tools/                  getDiff, getFailure, readFile, searchCode (read-only, read git objects, path-guarded)
  evidence/                 evidence store: numbered, immutable entries
  verify/                   citations.ts (no LLM), entailment.ts (judge), gate.ts (retry ≤ 2)
  report/                   answer schema, parsing, CLI/Markdown/JSON renderers, writer
  security/redact.ts        secret redaction used on every output path
  eval/                     case loader, runner, baseline A, scoring, results table
  utils/                    exec (safe child processes), normalize, errors, logger
eval/
  cases/                    labelled cases (*.json): real PRs and injected bugs
  fixtures/shopkit/         source of the injected-bug fixture repo
  build-injected.ts         builds the injected cases and checks their facts by running them
  docker/                   hardened sandbox runner (run.ps1), egress proxy, probe
  results/                  eval output tables (*.md / *.json)
  errors.md                 error analysis of the eval (P4A)
tests/                      vitest unit tests, including tests/invariants.test.ts
Dockerfile.eval             sandbox image for running strangers' PRs
```

### Design rules

- **Plain functions and plain data.** No classes, no `this`, no `any`. Dependencies are passed in as a `deps` argument, so every module can be tested with fakes.
- **Expected failures are values, not exceptions.** "Install failed" and "suite won't start" become `{ ok: false, reason }` and turn into a classification. Unexpected exceptions reach one top-level handler that cleans up and sets the exit code. There are no empty `catch` blocks.
- **One normalization module.** The classifier, the citation verifier and the eval scorer all use the same `normalizeText` and `normalizePath`, so a `\` versus `/` or a timestamp can never make two equal things look different.
- **Hard invariants, enforced by tests** (`tests/invariants.test.ts` and others), including:
  - only `src/agent/llm.ts` calls the provider;
  - the citation verifier never calls an LLM;
  - the entailment judge sees only quotes and the statement;
  - the classification comes only from the classifier;
  - at most 2 verification retries;
  - every output path is redacted.

### The LLM layer

- **Interface.** One OpenAI-compatible `/chat/completions` client with tool calls. The agent's content blocks are mapped to OpenAI messages and back.
- **Retries.** 429 and 5xx responses are retried with exponential backoff: 6 tries starting at 2 s, about 2 minutes in total, which outlasts a free tier's per-minute window. A server's `Retry-After` header wins over the backoff, capped at 2 minutes.
- **Cache.** The cache key is `hash(request) + runIndex`, so the 3 eval runs really are 3 different samples rather than one cached answer repeated. Only redacted requests and responses are stored.
- **Spend ledger.** The ledger is written before each call returns, and the run stops at `budgetUsd`.

---

## Security model

| Threat | Control |
|---|---|
| PR code runs during install or tests | `--ignore-scripts` installs. Strangers' PRs run **only** in `Dockerfile.eval`. |
| Container escape or data theft | Non-root uid 10001, `--cap-drop=ALL`, `no-new-privileges`, pids/memory/CPU limits and a read-only root filesystem. The install stage has network; the test stages run with `--network none`. The LLM stage reaches only `integrate.api.nvidia.com`, through an allowlist proxy. |
| Secrets leaking to child processes | `extendEnv: false` with an explicit allowlist (`PATH`, `HOME`, `CI=1`, …) |
| Prompt injection through diffs, logs or test names | Tool output is wrapped in "untrusted data" blocks. Tools are read-only, there is no shell, the output must pass the schema, and the verifier is deterministic. |
| Path traversal or symlink escape | The tools read **git objects** at a commit (`git show`, `git grep`), not the filesystem, so a symlink in the PR is a stored blob, never followed. Paths must be relative, with no `..`, no drive letters and no backslashes. `.git/` and `.env*` are rejected, file size is checked before reading, and search results are capped by count and line length. |
| Secrets in output, prompts or cache | Redacted when evidence is stored, before each LLM call, and before every write or print |
| Runaway cost or endless loops | Iteration limit 12, retry limit 2, token budget, USD limit 50 |
| Dependency risk | Exact pinned versions, a committed lockfile, `npm ci`, and `npm audit` (0 vulnerabilities at release) |

Before running untrusted contributor PRs routinely, replace the Docker container with a real sandbox (gVisor, E2B or Daytona).

---

## Evaluation

### What is compared

| Config | What it is |
|---|---|
| **A** | Naive baseline: one LLM call with the diff and the logs, answer taken as is |
| **B** | Classifier only (no LLM): classification accuracy |
| **C** | Agent, no verification |
| **D** | Agent plus the citation check |
| **E** | Agent plus the citation check plus the entailment judge (what `analyze` ships) |

Metrics: classification accuracy, root-cause file accuracy (normalized file equality), INSUFFICIENT rate, verified-but-wrong rate (out of verified reports), entailment disagreements against 20 hand checks, cost and time. **Real and injected cases are always reported separately**, and dropped cases are counted.

### The cases

- **Injected** (21 cases). Bugs planted in a small fixture shop app (`eval/fixtures/shopkit`). `eval/build-injected.ts` builds them reproducibly, with fixed SHAs, and **checks every label by actually running the tests**. A case whose facts don't hold is not written.
- **Real** (9 cases). Real PRs from open-source projects (`tj/commander.js`, `moment/luxon`). Each label comes from test results observed in the sandbox (`eval/docker/probe.ts`), never from what the classifier said. Every candidate that was dropped, and why, is listed in `eval/errors.md`.

The case format is `eval/cases/*.json`: `id`, `source`, `repo`, `baseSha`, `prSha`, `expectedClassification`, `rootCauseFile`, `rootCauseSymbol?`, `rootCauseInDiff`, `failingTests`, `notes`, and an optional per-repo `config`.

### Running the evaluation (Docker sandbox)

From the project root, in PowerShell:

```powershell
.\eval\docker\run.ps1 build                            # build the sandbox image
.\eval\docker\run.ps1 prepare                          # NETWORK ON: clone cases, install at both commits
.\eval\docker\run.ps1 classify                         # NETWORK OFF: config B only, free
.\eval\docker\run.ps1 llm -Configs A,C,D,E -Runs 3     # LLM stage via the allowlist proxy
```

`all` runs build, prepare and classify. The `llm` stage is never implied, because it can cost money. Results land in `eval/results/`.

### Results

Final run, 9 Dec 2026: configs A, B, C, D, E on all 30 cases, **3 runs per case** (distinct `runIndex`), inside `Dockerfile.eval`. File: `eval/results/2026-12-09T18-02-22-779Z.md` (generated; numbers not edited by hand). Root-cause rows show the mean with the [min-max] range over the 3 runs. Rates pool all 3 runs. Total model cost: $0.00 (NVIDIA free tier), 69 minutes.

Agent model `nvidia/nemotron-3.5-bolt-e4b`, entailment model `nvidia/nemotron-3.5-bolt-e4b`, provider integrate.api.nvidia.com.

| Metric | real | injected | combined |
|---|---|---|---|
| Cases run | 9 | 21 | 30 |
| Dropped cases | 0 | 0 | 0 |
| B: classification accuracy | 100.0% (9/9) | 100.0% (21/21) | 100.0% (30/30) |
| A: root cause (naive baseline) | 40.0% [40.0-40.0] (5 cases, 3 runs) | 92.2% [88.2-94.1] (17 cases, 3 runs) | 80.3% [77.3-81.8] (22 cases, 3 runs) |
| A: unsupported claims | 24.3% (9/37) | 4.5% (5/112) | 9.4% (14/149) |
| C (verify: none): root cause | 46.7% [40.0-60.0] (5 cases, 3 runs) | 96.1% [94.1-100.0] (17 cases, 3 runs) | 84.8% [81.8-86.4] (22 cases, 3 runs) |
| C (verify: none): citations valid | 21.4% (3/14) | 66.7% (34/51) | 56.9% (37/65) |
| C (verify: none): unsupported claims | 35.0% (14/40) | 8.0% (11/137) | 14.1% (25/177) |
| D (verify: citations): root cause | 13.3% [0.0-20.0] (5 cases, 3 runs) | 78.4% [76.5-82.4] (17 cases, 3 runs) | 63.6% [63.6-63.6] (22 cases, 3 runs) |
| D (verify: citations): INSUFFICIENT_EVIDENCE rate | 66.7% (10/15) | 17.6% (9/51) | 28.8% (19/66) |
| D (verify: citations): verified but wrong | 50.0% (2/4) | 4.8% (2/42) | 8.7% (4/46) |
| D (verify: citations): citations valid | 28.6% (4/14) | 82.4% (42/51) | 70.8% (46/65) |
| D (verify: citations): unsupported claims | 30.2% (13/43) | 5.7% (8/140) | 11.5% (21/183) |
| E (verify: full): root cause | 6.7% [0.0-20.0] (5 cases, 3 runs) | 47.1% [35.3-64.7] (17 cases, 3 runs) | 37.9% [27.3-50.0] (22 cases, 3 runs) |
| E (verify: full): INSUFFICIENT_EVIDENCE rate | 73.3% (11/15) | 49.0% (25/51) | 54.5% (36/66) |
| E (verify: full): verified but wrong | 50.0% (1/2) | 7.7% (2/26) | 10.7% (3/28) |
| E (verify: full): citations valid | 15.4% (2/13) | 82.4% (42/51) | 68.8% (44/64) |
| E (verify: full): unsupported claims | 35.0% (14/40) | 5.5% (8/145) | 11.9% (22/185) |
| Model cost (USD, list price) | $0.00 | $0.00 | $0.00 |
| Wall time (min) | 59.9 | 8.8 | 68.7 |

9 real cases is not a benchmark (ARCH 15).

**What this shows, plainly:**
- **The classifier (B) is the part that works:** 30/30, 9/9 on real PRs, no LLM involved. This is the label the tool reports for every PR.
- **Verification does not pay off with this model.** E (full verification, what `analyze` ships) finds the right root-cause file in 37.9% of cases, against 80.3% for the naive one-call baseline A. On real PRs: 6.7% vs 40.0%.
- **Most of that drop is refusals, not wrong answers.** E answers `INSUFFICIENT_EVIDENCE` in 54.5% of cases (73.3% on real PRs). When E does verify an answer it is usually right on injected cases (7.7% verified-but-wrong), but on real PRs it verified only 2 answers in 15 tries, and 1 was wrong.
- **Real PRs are much harder than injected bugs** for every config. A drops from 92.2% to 40.0%, and C from 96.1% to 46.7%.
- **High run-to-run variance:** E on injected cases ranges from 35.3% to 64.7% across the 3 runs.
- These numbers come from a small model (`nemotron-3.5-bolt-e4b`) and are **not comparable** with the spec's Claude-based plan.

Classifier-only run used for K2: `eval/results/2026-12-09T17-13-48-926Z.md`. Note that 3 real-case labels were corrected after a classifier run, and the rerun step was fixed (see "Decisions" and [eval/errors.md](eval/errors.md)). With the old labels and old reruns, B scored 5/9 real (26/30).

### Results after the freeze was lifted (10 Dec 2026)

The 9 Dec numbers above were the planned final result. On 10 Dec the user lifted the feature freeze (K8) to try to make verification pay off; see "Decisions". Everything below was tuned on the **same 30 cases** it is scored on, so it can overstate how well the changes generalize. Each Ultra column is **1 run** (K9: one run, said so). Bolt's run-to-run range on E was 35–65%, so differences of a few points are noise.

| Root-cause file found | Bolt, 3 runs (9 Dec) | Ultra | + thinking off | + step budget | + ideas 1 and 3 (current code) |
|---|---|---|---|---|---|
| A, one call, combined | 80.3% | 77.3% | 95.5% | 95.5% | 95.5% |
| A, one call, real | 40.0% | 0.0% | 80.0% | 80.0% | 80.0% |
| C, agent, combined | 84.8% | 81.8% | 77.3% | 86.4% | 81.8% |
| E, full verification, combined | 37.9% | 31.8% | 59.1% | 59.1% | **59.1%** |
| E, injected | 47.1% | 41.2% | 76.5% | 76.5% | **76.5%** |
| E, real | 6.7% | 0.0% | 0.0% | 0.0% | **0.0%** |
| E, INSUFFICIENT_EVIDENCE, combined | 54.5% | 50.0% | 18.2% | 36.4% | **27.3%** |
| E, verified but wrong | 10.7% (3/28) | 0.0% (0/7) | 0.0% (0/13) | 0.0% (0/13) | **7.1% (1/14)** |
| Investigations with no report | – | 12 | 18 | 3 | 6 |

Results files, left to right: `eval/results/2026-12-09T18-02-22-779Z`, `2026-12-09T19-46-11-097Z`, `2026-12-09T20-29-41-894Z`, `2026-12-09T22-06-54-586Z`, `2026-12-10T05-10-54-859Z` (`.md` = the table, `.json` = per case). All "Ultra" columns already include fixes 2, 3 and 4 (see "Decisions"). The last run took 418 minutes because NVIDIA's free endpoint stopped answering for about 6 hours mid-run; the scores are unaffected.

**What this shows, plainly:**
- **The model and its settings mattered most.** Ultra with its hidden "thinking" switched off is the single biggest step (E combined 31.8% to 59.1%). With thinking on, 43% of judge answers were empty, which counted as rejections.
- **On injected bugs, verification now works:** 76.5% right, no wrong verified answer, refusals down from 49% (Bolt) to about 18–24%.
- **On real PRs it still fails.** E verified 0 of 5 real root causes in every Ultra run. The main reason, in every run: the report's root-cause file never appears in a quote that passes the citation check (24 times in the last run).
- **Ideas 1 and 3 did not measurably help.** Stack-trace seeding left E unchanged, and a partial report never once passed (it is still refused when the root-cause file loses its valid quote).
- **The baseline got better faster than E did.** With Ultra, the one-call baseline A reaches 95.5%, 80% on real PRs. K4 (E beats A) is further away than with Bolt.
- K5 (refusal rate under 40%) now passes on these single runs: 27.3%.

---

## How long does an analysis take?

For a user, one `analyze` run is one PR. On small repos like those tested (commander, luxon), expect about **1–3 minutes**. This is an **estimate** from the eval's pace, not a timed benchmark:

| Step | Typical time |
|---|---|
| Install plus suite at both commits, plus reruns | one CI test job per commit, plus 3 more full runs per commit when something fails |
| Classification | under 1 second |
| Agent investigation (≤ 3 clusters, about 5–15 model calls each) | about 30 s – 2 min on NVIDIA's free tier, which limits requests per minute |
| Verification | a few seconds to about 30 s |

Ways to make it faster:
- Use a paid or dedicated endpoint, which removes the rate-limit waits.
- Run it in CI, where the tests run anyway.
- Rely on the classification alone, which needs no LLM.

The **full evaluation** is different: 30 cases × 4 configs × 3 runs is hundreds of investigations, which takes hours on the free tier.

---

## Development

```powershell
npm run check        # tsc --noEmit + vitest (all tests)
npm test             # tests only
npm run test:watch
npm run dev -- analyze --pr 1 --repo .   # run the CLI from source
npx tsx eval/build-injected.ts           # rebuild injected cases (verifies each label)
```

Contributions follow the design rules above. When a new rule is added, a test that enforces it comes with it.

### Tests

`npm run check` runs the TypeScript compiler and **278 tests in 22 files** (Vitest). All pass as of 10 Dec 2026. They need no network, no API key and no Docker: the model is replaced by scripted fakes, and git-based tests build a throwaway repository.

| Area | File | What it proves |
|---|---|---|
| Classifier | `classifier.test.ts` | One test per row of the spec's classification table, plus every pair of per-test states (the classifier is total: nothing throws) |
| Reruns | `rerun.test.ts` | Reruns use the same full-suite command (same Jest execution mode) and keep only the failing files' results |
| Clustering | `cluster.test.ts` | Same normalized error, same cluster; at most 3 clusters, the rest listed as not analyzed |
| Evidence store | `evidence.test.ts` | Sequential, unique ids; entries cannot be changed after they are stored |
| Agent tools | `tools.test.ts` | Read-only tools refuse `../`, absolute paths, symlinks out, `.git/`, `.env` and oversize files |
| Stack-trace seeds | `stackSeeds.test.ts` | Which files are read before the agent starts, in which order, and what is skipped |
| Agent loop | `agent.test.ts` | Untrusted-data framing; the 12-step cap; the step-budget warnings and submit-only last step; invalid output fails cleanly; one case gives a schema-valid report |
| Report format | `reportSchema.test.ts` | Free text and extra keys are rejected; there is no classification field the agent could change |
| Citations | `citations.test.ts` | Made-up ids, wrong or too-short quotes, boilerplate, truncation markers; tolerated rendering noise; closest-line hints |
| Judge and retries | `verify.test.ts` | The judge sees only quotes and statement; at most 2 retries; partial reports keep only verified claims |
| LLM layer | `llm.test.ts` | Message translation, retries on 429/5xx, the USD 50 spend stop, the thinking switch and its place in the cache key |
| Cache | `cache.test.ts` | The cache key includes `runIndex`, so repeated runs are really repeated |
| Redaction | `redact.test.ts`, `output.test.ts` | A planted fake secret never reaches evidence, prompts, JSON, Markdown, CLI output, cache or logs |
| Invariants | `invariants.test.ts` | Provider calls only in `src/agent/llm.ts`; no LLM call in the citation verifier; one normalization implementation |
| Cleanup | `worktree.test.ts` | Ctrl+C mid-run leaves no worktree behind |
| CLI | `cli.test.ts`, `config.test.ts` | Exit codes 0/1/2/3; a bad config is rejected with exit code 2 |
| Eval | `score.test.ts`, `checkpoint.test.ts` | Scoring rules and the results table; save-as-you-go checkpoints resume a crashed eval |
| Utilities | `hash.test.ts`, `normalize.test.ts` | Stable hashing; path separators and whitespace normalized the same way everywhere |

These tests check that the code does what it should. Whether the answers are **accurate** is measured separately, by the evaluation on labelled cases (see [Evaluation](#evaluation)).

---

## Decisions recorded in advance

### Provider: NVIDIA only (9 Dec 2026)
The Anthropic provider was removed. The spec's pinned Claude models are replaced by `nvidia/nemotron-3.5-bolt-e4b`, so scores are **not comparable** with numbers from a Claude-based run.

### P1.7: if baseline A scores ≥ 90% (recorded 8 Dec 2026, before any config E result existed)
Injected cases put the root cause in the diff by construction, so the naive one-call baseline (A) is likely to score high on them. If A reaches 90% or more on the combined set, K4 ("E beats A by 10 points") cannot be met. We decided in advance, before seeing E:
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
CLAUDE.md and ARCH 9 say to work in WSL with worktrees on the WSL filesystem. Development happens on native Windows instead, so worktrees live under the OS temp folder (`os.tmpdir()`).

Untrusted PRs still run only inside `Dockerfile.eval`, now through Docker Desktop. The rule "never run strangers' PRs on the host" is unchanged.

Code changes for native Windows, in `src/utils/exec.ts`:
- Shell arguments are quoted for `cmd.exe` (double quotes), not POSIX single quotes.
- Timeouts and Ctrl+C kill the test runner's whole process tree with `taskkill /T /F`. Windows has no process groups, so `process.kill(-pid)` cannot do it.

The Ctrl+C cleanup is tested by calling its handler directly, because Windows cannot deliver a real SIGINT to a test process.

### Real cases: environment choices (9 Dec 2026)
- **Luxon runs with `TZ=America/New_York`**, matching luxon's own CI. Under UTC its baseline already fails.
- Some luxon tests fail at **both** commits because of Node's ICU data. They are labelled `PRE_EXISTING` from observed facts, not hidden.

### Reruns use the full-suite command (9 Dec 2026, found by the first full classify run)
ARCH 5.3 says a test that fails at either commit is rerun 3 times at both commits. The reruns used to run only the failing files, but Jest runs a single file in its own process (in-band) and a full suite in worker processes, and some bugs only show in one mode. In commander PR #1296 the bug only shows in a worker, so a deterministic regression looked flaky. Each rerun now runs the **same full-suite command** as the first run and keeps only the failing files' results. The rule itself (which tests get extra observations) is unchanged; reruns now take as long as a full suite run. Details: [eval/errors.md](eval/errors.md).

### Feature freeze lifted; model, settings and fixes (10 Dec 2026)
After the 9 Dec result (K4 and K5 failed), the user lifted the K8 feature freeze and asked for the strongest free model plus fixes. Each change, and why:
- **Model:** `nvidia/nemotron-3-ultra-550b-a55b` replaces Bolt for agent, baseline and judge (largest tool-calling model on the free tier). It passed a tool-call and JSON check first; `nemotron-3.5-super-vl-120b` returned empty JSON answers and was not used.
- **Thinking off** (`src/agent/llm.ts`, `REQUEST_OPTIONS`): Ultra spends hidden reasoning tokens before answering, and they count against the output limit; the 300-token judge call often ended with an empty answer. The switch is also part of the LLM cache key, so old answers are never replayed under new settings.
- **Step budget** (`src/agent/loop.ts`): the 12-step cap is unchanged (invariant 5), but the last 2 steps now say how many are left, and the final step offers only the submit tool. "No report" fell from 18 to 3.
- **Fix 2, judge prompt:** accepts claims that restate their quotes or follow directly from them; facts the quotes do not show are still rejected.
- **Fix 3, quote matching** (`src/verify/citations.ts`): ignores Jest's `·` marker, invented escape backslashes and curly quotes. A quote that is not found gets the closest real line from that evidence in the retry message, fenced as untrusted data like every other piece of repository text.
- **Fix 4, agent prompt:** a test file may be named as the root cause only if the PR changed it.
- **Idea 1, stack-trace seeding** (`src/agent/stackSeeds.ts`): before the first step, up to 3 files from the failure's stack frames are read through the normal tool registry.
- **Idea 3, partial reports** (`src/verify/gate.ts`): after the last retry, claims that failed are dropped; the rest is shown only if the root-cause file is still validly cited. Reports say how many claims were removed.
- **Diagnostics:** the log now says which layer rejected each attempt and why.

## Gate log
| Gate | Day | Decision | Numbers |
|---|---|---|---|
| K1 / P0.6 | 9 Dec 2026 | Passed: at least 8 real cases | 9 real cases (commander.js, luxon), each label from observed test facts |
| K2/K3 / P1.6 | 9 Dec 2026 | K2 passed: classifier ≥ 90%. K3: A scored, 80.3% < 90%, so the P1.7 fallback rule is **not** used; K4 is judged on root-cause accuracy as specified | B 30/30 (after the rerun fix and 3 label corrections; 26/30 before). A 80.3% combined, 40.0% real |
| Post-freeze | 10 Dec 2026 | Freeze lifted by the user. Model switched to Ultra, 5 fixes, 4 single runs. **K4 still failed** (E below A). **K5 now passes** (27.3% < 40%). No 3-run final with Ultra | E 59.1% vs A 95.5% combined; real 0/5 vs 4/5 |
| G2 (K4–K6) | 9 Dec 2026 | **K4 failed**: E does not beat A, it scores well below it. **K5 failed**: INSUFFICIENT 54.5% > 40%. K6 not met (failures are refusals; root-cause-in-unread-file was not shown for ≥ 1/3), so **branch A** (error analysis), not branch B. Feature freeze (K8): no fix was attempted after the final run | E 37.9% vs A 80.3% combined; real 6.7% vs 40.0%. INSUFFICIENT: E 54.5%, D 28.8% |

## Known limits
- The PR head is tested, not the merge result.
- TypeScript/JavaScript with Jest or Vitest only.
- Repos that need services (databases, network) are dropped or classified `ENV_*` / `BASELINE_UNAVAILABLE`.
- Entailment is an LLM judgment, and a verified report can still be wrong.
- 9 real cases is not a benchmark. The results describe these cases only; they do not show how often the tool is right in general.
- On real PRs the verified root-cause report is almost never shown (0/5 with Ultra): it is withheld, or no report is produced. The classification is the dependable output.
- The post-freeze changes were tuned on the same cases they are scored on, and scored with 1 run each.
- Reruns run the whole suite, so a PR with failing tests takes about four suite runs per commit.
- `analyze` runs the PR's code on your machine; use the Docker sandbox for untrusted PRs.

## Future work
- **Real-PR verification.** The open problem: the agent names a root-cause file but cites no valid quote from it. Next: require a quote from rootCause.file in the agent prompt and in the retry message, and log which evidence entries were shown versus cited, to see whether stack-trace seeding reached the right file.
- **A 3-run final with Ultra.** The 10 Dec numbers are single runs; the final table should be 3 runs with mean and range, like the Bolt one.
- **Held-out real cases.** Add 5–10 new real PRs that none of the fixes were tuned on, and report them separately. Only that shows whether the post-freeze gains are real.
- **Agent thinking with a larger token budget.** Thinking is off everywhere now; turning it back on for the agent only (not the judge) is untested.
- **Branch B** (symbol graph, `getNeighbors`) was not built: K6 did not justify it.
- **An automated network-isolation test** for the container (P5.5 was verified by hand).
