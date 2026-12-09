import { describe, expect, it } from "vitest";
import type { MicroProject, PlanBlock } from "../api";
import { aggregateMicroProjects, matchMicroProject, suggestMicroProjects } from "./microProjects";

const MICRO: MicroProject[] = [
  { id: "m1", name: "Pitchdeck", keywords: ["sunum", "deck"], color: 1 },
  { id: "m2", name: "SD App", keywords: ["sd"], color: 2 },
  { id: "m3", name: "Trumore Charging", keywords: ["charging", "şarj"], color: 3 },
];

function blk(id: string, startIso: string, endIso: string, note: string, projectId = "trumore"): PlanBlock {
  return { id, start: startIso, end: endIso, projectId, note };
}

describe("microProjects", () => {
  it("matches Turkish-folded keywords and prefers longest match", () => {
    expect(matchMicroProject("SD App ana ekran revizyonu", MICRO)?.id).toBe("m2");
    expect(matchMicroProject("Şarj istasyonu akışı", MICRO)?.id).toBe("m3");
    expect(matchMicroProject("Yatırımcı Pitchdeck güncelleme", MICRO)?.id).toBe("m1");
    // 2-char keyword "sd" requires word boundary (should not match "usd")
    expect(matchMicroProject("USD fatura kontrolü", MICRO)).toBeNull();
  });

  it("aggregates current and previous period blocks per micro-project", () => {
    const cur = [
      blk("1", "2026-12-08T09:00:00Z", "2026-12-08T10:30:00Z", "SD App - Ana ekran"),
      blk("2", "2026-12-08T11:00:00Z", "2026-12-08T12:00:00Z", "Pitchdeck slaytları"),
      blk("3", "2026-12-08T14:00:00Z", "2026-12-08T14:30:00Z", "Genel toplantı"),
      blk("4", "2026-12-08T15:00:00Z", "2026-12-08T16:00:00Z", "SD App", "other-proj"),
    ];
    const prev = [blk("p1", "2026-12-01T09:00:00Z", "2026-12-01T10:00:00Z", "SD App")];
    const rep = aggregateMicroProjects(
      cur,
      prev,
      "trumore",
      MICRO,
      Date.parse("2026-12-07T00:00:00Z"),
      Date.parse("2026-12-14T00:00:00Z"),
      Date.parse("2026-11-30T00:00:00Z"),
      Date.parse("2026-12-07T00:00:00Z"),
    );
    expect(rep.totalSeconds).toBe(3 * 3600);
    expect(rep.rows[0]).toMatchObject({ micro: { id: "m2" }, seconds: 5400, prevSeconds: 3600 });
    expect(rep.rows[1]).toMatchObject({ micro: { id: "m1" }, seconds: 3600, prevSeconds: 0 });
    expect(rep.other.seconds).toBe(1800);
  });

  it("suggests recurring micro-projects from unmatched time block notes and strips UI/UX suffixes", () => {
    const blocks = [
      blk("1", "2026-12-08T09:00:00Z", "2026-12-08T10:00:00Z", "Trumore Charging UI/UX"),
      blk("2", "2026-12-08T10:00:00Z", "2026-12-08T11:00:00Z", "Trumore Charging: ödeme"),
      blk("3", "2026-12-08T11:00:00Z", "2026-12-08T12:15:00Z", "Pitchdeck"),
      blk("4", "2026-12-08T12:00:00Z", "2026-12-08T13:00:00Z", "Toplantı"),
    ];
    const suggestions = suggestMicroProjects(blocks, "trumore", []);
    expect(suggestions.map((s) => s.name)).toEqual(["Trumore Charging", "Pitchdeck"]);
    expect(suggestions[0]).toMatchObject({ seconds: 7200, blockCount: 2 });
  });

  it("includes timesheet entries on days without plan blocks without double counting", () => {
    const cur = [blk("1", "2026-12-08T09:00:00Z", "2026-12-08T10:00:00Z", "SD App")];
    const ts = [
      // Aynı gün (2026-12-08): plan bloğu zaten var -> çift sayılmamalı
      {
        date: "2026-12-08",
        start: "09:00",
        hours: 1,
        kind: "Online" as const,
        details: "SD App",
        party: "",
        projectId: "trumore",
        division: "",
      },
      // Önceki gün (2026-10-15): plan bloğu yok -> dahil edilmeli
      {
        date: "2026-10-15",
        start: "10:00",
        hours: 2,
        kind: "Online" as const,
        details: "Trumore Charging UI/UX",
        party: "",
        projectId: "trumore",
        division: "",
      },
    ];
    const rep = aggregateMicroProjects(
      cur,
      [],
      "trumore",
      MICRO,
      Date.parse("2026-10-01T00:00:00Z"),
      Date.parse("2026-12-15T00:00:00Z"),
      Date.parse("2026-07-01T00:00:00Z"),
      Date.parse("2026-10-01T00:00:00Z"),
      ts,
      [],
    );
    expect(rep.totalSeconds).toBe(3 * 3600);
    expect(rep.rows.find((r) => r.micro.id === "m3")?.seconds).toBe(2 * 3600);
    expect(rep.rows.find((r) => r.micro.id === "m2")?.seconds).toBe(1 * 3600);
  });
});
