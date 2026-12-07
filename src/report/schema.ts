import { z } from "zod";

// ARCH 6, layer 1: the model's final answer must parse against this schema; free text is rejected.
// Every object is strict: an unknown key is an error, not silently dropped. That matters most for
// `classification` and `confidence`, which the model must never supply (classification comes from the classifier only).
export const EvidenceRefSchema = z
  .object({
    evidenceId: z.string().min(1), // must exist in the run's evidence store (checked in Phase 3)
    quote: z.string().min(1), // exact text copied from that evidence entry (checked in Phase 3)
  })
  .strict();

export const ClaimSchema = z
  .object({
    statement: z.string().min(1),
    evidence: z.array(EvidenceRefSchema).min(1), // one or more references per claim
  })
  .strict();

export const RootCauseReportSchema = z
  .object({
    rootCause: z.object({ file: z.string().min(1), symbol: z.string().min(1).optional() }).strict(),
    summary: z.string().min(1),
    claims: z.array(ClaimSchema),
    unverified: z.array(z.string()).optional(), // suspected but unsupported
  })
  .strict();

export type RootCauseReport = z.infer<typeof RootCauseReportSchema>;
export type Claim = z.infer<typeof ClaimSchema>;
export type EvidenceRef = z.infer<typeof EvidenceRefSchema>;

export const SUBMIT_TOOL_NAME = "submit_report";
