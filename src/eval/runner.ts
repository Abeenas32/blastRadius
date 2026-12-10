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
import type { Checkpoint } from "./checkpoint.js";
import { countUnsupportedClaims, verifyCitations } from "../verify/citations.js";
import type { Investigation } from "../agent/investigate.js";
import { AGENT_CONFIGS, type AgentConfig, type AgentResult, type CaseResult } from "./score.js";

// Configs scored here (ARCH 11): B = classifier only (always), A = naive baseline, C/D/E = classifier + agent with
// verification none / citations / full. Every config goes through the real pipeline functions (runPipeline,
// investigateRun -> verifyWithRetry): no eval-only shortcuts. C, D and E share the LLM cache, so their identical
// first attempts are paid once.

export type EvalOptions = {
  cases: readonly EvalCase[];
  config: Config;
  runs: number; // LLM runs per case, each with its own runIndex (the classifier part is deterministic, done once)
  baseline: { complete: CompleteFn; cache: LlmCache; model: string } | undefined; // config A; undefined = skip
  agents: Partial<Record<AgentConfig, Omit<InvestigateDeps, "runIndex">>>; // configs C/D/E to run; {} = none
  ledger: SpendLedger | undefined; // where spend is read from (cost per case); undefined = no LLM, no cost
  checkpoint?: Checkpoint | undefined; // save-as-you-go: reuse finished cases, record each new one (eval/checkpoint.ts)
};

export type EvalRun = { results: CaseResult[]; budgetHit: boolean };

/** Where a case's repo is cloned. Shared with eval/docker/warm.ts, which must fill exactly these folders. */
export const caseRepoDir = (workDir: string, repo: string): string => join(workDir, "repos", repo.replace(/[^\w.-]+/g, "_"));
const isBudgetError = (err: unknown): boolean => isChangePilotError(err) && err.code === BUDGET_EXCEEDED;

/**
 * Run the configs over the labelled cases, one case at a time (test suites may share ports). A case that cannot
 * run is recorded as ERROR and reported as "dropped". Reaching the spend limit stops the eval and keeps the
 * results so far (budgetHit = true; the CLI then exits with code 3).
 */
export async function runEval(opts: EvalOptions): Promise<EvalRun> {
  const { config } = opts;
  const agentConfigs = AGENT_CONFIGS.filter((c) => opts.agents[c] !== undefined);
  if ((opts.baseline || agentConfigs.length > 0) && !opts.ledger) throw evalError("internal: LLM configs need a spend ledger");

  const results: CaseResult[] = [];

  for (const c of opts.cases) {
    const saved = opts.checkpoint?.lookup(c);
    if (saved !== undefined) {
      log.info(`case ${c.id} (${c.source}): reused from checkpoint`);
      results.push(...saved);
      continue;
    }
    const started = Date.now();
    log.info(`case ${c.id} (${c.source})`);
    const caseConfig = applyOverrides(config, c.config);
    const firstOfCase = results.length; // this case's results are results.slice(firstOfCase) once it finishes

    try {
      // Steps 1-4 once per case: ground truth does not change between LLM runs.
      const repoDir = caseRepoDir(config.workDir, c.repo);
      await ensureClone(c.repo, repoDir);
      await ensureCommit(repoDir, c.baseSha);
      await ensureCommit(repoDir, c.prSha);
      const out = await runPipeline({ repoDir, baseSha: c.baseSha, prSha: c.prSha, config: caseConfig });
      const pipelineMs = Date.now() - started;

      // LLM configs only run where there is a labelled root cause to score them against (saves budget).
      const scorable = c.rootCauseFile !== undefined;
      const runA = scorable && opts.baseline !== undefined;
      const runAgents = scorable ? agentConfigs : [];
      const runCount = runA || runAgents.length > 0 ? opts.runs : 1;

      for (let run = 0; run < runCount; run++) {
        const t0 = Date.now();
        const spentBefore = opts.ledger?.total() ?? 0;

        const base = runA
          ? await runBaseline(
              { diff: out.diffText, failureLog: out.prFailureLog },
              { ...opts.baseline!, runIndex: run, maxDiffChars: config.maxDiffChars, maxLogChars: config.maxLogChars },
            )
          : undefined;

        // Each agent config is the full pipeline: if the classifier says "do not investigate", the agent does not
        // run, and the case scores as wrong when a root cause was expected. That is the honest number.
        const agents: Partial<Record<AgentConfig, AgentResult>> = {};
        for (const cfg of runAgents) {
          if (!needsInvestigation(out.classified.overall)) {
            agents[cfg] = { status: "not_investigated", predictedFile: undefined, citationsValid: undefined, claimCounts: undefined, attempts: 0, detail: undefined };
            continue;
          }
          const run_ = await investigateRun(repoDir, c.prSha, out, { ...opts.agents[cfg]!, runIndex: run });
          agents[cfg] = toAgentResult(run_.investigations[0]);
        }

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
          baselineClaims: base?.report ? countUnsupportedClaims(base.report, base.evidence) : undefined,
          agents,
          costUsd: (opts.ledger?.total() ?? 0) - spentBefore,
          ms: pipelineMs + (Date.now() - t0),
          error: base?.error,
        });
      }
      // Saved only after ALL runs of the case finished: a half-done case is never reused as if it were complete.
      await opts.checkpoint?.record(c, results.slice(firstOfCase));
    } catch (err) {
      if (isBudgetError(err)) {
        log.warn(`${(err as Error).message} Stopping the eval; results so far are kept.`);
        return { results, budgetHit: true };
      }
      log.warn(`case ${c.id} dropped: ${(err as Error).message}`);
      results.push({
        caseId: c.id, source: c.source, run: 0, expected: c.expectedClassification, actual: "ERROR",
        expectedFile: c.rootCauseFile, predictedFile: undefined, baselineAttempted: false, validOutput: false,
        baselineClaims: undefined, agents: {},
        costUsd: 0, ms: Date.now() - started, error: (err as Error).message,
      });
    }
  }
  return { results, budgetHit: false };
}

/** Score-relevant facts of the first failure group's investigation (the case label names one root cause). */
function toAgentResult(inv: Investigation | undefined): AgentResult {
  if (inv === undefined) {
    return { status: "no_report", predictedFile: undefined, citationsValid: undefined, claimCounts: undefined, attempts: 0, detail: "no failure group" };
  }
  const res = inv.result;
  if (res.status === "no_report") {
    return { status: "no_report", predictedFile: undefined, citationsValid: undefined, claimCounts: undefined, attempts: res.attempts, detail: res.agent.reason };
  }
  const report = res.status === "verified" ? res.report : res.lastReport;
  return {
    status: res.status,
    predictedFile: res.status === "verified" ? report.rootCause.file : undefined,
    // Checked again here for every config, so C (never verified) is measured by the same rule as D and E.
    citationsValid: verifyCitations(report, inv.evidence).ok,
    claimCounts: countUnsupportedClaims(report, inv.evidence),
    attempts: res.attempts,
    detail: res.status === "insufficient_evidence" ? res.problems.join("; ") : undefined,
    droppedClaims: res.status === "verified" ? res.droppedClaims : undefined,
  };
}
