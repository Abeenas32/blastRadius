// Secret redaction (ARCH 10). Pure: no I/O. Applied at evidence-store time, in the tool registry, and to the
// LLM request body, so stored evidence, prompts and quotes all see the same redacted text.
//
// Rules:
//  - Deterministic and idempotent: redact(redact(x)) === redact(x). Evidence is redacted more than once on
//    purpose (registry, then store), and the verifier must match quotes against the same text the model saw.
//  - Placeholders look like "[REDACTED:<kind>]" and never match any pattern below.
//  - This set targets well-known token formats plus `secretName = value` assignments. P5.1 extended it with more
//    gitleaks-style formats (the NVIDIA, npm, GitLab, Hugging Face, ... keys below), and it now also runs on every
//    OUTPUT path: logs (utils/logger.ts), the LLM cache (utils/llmCache.ts) and reports (report/render.ts).
//
// How to add a format: put a specific prefix in the regex (e.g. "nvapi-"), never a bare "long random string" rule:
// commit hashes, test ids and base64 fixtures are long random strings too, and redacting them would corrupt the
// evidence the verifier matches quotes against.

export const REDACTED = (kind: string): string => `[REDACTED:${kind}]`;

// One secret format. `kind` names it in the placeholder. With `keepPrefix`, the regex's first group (such as
// "Bearer " or "postgres://user:") is kept, so the redacted text still shows what kind of value was there.
type Rule = { kind: string; re: RegExp; keepPrefix?: true };

// Order matters: more specific formats first (sk-ant- before generic sk-).
const RULES: readonly Rule[] = [
  { kind: "private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { kind: "anthropic-key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { kind: "openai-key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g },
  { kind: "aws-access-key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: "github-token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g },
  { kind: "slack-token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { kind: "google-api-key", re: /\bAIza[0-9A-Za-z_-]{35}/g },
  { kind: "stripe-key", re: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g },
  // P5.1 additions (gitleaks-style). Each needs its distinctive prefix, see the header.
  { kind: "nvidia-key", re: /\bnvapi-[A-Za-z0-9_-]{20,}/g }, // our own dev provider's key format
  { kind: "npm-token", re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: "gitlab-token", re: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { kind: "huggingface-token", re: /\bhf_[A-Za-z0-9]{30,}\b/g },
  { kind: "sendgrid-key", re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g },
  { kind: "digitalocean-token", re: /\bdo[opr]_v1_[a-f0-9]{64}\b/g },
  { kind: "shopify-token", re: /\bshp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}\b/g },
  { kind: "twilio-key", re: /\bSK[0-9a-f]{32}\b/g },
  { kind: "azure-storage-key", re: /(\bAccountKey=)(?!\[REDACTED)[A-Za-z0-9+/]{40,}={0,2}/g, keepPrefix: true },
  { kind: "jwt", re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  // keep "Bearer " so the text stays readable
  { kind: "bearer-token", re: /(\bBearer\s+)(?!\[REDACTED)[A-Za-z0-9._~+/-]{20,}=*/gi, keepPrefix: true },
  // scheme://user:PASSWORD@host -> keep scheme and user
  { kind: "url-password", re: /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@"']+:)(?!\[REDACTED)[^\s@/"']+(?=@)/gi, keepPrefix: true },
];

// `apiKey = "abc123..."`, `DB_PASSWORD: s3cr3t...`, `"auth_token": "..."`. The value must look like a secret
// (8+ chars, letters AND digits, no call/member syntax), so ordinary code such as `token = getToken()` survives.
const ASSIGNMENT =
  /(\b[A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|credential)[A-Za-z0-9_.-]*["']?\s*[:=]\s*)(["']?)([^\s"'\\,;()[\]{}]{8,})\2/gi;

// The assignment rule's second check: a real secret value mixes letters and digits; a placeholder is skipped
// so running redact twice changes nothing.
const looksSecret = (v: string): boolean => /\d/.test(v) && /[A-Za-z]/.test(v) && !v.startsWith("[REDACTED");

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Remove secrets from `text`. `known` are exact secret values to remove as well (for example the API key the
 * process itself holds); values shorter than 8 characters are ignored, since replacing them would mangle text.
 */
export function redact(text: string, known: readonly string[] = []): string {
  let out = text;
  // 1. exact values we know are secret, 2. known token formats, 3. `secretName = value` assignments.
  for (const secret of known) {
    if (secret.length >= 8) out = out.replace(new RegExp(escapeRegExp(secret), "g"), REDACTED("known-secret"));
  }
  for (const rule of RULES) {
    out = out.replace(rule.re, (match, prefix: unknown) =>
      rule.keepPrefix && typeof prefix === "string" ? `${prefix}${REDACTED(rule.kind)}` : REDACTED(rule.kind),
    );
  }
  return out.replace(ASSIGNMENT, (match, lhs: string, quote: string, value: string) =>
    looksSecret(value) ? `${lhs}${quote}${REDACTED("assignment")}${quote}` : match,
  );
}

/**
 * Redact every string inside a JSON-like value (keys kept). Use this on a request object BEFORE serializing it:
 * once stringified, quotes inside text become \" and the assignment rule would no longer see them.
 */
export function redactDeep<T>(value: T, known: readonly string[] = []): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return redact(v, known);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}
