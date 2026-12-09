/**
 * PREPARE stage of a container eval (eval/docker/run.ps1), the only stage with open network:
 * for every case, clone the repo, fetch both commits, and run its install command at the merge-base and at the
 * PR head. That fills the npm cache in the home volume. No test runs here.
 *
 * The TEST stage then runs with --network none and npm in offline mode (eval/docker/npmrc-offline), so install
 * scripts are off here and the PR's tests never get a network (ARCH 10: install with network, test without).
 *
 *   node --import tsx eval/docker/warm.ts [casesDir]
 */
import { loadConfig } from "../../src/config/load.js";
import { applyOverrides } from "../../src/config/schema.js";
import { loadCases } from "../../src/eval/cases.js";
import { caseRepoDir } from "../../src/eval/runner.js";
import { ensureClone, ensureCommit, mergeBase } from "../../src/ingestion/git.js";
import { installDeps } from "../../src/workspace/install.js";
import { addWorktree, removeWorktree } from "../../src/workspace/worktree.js";

async function installAt(repoDir: string, sha: string, label: string, installCommand: string, config: Parameters<typeof installDeps>[1]): Promise<string> {
  const path = await addWorktree(repoDir, sha, label);
  try {
    const r = await installDeps(path, { ...config, installCommand });
    return r.ok ? "ok" : r.reason.split("\n")[0] ?? "failed";
  } finally {
    await removeWorktree(path); // invariant 8: worktrees are removed in finally
  }
}

async function main(): Promise<void> {
  const casesDir = process.argv[2] ?? "eval/cases";
  const config = await loadConfig({ cwd: process.cwd(), configPath: undefined });
  const cases = await loadCases(casesDir);
  let failures = 0;

  for (const c of cases) {
    const caseConfig = applyOverrides(config, c.config);
    const repoDir = caseRepoDir(config.workDir, c.repo);
    try {
      await ensureClone(c.repo, repoDir);
      await ensureCommit(repoDir, c.baseSha);
      await ensureCommit(repoDir, c.prSha);
      const base = await mergeBase(repoDir, c.baseSha, c.prSha);
      // Install failures are not fatal here: the test stage sees them too and classifies them (ENV_*/BASELINE_*).
      const baseResult = await installAt(repoDir, base, "warm-base", caseConfig.installCommand, caseConfig);
      const prResult = await installAt(repoDir, c.prSha, "warm-pr", caseConfig.installCommand, caseConfig);
      console.log(`${c.id}: base install ${baseResult}; pr install ${prResult}`);
    } catch (err) {
      failures++;
      console.log(`${c.id}: could not prepare: ${(err as Error).message}`);
    }
  }
  console.log(`prepared ${cases.length - failures}/${cases.length} cases`);
  if (failures > 0) process.exitCode = 1;
}

await main();
