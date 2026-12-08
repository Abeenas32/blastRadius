import { Command, CommanderError } from "commander";
import { BUDGET_EXCEEDED, isChangePilotError } from "../utils/error.js";
import { log, setLogLevel } from "../utils/logger.js";
import { registerAnalyze } from "./commands/analyze.js";
import { registerClean } from "./commands/clean.js";
import { registerEval } from "./commands/eval.js";

// Exit codes (ARCH 14), the contract scripts and CI rely on:
//   0  analysis completed (ANY classification, even REGRESSION: finding a regression is a successful analysis)
//   1  internal error (an expected failure such as "git fetch failed", or a bug)
//   2  bad config or bad usage (fix your command line or .changepilotrc.json)
//   3  budget abort (the USD spend limit was reached; partial results were kept)
export const EXIT = { OK: 0, INTERNAL: 1, USAGE: 2, BUDGET: 3 } as const;

/** Map any thrown value to an exit code. Pure, so every row of the table above is unit-tested. */
export function exitCodeFor(err: unknown): number {
  // Commander throws these (because of exitOverride below) for --help, --version and bad arguments.
  if (err instanceof CommanderError) {
    return err.code === "commander.helpDisplayed" || err.code === "commander.version" || err.exitCode === 0 ? EXIT.OK : EXIT.USAGE;
  }
  if (isChangePilotError(err)) {
    if (err.code === BUDGET_EXCEEDED) return EXIT.BUDGET;
    if (err.code === "CONFIG_ERROR") return EXIT.USAGE;
  }
  return EXIT.INTERNAL;
}

export function buildProgram(): Command {
  const program = new Command()
    .name("changepilot")
    .description("Decide whether a PR caused a failing test run, with a verified root cause")
    .version("0.1.0")
    .option("-v, --verbose", "debug logging")
    // Without exitOverride, Commander calls process.exit(1) itself on a bad flag, which would bypass our
    // mapping and give exit code 1 ("internal") for what is really a usage error (2).
    .exitOverride()
    .hook("preAction", (cmd) => setLogLevel(cmd.opts().verbose ? "debug" : "info"));
  registerAnalyze(program); // classify a PR and, when needed, find and verify the root cause
  registerClean(program); // remove worktrees left by crashed or interrupted runs
  registerEval(program); // score the configs (A-E) against the labelled cases
  // Subcommands inherit exitOverride only when set on each one; set it everywhere so `analyze --bogus` is also 2.
  for (const sub of program.commands) sub.exitOverride();
  return program;
}

export async function runCli(argv: string[]): Promise<void> {
  try {
    await buildProgram().parseAsync(argv);
    process.exitCode = EXIT.OK;
  } catch (err) {
    const code = exitCodeFor(err);
    process.exitCode = code;
    // Commander has already printed its own message (usage, help text), so print nothing more for it.
    if (err instanceof CommanderError) return;
    if (code === EXIT.INTERNAL && !isChangePilotError(err)) {
      log.error((err as Error).stack ?? String(err)); // a bug: keep the stack so it can be fixed
    } else {
      log.error((err as Error).message); // an expected failure: the message is enough
    }
  }
}
