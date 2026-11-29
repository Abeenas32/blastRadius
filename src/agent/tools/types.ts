import { z } from "zod";

// A tool is a plain object: name, description, JSON schema for the API, and a `run` function.
// `defineTool` erases the input type once, so the registry can hold tools with different inputs.

/** What we send to the API for each tool. */
export type ToolSpec = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
};

/** Everything a tool may touch. Read-only by construction. */
export type ToolContext = {
  /** PR-head worktree. Tools must never read outside it. */
  worktreeDir: string;
  /** Full unified diff of the PR. */
  diff: string;
  /** The failures of the cluster being investigated. */
  failures: readonly { id: string; message: string }[];
  /** Per-result character cap (about 4 chars per token). */
  maxChars: number;
};

export type ToolDef = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  parse: (raw: unknown) => { ok: true; data: unknown } | { ok: false; error: string };
  run: (data: unknown, ctx: ToolContext) => Promise<string>;
};

/** zod schema -> JSON schema for the API. `$schema` is noise the API does not need. */
export function toInputSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _omit, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}

/** Short, model-readable error: "path: message; other: message". Used for tool inputs and the report. */
export function formatZodError(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
}

export function defineTool<S extends z.ZodType>(def: {
  name: string;
  description: string;
  schema: S;
  run: (input: z.infer<S>, ctx: ToolContext) => Promise<string>;
}): ToolDef {
  return {
    name: def.name,
    description: def.description,
    inputSchema: toInputSchema(def.schema),
    parse: (raw) => {
      const r = def.schema.safeParse(raw);
      if (r.success) return { ok: true, data: r.data };
      return { ok: false, error: formatZodError(r.error) };
    },
    run: (data, ctx) => def.run(data as z.infer<S>, ctx),
  };
}

export const toSpec = (t: ToolDef): ToolSpec => ({
  name: t.name,
  description: t.description,
  input_schema: t.inputSchema,
});