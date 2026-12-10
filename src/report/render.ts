import boxen from "boxen";
import chalk from "chalk";
import Table from "cli-table3";
import { needsInvestigation } from "../classifier/types.js";
import type { AnalyzeResult } from "../orchestrator/types.js";
import { redact, redactDeep } from "../security/redact.js";

// Pipeline step 8 (ARCH 3): turn one AnalyzeResult into the three output formats: terminal, report.md, report.json.
//
// How this file is built (the part that is easy to get wrong):
//  1. buildView() turns the result into ONE plain view model. All three renderers read only that view, so the
//     terminal, Markdown and JSON can never disagree about what was verified.
//  2. Redaction (invariant 10) is the LAST step of every renderer, applied to the finished text (and, for JSON,
//     to the object BEFORE stringify, see redactDeep). Redacting at the end means no field, header or table cell
//     can slip through, however the layout changes later.
//  3. Only VERIFIED reports show a root cause. INSUFFICIENT_EVIDENCE shows why it failed instead, so a reader
//     never mistakes a rejected hypothesis for a finding.

type GroupView =
  | { kind: "verified"; title: string; file: string; summary: string; claims: { statement: string; refs: string }[]; unverified: string[]; attempts: number; droppedClaims: number }
  | { kind: "insufficient"; title: string; attempts: number; problems: string[] }
  | { kind: "no_report"; title: string; reason: string };

export type ReportView = {
  header: { pr: number; baseline: string; head: string };
  classification: string;
  reason: string;
  investigated: boolean; // does this classification call for a root cause at all?
  tests: { classification: string; id: string }[];
  testsOmitted: number;
  groups: GroupView[];
  unanalyzed: string[];
  skipped: string | undefined;
};

/** The one view model all renderers share (see point 1 above). */
export function buildView(r: AnalyzeResult): ReportView {
  const groups = r.investigations.map((inv, i): GroupView => {
    const title = `Failure group ${i + 1} (${inv.testIds.length} test(s)): ${inv.signature}`;
    const res = inv.result;
    if (res.status === "no_report") return { kind: "no_report", title, reason: `${res.agent.reason}: ${res.agent.detail}` };
    if (res.status === "insufficient_evidence") return { kind: "insufficient", title, attempts: res.attempts, problems: res.problems };
    const { report } = res;
    return {
      kind: "verified",
      title,
      file: report.rootCause.symbol ? `${report.rootCause.file} :: ${report.rootCause.symbol}` : report.rootCause.file,
      summary: report.summary,
      claims: report.claims.map((c) => ({ statement: c.statement, refs: c.evidence.map((e) => e.evidenceId).join(", ") })),
      unverified: report.unverified ?? [],
      attempts: res.attempts,
      droppedClaims: res.droppedClaims ?? 0,
    };
  });
  return {
    header: { pr: r.prNumber, baseline: r.mergeBase.slice(0, 8), head: r.headSha.slice(0, 8) },
    classification: r.classification,
    reason: r.reason,
    investigated: needsInvestigation(r.classification),
    tests: r.tests.map((t) => ({ classification: t.classification, id: t.id })),
    testsOmitted: r.testsOmitted,
    groups,
    unanalyzed: r.unanalyzed.map((u) => `${u.targets.length} test(s): ${u.signature}`),
    skipped: r.investigationSkipped,
  };
}

// ---------------------------------------------------------------- terminal

/** Colour of a classification: red = the PR caused it, yellow = could not judge, green/grey = nothing to do. */
function paintClassification(c: string): string {
  if (needsInvestigation(c as never)) return chalk.red.bold(c);
  if (c === "UNCLASSIFIABLE" || c === "BASELINE_UNAVAILABLE") return chalk.yellow.bold(c);
  return chalk.green.bold(c);
}

