// Idea 1: which code is shown to the agent before its first step (src/agent/stackSeeds.ts). Pure.
import { describe, expect, it } from "vitest";
import { changedFiles, chooseStackSeeds, MAX_SEEDS, SEED_CONTEXT_LINES } from "../src/agent/stackSeeds.js";

const DIFF = "diff --git a/lib/command.js b/lib/command.js\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/tests/x.test.js b/tests/x.test.js\n";

describe("chooseStackSeeds", () => {
  it("reads changed source files first, then other source, then tests, around the frame's line", () => {
    const failure = [
      "TypeError: boom",
      "    at helper (lib/help.js:40:3)",
      "    at Command.outputHelp (lib/command.js:1680:17)",
      "    at Object.<anonymous> (tests/x.test.js:14:13)",
    ].join("\n");
    expect(chooseStackSeeds([failure], DIFF).map((s) => s.path)).toEqual(["lib/command.js", "lib/help.js", "tests/x.test.js"]);
    expect(chooseStackSeeds([failure], DIFF)[0]).toEqual({
      path: "lib/command.js", line: 1680, startLine: 1680 - SEED_CONTEXT_LINES, endLine: 1680 + SEED_CONTEXT_LINES,
    });
  });

  it("skips node_modules, Node internals, absolute paths and repeat files; caps the count", () => {
    const failure = [
      "at x (node_modules/jest/build/a.js:1:1)",
      "at y (node:internal/streams/writable:463:13)",
      "at z (/app/.changepilot/tmp/wt/src/a.ts:9:1)",
      "at a (src/a.ts:3:1)", "at a2 (src/a.ts:30:1)", "at b (src/b.ts:4:1)", "at c (src/c.ts:5:1)", "at d (src/d.ts:6:1)",
    ].join("\n");
    const seeds = chooseStackSeeds([failure], "");
    expect(seeds.map((s) => s.path)).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
    expect(seeds).toHaveLength(MAX_SEEDS);
    expect(seeds[0]!.line).toBe(3); // the first frame in a file wins
  });

  it("never starts before line 1, and reads nothing when there are no frames", () => {
    expect(chooseStackSeeds(["at f (src/a.ts:2:1)"], "")[0]!.startLine).toBe(1);
    expect(chooseStackSeeds(["AssertionError: expected 1 to be 2"], "")).toEqual([]);
  });

  it("changedFiles reads the diff headers, with normalized paths", () => {
    expect([...changedFiles(DIFF)]).toEqual(["lib/command.js", "tests/x.test.js"]);
  });
});
