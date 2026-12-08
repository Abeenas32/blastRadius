import { InvalidArgumentError, type Command } from "commander";
import { loadConfig } from "../../config/load.js";
import { analyze } from "../../orchestrator/orchestrator.js";
import ora from "ora";
import { renderCli, renderJson } from "../../report/render.js";
import { writeReports } from "../../report/write.js";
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
      // The spinner writes to stderr, like the logger: stdout carries ONLY the report, so `--json | jq` works.
      // It is off when stderr is not a terminal (CI, pipes), where its control codes would only add noise.
      const spinner = ora({ text: `Analyzing PR #${flags.pr}`, stream: process.stderr, isEnabled: process.stderr.isTTY === true }).start();
      let result;
      try {
        result = await analyze({ repoPath: flags.repo, prNumber: flags.pr, config, agent });
      } catch (err) {
        spinner.fail(`Analysis of PR #${flags.pr} failed`);
        throw err; // the top-level handler in cli/index.ts maps it to an exit code (ARCH 14)
      }
      spinner.succeed(`Classified PR #${flags.pr}: ${result.classification}`);

      // Step 8: report.json + report.md on disk, then the chosen format on stdout. All three are redacted
      // by the renderers themselves (invariant 10), so there is no unredacted path here.
      const written = await writeReports(result, config.workDir);
      console.log(flags.json ? renderJson(result) : renderCli(result));
      if (!flags.json) console.error(`reports: ${written.markdown}, ${written.json}`);
    });
}
