import { join } from "node:path";
import type { InvestigateDeps } from "../agent/investigate.js";
import type { CompleteFn } from "../agent/llm.js";
import type { SpendLedger } from "../agent/spend.js";
import { needsInvestigation } from "../classifier/types.js";
import { applyOverrides, type Config } from "../config/schema.js";
import { ensureClone, ensureCommit } from "../ingestion/git.js";
import { investigateRun, runPipeline } from "../orchestrator/orchestrator.js";
import { BUDGET_EXCEEDED, evalError, isChangePilotError } from "../utils/error.js";
import type { LlmCache } from "../utils/llmCache.js";
import { log } from "../utils/logger.js";
import { runBaseline } from "./baseline.js";
import type { EvalCase } from "./cases.js";
import type { CaseResult } from "./score.js";

// Configs scored here (ARCH 11): B = classifier only (always), A = naive baseline, C = classifier + agent, no verify.
// Every config goes through the real pipeline functions (runPipeline, investigateRun): no eval-only shortcuts.

export type EvalOptions = {
  cases: readonly EvalCase[];
  config: Config;
  runs: number; // LLM runs per case, each with its own runIndex (the classifier part is deterministic, done once)
  baseline: { complete: CompleteFn; cache: LlmCache; model: string } | undefined; // config A; undefined = skip
  agent: Omit<InvestigateDeps, "runIndex"> | undefined; // config C; undefined = skip
  ledger: SpendLedger | undefined; // where spend is read from (cost per case); undefined = no LLM, no cost
};

export type EvalRun = { results: CaseResult[]; budgetHit: boolean };

const slug = (repo: string): string => repo.replace(/[^\w.-]+/g, "_");
const isBudgetError = (err: unknown): boolean => isChangePilotError(err) && err.code === BUDGET_EXCEEDED;

/**
 * Run the configs over the labelled cases, one case at a time (test suites may share ports). A case that cannot
 * run is recorded as ERROR and reported as "dropped". Reaching the spend limit stops the eval and keeps the
 * results so far (budgetHit = true; the CLI then exits with code 3).
 */
export async function runEval(opts: EvalOptions): Promise<EvalRun> {
  const { config } = opts;
  if ((opts.baseline || opts.agent) && !opts.ledger) throw evalError("internal: LLM configs need a spend ledger");

  const results: CaseResult[] = [];

  for (const c of opts.cases) {
    const started = Date.now();
    log.info(`case ${c.id} (${c.source})`);
    const caseConfig = applyOverrides(config, c.config);

    try {
      // Steps 1-4 once per case: ground truth does not change between LLM runs.
      const repoDir = join(config.workDir, "repos", slug(c.repo));
      await ensureClone(c.repo, repoDir);
      await ensureCommit(repoDir, c.baseSha);
      await ensureCommit(repoDir, c.prSha);
      const out = await runPipeline({ repoDir, baseSha: c.baseSha, prSha: c.prSha, config: caseConfig });
      const pipelineMs = Date.now() - started;

      // LLM configs only run where there is a labelled root cause to score them against (saves budget).
      const scorable = c.rootCauseFile !== undefined;
      const runA = scorable && opts.baseline !== undefined;
      const runC = scorable && opts.agent !== undefined;
      const runCount = runA || runC ? opts.runs : 1;

      for (let run = 0; run < runCount; run++) {
        const t0 = Date.now();
        const spentBefore = opts.ledger?.total() ?? 0;

        const base = runA
          ? await runBaseline(
              { diff: out.diffText, failureLog: out.prFailureLog },
              { ...opts.baseline!, runIndex: run, maxDiffChars: config.maxDiffChars, maxLogChars: config.maxLogChars },
            )
          : undefined;

        // Config C is the full pipeline: if the classifier says "do not investigate", the agent does not run,
        // and the case scores as wrong when a root cause was expected. That is the honest number for C.
        const agentRun =
          runC && needsInvestigation(out.classified.overall)
            ? await investigateRun(repoDir, c.prSha, out, { ...opts.agent!, runIndex: run })
            : undefined;
        const first = agentRun?.investigations[0]?.outcome;

        results.push({
          caseId: c.id,
          source: c.source,
          run,
          expected: c.expectedClassification,
          actual: out.classified.overall,
          expectedFile: c.rootCauseFile,
          predictedFile: base?.report?.rootCause.file,
          baselineAttempted: runA,
          validOutput: base?.report !== undefined,
          agent: {
            attempted: runC,
            predictedFile: first?.ok ? first.report.rootCause.file : undefined,
            validOutput: first?.ok === true,
            outcome: first === undefined ? (runC ? "not investigated" : undefined) : first.ok ? "report" : first.reason,
          },
          costUsd: (opts.ledger?.total() ?? 0) - spentBefore,
          ms: pipelineMs + (Date.now() - t0),
          error: base?.error,
        });
      }
    } catch (err) {
      if (isBudgetError(err)) {
        log.warn(`${(err as Error).message} Stopping the eval; results so far are kept.`);
        return { results, budgetHit: true };
      }
      log.warn(`case ${c.id} dropped: ${(err as Error).message}`);
      results.push({
        caseId: c.id, source: c.source, run: 0, expected: c.expectedClassification, actual: "ERROR",
        expectedFile: c.rootCauseFile, predictedFile: undefined, baselineAttempted: false, validOutput: false,
        agent: { attempted: false, predictedFile: undefined, validOutput: false, outcome: undefined },
        costUsd: 0, ms: Date.now() - started, error: (err as Error).message,
      });
    }
  }
  return { results, budgetHit: false };
}
