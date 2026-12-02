import { z } from "zod";
import { showFile } from "../../ingestion/git.js";
import { toolError } from "../../utils/error.js";
import { defineTool, repoPath, versionSchema } from "./types.js";

export const readFile = defineTool({
  name: "readFile",
  description:
    "Read a file from the repository, as it is at the PR head (default) or at the baseline. Optionally limit to a line range. A directory path lists its entries.",
  schema: z.object({
    path: repoPath,
    version: versionSchema,
    startLine: z.number().int().min(1).optional().describe("first line to show (1-based)"),
    endLine: z.number().int().min(1).optional().describe("last line to show"),
  }),
  run: async (ctx, { path, version, startLine, endLine }) => {
    const sha = version === "pr" ? ctx.prSha : ctx.baselineSha;
    const text = await showFile(ctx.repoDir, sha, path);
    if (text === undefined) throw toolError(`"${path}" does not exist at the ${version} commit`);
    if (text.includes("\u0000")) return `(binary file, ${text.length} bytes: not shown)`;
    if (startLine === undefined && endLine === undefined) return text;

    // Plain text, NO line-number prefixes on purpose: a quote copied from several lines must still match the
    // stored text exactly (Phase 3), and prefixes would sit in the middle of it.
    const lines = text.split("\n");
    const from = startLine ?? 1;
    if (from > lines.length) throw toolError(`"${path}" has only ${lines.length} lines`);
    const to = Math.min(endLine ?? lines.length, lines.length);
    return `[lines ${from}-${to} of ${lines.length}]\n${lines.slice(from - 1, to).join("\n")}`;
  },
});