import { describe, expect, it } from "vitest";
import type { Tag, TrendSeries } from "../api";
import { computeWeeklyTempo, workweekProgress } from "./weeklyTempo";

const PERIODS = ["2026-10-26", "2026-11-02", "2026-11-09", "2026-11-16", "2026-11-23", "2026-11-30"];

const TAGS = new Map<string, Tag>([
  ["p1", { id: "p1", kind: "project", name: "SD App", color: 1 }],
  ["p2", { id: "p2", kind: "project", name: "Trumore", color: 2 }],
]);

const H = 3600;

describe("weeklyTempo", () => {
  it("computes fair mid-week workweek progress", () => {
    // Çarşamba 13:30 -> 2.5 / 5 = 0.50
    expect(workweekProgress(new Date(2026, 11, 2, 13, 30))).toBeCloseTo(0.5, 2);
    // Cumartesi -> 1.0
    expect(workweekProgress(new Date(2026, 11, 5, 11, 0))).toBe(1);
    // Pazartesi sabah 08:00 -> alt sınır (0.15 / 5 = 0.03 -> clamp 0.1)
    expect(workweekProgress(new Date(2026, 10, 30, 8, 0))).toBe(0.1);
  });

  it("detects ahead-of-pace week, projection, and top rising project", () => {
    // Tamamlanmış 5 hafta ortalama 30 saat (SD App 10sa + Trumore 20sa).
    // Çarşamba 13:30 (progress = 0.5) -> beklenen 15sa; gerçek 19sa (+4sa önde).
    const series: TrendSeries[] = [
      { id: "p1", seconds: [10 * H, 10 * H, 10 * H, 10 * H, 10 * H, 9 * H] },
      { id: "p2", seconds: [20 * H, 20 * H, 20 * H, 20 * H, 20 * H, 10 * H] },
    ];
    const tempo = computeWeeklyTempo(PERIODS, series, TAGS, new Date(2026, 11, 2, 13, 30));
    expect(tempo).not.toBeNull();
    expect(tempo!.status).toBe("ahead");
    expect(tempo!.averageSeconds).toBe(30 * H);
    expect(tempo!.expectedByNowSeconds).toBe(15 * H);
    expect(tempo!.deltaSeconds).toBe(4 * H);
    expect(tempo!.projectedSeconds).toBe(38 * H);
    expect(tempo!.topRiser).toMatchObject({ name: "SD App", deltaSeconds: 4 * H });
    expect(tempo!.dayLabel).toBe("Çarşamba");
    expect(tempo!.projectDeltas[0]).toMatchObject({ name: "SD App", deltaSeconds: 4 * H });
    expect(tempo!.headline).toContain("+4sa");
    expect(tempo!.insights.some((i) => i.includes("38sa"))).toBe(true);
    expect(tempo!.insights.some((i) => i.includes("SD App"))).toBe(true);
  });

  it("detects quieter week when below average pace", () => {
    const series: TrendSeries[] = [{ id: "p1", seconds: [40 * H, 40 * H, 40 * H, 40 * H, 40 * H, 14 * H] }];
    // Çarşamba 13:30 (0.5) -> beklenen 20sa, gerçek 14sa (-6sa)
    const tempo = computeWeeklyTempo(PERIODS, series, TAGS, new Date(2026, 11, 2, 13, 30));
    expect(tempo!.status).toBe("behind");
    expect(tempo!.deltaSeconds).toBe(-6 * H);
    expect(tempo!.headline).toContain("6sa");
  });

  it("returns null when fewer than 2 active completed weeks exist", () => {
    const series: TrendSeries[] = [{ id: "p1", seconds: [0, 0, 0, 0, 20 * H, 10 * H] }];
    expect(computeWeeklyTempo(PERIODS, series, TAGS, new Date(2026, 11, 2, 13, 30))).toBeNull();
  });

  it("omits volatile projection insight on Monday morning before 20% workweek progress", () => {
    const series: TrendSeries[] = [{ id: "p1", seconds: [40 * H, 40 * H, 40 * H, 40 * H, 40 * H, 3 * H] }];
    // Pazartesi 09:00 -> progress = 0.1 (< 0.2), projeksiyon satırı üretilmemeli.
    const tempo = computeWeeklyTempo(PERIODS, series, TAGS, new Date(2026, 10, 30, 9, 0));
    expect(tempo).not.toBeNull();
    expect(tempo!.insights.some((i) => i.includes("hafta sonunda"))).toBe(false);
  });
});