export function renderCli(r: AnalyzeResult): string {
  const v = buildView(r);
  const out: string[] = [];
  out.push(
    boxen(`${chalk.bold(`PR #${v.header.pr}`)}   baseline ${v.header.baseline}   head ${v.header.head}\n` +
      `Classification: ${paintClassification(v.classification)}\n${v.reason}`, { padding: { left: 1, right: 1 }, borderStyle: "round" }),
  );

  if (v.tests.length > 0) {
    const table = new Table({ head: ["Classification", "Test"], style: { head: ["cyan"] }, wordWrap: true, colWidths: [26, 80] });
    for (const t of v.tests) table.push([t.classification, t.id]);
    out.push(table.toString());
    if (v.testsOmitted > 0) out.push(chalk.gray(`... and ${v.testsOmitted} more`));
  }

  if (v.skipped) out.push(chalk.yellow(`Root cause: not investigated (${v.skipped})`));
  for (const g of v.groups) {
    out.push("", chalk.bold(g.title));
    if (g.kind === "no_report") out.push(chalk.yellow(`  no report: ${g.reason}`));
    if (g.kind === "insufficient") {
      out.push(chalk.yellow(`  INSUFFICIENT_EVIDENCE after ${g.attempts} attempt(s). The last report failed verification:`));
      for (const p of g.problems) out.push(chalk.gray(`  - ${p}`));
    }
    if (g.kind === "verified") {
      out.push(`  ${chalk.green("Root cause (verified):")} ${chalk.bold(g.file)}`, `  ${g.summary}`);
      for (const c of g.claims) out.push(`  - ${c.statement} ${chalk.gray(`[${c.refs}]`)}`);
      for (const u of g.unverified) out.push(chalk.gray(`  ? unverified: ${u}`));
      if (g.droppedClaims > 0) out.push(chalk.gray(`  (${g.droppedClaims} claim(s) failed verification and were removed; every claim shown passed)`));
    }
  }
  for (const u of v.unanalyzed) out.push(chalk.gray(`  not analyzed (cluster limit): ${u}`));
  return redact(out.join("\n"));
}

// ---------------------------------------------------------------- Markdown

/** Markdown table cells cannot contain "|" or newlines (they would break the row). Test names can contain both. */
const cell = (s: string): string => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

export function renderMarkdown(r: AnalyzeResult): string {
  const v = buildView(r);
  const md: string[] = [
    `# ChangePilot report: PR #${v.header.pr}`,
    "",
    `Baseline \`${v.header.baseline}\`, head \`${v.header.head}\``,
    "",
    `**Classification:** \`${v.classification}\`. ${v.reason}`,
  ];
  if (v.tests.length > 0) {
    md.push("", "| Classification | Test |", "|---|---|", ...v.tests.map((t) => `| \`${t.classification}\` | ${cell(t.id)} |`));
    if (v.testsOmitted > 0) md.push("", `_... and ${v.testsOmitted} more_`);
  }
  if (v.skipped) md.push("", `**Root cause:** not investigated (${v.skipped})`);
  for (const g of v.groups) {
    md.push("", `## ${g.title}`, "");
    if (g.kind === "no_report") md.push(`No report: ${g.reason}`);
    if (g.kind === "insufficient") md.push(`**INSUFFICIENT_EVIDENCE** after ${g.attempts} attempt(s):`, "", ...g.problems.map((p) => `- ${p}`));
    if (g.kind === "verified") {
      md.push(`**Root cause (verified):** \`${g.file}\``, "", g.summary, "", "Claims (each checked against stored evidence):", "");
      md.push(...g.claims.map((c) => `- ${c.statement} _[${c.refs}]_`));
      if (g.unverified.length > 0) md.push("", "Unverified suspicions:", "", ...g.unverified.map((u) => `- ${u}`));
      if (g.droppedClaims > 0) md.push("", `_${g.droppedClaims} claim(s) failed verification and were removed; every claim shown passed._`);
    }
  }
  if (v.unanalyzed.length > 0) md.push("", "## Not analyzed (cluster limit)", "", ...v.unanalyzed.map((u) => `- ${u}`));
  return redact(`${md.join("\n")}\n`);
}

// ---------------------------------------------------------------- JSON

/**
 * The full result, evidence included, so a reader can check every citation by hand. redactDeep runs on the object
 * BEFORE stringify (an escaped \" would hide a quoted secret from the assignment rule), then redact runs on the
 * text as a second pass.
 */
export function renderJson(r: AnalyzeResult): string {
  return redact(JSON.stringify(redactDeep(r), null, 2));
}
