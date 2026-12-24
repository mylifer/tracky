import { describe, expect, it } from "vitest";
import {
  change,
  customLabel,
  mergeProjectSources,
  periodRanges,
  prevPeriodEmpty,
  prevPeriodLabel,
  projectSource,
  sumWeekly,
} from "./insights";
import { isoDate } from "./dates";

describe("dönem aralıkları", () => {
  // 6 Ekim 2026 Salı, 14:30.
  const now = new Date(2026, 9, 6, 14, 30);

  it("bu hafta, geçen haftanın aynı anıyla kıyaslanır", () => {
    const { cur, prev } = periodRanges("week", now);
    expect([isoDate(cur.start), cur.days]).toEqual(["2026-10-05", 7]);
    expect(isoDate(prev.start)).toBe("2026-09-28");
    expect(prev.until).toEqual(new Date(2026, 8, 29, 14, 30));
  });

  it("bu ay, geçen ayın aynı gününe kadar kıyaslanır", () => {
    const { cur, prev } = periodRanges("month", now);
    expect([isoDate(cur.start), cur.days]).toEqual(["2026-10-01", 31]);
    expect([isoDate(prev.start), prev.days]).toEqual(["2026-09-01", 30]);
    expect(prev.until).toEqual(new Date(2026, 8, 6, 14, 30));
  });

  it("ayın 31'i, kısa önceki ayın son gününe denk gelir", () => {
    const { prev } = periodRanges("month", new Date(2026, 2, 31, 9, 0));
    expect(prev.until).toEqual(new Date(2026, 1, 28, 9, 0));
  });

  it("son 3 ay bugünü de içeren 91 gün", () => {
    const { cur, prev } = periodRanges("quarter", now);
    expect(isoDate(cur.start)).toBe("2026-07-08");
    expect(isoDate(prev.start)).toBe("2026-04-08");
  });

  it("geçen ay tam ay, önceki ayın tamamıyla kıyaslanır", () => {
    const { cur, prev } = periodRanges("lastMonth", now);
    expect([isoDate(cur.start), cur.days, cur.until]).toEqual(["2026-09-01", 30, undefined]);
    expect([isoDate(prev.start), prev.days, prev.until]).toEqual(["2026-08-01", 31, undefined]);
    // Ocakta geçen ay, önceki yılın aralığı.
    const jan = periodRanges("lastMonth", new Date(2026, 0, 15));
    expect([isoDate(jan.cur.start), isoDate(jan.prev.start)]).toEqual(["2025-12-01", "2025-11-01"]);
  });

  it("özel aralık, aynı uzunluktaki önceki aralıkla kıyaslanır", () => {
    const { cur, prev, versus } = periodRanges({ start: "2026-09-10", end: "2026-09-19" }, now);
    expect([isoDate(cur.start), cur.days]).toEqual(["2026-09-10", 10]);
    expect([isoDate(prev.start), prev.days, prev.until]).toEqual(["2026-08-31", 10, undefined]);
    expect(versus).toBe("önceki 10 güne göre");
  });

  it("bugünü içeren özel aralık, önceki aralığın aynı anına kadar kıyaslanır", () => {
    const { cur, prev } = periodRanges({ start: "2026-10-01", end: "2026-10-06" }, now);
    expect(cur.days).toBe(6);
    expect(prev.until).toEqual(new Date(2026, 8, 30, 14, 30));
  });

  it("yaz saati geçişini içeren özel aralığın gün sayısı doğru", () => {
    expect(periodRanges({ start: "2026-03-25", end: "2026-04-03" }, now).cur.days).toBe(10);
  });

  it("özel aralığın adı", () => {
    expect(customLabel({ start: "2025-12-20", end: "2026-01-05" })).toMatch(/2025 – .* 2026$/);
  });

  it("önceki dönem sütun ve boş durum adları seçilen döneme uyar", () => {
    expect(prevPeriodLabel("week")).toBe("Önceki hafta");
    expect(prevPeriodLabel("month")).toBe("Önceki ay");
    expect(prevPeriodLabel("lastMonth")).toBe("Önceki ay");
    expect(prevPeriodLabel("quarter")).toBe("Önceki 3 ay");
    expect(prevPeriodLabel("year")).toBe("Önceki 12 ay");
    expect(prevPeriodLabel({ start: "2026-03-01", end: "2026-03-01" })).toBe("Önceki gün");
    expect(prevPeriodLabel({ start: "2026-03-01", end: "2026-03-10" })).toBe("Önceki 10 gün");
    expect(prevPeriodEmpty("week")).toBe("Önceki haftada kayıt yok");
    expect(prevPeriodEmpty("month")).toBe("Önceki ayda kayıt yok");
  });
});

describe("toplamlar", () => {
  it("önceki dönem boşsa değişim yok", () => {
    expect(change(15, 10)).toBe(0.5);
    expect(change(5, 0)).toBeNull();
    expect(change(0, 0)).toBe(0);
  });

  it("haftalık serileri toplar, eksik proje sıfır sayılır", () => {
    const weekly = new Map([
      ["a", [1, 2, 3]],
      ["b", [10, 0, 5]],
    ]);
    expect(sumWeekly(weekly, ["a", "b", "yok"], 3)).toEqual([11, 2, 8]);
  });
});

describe("mergeProjectSources", () => {
  it("çizelgeye bağlı projede çizelgeyi, bağlı olmayan projede plan+takip süresini kullanır", () => {
    const periods = ["2026-12-07", "2026-12-14", "2026-12-21"];
    const merged = mergeProjectSources({
      sheet: {
        mappedProjects: new Set(["tru"]),
        cur: new Map([["tru", 7200]]),
        prev: new Map([["tru", 3600]]),
        weekly: new Map([["tru", [0, 3600, 7200]]]),
      },
      trackedCur: new Map([
        ["tru", 9000],
        ["mie", 6900],
      ]),
      trackedPrev: new Map([
        ["tru", 4000],
        ["mie", 1800],
      ]),
      trackedWeekly: new Map([
        ["tru", [4000, 9000]],
        ["mie", [1800, 6900]],
      ]),
      trackedPeriods: ["2026-12-14", "2026-12-21"],
      periods,
    });

    // Çizelgeye bağlı proje (tru): çizelge değerini korur
    expect(merged.cur.get("tru")).toBe(7200);
    expect(merged.prev.get("tru")).toBe(3600);
    expect(merged.weekly.get("tru")).toEqual([0, 3600, 7200]);

    // Çizelgeye bağlı olmayan proje (mie): plan + takip süresini alır ve dönemlere hizalanır
    expect(merged.cur.get("mie")).toBe(6900);
    expect(merged.prev.get("mie")).toBe(1800);
    expect(merged.weekly.get("mie")).toEqual([0, 1800, 6900]);

    expect(projectSource({ source: "timesheet", timesheetProjects: merged.timesheetProjects }, "tru")).toBe(
      "timesheet",
    );
    expect(projectSource({ source: "timesheet", timesheetProjects: merged.timesheetProjects }, "mie")).toBe("tracked");
  });
});
