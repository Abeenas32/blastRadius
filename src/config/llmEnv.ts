import { FREE_DEFAULTS, PINNED_MODELS, type ProviderSettings } from "../agent/llm.js";
import type { Price } from "../agent/spend.js";
import type { Config } from "./schema.js";

// Which model endpoint to use, read from environment variables (keys never go in .changepilotrc.json).
// Pure: takes the env as an argument, so tests pass a plain object.
//
// One provider: NVIDIA's OpenAI-compatible endpoint.
//   CHANGEPILOT_LLM_API_KEY             your NVIDIA key (nvapi-...). Required for any LLM call.
//   CHANGEPILOT_LLM_BASE_URL            default https://integrate.api.nvidia.com/v1 (any /chat/completions endpoint works)
//   CHANGEPILOT_LLM_MODEL               default: config.models.agent (pinned nvidia/nemotron-3-ultra-550b-a55b; needs tool calls)
//   CHANGEPILOT_LLM_ENTAILMENT_MODEL    default: config.models.entailment
//
// ANTHROPIC_* / OPENROUTER variables (Claude Code's own) are deliberately NOT read (ARCH 8): dev-tool credentials
// must never drive an eval run.

export type LlmSettings = {
  provider: ProviderSettings;
  models: { agent: string; entailment: string };
  priceFor: (model: string) => Price;
  // true only when both models are the pinned ones (ARCH 8). An env override is fine for experiments, but its scores
  // must not land in the README's table, so the results file is marked NOT REPORTABLE.
  reportable: boolean;
};

// Values that are obviously the placeholder from .env.example, not a real key.
const isPlaceholder = (v: string): boolean => /REPLACE|YOUR_|PLACEHOLDER|xxxx/i.test(v);

const FREE: Price = { input: 0, output: 0 };

/** Resolve the LLM settings, or undefined when no key is set (callers then skip the LLM or refuse, as they need). */
export function resolveLlmSettings(env: Record<string, string | undefined>, config: Config): LlmSettings | undefined {
  const apiKey = env.CHANGEPILOT_LLM_API_KEY;
  if (!apiKey || isPlaceholder(apiKey)) return undefined;
  const agent = env.CHANGEPILOT_LLM_MODEL ?? config.models.agent;
  const entailment = env.CHANGEPILOT_LLM_ENTAILMENT_MODEL ?? (env.CHANGEPILOT_LLM_MODEL ? agent : config.models.entailment);
  return {
    provider: { apiKey, baseUrl: env.CHANGEPILOT_LLM_BASE_URL ?? FREE_DEFAULTS.baseUrl },
    models: { agent, entailment },
    // Free unless the config prices this model (a paid endpoint): the budget guard still counts priced calls.
    priceFor: (model) => config.pricingUsdPerMTok[model] ?? FREE,
    reportable: agent === PINNED_MODELS.agent && entailment === PINNED_MODELS.entailment,
  };
}

/** The message shown when an LLM is needed but none is configured. */
export const NO_LLM_MESSAGE = "No LLM configured. Copy .env.example to .env and set CHANGEPILOT_LLM_API_KEY (NVIDIA key, nvapi-...).";
