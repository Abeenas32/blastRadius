import { normalizePath } from "../utils/normalize.js";

// Idea 1 (10 Dec 2026): give the agent a head start. Pipeline step 6, before the first model call.
// On real PRs the agent spent its 12 steps searching, and most refused reports said "rootCause.file does not appear
// in any validly cited evidence": the agent named the right file but had never been shown its code. The failure
// output already says WHERE the error happened (stack frames such as "at Command.outputHelp (index.js:1680:17)").
// This module turns those frames into a few readFile calls, which investigate.ts runs through the tool registry,
// so the code is redacted, path-guarded and stored with an evidence id exactly like a call the agent made itself.
// Pure: no I/O. It only CHOOSES what to read; it decides nothing about the root cause.

export type StackSeed = { path: string; line: number; startLine: number; endLine: number };

/** Lines shown on each side of the frame's line: enough for the function around it, small enough to fit. */
export const SEED_CONTEXT_LINES = 20;
/** At most this many files are seeded per investigation: more would crowd the prompt and the step budget. */
export const MAX_SEEDS = 3;

// "path/to/file.ts:12" or "file.js:12:5", the form Jest and Vitest print in frames (paths are already repo-relative).
const FRAME = /([A-Za-z0-9_@.\-/\\]+\.(?:[cm]?[jt]sx?)):(\d+)(?::\d+)?/g;

const isTestFile = (p: string): boolean => /(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(p);

/** Files the diff touches, from its "diff --git a/X b/X" headers. */
export function changedFiles(diffText: string): Set<string> {
  const out = new Set<string>();
  for (const m of diffText.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)) out.add(normalizePath(m[2]!));
  return out;
}

/**
 * Choose the code to show the agent first, from the failure texts of one cluster.
 * Order (most likely to hold the root cause first):
 *  1. source files the PR changed, 2. other source files, 3. test files (the assertion, i.e. the symptom).
 * Within a group the first frame wins (frames are printed innermost first). Skipped: node_modules, Node internals,
 * absolute paths (not repo files; readFile would refuse them anyway), and a second frame in an already chosen file.
 */
export function chooseStackSeeds(failureTexts: readonly string[], diffText: string): StackSeed[] {
  const changed = changedFiles(diffText);
  const seen = new Set<string>();
  const frames: { path: string; line: number; rank: number; order: number }[] = [];
  let order = 0;
  for (const text of failureTexts) {
    for (const m of text.matchAll(FRAME)) {
      const path = normalizePath(m[1]!);
      const line = Number(m[2]);
      if (path.startsWith("/") || /^[A-Za-z]:\//.test(path) || path.includes("node_modules/") || path.startsWith("node:")) continue;
      if (seen.has(path) || !Number.isFinite(line) || line < 1) continue;
      seen.add(path);
      const rank = isTestFile(path) ? 2 : changed.has(path) ? 0 : 1;
      frames.push({ path, line, rank, order: order++ });
    }
  }
  return frames
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .slice(0, MAX_SEEDS)
    .map(({ path, line }) => ({ path, line, startLine: Math.max(1, line - SEED_CONTEXT_LINES), endLine: line + SEED_CONTEXT_LINES }));
}
