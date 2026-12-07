// P2.5 + P2.6: the agent's read-only tools and their registry, run against a throwaway git repo built in
// beforeAll (with a planted key, .env files, an oversized file and symlinks pointing outside the repo).
// Checks: every unsafe path is refused, symlinks are not followed, and every result is redacted, truncated
// with a marker and stored as evidence before the model sees it.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createToolRegistry } from "../src/agent/tools/index.js";
import { MAX_FILE_BYTES } from "../src/agent/tools/readFile.js";
import type { ToolContext } from "../src/agent/tools/types.js";
import { createEvidenceStore } from "../src/evidence/store.js";
import { TRUNCATION_MARKER } from "../src/utils/text.js";

// Assembled at runtime so no secret-shaped literal sits in the source.
const FAKE_KEY = ["sk", "ant", "api03", "Zx9".repeat(12)].join("-");

let repoDir: string;
let ctx: ToolContext;

const git = (...args: string[]) =>
  execa("git", ["-c", "core.autocrlf=false", "-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], { cwd: repoDir });

/** Add a symlink to the index without touching the filesystem (works on Windows without symlink rights). */
async function addSymlink(path: string, target: string): Promise<void> {
  const { stdout: oid } = await execa("git", ["hash-object", "-w", "--stdin"], { cwd: repoDir, input: target });
  await git("update-index", "--add", "--cacheinfo", `120000,${oid.trim()},${path}`);
}

beforeAll(async () => {
  repoDir = await mkdtemp(join(tmpdir(), "cp-tools-"));
  await git("init", "--quiet");
  await mkdir(join(repoDir, "src"), { recursive: true });
  await writeFile(join(repoDir, "src/math.ts"), "export const add = (a: number, b: number) => a - b;\n");
  await writeFile(join(repoDir, "src/config.ts"), `export const key = "${FAKE_KEY}";\n`);
  await writeFile(join(repoDir, ".env"), "DATABASE_PASSWORD=hunter2hunter2\n");
  await writeFile(join(repoDir, ".env.local"), "X=1\n");
  await writeFile(join(repoDir, "big.txt"), "x".repeat(MAX_FILE_BYTES + 1));
  await git("add", "-A");
  await addSymlink("escape", "/etc/passwd");
  await addSymlink("src/up", "../../..");
  await git("commit", "--quiet", "-m", "fixture");
  const { stdout: sha } = await git("rev-parse", "HEAD");
  ctx = { repoDir, baselineSha: sha.trim(), prSha: sha.trim(), diffText: "", targets: [] };
}, 30_000);

afterAll(async () => {
  await rm(repoDir, { recursive: true, force: true });
});

const run = async (name: string, input: unknown, maxChars = 20_000) => {
  const store = createEvidenceStore();
  const outcome = await createToolRegistry(ctx, store, maxChars).execute(name, input);
  return { ...outcome, entry: store.get(outcome.evidenceId)! };
};

describe("readFile path guard (P2.6)", () => {
  it("reads an ordinary file", async () => {
    const r = await run("readFile", { path: "src/math.ts" });
    expect(r.isError).toBe(false);
    expect(r.entry.raw).toContain("a - b");
  });

  it.each([
    ["path traversal", "../outside.txt"],
    ["nested traversal", "src/../../outside.txt"],
    ["an absolute POSIX path", "/etc/passwd"],
    ["an absolute Windows path", "C:/Windows/win.ini"],
    ["a backslash path", "src\\math.ts"],
    ["git pathspec magic", ":(top)src/math.ts"],
    [".git/", ".git/config"],
    [".env", ".env"],
    [".env.local", ".env.local"],
    ["a nested .env", "config/.env.production"],
  ])("rejects %s", async (_name, path) => {
    const r = await run("readFile", { path });
    expect(r.isError).toBe(true);
    expect(r.entry.raw).toMatch(/^Error: /);
  });

  it("does not follow a symlink to outside the repo", async () => {
    for (const path of ["escape", "src/up"]) {
      const r = await run("readFile", { path });
      expect(r.isError).toBe(true);
      expect(r.entry.raw).toContain("symbolic link");
      expect(r.entry.raw).not.toContain("root:");
    }
  });

  it("rejects an oversized file without reading it", async () => {
    const r = await run("readFile", { path: "big.txt" });
    expect(r.isError).toBe(true);
    expect(r.entry.raw).toContain("limit");
  });

  it("reports a missing file as an error", async () => {
    expect((await run("readFile", { path: "src/nope.ts" })).isError).toBe(true);
  });
});

describe("searchCode guard (P2.6)", () => {
  it("finds code", async () => {
    const r = await run("searchCode", { query: "a - b" });
    expect(r.entry.raw).toContain("src/math.ts:1:");
  });

  it("never searches .env files, even without a path", async () => {
    const r = await run("searchCode", { query: "hunter2" });
    expect(r.entry.raw).toContain("No matches");
  });

  it("rejects the same paths as readFile", async () => {
    for (const path of ["../x", ".git", ".env", "/etc"]) expect((await run("searchCode", { query: "x", path })).isError).toBe(true);
  });
});

describe("tool registry (P2.5): redact -> truncate -> store", () => {
  it("stores every result as evidence, and returns it fenced with its id", async () => {
    const r = await run("readFile", { path: "src/math.ts" });
    expect(r.evidenceId).toBe("ev_001");
    expect(r.text).toContain('<evidence id="ev_001"');
    expect(r.entry.source).toContain("readFile");
  });

  it("redacts secrets in file content before storing and before the model sees it", async () => {
    const r = await run("readFile", { path: "src/config.ts" });
    expect(r.entry.raw).not.toContain(FAKE_KEY);
    expect(r.text).not.toContain(FAKE_KEY);
    expect(r.entry.raw).toContain("[REDACTED:");
  });

  it("truncates with a visible marker; stored text equals what the model is shown", async () => {
    const r = await run("readFile", { path: "src/math.ts" }, 10);
    expect(r.entry.raw).toContain(TRUNCATION_MARKER);
    expect(r.entry.truncated).toBe(true);
    expect(r.text).toContain(r.entry.raw);
  });

  it("stores errors too: unknown tools and invalid input come back as readable errors", async () => {
    const unknown = await run("shell", { cmd: "rm -rf /" });
    expect(unknown.isError).toBe(true);
    expect(unknown.entry.raw).toContain("Unknown tool");

    const invalid = await run("readFile", { nope: 1 });
    expect(invalid.isError).toBe(true);
    expect(invalid.entry.raw).toContain("Invalid input for readFile");
  });
});
