import { money, percentOf, type Money } from "./money";

export type DiscountRule =
  | { kind: "percent"; percent: number }
  | { kind: "flat"; amount: number; minSubtotal: number };

export const CODES: Record<string, DiscountRule> = {
  SAVE10: { kind: "percent", percent: 10 },
  SAVE25: { kind: "percent", percent: 25 },
  FLAT500: { kind: "flat", amount: 500, minSubtotal: 5000 },
};

/** The discount for `code` on `subtotal`. Never more than the subtotal; unknown codes give zero. */
export function discountFor(subtotal: Money, code: string | undefined): Money {
  const rule = code ? CODES[code.toUpperCase()] : undefined;
  if (!rule) return money(0, subtotal.currency);
  if (rule.kind === "percent") return percentOf(subtotal, rule.percent);
  if (subtotal.amount < rule.minSubtotal) return money(0, subtotal.currency);
  return money(Math.min(rule.amount, subtotal.amount), subtotal.currency);
}
