import { resumeMessages, runAgent, type AgentDeps, type AgentOutcome } from "../agent/loop.js";
import { verificationFailedMessage } from "../agent/prompts.js";
import type { ToolRegistry } from "../agent/tools/index.js";
import type { EvidenceEntry } from "../evidence/types.js";
import type { RootCauseReport } from "../report/schema.js";
import { verifyCitations } from "./citations.js";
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
  | { status: "verified"; report: RootCauseReport; attempts: number; verdicts: EntailmentVerdict[] }
  | { status: "insufficient_evidence"; attempts: number; problems: string[]; lastReport: RootCauseReport; verdicts: EntailmentVerdict[] }
  // the agent never produced a schema-valid report (iteration cap, token budget, provider error)
  | { status: "no_report"; attempts: number; agent: Extract<AgentOutcome, { ok: false }> };

type LayerCheck = { problems: string[]; verdicts: EntailmentVerdict[] };

async function checkLayers(report: RootCauseReport, evidence: readonly EvidenceEntry[], deps: GateDeps): Promise<LayerCheck> {
  if (deps.level === "none") return { problems: [], verdicts: [] };
  const citations = verifyCitations(report, evidence);
  // Entailment only runs on citations that exist: judging a made-up quote would waste a call and prove nothing.
  if (!citations.ok || deps.level === "citations") return { problems: citations.ok ? [] : citations.problems, verdicts: [] };
  if (!deps.entailment) throw new Error("internal: verify level 'full' needs entailment deps");

  const verdicts: EntailmentVerdict[] = [];
  for (const claim of report.claims) verdicts.push(await checkEntailment(claim, deps.entailment));
  const problems = verdicts
    .map((v, i) => (v.entailed ? undefined : `claim ${i + 1} is not supported by its quotes: ${v.reason}`))
    .filter((p): p is string => p !== undefined);
  return { problems, verdicts };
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

    const { problems, verdicts } = await checkLayers(outcome.report, input.evidence(), deps);
    allVerdicts.push(...verdicts);
    if (problems.length === 0) return { status: "verified", report: outcome.report, attempts: attempt, verdicts: allVerdicts };
    if (attempt > retries) {
      return { status: "insufficient_evidence", attempts: attempt, problems, lastReport: outcome.report, verdicts: allVerdicts };
    }
    messages = { registry: input.registry, messages: resumeMessages(outcome.transcript, verificationFailedMessage(problems)) };
  }
}
