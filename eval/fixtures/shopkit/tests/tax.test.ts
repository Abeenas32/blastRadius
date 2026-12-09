import { describe, expect, it } from "vitest";
import { money } from "../src/money";
import { taxFor, taxRate } from "../src/tax";

describe("tax", () => {
  it("knows the California rate", () => {
    expect(taxRate("CA")).toBe(7.25);
  });

  it("accepts lower-case region codes", () => {
    expect(taxRate("ny")).toBe(4);
  });

  it("charges no tax in Oregon", () => {
    expect(taxFor(money(10000), "OR")).toEqual(money(0));
  });

  it("rounds tax to the nearest cent", () => {
    expect(taxFor(money(1999), "TX")).toEqual(money(125));
  });

  it("throws for an unknown region", () => {
    expect(() => taxRate("ZZ")).toThrow("No tax rate");
  });
});
