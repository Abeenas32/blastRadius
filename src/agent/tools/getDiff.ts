import { z } from "zod";
import { defineTool } from "./types.js";

// Split a unified diff into one chunk per file. Keyed by the "b/" path (the PR side).
export function splitDiffByFile(diff: string): Map<string, string> {
  const files = new Map<string, string>();
  // Every file section starts at a line beginning with "diff --git ".
  const sections = diff.split(/^(?=diff --git )/m).filter((s) => s.startsWith("diff --git "));
  for (const section of sections) {
    const header = section.split("\n", 1)[0] ?? "";
    const match = / b\/(.+)$/.exec(header);
    if (match?.[1]) files.set(match[1], section);
  }
  return files;
}

export const getDiff = defineTool({
  name: "getDiff",
  description:
    "Without `file`: list the files changed by the PR. With `file`: the diff of that one file.",
  schema: z.strictObject({
    file: z.string().min(1).optional().describe("repo-relative path from the file list"),
  }),
  run: async ({ file }, ctx) => {
    const files = splitDiffByFile(ctx.diff);
    if (!file) {
      if (files.size === 0) return "(the PR diff is empty)";
      return [...files.keys()].join("\n");
    }
    const section = files.get(file.replaceAll("\\", "/"));
    if (!section) throw new Error(`"${file}" is not in the PR diff. Call getDiff without a file to list them.`);
    return section;
  },
});