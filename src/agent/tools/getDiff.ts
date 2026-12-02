import { z } from "zod";
import { parseDiff, splitDiffByFile, summarizeDiff } from "../../ingestion/diff.js";
import { defineTool, repoPath } from "./types.js";

export const getDiff = defineTool({
  name: "getDiff",
  description:
    "Show what the pull request changed. Without `path` you get the list of changed files; with `path` you get that file's diff.",
  schema: z.object({ path: repoPath.optional().describe("a changed file; omit to list all changed files") }),
  run: async (ctx, { path }) => {
    const files = parseDiff(ctx.diffText);
    if (path === undefined) return summarizeDiff(files);

    // A renamed file can be asked for by its old or its new name.
    const file = files.find((f) => f.path === path || f.oldPath === path);
    const chunk = file ? splitDiffByFile(ctx.diffText).get(file.path) : undefined;
    if (chunk) return chunk;
    return `The PR does not change "${path}". Changed files:\n${summarizeDiff(files)}`;
  },
});