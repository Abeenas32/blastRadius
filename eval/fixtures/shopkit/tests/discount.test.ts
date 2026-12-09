import { describe, expect, it } from "vitest";
import { discountFor } from "../src/discount";
import { money } from "../src/money";

describe("discountFor", () => {
  it("gives a percentage off", () => {
    expect(discountFor(money(2000), "SAVE10")).toEqual(money(200));
  });

  it("is case-insensitive", () => {
    expect(discountFor(money(2000), "save25")).toEqual(money(500));
  });

  it("gives nothing for an unknown or missing code", () => {
    expect(discountFor(money(2000), "NOPE")).toEqual(money(0));
    expect(discountFor(money(2000), undefined)).toEqual(money(0));
  });

  it("applies a flat discount at exactly the minimum subtotal", () => {
    expect(discountFor(money(5000), "FLAT500")).toEqual(money(500));
  });

  it("gives no flat discount below the minimum subtotal", () => {
    expect(discountFor(money(4999), "FLAT500")).toEqual(money(0));
  });
});
