import { formatEvidence, truncateText, type EvidenceStore } from "../../evidence/store.js";
import { getDiff } from "./getDiff.js";
import { getFailure } from "./getFailure.js";
import { readFile } from "./readFile.js";
import { searchCode } from "./searchCode.js";
import { toSpec, type ToolContext, type ToolDef, type ToolSpec } from "./types.js";

export const defaultTools: readonly ToolDef[] = [getDiff, getFailure, readFile, searchCode];

export type ToolOutcome =
  | { ok: true; evidenceId: string; text: string; deduped: boolean }
  | { ok: false; error: string };

export type Toolbox = {
  specs: ToolSpec[];
  /** Validate, run, truncate, STORE as evidence, and return the text the model should see. */
  execute: (name: string, rawInput: unknown) => Promise<ToolOutcome>;
};

const fail = (error: string): ToolOutcome => ({ ok: false, error });

export function createToolbox(opts: {
  ctx: ToolContext;
  store: EvidenceStore;
  tools?: readonly ToolDef[];
}): Toolbox {
  const { ctx, store, tools = defaultTools } = opts;
  const byName = new Map(tools.map((t) => [t.name, t]));
  // Same tool + same input => same evidence. Saves tokens (the model already has the text)
  // and keeps the store free of duplicates.
  const seen = new Map<string, string>();

  const execute = async (name: string, rawInput: unknown): Promise<ToolOutcome> => {
    const tool = byName.get(name);
    if (!tool) return fail(`unknown tool "${name}". Available: ${[...byName.keys()].join(", ")}`);

    const parsed = tool.parse(rawInput);
    if (!parsed.ok) return fail(`invalid input: ${parsed.error}`);

    const key = `${name}:${JSON.stringify(parsed.data)}`;
    const known = seen.get(key);
    if (known) {
      return { ok: true, evidenceId: known, text: `Already retrieved as ${known}. Use that evidence.`, deduped: true };
    }

    let output: string;
    try {
      output = await tool.run(parsed.data, ctx);
    } catch (err) {
      // Failures are returned to the model so it can correct itself. They are not evidence.
      return fail(err instanceof Error ? err.message : String(err));
    }

    const { text, truncated } = truncateText(output, ctx.maxChars);
    const evidence = store.add({ tool: name, input: parsed.data, raw: text, truncated });
    seen.set(key, evidence.id);
    return { ok: true, evidenceId: evidence.id, text: formatEvidence(evidence), deduped: false };
  };

  return { specs: tools.map(toSpec), execute };
}