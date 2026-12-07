import { simpleGit } from "simple-git";
import { access, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ingestionError } from "../utils/error.js";
import { execa } from "execa";

const git = (dir: string) => simpleGit({ baseDir: dir });

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

export const resolveRepoUrl = (repo: string): string =>
  /^[\w.-]+\/[\w.-]+$/.test(repo) ? `https://github.com/${repo}.git` : repo;

export async function ensureClone(
  repo: string,
  destDir: string,
): Promise<void> {
  if (await exists(join(destDir, ".git"))) return;
  await mkdir(destDir, { recursive: true });
  try {
    await simpleGit().clone(resolveRepoUrl(repo), destDir);
  } catch (err) {
    throw ingestionError(`Could not clone ${repo}: ${(err as Error).message}`, {
      cause: err,
    });
  }
}

/** Make sure `sha` exists locally; if not, fetch it from origin by SHA. */
export async function ensureCommit(repoDir: string, sha: string): Promise<void> {
    try {
      await git(repoDir).raw(["cat-file", "-e", `${sha}^{commit}`]); // exits non-zero when missing
    } catch {
      try {
        await git(repoDir).raw(["fetch", "--quiet", "origin", sha]);
      } catch (err) {
        throw ingestionError(`Commit ${sha} not found locally or on origin`, { cause: err });
      }
    }
  }
  
  /** Fetch refs/pull/N/head (works for fork PRs too) into a private ref and return its SHA. */
  export async function fetchPrHead(repoDir: string, prNumber: number): Promise<string> {
    const ref = `refs/changepilot/pr-${prNumber}`;
    await git(repoDir).raw(["fetch", "--quiet", "origin", `+refs/pull/${prNumber}/head:${ref}`]);
    return (await git(repoDir).revparse([ref])).trim();
  }
  
  /** Fetch the base branch tip from origin and return its SHA. */
  export async function fetchBranchTip(repoDir: string, branch: string): Promise<string> {
    const ref = `refs/remotes/origin/${branch}`;
    await git(repoDir).raw(["fetch", "--quiet", "origin", `+refs/heads/${branch}:${ref}`]);
    return (await git(repoDir).revparse([ref])).trim();
  }
  
  /** The commit where the PR branched off. This, not the base tip, is the baseline (section 3). */
  export async function mergeBase(repoDir: string, a: string, b: string): Promise<string> {
    try {
      return (await git(repoDir).raw(["merge-base", a, b])).trim();
    } catch (err) {
      throw ingestionError(`No merge-base between ${a} and ${b}`, { cause: err });
    }
  }
  
  /** Unified diff of what the PR changed relative to the baseline commit. */
  export const getDiffText = (repoDir: string, baseline: string, head: string): Promise<string> =>
    // quotepath=false keeps non-ASCII file names readable instead of "\303\251"-escaped
    git(repoDir).raw(["-c", "core.quotepath=false", "diff", "--no-color", "--no-ext-diff", baseline, head]);
  
  /** `git remote get-url origin`, or undefined when there is no origin. */
  export async function getOriginUrl(repoDir: string): Promise<string | undefined> {
    try {
      return (await git(repoDir).raw(["remote", "get-url", "origin"])).trim();
    } catch {
      return undefined;
    }
  }
  const readGit = (repoDir: string, args: string[]) =>
    execa("git", ["-C", repoDir, ...args], {
      reject: false, // inspect the exit code instead of throwing
      stdin: "ignore",
      stripFinalNewline: false, // keep file contents exactly as stored
      maxBuffer: 8 * 1024 * 1024,
    });

    
    // What a path is at one commit. `size` is the blob size in bytes; undefined for folders.
    // "other" covers submodules and anything git stores that is not a plain file, folder or link.
    export type TreeEntry = { kind: "file" | "symlink" | "dir" | "other"; size: number | undefined };

    /**
     * What `path` is at commit `sha`, WITHOUT reading it: `git ls-tree -l` gives the mode and the blob size.
     * Used to refuse symlinks (never followed: a PR can commit a link to "/") and oversized files before reading.
     */
    export async function treeEntry(repoDir: string, sha: string, path: string): Promise<TreeEntry | undefined> {
      const r = await readGit(repoDir, ["ls-tree", "-l", "--full-tree", sha, "--", path.replace(/\/+$/, "")]);
      if (r.exitCode !== 0) throw ingestionError(`git ls-tree failed: ${String(r.stderr).slice(0, 200)}`);
      const line = r.stdout.split("\n").find(Boolean);
      if (line === undefined) return undefined; // empty output = the path does not exist at this commit
      // Line format: "<mode> <type> <object id> <size>\t<path>". Mode 120000 = symlink, 040000 = folder, 100xxx = file.
      const [mode, , , size] = line.split("\t")[0]!.split(/\s+/);
      const kind = mode === "120000" ? "symlink" : mode === "040000" ? "dir" : mode?.startsWith("100") ? "file" : "other";
      return { kind, size: size === "-" || size === undefined ? undefined : Number(size) };
    }

    export async function showFile(repoDir: string, sha: string, path: string): Promise<string | undefined> {
      const r = await readGit(repoDir, ["show", `${sha}:${path}`]);
      if (r.isMaxBuffer) throw ingestionError(`"${path}" is too large to read (over 8 MB)`);
      return r.exitCode === 0 ? r.stdout : undefined;
    }
    
    /**
     * Case-insensitive plain-text search at commit `sha` (`git grep -F`: no regex, so no pathological patterns).
     * Returns "path:line:text" lines, at most `maxLines`, and how many more matched.
     */
    export async function grepCode(
      repoDir: string,
      sha: string,
      query: string,
      pathspec: string | undefined,
      maxLines: number,
    ): Promise<{ lines: string[]; omitted: number }> {
      // git grep on a commit searches stored blobs: symlinks are never followed (a link's blob is just its target text).
      // Secret files are excluded even when no pathspec is given.
      const args = ["grep", "-n", "-I", "-F", "-i", "-e", query, sha, "--", pathspec ?? ".", ":(exclude,glob)**/.env*"];
      const r = await readGit(repoDir, args);
      if (r.isMaxBuffer) throw ingestionError("too many matches: use a more specific query or a path");
      if (r.exitCode === 1) return { lines: [], omitted: 0 }; // git grep: exit 1 means "no match"
      if (r.exitCode !== 0) throw ingestionError(`git grep failed: ${String(r.stderr).slice(0, 200)}`);
      const all = r.stdout.split("\n").filter(Boolean).map((l) => (l.startsWith(`${sha}:`) ? l.slice(sha.length + 1) : l));
      return { lines: all.slice(0, maxLines), omitted: Math.max(0, all.length - maxLines) };
    }