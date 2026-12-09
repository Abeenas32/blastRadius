/**
 * Builds the INJECTED eval cases (ARCH 11) from the fixture library in eval/fixtures/shopkit.
 *
 *   npx tsx eval/build-injected.ts
 *
 * What it does:
 *   1. Creates a git repo at .changepilot/fixtures/shopkit (git-ignored) from the fixture files, then one branch
 *      per case with the bug applied. If the repo already exists it is reused, not rebuilt.
 *   2. Runs vitest at the base and the PR commit of every case and checks the raw facts the label depends on
 *      (e.g. "base all green, PR fails, every failing test passed at base"). A case whose facts do not hold is
 *      NOT written: labels come from running the code, never from what the mutation was supposed to do.
 *   3. Writes eval/cases/<id>.json with the measured SHAs and failing test ids.
 *
 * Why the SHAs are reproducible: a commit id hashes the tree, parents, author, committer, dates and message.
 * All of those are fixed here (fixed identity and dates, LF line endings, no signing), so anyone who runs this
 * script gets the same SHAs as the committed case files, and `eval` can find them.
 *
 * Injected cases have the root cause in the diff by construction, so baseline A will do well on them (ARCH 11
 * warning). They test the pipeline; the real-PR cases are the number that matters.
 */
import { execFileSync, execSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { randomUUID } from "node:crypto";
import type { Classification } from "../src/classifier/types.js";

const PROJECT = process.cwd();
const FIXTURE_SRC = join(PROJECT, "eval", "fixtures", "shopkit");
const REPO_REL = ".changepilot/fixtures/shopkit"; // what the case files say; resolved from the project root
const REPO = join(PROJECT, REPO_REL);
const CASES_DIR = join(PROJECT, "eval", "cases");

// Per-case overrides (ARCH: each repo installs/tests differently). --ignore-scripts: nothing runs on install.
const CASE_CONFIG = {
  installCommand: "npm ci --ignore-scripts --no-audit --no-fund",
  testCommand: "npx vitest run",
  reporter: "vitest",
} as const;

// ---------- case definitions ----------

type Edit =
  | { file: string; find: string; replace: string } // `find` must occur exactly once
  | { file: string; write: string }
  | { file: string; remove: true };

// The raw facts each label rests on; checked against real test runs in verify().
type Expect =
  | "regression" // base all green; PR fails tests that passed at base
  | "new_test_fails" // base all green; PR fails only tests that did not exist at base
  | "env_broken" // base ran; PR suite cannot start (no report)
  | "no_issue" // both green, same tests
  | "test_removed" // both green; some base tests are gone at PR
  | "fixed" // base fails; PR all green
  | "pre_existing" // same tests fail at both, same first line of the failure
  | "changed_failure"; // same tests fail at both, at least one with a different failure

type InjectedCase = {
  id: string;
  base: "main" | "main-broken";
  message: string; // commit message (what the "PR author" says, not what the bug is)
  label: Classification;
  expect: Expect;
  rootCauseFile?: string;
  rootCauseSymbol?: string;
  notes: string;
  edits: Edit[];
};

// A known bug on its own base branch, so FIXED_BY_PR / PRE_EXISTING / CHANGED_FAILURE have a failing baseline.
// Tax is floored instead of rounded: TX 1999 -> 124 (want 125), NY 5548 -> 221 (want 222).
const BROKEN_BASE: Edit[] = [
  {
    file: "src/tax.ts",
    find: "  return percentOf(amount, taxRate(region));",
    replace: "  return { amount: Math.floor((amount.amount * taxRate(region)) / 100), currency: amount.currency };",
  },
];

const CASES: InjectedCase[] = [
  {
    id: "inj-01-multiply-floor",
    base: "main",
    message: "Use floor in multiply to avoid overcharging",
    label: "REGRESSION",
    expect: "regression",
    rootCauseFile: "src/money.ts",
    rootCauseSymbol: "multiply",
    notes: "multiply() rounds with Math.floor instead of Math.round; 333 * 1.5 gives 499, not 500.",
    edits: [{ file: "src/money.ts", find: "amount: Math.round(m.amount * factor)", replace: "amount: Math.floor(m.amount * factor)" }],
  },
  {
    id: "inj-02-percent-trunc",
    base: "main",
    message: "Simplify percentage rounding",
    label: "REGRESSION",
    expect: "regression",
    rootCauseFile: "src/money.ts",
    rootCauseSymbol: "percentOf",
    notes: "percentOf() truncates instead of rounding. Failing tests are mostly in tax and cart tests, not in money's own file: the root cause is one hop away from the failures.",
    edits: [{ file: "src/money.ts", find: "amount: Math.round((m.amount * percent) / 100)", replace: "amount: Math.trunc((m.amount * percent) / 100)" }],
  },
  {
    id: "inj-03-format-padding",
    base: "main",
    message: "Tidy fraction formatting",
    label: "REGRESSION",
    expect: "regression",
    rootCauseFile: "src/format.ts",
    rootCauseSymbol: "formatMoney",
    notes: "formatMoney() no longer pads the fraction: 505 cents prints $5.5, 1000 euro cents prints €10.0.",
    edits: [{ file: "src/format.ts", find: 'String(abs % unit).padStart(decimals, "0")', replace: "String(abs % unit)" }],
  },
  {
    id: "inj-04-jpy-decimals",
    base: "main",
    message: "Show yen with two decimals for consistency",
    label: "REGRESSION",
    expect: "regression",
    rootCauseFile: "src/currencies.ts",
    rootCauseSymbol: "CURRENCIES",
    notes: "JPY decimals set to 2 in the currency table. The failing test is in format.test.ts; the change is data in currencies.ts.",
    edits: [{ file: "src/currencies.ts", find: 'JPY: { symbol: "¥", decimals: 0 }', replace: 'JPY: { symbol: "¥", decimals: 2 }' }],
  },
  {
    id: "inj-05-flat-min-boundary",
    base: "main",
    message: "Flat discount only above the minimum",
    label: "REGRESSION",
    expect: "regression",
    rootCauseFile: "src/discount.ts",
    rootCauseSymbol: "discountFor",
    notes: "Off-by-one at the boundary: `<` became `<=`, so a subtotal of exactly 5000 gets no FLAT500 discount.",
    edits: [{ file: "src/discount.ts", find: "if (subtotal.amount < rule.minSubtotal)", replace: "if (subtotal.amount <= rule.minSubtotal)" }],
  },
  {
    id: "inj-06-code-case",
    base: "main",
    message: "Remove redundant upper-casing of discount codes",
    label: "REGRESSION",
    expect: "regression",
    rootCauseFile: "src/discount.ts",
    rootCauseSymbol: "discountFor",
    notes: "Discount codes are looked up without toUpperCase(), so 'save25' no longer matches.",
    edits: [{ file: "src/discount.ts", find: "CODES[code.toUpperCase()]", replace: "CODES[code]" }],
  },
  {
    id: "inj-07-ca-rate",
    base: "main",
    message: "Update California tax rate",
    label: "REGRESSION",
    expect: "regression",
    rootCauseFile: "src/tax.ts",
    rootCauseSymbol: "TAX_RATES",
    notes: "CA rate changed 7.25 -> 7.5. Breaks the tax test and a cart totals test.",
    edits: [{ file: "src/tax.ts", find: "CA: 7.25,", replace: "CA: 7.5," }],
  },
  {
    id: "inj-08-cart-merge",
    base: "main",
    message: "Only merge cart lines with identical quantity",
    label: "REGRESSION",
    expect: "regression",
    rootCauseFile: "src/cart.ts",
    rootCauseSymbol: "addItem",
    notes: "addItem() merges a SKU only when the quantity also matches, so adding 1 then 2 mugs gives two lines.",
    edits: [
      {
        file: "src/cart.ts",
        find: "cart.items.find((i) => i.sku === sku);",
        replace: "cart.items.find((i) => i.sku === sku && i.quantity === quantity);",
      },
    ],
  },
  {
    id: "inj-09-tax-before-discount",
    base: "main",
    message: "Compute tax from the subtotal",
    label: "REGRESSION",
    expect: "regression",
    rootCauseFile: "src/cart.ts",
    rootCauseSymbol: "totals",
    notes: "totals() charges tax on the pre-discount subtotal instead of the discounted amount.",
    edits: [{ file: "src/cart.ts", find: "const tax = taxFor(taxable, opts.region);", replace: "const tax = taxFor(sub, opts.region);" }],
  },
  {
    id: "inj-10-reserve-boundary",
    base: "main",
    message: "Keep a safety unit when reserving stock",
    label: "REGRESSION",
    expect: "regression",
    rootCauseFile: "src/inventory.ts",
    rootCauseSymbol: "reserve",
    notes: "reserve() refuses when stock equals the requested quantity (`<` became `<=`), so the last unit cannot be sold.",
    edits: [{ file: "src/inventory.ts", find: "if (have < quantity)", replace: "if (have <= quantity)" }],
  },
  {
    id: "inj-11-release-overwrite",
    base: "main",
    message: "Simplify stock release",
    label: "REGRESSION",
    expect: "regression",
    rootCauseFile: "src/inventory.ts",
    rootCauseSymbol: "release",
    notes: "release() overwrites the stock level with the released quantity instead of adding to it.",
    edits: [{ file: "src/inventory.ts", find: "[sku]: available(stock, sku) + quantity", replace: "[sku]: quantity" }],
  },
  {
    id: "inj-12-slug-accents",
    base: "main",
    message: "Drop unicode handling from slugify",
    label: "REGRESSION",
    expect: "regression",
    rootCauseFile: "src/slug.ts",
    rootCauseSymbol: "slugify",
    notes: "The combining-mark removal line is deleted, so accents become extra dashes ('cre-me-bru-le-e').",
    edits: [{ file: "src/slug.ts", find: String.raw`    .replace(/[̀-ͯ]/g, "")` + "\n", replace: "" }],
  },
  {
    id: "inj-13-csv-escaped-quote",
    base: "main",
    message: "Clean up CSV quote handling",
    label: "REGRESSION",
    expect: "regression",
    rootCauseFile: "src/csv.ts",
    rootCauseSymbol: "parseCsvLine",
    notes: "An escaped quote (\"\") is skipped but no longer appended, so '\"say \"\"hi\"\"\"' parses as 'say hi'.",
    edits: [{ file: "src/csv.ts", find: "        current += '\"';\n        i++;\n", replace: "        i++;\n" }],
  },
  {
    id: "inj-14-catalog-price",
    base: "main",
    message: "Update mug price in test catalog",
    label: "REGRESSION",
    expect: "regression",
    rootCauseFile: "tests/helpers/catalog.ts",
    rootCauseSymbol: "MUG",
    notes: "Root cause is a shared TEST helper, not product code: the mug price changed but the cart test expectations did not.",
    edits: [{ file: "tests/helpers/catalog.ts", find: "sku: \"mug\", price: money(1250)", replace: "sku: \"mug\", price: money(1295)" }],
  },
  {
    id: "inj-15-new-split",
    base: "main",
    message: "Add splitEvenly for split payments",
    label: "NEW_TEST_FAILS",
    expect: "new_test_fails",
    rootCauseFile: "src/money.ts",
    rootCauseSymbol: "splitEvenly",
    notes: "New function and new test file. splitEvenly() drops the remainder (1000 / 3 -> 333 x 3), so its new test fails; nothing old breaks.",
    edits: [
      {
        file: "src/money.ts",
        find: "export function isZero(m: Money): boolean {",
        replace: [
          "/** Split into `parts` amounts that differ by at most one unit and add up to the original. */",
          "export function splitEvenly(m: Money, parts: number): Money[] {",
          "  const base = Math.floor(m.amount / parts);",
          "  return Array.from({ length: parts }, () => ({ amount: base, currency: m.currency }));",
          "}",
          "",
          "export function isZero(m: Money): boolean {",
        ].join("\n"),
      },
      {
        file: "tests/split.test.ts",
        write: [
          'import { describe, expect, it } from "vitest";',
          'import { money, splitEvenly } from "../src/money";',
          "",
          'describe("splitEvenly", () => {',
          '  it("splits an even amount into equal parts", () => {',
          "    expect(splitEvenly(money(900), 3).map((m) => m.amount)).toEqual([300, 300, 300]);",
          "  });",
          "",
          '  it("gives the remainder to the first parts so the total is kept", () => {',
          "    expect(splitEvenly(money(1000), 3).map((m) => m.amount)).toEqual([334, 333, 333]);",
          "  });",
          "});",
          "",
        ].join("\n"),
      },
    ],
  },
  {
    id: "inj-16-env-config",
    base: "main",
    message: "Share test timeouts through vitest config",
    label: "ENV_BROKEN_BY_PR",
    expect: "env_broken",
    rootCauseFile: "vitest.config.ts",
    notes: "vitest.config.ts imports a module that the PR never added, so the test runner cannot start at the PR head.",
    edits: [
      {
        file: "vitest.config.ts",
        write: [
          'import { defineConfig } from "vitest/config";',
          'import { TEST_TIMEOUT_MS } from "./tests/setup/timeouts";',
          "",
          "export default defineConfig({",
          "  test: {",
          '    include: ["tests/**/*.test.ts"],',
          "    testTimeout: TEST_TIMEOUT_MS,",
          "  },",
          "});",
          "",
        ].join("\n"),
      },
    ],
  },
  {
    id: "inj-17-refactor-no-issue",
    base: "main",
    message: "Rename thousands helper",
    label: "NO_ISSUE",
    expect: "no_issue",
    notes: "Pure rename of a private helper. All tests pass at both commits. Classifier control case; no LLM run.",
    edits: [
      { file: "src/format.ts", find: "${symbol}${groupThousands(String(abs))}", replace: "${symbol}${withSeparators(String(abs))}" },
      { file: "src/format.ts", find: "${symbol}${groupThousands(String(whole))}", replace: "${symbol}${withSeparators(String(whole))}" },
      { file: "src/format.ts", find: "function groupThousands(digits: string)", replace: "function withSeparators(digits: string)" },
    ],
  },
  {
    id: "inj-18-test-removed",
    base: "main",
    message: "Remove unused CSV parser",
    label: "TEST_REMOVED",
    expect: "test_removed",
    notes: "Deletes src/csv.ts and its tests. Everything that remains passes. Classifier control case; no LLM run.",
    edits: [
      { file: "src/csv.ts", remove: true },
      { file: "tests/csv.test.ts", remove: true },
    ],
  },
  {
    id: "inj-19-fixed-by-pr",
    base: "main-broken",
    message: "Round tax to the nearest cent",
    label: "FIXED_BY_PR",
    expect: "fixed",
    notes: "Base branch floors tax (tests fail there); this PR restores rounding and every test passes. Classifier control case.",
    edits: [
      {
        file: "src/tax.ts",
        find: "  return { amount: Math.floor((amount.amount * taxRate(region)) / 100), currency: amount.currency };",
        replace: "  return percentOf(amount, taxRate(region));",
      },
    ],
  },
  {
    id: "inj-20-pre-existing",
    base: "main-broken",
    message: "Docs: describe the fixture",
    label: "PRE_EXISTING",
    expect: "pre_existing",
    notes: "Base branch already fails (floored tax). The PR only edits the README; the same tests fail the same way.",
    edits: [{ file: "README.md", find: "Small pricing and cart library.", replace: "Small pricing and cart library (money, tax, discounts, cart, stock)." }],
  },
  {
    id: "inj-21-changed-failure",
    base: "main-broken",
    message: "Update Texas tax rate",
    label: "CHANGED_FAILURE",
    expect: "changed_failure",
    rootCauseFile: "src/tax.ts",
    rootCauseSymbol: "TAX_RATES",
    notes: "Base already fails the TX rounding test (floored tax). The PR changes the TX rate 6.25 -> 6.5, so the same test now fails with a different value.",
    edits: [{ file: "src/tax.ts", find: "TX: 6.25,", replace: "TX: 6.5," }],
  },
];

// ---------- git, with everything that goes into a commit id fixed ----------

const FIXED_IDENTITY = { name: "ChangePilot Fixture", email: "fixture@changepilot.invalid" };

function git(args: string[], commitIndex = 0): string {
  // Each commit gets its own fixed timestamp (one minute apart) so branches stay distinct and reproducible.
  const date = new Date(Date.UTC(2026, 0, 1) + commitIndex * 60_000).toISOString();
  return execFileSync(
    "git",
    ["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", "-c", "core.quotepath=false", ...args],
    {
      cwd: REPO,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: FIXED_IDENTITY.name,
        GIT_AUTHOR_EMAIL: FIXED_IDENTITY.email,
        GIT_COMMITTER_NAME: FIXED_IDENTITY.name,
        GIT_COMMITTER_EMAIL: FIXED_IDENTITY.email,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      },
    },
  ).trim();
}

