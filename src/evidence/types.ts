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
