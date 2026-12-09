// P2.4: secret redaction. Each known token format is removed, ordinary code is left alone, redacting twice
// changes nothing, and a planted key never reaches stored evidence or the request body sent to the provider.
import { describe, expect, it } from "vitest";
import { createChat } from "../src/agent/llm.js";
import { createEvidenceStore } from "../src/evidence/store.js";
import { redact, redactDeep } from "../src/security/redact.js";

// Fake secrets are assembled at runtime so no secret-shaped literal sits in the source (secret scanners, push protection).
const FAKE = {
  anthropic: ["sk", "ant", "api03", "Zx9".repeat(12)].join("-"),
  openai: ["sk", "proj", "Q1w2E3r4".repeat(4)].join("-"),
  aws: "AKIA" + "Z7Q2X9W4E5R6T1Y8",
  github: "ghp" + "_" + "a1B2c3D4".repeat(5),
  slack: "xoxb" + "-" + "1234567890-abcdefghij",
  google: "AIza" + "Sy" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q",
  stripe: "sk" + "_live_" + "4eC39HqLyjWDarjtT1zdp7dc",
  jwt: ["eyJ" + "hbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"].join("."),
};

describe("redact (P2.4)", () => {
  it.each(Object.entries(FAKE))("removes a planted %s token", (_kind, secret) => {
    const out = redact(`config: ${secret} end`);
    expect(out).not.toContain(secret);
    expect(out).toMatch(/\[REDACTED:[a-z-]+\]/);
    expect(out.startsWith("config: ")).toBe(true);
  });

  it("removes private key blocks", () => {
    const block = ["-----BEGIN RSA PRIVATE KEY-----", "MIIEowIBAAKCAQEA1234", "-----END RSA PRIVATE KEY-----"].join("\n");
    expect(redact(`key:\n${block}\nafter`)).toBe("key:\n[REDACTED:private-key]\nafter");
  });

  it("keeps the readable prefix of bearer tokens and URL credentials", () => {
    expect(redact("Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456")).toBe("Authorization: Bearer [REDACTED:bearer-token]");
    expect(redact("postgres://admin:hunter2secret@db:5432/app")).toBe("postgres://admin:[REDACTED:url-password]@db:5432/app");
  });

  it("removes secret-looking values of secret-named assignments", () => {
    expect(redact('DB_PASSWORD="s3cr3tPassw0rd"')).toBe('DB_PASSWORD="[REDACTED:assignment]"');
    expect(redact("export API_KEY=abc123def456ghi")).toBe("export API_KEY=[REDACTED:assignment]");
    expect(redact('{"auth_token": "t0k3nvalue99"}')).toBe('{"auth_token": "[REDACTED:assignment]"}');
  });

  it("leaves ordinary code alone", () => {
    const code = [
      "const token = getToken();",
      "password: string;",
      "if (apiKey === undefined) throw new Error('missing');",
      "expect(add(1, 2)).toBe(3);",
      "const sha = 'deadbeefcafe1234';",
    ].join("\n");
    expect(redact(code)).toBe(code);
  });

  it("removes exact known values, but ignores very short ones", () => {
    expect(redact("key is my-own-key-123 here", ["my-own-key-123"])).toBe("key is [REDACTED:known-secret] here");
    expect(redact("a b c", ["a"])).toBe("a b c");
  });

  it("is idempotent", () => {
    const text = Object.values(FAKE).join("\n") + '\nSECRET_TOKEN="x9y8z7w6v5"\nBearer abcdefghijklmnopqrstuvwxyz';
    const once = redact(text);
    expect(redact(once)).toBe(once);
  });

  it("redactDeep catches quoted assignments that JSON escaping would hide", () => {
    const body = { messages: [{ role: "user", content: `file:\nconst password = "${"p4ss"}w0rdValue";` }] };
    const out = JSON.stringify(redactDeep(body));
    expect(out).not.toContain("p4ssw0rdValue");
    expect(JSON.parse(out)).toHaveProperty("messages.0.role", "user");
  });
});

describe("redaction on every path where evidence or prompts are produced (P2.4 Done when)", () => {
  it("a planted key never reaches stored evidence (raw, normalized or source)", () => {
    const store = createEvidenceStore();
    const entry = store.add({ kind: "tool", source: `readFile ${FAKE.aws}`, raw: `const k = "${FAKE.anthropic}";` });
    for (const field of [entry.raw, entry.normalized, entry.source]) {
      expect(field).not.toContain(FAKE.anthropic);
      expect(field).not.toContain(FAKE.aws);
    }
  });

  it("a planted key never reaches the LLM request body, and neither does our own API key", async () => {
    const ownKey = "own-api-key-" + "9f8e7d6c5b4a";
    let sentBody = "";
    const fakeFetch = (async (_url: string, init: { body: string }) => {
      sentBody = init.body;
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    }) as unknown as typeof fetch;

    const chat = createChat({ apiKey: ownKey, baseUrl: "https://llm.test/v1" }, { fetchFn: fakeFetch });
    await chat({
      model: "m",
      system: `system ${ownKey}`,
      messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: `.env:\nOPENAI_KEY=${FAKE.openai}\nTOKEN="${FAKE.github}"` }] }],
      tools: [],
      maxTokens: 10,
      runIndex: 0,
    });

    expect(sentBody).not.toBe("");
    for (const secret of [ownKey, FAKE.openai, FAKE.github]) expect(sentBody).not.toContain(secret);
    expect(JSON.parse(sentBody)).toHaveProperty("model", "m"); // still valid JSON
  });
});
