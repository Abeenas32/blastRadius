import { money } from "../../src/money";

// Shared test products. Cart and pricing tests depend on these exact prices.
export const SHIRT = { sku: "shirt", price: money(1999) };
export const MUG = { sku: "mug", price: money(1250) };
export const POSTER = { sku: "poster", price: money(800) };
