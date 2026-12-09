import { currencyInfo } from "./currencies";

// Amounts are integers in the currency's smallest unit (cents for USD, yen for JPY).
export type Money = { amount: number; currency: string };

export function money(amount: number, currency = "USD"): Money {
  currencyInfo(currency);
  if (!Number.isInteger(amount)) throw new Error(`Amount must be an integer, got ${amount}`);
  return { amount, currency };
}

function assertSameCurrency(a: Money, b: Money): void {
  if (a.currency !== b.currency) throw new Error(`Currency mismatch: ${a.currency} vs ${b.currency}`);
}

export function add(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return { amount: a.amount + b.amount, currency: a.currency };
}

export function subtract(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return { amount: a.amount - b.amount, currency: a.currency };
}

export function multiply(m: Money, factor: number): Money {
  return { amount: Math.round(m.amount * factor), currency: m.currency };
}

export function percentOf(m: Money, percent: number): Money {
  return { amount: Math.round((m.amount * percent) / 100), currency: m.currency };
}

export function sum(items: readonly Money[], currency = "USD"): Money {
  return items.reduce((acc, m) => add(acc, m), money(0, currency));
}

export function isZero(m: Money): boolean {
  return m.amount === 0;
}
