import { fenceEvidence, type EvidenceStore } from "../../evidence/store.js";
import { redact } from "../../security/redact.js";
import { truncateWithMarker } from "../../utils/text.js";
import type { ToolDefinition } from "../llm.js";
import { getDiff } from "./getDiff.js";
import { getFailure } from "./getFailure.js";
import { readFile } from "./readFile.js";
import { searchCode } from "./searchCode.js";
import type { Tool, ToolContext } from "./types.js";

export type ToolOutcome = {
  evidenceId: string; // where this result was stored; the model can cite it
  text: string; // what is sent back to the model: the result, fenced as data
  isError: boolean;
};

const TOOLS: readonly Tool[] = [getDiff, getFailure, readFile, searchCode];

/** A short label for the evidence's `source` field, e.g. 'readFile {"path":"src/a.ts"}'. */
const describeCall = (name: string, input: unknown): string => `${name} ${JSON.stringify(input ?? {})}`.slice(0, 160);

/**
 * The tools the model may call, bound to one investigation. Every call, successful or not, is stored as an
 * evidence entry (section 2), so a later claim can only cite what the model really saw.
 */
export function createToolRegistry(ctx: ToolContext, store: EvidenceStore, maxToolChars: number) {
  const definitions: ToolDefinition[] = TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));
  const byName = new Map(TOOLS.map((t) => [t.name, t]));

  async function execute(name: string, input: unknown): Promise<ToolOutcome> {
    const tool = byName.get(name);
    let raw: string;
    let isError = false;
    if (!tool) {
      raw = `Unknown tool "${name}". Available tools: ${[...byName.keys()].join(", ")}`;
      isError = true;
    } else {
      try {
        raw = await tool.run(ctx, input);
      } catch (err) {
        raw = `Error: ${(err as Error).message}`; // returned to the model so it can correct itself
        isError = true;
      }
    }
    // redact -> truncate -> store (ARCH 7). Redacting first means a secret cut in half by truncation is still caught,
    // and cutting BEFORE storing means the stored evidence equals what the model is shown (marker included).
    const entry = store.add({ kind: "tool", source: describeCall(name, input), raw: truncateWithMarker(redact(raw), maxToolChars), isError });
    return { evidenceId: entry.id, text: fenceEvidence(entry), isError };
  }

  return { definitions, execute };
}

export type ToolRegistry = ReturnType<typeof createToolRegistry>;