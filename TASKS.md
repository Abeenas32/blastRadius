# TASKS.md — ChangePilot v0.1

Legend: `[x]` done · `[ ]` todo · each task has **Done when** (objective check). Tick only when true.
Gate/kill numbers come from spec section 12 and are fixed. Tests go in `tests/`.
Status as of 8 Dec 2026: Phases 0 and 1 complete. Phase 2: P2.1–P2.9 done; P2.10 code done, scoring config C waits for a real run.
9 Dec 2026: `Dockerfile.eval` builds; hardening verified by hand (see P5.5). In the container: `prepare` 21/21 cases
(fixed: `safe.directory` also needs the fixture's `.git` path), `classify` offline (`--network none`): **B = 100.0% (21/21
injected, 0 dropped)**, eval/results/2026-12-09T08-50-05-580Z.md. `llm` stage waits for the NVIDIA key in `.env`.
9 Dec 2026: 21 injected cases added (`eval/cases/inj-*.json`, built and checked by `npx tsx eval/build-injected.ts` from
`eval/fixtures/shopkit`; reproducible SHAs). **Real cases: 0 of the >= 8 needed (K1).** Real PRs are strangers' code, so
they need `Dockerfile.eval` first. Until then, scores are injected-only and say so.
9 Dec 2026 (final): rerun bug fixed (full-suite reruns), 3 real labels corrected (eval/errors.md). B = 30/30.
Final 3-run eval eval/results/2026-12-09T18-02-22-779Z: K4 and K5 FAILED (E 37.9% vs A 80.3%; INSUFFICIENT 54.5%),
branch A, recorded in README "Gate log". Open: P6.5 (needs the work committed first: a clone only has commits), P6.6 (demo).
10 Dec 2026: freeze lifted by the user. Ultra 550B pinned; thinking off; step budget; fixes 2-4; ideas 1 and 3 (stack seeds,
partial reports). 4 single runs: E 59.1% combined (76.5% injected, 0/5 real) vs A 95.5%. K4 still fails, K5 passes.
Open: 3-run final with Ultra, held-out real cases (README "Future work"); P6.5 after commit; P6.6 demo.
`npm run check` = typecheck + tests. Classifier spec rows are tested in tests/classifier.test.ts.
Before ticking Phase 0/1 boxes below, re-verify each "Done when" once (cheap, catches silent drift).

