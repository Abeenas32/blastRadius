import { z } from "zod";
import { redactDeep } from "../security/redact.js";
import { llmError } from "../utils/error.js";
import type { LlmCache } from "../utils/llmCache.js";

// The ONLY file that talks to a model provider (ARCH 8). Plain fetch: no SDK, no classes.
// Anything that needs a model takes a function (`ChatFn` or `CompleteFn`), so tests pass a fake and never spend money.
//
// Two providers sit behind the same ChatFn:
//  - "openai-compatible": any /chat/completions endpoint. The default is NVIDIA's free endpoint, so development
//    costs nothing. Free models are for DEVELOPMENT ONLY: reported numbers must use the pinned models below.
//  - "anthropic": the pinned Claude models, for the numbers that go in the README.
// The rest of the code speaks one message format (Anthropic-style content blocks); the OpenAI translation lives here.

/** Pinned models (ARCH 8). Reported numbers use exactly these; config/schema.ts uses them as defaults. */
export const PINNED_MODELS = { agent: "claude-sonnet-5-5", entailment: "claude-haiku-5-5" } as const;

/** NVIDIA's free OpenAI-compatible endpoint and a model on it that supports tool calls. Placeholders: override via env. */
export const FREE_DEFAULTS = { baseUrl: "https://integrate.api.nvidia.com/v1", model: "nvidia/nemotron-3.5-bolt-e4b" } as const;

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

export type ProviderSettings =
  | { provider: "anthropic"; apiKey: string }
  | { provider: "openai-compatible"; apiKey: string; baseUrl: string };

export type ClientOptions = {
  fetchFn?: typeof fetch | undefined; // tests pass a fake
  maxRetries?: number | undefined;
  baseDelayMs?: number | undefined;
};

// ---------- shared: POST with retries ----------

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
// Rate limit (429), server errors and Anthropic's "overloaded" (529) are worth retrying; anything else is our bug.
const RETRYABLE = new Set([429, 500, 502, 503, 504, 529]);

/** POST JSON and return the parsed JSON. Retries rate-limit and server errors with exponential backoff. */
function createPoster(
  url: string,
  headers: Record<string, string>,
  apiKey: string,
  opts: ClientOptions,
): (body: unknown) => Promise<unknown> {
  const doFetch = opts.fetchFn ?? fetch;
  const maxRetries = opts.maxRetries ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 1000;

  return async (body) => {
    // Last line of defence (ARCH 10): nothing leaves the machine unredacted, our own API key included.
    const payload = JSON.stringify(redactDeep(body, [apiKey]));
    for (let attempt = 0; ; attempt++) {
      const res = await doFetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: payload });
      if (res.ok) return res.json();
      if (RETRYABLE.has(res.status) && attempt < maxRetries) {
        await sleep(baseDelayMs * 2 ** attempt);
        continue;
      }
      throw llmError(`LLM API error ${res.status} from ${new URL(url).host}: ${(await res.text()).slice(0, 300)}`);
    }
  };
}

// ---------- Anthropic ----------

const AnthropicApi = z.object({
  content: z.array(z.record(z.string(), z.unknown())),
  stop_reason: z.string().nullable().optional(),
  usage: z.object({ input_tokens: z.number(), output_tokens: z.number() }),
});

/** Keep only the block kinds we understand (text, tool_use); anything else the API may add is ignored. */
function toBlocks(raw: Record<string, unknown>[]): (TextBlock | ToolUseBlock)[] {
  const out: (TextBlock | ToolUseBlock)[] = [];
  for (const b of raw) {
    if (b.type === "text" && typeof b.text === "string") out.push({ type: "text", text: b.text });
    else if (b.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") {
      out.push({ type: "tool_use", id: b.id, name: b.name, input: b.input });
    }
  }
  return out;
}

function createAnthropicChat(apiKey: string, opts: ClientOptions): ChatFn {
  const post = createPoster("https://api.anthropic.com/v1/messages", { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }, apiKey, opts);
  return async (req) => {
    const json = await post({
      model: req.model,
      max_tokens: req.maxTokens,
      temperature: 0, // as repeatable as the API allows
      system: req.system,
      messages: req.messages,
      ...(req.tools.length > 0 ? { tools: req.tools } : {}),
    });
    const parsed = AnthropicApi.safeParse(json);
    if (!parsed.success) throw llmError("Unexpected response shape from the Anthropic API");
    return {
      content: toBlocks(parsed.data.content),
      stopReason: parsed.data.stop_reason ?? undefined,
      inputTokens: parsed.data.usage.input_tokens,
      outputTokens: parsed.data.usage.output_tokens,
      cached: false,
    };
  };
}

// ---------- OpenAI-compatible (NVIDIA free endpoint by default) ----------

/** Our Anthropic-style messages -> OpenAI chat messages. tool_use becomes tool_calls; tool_result becomes role "tool". */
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

function createOpenAiCompatibleChat(apiKey: string, baseUrl: string, opts: ClientOptions): ChatFn {
  const post = createPoster(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, { authorization: `Bearer ${apiKey}` }, apiKey, opts);
  return async (req) => {
    const json = await post({
      model: req.model,
      max_tokens: req.maxTokens,
      temperature: 0,
      // Some endpoints (NVIDIA Nemotron 3.5 Bolt) stream by default; we parse one JSON body, so ask for that.
      stream: false,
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

/** Build the ChatFn for the configured provider. */
export function createChat(settings: ProviderSettings, opts: ClientOptions = {}): ChatFn {
  return settings.provider === "anthropic"
    ? createAnthropicChat(settings.apiKey, opts)
    : createOpenAiCompatibleChat(settings.apiKey, settings.baseUrl, opts);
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
    const { value, hit } = await cache.getOrCompute<ChatResponse>(req, () => chat(req));
    return { ...value, cached: hit };
  };
}
