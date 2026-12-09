import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { EvalCase } from "./cases.js";
import type { CaseResult } from "./score.js";

// Save-as-you-go for long eval runs. A 3-run eval of A, C, D and E takes about an hour; before this, the results
// were written only at the very end, so a Docker crash at case 29 of 30 lost everything. Now each finished case is
// written to a checkpoint file, and a rerun with the SAME settings reuses those cases instead of paying for them again.
//
// Why a "key" and a per-case "fingerprint":
//   - key: the run settings (configs, runs, models). Results from a 1-run eval must never be mixed into a 3-run
//     table, nor results from another model. A checkpoint with a different key is ignored as a whole.
//   - fingerprint: the facts of one case (commits, labels). If a case file was edited after it was checkpointed,
//     its old result no longer answers the new question, so that case runs again.
// Only cases that RAN are saved. A dropped case (ERROR: rate limit, Docker hiccup) is retried on the next run,
// because the point of a rerun is usually to recover exactly those.

export type CheckpointSettings = {
  configs: readonly string[];
  runs: number;
  model: string;
  entailmentModel: string;
};

type Entry = { fingerprint: string; results: CaseResult[] };
type CheckpointFile = { key: string; cases: Record<string, Entry> };

/** What the runner needs: look a case up, and record one that finished. Kept tiny so tests can fake it. */
export type Checkpoint = {
  lookup: (c: EvalCase) => CaseResult[] | undefined;
  record: (c: EvalCase, results: CaseResult[]) => Promise<void>;
};

export function checkpointKey(s: CheckpointSettings): string {
  // Sorted, so "--configs E,A" and "--configs A,E" are the same run.
  return JSON.stringify({ configs: [...s.configs].sort(), runs: s.runs, model: s.model, entailmentModel: s.entailmentModel });
}

export function caseFingerprint(c: EvalCase): string {
  return JSON.stringify([c.id, c.baseSha, c.prSha, c.expectedClassification, c.rootCauseFile ?? null, c.config ?? null]);
}

/** A case is reusable only if it ran: a result with actual "ERROR" means the case was dropped. */
const ranCleanly = (results: readonly CaseResult[]): boolean => results.length > 0 && results.every((r) => r.actual !== "ERROR");

/**
 * Open the checkpoint at `path` for a run with `settings`. A missing, unreadable or differently-keyed file starts
 * an empty checkpoint (and is overwritten on the first record). `fresh` ignores any existing file.
 * Returns the checkpoint and how many cases it already holds, so the CLI can say "resuming".
 */
export async function openCheckpoint(
  path: string,
  settings: CheckpointSettings,
  fresh: boolean,
): Promise<{ checkpoint: Checkpoint; resumed: number }> {
  const key = checkpointKey(settings);
  const state: CheckpointFile = { key, cases: {} };
  if (!fresh) {
    const loaded = await readCheckpoint(path);
    if (loaded?.key === key) Object.assign(state.cases, loaded.cases);
  }

  const checkpoint: Checkpoint = {
    lookup: (c) => {
      const e = state.cases[c.id];
      return e !== undefined && e.fingerprint === caseFingerprint(c) && ranCleanly(e.results) ? e.results : undefined;
    },
    record: async (c, results) => {
      if (!ranCleanly(results)) return;
      state.cases[c.id] = { fingerprint: caseFingerprint(c), results };
      await writeAtomic(path, JSON.stringify(state));
    },
  };
  return { checkpoint, resumed: Object.keys(state.cases).length };
}

/** Delete the checkpoint once the full results file is safely written: the next eval starts clean. */
export async function clearCheckpoint(path: string): Promise<void> {
  await rm(path, { force: true });
}

async function readCheckpoint(path: string): Promise<CheckpointFile | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    // No checkpoint yet is the normal case for a new run. Anything else (permissions, a folder in the way) is a
    // real problem and must not be mistaken for "start over".
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  try {
    const parsed = JSON.parse(text) as Partial<CheckpointFile>;
    return typeof parsed.key === "string" && typeof parsed.cases === "object" && parsed.cases !== null
      ? { key: parsed.key, cases: parsed.cases }
      : undefined;
  } catch {
    return undefined; // a corrupt file (e.g. cut off by a crash before rename existed) is treated as no checkpoint
  }
}

/**
 * Write to a temp file, then rename over the target. A crash in the middle of writeFile leaves the OLD checkpoint
 * intact instead of a half-written one; rename within one folder replaces the file in a single step.
 */
async function writeAtomic(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, text, "utf8");
  await rename(tmp, path);
}
