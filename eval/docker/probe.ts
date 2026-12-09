/**
 * Ground-truth probe for REAL cases (P0.6). Runs inside the container, in the TEST stage (no network, npm offline),
 * after eval/docker/warm.ts filled the npm cache for the same cases dir.
 *
 * For each candidate case it runs the test suite once at the baseline (merge-base) and once at the PR head and
 * prints the raw per-test facts: which tests fail at each commit, and which tests exist at only one of them.
 * A human labels the case from these facts plus the PR's own history (its fix commit). The label must NOT come
 * from `classify()`, the thing the eval measures, or the eval would grade the classifier against itself.
 *
 *   node --import tsx eval/docker/probe.ts <casesDir>        (writes eval/results/probe-<time>.json)
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig } from "../../src/config/load.js";
import { applyOverrides } from "../../src/config/schema.js";
import { loadCases } from "../../src/eval/cases.js";
import { caseRepoDir } from "../../src/eval/runner.js";
import { ensureClone, ensureCommit, mergeBase } from "../../src/ingestion/git.js";
import { runSuite } from "../../src/testing/runner.js";
import type { SuiteRun } from "../../src/testing/types.js";
import { installDeps } from "../../src/workspace/install.js";
import { addWorktree, removeWorktree } from "../../src/workspace/worktree.js";

type Side =
  | { state: "unavailable"; reason: string }
  | { state: "start_error"; signature: string }
  | { state: "ran"; total: number; failed: Record<string, string> }; // failing test id -> first failure line

const summarize = (run: SuiteRun): Side =>
  run.kind === "start_error"
    ? { state: "start_error", signature: run.signature.slice(0, 400) }
    : {
        state: "ran",
        total: run.results.length,
        failed: Object.fromEntries(
          run.results.filter((t) => t.status === "failed").map((t) => [t.id, t.rawFailure.split("\n").find((l) => l.trim() !== "")?.trim().slice(0, 200) ?? ""]),
        ),
      };

async function sideAt(repoDir: string, sha: string, label: string, config: Parameters<typeof runSuite>[1]): Promise<Side & { ids?: string[] }> {
  const path = await addWorktree(repoDir, sha, label);
  try {
    const inst = await installDeps(path, config);
    if (!inst.ok) return { state: "unavailable", reason: inst.reason.slice(-400) };
    const run = await runSuite(path, config);
    return { ...summarize(run), ...(run.kind === "ran" ? { ids: run.results.map((t) => t.id) } : {}) };
  } finally {
    await removeWorktree(path); // invariant 8
  }
}

async function main(): Promise<void> {
  const casesDir = process.argv[2];
  if (!casesDir) throw new Error("usage: probe.ts <casesDir>");
  const config = await loadConfig({ cwd: process.cwd(), configPath: undefined });
  const out: Record<string, unknown>[] = [];

  for (const c of await loadCases(casesDir)) {
    const cfg = applyOverrides(config, c.config);
    const repoDir = caseRepoDir(config.workDir, c.repo);
    try {
      await ensureClone(c.repo, repoDir);
      await ensureCommit(repoDir, c.baseSha);
      await ensureCommit(repoDir, c.prSha);
      const baseline = await mergeBase(repoDir, c.baseSha, c.prSha);
      const { ids: baseIds, ...base } = await sideAt(repoDir, baseline, "probe-base", cfg);
      const { ids: prIds, ...pr } = await sideAt(repoDir, c.prSha, "probe-pr", cfg);
      const only = (a?: string[], b?: string[]) => (a && b ? a.filter((x) => !new Set(b).has(x)) : []);
      const row = { id: c.id, baseline, base, pr, onlyAtBase: only(baseIds, prIds), onlyAtPr: only(prIds, baseIds) };
      out.push(row);
      const brief = (s: Side) => (s.state === "ran" ? `${Object.keys(s.failed).length}/${s.total} failed` : s.state);
      console.log(`${c.id}: base ${brief(base)} | pr ${brief(pr)} | new tests ${row.onlyAtPr.length}, removed ${row.onlyAtBase.length}`);
    } catch (err) {
      out.push({ id: c.id, error: (err as Error).message });
      console.log(`${c.id}: could not probe: ${(err as Error).message}`);
    }
  }
  await mkdir("eval/results", { recursive: true });
  const file = join("eval/results", `probe-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await writeFile(file, JSON.stringify(out, null, 2), "utf8");
  console.log(`details: ${file}`);
}

await main();