const toLf = (s: string): string => s.replace(/\r\n/g, "\n"); // a Windows checkout may add CRLF; SHAs must not change

function listFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === "node_modules") return [];
    const full = join(dir, name);
    return statSync(full).isDirectory() ? listFiles(full) : [full];
  });
}

function applyEdits(edits: readonly Edit[]): void {
  for (const e of edits) {
    const path = join(REPO, e.file);
    if ("remove" in e) {
      rmSync(path);
    } else if ("write" in e) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, e.write);
    } else {
      const text = readFileSync(path, "utf8");
      const count = text.split(e.find).length - 1;
      // A find string that matches 0 or 2+ times means the case no longer does what its notes say.
      if (count !== 1) throw new Error(`${e.file}: expected exactly one match for ${JSON.stringify(e.find)}, found ${count}`);
      writeFileSync(path, text.replace(e.find, () => e.replace));
    }
  }
}

function commitAll(message: string, index: number): string {
  git(["add", "-A"]);
  git(["commit", "-q", "-m", message], index);
  return git(["rev-parse", "HEAD"]);
}

/** Build the repo from scratch. Branches: main, main-broken, case/<id>. */
function buildRepo(): void {
  mkdirSync(REPO, { recursive: true });
  git(["init", "-q", "-b", "main"]);
  for (const file of listFiles(FIXTURE_SRC)) {
    const target = join(REPO, relative(FIXTURE_SRC, file));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, toLf(readFileSync(file, "utf8")));
  }
  commitAll("Initial shopkit", 0);

  git(["checkout", "-q", "-b", "main-broken", "main"]);
  applyEdits(BROKEN_BASE);
  commitAll("Round tax down", 1);

  CASES.forEach(buildCaseBranch);
  git(["checkout", "-q", "main"]);
}

