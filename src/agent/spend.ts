import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { budgetError } from "../utils/error.js";
import type { ChatFn } from "./llm.js";

// Spend ledger (ARCH 8): every paid model call is appended to a JSONL file BEFORE control returns to the caller,
// and no new call starts once the total reaches the limit (USD 50 by default, config `budgetUsd`).
// The file makes the total survive across runs, so the release check "ledger total < USD 50" covers all spending.

/** USD per million tokens. A free endpoint is { input: 0, output: 0 }. */
export type Price = { input: number; output: number };

export type LedgerEntry = { model: string; inputTokens: number; outputTokens: number; costUsd: number };

export type SpendLedger = {
  total: () => number; // USD spent so far, earlier runs included
  limitUsd: number;
  record: (entry: LedgerEntry) => Promise<void>;
};

export const costOf = (usage: { inputTokens: number; outputTokens: number }, price: Price): number =>
  (usage.inputTokens * price.input + usage.outputTokens * price.output) / 1_000_000;

/** Sum the `costUsd` of every line of an existing ledger file. A missing file is an empty ledger. */
async function readTotal(file: string): Promise<number> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err; // an unreadable ledger must not silently reset the budget to zero
  }
  return text
    .split("\n")
    .filter(Boolean)
    .reduce((sum, line) => sum + Number((JSON.parse(line) as { costUsd?: unknown }).costUsd ?? 0), 0);
}

/** Open (or start) a ledger. `file: undefined` keeps it in memory only (tests). */
export async function createSpendLedger(opts: { file: string | undefined; limitUsd: number }): Promise<SpendLedger> {
  let total = opts.file ? await readTotal(opts.file) : 0;
  return {
    total: () => total,
    limitUsd: opts.limitUsd,
    record: async (entry) => {
      total += entry.costUsd;
      if (!opts.file) return;
      await mkdir(dirname(opts.file), { recursive: true });
      await appendFile(opts.file, `${JSON.stringify({ ...entry, totalUsd: total, at: new Date().toISOString() })}\n`, "utf8");
    },
  };
}

/**
 * Put the ledger in front of a ChatFn. Before each call: refuse if the limit is already reached (budgetError ->
 * exit code 3). After each paid call: record its cost, then return. Wrap the RAW provider call, inside the cache,
 * so cached replays are never charged.
 */
export function withSpendLedger(chat: ChatFn, ledger: SpendLedger, priceFor: (model: string) => Price): ChatFn {
  return async (req) => {
    if (ledger.total() >= ledger.limitUsd) {
      throw budgetError(`Spend limit reached: $${ledger.total().toFixed(2)} of $${ledger.limitUsd} used. No further model calls.`);
    }
    const res = await chat(req);
    if (!res.cached) {
      const costUsd = costOf(res, priceFor(req.model));
      await ledger.record({ model: req.model, inputTokens: res.inputTokens, outputTokens: res.outputTokens, costUsd });
    }
    return res;
  };
}
