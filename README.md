# ChangePilot v0.1

**Did this pull request break the tests, and if so, why?**

ChangePilot runs a PR's test suite at two commits: the commit the PR branched from, and the PR head. It compares the results test by test and decides, with deterministic code, whether the PR caused the failures. When the PR did cause them, an LLM agent investigates and writes a root-cause report. Every sentence in that report must cite evidence the tool actually collected, and the report is checked before you see it. A report that fails the check is not shown. You get `INSUFFICIENT_EVIDENCE` and the reasons instead.

ChangePilot is **not** a code reviewer and does **not** predict failures. It explains failures that actually happened.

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

```
            ┌─────────────── deterministic: authoritative ───────────────┐
 PR #123 ─► │ fetch PR + merge-base ─► run tests at BOTH commits ─►       │
            │ rerun failures ×3 ─► classify each test ─► overall label    │
            └───────────────────────────────┬────────────────────────────┘
                                            │ only if the PR is to blame
            ┌──────────── LLM: untrusted until verified ─────────────────┐
            │ agent reads diff / failures / code with read-only tools    │
            │ ─► writes claims, each citing stored evidence              │
            └───────────────────────────────┬────────────────────────────┘
            ┌─────────────── deterministic: authoritative ───────────────┐
            │ citation check ─► entailment judge ─► retry ≤ 2            │
            │ ─► VERIFIED root cause  or  INSUFFICIENT_EVIDENCE          │
            └────────────────────────────────────────────────────────────┘
```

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

**Provider:** NVIDIA's OpenAI-compatible endpoint is the only one. **Pinned model:** `nvidia/nemotron-3.5-bolt-e4b` for the agent, the baseline and the judge. The endpoint must support tool calls.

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
3. **Run** (`src/testing`). Runs the full suite once per commit with the JSON reporter, then reruns every test that failed at *either* commit 3 more times at *both* commits. Children get an explicit environment (`extendEnv: false`), a timeout and a memory limit. On timeout, the whole process tree is killed.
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

_Final 3-run table: pending. The 3-pass run of A, C, D and E on all 30 cases is in progress. This section will hold the mean and range, real-only versus injected versus combined, and the dropped count, with the results file named. Error analysis so far: [eval/errors.md](eval/errors.md)._

---

## How long does an analysis take?

For a user, one `analyze` run is one PR. On small repos like those tested (commander, luxon), expect about **1–3 minutes**. This is an **estimate** from the eval's pace, not a timed benchmark:

| Step | Typical time |
|---|---|
| Install plus suite at both commits, plus reruns | about as long as the project's own CI test job |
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

## Gate log
| Gate | Day | Decision | Numbers |
|---|---|---|---|
| K1 / P0.6 | 9 Dec 2026 | Passed: at least 8 real cases | 9 real cases (commander.js, luxon), each label from observed test facts |
| K2/K3 / P1.6 | 14 | _to fill from the final run_ | |
| G2 (K4–K6) | 14 | _to fill from the final 3-run table_ | |

## Known limits
- The PR head is tested, not the merge result.
- TypeScript/JavaScript with Jest or Vitest only.
- Repos that need services (databases, network) are dropped or classified `ENV_*` / `BASELINE_UNAVAILABLE`.
- Entailment is an LLM judgment, and a verified report can still be wrong.
- 9 real cases is not a benchmark. The results show the method works on these cases; they do not show how often it is right in general.
- `analyze` runs the PR's code on your machine; use the Docker sandbox for untrusted PRs.
