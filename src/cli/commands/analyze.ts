import { InvalidArgumentError, type Command } from "commander";
import { loadConfig } from "../../config/load.js";
import { analyze } from "../../orchestrator/orchestrator.js";
import type { AnalyzeResult } from "../../orchestrator/types.js";
import { investigateDeps, setupLlm } from "../llmSetup.js";

function parsePositiveInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new InvalidArgumentError("must be a positive integer");
  return n;
}

type AnalyzeFlags = {
  pr: number;
  repo: string;
  config?: string;
  json?: boolean;
};

/** Plain-text report for the terminal. The full renderer (chalk, tables, Markdown) is Phase 5 (P5.2). */
function formatResult(r: AnalyzeResult): string {
  const lines = [
    `PR #${r.prNumber}   baseline ${r.mergeBase.slice(0, 8)}   head ${r.headSha.slice(0, 8)}`,
    `Classification: ${r.classification}`,
    r.reason,
  ];
  for (const t of r.tests) lines.push(`  ${t.classification.padEnd(22)} ${t.id}`);
  if (r.testsOmitted > 0) lines.push(`  ... and ${r.testsOmitted} more`);

  if (r.investigationSkipped) lines.push("", `Root cause: not investigated (${r.investigationSkipped})`);
  for (const [i, inv] of r.investigations.entries()) {
    lines.push("", `Failure group ${i + 1} (${inv.testIds.length} test(s)): ${inv.signature}`);
    const res = inv.result;
    if (res.status === "no_report") {
      lines.push(`  no report: ${res.agent.reason} (${res.agent.detail})`);
      continue;
    }
    if (res.status === "insufficient_evidence") {
      lines.push(`  INSUFFICIENT_EVIDENCE after ${res.attempts} attempt(s). The last report failed verification:`);
      for (const p of res.problems) lines.push(`  - ${p}`);
      continue;
    }
    const { report } = res;
    lines.push(`  Root cause (verified, ${res.attempts} attempt(s)): ${report.rootCause.file}${report.rootCause.symbol ? ` :: ${report.rootCause.symbol}` : ""}`);
    lines.push(`  ${report.summary}`);
    for (const c of report.claims) lines.push(`  - ${c.statement}  [${c.evidence.map((e) => e.evidenceId).join(", ")}]`);
    for (const u of report.unverified ?? []) lines.push(`  ? unverified: ${u}`);
  }
  for (const u of r.unanalyzed) lines.push(`  not analyzed (cluster limit): ${u.targets.length} test(s): ${u.signature}`);
  return lines.join("\n");
}

export function registerAnalyze(program: Command): void {
  program
    .command("analyze")
    .description("Decide whether a PR caused its failing tests, and explain why")
    .requiredOption("--pr <number>", "pull request number", parsePositiveInt)
    .option("--repo <path>", "path to the local git repository", process.cwd())
    .option("--config <path>", "path to a config file (default: search for .changepilotrc.json)")
    .option("--json", "print the report as JSON on stdout")
    .action(async (flags: AnalyzeFlags) => {
      const config = await loadConfig({ cwd: flags.repo, configPath: flags.config });
      // No key = classification only; the report says the agent step was skipped.
      const llm = await setupLlm(config);
      // The product runs full verification (config E): every claim is checked before it is shown.
      const agent = llm && { ...investigateDeps(llm, config, "full"), runIndex: 0 };
      const result = await analyze({ repoPath: flags.repo, prNumber: flags.pr, config, agent });
      // Only the final report goes to stdout (logs go to stderr).
      console.log(flags.json ? JSON.stringify(result, null, 2) : formatResult(result));
    });
}
