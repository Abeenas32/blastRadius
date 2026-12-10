// P3.1: the deterministic citation verifier (ARCH 6, layer 2). Pure; no model involved.
import { describe, expect, it } from "vitest";
import { buildEvidenceEntry } from "../src/evidence/store.js";
import type { EvidenceEntry } from "../src/evidence/types.js";
import type { RootCauseReport } from "../src/report/schema.js";
import { truncateWithMarker } from "../src/utils/text.js";
import { verifyCitations } from "../src/verify/citations.js";

const DIFF = [
  "diff --git a/src/math.ts b/src/math.ts",
  "@@ -1 +1 @@",
  "-export const add = (a: number, b: number) => a + b;",
  "+export const add = (a: number, b: number) => a - b;",
].join("\n");

const FAILURE = "\u001b[31mAssertionError: expected -1 to be 3\u001b[0m\n    at tests\\math.test.ts:4:20";

const evidence: EvidenceEntry[] = [
  buildEvidenceEntry({ id: "ev_001", kind: "tool", source: "getFailure {}", raw: FAILURE }),
  buildEvidenceEntry({ id: "ev_002", kind: "tool", source: "getDiff {}", raw: DIFF }),
  buildEvidenceEntry({ id: "ev_003", kind: "tool", source: 'readFile {"path":"nope.ts"}', raw: "Error: file not found: nope.ts", isError: true }),
];

const report = (over: Partial<RootCauseReport> = {}): RootCauseReport => ({
  rootCause: { file: "src/math.ts" },
  summary: "add() subtracts since the PR.",
  claims: [{ statement: "The PR changed + to -.", evidence: [{ evidenceId: "ev_002", quote: "=> a - b;" }] }],
  ...over,
});

const claim = (evidenceId: string, quote: string) => ({ statement: "s", evidence: [{ evidenceId, quote }] });

const problemsOf = (r: RootCauseReport, ev: readonly EvidenceEntry[] = evidence): string[] => {
  const res = verifyCitations(r, ev);
  return res.ok ? [] : res.problems;
};

describe("verifyCitations (P3.1)", () => {
  it("accepts a report whose quotes exist and whose root-cause file is in cited evidence", () => {
    expect(verifyCitations(report(), evidence)).toEqual({ ok: true });
  });

  it("rejects a fabricated evidence id", () => {
    expect(problemsOf(report({ claims: [claim("ev_999", "=> a - b;")] })).join()).toMatch(/ev_999.*does not exist/);
  });

  it("rejects a wrong quote", () => {
    expect(problemsOf(report({ claims: [claim("ev_002", "=> a * b; // multiply")] })).join()).toMatch(/not found in ev_002/);
  });

  it("rejects a missing (empty) quote as too short", () => {
    expect(problemsOf(report({ claims: [claim("ev_002", "   ")] })).join()).toMatch(/shorter than 8/);
  });

  it("rejects a quote shorter than 8 normalized characters", () => {
    expect(problemsOf(report({ claims: [claim("ev_002", "a - b")] })).join()).toMatch(/shorter than 8/);
  });

  it("rejects pure boilerplate even when it is long enough and present", () => {
    expect(problemsOf(report({ claims: [claim("ev_001", "AssertionError: expected")] })).join()).toMatch(/boilerplate/);
  });

  it("ignores ANSI codes, whitespace runs and path-separator differences between quote and evidence", () => {
    const r = report({
      rootCause: { file: "tests\\math.test.ts" },
      claims: [claim("ev_001", "expected -1   to be 3\n  at tests/math.test.ts:4:20")],
    });
    expect(verifyCitations(r, evidence)).toEqual({ ok: true });
  });

  // K5 fix (9 Dec 2026): models re-indent or re-wrap code when they copy it (e.g. "-return x" for the diff line
  // "-  return x"). Whitespace carries no meaning in these quotes, so a whitespace-free comparison is the fallback.
  it("accepts a quote that differs from the evidence only in whitespace (indentation dropped after a diff marker)", () => {
    const indented = buildEvidenceEntry({ id: "ev_009", kind: "tool", source: "getDiff {}", raw: "-    return Math.round(x * 100);\n+    return Math.floor(x * 100);" });
    const r = report({ rootCause: { file: "src/math.ts" }, claims: [claim("ev_002", "=> a - b;"), claim("ev_009", "-return Math.round(x*100);\n+return Math.floor(x * 100);")] });
    expect(verifyCitations(r, [...evidence, indented])).toEqual({ ok: true });
  });

  it("the whitespace fallback still rejects a changed character", () => {
    const indented = buildEvidenceEntry({ id: "ev_009", kind: "tool", source: "getDiff {}", raw: "-    return Math.round(x * 100);" });
    expect(problemsOf(report({ claims: [claim("ev_002", "=> a - b;"), claim("ev_009", "-return Math.ceil(x * 100);")] }), [...evidence, indented]).join()).toMatch(/not found in ev_009/);
  });

  it("the whitespace fallback still rejects a quote across a truncation marker", () => {
    const long = `${"x".repeat(50)}
const before = 1;
${"y".repeat(200)}
const after = 2;
`;
    const cut = buildEvidenceEntry({ id: "ev_001", kind: "tool", source: "readFile src/big.ts", raw: `src/big.ts
${truncateWithMarker(long, 80)}` });
    const marker = cut.normalized.slice(cut.normalized.indexOf("[...TRUNCATED"), cut.normalized.indexOf("]") + 1);
    const squashed = report({ rootCause: { file: "src/big.ts" }, claims: [claim("ev_001", `constbefore=1;${marker.slice(0, 12).replace(/ /g, "")}`)] });
    expect(problemsOf(squashed, [cut]).join()).toMatch(/truncation marker/);
  });

  it("rejects a quote that spans a truncation marker", () => {
    const long = `${"x".repeat(50)}\nconst before = 1;\n${"y".repeat(200)}\nconst after = 2;\n`;
    const cut = buildEvidenceEntry({ id: "ev_001", kind: "tool", source: "readFile src/big.ts", raw: `src/big.ts\n${truncateWithMarker(long, 80)}` });
    const marker = cut.normalized.slice(cut.normalized.indexOf("[...TRUNCATED"), cut.normalized.indexOf("]") + 1);
    const spanning = report({ rootCause: { file: "src/big.ts" }, claims: [claim("ev_001", `const before = 1; ${marker.slice(0, 12)}`)] });
    expect(problemsOf(spanning, [cut]).join()).toMatch(/truncation marker/);
  });

  it("accepts a quote next to (not across) a truncation marker", () => {
    const cut = buildEvidenceEntry({ id: "ev_001", kind: "tool", source: "readFile", raw: `src/big.ts: const before = 1;\n${truncateWithMarker("z".repeat(500), 10)}` });
    expect(verifyCitations(report({ rootCause: { file: "src/big.ts" }, claims: [claim("ev_001", "const before = 1;")] }), [cut])).toEqual({ ok: true });
  });

  it("rejects a rootCause.file that is absent from the cited evidence", () => {
    expect(problemsOf(report({ rootCause: { file: "src/other.ts" } })).join()).toMatch(/rootCause.file "src\/other.ts"/);
  });

  it("a root-cause file seen only in UNcited evidence does not count", () => {
    // ev_001 mentions tests/math.test.ts but only ev_002 is cited.
    expect(problemsOf(report({ rootCause: { file: "tests/math.test.ts" } })).join()).toMatch(/does not appear/);
  });

  it("a report with no claims fails: nothing supports the root cause", () => {
    expect(problemsOf(report({ claims: [] })).join()).toMatch(/does not appear/);
  });

  it("rejects citing a tool error message", () => {
    expect(problemsOf(report({ claims: [claim("ev_003", "file not found: nope.ts")] })).join()).toMatch(/tool error/);
  });

  it("lists every problem, not just the first, so one retry can fix them all", () => {
    const r = report({ claims: [claim("ev_998", "something long"), claim("ev_002", "not in the diff at all")] });
    expect(problemsOf(r).length).toBe(3); // two bad refs + root cause now unsupported
  });
});

