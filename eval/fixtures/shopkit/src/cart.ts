import { discountFor } from "./discount";
import { add, money, multiply, subtract, sum, type Money } from "./money";
import { taxFor } from "./tax";

export type LineItem = { sku: string; unitPrice: Money; quantity: number };
export type Cart = { currency: string; items: LineItem[] };

export function createCart(currency = "USD"): Cart {
  return { currency, items: [] };
}

/** Adding a SKU that is already in the cart increases its quantity instead of adding a second line. */
export function addItem(cart: Cart, sku: string, unitPrice: Money, quantity = 1): Cart {
  if (quantity <= 0) throw new Error("Quantity must be positive");
  const existing = cart.items.find((i) => i.sku === sku);
  if (existing) {
    return {
      ...cart,
      items: cart.items.map((i) => (i.sku === sku ? { ...i, quantity: i.quantity + quantity } : i)),
    };
  }
  return { ...cart, items: [...cart.items, { sku, unitPrice, quantity }] };
}

export function removeItem(cart: Cart, sku: string): Cart {
  return { ...cart, items: cart.items.filter((i) => i.sku !== sku) };
}

export function lineTotal(item: LineItem): Money {
  return multiply(item.unitPrice, item.quantity);
}

export function subtotal(cart: Cart): Money {
  return sum(cart.items.map(lineTotal), cart.currency);
}

export type Totals = { subtotal: Money; discount: Money; tax: Money; total: Money };

/** Tax is charged on the discounted amount, not on the original subtotal. */
export function totals(cart: Cart, opts: { region: string; code?: string }): Totals {
  const sub = subtotal(cart);
  const discount = discountFor(sub, opts.code);
  const taxable = subtract(sub, discount);
  const tax = taxFor(taxable, opts.region);
  return { subtotal: sub, discount, tax, total: add(taxable, tax) };
}

export function itemCount(cart: Cart): number {
  return cart.items.reduce((n, i) => n + i.quantity, 0);
}

export const emptyTotal = (currency = "USD"): Money => money(0, currency);
