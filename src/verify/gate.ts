import { resumeMessages, runAgent, type AgentDeps, type AgentOutcome } from "../agent/loop.js";
import { verificationFailedMessage } from "../agent/prompts.js";
import type { ToolRegistry } from "../agent/tools/index.js";
import type { EvidenceEntry } from "../evidence/types.js";
import type { RootCauseReport } from "../report/schema.js";
import { log } from "../utils/logger.js";
import { claimCitationsValid, verifyCitations, type QuoteHint } from "./citations.js";
import { checkEntailment, type EntailmentDeps, type EntailmentVerdict } from "./entailment.js";

// Pipeline step 7 (ARCH 6): schema (layer 1, inside runAgent) -> citations (layer 2) -> entailment (layer 3).
// A rejected report goes back to the agent WITH the reasons, at most maxRetries (2) times (invariant 5).
// Then the result is INSUFFICIENT_EVIDENCE: a valid outcome, not an error.

/** none = config C (no verification), citations = config D (layers 1-2), full = config E (layers 1-3). */
export type VerifyLevel = "none" | "citations" | "full";

export const MAX_VERIFY_RETRIES = 2; // invariant 5: hard cap, whatever the config says

export type GateDeps = {
  agent: AgentDeps;
  level: VerifyLevel;
  maxRetries: number; // config.maxRetries, clamped to MAX_VERIFY_RETRIES
  entailment: EntailmentDeps | undefined; // required when level is "full"
};

export type VerifiedOutcome =
  // verified: passed every layer the level asks for. For level "none" this means "not checked" (config C).
  // droppedClaims > 0: a PARTIAL report (idea 3). The claims that failed were removed; every claim left passed.
  | { status: "verified"; report: RootCauseReport; attempts: number; verdicts: EntailmentVerdict[]; droppedClaims?: number }
  | { status: "insufficient_evidence"; attempts: number; problems: string[]; lastReport: RootCauseReport; verdicts: EntailmentVerdict[] }
  // the agent never produced a schema-valid report (iteration cap, token budget, provider error)
  | { status: "no_report"; attempts: number; agent: Extract<AgentOutcome, { ok: false }> };

type LayerCheck = { problems: string[]; verdicts: EntailmentVerdict[]; hints: QuoteHint[] };

async function checkLayers(report: RootCauseReport, evidence: readonly EvidenceEntry[], deps: GateDeps): Promise<LayerCheck> {
  if (deps.level === "none") return { problems: [], verdicts: [], hints: [] };
  const citations = verifyCitations(report, evidence);
  // Entailment only runs on citations that exist: judging a made-up quote would waste a call and prove nothing.
  if (!citations.ok) return { problems: citations.problems, verdicts: [], hints: citations.hints };
  if (deps.level === "citations") return { problems: [], verdicts: [], hints: [] };
  if (!deps.entailment) throw new Error("internal: verify level 'full' needs entailment deps");

  const verdicts: EntailmentVerdict[] = [];
  for (const claim of report.claims) verdicts.push(await checkEntailment(claim, deps.entailment));
  const problems = verdicts
    .map((v, i) => (v.entailed ? undefined : `claim ${i + 1} is not supported by its quotes: ${v.reason}`))
    .filter((p): p is string => p !== undefined);
  return { problems, verdicts, hints: [] };
}

/**
 * Idea 3 (10 Dec 2026): after the last retry, keep the claims that pass instead of discarding the whole report.
 * Before this, one bad quote out of five turned a correct root cause into INSUFFICIENT_EVIDENCE.
 * The trust rule does not loosen:
 *  - a kept claim passed layer 2 on its own, and (level "full") the judge;
 *  - the pruned report must pass the FULL citation check again, so rootCause.file must still appear in evidence
 *    that a KEPT claim validly cites (a root cause supported only by dropped claims is still refused);
 *  - at least one claim must remain.
 * Judging the same claim again costs nothing: an identical request with the same runIndex is a cache hit.
 */
async function keepVerifiedClaims(
  report: RootCauseReport,
  evidence: readonly EvidenceEntry[],
  deps: GateDeps,
): Promise<{ report: RootCauseReport; dropped: number; verdicts: EntailmentVerdict[] } | undefined> {
  if (deps.level === "none") return undefined;
  let claims = report.claims.filter((c) => claimCitationsValid(c, evidence));
  const verdicts: EntailmentVerdict[] = [];
  if (deps.level === "full" && claims.length > 0) {
    if (!deps.entailment) throw new Error("internal: verify level 'full' needs entailment deps");
    const kept: typeof claims = [];
    for (const claim of claims) {
      const verdict = await checkEntailment(claim, deps.entailment);
      verdicts.push(verdict);
      if (verdict.entailed) kept.push(claim);
    }
    claims = kept;
  }
  if (claims.length === 0) return undefined;
  const pruned: RootCauseReport = { ...report, claims };
  if (!verifyCitations(pruned, evidence).ok) return undefined;
  return { report: pruned, dropped: report.claims.length - claims.length, verdicts };
}

/**
 * Run the agent, verify its report, and retry with feedback. At most 1 + maxRetries agent runs (3 by default).
 * `evidence` is read after each run: a retry may call more tools, which adds entries the next check must see.
 */
export async function verifyWithRetry(
  deps: GateDeps,
  input: { registry: ToolRegistry; firstMessage: string; evidence: () => readonly EvidenceEntry[] },
): Promise<VerifiedOutcome> {
  const retries = Math.min(Math.max(0, deps.maxRetries), MAX_VERIFY_RETRIES);
  let tokensLeft = deps.agent.tokenBudget; // one budget for the whole investigation, retries included
  let messages: Parameters<typeof runAgent>[1] = { registry: input.registry, firstMessage: input.firstMessage };
  const allVerdicts: EntailmentVerdict[] = [];

  for (let attempt = 1; ; attempt++) {
    const outcome = await runAgent({ ...deps.agent, tokenBudget: tokensLeft }, messages);
    if (!outcome.ok) return { status: "no_report", attempts: attempt, agent: outcome };
    tokensLeft = Math.max(0, tokensLeft - outcome.inputTokens - outcome.outputTokens);

    const { problems, verdicts, hints } = await checkLayers(outcome.report, input.evidence(), deps);
    allVerdicts.push(...verdicts);
    // Diagnostics: without this line a refusal leaves no trace of WHICH layer rejected WHICH claim (eval/errors.md).
    // `verdicts` is empty when the citation layer already failed: the judge only runs on citation-clean reports.
    if (problems.length > 0) {
      const layer = verdicts.length === 0 ? "citations" : "entailment";
      log.info(`verify (${deps.level}) attempt ${attempt} rejected by ${layer}: ${problems.join(" || ")}`);
    }
    if (problems.length === 0) return { status: "verified", report: outcome.report, attempts: attempt, verdicts: allVerdicts };
    if (attempt > retries) {
      const partial = await keepVerifiedClaims(outcome.report, input.evidence(), deps);
      if (partial !== undefined) {
        log.info(`verify (${deps.level}): partial report, kept ${partial.report.claims.length} claim(s), dropped ${partial.dropped}`);
        return { status: "verified", report: partial.report, attempts: attempt, verdicts: [...allVerdicts, ...partial.verdicts], droppedClaims: partial.dropped };
      }
      return { status: "insufficient_evidence", attempts: attempt, problems, lastReport: outcome.report, verdicts: allVerdicts };
    }
    messages = { registry: input.registry, messages: resumeMessages(outcome.transcript, verificationFailedMessage(problems, hints)) };
  }
}
