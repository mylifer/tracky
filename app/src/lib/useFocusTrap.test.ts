import { describe, expect, it } from "vitest";
import { wrappedFocusIndex } from "./useFocusTrap";

describe("wrappedFocusIndex", () => {
  it("boş listede -1 döner", () => {
    expect(wrappedFocusIndex(0, 0, false)).toBe(-1);
    expect(wrappedFocusIndex(0, -1, true)).toBe(-1);
  });

  it("odak dışarıdaysa Tab ilk öğeye, Shift+Tab son öğeye sarar", () => {
    expect(wrappedFocusIndex(4, -1, false)).toBe(0);
    expect(wrappedFocusIndex(4, -1, true)).toBe(3);
  });

  it("son öğede Tab başa, ilk öğede Shift+Tab sona sarar", () => {
    expect(wrappedFocusIndex(3, 2, false)).toBe(0);
    expect(wrappedFocusIndex(3, 0, true)).toBe(2);
    expect(wrappedFocusIndex(1, 0, false)).toBe(0);
    expect(wrappedFocusIndex(1, 0, true)).toBe(0);
  });

  it("ara öğelerde sırayla ilerler veya geri gider", () => {
    expect(wrappedFocusIndex(4, 1, false)).toBe(2);
    expect(wrappedFocusIndex(4, 2, true)).toBe(1);
  });
});
