// P1.4: the deterministic classifier. One test per row of the spec's classification table (section 5),
// plus the whole-run rows, how per-test labels combine into one overall label, purity, and which labels
// send a PR to the agent. Behaviour for pairs the spec does NOT list is left to P1.4b (UNCLASSIFIABLE).
import { describe, expect, it } from "vitest";
import { classify, classifyTest } from "../src/classifier/classify.js";
import { needsInvestigation, type Classification } from "../src/classifier/types.js";
import type { CommitView, Observation } from "../src/testing/types.js";

// Four runs per commit: the full-suite run plus 3 reruns (ARCH 5.3).
const pass = (): Observation[] => Array.from({ length: 4 }, () => ({ status: "passed", failure: "" }));
const fail = (msg = "expected 1, got 2"): Observation[] => Array.from({ length: 4 }, () => ({ status: "failed", failure: msg }));
const flaky = (msg = "expected 1, got 2"): Observation[] => [
  { status: "passed", failure: "" },
  { status: "failed", failure: msg },
  { status: "passed", failure: "" },
  { status: "failed", failure: msg },
];

const ran = (tests: Record<string, Observation[]>): CommitView => ({ state: "ran", tests: new Map(Object.entries(tests)) });

describe("classifyTest: every per-test row of the spec table (section 5)", () => {
  const rows: [string, Observation[] | undefined, Observation[] | undefined, Classification][] = [
    ["passes / passes", pass(), pass(), "NO_ISSUE"],
    ["fails / passes", fail(), pass(), "FIXED_BY_PR"],
    ["fails, same failure / fails, same failure", fail("A"), fail("A"), "PRE_EXISTING"],
    ["fails, one failure / fails, a different failure", fail("A"), fail("B"), "CHANGED_FAILURE"],
    ["passes (stable) / fails (stable)", pass(), fail(), "REGRESSION"],
    ["passes (stable) / inconsistent", pass(), flaky(), "DETERMINISM_REGRESSION"],
    ["inconsistent / inconsistent", flaky(), flaky(), "PRE_EXISTING_FLAKY"],
    ["no such test / fails", undefined, fail(), "NEW_TEST_FAILS"],
    ["exists / no such test", pass(), undefined, "TEST_REMOVED"],
  ];

  it.each(rows)("%s -> %s", (_name, baseline, pr, expected) => {
    expect(classifyTest(baseline, pr)).toBe(expected);
  });

  it("a test that exists and fails at baseline but is gone at the PR is still TEST_REMOVED", () => {
    expect(classifyTest(fail(), undefined)).toBe("TEST_REMOVED");
  });

  it("compares failures by their (already normalized) text, not by run count", () => {
    expect(classifyTest(fail("A"), [{ status: "failed", failure: "A" }])).toBe("PRE_EXISTING");
  });
});

describe("classify: whole-run rows, decided before per-test comparison (ARCH 5.1 rule 4)", () => {
  it("fails to start identically at both commits -> ENV_PRE_EXISTING", () => {
    const view: CommitView = { state: "start_error", signature: "Cannot find module 'x'" };
    expect(classify(view, view).overall).toBe("ENV_PRE_EXISTING");
  });

  it("starts fine at baseline, fails to start at PR -> ENV_BROKEN_BY_PR", () => {
    const result = classify(ran({ t: pass() }), { state: "start_error", signature: "SyntaxError" });
    expect(result.overall).toBe("ENV_BROKEN_BY_PR");
  });

  it.each<CommitView>([
    ran({ t: pass() }),
    { state: "start_error", signature: "x" },
    { state: "unavailable", reason: "install failed" },
  ])("baseline cannot be set up, PR is anything (%#) -> BASELINE_UNAVAILABLE", (pr) => {
    expect(classify({ state: "unavailable", reason: "install failed" }, pr).overall).toBe("BASELINE_UNAVAILABLE");
  });

  it("whole-run rows ignore per-test data", () => {
    const result = classify({ state: "unavailable", reason: "x" }, ran({ t: fail() }));
    expect(result.tests).toEqual([]);
    expect(result.counts.BASELINE_UNAVAILABLE).toBe(1);
  });
});

describe("classify: per-test aggregation", () => {
  it("a clean run is NO_ISSUE and lists no tests", () => {
    const result = classify(ran({ a: pass(), b: pass() }), ran({ a: pass(), b: pass() }));
    expect(result.overall).toBe("NO_ISSUE");
    expect(result.tests).toEqual([]);
    expect(result.counts.NO_ISSUE).toBe(2);
  });

  it("the most actionable label wins overall; every non-NO_ISSUE test is listed, sorted by id", () => {
    const baseline = ran({ "b.test.ts::x": fail("A"), "a.test.ts::y": pass(), "c.test.ts::z": pass() });
    const pr = ran({ "b.test.ts::x": fail("A"), "a.test.ts::y": fail(), "c.test.ts::z": pass() });
    const result = classify(baseline, pr);
    expect(result.overall).toBe("REGRESSION");
    expect(result.tests).toEqual([
      { id: "a.test.ts::y", classification: "REGRESSION" },
      { id: "b.test.ts::x", classification: "PRE_EXISTING" },
    ]);
  });

  it("is pure: same input, same output", () => {
    const baseline = ran({ a: pass(), b: fail("A") });
    const pr = ran({ a: flaky(), b: fail("B"), c: fail() });
    expect(classify(baseline, pr)).toEqual(classify(baseline, pr));
  });
});

describe("needsInvestigation matches the spec's Action column", () => {
  const investigate: Classification[] = ["REGRESSION", "DETERMINISM_REGRESSION", "CHANGED_FAILURE", "NEW_TEST_FAILS", "ENV_BROKEN_BY_PR"];
  const report: Classification[] = [
    "NO_ISSUE", "FIXED_BY_PR", "PRE_EXISTING", "PRE_EXISTING_FLAKY", "ENV_PRE_EXISTING", "TEST_REMOVED", "BASELINE_UNAVAILABLE",
  ];
  it.each(investigate)("%s is investigated", (c) => expect(needsInvestigation(c)).toBe(true));
  it.each(report)("%s is reported, not investigated", (c) => expect(needsInvestigation(c)).toBe(false));
});
