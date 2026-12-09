import { describe, expect, it } from "vitest";
import { slugify } from "../src/slug";

describe("slugify", () => {
  it("lower-cases and joins words with dashes", () => {
    expect(slugify("Red Shoes")).toBe("red-shoes");
  });

  it("collapses punctuation and trims dashes", () => {
    expect(slugify("  Red Shoes (Size 9)! ")).toBe("red-shoes-size-9");
  });

  it("removes accents", () => {
    expect(slugify("Crème Brûlée")).toBe("creme-brulee");
  });
});
