import { percentOf, type Money } from "./money";

// Percent rates by region code.
export const TAX_RATES: Record<string, number> = {
  CA: 7.25,
  NY: 4,
  OR: 0,
  TX: 6.25,
};

export function taxRate(region: string): number {
  const rate = TAX_RATES[region.toUpperCase()];
  if (rate === undefined) throw new Error(`No tax rate for region ${region}`);
  return rate;
}

export function taxFor(amount: Money, region: string): Money {
  return percentOf(amount, taxRate(region));
}
