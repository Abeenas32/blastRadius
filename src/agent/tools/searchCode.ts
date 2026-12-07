import { z } from "zod";
import { grepCode } from "../../ingestion/git.js";
import { defineTool, repoPath, versionSchema } from "./types.js";

// Output caps (ARCH 7, step 5): at most this many matching lines, and each line cut at this many characters.
// The registry truncates the whole result too; these keep one noisy query from filling that budget alone.
const MAX_MATCHES = 60;
const MAX_LINE_CHARS = 300;

export const searchCode = defineTool({
  name: "searchCode",
  description:
    "Search the repository for a piece of text (case-insensitive, plain text, not a regex). Returns matching lines as path:line:text. Use `path` to limit the search to a folder or file.",
  schema: z.object({
    query: z
      .string()
      .min(2)
      .max(200)
      .refine((q) => !q.includes("\n"), { message: "query must be a single line" }),
    path: repoPath.optional().describe("limit the search to this file or folder"),
    version: versionSchema,
  }),
  run: async (ctx, { query, path, version }) => {
    const sha = version === "pr" ? ctx.prSha : ctx.baselineSha;
    const { lines, omitted } = await grepCode(ctx.repoDir, sha, query, path, MAX_MATCHES);
    if (lines.length === 0) return `No matches for "${query}" at the ${version} commit.`;
    // Cap bytes as well as count (ARCH 7, step 5): one minified line can be megabytes.
    return lines.map((l) => (l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)} [...line cut]` : l)).join("\n") + (omitted > 0 ? `\n[... ${omitted} more matches omitted: narrow the query or use path]` : "");
  },
});