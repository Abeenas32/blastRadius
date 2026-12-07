import { join } from "node:path";
import { completeFromChat, createChat, withChatCache, type ChatFn, type CompleteFn } from "../agent/llm.js";
import { createSpendLedger, withSpendLedger, type SpendLedger } from "../agent/spend.js";
import { resolveLlmSettings, type LlmSettings } from "../config/llmEnv.js";
import type { Config } from "../config/schema.js";
import { createLlmCache, type LlmCache } from "../utils/llmCache.js";
import { log } from "../utils/logger.js";

// Builds the model clients for the CLI commands, in this order (outermost first):
//   cache -> spend ledger -> provider
// so a cached replay is free and never touches the ledger, and every paid call is recorded before it returns.

export type LlmSetup = {
  settings: LlmSettings;
  chat: ChatFn; // cached: for the agent (config C)
  complete: CompleteFn; // uncached: the naive baseline (config A) caches its own requests
  cache: LlmCache;
  ledger: SpendLedger;
};

/** undefined when no LLM key is configured. */
export async function setupLlm(config: Config, env: Record<string, string | undefined> = process.env): Promise<LlmSetup | undefined> {
  const settings = resolveLlmSettings(env, config);
  if (!settings) return undefined;

  // Check the price before any call: a paid model without a price must fail now, not halfway through a run.
  settings.priceFor(settings.models.agent);

  const ledger = await createSpendLedger({ file: join(config.workDir, "spend-ledger.jsonl"), limitUsd: config.budgetUsd });
  const paid = withSpendLedger(createChat(settings.provider), ledger, settings.priceFor);
  const cache = createLlmCache(config.cacheDir);

  const where = settings.provider.provider === "anthropic" ? "Anthropic" : new URL(settings.provider.baseUrl).host;
  log.info(`LLM: ${settings.models.agent} via ${where}; spent so far $${ledger.total().toFixed(2)} of $${ledger.limitUsd}`);
  if (!settings.reportable) {
    log.warn("development model (free endpoint): results are for development only, not for the reported table (ARCH 8)");
  }
  return { settings, chat: withChatCache(paid, cache), complete: completeFromChat(paid), cache, ledger };
}
