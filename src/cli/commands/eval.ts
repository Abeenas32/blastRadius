import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { InvalidArgumentError, type Command } from "commander";
import { NO_LLM_MESSAGE } from "../../config/llmEnv.js";
import { loadConfig } from "../../config/load.js";
import { loadCases } from "../../eval/cases.js";
import { runEval } from "../../eval/runner.js";
import { formatSummary } from "../../eval/score.js";
import { budgetError, configError } from "../../utils/error.js";
import { setupLlm } from "../llmSetup.js";

type EvalFlags = { cases: string; runs: number; classifierOnly?: boolean; agent?: boolean; config?: string; repo: string };

const parseRuns = (v: string): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError("must be an integer >= 1");
  return n;
};

export function registerEval(program: Command): void {
  program
    .command("eval")
    .description("Score the classifier (B), the naive baseline (A) and, with --agent, the agent without verification (C)")
    .option("--cases <dir>", "folder with case JSON files", "eval/cases")
    .option("--runs <n>", "LLM runs per case (the final table uses 3)", parseRuns, 1)
    .option("--classifier-only", "skip the LLM entirely: classification accuracy only, costs nothing")
    .option("--agent", "also score config C (classifier + agent, no verification)")
    .option("--repo <path>", "folder to search for .changepilotrc.json", process.cwd())
    .option("--config <path>", "path to a config file")
    .action(async (flags: EvalFlags) => {
      const config = await loadConfig({ cwd: flags.repo, configPath: flags.config });
      const cases = await loadCases(flags.cases);

      const llm = flags.classifierOnly ? undefined : await setupLlm(config);
      if (!flags.classifierOnly && !llm) throw configError(`${NO_LLM_MESSAGE} Or use --classifier-only.`);

      const { results, budgetHit } = await runEval({
        cases,
        config,
        runs: flags.runs,
        baseline: llm && { complete: llm.complete, cache: llm.cache, model: llm.settings.models.agent },
        agent:
          llm && flags.agent
            ? {
                chat: llm.chat,
                model: llm.settings.models.agent,
                maxIterations: config.maxIterations,
                tokenBudget: config.agentTokenBudget,
                maxOutputTokens: config.agentMaxOutputTokens,
                maxClusters: config.maxClusters,
                maxToolChars: config.maxToolChars,
              }
            : undefined,
        ledger: llm?.ledger,
      });

      // Raw per-case results are kept (eval/results is git-ignored) so the table can be rebuilt without rerunning.
      // `meta` records which model produced them: free/dev models are not reportable (ARCH 8).
      await mkdir("eval/results", { recursive: true });
      const file = join("eval/results", `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
      const meta = llm
        ? { provider: llm.settings.provider.provider, model: llm.settings.models.agent, reportable: llm.settings.reportable }
        : { provider: "none", model: "none", reportable: true };
      await writeFile(file, JSON.stringify({ meta, results }, null, 2), "utf8");

      console.log(formatSummary(results));
      if (llm && !llm.settings.reportable) console.log(`model: ${llm.settings.models.agent} (development only, not reportable)`);
      console.log(`details: ${file}`);
      if (budgetHit) throw budgetError("Eval stopped at the spend limit; partial results were saved.");
    });
}
