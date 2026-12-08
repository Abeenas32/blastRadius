import type { EvidenceEntry } from "../evidence/types.js";
import type { RootCauseReport } from "../report/schema.js";
import { normalizeForMatch, normalizePath } from "../utils/normalize.js";
import { TRUNCATION_MARKER } from "../utils/text.js";

// Pipeline step 7, layer 2 (ARCH 6): the deterministic citation check. Pure: no I/O, no LLM (invariant 4).
// It decides only whether each citation POINTS AT real stored text. Whether that text supports the claim is
// layer 3 (entailment). Problems are written so they can be sent back to the model as-is on a retry.

export type CitationResult = { ok: true } | { ok: false; problems: string[] };

/** [ADDED] ARCH 6: shorter quotes match almost anywhere, so they would "verify" any claim. */
export const MIN_QUOTE_CHARS = 8;

// Words that appear in nearly every failure log. A quote made only of these proves nothing (ARCH 6 [ADDED]).
const BOILERPLATE = new Set([
  "error", "errors", "fail", "failed", "failure", "failures", "failing", "pass", "passed", "test", "tests",
  "expected", "received", "assertionerror", "typeerror", "referenceerror", "syntaxerror", "undefined", "null",
  "true", "false", "at", "to", "be", "is", "the", "a", "an", "of", "in", "not", "equal", "tobe", "toequal",
]);

/** True when the quote has no word outside the boilerplate list (punctuation and digits alone also count). */
function isBoilerplate(normalizedQuote: string): boolean {
  const words = normalizedQuote.toLowerCase().match(/[a-z_$][a-z0-9_$]*/g) ?? [];
  return words.every((w) => BOILERPLATE.has(w));
}

// The marker as it appears in normalized text, through its closing "]" ("[...TRUNCATED: 120 chars omitted]").
const MARKER_SPAN = new RegExp(`${escapeRegExp(normalizeForMatch(TRUNCATION_MARKER))}[^\\]]*\\]`, "g");

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Every start index of `needle` in `haystack` (overlapping matches included). */
function occurrences(haystack: string, needle: string): number[] {
  const out: number[] = [];
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + 1)) out.push(i);
  return out;
}

type QuoteVerdict = "ok" | "absent" | "spans-marker";

/** Is the quote in the entry's normalized text at a position that does not touch a truncation marker? */
function locateQuote(entry: EvidenceEntry, quote: string): QuoteVerdict {
  const hits = occurrences(entry.normalized, quote);
  if (hits.length === 0) return "absent";
  const markers = [...entry.normalized.matchAll(MARKER_SPAN)].map((m) => [m.index, m.index + m[0].length] as const);
  const clear = hits.some((start) => markers.every(([ms, me]) => start + quote.length <= ms || start >= me));
  return clear ? "ok" : "spans-marker";
}

/** Check every citation of a schema-valid report against this investigation's evidence (ARCH 6, layer 2). */
export function verifyCitations(report: RootCauseReport, evidence: readonly EvidenceEntry[]): CitationResult {
  const byId = new Map(evidence.map((e) => [e.id, e]));
  const problems: string[] = [];
  const cited = new Map<string, EvidenceEntry>();

  report.claims.forEach((claim, ci) => {
    const where = `claim ${ci + 1}`;
    claim.evidence.forEach((ref) => {
      const entry = byId.get(ref.evidenceId);
      if (entry === undefined) {
        problems.push(`${where}: evidence id "${ref.evidenceId}" does not exist in this investigation`);
        return;
      }
      if (entry.isError) {
        // A tool's own error message ("file not found") is not repository content and supports nothing.
        problems.push(`${where}: ${ref.evidenceId} is a tool error message, not evidence from the repository`);
        return;
      }
      const quote = normalizeForMatch(ref.quote);
      if (quote.length < MIN_QUOTE_CHARS) {
        problems.push(`${where}: the quote from ${ref.evidenceId} is shorter than ${MIN_QUOTE_CHARS} characters`);
        return;
      }
      if (isBoilerplate(quote)) {
        problems.push(`${where}: the quote from ${ref.evidenceId} is generic boilerplate ("${quote}"); quote a specific line`);
        return;
      }
      const verdict = locateQuote(entry, quote);
      if (verdict === "absent") {
        problems.push(`${where}: the quote is not found in ${ref.evidenceId}; copy the text exactly`);
        return;
      }
      if (verdict === "spans-marker") {
        problems.push(`${where}: the quote from ${ref.evidenceId} crosses a truncation marker; quote text on one side of it`);
        return;
      }
      cited.set(entry.id, entry);
    });
  });

  // rootCause.file must be visible in evidence that a claim validly cites, compared as a normalized path.
  const file = normalizePath(report.rootCause.file);
  // Stored normalized text already has "/" separators, so "src\a.ts" in a claim matches "src/a.ts" in a diff.
  const fileSeen = [...cited.values()].some((e) => e.normalized.includes(file));
  if (!fileSeen) problems.push(`rootCause.file "${file}" does not appear in any validly cited evidence`);

  return problems.length === 0 ? { ok: true } : { ok: false, problems };
}
