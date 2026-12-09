import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { InvalidArgumentError, type Command } from "commander";
import { NO_LLM_MESSAGE } from "../../config/llmEnv.js";
import { loadConfig } from "../../config/load.js";
import { loadCases } from "../../eval/cases.js";
import { clearCheckpoint, openCheckpoint } from "../../eval/checkpoint.js";
import { buildResultsTable } from "../../eval/report.js";
import { runEval, type EvalOptions } from "../../eval/runner.js";
import { AGENT_CONFIGS, AGENT_LEVELS, formatSummary, type AgentConfig } from "../../eval/score.js";
import { budgetError, configError } from "../../utils/error.js";
import { log } from "../../utils/logger.js";
import { investigateDeps, setupLlm } from "../llmSetup.js";

type EvalFlags = { cases: string; runs: number; classifierOnly?: boolean; agent?: boolean; configs: string; config?: string; repo: string; fresh?: boolean };

type LlmConfig = "A" | AgentConfig;

/** "A,C,E" -> ["A","C","E"]. B (classifier) always runs, so it is accepted and ignored. */
const parseConfigs = (v: string): LlmConfig[] => {
  const picked = v.split(",").map((x) => x.trim().toUpperCase()).filter((x) => x !== "" && x !== "B");
  for (const x of picked) {
    if (x !== "A" && !(AGENT_CONFIGS as readonly string[]).includes(x)) throw new InvalidArgumentError(`unknown config "${x}" (use A, C, D, E)`);
  }
  return [...new Set(picked)] as LlmConfig[];
};

const parseRuns = (v: string): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError("must be an integer >= 1");
  return n;
};

export function registerEval(program: Command): void {
  program
    .command("eval")
    .description("Score the classifier (B, always) and the chosen LLM configs: A naive baseline, C agent, D + citation check, E + entailment")
    .option("--cases <dir>", "folder with case JSON files", "eval/cases")
    .option("--runs <n>", "LLM runs per case (the final table uses 3)", parseRuns, 1)
    .option("--classifier-only", "skip the LLM entirely: classification accuracy only, costs nothing")
    .option("--configs <list>", "LLM configs to score, comma-separated (A, C, D, E)", "A")
    .option("--agent", "shorthand: also score config C")
    .option("--repo <path>", "folder to search for .changepilotrc.json", process.cwd())
    .option("--config <path>", "path to a config file")
    .option("--fresh", "ignore the checkpoint of an unfinished earlier run and start over")
    .action(async (flags: EvalFlags) => {
      const config = await loadConfig({ cwd: flags.repo, configPath: flags.config });
      const cases = await loadCases(flags.cases);

      const llm = flags.classifierOnly ? undefined : await setupLlm(config);
      if (!flags.classifierOnly && !llm) throw configError(`${NO_LLM_MESSAGE} Or use --classifier-only.`);

      const configs = new Set(parseConfigs(flags.configs));
      if (flags.agent) configs.add("C");
      const agents: EvalOptions["agents"] = {};
      if (llm) for (const cfg of AGENT_CONFIGS) if (configs.has(cfg)) agents[cfg] = investigateDeps(llm, config, AGENT_LEVELS[cfg]);

      // Save-as-you-go (eval/checkpoint.ts): an interrupted run with the same settings continues where it stopped.
      // The file lives in workDir, which is a Docker volume in the sandbox, so it survives a crashed container.
      const checkpointPath = join(config.workDir, "eval-checkpoint.json");
      const { checkpoint, resumed } = await openCheckpoint(
        checkpointPath,
        {
          configs: ["B", ...configs],
          runs: flags.runs,
          model: llm?.settings.models.agent ?? "none",
          entailmentModel: llm?.settings.models.entailment ?? "none",
        },
        flags.fresh === true,
      );
      if (resumed > 0) log.info(`resuming: ${resumed} case(s) already done in ${checkpointPath} (use --fresh to start over)`);

      const { results, budgetHit } = await runEval({
        cases,
        config,
        runs: flags.runs,
        baseline: llm && configs.has("A") ? { complete: llm.complete, cache: llm.cache, model: llm.settings.models.agent } : undefined,
        agents,
        ledger: llm?.ledger,
        checkpoint,
      });

      // Raw per-case results are kept (eval/results is git-ignored) so the table can be rebuilt without rerunning.
      // `meta` records which model produced them: only the pinned models are reportable (ARCH 8).
      await mkdir("eval/results", { recursive: true });
      const file = join("eval/results", `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
      const meta = llm
        ? {
            provider: new URL(llm.settings.provider.baseUrl).host,
            model: llm.settings.models.agent,
            entailmentModel: llm.settings.models.entailment,
            configs: ["B", ...configs],
            reportable: llm.settings.reportable,
          }
        : { provider: "none", model: "none", reportable: true };
      await writeFile(file, JSON.stringify({ meta, results }, null, 2), "utf8");
      // P6.1: the README table, generated from these exact results (never edit numbers by hand).
      const table = file.replace(/\.json$/, ".md");
      await writeFile(table, buildResultsTable(results, meta), "utf8");
      // The full results are on disk now, so the checkpoint has done its job. After a budget stop it is KEPT:
      // raising the budget and rerunning then continues instead of paying for the finished cases again.
      if (!budgetHit) await clearCheckpoint(checkpointPath);

      console.log(formatSummary(results));
      if (llm && !llm.settings.reportable) console.log(`model: ${llm.settings.models.agent} (development only, not reportable)`);
      console.log(`details: ${file}`);
      console.log(`table:   ${table}`);
      if (budgetHit) throw budgetError("Eval stopped at the spend limit; partial results were saved.");
    });
}
