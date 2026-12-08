import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AnalyzeResult } from "../orchestrator/types.js";
import { renderJson, renderMarkdown } from "./render.js";

// Pipeline step 8, the disk half: report.json and report.md under <workDir>/reports/pr-<N>/.
// The renderers already redacted the text (invariant 10), so this file only decides WHERE things go.
// Each write goes to a temp file first and is then renamed: a crash or Ctrl+C mid-write can never leave a
// half-written report that looks complete.

export type WrittenReport = { dir: string; json: string; markdown: string };

async function writeAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, text, "utf8");
  await rename(tmp, path);
}

export async function writeReports(r: AnalyzeResult, workDir: string): Promise<WrittenReport> {
  const dir = join(workDir, "reports", `pr-${r.prNumber}`);
  await mkdir(dir, { recursive: true });
  const json = join(dir, "report.json");
  const markdown = join(dir, "report.md");
  await writeAtomic(json, renderJson(r));
  await writeAtomic(markdown, renderMarkdown(r));
  return { dir, json, markdown };
}
