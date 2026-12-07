// P2.2: layer 1 of evidence-first enforcement. The model's final answer must be JSON in the exact report shape:
// free text, extra keys (classification, confidence) and claims without evidence are all rejected.
import { describe, expect, it } from "vitest";
import { parseReport } from "../src/report/parse.js";
import { RootCauseReportSchema } from "../src/report/schema.js";

const valid = {
  rootCause: { file: "src/math.ts", symbol: "add" },
  summary: "add() now subtracts.",
  claims: [{ statement: "The PR changed + to -.", evidence: [{ evidenceId: "ev_001", quote: "return a - b;" }] }],
};

describe("report schema (P2.2)", () => {
  it("accepts a valid report", () => {
    expect(RootCauseReportSchema.safeParse(valid).success).toBe(true);
    expect(parseReport("```json\n" + JSON.stringify(valid) + "\n```")).toEqual({ report: valid });
  });

  it("rejects free text", () => {
    expect(parseReport("The root cause is in src/math.ts because add() subtracts.")).toHaveProperty("error");
    expect(parseReport("{ not json }")).toHaveProperty("error");
  });

  it.each([
    ["classification at the top level", { ...valid, classification: "REGRESSION" }],
    ["confidence at the top level", { ...valid, confidence: 0.9 }],
    ["an extra key in rootCause", { ...valid, rootCause: { file: "src/math.ts", line: 3 } }],
    ["an extra key in a claim", { ...valid, claims: [{ ...valid.claims[0], confidence: "high" }] }],
    ["an extra key in an evidence ref", { ...valid, claims: [{ statement: "s", evidence: [{ evidenceId: "ev_001", quote: "q", note: "x" }] }] }],
  ])("rejects %s", (_name, report) => {
    expect(RootCauseReportSchema.safeParse(report).success).toBe(false);
    expect(parseReport(JSON.stringify(report))).toHaveProperty("error");
  });

  it.each([
    ["a claim with no evidence", { ...valid, claims: [{ statement: "s", evidence: [] }] }],
    ["an empty quote", { ...valid, claims: [{ statement: "s", evidence: [{ evidenceId: "ev_001", quote: "" }] }] }],
    ["a missing rootCause.file", { ...valid, rootCause: {} }],
    ["a missing summary", { rootCause: valid.rootCause, claims: valid.claims }],
  ])("rejects %s", (_name, report) => {
    expect(RootCauseReportSchema.safeParse(report).success).toBe(false);
  });
});
