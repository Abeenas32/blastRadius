// Step 5 of the pipeline: group failing tests by error signature so one agent run explains many tests.
// Pure functions, no I/O. The caller passes only the tests that need investigation.

import type { Classification } from "../classifier/types.js";
import { normalizeFailure } from "../utils/normalize.js";

export type FailureTarget = {
  id: string; // "<file> :: <test name>"
  file: string;
  classification: Classification;
  failure: string; // normalized failure text
  rawFailure: string; // readable failure text (stack kept, paths repo-relative)
};

export type Cluster = { signature: string; targets: FailureTarget[] };

export const MAX_CLUSTERS = 3;

/**
 * The signature is the first non-empty line of the failure (Jest/Vitest put the error type and message there;
 * stack traces, which differ per test, come later), normalized, with string literals and numbers replaced by
 * placeholders so "expected 1, got 2" and "expected 5, got 6" land in one cluster. Capped at 200 chars.
 *
 * The first line is found BEFORE normalizing: the shared normalizer collapses whitespace, newlines included.
 * This is a heuristic; if the eval shows over- or under-merging, tune it here, in one place.
 */
export function errorSignature(t: Pick<FailureTarget, "failure" | "rawFailure">): string {
  const firstLine =
    (t.rawFailure || t.failure)
      .split("\n")
      .map((l) => normalizeFailure(l))
      .find(Boolean) ?? "";
  const signature = firstLine
    .replace(/(["'`]).*?\1/g, "<str>")
    .replace(/\b\d+(?:\.\d+)?\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  return signature || "(no failure text)";
}

/**
 * Group targets by signature. The biggest clusters are analyzed (most tests explained per agent run, ties broken
 * by signature so the order is identical on every run); clusters past `maxClusters` are returned as `unanalyzed`
 * so the report can list them instead of dropping them silently.
 */
export function clusterFailures(
  targets: readonly FailureTarget[],
  maxClusters: number = MAX_CLUSTERS,
): { clusters: Cluster[]; unanalyzed: Cluster[] } {
  const groups = new Map<string, FailureTarget[]>();
  for (const t of targets) {
    const sig = errorSignature(t);
    groups.set(sig, [...(groups.get(sig) ?? []), t]);
  }

  const sorted = [...groups]
    .map(([signature, ts]): Cluster => ({ signature, targets: [...ts].sort((a, b) => a.id.localeCompare(b.id)) }))
    .sort((a, b) => b.targets.length - a.targets.length || a.signature.localeCompare(b.signature));

  return { clusters: sorted.slice(0, maxClusters), unanalyzed: sorted.slice(maxClusters) };
}
