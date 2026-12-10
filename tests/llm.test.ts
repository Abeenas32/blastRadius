// P2.7: the provider layer and the spend guard. The free OpenAI-compatible provider (NVIDIA by default) is
// translated to and from our message format; retries happen on 429/5xx only; the ledger records every paid call
// and refuses new calls at the USD 50 limit (budgetError -> exit code 3). No test touches the network.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { completeFromChat, createChat, FREE_DEFAULTS, PINNED_MODELS, retryDelayMs, toOpenAiMessages, type ChatFn, type ChatRequest } from "../src/agent/llm.js";
import { createSpendLedger, withSpendLedger } from "../src/agent/spend.js";
import { resolveLlmSettings } from "../src/config/llmEnv.js";
import { parseConfig } from "../src/config/schema.js";
import { BUDGET_EXCEEDED } from "../src/utils/error.js";

const config = parseConfig({ testCommand: "npx vitest run", reporter: "vitest" });

/** A fake fetch that answers with the given responses in order and records every request. */
function fakeFetch(responses: { status: number; body: unknown }[]) {
  const sent: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  let i = 0;
  const fn = (async (url: string, init: { headers: Record<string, string>; body: string }) => {
    sent.push({ url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> });
    const r = responses[Math.min(i++, responses.length - 1)]!;
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  return { fn, sent };
}

const request: ChatRequest = {
  model: "nvidia/nemotron-3.5-bolt-e4b",
  system: "sys",
  messages: [
    { role: "user", content: "start" },
    { role: "assistant", content: [{ type: "text", text: "looking" }, { type: "tool_use", id: "c1", name: "readFile", input: { path: "src/a.ts" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "<evidence>...</evidence>" }] },
  ],
  tools: [{ name: "readFile", description: "read", input_schema: { type: "object" } }],
  maxTokens: 100,
  runIndex: 0,
};

const openAiReply = (message: Record<string, unknown>, finish = "stop") => ({
  status: 200,
  body: { choices: [{ message, finish_reason: finish }], usage: { prompt_tokens: 11, completion_tokens: 7 } },
});

describe("OpenAI-compatible provider (free NVIDIA endpoint by default)", () => {
  it("translates our messages: system first, tool_use -> tool_calls, tool_result -> role tool", () => {
    expect(toOpenAiMessages("sys", request.messages)).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "start" },
      { role: "assistant", content: "looking", tool_calls: [{ id: "c1", type: "function", function: { name: "readFile", arguments: '{"path":"src/a.ts"}' } }] },
      { role: "tool", tool_call_id: "c1", content: "<evidence>...</evidence>" },
    ]);
  });

  it("posts to <baseUrl>/chat/completions with a bearer key and function tools", async () => {
    const f = fakeFetch([openAiReply({ content: "ok" })]);
    await createChat({ apiKey: "nvapi-test-key-123", baseUrl: FREE_DEFAULTS.baseUrl + "/" }, { fetchFn: f.fn })(request);
    expect(f.sent[0]!.url).toBe("https://integrate.api.nvidia.com/v1/chat/completions");
    expect(f.sent[0]!.headers.authorization).toBe("Bearer nvapi-test-key-123");
    expect(f.sent[0]!.body.tools).toEqual([{ type: "function", function: { name: "readFile", description: "read", parameters: { type: "object" } } }]);
  });

  it("turns tool_calls into tool_use blocks, and keeps broken JSON arguments as a value (no crash)", async () => {
    const f = fakeFetch([
      openAiReply(
        {
          content: null,
          tool_calls: [
            { id: "a", function: { name: "readFile", arguments: '{"path":"src/a.ts"}' } },
            { id: "b", function: { name: "searchCode", arguments: "{not json" } },
          ],
        },
        "tool_calls",
      ),
    ]);
    const res = await createChat({ apiKey: "k-12345678", baseUrl: FREE_DEFAULTS.baseUrl }, { fetchFn: f.fn })(request);
    expect(res.stopReason).toBe("tool_use");
    expect(res.content).toEqual([
      { type: "tool_use", id: "a", name: "readFile", input: { path: "src/a.ts" } },
      { type: "tool_use", id: "b", name: "searchCode", input: { _unparsedArguments: "{not json" } },
    ]);
    expect([res.inputTokens, res.outputTokens]).toEqual([11, 7]);
  });

  it("retries 429 and 5xx with backoff, then succeeds", async () => {
    const f = fakeFetch([{ status: 429, body: {} }, { status: 503, body: {} }, openAiReply({ content: "ok" })]);
    const chat = createChat({ apiKey: "k-12345678", baseUrl: FREE_DEFAULTS.baseUrl }, { fetchFn: f.fn, baseDelayMs: 1 });
    expect((await chat(request)).content).toEqual([{ type: "text", text: "ok" }]);
    expect(f.sent).toHaveLength(3);
  });

  it("retryDelayMs prefers a numeric Retry-After, capped, and otherwise uses the backoff", () => {
    expect(retryDelayMs("5", 2000)).toBe(5000);
    expect(retryDelayMs("0", 2000)).toBe(0);
    expect(retryDelayMs("9999", 2000)).toBe(120_000);
    expect(retryDelayMs(null, 2000)).toBe(2000);
    expect(retryDelayMs("Wed, 21 Oct 2026 07:28:00 GMT", 4000)).toBe(4000);
  });

  it("keeps retrying a rate limit past the old 3-retry limit", async () => {
    const f = fakeFetch([{ status: 429, body: {} }, { status: 429, body: {} }, { status: 429, body: {} }, { status: 429, body: {} }, openAiReply({ content: "ok" })]);
    const chat = createChat({ apiKey: "k-12345678", baseUrl: FREE_DEFAULTS.baseUrl }, { fetchFn: f.fn, baseDelayMs: 1 });
    expect((await chat(request)).content).toEqual([{ type: "text", text: "ok" }]);
    expect(f.sent).toHaveLength(5);
  });

  it("does not retry a 400; it fails with an LLM error", async () => {
    const f = fakeFetch([{ status: 400, body: { error: "bad" } }]);
    const chat = createChat({ apiKey: "k-12345678", baseUrl: FREE_DEFAULTS.baseUrl }, { fetchFn: f.fn, baseDelayMs: 1 });
    await expect(chat(request)).rejects.toMatchObject({ code: "LLM ERROR" });
    expect(f.sent).toHaveLength(1);
  });

  it("completeFromChat sends one user message and no tools", async () => {
    const f = fakeFetch([openAiReply({ content: "answer" })]);
    const complete = completeFromChat(createChat({ apiKey: "k-12345678", baseUrl: FREE_DEFAULTS.baseUrl }, { fetchFn: f.fn }));
    expect((await complete({ model: "m", system: "s", prompt: "p", maxTokens: 5, runIndex: 0 })).text).toBe("answer");
    expect(f.sent[0]!.body.messages).toEqual([{ role: "system", content: "s" }, { role: "user", content: "p" }]);
    expect(f.sent[0]!.body.tools).toBeUndefined();
  });
});

