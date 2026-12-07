import type { Investigation, InvestigateDeps } from "../agent/investigate.js";
import type { ClassifiedRun, TestVerdict } from "../classifier/types.js";
import type { Config } from "../config/schema.js";
import type { Cluster } from "../testing/cluster.js";
import type { PrFailure } from "../testing/rerun.js";

// Classifications and needsInvestigation live in classifier/types.ts (one definition; this file used to hold a copy).

export type PipelineInput = {
  repoDir: string;
  baseSha: string;
  prSha: string;
  config: Config;
};

export type PipelineOutput = {
  // the baseline commit actually tested
  mergeBase: string;
  // what the PR changed, relative to the baseline
  diffText: string;
  // final: the agent never changes it
  classified: ClassifiedRun;
  // readable failures of the PR run (input for the naive baseline)
  prFailureLog: string;
  // failure text of every test that failed at the PR, by test id (input for the agent)
  prFailures: Map<string, PrFailure>;
};

export type AnalyzeOptions = {
  repoPath: string;
  prNumber: number;
  config: Config;
  // the model side of steps 5-6; undefined = no LLM configured, the agent step is skipped and the report says so
  agent: InvestigateDeps | undefined;
};

export type AnalyzeResult = {
  prNumber: number;
  // base-branch tip
  baseSha: string;
  // baseline commit
  mergeBase: string;
  // PR head
  headSha: string;
  classification: ClassifiedRun["overall"];
  reason: string;
  counts: ClassifiedRun["counts"];
  // non-NO_ISSUE tests (capped for readability)
  tests: TestVerdict[];
  // how many more were cut by the cap
  testsOmitted: number;
  // steps 5-6: one entry per analyzed failure group (empty when the classification is not investigated)
  investigations: Investigation[];
  // failure groups past maxClusters: listed, not analyzed
  unanalyzed: Cluster[];
  // why the agent did not run although the classification needs it (for example: no LLM configured)
  investigationSkipped: string | undefined;
};