// Fix 3 (10 Dec 2026): on real PRs most rejected attempts were "quote not found" (eval/errors.md).
describe("fix 3: rendering noise in quotes, and closest-line hints", () => {
  const JEST = [
    "Expected substring: \"Global Options\"",
    "Received string:    \"Usage:  sub1 [options]·",
    "Received message:   \"Cannot read properties of undefined (reading 'Symbol(kState)')\"",
    "      at Command.outputHelp (index.js:1680:17)",
  ].join("\n");
  const jestEv = [buildEvidenceEntry({ id: "ev_010", kind: "tool", source: "getFailure {}", raw: JEST })];
  const withQuote = (quote: string): RootCauseReport =>
    report({ rootCause: { file: "index.js" }, claims: [claim("ev_010", quote), claim("ev_010", "Command.outputHelp (index.js:1680:17)")] });

  it("accepts a quote whose quote characters the model escaped", () => {
    expect(problemsOf(withQuote("Received message:   \\\"Cannot read properties of undefined (reading 'Symbol(kState)')\\\""), jestEv)).toEqual([]);
  });
  it("accepts a quote that drops Jest's trailing-space marker", () => {
    expect(problemsOf(withQuote("Received string: \"Usage: sub1 [options]"), jestEv)).toEqual([]);
  });
  it("accepts curly quotes for straight ones", () => {
    expect(problemsOf(withQuote("Expected substring: “Global Options”"), jestEv)).toEqual([]);
  });
  it("still rejects a quote that changes real content", () => {
    expect(problemsOf(withQuote("Cannot read properties of null (reading 'Symbol(kState)')"), jestEv)[0]).toMatch(/not found/);
  });
  it("returns the closest real line as a hint for a quote that was not found, and none for other problems", () => {
    const res = verifyCitations(withQuote("Cannot read properties of null (reading kState)"), jestEv);
    if (res.ok) throw new Error("expected a failure");
    expect(res.hints).toEqual([{ evidenceId: "ev_010", line: JEST.split("\n")[2]!.trim() }]);
    const boiler = verifyCitations(withQuote("expected to be true"), jestEv);
    expect(boiler.ok ? [] : boiler.hints).toEqual([]);
  });
});
