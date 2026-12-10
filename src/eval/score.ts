import type { Classification } from "../classifier/types.js";
import { normalizePath } from "../utils/normalize.js";
import type { VerifyLevel } from "../verify/gate.js";

// Pure scoring functions: no I/O, trivially unit-testable.
// Configs (ARCH 11): A naive baseline, B classifier only, C agent without verification, D + citation check,
// E + entailment. Real and injected are always reported separately (section 6.1), with case counts.

export { normalizePath }; // one path normalizer for the whole project (invariant 6), re-exported for callers

export const AGENT_CONFIGS = ["C", "D", "E"] as const;
export type AgentConfig = (typeof AGENT_CONFIGS)[number];
export const AGENT_LEVELS: Record<AgentConfig, VerifyLevel> = { C: "none", D: "citations", E: "full" };

/** Claims of one report and how many of them have an invalid citation (layer 2), for the unsupported-claim rate. */
export type ClaimCounts = { claims: number; unsupported: number };

export type AgentResult = {
  // verified: shown to the user (for C: shown unchecked); insufficient_evidence: rejected after the retries;
  // no_report: the agent never produced a valid report; not_investigated: the classifier said not to investigate
  status: "verified" | "insufficient_evidence" | "no_report" | "not_investigated";
  predictedFile: string | undefined; // the root cause SHOWN to the user: only when status is "verified"
  citationsValid: boolean | undefined; // layer-2 check of the last report (C: checked after the fact); undefined = none
  claimCounts: ClaimCounts | undefined; // of the last report
  attempts: number;
  detail: string | undefined;
  droppedClaims?: number | undefined; // > 0: verified as a partial report (idea 3)
};

export type CaseResult = {
  caseId: string;
  source: "real" | "injected";
  // 0-based run index (LLM runs differ; the classifier part is deterministic)
  run: number;
  expected: Classification;
  // ERROR = the case could not be run (it is dropped and reported)
  actual: Classification | "ERROR";
  // labelled root-cause file, if the case has one
  expectedFile: string | undefined;
  // what config A answered; undefined when it gave no valid answer
  predictedFile: string | undefined;
  baselineAttempted: boolean;
  // did config A return schema-valid JSON?
  validOutput: boolean;
  // config A's claims checked against what it was shown (A is never verified; this measures how often it is unsupported)
  baselineClaims: ClaimCounts | undefined;
  // configs C, D, E: one entry per config that ran on this case
  agents: Partial<Record<AgentConfig, AgentResult>>;
  costUsd: number;
  ms: number;
  error: string | undefined;
};

export type Ratio = { correct: number; total: number; pct: number };
const ratio = (correct: number, total: number): Ratio => ({ correct, total, pct: total === 0 ? 0 : (100 * correct) / total });

const sameFile = (a: string | undefined, b: string | undefined): boolean =>
  a !== undefined && b !== undefined && normalizePath(a) === normalizePath(b);

/** Classification accuracy (config B). Cases that errored are excluded and counted separately as dropped. */
export function classificationAccuracy(results: readonly CaseResult[]): Ratio {
  const ran = results.filter((r) => r.actual !== "ERROR");
  return ratio(ran.filter((r) => r.actual === r.expected).length, ran.length);
}

/** Root-cause accuracy of config A: predicted file equals the labelled file. Invalid output counts as wrong. */
export function rootCauseAccuracy(results: readonly CaseResult[]): Ratio {
  const scored = results.filter((r) => r.baselineAttempted && r.expectedFile !== undefined);
  return ratio(scored.filter((r) => sameFile(r.predictedFile, r.expectedFile)).length, scored.length);
}

const ranConfig = (results: readonly CaseResult[], cfg: AgentConfig) =>
  results.flatMap((r) => (r.agents[cfg] && r.expectedFile !== undefined ? [{ r, a: r.agents[cfg]! }] : []));

/**
 * Root-cause accuracy of an agent config: the SHOWN root cause equals the label. INSUFFICIENT_EVIDENCE, no report
 * and "not investigated" all count as not correct (the honest number for each config).
 */
export function agentRootCauseAccuracy(results: readonly CaseResult[], cfg: AgentConfig = "C"): Ratio {
  const scored = ranConfig(results, cfg);
  return ratio(scored.filter(({ r, a }) => a.status === "verified" && sameFile(a.predictedFile, r.expectedFile)).length, scored.length);
}

/** Share of investigations that ended INSUFFICIENT_EVIDENCE (K5). Denominator: cases where the agent ran. */
export function insufficientRate(results: readonly CaseResult[], cfg: AgentConfig): Ratio {
  const ran = ranConfig(results, cfg).filter(({ a }) => a.status !== "not_investigated");
  return ratio(ran.filter(({ a }) => a.status === "insufficient_evidence").length, ran.length);
}