describe("resolveLlmSettings: NVIDIA only", () => {
  it("no key -> no LLM; the .env.example placeholder counts as no key", () => {
    expect(resolveLlmSettings({}, config)).toBeUndefined();
    expect(resolveLlmSettings({ CHANGEPILOT_LLM_API_KEY: "nvapi-REPLACE_ME" }, config)).toBeUndefined();
  });

  it("an NVIDIA key -> NVIDIA endpoint, pinned models, free price, reportable", () => {
    const s = resolveLlmSettings({ CHANGEPILOT_LLM_API_KEY: "nvapi-abc123" }, config)!;
    expect(s.provider).toEqual({ apiKey: "nvapi-abc123", baseUrl: FREE_DEFAULTS.baseUrl });
    expect(s.models).toEqual(PINNED_MODELS);
    expect(s.priceFor(s.models.agent)).toEqual({ input: 0, output: 0 });
    expect(s.reportable).toBe(true);
  });

  it("a model override is allowed but not reportable; it also becomes the entailment model", () => {
    const s = resolveLlmSettings({ CHANGEPILOT_LLM_API_KEY: "nvapi-abc123", CHANGEPILOT_LLM_MODEL: "other/model" }, config)!;
    expect(s.models).toEqual({ agent: "other/model", entailment: "other/model" });
    expect(s.reportable).toBe(false);
  });

  it("ignores Anthropic / Claude Code / OpenRouter variables (ARCH 8)", () => {
    expect(resolveLlmSettings({ ANTHROPIC_API_KEY: "sk-real-looking-1", ANTHROPIC_AUTH_TOKEN: "x-12345678", ANTHROPIC_BASE_URL: "https://openrouter.ai" }, config)).toBeUndefined();
  });
});

