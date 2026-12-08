import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashRequest } from "../src/utils/hash.js";
import { createLlmCache } from "../src/utils/llmCache.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cp-cache-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("createLlmCache", () => {
  it("computes once, then serves from disk (key order irrelevant)", async () => {
    const cache = createLlmCache(dir);
    let calls = 0;
    const compute = async () => ({ text: `answer ${++calls}` });

    const first = await cache.getOrCompute({ model: "m", prompt: "p" }, compute);
    const second = await cache.getOrCompute({ prompt: "p", model: "m" }, compute);

    expect(first).toEqual({ value: { text: "answer 1" }, hit: false });
    expect(second).toEqual({ value: { text: "answer 1" }, hit: true });
    expect(calls).toBe(1);
  });

  // P0.7 / invariant 9: without runIndex in the key, runs 2 and 3 would replay run 1 and the range would be fake.
  it("two runIndex values give two different cache entries", async () => {
    const cache = createLlmCache(dir);
    let calls = 0;
    const compute = async () => ({ text: `answer ${++calls}` });
    const run0 = await cache.getOrCompute({ model: "m", prompt: "p", runIndex: 0 }, compute);
    const run1 = await cache.getOrCompute({ model: "m", prompt: "p", runIndex: 1 }, compute);
    expect(hashRequest({ model: "m", prompt: "p", runIndex: 0 })).not.toBe(hashRequest({ model: "m", prompt: "p", runIndex: 1 }));
    expect(run0.value).not.toEqual(run1.value);
    expect(calls).toBe(2);
  });
});
