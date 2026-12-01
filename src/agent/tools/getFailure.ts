import { z } from "zod";
import { defineTool } from "./types.js";

export const getFailure = defineTool({
  name: "getFailure",
  description:
    "Without `testId`: list the failing tests in this cluster. With `testId`: its full failure message.",
  schema: z.strictObject({
    testId: z.string().min(1).optional().describe("an id from the list"),
  }),
  run: async ({ testId }, ctx) => {
    if (!testId) {
      if (ctx.failures.length === 0) return "(no failures)";
      return ctx.failures.map((f) => f.id).join("\n");
    }
    const failure = ctx.failures.find((f) => f.id === testId);
    if (!failure) throw new Error(`"${testId}" is not a failing test in this cluster. Call getFailure without a testId to list them.`);
    return failure.message;
  },
});