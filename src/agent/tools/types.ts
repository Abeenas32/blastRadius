import { z } from "zod";
import type { FailureTarget } from "../../testing/cluster.js";
import { toolError } from "../../utils/error.js";

// Everything a tool may look at. Tools are read-only and take NO shell: they can only read git objects
// (see ingestion/git.ts) and the data below.
export type ToolContext = {
  repoDir: string;
  baselineSha: string; // the merge-base commit
  prSha: string; // the PR head commit
  diffText: string; // the PR diff, baseline -> head
  targets: readonly FailureTarget[]; // the failing tests of the cluster being investigated
};

// A tool, ready for the registry: the schema is already turned into JSON Schema and input validation is built in.
export type Tool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (ctx: ToolContext, rawInput: unknown) => Promise<string>;
};

/**
 * Define a tool from a zod schema. The model's input is validated BEFORE `run` sees it, and a bad input comes
 * back to the model as a readable error it can fix (section 9: zod validates tool inputs).
 */
export function defineTool<S extends z.ZodType>(spec: {
  name: string;
  description: string;
  schema: S;
  run: (ctx: ToolContext, input: z.infer<S>) => Promise<string>;
}): Tool {
  const { $schema: _ignored, ...inputSchema } = z.toJSONSchema(spec.schema) as Record<string, unknown>;
  return {
    name: spec.name,
    description: spec.description,
    inputSchema,
    run: async (ctx, rawInput) => {
      const parsed = spec.schema.safeParse(rawInput ?? {});
      if (!parsed.success) {
        const problems = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
        throw toolError(`Invalid input for ${spec.name}: ${problems}`);
      }
      return spec.run(ctx, parsed.data);
    },
  };
}

/**
 * A path inside the repository: relative, forward slashes, no "..", no git pathspec magic (":(...)").
 * Every tool that takes a path uses this schema, so the model's input is checked once, here, before any git call.
 * The first check keeps the path inside the repo; the second blocks secret files and git internals.
 */
export const repoPath = z
  .string()
  .min(1)
  .max(300)
  .refine(
    (p) =>
      !p.startsWith("/") &&
      !/^[A-Za-z]:/.test(p) && // Windows drive path
      !p.startsWith(":") &&
      !p.includes("\0") &&
      !p.includes("\\") &&
      !p.split("/").includes(".."),
    { message: "path must be relative to the repository root, use forward slashes, and contain no '..'" },
  )
  // ARCH 7, step 4: secrets and git internals are never readable, whatever the path looks like.
  .refine((p) => !p.split("/").some((seg) => seg === ".git" || seg.startsWith(".env")), {
    message: "reading .git/ or .env files is not allowed",
  });

/** Which commit to read: the PR head, or the baseline (for code the PR deleted or renamed). */
export const versionSchema = z
  .enum(["pr", "baseline"])
  .default("pr")
  .describe('"pr" = the PR head (default). "baseline" = the code before the PR, useful for deleted or renamed code.');