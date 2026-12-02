import { z } from "zod";
import { grepCode } from "../../ingestion/git.js";
import { defineTool, repoPath, versionSchema } from "./types.js";

const MAX_MATCHES = 60;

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
    return lines.join("\n") + (omitted > 0 ? `\n[... ${omitted} more matches omitted: narrow the query or use path]` : "");
  },
});