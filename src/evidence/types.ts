// One stored piece of evidence (ARCH 4.1). Entries are frozen when added: nothing may change them afterwards,
// because the verifier checks quotes against exactly what the model was shown.
// The truncation marker lives in utils/text.ts (one definition, shared with the verifier).

export type EvidenceEntry = Readonly<{
  id: string; // what claims cite: "ev_001", "ev_002", ... (the naive baseline uses "diff" and "failure-log")
  kind: "diff" | "failure-log" | "tool";
  source: string; // where it came from, e.g. 'readFile {"path":"src/a.ts"}'; for debugging and the failure taxonomy
  raw: string; // exactly what the model was shown, after redaction (a truncation marker included, if the text was cut)
  normalized: string; // normalizeForMatch(raw): what quotes are matched against in Phase 3
  truncated: boolean; // true when `raw` contains the truncation marker (a quote may not span it)
  isError: boolean; // true when this is a tool error message, not repository content
}>;
