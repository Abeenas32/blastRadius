// One stored piece of evidence. Phase 2 adds the store and a normalized copy; the baseline only needs these.

import path from "node:path";

export const TRUNCATION_MARKER = "[...TRUNCATED...]";

export type Evidence = Readonly<{
  // "ev1", "ev2", ... short on purpose: the model repeats these in every claim
  id: string;
  // which tool produced it
  tool: string; 
  // the validated tool input (kept for the audit trail and dedup)
  input: unknown; 
  // exactly what the model saw (after truncation)
  raw: string;
  // normalize(raw), for quote matching
  normalized: string; 
  truncated: boolean;
}>;

export type NewEvidence = Pick<Evidence, "tool" | "input" | "raw" | "truncated">;

export type EvidenceEntry = {
  id: string; // what claims cite: "E1", "E2", ... (baseline uses "diff" and "failure-log")
  kind: "diff" | "failure-log" | "tool";
  source: string; // where it came from, e.g. 'readFile {"path":"src/a.ts"}'; for debugging and the failure taxonomy
  raw: string; // exactly what the model was shown (a truncation marker included, if the text was cut)
  normalized: string; // normalizeForMatch(raw): what quotes will be matched against in Phase 3
  truncated: boolean; // true when `raw` contains the truncation marker (a quote may not span it)
  isError: boolean; // true when this is a tool error message, not repository content
};
