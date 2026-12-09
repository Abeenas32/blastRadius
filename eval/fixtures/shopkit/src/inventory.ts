export type Stock = Record<string, number>;
export type ReserveResult = { ok: true; stock: Stock } | { ok: false; reason: string };

export function available(stock: Stock, sku: string): number {
  return stock[sku] ?? 0;
}

/** Take `quantity` of `sku` out of stock. Fails (without changing anything) when there is not enough. */
export function reserve(stock: Stock, sku: string, quantity: number): ReserveResult {
  if (quantity <= 0) return { ok: false, reason: "quantity must be positive" };
  const have = available(stock, sku);
  if (have < quantity) return { ok: false, reason: `only ${have} of ${sku} left` };
  return { ok: true, stock: { ...stock, [sku]: have - quantity } };
}

export function release(stock: Stock, sku: string, quantity: number): Stock {
  return { ...stock, [sku]: available(stock, sku) + quantity };
}
