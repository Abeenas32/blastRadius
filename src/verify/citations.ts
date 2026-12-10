import type { EvidenceEntry } from "../evidence/types.js";
import type { EvidenceRef, RootCauseReport } from "../report/schema.js";
import { normalizeForMatch, normalizePath } from "../utils/normalize.js";
import { TRUNCATION_MARKER } from "../utils/text.js";

// Pipeline step 7, layer 2 (ARCH 6): the deterministic citation check. Pure: no I/O, no LLM (invariant 4).
// It decides only whether each citation POINTS AT real stored text. Whether that text supports the claim is
// layer 3 (entailment). Problems are written so they can be sent back to the model as-is on a retry.

/**
 * A real line from cited evidence that is closest to a quote that was NOT found (fix 3, 10 Dec 2026).
 * It is repository text, so it never goes into `problems` (our own words); prompts.ts sends it back inside a
 * fenced <evidence> block, like every other piece of repository text.
 */
export type QuoteHint = { evidenceId: string; line: string };

export type CitationResult = { ok: true } | { ok: false; problems: string[]; hints: QuoteHint[] };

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

/** Same check in one text: is `quote` in `text` at a position that does not touch a span matched by `marker`? */
function locateIn(text: string, quote: string, marker: RegExp): QuoteVerdict {
  const hits = occurrences(text, quote);
  if (hits.length === 0) return "absent";
  const markers = [...text.matchAll(marker)].map((m) => [m.index, m.index + m[0].length] as const);
  const clear = hits.some((start) => markers.every(([ms, me]) => start + quote.length <= ms || start >= me));
  return clear ? "ok" : "spans-marker";
}

const noSpace = (s: string): string => s.replace(/\s+/g, "");
// The truncation marker as it looks once whitespace is removed ("[...TRUNCATED:120charsomitted]").
const MARKER_SPAN_NO_SPACE = new RegExp(`${escapeRegExp(noSpace(TRUNCATION_MARKER))}[^\\]]*\\]`, "g");

/**
 * Is the quote in the entry's normalized text at a position that does not touch a truncation marker?
 * Fallback (K5 fix, 9 Dec 2026): models re-indent or re-wrap code when copying it, e.g. "-return x" for the diff
 * line "-    return x", and collapsing whitespace cannot repair a space that was dropped entirely. Whitespace carries
 * no meaning in a quote, so a miss is retried with ALL whitespace removed from both sides. Every other character
 * must still match exactly, the 8-character minimum still applies, and the truncation-marker rule is kept.
 */
function locateQuote(entry: EvidenceEntry, quote: string): QuoteVerdict {
  const exact = locateIn(entry.normalized, quote, MARKER_SPAN);
  if (exact !== "absent") return exact;
  const spaceless = locateIn(noSpace(entry.normalized), noSpace(quote), MARKER_SPAN_NO_SPACE);
  if (spaceless !== "absent") return spaceless;
  return locateIn(loose(entry.normalized), loose(quote), MARKER_SPAN_NO_SPACE);
}

/**
 * Last fallback (fix 3, 10 Dec 2026), found on real PRs where most quotes were "not found". Besides whitespace it
 * drops only characters that are rendering noise, never content:
 * - Jest prints a trailing space as "·" in diffs of strings ("[options]·"); models copy it as a space or drop it.
 * - Models escape quotes they copy from failure output (\"Cannot read…\") although the output has plain quotes.
 *   Normalization already turned "\" into "/", so an escape shows up as "/" right before a quote character.
 * - Curly quotes are made straight.
 * Every other character must still match, and the minimum length, boilerplate and truncation rules still apply.
 */
