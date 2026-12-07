import { z } from "zod";
import { showFile, treeEntry } from "../../ingestion/git.js";
import { toolError } from "../../utils/error.js";
import { defineTool, repoPath, versionSchema } from "./types.js";

// Largest file the agent may read in one call (ARCH 7, step 4). Checked from git's stored blob size BEFORE the
// file is read, so a huge generated or minified file never costs memory or tokens. Bigger files: use searchCode.
export const MAX_FILE_BYTES = 256 * 1024;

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
    // Look at what the path IS before reading it: refuse symlinks (never followed, so a PR cannot point us
    // at "/etc/passwd"), anything that is not a file or folder, and files over the size cap.
    const entry = await treeEntry(ctx.repoDir, sha, path);
    if (entry === undefined) throw toolError(`"${path}" does not exist at the ${version} commit`);
    if (entry.kind === "symlink") throw toolError(`"${path}" is a symbolic link; links are not followed`);
    if (entry.kind === "other") throw toolError(`"${path}" is not a regular file`);
    if (entry.size !== undefined && entry.size > MAX_FILE_BYTES) {
      throw toolError(`"${path}" is ${entry.size} bytes, over the ${MAX_FILE_BYTES}-byte limit; use searchCode to find the part you need`);
    }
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