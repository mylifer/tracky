import { describe, expect, it } from "vitest";
import { easeOutQuart } from "./motion";

describe("easeOutQuart", () => {
  it("clamps boundaries and eases monotonically", () => {
    expect(easeOutQuart(-0.5)).toBe(0);
    expect(easeOutQuart(0)).toBe(0);
    expect(easeOutQuart(1)).toBe(1);
    expect(easeOutQuart(1.5)).toBe(1);
    expect(easeOutQuart(0.5)).toBeGreaterThan(0.9);
    expect(easeOutQuart(0.25)).toBeLessThan(easeOutQuart(0.75));
  });
});