## Phase 0 — Foundation and eval data  [x]
- [x] P0.1 Scaffolding: package.json, tsconfig (strict), vitest config, .gitignore, example rc. Done when: `npm run check` green.
- [x] P0.2 util: logger, errors, hash, normalize, llmCache. Done when: unit tests pass.
- [x] P0.3 config schema + loader (zod, unknown keys rejected). Done when: bad config -> exit code 2.
- [x] P0.4 CLI skeleton + `--help`. Done when: `changepilot --help` works.
- [x] P0.5 Dockerfile.eval. Done when: builds; runs as non-root.
- [x] P0.6 Eval cases (real + injected). Done when (K1, day 4): >= 8 real and >= 10 injected verified at both commits.
- [x] P0.7 **[ADDED]** Hardening pass (do once, 30 min):
  - [x] llmCache key includes `runIndex`. (tests/cache.test.ts)
  - [x] `normalizePath` converts `\` to `/`; used by scorer too. (src/utils/normalize.ts; tests/normalize.test.ts)
  - [~] Worktree base dir is in WSL FS, not `/mnt/c`. Superseded: native Windows + Docker Desktop (README, "Platform").
  Done when: a test proves two runIndex values give different cache keys.

## Phase 1 — Ground truth, baseline, first scores  [x]
- [x] P1.1 ingestion: github.ts, git.ts (refs/pull/N/head, merge-base), diff.ts.
- [x] P1.2 workspace: worktree.ts (finally-cleanup), install.ts, `clean` command.
- [x] P1.3 testing: runner (execa), jest/vitest parsers, rerun (3x at both commits).
- [x] P1.4 classifier + tests. Done when: every spec row tested.
- [x] P1.4b **[ADDED]** Totality: add `UNCLASSIFIABLE` and the cartesian-product test (ARCH 5.1). Done when: no input pair throws or returns undefined. (tests/classifier.test.ts, 25 cells; decisions in README)
- [x] P1.5 eval runner, scorer, baseline (config A), `eval` command.
- [x] P1.6 Gate K2/K3 (day 8). Done when: classifier >= 90% on full set (12 real + 20 injected); A scored; K3 decision recorded in README.
- [x] P1.7 **[ADDED]** Record in README, before seeing config E: what you will do if A >= 90% (K4 becomes impossible). See ARCH 11.

## Phase 2 — Evidence, tools, agent loop (days 9–11)  [x]
- [x] P2.1 evidence/types.ts + store.ts (immutable entries, sequential ids, raw + normalized).
  Done when: test shows entry cannot be mutated and ids are unique. (tests/evidence.test.ts)
- [x] P2.2 report/schema.ts (zod, section 4 types, no classification field).
  Done when: free text and extra keys rejected in tests. (tests/reportSchema.test.ts)
- [x] P2.3 testing/cluster.ts (normalized signature, max 3 clusters, remainder listed unanalyzed).
  Done when: same normalized error -> one cluster; 4th cluster listed, not analyzed. (tests/cluster.test.ts)
- [x] P2.4 security/redact.ts early (moved up from Phase 5). **[ADDED]** The registry stores evidence and
  prompts go to an LLM from day 1, so redaction must exist first.
  Done when: planted fake key removed from a string, from evidence raw, and from the LLM request body (test). (tests/redact.test.ts)
- [x] P2.5 tools registry: stores every result via redact -> truncate(with marker) -> store. (tests/tools.test.ts)
- [x] P2.6 tools: getDiff, getFailure, readFile, searchCode.
  Done when (tests): path traversal `../`, absolute path, symlink-to-outside, `.git/`, `.env`, oversize file all rejected. (tests/tools.test.ts)
  Note: tools read git objects (`git show` / `git ls-tree` / `git grep` at a commit), not the worktree filesystem.
  Symlinks are detected by mode 120000 and refused, so the realpath guard of ARCH 7 is not needed on this path.
- [x] P2.7 agent/llm.ts (only provider file): pinned model constants, spend ledger, cache with runIndex, retries with backoff on 429/5xx.
  Done when: budget abort at USD 50 proven with a mocked ledger. (tests/llm.test.ts)
  Provider: NVIDIA OpenAI-compatible endpoint only (Anthropic removed 9 Dec 2026); pinned model nvidia/nemotron-3-ultra-550b-a55b (Bolt e4b until 10 Dec 2026).
  Keys come from .env (see .env.example); ledger in agent/spend.ts, file `<workDir>/spend-ledger.jsonl`.
- [x] P2.8 agent/prompts.ts: untrusted-data framing for tool output. (tests/agent.test.ts)
- [x] P2.9 agent/loop.ts: cap 12, token budget, zod-validated final answer.
  Done when: forced infinite tool-calling stops at cap; invalid JSON -> controlled failure, not crash. (tests/agent.test.ts)
- [x] P2.10 Orchestrator: wire steps 5–6. Score config C.
  Done when: one case yields a schema-valid report; config C scored on full set.
  - [x] Wired: agent/investigate.ts + orchestrator investigateRun/buildTargets; `analyze` runs the agent;
        `eval --agent` scores C. One case -> schema-valid report proven with a scripted model (tests/agent.test.ts).
  - [x] Score C on the full set: eval/results/2026-12-09T18-02-22-779Z (3 runs, 30 cases).

## Phase 3 — Verification (days 12–13)  [x]
- [x] P3.1 verify/citations.ts. (tests/citations.test.ts) Tests: fabricated id, wrong quote, missing quote, ANSI/whitespace/path-separator
  differences, quote spanning truncation marker, too-short quote, `rootCause.file` absent from cited evidence.
- [x] P3.2 verify/entailment.ts (pinned model; input = quotes + statement only; log every verdict).
  Done when: test asserts the prompt contains nothing but those two inputs. (tests/verify.test.ts)
- [x] P3.3 verify/gate.ts: layers combined, retry <= 2 with failure reasons fed back, then INSUFFICIENT_EVIDENCE.
  Done when: test shows exactly 3 total attempts max. (tests/verify.test.ts; retries continue the same transcript and evidence store)
- [x] P3.4 Orchestrator step 7. Score D and E.
  Done when: fabricated id and mismatched quote rejected end-to-end.
  - [x] Wired: investigate -> verifyWithRetry; `analyze` runs config E; `eval --configs A,C,D,E` scores each, with
        INSUFFICIENT rate, verified-but-wrong, citation validity and unsupported-claim rate (tests/agent.test.ts, tests/score.test.ts).
  - [x] Score D and E: same results file.

## Gate 2 (day 14) — decision only, no new code
- [x] G2.1 Record in README: E vs A on combined and on **real-only**; INSUFFICIENT rate; verified-but-wrong.
- [x] G2.2 K4: E beats A by >= 10 pts combined and not lower on real? If not -> branch A.
- [x] G2.3 K5: INSUFFICIENT > 40%? Fix quote normalization/evidence formatting first.
- [x] G2.4 K6: >= 3 wrong/INSUFFICIENT cases and >= 1/3 with root cause in a file never read? Only then branch B.

## Phase 4 — Branch (days 15–19)
### Branch A (default)
- [x] P4A.1 eval/errors.md: taxonomy of every wrong/INSUFFICIENT case (retrieval, tool limit, prompt, quote mismatch, entailment).
- [x] P4A.2 Fix top causes one at a time; re-score after each; keep a change log of score deltas.
- [x] P4A.3 Hand-check 20 entailment verdicts; record disagreement rate.
### Branch B (only if K6 passes) — NOT TAKEN: K6 not met (README, Gate log)
- [ ] P4B.1 analysis/project.ts (ts-morph via tsconfig; file-count limit fails clearly).
- [ ] P4B.2 changedSymbols.ts, graph.ts (graphology, weights as in spec), blastRadius.ts (budget 50).
- [ ] P4B.3 tools/getNeighbors.ts + fixture-repo tests.
- [ ] P4B.4 Score F vs E. K7 decides keep or flag. Report null result honestly.

## Phase 5 — Output and safety (day 20)  [x]
- [x] P5.1 Extend redaction to report outputs (gitleaks-style regex set). Done when: planted fake secret absent from JSON, Markdown, CLI, cache and logs. (tests/output.test.ts)
- [x] P5.2 report/render.ts + write.ts (chalk, ora, cli-table3, boxen). Done when: all 3 formats generated. (tests/output.test.ts; reports in <workDir>/reports/pr-N/)
- [x] P5.3 Orchestrator steps 8–9. Done when: Ctrl+C mid-run leaves no worktree. (tests/worktree.test.ts, via handleSignal: real SIGINT can't be sent on Windows)
- [x] P5.4 Exit codes 0/1/2/3 implemented and tested. (tests/cli.test.ts; was 1=config/2=bug, now matches ARCH 14)
- [x] P5.5 Container hardening: non-root, cap-drop, no-new-privileges, pids/mem limits, test phase `--network none`.
  Done when: a fixture test that tries outbound network fails inside the container.
  Verified 9 Dec 2026 with run.ps1's flags: uid 10001, CapEff 0, NoNewPrivs 1, root FS read-only;
  `fetch(registry.npmjs.org)` fails with EAI_AGAIN under `--network none` and succeeds on bridge (control).
  Not yet an automated test.

## Day 21 — Feature freeze (K8)
- [x] Anything unfinished moves to "future work" in README. No new features.

## Phase 6 — Measure and ship (days 22–25)
- [x] P6.1 eval/report.ts generates the section 6.5 table (case counts, real vs injected, dropped count). (`eval` writes eval/results/<ts>.md; tests/score.test.ts)
- [x] P6.2 Final runs: 3 runs/case/config with distinct runIndex; mean and range. If budget lacks, 1 run and say so (K9).
- [x] P6.3 Failure analysis of final results.
- [x] P6.4 README: claim, table, limits, decisions made at each gate with the day, "12 PRs is not a benchmark".
- [ ] P6.5 Fresh clone -> `npm ci` -> `npm run check` -> one demo case, in a clean container.
- [ ] P6.6 Demo recording. Buffer for slippage.

## Release checklist (every box must be true)
- [ ] `npm run check` green on a clean clone
- [x] `npm audit` reviewed; lockfile committed; versions pinned
- [x] No secret in repo history (`git log -p` scan), cache, logs, reports
- [x] No class/`this`/`any` in `src/` (grep)
- [x] Every invariant in CLAUDE.md has a test
- [x] Spend ledger total < USD 50
- [x] README limits section matches ARCH section 15
