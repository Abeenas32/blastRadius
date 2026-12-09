import { spawnSync } from "node:child_process";
import { execa } from "execa";

// Windows note (README, "Platform"): the code was written for Linux/WSL. Two things differ on native Windows and
// are handled below: (1) cmd.exe does not understand POSIX 'single quotes', (2) there are no process groups, so
// "kill the group" becomes "taskkill the process tree". Untrusted PRs still run only in the Linux container.
const IS_WINDOWS = process.platform === "win32";

export type ShellResult = { exitCode: number | undefined; output: string; timedOut: boolean };

// Only these variables reach child processes (section 13). Notably NOT: CHANGEPILOT_LLM_API_KEY, GITHUB_TOKEN.
const ENV_ALLOWLIST = ["PATH", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "SystemRoot", "SHELL", "LANG"];

/** Minimal, explicit environment for test/install processes. */
export function buildChildEnv(memoryLimitMb: number): Record<string, string> {
  const env: Record<string, string> = {
    CI: "true", // turns off watch mode / interactive prompts in most tools
    NODE_OPTIONS: `--max-old-space-size=${memoryLimitMb}`, // heap cap: a safety net against accidents, not a sandbox
  };
  for (const key of ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/**
 * Quote one argument for the shell execa uses: POSIX sh on Linux/macOS, cmd.exe on Windows.
 *  - POSIX: wrap in single quotes; a ' inside becomes '\'' (close quote, escaped quote, reopen).
 *  - cmd.exe: wrap in double quotes; a " inside is doubled. (cmd has no single-quote quoting at all.)
 */
export const shellQuote = (arg: string): string =>
  IS_WINDOWS ? `"${arg.replace(/"/g, '""')}"` : `'${arg.replace(/'/g, `'\\''`)}'`;

// Process-group ids of commands that are running right now (see killAllChildren).
const live = new Set<number>();

/**
 * Kill the shell AND everything it started (test workers, servers...).
 *  - Linux/macOS: the command runs in its own process group, and a negative pid means "the whole group".
 *  - Windows: no process groups; `taskkill /T` walks the process tree from the shell down. Synchronous on purpose:
 *    this also runs inside the Ctrl+C handler, which must finish killing before it removes the worktrees
 *    (Windows refuses to delete files a running process still has open).
 */
function killGroup(pid: number): void {
  if (IS_WINDOWS) {
    // Exit status is ignored: "process not found" just means it already exited, which is the goal.
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL"); // a negative pid means "the group led by pid"
  } catch {
    /* already gone */
  }
}

/** Kill every command still running. Called on Ctrl+C so no orphans keep running (and holding ports). */
export function killAllChildren(): void {
  for (const pid of live) killGroup(pid);
  live.clear();
}

/**
 * Run a command line through the shell. Never throws on a non-zero exit (failing tests exit non-zero
 * and that is normal); the caller inspects exitCode / timedOut. stdout and stderr are merged in `output`.
 *
 * The command runs in its OWN process group (`detached`). execa's built-in timeout would only kill the
 * shell and leave its children running, so the timeout is done here by killing the whole group.
 */
export async function runShell(
  command: string,
  opts: { cwd: string; timeoutMs: number; memoryLimitMb: number },
): Promise<ShellResult> {
  const sub = execa(command, {
    shell: true,
    cwd: opts.cwd,
    env: buildChildEnv(opts.memoryLimitMb),
    extendEnv: false, // do not inherit the parent's environment
    reject: false,
    stdin: "ignore", // a child waiting for input would hang forever
    all: true,
    maxBuffer: 64 * 1024 * 1024,
    // Own process group, so it can be killed as a unit (POSIX). On Windows `detached` would instead open a NEW
    // console window for every test run, and taskkill /T does not need it, so it is off there.
    detached: !IS_WINDOWS,
    windowsHide: true,
  });
  const pid = sub.pid;
  if (pid !== undefined) {
    live.add(pid);
    // The moment the shell itself exits, kill anything it left running in the background. Otherwise such a
    // process keeps the output pipe open and `await sub` would block until the timeout, though the command is done.
    // nodeChildProcess = execa's documented escape hatch to the native process
    sub.nodeChildProcess.once("exit", () => killGroup(pid)); 
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (pid !== undefined) killGroup(pid);
  }, opts.timeoutMs);

  try {
    const result = await sub;
    return { exitCode: result.exitCode, output: String(result.all ?? ""), timedOut };
  } finally {
    clearTimeout(timer);
    if (pid !== undefined) {
      live.delete(pid);
      // also removes anything the command left running in the background
      killGroup(pid); 
    }
  }
}