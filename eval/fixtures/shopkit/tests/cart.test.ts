import { describe, expect, it } from "vitest";
import { addItem, createCart, itemCount, removeItem, subtotal, totals } from "../src/cart";
import { money } from "../src/money";
import { MUG, POSTER, SHIRT } from "./helpers/catalog";

const sampleCart = () => {
  let cart = createCart();
  cart = addItem(cart, SHIRT.sku, SHIRT.price, 2);
  cart = addItem(cart, MUG.sku, MUG.price);
  return cart;
};

describe("cart", () => {
  it("merges repeated SKUs into one line", () => {
    let cart = addItem(createCart(), MUG.sku, MUG.price);
    cart = addItem(cart, MUG.sku, MUG.price, 2);
    expect(cart.items).toHaveLength(1);
    expect(itemCount(cart)).toBe(3);
  });

  it("removes an item", () => {
    const cart = removeItem(sampleCart(), MUG.sku);
    expect(cart.items.map((i) => i.sku)).toEqual([SHIRT.sku]);
  });

  it("computes the subtotal", () => {
    expect(subtotal(sampleCart())).toEqual(money(5248));
  });

  it("computes totals without a code", () => {
    expect(totals(sampleCart(), { region: "OR" })).toEqual({
      subtotal: money(5248),
      discount: money(0),
      tax: money(0),
      total: money(5248),
    });
  });

  it("charges tax on the discounted amount", () => {
    const t = totals(sampleCart(), { region: "CA", code: "SAVE10" });
    expect(t.discount).toEqual(money(525));
    expect(t.tax).toEqual(money(342));
    expect(t.total).toEqual(money(5065));
  });

  it("applies the flat discount on a large cart", () => {
    const cart = addItem(sampleCart(), POSTER.sku, POSTER.price);
    const t = totals(cart, { region: "NY", code: "FLAT500" });
    expect(t.subtotal).toEqual(money(6048));
    expect(t.discount).toEqual(money(500));
    expect(t.total).toEqual(money(5770));
  });

  it("rejects non-positive quantities", () => {
    expect(() => addItem(createCart(), POSTER.sku, POSTER.price, 0)).toThrow("positive");
  });
});
