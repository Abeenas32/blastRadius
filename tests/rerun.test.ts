// Step 3 reruns (ARCH 5.3). The real runner is mocked: these tests check WHAT is rerun and which results are kept.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config/schema.js";
import type { SuiteRun, TestResult } from "../src/testing/types.js";

// Each call to runSuite returns the next scripted run and records the `files` argument it got.
const calls: (readonly string[] | undefined)[] = [];
let script: SuiteRun[] = [];
vi.mock("../src/testing/runner.js", () => ({
  runSuite: async (_root: string, _config: unknown, files?: readonly string[]) => {
    calls.push(files);
    const next = script.shift();
    if (!next) throw new Error("runSuite called more often than scripted");
    return next;
  },
}));
const { collectViews } = await import("../src/testing/rerun.js");

const t = (file: string, name: string, status: TestResult["status"]): TestResult => ({
  id: `${file} :: ${name}`,
  file,
  status,
  failure: status === "failed" ? "boom" : "",
  rawFailure: status === "failed" ? "boom" : "",
});

let base: string;
let pr: string;
beforeEach(async () => {
  calls.length = 0;
  base = await mkdtemp(join(tmpdir(), "cp-rerun-base-"));
  pr = await mkdtemp(join(tmpdir(), "cp-rerun-pr-"));
  for (const root of [base, pr]) {
    await mkdir(join(root, "tests"), { recursive: true });
    await writeFile(join(root, "tests/a.test.js"), "");
    await writeFile(join(root, "tests/b.test.js"), "");
  }
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
  await rm(pr, { recursive: true, force: true });
});

describe("collectViews reruns", () => {
  it("reruns with the same full-suite command (no file list) and keeps only the failing files' results", async () => {
    const config = parseConfig({ installCommand: "npm ci", testCommand: "npx jest", reporter: "jest", rerunCount: 2 });
    const passA = t("tests/a.test.js", "x", "passed");
    const failA = t("tests/a.test.js", "x", "failed");
    const passB = t("tests/b.test.js", "y", "passed");
    script = [
      { kind: "ran", results: [passA, passB] }, // baseline first run
      { kind: "ran", results: [failA, passB] }, // PR first run: a.test.js fails
      { kind: "ran", results: [passA, passB] }, // baseline reruns x2
      { kind: "ran", results: [passA, passB] },
      { kind: "ran", results: [failA, passB] }, // PR reruns x2: fails every time (as in a Jest worker)
      { kind: "ran", results: [failA, passB] },
    ];

    const views = await collectViews({ root: base }, { root: pr }, config);

    // Why: a file-only rerun changes Jest's execution mode (in-band vs workers); see src/testing/rerun.ts.
    expect(calls).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
    if (views.pr.state !== "ran" || views.baseline.state !== "ran") throw new Error("expected ran");
    expect(views.pr.tests.get(passA.id)?.map((o) => o.status)).toEqual(["failed", "failed", "failed"]);
    expect(views.baseline.tests.get(passA.id)?.map((o) => o.status)).toEqual(["passed", "passed", "passed"]);
    // b.test.js did not fail anywhere: its rerun results are dropped, so it keeps one observation.
    expect(views.pr.tests.get(passB.id)).toHaveLength(1);
  });

  it("skips the reruns at a commit where none of the failing files exist", async () => {
    const config = parseConfig({ installCommand: "npm ci", testCommand: "npx jest", reporter: "jest", rerunCount: 3 });
    const added = t("tests/new.test.js", "z", "failed"); // a test file the PR added: absent at the baseline
    await writeFile(join(pr, "tests/new.test.js"), "");
    script = [
      { kind: "ran", results: [t("tests/a.test.js", "x", "passed")] },
      { kind: "ran", results: [added] },
      { kind: "ran", results: [added] },
      { kind: "ran", results: [added] },
      { kind: "ran", results: [added] },
    ];

    const views = await collectViews({ root: base }, { root: pr }, config);

    expect(calls).toHaveLength(2 + 3); // first run at each commit + 3 reruns at the PR only
    if (views.baseline.state !== "ran" || views.pr.state !== "ran") throw new Error("expected ran");
    expect(views.baseline.tests.has(added.id)).toBe(false);
    expect(views.pr.tests.get(added.id)).toHaveLength(4);
  });
});
