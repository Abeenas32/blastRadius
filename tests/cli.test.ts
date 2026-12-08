// P5.4: exit codes 0/1/2/3 (ARCH 14). The mapping is a pure function, plus a few real parses of bad command lines.
import { CommanderError } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram, EXIT, exitCodeFor, runCli } from "../src/cli/index.js";
import { budgetError, configError, ingestionError } from "../src/utils/error.js";

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe("exitCodeFor (P5.4)", () => {
  it.each([
    ["budget abort", budgetError("spent $50"), EXIT.BUDGET],
    ["bad config", configError("testCommand is required"), EXIT.USAGE],
    ["bad usage (Commander)", new CommanderError(1, "commander.unknownOption", "unknown option"), EXIT.USAGE],
    ["--help", new CommanderError(0, "commander.helpDisplayed", "(outputHelp)"), EXIT.OK],
    ["--version", new CommanderError(0, "commander.version", "0.1.0"), EXIT.OK],
    ["expected failure (git)", ingestionError("could not fetch refs/pull/7/head"), EXIT.INTERNAL],
    ["a bug", new TypeError("x is undefined"), EXIT.INTERNAL],
    ["a thrown string", "boom", EXIT.INTERNAL],
  ])("%s -> exit %i", (_name, err, code) => {
    expect(exitCodeFor(err)).toBe(code);
  });

  it("the codes are the ARCH 14 values", () => {
    expect(EXIT).toEqual({ OK: 0, INTERNAL: 1, USAGE: 2, BUDGET: 3 });
  });
});

describe("runCli sets process.exitCode", () => {
  const quiet = () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  };

  it("an unknown option on a subcommand is a usage error (2), not an internal error", async () => {
    quiet();
    await runCli(["node", "changepilot", "analyze", "--pr", "1", "--bogus"]);
    expect(process.exitCode).toBe(EXIT.USAGE);
  });

  it("a missing required option is a usage error (2)", async () => {
    quiet();
    await runCli(["node", "changepilot", "analyze"]);
    expect(process.exitCode).toBe(EXIT.USAGE);
  });

  it("--help exits 0", async () => {
    quiet();
    await runCli(["node", "changepilot", "--help"]);
    expect(process.exitCode).toBe(EXIT.OK);
  });

  it("every subcommand has exitOverride, so none can call process.exit itself", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    quiet();
    const program = buildProgram();
    expect(() => program.parse(["node", "changepilot", "eval", "--runs", "0"])).toThrow(CommanderError);
    expect(exit).not.toHaveBeenCalled();
  });
});
