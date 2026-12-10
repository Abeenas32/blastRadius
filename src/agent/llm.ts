import { z } from "zod";
import { redactDeep } from "../security/redact.js";
import { llmError } from "../utils/error.js";
import type { LlmCache } from "../utils/llmCache.js";

// The ONLY file that talks to a model provider (ARCH 8). Plain fetch: no SDK, no classes.
// Anything that needs a model takes a function (`ChatFn` or `CompleteFn`), so tests pass a fake and never spend money.
//
// One provider: NVIDIA's OpenAI-compatible /chat/completions endpoint (any compatible endpoint works via env).
// The rest of the code speaks one message format (content blocks: text / tool_use / tool_result); the translation
// to OpenAI's chat format lives here, so swapping the endpoint never touches the agent or the verifier.

/** Pinned models (ARCH 8). Reported numbers use exactly these; config/schema.ts uses them as defaults. */
// Changed 10 Dec 2026 from nvidia/nemotron-3.5-bolt-e4b: the small Bolt model refused most real-PR reports (README, "Results").
// Ultra is the strongest tool-calling model on the free NVIDIA tier; checked for tool calls + JSON before pinning.
export const PINNED_MODELS = { agent: "nvidia/nemotron-3-ultra-550b-a55b", entailment: "nvidia/nemotron-3-ultra-550b-a55b" } as const;

/** NVIDIA's OpenAI-compatible endpoint and the pinned model on it (supports tool calls). Override via env. */
export const FREE_DEFAULTS = { baseUrl: "https://integrate.api.nvidia.com/v1", model: PINNED_MODELS.agent } as const;

// ---------- message format used everywhere else ----------

export type ToolDefinition = { name: string; description: string; input_schema: Record<string, unknown> };

export type TextBlock = { type: "text"; text: string };
export type ToolUseBlock = { type: "tool_use"; id: string; name: string; input: unknown };
export type ToolResultBlock = { type: "tool_result"; tool_use_id: string; content: string; is_error?: true };
export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock;

export type ChatMessage = { role: "user" | "assistant"; content: string | ContentBlock[] };

export type ChatRequest = {
  model: string;
  system: string;
  messages: ChatMessage[];
  tools: ToolDefinition[];
  maxTokens: number;
  runIndex: number; // part of the cache key: runs 2 and 3 must NOT be served run 1's cached answer (ARCH 8)
};
export type ChatResponse = {
  content: (TextBlock | ToolUseBlock)[];
  stopReason: string | undefined; // normalized: "end_turn" | "tool_use" | "max_tokens" | provider value
  inputTokens: number;
  outputTokens: number;
  cached: boolean; // true = served from the disk cache, no money spent
};
export type ChatFn = (req: ChatRequest) => Promise<ChatResponse>;

// One-shot completion (config A, the naive baseline) is a chat with one user message and no tools.
export type LlmRequest = { model: string; system: string; prompt: string; maxTokens: number; runIndex: number };
export type LlmResponse = { text: string; inputTokens: number; outputTokens: number };
export type CompleteFn = (req: LlmRequest) => Promise<LlmResponse>;

// ---------- provider settings ----------

export type ProviderSettings = { apiKey: string; baseUrl: string };

export type ClientOptions = {
  fetchFn?: typeof fetch | undefined; // tests pass a fake
  maxRetries?: number | undefined;
  baseDelayMs?: number | undefined;
};

// ---------- shared: POST with retries ----------

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
// Rate limit (429), server errors and "overloaded" (529, sent by some gateways) are worth retrying; anything else is our bug.
const RETRYABLE = new Set([429, 500, 502, 503, 504, 529]);

const MAX_RETRY_AFTER_MS = 120_000;

/**
 * How long to wait before the next attempt. A server that says when to come back (Retry-After, in seconds)
 * knows better than our guess, so it wins, capped at 2 minutes so a bad header cannot stall a run.
 * Retry-After can also be an HTTP date; we ignore that form and fall back to the backoff.
 */
export function retryDelayMs(retryAfter: string | null, backoffMs: number): number {
  const seconds = retryAfter === null ? NaN : Number(retryAfter);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS) : backoffMs;
}

/** POST JSON and return the parsed JSON. Retries rate-limit and server errors with exponential backoff. */
function createPoster(
  url: string,
  headers: Record<string, string>,
  apiKey: string,
  opts: ClientOptions,
): (body: unknown) => Promise<unknown> {
  const doFetch = opts.fetchFn ?? fetch;
  // NVIDIA's free tier limits requests PER MINUTE. The old 3 retries (1s+2s+4s = 7s of waiting) gave up
  // long before the window reset and dropped whole eval cases. 6 retries from 2s wait ~2 minutes in total,
  // which outlasts a one-minute window.
  const maxRetries = opts.maxRetries ?? 6;
  const baseDelayMs = opts.baseDelayMs ?? 2000;

  return async (body) => {
    // Last line of defence (ARCH 10): nothing leaves the machine unredacted, our own API key included.
    const payload = JSON.stringify(redactDeep(body, [apiKey]));
    for (let attempt = 0; ; attempt++) {
      const res = await doFetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: payload });
      if (res.ok) return res.json();
      if (RETRYABLE.has(res.status) && attempt < maxRetries) {
        await sleep(retryDelayMs(res.headers.get("retry-after"), baseDelayMs * 2 ** attempt));
        continue;
      }
      throw llmError(`LLM API error ${res.status} from ${new URL(url).host}: ${(await res.text()).slice(0, 300)}`);
    }
  };
}

// ---------- OpenAI-compatible (NVIDIA endpoint by default) ----------

