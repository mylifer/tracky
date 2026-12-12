import { describe, expect, it } from "vitest";
import { budgetState, burnDown, formatDays, monthlyPace, weeksLeft } from "./budget";
import { activeProjects, archivedProjects } from "./tags";
import type { BudgetUsage, Tag } from "../api";

const DAY = 8 * 3600;

describe("sözleşme bütçesi", () => {
  it("adam-günü gün saatine göre yazar", () => {
    expect(formatDays(12 * 3600, 8)).toBe("1,5");
    expect(formatDays(15 * 3600, 7.5)).toBe("2");
    expect(formatDays(DAY, 0)).toBe("1");
  });

  it("eşiği çekirdekten alır: yaklaştı, doldu", () => {
    const u = (level: BudgetUsage["level"]) => ({
      id: "p",
      budgetDays: 10,
      budgetSeconds: 10 * DAY,
      usedSeconds: 0,
      level,
    });
    expect(budgetState(u(null))).toBe("ok");
    expect(budgetState(u("near"))).toBe("near");
    expect(budgetState(u("reached"))).toBe("over");
  });

  it("kalan bütçe eğrisi dönemden önceki harcamayı da sayar", () => {
    // 10 gün bütçe, toplam 7 gün; son üç haftada 1, 2, 1 gün → dönem başında 7 gün kalmıştı.
    expect(burnDown(10 * DAY, 7 * DAY, [DAY, 2 * DAY, DAY]).map((s) => s / DAY)).toEqual([7, 6, 4, 3]);
    expect(burnDown(DAY, 2 * DAY, [])).toEqual([-DAY]);
  });

  it("bitiş tahmini süren haftayı ve boş haftaları saymaz", () => {
    expect(weeksLeft(4 * DAY, [DAY, 3 * DAY, 9 * DAY])).toBe(2);
    expect(weeksLeft(4 * DAY, [0, 0, 2 * DAY, 9 * DAY])).toBe(2);
    expect(weeksLeft(4 * DAY, [0, 0, 5 * DAY])).toBeNull();
    expect(weeksLeft(0, [DAY, DAY])).toBeNull();
  });

  it("monthlyPace kalan gün sayısını aşan bütçe açığını dürüstçe raporlar", () => {
    // 28 Aralık 2026 Pazartesi (kalan 3 iş günü: 29, 30, 31 Ara), 10 ag bütçeden 1 ag kullanılmış -> 9 ag kaldı.
    const pace = monthlyPace(1, 10, new Date(2026, 11, 28));
    expect(pace).not.toBeNull();
    expect(pace!.status).toBe("slow");
    expect(pace!.message).toContain("kalan");
    expect(pace!.message).not.toContain("5 gün");
  });
});

describe("arşiv", () => {
  it("seçicilere yalnızca etkin projeler gelir", () => {
    const tags: Tag[] = [
      { id: "a", kind: "project", name: "A", color: 1 },
      { id: "b", kind: "project", name: "B", color: 2, archived: true },
      { id: "c", kind: "category", name: "C", color: 3 },
    ];
    expect(activeProjects(tags).map((t) => t.id)).toEqual(["a"]);
    expect(archivedProjects(tags).map((t) => t.id)).toEqual(["b"]);
  });
});
