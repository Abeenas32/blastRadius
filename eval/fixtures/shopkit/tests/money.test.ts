import { describe, expect, it } from "vitest";
import { add, money, multiply, percentOf, subtract, sum } from "../src/money";

describe("money", () => {
  it("adds amounts of the same currency", () => {
    expect(add(money(150), money(275))).toEqual(money(425));
  });

  it("refuses to add different currencies", () => {
    expect(() => add(money(100, "USD"), money(100, "EUR"))).toThrow("Currency mismatch");
  });

  it("subtracts", () => {
    expect(subtract(money(1000), money(1))).toEqual(money(999));
  });

  it("multiplies and rounds half up", () => {
    expect(multiply(money(333), 1.5)).toEqual(money(500));
  });

  it("takes a percentage, rounded to the nearest unit", () => {
    expect(percentOf(money(1999), 10)).toEqual(money(200));
  });

  it("sums a list, starting from zero", () => {
    expect(sum([money(1), money(2), money(3)])).toEqual(money(6));
    expect(sum([])).toEqual(money(0));
  });

  it("rejects fractional amounts", () => {
    expect(() => money(1.5)).toThrow("integer");
  });
});
