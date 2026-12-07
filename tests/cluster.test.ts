// P2.3: failure clustering. Failures with the same normalized first line form one cluster; at most 3 clusters
// are analyzed, biggest first, and the rest are returned as unanalyzed. The result does not depend on input order.
import { describe, expect, it } from "vitest";
import { clusterFailures, errorSignature, type FailureTarget } from "../src/testing/cluster.js";

const target = (id: string, rawFailure: string): FailureTarget => ({
  id,
  file: id.split("::")[0]!,
  classification: "REGRESSION",
  failure: rawFailure,
  rawFailure,
});

describe("errorSignature", () => {
  it("uses the first line only, so different stack traces do not split a cluster", () => {
    const a = errorSignature(target("a", "TypeError: x is undefined\n    at f (src/a.ts:1:2)"));
    const b = errorSignature(target("b", "TypeError: x is undefined\n    at g (src/b.ts:9:9)"));
    expect(a).toBe(b);
  });

  it("ignores ANSI, numbers and string literals", () => {
    expect(errorSignature(target("a", "\u001b[31mexpected 1 to be 2\u001b[0m"))).toBe(errorSignature(target("b", "expected 5 to be 6")));
    expect(errorSignature(target("a", `Cannot find module 'a'`))).toBe(errorSignature(target("b", `Cannot find module 'b'`)));
  });

  it("skips leading blank and ANSI-only lines", () => {
    expect(errorSignature(target("a", "\n\u001b[0m\n  Error: boom"))).toBe("Error: boom");
  });

  it("has a fallback for empty failure text", () => {
    expect(errorSignature(target("a", ""))).toBe("(no failure text)");
  });
});

describe("clusterFailures (P2.3)", () => {
  it("the same normalized error -> one cluster", () => {
    const { clusters, unanalyzed } = clusterFailures([
      target("a.test.ts::one", "TypeError: add is not a function"),
      target("b.test.ts::two", "TypeError: add is not a function"),
    ]);
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.targets.map((t) => t.id)).toEqual(["a.test.ts::one", "b.test.ts::two"]);
    expect(unanalyzed).toEqual([]);
  });

  it("analyzes at most 3 clusters, biggest first; the 4th is listed, not analyzed", () => {
    const { clusters, unanalyzed } = clusterFailures([
      target("t1", "Error: A"), target("t2", "Error: A"), target("t3", "Error: A"),
      target("t4", "Error: B"), target("t5", "Error: B"),
      target("t6", "Error: C"), target("t7", "Error: C"),
      target("t8", "Error: D"),
    ]);
    expect(clusters.map((c) => c.signature)).toEqual(["Error: A", "Error: B", "Error: C"]);
    expect(unanalyzed).toHaveLength(1);
    expect(unanalyzed[0]!.signature).toBe("Error: D");
    expect(unanalyzed[0]!.targets.map((t) => t.id)).toEqual(["t8"]);
  });

  it("is deterministic regardless of input order", () => {
    const input = [target("t1", "Error: B"), target("t2", "Error: A"), target("t3", "Error: C"), target("t4", "Error: D")];
    expect(clusterFailures(input)).toEqual(clusterFailures([...input].reverse()));
  });
});