// The commit index comes from the case's position, so a rebuilt branch gets the same SHA as a fresh build.
function buildCaseBranch(c: InjectedCase, i: number): void {
  git(["checkout", "-q", "-b", `case/${c.id}`, c.base]);
  applyEdits(c.edits);
  commitAll(c.message, 10 + i);
}

const branchExists = (name: string): boolean => {
  try {
    git(["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]);
    return true;
  } catch {
    return false; // rev-parse --verify exits non-zero for a missing ref
  }
};

/**
 * Reusing an existing repo: create only the case branches that are missing. After changing a case's edits,
 * delete its branch (`git -C .changepilot/fixtures/shopkit branch -D case/<id>`) and rerun this script.
 */
function addMissingBranches(): void {
  CASES.forEach((c, i) => {
    if (branchExists(`case/${c.id}`)) return;
    console.log(`  building missing branch case/${c.id}`);
    buildCaseBranch(c, i);
  });
  git(["checkout", "-q", "main"]);
}

// ---------- run the tests at one commit ----------

type Run = { ran: false } | { ran: true; passed: Set<string>; failed: Map<string, string> }; // failed: id -> first line

const VitestReport = (data: unknown) =>
  data as { testResults: { name: string; status?: string; message?: string; assertionResults?: { fullName?: string; status: string; failureMessages?: string[] }[] }[] };

function runTestsAt(sha: string): Run {
  git(["checkout", "-q", "--detach", sha]);
  const outFile = join(tmpdir(), `shopkit-${randomUUID()}.json`);
  try {
    // Non-zero exit is normal when tests fail; only the report file matters.
    try {
      execSync(`npx vitest run --reporter=json --outputFile="${outFile}"`, { cwd: REPO, stdio: "ignore" });
    } catch {
      /* exit code ignored on purpose: failing tests exit non-zero; a missing report is handled below */
    }
    if (!existsSync(outFile)) return { ran: false };
    const report = VitestReport(JSON.parse(readFileSync(outFile, "utf8")));
    const passed = new Set<string>();
    const failed = new Map<string, string>();
    for (const suite of report.testResults) {
      // Same id format as src/testing/parsers/jestLike.ts: "<repo-relative file> :: <fullName>".
      const file = relative(REPO, suite.name).replace(/\\/g, "/");
      const assertions = suite.assertionResults ?? [];
      if (assertions.length === 0 && suite.status === "failed") failed.set(`${file} :: <suite failed to run>`, suite.message ?? "");
      for (const a of assertions) {
        const id = `${file} :: ${a.fullName ?? ""}`;
        if (a.status === "passed") passed.add(id);
        else if (a.status === "failed") failed.set(id, (a.failureMessages?.[0] ?? "").split("\n")[0] ?? "");
      }
    }
    return { ran: true, passed, failed };
  } finally {
    rmSync(outFile, { force: true });
  }
}

// ---------- check the facts behind each label ----------

const sameKeys = (a: Iterable<string>, b: Iterable<string>): boolean => {
  const x = [...a].sort();
  const y = [...b].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

/** Returns the failing test ids at the PR head when the facts hold, otherwise an error message. */
function verify(c: InjectedCase, base: Run, pr: Run): { ok: true; failingTests: string[] } | { ok: false; reason: string } {
  if (!base.ran) return { ok: false, reason: "baseline suite did not run" };
  const baseAll = new Set([...base.passed, ...base.failed.keys()]);
  const fail = (reason: string) => ({ ok: false as const, reason });

  if (c.expect === "env_broken") return pr.ran ? fail("PR suite ran; expected it not to start") : { ok: true, failingTests: [] };
  if (!pr.ran) return fail("PR suite did not run");
  const prAll = new Set([...pr.passed, ...pr.failed.keys()]);
  const prFailing = [...pr.failed.keys()].sort();

  switch (c.expect) {
    case "regression":
      if (base.failed.size > 0) return fail("baseline has failures");
      if (prFailing.length === 0) return fail("PR has no failures");
      if (!prFailing.every((id) => base.passed.has(id))) return fail("a PR failure did not pass at baseline");
      return { ok: true, failingTests: prFailing };
    case "new_test_fails":
      if (base.failed.size > 0) return fail("baseline has failures");
      if (prFailing.length === 0) return fail("PR has no failures");
      if (prFailing.some((id) => baseAll.has(id))) return fail("a PR failure existed at baseline");
      return { ok: true, failingTests: prFailing };
    case "no_issue":
      if (base.failed.size > 0 || pr.failed.size > 0) return fail("expected no failures at either commit");
      if (!sameKeys(baseAll, prAll)) return fail("test set changed");
      return { ok: true, failingTests: [] };
    case "test_removed":
      if (base.failed.size > 0 || pr.failed.size > 0) return fail("expected no failures at either commit");
      if (![...baseAll].some((id) => !prAll.has(id))) return fail("no test was removed");
      return { ok: true, failingTests: [] };
    case "fixed":
      if (base.failed.size === 0) return fail("baseline has no failures");
      if (pr.failed.size > 0) return fail("PR still fails");
      return { ok: true, failingTests: [] };
    case "pre_existing":
    case "changed_failure": {
      if (base.failed.size === 0) return fail("baseline has no failures");
      if (!sameKeys(base.failed.keys(), pr.failed.keys())) return fail("different tests fail at the two commits");
      const changed = prFailing.some((id) => base.failed.get(id) !== pr.failed.get(id));
      if (c.expect === "pre_existing" && changed) return fail("a failure message changed");
      if (c.expect === "changed_failure" && !changed) return fail("no failure message changed");
      return { ok: true, failingTests: prFailing };
    }
  }
}

// ---------- main ----------

function main(): void {
  if (existsSync(join(REPO, ".git"))) {
    console.log(`reusing ${REPO_REL}`);
    addMissingBranches();
  } else {
    console.log(`building ${REPO_REL}`);
    buildRepo();
  }

  console.log("installing fixture dependencies (once, shared by every commit)");
  git(["checkout", "-q", "main"]);
  execSync(CASE_CONFIG.installCommand, { cwd: REPO, stdio: "ignore" });

  mkdirSync(CASES_DIR, { recursive: true });
  const runs = new Map<string, Run>(); // sha -> run; base commits are shared by many cases
  const runCached = (sha: string): Run => {
    const hit = runs.get(sha);
    if (hit) return hit;
    const r = runTestsAt(sha);
    runs.set(sha, r);
    return r;
  };

  const problems: string[] = [];
  for (const c of CASES) {
    const baseSha = git(["rev-parse", c.base]);
    const prSha = git(["rev-parse", `case/${c.id}`]);
    const result = verify(c, runCached(baseSha), runCached(prSha));
    if (!result.ok) {
      problems.push(`${c.id}: ${result.reason}`);
      console.log(`  FAIL ${c.id}: ${result.reason}`);
      continue;
    }
    const caseJson = {
      id: c.id,
      source: "injected",
      repo: REPO_REL,
      baseSha,
      prSha,
      expectedClassification: c.label,
      ...(c.rootCauseFile ? { rootCauseFile: c.rootCauseFile } : {}),
      ...(c.rootCauseSymbol ? { rootCauseSymbol: c.rootCauseSymbol } : {}),
      rootCauseInDiff: true,
      failingTests: result.failingTests,
      notes: c.notes,
      config: CASE_CONFIG,
    };
    writeFileSync(join(CASES_DIR, `${c.id}.json`), `${JSON.stringify(caseJson, null, 2)}\n`);
    console.log(`  ok   ${c.id} (${c.label}, ${result.failingTests.length} failing)`);
  }
  git(["checkout", "-q", "main"]);

  if (problems.length > 0) {
    console.error(`\n${problems.length} case(s) not written; their facts did not hold:\n  ${problems.join("\n  ")}`);
    process.exitCode = 1;
  } else {
    console.log(`\nwrote ${CASES.length} cases to eval/cases`);
  }
}

main();
