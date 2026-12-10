import { parseReport } from "../report/parse.js";
import { RootCauseReportSchema, SUBMIT_TOOL_NAME, type RootCauseReport } from "../report/schema.js";
import { isChangePilotError } from "../utils/error.js";
import type { ChatFn, ChatMessage, ContentBlock, ToolResultBlock, ToolUseBlock } from "./llm.js";
import { AGENT_SYSTEM_PROMPT, invalidReportMessage, STEP_WARNING_AT, stepsLeftMessage, submitReportTool } from "./prompts.js";
import type { ToolRegistry } from "./tools/index.js";

// Step 6: the hand-rolled agent loop (ARCH 8). call model -> run its tool calls -> append results -> repeat,
// until it submits a schema-valid report, or a cap is hit. Expected failures are VALUES, never exceptions (ARCH 14):
// the caller gets { ok: false, reason } and reports it. Only a budget abort (and real bugs) propagate as errors.

export type AgentDeps = {
  chat: ChatFn;
  model: string;
  runIndex: number; // part of the cache key (ARCH 8)
  maxIterations: number; // 12 by default: number of model calls
  tokenBudget: number; // input + output tokens for this one investigation
  maxOutputTokens: number; // per model call
};

export type AgentStats = { iterations: number; inputTokens: number; outputTokens: number; toolCalls: number };

export type AgentOutcome =
  // transcript: the whole conversation up to and including the accepted answer, so the verification gate can
  // continue it with feedback (same evidence store, so evidence ids stay valid across retries).
  | ({ ok: true; report: RootCauseReport; transcript: ChatMessage[] } & AgentStats)
  | ({
      ok: false;
      // iteration_cap: never submitted; invalid_output: the last answer was not a valid report;
      // token_budget: the token budget ran out; llm_error: the provider kept failing
      reason: "iteration_cap" | "invalid_output" | "token_budget" | "llm_error";
      detail: string;
    } & AgentStats);

const LLM_ERROR_CODE = "LLM ERROR";

/**
 * Continue a finished conversation: answer EVERY tool call of its last assistant turn (APIs reject a tool call
 * without a result), giving `feedback` to the submit call, or as plain text when the answer came without one.
 */
export function resumeMessages(transcript: readonly ChatMessage[], feedback: string): ChatMessage[] {
  const last = transcript[transcript.length - 1];
  const calls = last && typeof last.content !== "string" ? last.content.filter((b): b is ToolUseBlock => b.type === "tool_use") : [];
  if (calls.length === 0) return [...transcript, { role: "user", content: feedback }];
  const results: ToolResultBlock[] = calls.map((c) =>
    c.name === SUBMIT_TOOL_NAME
      ? { type: "tool_result", tool_use_id: c.id, content: feedback, is_error: true }
      : { type: "tool_result", tool_use_id: c.id, content: "Not run: the report was submitted in the same turn.", is_error: true },
  );
  return [...transcript, { role: "user", content: results }];
}

export type AgentInput =
  | { registry: ToolRegistry; firstMessage: string }
  // a retry: the previous transcript plus why its answer was rejected (built with resumeMessages)
  | { registry: ToolRegistry; messages: ChatMessage[] };

export async function runAgent(deps: AgentDeps, input: AgentInput): Promise<AgentOutcome> {
  const tools = [...input.registry.definitions, submitReportTool()];
  const messages: ChatMessage[] = "messages" in input ? [...input.messages] : [{ role: "user", content: input.firstMessage }];
  const stats: AgentStats = { iterations: 0, inputTokens: 0, outputTokens: 0, toolCalls: 0 };
  let lastProblem: string | undefined; // why the most recent answer was rejected, if it was

  const fail = (reason: Exclude<AgentOutcome, { ok: true }>["reason"], detail: string): AgentOutcome => ({ ok: false, reason, detail, ...stats });

  while (stats.iterations < deps.maxIterations) {
    if (stats.inputTokens + stats.outputTokens >= deps.tokenBudget) {
      return fail("token_budget", `used ${stats.inputTokens + stats.outputTokens} of ${deps.tokenBudget} tokens`);
    }

    stats.iterations++;
    // Step budget (10 Dec 2026). The cap itself is fixed (invariant 5), but the model was never told about it: on real
    // repos Ultra kept reading files and hit the cap without ever submitting (18 "no report" in one eval run).
    // So the last steps say how many are left, and the final step offers ONLY the submit tool.
    const stepsLeft = deps.maxIterations - stats.iterations + 1; // including this one
    const finalStep = stepsLeft === 1;
    if (stepsLeft <= STEP_WARNING_AT) messages.push({ role: "user", content: stepsLeftMessage(stepsLeft) });
    let res;
    try {
      res = await deps.chat({
        model: deps.model,
        system: AGENT_SYSTEM_PROMPT,
        messages,
        tools: finalStep ? [submitReportTool()] : tools,
        maxTokens: deps.maxOutputTokens,
        runIndex: deps.runIndex,
      });
    } catch (err) {
      // Provider errors (after llm.ts's own retries) end this investigation, not the whole run.
      if (isChangePilotError(err) && err.code === LLM_ERROR_CODE) return fail("llm_error", err.message);
      throw err; // budget abort or a bug: let the top-level handler deal with it
    }
    stats.inputTokens += res.inputTokens;
    stats.outputTokens += res.outputTokens;

    // Some APIs reject an assistant turn with no content; keep the transcript valid.
    const assistantContent: ContentBlock[] = res.content.length > 0 ? res.content : [{ type: "text", text: "(no output)" }];
    messages.push({ role: "assistant", content: assistantContent });

    const calls = res.content.filter((b): b is ToolUseBlock => b.type === "tool_use");

    // No tool call: the answer may be plain-text JSON (some models do this). Accept it if it is a valid report.
    if (calls.length === 0) {
      const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
      const parsed = parseReport(text);
      if ("report" in parsed) return { ok: true, report: parsed.report, transcript: messages, ...stats };
      lastProblem = parsed.error;
      messages.push({ role: "user", content: invalidReportMessage(parsed.error) });
      continue;
    }

    // Run the tool calls in order. A valid submit ends the loop at once.
    const results: ToolResultBlock[] = [];
    lastProblem = undefined;
    for (const call of calls) {
      if (call.name === SUBMIT_TOOL_NAME) {
        const parsed = RootCauseReportSchema.safeParse(call.input);
        if (parsed.success) return { ok: true, report: parsed.data, transcript: messages, ...stats };
        const issue = parsed.error.issues[0];
        lastProblem = `schema mismatch at ${issue?.path.join(".") || "(root)"}: ${issue?.message ?? "unknown"}`;
        results.push({ type: "tool_result", tool_use_id: call.id, content: invalidReportMessage(lastProblem), is_error: true });
        continue;
      }
      if (finalStep) {
        // Only submit was offered on the last step; any other call is answered, not run.
        results.push({ type: "tool_result", tool_use_id: call.id, content: "Not run: no steps left. Submit your report.", is_error: true });
        continue;
      }
      stats.toolCalls++;
      const outcome = await input.registry.execute(call.name, call.input);
      results.push({ type: "tool_result", tool_use_id: call.id, content: outcome.text, ...(outcome.isError ? { is_error: true as const } : {}) });
    }
    messages.push({ role: "user", content: results });
  }

  return lastProblem !== undefined
    ? fail("invalid_output", `after ${stats.iterations} iterations the last answer was rejected: ${lastProblem}`)
    : fail("iteration_cap", `no report submitted within ${deps.maxIterations} iterations`);
}
