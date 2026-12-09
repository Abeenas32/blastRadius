import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config/schema.js";
import type { EvalCase } from "../src/eval/cases.js";
import { checkpointKey, clearCheckpoint, openCheckpoint, type CheckpointSettings } from "../src/eval/checkpoint.js";
import { runEval } from "../src/eval/runner.js";
import type { CaseResult } from "../src/eval/score.js";

const settings: CheckpointSettings = { configs: ["B", "A", "E"], runs: 3, model: "m", entailmentModel: "m" };

const kase = (id: string, over: Partial<EvalCase> = {}): EvalCase => ({
  id,
  source: "injected",
  repo: "owner/does-not-exist",
  baseSha: "aaaaaaa",
  prSha: "bbbbbbb",
  expectedClassification: "REGRESSION",
  rootCauseFile: "src/a.ts",
  rootCauseInDiff: true,
  failingTests: [],
  notes: "",
  ...over,
});

const result = (caseId: string, run: number, actual: CaseResult["actual"] = "REGRESSION"): CaseResult => ({
  caseId, source: "injected", run, expected: "REGRESSION", actual,
  expectedFile: "src/a.ts", predictedFile: "src/a.ts", baselineAttempted: true, validOutput: true,
  baselineClaims: undefined, agents: {}, costUsd: 0, ms: 1, error: undefined,
});

let dir: string;
let path: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cp-checkpoint-"));
  path = join(dir, "nested", "eval-checkpoint.json"); // nested: record() must create the folder
});
afterEach(async () => rm(dir, { recursive: true, force: true }));

describe("eval checkpoint", () => {
  it("records a finished case and returns it to the next run with the same settings", async () => {
    const first = await openCheckpoint(path, settings, false);
    expect(first.resumed).toBe(0);
    await first.checkpoint.record(kase("c1"), [result("c1", 0), result("c1", 1), result("c1", 2)]);

    const second = await openCheckpoint(path, settings, false);
    expect(second.resumed).toBe(1);
    expect(second.checkpoint.lookup(kase("c1"))?.map((r) => r.run)).toEqual([0, 1, 2]);
    expect(second.checkpoint.lookup(kase("c2"))).toBeUndefined();
  });

  it("ignores a checkpoint made with other settings (runs, configs or model)", async () => {
    const { checkpoint } = await openCheckpoint(path, settings, false);
    await checkpoint.record(kase("c1"), [result("c1", 0)]);
    for (const other of [{ ...settings, runs: 1 }, { ...settings, configs: ["B", "A"] }, { ...settings, model: "other" }]) {
      const reopened = await openCheckpoint(path, other, false);
      expect(reopened.resumed).toBe(0);
      expect(reopened.checkpoint.lookup(kase("c1"))).toBeUndefined();
    }
  });

  it("treats the config list as a set: E,A and A,E are the same run", () => {
    expect(checkpointKey({ ...settings, configs: ["E", "A", "B"] })).toBe(checkpointKey(settings));
  });

  it("reruns a case whose file changed since it was checkpointed", async () => {
    const { checkpoint } = await openCheckpoint(path, settings, false);
    await checkpoint.record(kase("c1"), [result("c1", 0)]);
    const reopened = await openCheckpoint(path, settings, false);
    expect(reopened.checkpoint.lookup(kase("c1", { prSha: "ccccccc" }))).toBeUndefined();
    expect(reopened.checkpoint.lookup(kase("c1", { rootCauseFile: "src/b.ts" }))).toBeUndefined();
  });

  it("never saves a dropped case, so a rerun retries it", async () => {
    const { checkpoint } = await openCheckpoint(path, settings, false);
    await checkpoint.record(kase("c1"), [result("c1", 0, "ERROR")]);
    const reopened = await openCheckpoint(path, settings, false);
    expect(reopened.resumed).toBe(0);
    expect(reopened.checkpoint.lookup(kase("c1"))).toBeUndefined();
  });

  it("--fresh ignores an existing checkpoint, and clear removes the file", async () => {
    const { checkpoint } = await openCheckpoint(path, settings, false);
    await checkpoint.record(kase("c1"), [result("c1", 0)]);
    expect((await openCheckpoint(path, settings, true)).resumed).toBe(0);
    await clearCheckpoint(path);
    await expect(readFile(path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await clearCheckpoint(path); // clearing twice is fine
  });

  it("treats a corrupt checkpoint file as no checkpoint", async () => {
    const { checkpoint } = await openCheckpoint(path, settings, false);
    await checkpoint.record(kase("c1"), [result("c1", 0)]);
    await writeFile(path, '{"key": "cut off by a cra', "utf8");
    expect((await openCheckpoint(path, settings, false)).resumed).toBe(0);
  });
});

describe("runEval with a checkpoint", () => {
  it("reuses checkpointed cases without touching git or running any test", async () => {
    // The repo does not exist: if runEval tried to clone or run this case, it would be dropped as ERROR.
    const saved = [result("c1", 0), result("c1", 1)];
    const recorded: string[] = [];
    const out = await runEval({
      cases: [kase("c1")],
      config: parseConfig({ testCommand: "npx vitest run", reporter: "vitest" }),
      runs: 2,
      baseline: undefined,
      agents: {},
      ledger: undefined,
      checkpoint: {
        lookup: (c) => (c.id === "c1" ? saved : undefined),
        record: async (c) => {
          recorded.push(c.id);
        },
      },
    });
    expect(out.results).toEqual(saved);
    expect(out.budgetHit).toBe(false);
    expect(recorded).toEqual([]); // a reused case is not written again
  });
});
