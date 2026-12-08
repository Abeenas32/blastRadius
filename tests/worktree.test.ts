// P5.3: Ctrl+C mid-run leaves no worktree. A real SIGINT cannot be delivered to a process on Windows, so the
// handler (handleSignal) is called directly, on a real git repository with a real worktree.
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { simpleGit } from "simple-git";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addWorktree, handleSignal, openWorktrees, withWorktrees } from "../src/workspace/worktree.js";

let repo: string;
let sha: string;

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "cp-wt-repo-"));
  const git = simpleGit({ baseDir: repo });
  await git.init();
  await git.addConfig("user.email", "test@example.invalid");
  await git.addConfig("user.name", "test");
  await writeFile(join(repo, "a.txt"), "hello\n");
  await git.add(".");
  await git.commit("init");
  sha = (await git.revparse(["HEAD"])).trim();
  vi.spyOn(console, "error").mockImplementation(() => undefined); // the handler logs a warning
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(repo, { recursive: true, force: true });
});

const exists = (p: string) => access(p).then(() => true, () => false);

describe("Ctrl+C cleanup (P5.3)", () => {
  it("SIGINT removes every open worktree, then exits 130", async () => {
    const path = await addWorktree(repo, sha, "base");
    expect(await exists(path)).toBe(true);
    const exit = vi.fn();
    await handleSignal("SIGINT", exit);
    expect(await exists(path)).toBe(false);
    expect(openWorktrees()).not.toContain(path);
    expect(exit).toHaveBeenCalledWith(130);
  });

  it("SIGTERM exits 143", async () => {
    await addWorktree(repo, sha, "pr");
    const exit = vi.fn();
    await handleSignal("SIGTERM", exit);
    expect(exit).toHaveBeenCalledWith(143);
  });

  it("a signal in the middle of withWorktrees leaves nothing behind", async () => {
    const exit = vi.fn();
    let seen: { baseline: string; pr: string } | undefined;
    await withWorktrees(repo, { baseline: sha, pr: sha }, async (paths) => {
      seen = paths;
      await handleSignal("SIGINT", exit); // Ctrl+C while "tests are running"
    });
    expect(exit).toHaveBeenCalledWith(130);
    expect(await exists(seen!.baseline)).toBe(false); // non-null: set inside the callback above
    expect(await exists(seen!.pr)).toBe(false);
  });

  it("a throw inside withWorktrees also removes both (finally)", async () => {
    let seen: { baseline: string; pr: string } | undefined;
    await expect(
      withWorktrees(repo, { baseline: sha, pr: sha }, async (paths) => {
        seen = paths;
        throw new Error("tests crashed");
      }),
    ).rejects.toThrow("tests crashed");
    expect(await exists(seen!.baseline)).toBe(false); // non-null: set inside the callback above
    expect(await exists(seen!.pr)).toBe(false);
  });
});
