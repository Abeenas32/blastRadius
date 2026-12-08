// P3.4 scoring: per-config accuracy, INSUFFICIENT rate, verified-but-wrong, citation validity, unsupported claims.
import { describe, expect, it } from "vitest";
import {
  agentRootCauseAccuracy, citationValidity, formatSummary, insufficientRate, unsupportedClaimRate, verifiedButWrong,
  type AgentResult, type CaseResult,
} from "../src/eval/score.js";

const agent = (over: Partial<AgentResult>): AgentResult => ({
  status: "verified", predictedFile: "src/a.ts", citationsValid: true, claimCounts: { claims: 2, unsupported: 0 }, attempts: 1, detail: undefined, ...over,
});

const result = (caseId: string, source: "real" | "injected", e: AgentResult, a?: { claims: number; unsupported: number }): CaseResult => ({
  caseId, source, run: 0, expected: "REGRESSION", actual: "REGRESSION", expectedFile: "src/a.ts",
  predictedFile: "src\\a.ts", baselineAttempted: true, validOutput: true, baselineClaims: a,
  agents: { E: e }, costUsd: 0, ms: 0, error: undefined,
});

const results = [
  result("r1", "real", agent({})), // verified, right
  result("r2", "real", agent({ predictedFile: "src/b.ts" })), // verified, wrong
  result("i1", "injected", agent({ status: "insufficient_evidence", predictedFile: undefined, citationsValid: false, claimCounts: { claims: 1, unsupported: 1 } }), { claims: 4, unsupported: 3 }),
  result("i2", "injected", agent({ status: "not_investigated", predictedFile: undefined, citationsValid: undefined, claimCounts: undefined })),
];

describe("agent-config scoring", () => {
  it("accuracy counts only verified reports with the right file; everything else is wrong", () => {
    expect(agentRootCauseAccuracy(results, "E")).toMatchObject({ correct: 1, total: 4 });
  });
  it("INSUFFICIENT rate is over cases where the agent ran (not 'not investigated')", () => {
    expect(insufficientRate(results, "E")).toMatchObject({ correct: 1, total: 3 });
  });
  it("verified-but-wrong has verified reports as its denominator", () => {
    expect(verifiedButWrong(results, "E")).toMatchObject({ correct: 1, total: 2 });
  });
  it("citation validity is over reports that exist", () => {
    expect(citationValidity(results, "E")).toMatchObject({ correct: 2, total: 3 });
  });
  it("unsupported-claim rate sums claims, for A and for an agent config", () => {
    expect(unsupportedClaimRate(results, "A")).toMatchObject({ correct: 3, total: 4 });
    expect(unsupportedClaimRate(results, "E")).toMatchObject({ correct: 1, total: 5 });
  });
  it("the summary reports real, injected and combined separately", () => {
    const text = formatSummary(results);
    expect(text).toMatch(/\[real\][\s\S]*\[injected\][\s\S]*\[combined\]/);
    expect(text).toMatch(/root cause E \(verify: full\)/);
  });
});
