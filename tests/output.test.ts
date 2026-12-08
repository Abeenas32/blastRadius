// P5.1 + P5.2: a planted fake secret never appears in ANY output (JSON, Markdown, CLI, cache, logs), and all three
// report formats are produced from the same result.
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildEvidenceEntry } from "../src/evidence/store.js";
import type { AnalyzeResult } from "../src/orchestrator/types.js";
import { buildView, renderCli, renderJson, renderMarkdown } from "../src/report/render.js";
import { writeReports } from "../src/report/write.js";
import { redact } from "../src/security/redact.js";
import { createLlmCache } from "../src/utils/llmCache.js";
import { log } from "../src/utils/logger.js";

// Built at runtime so no secret-shaped literal sits in the source (secret scanners, push protection).
const SECRET = "nvapi-" + "Fake0Key1For2Tests3Only4".repeat(2);
const NEW_FORMATS = {
  npm: "npm_" + "a1B2c3D4e5F6".repeat(3),
  gitlab: "glpat-" + "x1Y2z3W4v5U6t7S8r9Q0",
  huggingface: "hf_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456",
  sendgrid: "SG." + "abcdefghijKLMNOPQRST" + "." + "uvwxyz0123456789ABCD",
  twilio: "SK" + "0123456789abcdef".repeat(2),
  azure: "AccountKey=" + "Q".repeat(44) + "==",
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cp-out-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

/** A result with the secret planted in every free-text field a PR or a model could fill. */
function resultWithSecret(): AnalyzeResult {
  const report = {
    rootCause: { file: "src/config.ts" },
    summary: `The PR hard-codes ${SECRET} in config.`,
    claims: [{ statement: `It reads apiKey = "${SECRET}"`, evidence: [{ evidenceId: "ev_002", quote: "export const KEY" }] }],
    unverified: [`maybe ${SECRET} leaks`],
  };
  return {
    prNumber: 7,
    baseSha: "a".repeat(40),
    mergeBase: "b".repeat(40),
    headSha: "c".repeat(40),
    classification: "REGRESSION",
    reason: "1 test classified REGRESSION",
    counts: {} as AnalyzeResult["counts"],
    tests: [{ id: `tests/a.test.ts :: uses ${SECRET} | weird\nname`, classification: "REGRESSION" }],
    testsOmitted: 0,
    investigations: [
      {
        signature: `Error: bad key ${SECRET}`,
        testIds: ["tests/a.test.ts :: x"],
        result: { status: "verified", report, attempts: 1, verdicts: [] },
        // buildEvidenceEntry redacts, but a hand-built result could still carry raw text: the renderer must not rely on it.
        evidence: [{ ...buildEvidenceEntry({ id: "ev_002", kind: "tool", source: "getDiff", raw: "x" }), raw: `export const KEY = "${SECRET}"` }],
      },
    ],
    unanalyzed: [],
    investigationSkipped: undefined,
  };
}

describe("P5.1: extended redaction set", () => {
  it.each(Object.entries(NEW_FORMATS))("removes a planted %s secret", (_kind, secret) => {
    const out = redact(`value: ${secret} end`);
    expect(out).not.toContain(secret.replace("AccountKey=", ""));
    expect(out).toMatch(/\[REDACTED:[a-z-]+\]/);
  });

  it("removes our own provider's key format", () => {
    expect(redact(`key ${SECRET}`)).toBe("key [REDACTED:nvidia-key]");
  });

  it("leaves ordinary identifiers that merely start like a token alone", () => {
    expect(redact("const hf_value = 1; const SKIP = true; const npm_config = {};")).toBe("const hf_value = 1; const SKIP = true; const npm_config = {};");
  });
});

describe("P5.1: the planted secret is absent from every output", () => {
  it("JSON, Markdown and CLI renderings", () => {
    const r = resultWithSecret();
    for (const text of [renderJson(r), renderMarkdown(r), renderCli(r)]) {
      expect(text).not.toContain(SECRET);
      expect(text).toContain("[REDACTED:nvidia-key]");
    }
  });

  it("report files on disk", async () => {
    const written = await writeReports(resultWithSecret(), dir);
    for (const file of [written.json, written.markdown]) expect(await readFile(file, "utf8")).not.toContain(SECRET);
    // no temp files are left behind by the atomic write
    expect((await readdir(written.dir)).sort()).toEqual(["report.json", "report.md"]);
  });

  it("the LLM cache (on disk, and the value returned on a miss and on a hit)", async () => {
    const cache = createLlmCache(join(dir, "cache"));
    const miss = await cache.getOrCompute({ prompt: "p" }, async () => ({ text: `the key is ${SECRET}` }));
    const hit = await cache.getOrCompute({ prompt: "p" }, async () => ({ text: "never called" }));
    expect(JSON.stringify(miss.value)).not.toContain(SECRET);
    expect(hit.value).toEqual(miss.value); // same redacted value either way
    const files = await readdir(join(dir, "cache"), { recursive: true });
    for (const f of files.filter((x) => x.endsWith(".json"))) expect(await readFile(join(dir, "cache", f), "utf8")).not.toContain(SECRET);
  });

  it("log lines, message and meta", () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((s: unknown) => void lines.push(String(s)));
    log.warn(`provider said ${SECRET}`, { body: { password: `"${SECRET}"` }, key: SECRET });
    expect(lines.join("\n")).not.toContain(SECRET);
  });
});

describe("P5.2: rendering", () => {
  it("produces all three formats from one view", () => {
    const r = resultWithSecret();
    expect(JSON.parse(renderJson(r)).prNumber).toBe(7);
    expect(renderMarkdown(r)).toMatch(/^# ChangePilot report: PR #7/);
    expect(renderCli(r)).toMatch(/PR #7/);
    expect(buildView(r).groups[0]!.kind).toBe("verified");
  });

  it("a Markdown table row survives a test name with | and a newline", () => {
    const row = renderMarkdown(resultWithSecret()).split("\n").find((l) => l.startsWith("| `REGRESSION`"))!;
    expect(row).toContain("\\| weird name");
  });

  it("INSUFFICIENT_EVIDENCE shows the reasons and NO root cause", () => {
    const r = resultWithSecret();
    const inv = r.investigations[0]!;
    if (inv.result.status !== "verified") throw new Error("fixture");
    r.investigations = [{ ...inv, result: { status: "insufficient_evidence", attempts: 3, problems: ["claim 1: the quote is not found in ev_002"], lastReport: inv.result.report, verdicts: [] } }];
    for (const text of [renderMarkdown(r), renderCli(r)]) {
      expect(text).toContain("INSUFFICIENT_EVIDENCE");
      expect(text).not.toContain("src/config.ts");
    }
  });
});
