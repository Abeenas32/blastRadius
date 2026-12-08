import { FREE_DEFAULTS, type ProviderSettings } from "../agent/llm.js";
import type { Price } from "../agent/spend.js";
import { configError } from "../utils/error.js";
import type { Config } from "./schema.js";

// Which model provider to use, read from environment variables (keys never go in .changepilotrc.json).
// Pure: takes the env as an argument, so tests pass a plain object.
//
// Default = the FREE OpenAI-compatible endpoint (NVIDIA), so nothing costs money unless you opt in:
//   CHANGEPILOT_LLM_API_KEY             your free key (nvapi-...). Required for any LLM call.
//   CHANGEPILOT_LLM_BASE_URL            default https://integrate.api.nvidia.com/v1 (any /chat/completions endpoint works)
//   CHANGEPILOT_LLM_MODEL               default nvidia/nemotron-3.5-bolt-e4b (must support tool calls)
//   CHANGEPILOT_LLM_ENTAILMENT_MODEL    default: same as CHANGEPILOT_LLM_MODEL
// Paid, for reportable numbers only:
//   CHANGEPILOT_LLM_PROVIDER=anthropic  plus ANTHROPIC_API_KEY. Uses the pinned models from config.models.
//
// ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN (Claude Code / OpenRouter) are deliberately NOT read (ARCH 8).

export type LlmSettings = {
  provider: ProviderSettings;
  models: { agent: string; entailment: string };
  priceFor: (model: string) => Price;
  reportable: boolean; // false = free/dev model: scores are for development only, not for the README (ARCH 8)
};

// Values that are obviously the placeholder from .env.example, not a real key.
const isPlaceholder = (v: string): boolean => /REPLACE|YOUR_|PLACEHOLDER|xxxx/i.test(v);

const FREE: Price = { input: 0, output: 0 };

/** Resolve the LLM settings, or undefined when no key is set (callers then skip the LLM or refuse, as they need). */
export function resolveLlmSettings(env: Record<string, string | undefined>, config: Config): LlmSettings | undefined {
  const provider = env.CHANGEPILOT_LLM_PROVIDER ?? "openai-compatible";

  if (provider === "anthropic") {
    const apiKey = env.ANTHROPIC_API_KEY;
    if (!apiKey || isPlaceholder(apiKey)) return undefined;
    return {
      provider: { provider: "anthropic", apiKey },
      models: config.models,
      // Paid: refuse to run without a price, or the budget guard could not work.
      priceFor: (model) => {
        const price = config.pricingUsdPerMTok[model];
        if (!price) {
          throw configError(
            `pricingUsdPerMTok has no entry for "${model}". Add its USD per million tokens to .changepilotrc.json so the $${config.budgetUsd} budget guard works.`,
          );
        }
        return price;
      },
      reportable: true,
    };
  }

  if (provider === "openai-compatible") {
    const apiKey = env.CHANGEPILOT_LLM_API_KEY;
    if (!apiKey || isPlaceholder(apiKey)) return undefined;
    const agent = env.CHANGEPILOT_LLM_MODEL ?? FREE_DEFAULTS.model;
    return {
      provider: { provider: "openai-compatible", apiKey, baseUrl: env.CHANGEPILOT_LLM_BASE_URL ?? FREE_DEFAULTS.baseUrl },
      models: { agent, entailment: env.CHANGEPILOT_LLM_ENTAILMENT_MODEL ?? agent },
      // Free unless the config prices this model (for example a paid OpenAI-compatible endpoint).
      priceFor: (model) => config.pricingUsdPerMTok[model] ?? FREE,
      reportable: false,
    };
  }

  throw configError(`CHANGEPILOT_LLM_PROVIDER must be "openai-compatible" or "anthropic", got "${provider}"`);
}

/** The message shown when an LLM is needed but none is configured. */
export const NO_LLM_MESSAGE =
  "No LLM configured. Copy .env.example to .env and set CHANGEPILOT_LLM_API_KEY (free NVIDIA key), " +
  "or set CHANGEPILOT_LLM_PROVIDER=anthropic with ANTHROPIC_API_KEY.";
