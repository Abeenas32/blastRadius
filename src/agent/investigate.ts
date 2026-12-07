import type { Classification } from "../classifier/types.js";
import { createEvidenceStore } from "../evidence/store.js";
import type { EvidenceEntry } from "../evidence/types.js";
import { clusterFailures, type Cluster, type FailureTarget } from "../testing/cluster.js";
import { log } from "../utils/logger.js";
import { runAgent, type AgentDeps, type AgentOutcome } from "./loop.js";
import { buildInvestigationMessage } from "./prompts.js";
import { createToolRegistry } from "./tools/index.js";

// Pipeline steps 5-6: cluster the failures, then run one agent investigation per cluster (at most maxClusters).
// Each investigation gets its OWN evidence store, so a claim can only cite what was shown in that investigation.

export type InvestigateInput = {
  repoDir: string;
  baselineSha: string;
  prSha: string;
  diffText: string;
  classification: Classification; // the PR's overall label; fixed, the agent cannot change it
  targets: readonly FailureTarget[]; // the failing tests that need investigation
};

export type InvestigateDeps = AgentDeps & { maxClusters: number; maxToolChars: number };

export type Investigation = {
  signature: string;
  testIds: string[];
  outcome: AgentOutcome;
  evidence: readonly EvidenceEntry[]; // everything the model was shown: Phase 3 verifies citations against it
};

export async function investigate(
  input: InvestigateInput,
  deps: InvestigateDeps,
): Promise<{ investigations: Investigation[]; unanalyzed: Cluster[] }> {
  const { clusters, unanalyzed } = clusterFailures(input.targets, deps.maxClusters);
  const investigations: Investigation[] = [];

  // Sequential: keeps spend predictable and the evidence ids in a stable order.
  for (const [i, cluster] of clusters.entries()) {
    log.info(`investigating cluster ${i + 1}/${clusters.length} (${cluster.targets.length} test(s))`);
    const store = createEvidenceStore();
    const registry = createToolRegistry(
      { repoDir: input.repoDir, baselineSha: input.baselineSha, prSha: input.prSha, diffText: input.diffText, targets: cluster.targets },
      store,
      deps.maxToolChars,
    );

    // Collect the two things every investigation needs before the first model call, through the registry, so
    // they are stored (ev_001 = failure output, ev_002 = changed files) and can be cited like any tool result.
    const seeded = [await registry.execute("getFailure", {}), await registry.execute("getDiff", {})];
    const firstMessage = buildInvestigationMessage({
      classification: input.classification,
      targets: cluster.targets,
      seededEvidence: seeded.map((s) => s.text),
    });

    const outcome = await runAgent(deps, { registry, firstMessage });
    if (!outcome.ok) log.warn(`cluster ${i + 1}: no report (${outcome.reason}: ${outcome.detail})`);
    investigations.push({ signature: cluster.signature, testIds: cluster.targets.map((t) => t.id), outcome, evidence: store.all() });
  }
  if (unanalyzed.length > 0) log.info(`${unanalyzed.length} more failure group(s) listed but not analyzed (max ${deps.maxClusters})`);
  return { investigations, unanalyzed };
}
