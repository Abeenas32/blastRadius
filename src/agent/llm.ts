import { z } from "zod";
import { redactDeep } from "../security/redact.js";
import { llmError } from "../utils/error.js";
import type { LlmCache } from "../utils/llmCache.js";

// The ONLY file that talks to the model provider (section 9). Plain fetch: no SDK, no classes.
// Anything that needs a model takes a function (`CompleteFn` or `ChatFn`), so tests pass a fake and never spend money.

// ---------- one-shot completion (config A, the naive baseline) ----------

export type LlmRequest = {
  model: string;
  system: string;
  prompt: string;
  maxTokens: number;
  runIndex: number; // part of the cache key: run 2 and 3 must NOT be served run 1's cached answer
};
export type LlmResponse = { text: string; inputTokens: number; outputTokens: number };
export type CompleteFn = (req: LlmRequest) => Promise<LlmResponse>;

// ---------- multi-turn chat with tools (config C, the agent) ----------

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
  runIndex: number; // part of the cache key, as above
};
export type ChatResponse = {
  content: (TextBlock | ToolUseBlock)[];
  stopReason: string | undefined;
  inputTokens: number;
  outputTokens: number;
  cached: boolean; // true = served from the disk cache, no money spent
};
export type ChatFn = (req: ChatRequest) => Promise<ChatResponse>;

// ---------- shared: POST with retries ----------

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const RETRYABLE = new Set([429, 500, 502, 503, 529]);

type ClientOptions = {
  apiKey: string;
  fetchFn?: typeof fetch | undefined;
  maxRetries?: number | undefined;
  baseDelayMs?: number | undefined;
};

/** POST a JSON body to /v1/messages and return the parsed JSON. Retries rate-limit / overload errors with backoff. */
function createPoster(opts: ClientOptions): (body: unknown) => Promise<unknown> {
  const doFetch = opts.fetchFn ?? fetch;
  const maxRetries = opts.maxRetries ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 1000;

  return async (body) => {
    // Last line of defence (ARCH 10): nothing leaves the machine unredacted, our own API key included.
    const payload = JSON.stringify(redactDeep(body, [opts.apiKey]));
    for (let attempt = 0; ; attempt++) {
      const res = await doFetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": opts.apiKey, "anthropic-version": "2023-06-01" },
        body: payload,
      });
      if (res.ok) return res.json();
      if (RETRYABLE.has(res.status) && attempt < maxRetries) {
        await sleep(baseDelayMs * 2 ** attempt);
        continue;
      }
      throw llmError(`Anthropic API error ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }
  };
}

const Usage = z.object({ input_tokens: z.number(), output_tokens: z.number() });

// ---------- one-shot ----------

const CompleteApi = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  usage: Usage,
});

/** Build a CompleteFn bound to an API key. */
export function createAnthropicComplete(opts: ClientOptions): CompleteFn {
  const post = createPoster(opts);
  return async (req) => {
    const json = await post({
      model: req.model,
      max_tokens: req.maxTokens,
      temperature: 0, // as repeatable as the API allows (UNVERIFIED against the live API: delete if rejected)
      system: req.system,
      messages: [{ role: "user", content: req.prompt }],
    });
    const parsed = CompleteApi.safeParse(json);
    if (!parsed.success) throw llmError("Unexpected response shape from the Anthropic API");
    const text = parsed.data.content.map((b) => (b.type === "text" ? (b.text ?? "") : "")).join("");
    return { text, inputTokens: parsed.data.usage.input_tokens, outputTokens: parsed.data.usage.output_tokens };
  };
}

// ---------- chat with tools ----------

const ChatApi = z.object({
  content: z.array(z.record(z.string(), z.unknown())),
  stop_reason: z.string().nullable().optional(),
  usage: Usage,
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

/** Build a ChatFn bound to an API key. */
export function createAnthropicChat(opts: ClientOptions): ChatFn {
  const post = createPoster(opts);
  return async (req) => {
    const json = await post({
      model: req.model,
      max_tokens: req.maxTokens,
      temperature: 0, // see createAnthropicComplete
      system: req.system,
      messages: req.messages,
      ...(req.tools.length > 0 ? { tools: req.tools } : {}),
    });
    const parsed = ChatApi.safeParse(json);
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

/**
 * Wrap a ChatFn with the on-disk cache. The key is the WHOLE request (system, every message so far, tools),
 * so the same investigation replays for free, and any change to a prompt or a tool result is a fresh call.
 */
export function withChatCache(chat: ChatFn, cache: LlmCache): ChatFn {
  return async (req) => {
    const { value, hit } = await cache.getOrCompute<ChatResponse>(req, () => chat(req));
    return { ...value, cached: hit };
  };
}