// Step 5 of the pipeline: group failing tests by error signature so one agent run
// explains many tests. Pure functions, no I/O.

export type Failure = { id: string; message: string };
export type Cluster = { signature: string; failures: Failure[] };
import type { Classification } from "../classifier/types.js";
import { normalizeFailure } from "../utils/normalize.js";

/** The signature is the first two non-empty lines of the message, normalized and capped.
 *  Jest puts the error type and message there; stack traces (which differ per test) come later.
 *
 *  Lines are split BEFORE normalizing, one line at a time. The shared normalizer collapses
 *  whitespace (spec section 4), which would also collapse the newlines we split on. Doing it
 *  per line also drops lines that are only ANSI colour codes.
 *
 *  This is a heuristic. If the eval shows over- or under-merging, tune it here, in one place. */

export type FailureTarget = {
  id: string; // "<file> :: <test name>"
  file: string;
  classification: Classification;
  failure: string; // normalized failure text
  rawFailure: string; // readable failure text (stack kept, paths repo-relative)
};
export function errorSignature(t: Pick<FailureTarget, "failure" | "rawFailure">): string {
  const firstLine =
    (t.rawFailure || t.failure)
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean) ?? "";
  const signature = normalizeFailure(firstLine)
    .replace(/(["'`]).*?\1/g, "<str>")
    .replace(/\b\d+(?:\.\d+)?\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  return signature || "(no failure text)";
}

export function signatureOf(message: string, normalize: (s: string) => string): string {
  const lines = message.split("\n").map(normalize).filter(Boolean);
  return lines.slice(0, 2).join(" | ").slice(0, 200) || "(empty failure message)";
}

export function clusterFailures(
  failures: readonly Failure[],
  opts: { normalize: (s: string) => string; maxClusters?: number },
): { clusters: Cluster[]; unanalyzed: Failure[] } {
  const { normalize, maxClusters = 3 } = opts;

  const groups = new Map<string, Failure[]>();
  for (const f of failures) {
    const sig = signatureOf(f.message, normalize);
    groups.set(sig, [...(groups.get(sig) ?? []), f]);
  }

  // Biggest cluster first (most tests explained per agent run); ties by signature so the
  // order is identical on every run.
  const sorted = [...groups]
    .map(([signature, fs]): Cluster => ({ signature, failures: fs }))
    .sort((a, b) => b.failures.length - a.failures.length || a.signature.localeCompare(b.signature));

  return {
    clusters: sorted.slice(0, maxClusters),
    unanalyzed: sorted.slice(maxClusters).flatMap((c) => c.failures),
  };
}
