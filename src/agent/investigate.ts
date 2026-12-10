import type { Classification } from "../classifier/types.js";
import { createEvidenceStore } from "../evidence/store.js";
import type { EvidenceEntry } from "../evidence/types.js";
import { clusterFailures, type Cluster, type FailureTarget } from "../testing/cluster.js";
import { log } from "../utils/logger.js";
import type { EntailmentDeps } from "../verify/entailment.js";
import { verifyWithRetry, type VerifiedOutcome, type VerifyLevel } from "../verify/gate.js";
import type { AgentDeps } from "./loop.js";
import { buildInvestigationMessage } from "./prompts.js";
import { chooseStackSeeds } from "./stackSeeds.js";
import { createToolRegistry } from "./tools/index.js";

// Pipeline steps 5-7: cluster the failures, then run one verified agent investigation per cluster (at most maxClusters).
// Each investigation gets its OWN evidence store, so a claim can only cite what was shown in that investigation.

export type InvestigateInput = {
  repoDir: string;
  baselineSha: string;
  prSha: string;
  diffText: string;
  classification: Classification; // the PR's overall label; fixed, the agent cannot change it
  targets: readonly FailureTarget[]; // the failing tests that need investigation
};

export type VerifySettings = {
  level: VerifyLevel; // none = config C, citations = D, full = E (the product default)
  maxRetries: number;
  entailment: Omit<EntailmentDeps, "runIndex"> | undefined; // runIndex comes from the agent deps
};

export type InvestigateDeps = AgentDeps & { maxClusters: number; maxToolChars: number; verify: VerifySettings };

export type Investigation = {
  signature: string;
  testIds: string[];
  result: VerifiedOutcome; // step 7's verdict on the agent's report
  evidence: readonly EvidenceEntry[]; // everything the model was shown; citations were checked against it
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
    // Idea 1: also the code at the failure's stack frames (agent/stackSeeds.ts), so the file that holds the root
    // cause is usually already in quotable evidence. A refused read (missing file, guard) is simply not seeded:
    // its error text is no use to the agent, and it is still stored, as every registry call is.
    for (const seed of chooseStackSeeds(cluster.targets.map((t) => t.rawFailure), input.diffText)) {
      const read = await registry.execute("readFile", { path: seed.path, startLine: seed.startLine, endLine: seed.endLine });
      if (!read.isError) seeded.push(read);
    }
    const firstMessage = buildInvestigationMessage({
      classification: input.classification,
      targets: cluster.targets,
      seededEvidence: seeded.map((s) => s.text),
    });

    const { verify, maxClusters: _c, maxToolChars: _t, ...agent } = deps;
    const result = await verifyWithRetry(
      {
        agent,
        level: verify.level,
        maxRetries: verify.maxRetries,
        entailment: verify.entailment && { ...verify.entailment, runIndex: deps.runIndex },
      },
      { registry, firstMessage, evidence: () => store.all() },
    );
    if (result.status === "no_report") log.warn(`cluster ${i + 1}: no report (${result.agent.reason}: ${result.agent.detail})`);
    if (result.status === "insufficient_evidence") log.warn(`cluster ${i + 1}: INSUFFICIENT_EVIDENCE after ${result.attempts} attempts`);
    investigations.push({ signature: cluster.signature, testIds: cluster.targets.map((t) => t.id), result, evidence: store.all() });
  }
  if (unanalyzed.length > 0) log.info(`${unanalyzed.length} more failure group(s) listed but not analyzed (max ${deps.maxClusters})`);
  return { investigations, unanalyzed };
}
