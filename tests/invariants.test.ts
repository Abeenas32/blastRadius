import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Structural checks for the CLAUDE.md invariants that are about WHERE code lives, not what it returns.
// They read the source as text: a behaviour test cannot prove "no other file does X", a scan can.

const SRC = "src";
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p.replace(/\\/g, "/")] : [];
  });
// Comments are stripped: a comment may mention an endpoint ("any /chat/completions endpoint works") without calling it.
const stripComments = (t: string): string => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const sources = files(SRC).map((path) => ({ path, text: stripComments(readFileSync(path, "utf8")) }));
const LLM_FILE = "src/agent/llm.ts";

describe("invariant 7: provider calls happen only in src/agent/llm.ts", () => {
  it("no other file calls fetch or names a provider endpoint path", () => {
    const offenders = sources
      .filter((s) => s.path !== LLM_FILE)
      .filter((s) => /\bfetch\s*\(|\/chat\/completions|api\.anthropic\.com/.test(s.text))
      .map((s) => s.path);
    expect(offenders).toEqual([]);
  });
});

describe("invariant 4: the citation verifier makes no LLM calls", () => {
  it("verify/citations.ts imports nothing from the agent (no ChatFn, no CompleteFn, no llm.ts)", () => {
    const text = readFileSync("src/verify/citations.ts", "utf8");
    expect(text).not.toMatch(/from\s+["']\.\.\/agent\//);
    expect(text).not.toMatch(/\b(ChatFn|CompleteFn|complete|chat)\s*\(/);
  });
});

describe("invariant 6: one normalization implementation", () => {
  it("only src/utils/normalize.ts defines normalize* functions", () => {
    const definers = sources
      .filter((s) => /(?:function|const)\s+normalize\w*\s*[(=]/.test(s.text))
      .map((s) => s.path);
    expect(definers).toEqual(["src/utils/normalize.ts"]);
  });

  it("the classifier's inputs (test parsers), the verifier and the scorer all import it", () => {
    // classify() compares failure strings that the parsers already normalized, so the parsers are its importer.
    for (const path of ["src/testing/parsers/jestLike.ts", "src/verify/citations.ts", "src/eval/score.ts"]) {
      expect(readFileSync(path, "utf8"), path).toMatch(/from\s+["'][./]+utils\/normalize\.js["']/);
    }
  });
});