function loose(text: string): string {
  return noSpace(text)
    .replace(/[‘’]/g, "'") // ‘ ’
    .replace(/[“”]/g, '"') // “ ”
    .replace(/·/g, "") // · (Jest's trailing-space marker)
    .replace(/\/(?=["'`])/g, "");
}

// Identifiers and numbers of 2+ characters: what makes two lines "about the same thing".
const tokensOf = (text: string): string[] => text.toLowerCase().match(/[a-z0-9_$]{2,}/g) ?? [];

/**
 * The line of `entry` sharing the most tokens with a quote that was not found, or undefined if no line shares at
 * least 2 (then a hint would only be noise). Sent back on a retry so the model can copy the real text instead of
 * guessing again: before this, real-PR investigations usually failed all 3 attempts on the same quote.
 */
export function closestLine(entry: EvidenceEntry, quote: string): string | undefined {
  const wanted = new Set(tokensOf(quote));
  let best: { line: string; score: number } | undefined;
  for (const line of entry.raw.split(/\r?\n/)) {
    const score = new Set(tokensOf(line).filter((t) => wanted.has(t))).size;
    if (score >= 2 && (best === undefined || score > best.score)) best = { line: line.trim(), score };
  }
  return best === undefined ? undefined : best.line.slice(0, 300);
}

/** Why one citation is invalid, or undefined when it points at real, specific, uncut stored text. */
function refProblem(ref: EvidenceRef, entry: EvidenceEntry | undefined): string | undefined {
  if (entry === undefined) return `evidence id "${ref.evidenceId}" does not exist in this investigation`;
  // A tool's own error message ("file not found") is not repository content and supports nothing.
  if (entry.isError) return `${ref.evidenceId} is a tool error message, not evidence from the repository`;
  const quote = normalizeForMatch(ref.quote);
  if (quote.length < MIN_QUOTE_CHARS) return `the quote from ${ref.evidenceId} is shorter than ${MIN_QUOTE_CHARS} characters`;
  if (isBoilerplate(quote)) return `the quote from ${ref.evidenceId} is generic boilerplate ("${quote}"); quote a specific line`;
  const verdict = locateQuote(entry, quote);
  if (verdict === "absent") return `the quote is not found in ${ref.evidenceId}; copy the text exactly`;
  if (verdict === "spans-marker") return `the quote from ${ref.evidenceId} crosses a truncation marker; quote text on one side of it`;
  return undefined;
}

/** Check every citation of a schema-valid report against this investigation's evidence (ARCH 6, layer 2). */
export function verifyCitations(report: RootCauseReport, evidence: readonly EvidenceEntry[]): CitationResult {
  const byId = new Map(evidence.map((e) => [e.id, e]));
  const problems: string[] = [];
  const hints: QuoteHint[] = [];
  const cited = new Map<string, EvidenceEntry>();

  report.claims.forEach((claim, ci) => {
    for (const ref of claim.evidence) {
      const entry = byId.get(ref.evidenceId);
      const problem = refProblem(ref, entry);
      if (problem !== undefined) {
        problems.push(`claim ${ci + 1}: ${problem}`);
        // Only for "not found": the other problems (wrong id, boilerplate, too short) are fixed without a hint.
        const line = entry !== undefined && problem.startsWith("the quote is not found") ? closestLine(entry, ref.quote) : undefined;
        if (line !== undefined && entry !== undefined) hints.push({ evidenceId: entry.id, line });
      }
      else if (entry !== undefined) cited.set(entry.id, entry);
    }
  });

  // rootCause.file must be visible in evidence that a claim validly cites, compared as a normalized path.
  const file = normalizePath(report.rootCause.file);
  // Stored normalized text already has "/" separators, so "src\a.ts" in a claim matches "src/a.ts" in a diff.
  const fileSeen = [...cited.values()].some((e) => e.normalized.includes(file));
  if (!fileSeen) problems.push(`rootCause.file "${file}" does not appear in any validly cited evidence`);

  return problems.length === 0 ? { ok: true } : { ok: false, problems, hints };
}

/**
 * True when every citation of this one claim points at real, specific, uncut stored text (layer 2 for one claim).
 * Used by the gate's partial reports (idea 3): a claim is kept only if this holds.
 */
export function claimCitationsValid(claim: RootCauseReport["claims"][number], evidence: readonly EvidenceEntry[]): boolean {
  const byId = new Map(evidence.map((e) => [e.id, e]));
  return claim.evidence.length > 0 && claim.evidence.every((ref) => refProblem(ref, byId.get(ref.evidenceId)) === undefined);
}

/**
 * Claims with at least one invalid citation (eval metric, P1.7/K4: the unsupported-claim rate). Used on reports
 * that were never verified too (configs A and C), to compare them with D and E on the same rule.
 */
export function countUnsupportedClaims(report: RootCauseReport, evidence: readonly EvidenceEntry[]): { claims: number; unsupported: number } {
  const byId = new Map(evidence.map((e) => [e.id, e]));
  const unsupported = report.claims.filter((c) => c.evidence.some((ref) => refProblem(ref, byId.get(ref.evidenceId)) !== undefined)).length;
  return { claims: report.claims.length, unsupported };
}
