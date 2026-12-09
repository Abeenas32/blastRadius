import { describe, expect, it } from "vitest";
import { formatMoney } from "../src/format";
import { money } from "../src/money";

describe("formatMoney", () => {
  it("formats dollars with two decimals", () => {
    expect(formatMoney(money(1999))).toBe("$19.99");
  });

  it("pads single-digit cents", () => {
    expect(formatMoney(money(505))).toBe("$5.05");
  });

  it("groups thousands", () => {
    expect(formatMoney(money(123456789))).toBe("$1,234,567.89");
  });

  it("puts the minus sign before the symbol", () => {
    expect(formatMoney(money(-250))).toBe("-$2.50");
  });

  it("formats yen without decimals", () => {
    expect(formatMoney(money(1500, "JPY"))).toBe("¥1,500");
  });

  it("formats euros", () => {
    expect(formatMoney(money(1000, "EUR"))).toBe("€10.00");
  });
});
