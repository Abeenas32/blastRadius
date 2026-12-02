import { z } from "zod";
import { tail } from "../../utils/text.js";
import { defineTool } from "./types.js";

export const getFailure = defineTool({
  name: "getFailure",
  description:
    "Show the failure output (assertion message and stack) of the failing tests being investigated. Without `testId` you get all of them; with `testId` (one of the listed test ids) you get that test.",
  schema: z.object({ testId: z.string().optional().describe('a test id such as "tests/a.test.ts :: math add"') }),
  run: async (ctx, { testId }) => {
    const text = (t: (typeof ctx.targets)[number]): string => t.rawFailure || t.failure || "(no failure text captured)";
    if (testId !== undefined) {
      const target = ctx.targets.find((t) => t.id === testId);
      return target ? text(target) : `No such failing test. Known ids:\n${ctx.targets.map((t) => t.id).join("\n")}`;
    }
    return ctx.targets.map((t) => `FAIL ${t.id}\n${tail(text(t), 2500)}`).join("\n\n");
  },
});