/** Verified but wrong (ARCH 6): among reports that passed verification, how many name the wrong file. */
export function verifiedButWrong(results: readonly CaseResult[], cfg: AgentConfig): Ratio {
  const verified = ranConfig(results, cfg).filter(({ a }) => a.status === "verified");
  return ratio(verified.filter(({ r, a }) => !sameFile(a.predictedFile, r.expectedFile)).length, verified.length);
}

/** Citation validity: share of final reports whose every citation passes layer 2. */
export function citationValidity(results: readonly CaseResult[], cfg: AgentConfig): Ratio {
  const withReport = ranConfig(results, cfg).filter(({ a }) => a.citationsValid !== undefined);
  return ratio(withReport.filter(({ a }) => a.citationsValid === true).length, withReport.length);
}

/** Unsupported-claim rate (P1.7/K4): claims with an invalid citation over all claims, for A or an agent config. */
export function unsupportedClaimRate(results: readonly CaseResult[], cfg: AgentConfig | "A"): Ratio {
  const counts = results.flatMap((r) => {
    const c = cfg === "A" ? r.baselineClaims : r.agents[cfg]?.claimCounts;
    return c ? [c] : [];
  });
  return ratio(counts.reduce((s, c) => s + c.unsupported, 0), counts.reduce((s, c) => s + c.claims, 0));
}

export const droppedCases = (results: readonly CaseResult[]): string[] => [
  ...new Set(results.filter((r) => r.actual === "ERROR").map((r) => r.caseId)),
];

export const totalCost = (results: readonly CaseResult[]): number => results.reduce((sum, r) => sum + r.costUsd, 0);

/** Mean and range of a per-run metric across runs (the final table reports mean and range, section 6.4). */
export function acrossRuns(results: readonly CaseResult[], metric: (rs: readonly CaseResult[]) => Ratio) {
  const runs = [...new Set(results.map((r) => r.run))].sort((a, b) => a - b);
  const pcts = runs.map((run) => metric(results.filter((r) => r.run === run)).pct);
  if (pcts.length === 0) return { mean: 0, min: 0, max: 0, runs: 0 };
  return { mean: pcts.reduce((a, b) => a + b, 0) / pcts.length, min: Math.min(...pcts), max: Math.max(...pcts), runs: pcts.length };
}

const fmt = (r: Ratio): string => `${r.pct.toFixed(1)}% (${r.correct}/${r.total})`;

/** Plain-text summary: real, injected and combined, each number next to its denominator. */
export function formatSummary(results: readonly CaseResult[]): string {
  const lines: string[] = [];
  const subsets = [
    ["real", results.filter((r) => r.source === "real")],
    ["injected", results.filter((r) => r.source === "injected")],
    ["combined", results],
  ] as const;
  for (const [name, rs] of subsets) {
    if (rs.length === 0) continue;
    // mean and range across runs, or n/a when that config did not run on this subset
    const across = (metric: (rs: readonly CaseResult[]) => Ratio): string => {
      if (metric(rs).total === 0) return "n/a";
      const range = acrossRuns(rs, metric);
      return `${range.mean.toFixed(1)}% mean over ${range.runs} run(s), range ${range.min.toFixed(1)}-${range.max.toFixed(1)}% (${metric(rs).total} scored)`;
    };
    lines.push(
      `[${name}] classification (B): ${fmt(classificationAccuracy(rs.filter((r) => r.run === 0)))}`,
      `[${name}] root cause A (naive baseline): ${across(rootCauseAccuracy)}; unsupported claims ${fmt(unsupportedClaimRate(rs, "A"))}`,
    );
    for (const cfg of AGENT_CONFIGS) {
      if (ranConfig(rs, cfg).length === 0) continue;
      lines.push(
        `[${name}] root cause ${cfg} (verify: ${AGENT_LEVELS[cfg]}): ${across((x) => agentRootCauseAccuracy(x, cfg))}; ` +
          `INSUFFICIENT ${fmt(insufficientRate(rs, cfg))}; verified-but-wrong ${fmt(verifiedButWrong(rs, cfg))}; ` +
          `citations valid ${fmt(citationValidity(rs, cfg))}; unsupported claims ${fmt(unsupportedClaimRate(rs, cfg))}`,
      );
    }
  }
  const dropped = droppedCases(results);
  lines.push(`dropped cases: ${dropped.length}${dropped.length ? ` (${dropped.join(", ")})` : ""}`);
  lines.push(`model cost at list price (cached calls were not charged again): $${totalCost(results).toFixed(4)}`);
  return lines.join("\n");
}

/** Idea 3: share of verified reports (out of scored cases) that were partial, i.e. had failed claims removed. */
export function partialReportRate(results: readonly CaseResult[], cfg: AgentConfig): Ratio {
  const verified = ranConfig(results, cfg).filter(({ a }) => a.status === "verified");
  return ratio(verified.filter(({ a }) => (a.droppedClaims ?? 0) > 0).length, verified.length);
}