/** Our content-block messages -> OpenAI chat messages. tool_use becomes tool_calls; tool_result becomes role "tool". */
export function toOpenAiMessages(system: string, messages: readonly ChatMessage[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [{ role: "system", content: system }];
  for (const m of messages) {
    if (typeof m.content === "string") {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    if (m.role === "assistant") {
      const text = m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
      const calls = m.content.flatMap((b) =>
        b.type === "tool_use" ? [{ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }] : [],
      );
      out.push({ role: "assistant", content: text === "" ? null : text, ...(calls.length > 0 ? { tool_calls: calls } : {}) });
      continue;
    }
    // A user turn may hold tool results (one "tool" message each) and plain text.
    for (const b of m.content) {
      if (b.type === "tool_result") out.push({ role: "tool", tool_call_id: b.tool_use_id, content: b.content });
      else if (b.type === "text") out.push({ role: "user", content: b.text });
    }
  }
  return out;
}

const OpenAiApi = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().nullable().optional(),
          tool_calls: z
            .array(z.object({ id: z.string(), function: z.object({ name: z.string(), arguments: z.string() }) }))
            .nullable()
            .optional(),
        }),
        finish_reason: z.string().nullable().optional(),
      }),
    )
    .min(1),
  usage: z.object({ prompt_tokens: z.number(), completion_tokens: z.number() }).optional(),
});

const STOP_REASONS: Record<string, string> = { tool_calls: "tool_use", stop: "end_turn", length: "max_tokens" };

/**
 * Tool-call arguments arrive as a JSON string. Free models sometimes send broken JSON: keep it as a value the tool's
 * input validation will reject with a readable error, so the model can correct itself instead of the run crashing.
 */
function parseArguments(args: string): unknown {
  try {
    return args.trim() === "" ? {} : (JSON.parse(args) as unknown);
  } catch {
    return { _unparsedArguments: args };
  }
}

/**
 * Options sent with every model call, and part of every cache key (so changing one is a cache miss, never a replay
 * of answers produced under the old setting).
 * thinking: false (10 Dec 2026). Nemotron 3 Ultra is a reasoning model: by default it "thinks" in hidden tokens
 * before answering, and those count against max_tokens. The 300-token judge call often ran out mid-thought and
 * returned an EMPTY answer (76 of 176 verdicts unreadable, so fail-closed "not supported"); the baseline hit its
 * 2000-token cap the same way. With thinking off the verdicts are the same, about 4x shorter, and the comparison
 * with Bolt (which never thinks) is like for like.
 */
export const REQUEST_OPTIONS = { thinking: false } as const;

// Only Nemotron chat templates know this switch; other endpoints might reject an unknown key.
const thinkingSwitch = (model: string): Record<string, unknown> =>
  model.startsWith("nvidia/nemotron-") ? { chat_template_kwargs: { enable_thinking: REQUEST_OPTIONS.thinking } } : {};

function createOpenAiCompatibleChat(apiKey: string, baseUrl: string, opts: ClientOptions): ChatFn {
  const post = createPoster(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, { authorization: `Bearer ${apiKey}` }, apiKey, opts);
  return async (req) => {
    const json = await post({
      model: req.model,
      max_tokens: req.maxTokens,
      temperature: 0,
      // Some endpoints (NVIDIA Nemotron 3.5 Bolt) stream by default; we parse one JSON body, so ask for that.
      stream: false,
      ...thinkingSwitch(req.model),
      messages: toOpenAiMessages(req.system, req.messages),
      ...(req.tools.length > 0
        ? { tools: req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } })) }
        : {}),
    });
    const parsed = OpenAiApi.safeParse(json);
    if (!parsed.success) throw llmError("Unexpected response shape from the OpenAI-compatible API");
    const choice = parsed.data.choices[0]!;
    const content: (TextBlock | ToolUseBlock)[] = [];
    if (choice.message.content) content.push({ type: "text", text: choice.message.content });
    for (const call of choice.message.tool_calls ?? []) {
      content.push({ type: "tool_use", id: call.id, name: call.function.name, input: parseArguments(call.function.arguments) });
    }
    const finish = choice.finish_reason ?? undefined;
    return {
      content,
      stopReason: finish === undefined ? undefined : (STOP_REASONS[finish] ?? finish),
      inputTokens: parsed.data.usage?.prompt_tokens ?? 0,
      outputTokens: parsed.data.usage?.completion_tokens ?? 0,
      cached: false,
    };
  };
}

// ---------- public constructors ----------

/** Build the ChatFn for the configured endpoint. */
export function createChat(settings: ProviderSettings, opts: ClientOptions = {}): ChatFn {
  return createOpenAiCompatibleChat(settings.apiKey, settings.baseUrl, opts);
}

/** A one-shot completion on top of any ChatFn (used by the naive baseline, config A). */
export function completeFromChat(chat: ChatFn): CompleteFn {
  return async (req) => {
    const res = await chat({
      model: req.model,
      system: req.system,
      messages: [{ role: "user", content: req.prompt }],
      tools: [],
      maxTokens: req.maxTokens,
      runIndex: req.runIndex,
    });
    const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    return { text, inputTokens: res.inputTokens, outputTokens: res.outputTokens };
  };
}

/**
 * Wrap a ChatFn with the on-disk cache. The key is the WHOLE request (system, every message so far, tools, model,
 * runIndex), so the same investigation replays for free, and any change to a prompt or a tool result is a fresh call.
 */
export function withChatCache(chat: ChatFn, cache: LlmCache): ChatFn {
  return async (req) => {
    const { value, hit } = await cache.getOrCompute<ChatResponse>({ ...req, options: REQUEST_OPTIONS }, () => chat(req));
    return { ...value, cached: hit };
  };
}