describe("spend ledger (P2.7 Done when: abort at USD 50)", () => {
  // A fake provider: every call costs exactly 1M input tokens.
  const fakeChat: ChatFn = async () => ({ content: [{ type: "text", text: "ok" }], stopReason: "end_turn", inputTokens: 1_000_000, outputTokens: 0, cached: false });
  const price = () => ({ input: 10, output: 0 }); // so each call = $10

  it("records each paid call and refuses the next call once $50 is reached", async () => {
    const ledger = await createSpendLedger({ file: undefined, limitUsd: 50 });
    const chat = withSpendLedger(fakeChat, ledger, price);
    for (let i = 0; i < 5; i++) await chat(request); // $10 each -> $50
    expect(ledger.total()).toBe(50);
    await expect(chat(request)).rejects.toMatchObject({ code: BUDGET_EXCEEDED });
    expect(ledger.total()).toBe(50); // the refused call was never made
  });

  it("a mocked ledger already at the limit blocks the very first call", async () => {
    let called = false;
    const ledger = { total: () => 50, limitUsd: 50, record: async () => undefined };
    const chat = withSpendLedger(async (r) => ((called = true), fakeChat(r)), ledger, price);
    await expect(chat(request)).rejects.toMatchObject({ code: BUDGET_EXCEEDED });
    expect(called).toBe(false);
  });

  it("cached replays and free models cost nothing", async () => {
    const ledger = await createSpendLedger({ file: undefined, limitUsd: 50 });
    await withSpendLedger(async (r) => ({ ...(await fakeChat(r)), cached: true }), ledger, price)(request);
    await withSpendLedger(fakeChat, ledger, () => ({ input: 0, output: 0 }))(request);
    expect(ledger.total()).toBe(0);
  });

  it("is written to disk before the call returns, and the total survives a restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cp-ledger-"));
    try {
      const file = join(dir, "spend-ledger.jsonl");
      const chat = withSpendLedger(fakeChat, await createSpendLedger({ file, limitUsd: 50 }), price);
      await chat(request);
      expect((await readFile(file, "utf8")).trim().split("\n")).toHaveLength(1);
      expect((await createSpendLedger({ file, limitUsd: 50 })).total()).toBe(10);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// 10 Dec 2026: Ultra's hidden "thinking" used up max_tokens and left empty answers (README, "Decisions").
describe("thinking switch (REQUEST_OPTIONS)", () => {
  it("asks Nemotron models not to think, and sends nothing extra to other models", async () => {
    const f = fakeFetch([openAiReply({ content: "ok" }), openAiReply({ content: "ok" })]);
    const chat = createChat({ apiKey: "k-12345678", baseUrl: FREE_DEFAULTS.baseUrl }, { fetchFn: f.fn });
    await chat(request);
    await chat({ ...request, model: "other/model" });
    expect(f.sent[0]!.body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(f.sent[1]!.body).not.toHaveProperty("chat_template_kwargs");
  });
  it("is part of the cache key, so answers made with other options are never replayed", async () => {
    const { REQUEST_OPTIONS, withChatCache } = await import("../src/agent/llm.js");
    const keys: unknown[] = [];
    const cache = { getOrCompute: async (key: unknown, fn: () => Promise<unknown>) => { keys.push(key); return { value: await fn(), hit: false }; } };
    const chat: ChatFn = async () => ({ content: [], stopReason: "end_turn", inputTokens: 1, outputTokens: 1, cached: false });
    await withChatCache(chat, cache as never)(request);
    expect(keys[0]).toEqual({ ...request, options: REQUEST_OPTIONS });
  });
});
