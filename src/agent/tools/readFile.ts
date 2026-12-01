import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { defineTool } from "./types.js";

// refuse to load huge files (bundles, lockfiles) into memory
const MAX_FILE_BYTES = 1_000_000;
// a window, not the whole file: cheaper and easier to quote from
const DEFAULT_LINES = 300;

/** Resolve `rel` inside `root`, following symlinks, and throw if it escapes.
 *  realpath on BOTH sides defeats "../" tricks and symlinks that point outside. */
export async function resolveInside(root: string, rel: string): Promise<string> {
  if (path.isAbsolute(rel)) throw new Error("path must be relative to the repo root");
  const realRoot = await fs.realpath(root);
  const real = await fs.realpath(path.resolve(realRoot, rel)).catch(() => {
    throw new Error(`file not found: ${rel}`);
  });
  const inside = path.relative(realRoot, real);
  if (inside.startsWith("..") || path.isAbsolute(inside)) throw new Error("path is outside the repository");
  return real;
}

export const readFile = defineTool({
  name: "readFile",
  description: `Read a line range of a file in the PR-head checkout (default: first ${DEFAULT_LINES} lines).`,
  schema: z.strictObject({
    path: z.string().min(1).describe("repo-relative path"),
    startLine: z.number().int().min(1).optional().describe("1-based, inclusive"),
    endLine: z.number().int().min(1).optional().describe("1-based, inclusive"),
  }),
  run: async ({ path: rel, startLine = 1, endLine }, ctx) => {
    const real = await resolveInside(ctx.worktreeDir, rel);
    const stat = await fs.stat(real);
    if (!stat.isFile()) throw new Error(`not a file: ${rel}`);
    if (stat.size > MAX_FILE_BYTES) throw new Error(`file too large (${stat.size} bytes). Use searchCode instead.`);

    const lines = (await fs.readFile(real, "utf8")).split("\n");
    const end = Math.min(endLine ?? startLine + DEFAULT_LINES - 1, lines.length);
    if (startLine > lines.length) throw new Error(`file has only ${lines.length} lines`);

    // No line-number prefixes inside the text on purpose. A multi-line quote would then
    // contain "12|" prefixes the model tends to drop, and Layer 2 would reject a correct
    // quote. The header carries the line range instead.
    const header = `${rel.replaceAll("\\", "/")} lines ${startLine}-${end} of ${lines.length}`;
    return `${header}\n${lines.slice(startLine - 1, end).join("\n")}`;
  },
});