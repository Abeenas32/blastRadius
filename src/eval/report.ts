import {
  acrossRuns, agentRootCauseAccuracy, AGENT_CONFIGS, AGENT_LEVELS, citationValidity, classificationAccuracy, droppedCases,
  insufficientRate, partialReportRate, rootCauseAccuracy, totalCost, unsupportedClaimRate, verifiedButWrong,
  type AgentConfig, type CaseResult, type Ratio,
} from "./score.js";

// P6.1: the results table for the README (spec section 6.5), generated from saved eval results, never typed by hand.
// Rules this table enforces, because they are easy to break when editing numbers manually (CLAUDE.md, eval discipline):
//  - real and injected are separate columns, and combined is shown next to them, never instead of them;
//  - every percentage carries its denominator ("62.5% (5/8)") and, over several runs, its range;
//  - case counts and the dropped-case count are part of the table, not a footnote;
//  - a run made with a free development model is marked NOT REPORTABLE at the top (ARCH 8).

export type ResultsMeta = { model: string; entailmentModel?: string; provider: string; reportable: boolean; configs?: string[] };

type Subset = { name: "real" | "injected" | "combined"; rs: readonly CaseResult[] };

const pct = (r: Ratio): string => (r.total === 0 ? "n/a" : `${r.pct.toFixed(1)}% (${r.correct}/${r.total})`);

/** "mean% [min-max] (n)" over runs; one run collapses to the plain ratio. */
function overRuns(rs: readonly CaseResult[], metric: (x: readonly CaseResult[]) => Ratio): string {
  const all = metric(rs.filter((r) => r.run === 0));
  if (all.total === 0) return "n/a";
  const range = acrossRuns(rs, metric);
  if (range.runs <= 1) return pct(all);
  return `${range.mean.toFixed(1)}% [${range.min.toFixed(1)}-${range.max.toFixed(1)}] (${all.total} cases, ${range.runs} runs)`;
}

const caseCount = (rs: readonly CaseResult[]): number => new Set(rs.map((r) => r.caseId)).size;

const row = (label: string, subsets: readonly Subset[], cellOf: (rs: readonly CaseResult[]) => string): string =>
  `| ${label} | ${subsets.map((s) => cellOf(s.rs)).join(" | ")} |`;

/** The section 6.5 table as Markdown. Pure: same results in, same text out. */
export function buildResultsTable(results: readonly CaseResult[], meta: ResultsMeta): string {
  const subsets: Subset[] = [
    { name: "real", rs: results.filter((r) => r.source === "real") },
    { name: "injected", rs: results.filter((r) => r.source === "injected") },
    { name: "combined", rs: results },
  ];
  const ran = (cfg: AgentConfig): boolean => results.some((r) => r.agents[cfg] !== undefined);
  const ranA = results.some((r) => r.baselineAttempted);

  const lines: string[] = [];
  if (!meta.reportable) lines.push(`> **NOT REPORTABLE**: produced with the non-pinned model \`${meta.model}\`. Reported numbers use the pinned models only (ARCH 8).`, "");
  lines.push(
    `Agent model \`${meta.model}\`${meta.entailmentModel ? `, entailment model \`${meta.entailmentModel}\`` : ""}, provider ${meta.provider}.`,
    "",
    `| Metric | real | injected | combined |`,
    `|---|---|---|---|`,
    row("Cases run", subsets, (rs) => String(caseCount(rs.filter((r) => r.actual !== "ERROR")))),
    row("Dropped cases", subsets, (rs) => String(droppedCases(rs).length)),
    row("B: classification accuracy", subsets, (rs) => pct(classificationAccuracy(rs.filter((r) => r.run === 0)))),
  );
  if (ranA) {
    lines.push(
      row("A: root cause (naive baseline)", subsets, (rs) => overRuns(rs, rootCauseAccuracy)),
      row("A: unsupported claims", subsets, (rs) => pct(unsupportedClaimRate(rs, "A"))),
    );
  }
  for (const cfg of AGENT_CONFIGS.filter(ran)) {
    const label = `${cfg} (verify: ${AGENT_LEVELS[cfg]})`;
    lines.push(row(`${label}: root cause`, subsets, (rs) => overRuns(rs, (x) => agentRootCauseAccuracy(x, cfg))));
    if (cfg !== "C") {
      lines.push(
        row(`${label}: INSUFFICIENT_EVIDENCE rate`, subsets, (rs) => pct(insufficientRate(rs, cfg))),
        row(`${label}: verified but wrong`, subsets, (rs) => pct(verifiedButWrong(rs, cfg))),
        // Idea 3: how many verified answers were partial (failed claims removed). Shown so a reader can discount them.
        row(`${label}: verified as partial report`, subsets, (rs) => pct(partialReportRate(rs, cfg))),
      );
    }
    lines.push(
      row(`${label}: citations valid`, subsets, (rs) => pct(citationValidity(rs, cfg))),
      row(`${label}: unsupported claims`, subsets, (rs) => pct(unsupportedClaimRate(rs, cfg))),
    );
  }
  lines.push(
    row("Model cost (USD, list price)", subsets, (rs) => `$${totalCost(rs).toFixed(2)}`),
    row("Wall time (min)", subsets, (rs) => (rs.reduce((s, r) => s + r.ms, 0) / 60_000).toFixed(1)),
  );
  const dropped = droppedCases(results);
  if (dropped.length > 0) lines.push("", `Dropped: ${dropped.join(", ")}.`);
  // The caveat states the actual real-case count of THIS run (it used to be a hardcoded "12" from the plan).
  const realCases = caseCount(results.filter((r) => r.source === "real"));
  lines.push("", `${realCases} real case${realCases === 1 ? "" : "s"} is not a benchmark (ARCH 15).`);
  return lines.join("\n");
}
