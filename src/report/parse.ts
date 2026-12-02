import { RootCauseReportSchema, type RootCauseReport } from "./schema.js";

/** Pull the first JSON object out of the model's text (tolerates ```json fences and stray prose). */
export function extractJsonObject(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return undefined;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

export type ParsedReport = { report: RootCauseReport } | { error: string };

/** Section 4, layer 1: the model's final text must be JSON that matches the report schema, else it is rejected. */
export function parseReport(text: string): ParsedReport {
  const json = extractJsonObject(text);
  if (json === undefined) return { error: "no JSON object in the model output" };
  const parsed = RootCauseReportSchema.safeParse(json);
  if (!parsed.success) return { error: `schema mismatch: ${parsed.error.issues[0]?.message ?? "unknown"}` };
  return { report: parsed.data };
}