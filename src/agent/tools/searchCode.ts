import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { defineTool } from "./types.js";

const run = promisify(execFile);
// enough to orient; the model can narrow with `path`
const MAX_MATCHES = 40;

// `git grep` instead of a hand-written walker: it is fast, skips .gitignore'd folders
// (node_modules, dist) and binaries, and takes a fixed argv, so there is no shell and
// nothing the model writes can be interpreted as a command.
export const searchCode = defineTool({
  name: "searchCode",
  description:
    "Search tracked files in the PR-head checkout. Literal text by default. Returns `path:line:text`.",
  schema: z.strictObject({
    pattern: z.string().min(1).max(200),
    regex: z.boolean().optional().describe("treat pattern as an extended regex"),
    path: z.string().min(1).optional().describe("limit to this repo-relative folder or file"),
  }),
  run: async ({ pattern, regex, path: scope }, ctx) => {
    // Pathspec "magic" (":(exclude)...") and ".." are not valid scopes.
    if (scope && (scope.startsWith(":") || scope.includes("..") || /^([a-zA-Z]:)?[\\/]/.test(scope))) {
      throw new Error("path must be a plain repo-relative folder or file");
    }
    const args = ["grep", "-n", "-I", "--no-color", "-m", "5", regex ? "-E" : "-F", "-e", pattern];
    if (scope) args.push("--", scope);

    try {
      const { stdout } = await run("git", args, { cwd: ctx.worktreeDir, maxBuffer: 10_000_000 });
      const lines = stdout.split("\n").filter(Boolean);
      const shown = lines.slice(0, MAX_MATCHES).join("\n");
      return lines.length > MAX_MATCHES ? `${shown}\n(${lines.length - MAX_MATCHES} more matches not shown, narrow with \`path\`)` : shown;
    } catch (err) {
      // git grep exits with 1 when nothing matched. That is a normal answer, not an error.
      if ((err as { code?: number }).code === 1) return "(no matches)";
      throw new Error(`search failed: ${(err as { stderr?: string }).stderr?.trim() || (err as Error).message}`);
    }
  },
});