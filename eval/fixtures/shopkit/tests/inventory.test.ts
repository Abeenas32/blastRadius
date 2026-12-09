import { describe, expect, it } from "vitest";
import { available, release, reserve } from "../src/inventory";

describe("inventory", () => {
  it("reserves stock that is available", () => {
    const r = reserve({ mug: 5 }, "mug", 2);
    expect(r).toEqual({ ok: true, stock: { mug: 3 } });
  });

  it("can reserve the last unit", () => {
    const r = reserve({ mug: 1 }, "mug", 1);
    expect(r).toEqual({ ok: true, stock: { mug: 0 } });
  });

  it("refuses to reserve more than is in stock", () => {
    const r = reserve({ mug: 1 }, "mug", 2);
    expect(r.ok).toBe(false);
  });

  it("treats unknown SKUs as out of stock", () => {
    expect(available({}, "ghost")).toBe(0);
    expect(reserve({}, "ghost", 1).ok).toBe(false);
  });

  it("releases stock back", () => {
    expect(release({ mug: 1 }, "mug", 2)).toEqual({ mug: 3 });
  });
});
